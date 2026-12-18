// 把已构建的安装包发布到本地发布根目录：版本化存放、计算 sha256、Ed25519 签名、
// 合并同 tag 平台清单并原子更新 latest 指针。应用运行时不直接读这个目录，只经
// localhost 服务按 GitHub 兼容路径读取。
import { createPrivateKey, sign } from "node:crypto";
import {
  chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import {
  assetFileName, assetPath, compareTags, manifestPath, parseReleaseTag, signingPayload,
  sha256File, validateAssetName, validateKind, validateTag, MANIFEST_ASSET,
  type Arch, type PackageKind, type Platform, type UpdateManifest, type UpdatePackage,
} from "./protocol";

export interface PublishOptions {
  artifact: string;
  tag: string;
  platform: Platform;
  arch: Arch;
  kind: PackageKind;
  root: string;
  notes?: string;
  signingKeyPath: string;
}

export interface PublishResult {
  manifest: UpdateManifest;
  assetPath: string;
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
  if (obj.schemaVersion !== 1 || obj.tag !== tag || obj.version !== tag || !Array.isArray(obj.packages)) {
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

export async function publishArtifact(opts: PublishOptions): Promise<PublishResult> {
  const tagError = validateTag(opts.tag);
  if (tagError) throw new Error(tagError);
  if (!parseReleaseTag(opts.tag)) throw new Error(`invalid tag: ${opts.tag}`);
  if (opts.platform !== "macos" && opts.platform !== "linux") throw new Error(`unsupported platform: ${opts.platform}`);
  if (opts.arch !== "arm64" && opts.arch !== "x86_64") throw new Error(`unsupported arch: ${opts.arch}`);
  const kindError = validateKind(opts.platform, opts.kind);
  if (kindError) throw new Error(kindError);
  if (!existsSync(opts.artifact)) throw new Error(`artifact not found: ${opts.artifact}`);
  const stat = await Bun.file(opts.artifact).stat();
  if (!stat.isFile()) throw new Error(`artifact is not a regular file: ${opts.artifact}`);
  if (!existsSync(opts.signingKeyPath)) throw new Error(`signing key not found: ${opts.signingKeyPath}`);

  const file = assetFileName(opts.tag, opts.platform, opts.arch, opts.kind);
  const nameError = validateAssetName(file);
  if (nameError) throw new Error(nameError);
  const dest = assetPath(opts.root, opts.tag, file);
  mkdirSync(dirname(dest), { recursive: true });
  const existingManifest = readExistingManifest(manifestPath(opts.root, opts.tag), opts.tag);

  // 先把产物复制为临时文件并计算哈希，再决定能否提交，避免半写文件进入发布目录。
  const tmp = `${dest}.tmp-${process.pid}-${Date.now()}`;
  try {
    copyFileSync(opts.artifact, tmp);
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
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }

  const { size, sha256 } = await sha256File(dest);
  const key = createPrivateKey(readFileSync(opts.signingKeyPath, "utf8"));
  const unsigned: Omit<UpdatePackage, "signature"> = {
    platform: opts.platform,
    arch: opts.arch,
    kind: opts.kind,
    file,
    size,
    sha256,
  };
  const signature = sign(null, Buffer.from(signingPayload(opts.tag, unsigned), "utf8"), key).toString("base64");
  if (!signature) throw new Error("failed to sign update metadata");
  const pkg: UpdatePackage = { ...unsigned, signature };

  const packages = (existingManifest?.packages ?? []).filter((p) => p.platform !== pkg.platform || p.arch !== pkg.arch || p.kind !== pkg.kind);
  packages.push(pkg);
  packages.sort((a, b) => `${a.platform}/${a.arch}/${a.kind}`.localeCompare(`${b.platform}/${b.arch}/${b.kind}`));
  const manifest: UpdateManifest = {
    schemaVersion: 1,
    tag: opts.tag,
    version: opts.tag,
    notes: opts.notes?.trim() ? opts.notes : existingManifest?.notes ?? "",
    packages,
  };
  writeAtomic(manifestPath(opts.root, opts.tag), `${JSON.stringify(manifest, null, 2)}\n`);

  const currentLatest = readLatest(opts.root);
  const latestTag = currentLatest && compareTags(currentLatest, opts.tag) > 0 ? currentLatest : opts.tag;
  if (currentLatest === null || latestTag === opts.tag) writeAtomic(`${opts.root}/latest`, `${latestTag}\n`);
  return { manifest, assetPath: dest, manifestPath: manifestPath(opts.root, opts.tag), latestTag };
}
