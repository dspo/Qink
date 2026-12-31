// 把已构建的安装包发布到本地发布根目录：版本化存放、计算 sha256、Ed25519 签名、
// 合并同 tag 平台清单并原子更新 latest 指针。应用运行时不直接读这个目录，只经
// localhost 服务按 GitHub 兼容路径读取。
//
// schema 1：既有 dmg/tar-zst 整包协议（保持原行为）。
// schema 2：macOS zip / Linux 多帧 tar-zst + 签名 tree manifest sidecar
// （`<artifact>.tree`），package 签名仍用 steer-update-v1 载荷，tree 元数据用
// steer-update-tree-v1 载荷独立签名。
import { createPrivateKey, sign } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  assetFileName, assetPath, compareTags, manifestPath, parseReleaseTag, signingPayload,
  sha256File, treeAssetFileName, treeSigningPayload, validateAssetName, validateKind, validateTag,
  type Arch, type PackageKind, type Platform, type UpdateManifest, type UpdatePackage, type UpdateTree,
  MANIFEST_ASSET,
} from "./protocol";
import { parseTreeManifest } from "./tree";

export interface PublishOptions {
  artifact: string;
  tag: string;
  platform: Platform;
  arch: Arch;
  kind: PackageKind;
  /** 1 = 旧协议（缺省），2 = schema 2（新自动更新协议）。 */
  schema?: 1 | 2;
  root: string;
  notes?: string;
  signingKeyPath: string;
}

export interface PublishResult {
  manifest: UpdateManifest;
  assetPath: string;
  treeAssetPath?: string;
  manifestPath: string;
  latestTag: string;
}

function tempPath(path: string): string {
  return `${path}.tmp-${process.pid}-${Date.now()}`;
}

function readExistingManifest(path: string, tag: string): UpdateManifest | null {
  if (!existsSync(path)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`existing manifest is not valid JSON: ${path}`);
  }
  if (!parsed || typeof parsed !== "object") throw new Error(`existing manifest is not an object: ${path}`);
  const obj = parsed as Partial<UpdateManifest>;
  if ((obj.schemaVersion !== 1 && obj.schemaVersion !== 2) ||
      obj.tag !== tag || obj.version !== tag || !Array.isArray(obj.packages)) {
    throw new Error(`existing manifest tag/schema mismatch: ${path}`);
  }
  return obj as UpdateManifest;
}

function readLatest(root: string): string | null {
  const path = `${root}/latest`;
  if (!existsSync(path)) return null;
  const tag = readFileSync(path, "utf8").trim();
  if (validateTag(tag)) throw new Error(`invalid latest pointer in ${path}: ${tag}`);
  return tag;
}

function writeAtomic(path: string, content: string | Uint8Array, mode?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const tmp = tempPath(path);
  try {
    writeFileSync(tmp, content);
    if (mode !== undefined) chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** 复制产物到版本化路径；同内容幂等、不同内容拒绝覆盖。返回内容大小与 sha256。 */
async function installAsset(source: string, dest: string): Promise<{ size: number; sha256: string }> {
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(source, tmp);
    const { size, sha256 } = await sha256File(tmp);
    if (size <= 0) throw new Error("artifact is empty");
    if (existsSync(dest)) {
      const existing = await sha256File(dest);
      if (existing.sha256 !== sha256 || existing.size !== size) {
        throw new Error(`refusing to overwrite existing asset with different content: ${dest}`);
      }
      rmSync(tmp, { force: true });
    } else {
      renameSync(tmp, dest);
    }
    return { size, sha256 };
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

export async function publishArtifact(opts: PublishOptions): Promise<PublishResult> {
  const schema = opts.schema ?? 1;
  if (schema !== 1 && schema !== 2) throw new Error(`unsupported update manifest schema: ${schema}`);
  const tagError = validateTag(opts.tag);
  if (tagError) throw new Error(tagError);
  if (!parseReleaseTag(opts.tag)) throw new Error(`invalid tag: ${opts.tag}`);
  if (opts.platform !== "macos" && opts.platform !== "linux") throw new Error(`unsupported platform: ${opts.platform}`);
  if (opts.arch !== "arm64" && opts.arch !== "x86_64") throw new Error(`unsupported arch: ${opts.arch}`);
  const kindError = validateKind(opts.platform, opts.kind, schema);
  if (kindError) throw new Error(kindError);
  if (!existsSync(opts.artifact)) throw new Error(`artifact not found: ${opts.artifact}`);
  const stat = await Bun.file(opts.artifact).stat();
  if (!stat.isFile()) throw new Error(`artifact is not a regular file: ${opts.artifact}`);
  if (!existsSync(opts.signingKeyPath)) throw new Error(`signing key not found: ${opts.signingKeyPath}`);

  const file = assetFileName(opts.tag, opts.platform, opts.arch, opts.kind);
  const nameError = validateAssetName(file);
  if (nameError) throw new Error(nameError);
  const treeFile = schema === 2 ? treeAssetFileName(file) : null;
  if (treeFile) {
    const treeNameError = validateAssetName(treeFile);
    if (treeNameError) throw new Error(treeNameError);
  }

  const existingManifest = readExistingManifest(manifestPath(opts.root, opts.tag), opts.tag);
  if (existingManifest && existingManifest.schemaVersion !== schema) {
    throw new Error(
      `existing manifest for ${opts.tag} uses schemaVersion ${existingManifest.schemaVersion}; refusing to mix with schema ${schema}`,
    );
  }

  // schema 2：在复制产物前校验 tree sidecar（条目路径/排序/pack 偏移界限）。
  const treeSource = `${opts.artifact}.tree`;
  if (schema === 2) {
    if (!existsSync(treeSource)) {
      throw new Error(`schema 2 publish requires tree sidecar next to artifact: ${treeSource}`);
    }
    const treeStat = await Bun.file(treeSource).stat();
    if (!treeStat.isFile()) throw new Error(`tree sidecar is not a regular file: ${treeSource}`);
    const treeText = readFileSync(treeSource, "utf8");
    parseTreeManifest(treeText, stat.size);
  }

  const dest = assetPath(opts.root, opts.tag, file);
  mkdirSync(dirname(dest), { recursive: true });
  const installed = await installAsset(opts.artifact, dest);

  let treeAssetPath: string | undefined;
  let treeInstalled: { size: number; sha256: string } | null = null;
  if (schema === 2 && treeFile) {
    treeAssetPath = assetPath(opts.root, opts.tag, treeFile);
    treeInstalled = await installAsset(treeSource, treeAssetPath);
  }

  const key = createPrivateKey(readFileSync(opts.signingKeyPath, "utf8"));
  const unsigned: Omit<UpdatePackage, "signature" | "tree"> = {
    platform: opts.platform,
    arch: opts.arch,
    kind: opts.kind,
    file,
    size: installed.size,
    sha256: installed.sha256,
  };
  const signature = sign(null, Buffer.from(signingPayload(opts.tag, unsigned), "utf8"), key).toString("base64");
  if (!signature) throw new Error("failed to sign update metadata");

  let tree: UpdateTree | undefined;
  if (schema === 2 && treeFile && treeInstalled) {
    const treeUnsigned = { file: treeFile, size: treeInstalled.size, sha256: treeInstalled.sha256 };
    const treeSignature = sign(
      null,
      Buffer.from(treeSigningPayload(opts.tag, unsigned, treeUnsigned), "utf8"),
      key,
    ).toString("base64");
    if (!treeSignature) throw new Error("failed to sign update tree metadata");
    tree = { ...treeUnsigned, signature: treeSignature };
  }
  const pkg: UpdatePackage = { ...unsigned, signature, ...(tree ? { tree } : {}) };

  const packages = (existingManifest?.packages ?? []).filter(
    (p) => p.platform !== pkg.platform || p.arch !== pkg.arch || p.kind !== pkg.kind,
  );
  packages.push(pkg);
  packages.sort((a, b) => `${a.platform}/${a.arch}/${a.kind}`.localeCompare(`${b.platform}/${b.arch}/${b.kind}`));
  const manifest: UpdateManifest = {
    schemaVersion: schema,
    tag: opts.tag,
    version: opts.tag,
    notes: opts.notes?.trim() ? opts.notes : existingManifest?.notes ?? "",
    packages,
  };
  writeAtomic(manifestPath(opts.root, opts.tag), `${JSON.stringify(manifest, null, 2)}\n`);

  const currentLatest = readLatest(opts.root);
  const latestTag = currentLatest && compareTags(currentLatest, opts.tag) > 0 ? currentLatest : opts.tag;
  if (currentLatest === null || latestTag === opts.tag) writeAtomic(`${opts.root}/latest`, `${latestTag}\n`);
  return {
    manifest,
    assetPath: dest,
    ...(treeAssetPath ? { treeAssetPath } : {}),
    manifestPath: manifestPath(opts.root, opts.tag),
    latestTag,
  };
}
