// 更新清单验签（与客户端 UpdateProtocol::verifyPackageSignature 同一算法与同一载荷）：
// Ed25519 over protocol.ts signingPayload(tag, pkg)。publish 用私钥签，这里用公钥验——
// 两侧共用 signingPayload 这一个事实源，载荷字段/顺序不可能漂移。
// CI 的 release workflow 在发布后回读 latest 清单走这里，不在 yml 里内联验签脚本。
import { createPublicKey, verify } from "node:crypto";
import {
  signingPayload, treeSigningPayload, validateKind, type UpdateManifest, type UpdatePackage,
  type UpdateTree,
} from "./protocol";

/**
 * raw 32-byte Ed25519 公钥的 Base64（仓库 variable / 打包注入的
 * STEER_UPDATE_PUBLIC_KEY_B64 形态）→ node:crypto 的 KeyObject。
 * 走 SPKI DER（RFC 8410：302a300506032b6570032100 || raw key），不依赖 JWK 字段拼装。
 */
export function ed25519PublicKeyFromBase64(publicKeyBase64: string): ReturnType<typeof createPublicKey> {
  const raw = Buffer.from(publicKeyBase64.trim(), "base64");
  if (raw.length !== 32) {
    throw new Error(`update public key must be a raw 32-byte Ed25519 key (got ${raw.length} bytes)`);
  }
  const spki = Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), raw]);
  return createPublicKey({ key: spki, format: "der", type: "spki" });
}

/** 单个包条目的签名是否与 (tag, 条目元数据) 匹配。 */
export function verifyPackageSignature(
  tag: string,
  pkg: Pick<UpdatePackage, "platform" | "arch" | "kind" | "file" | "size" | "sha256" | "signature">,
  publicKeyBase64: string,
): boolean {
  const key = ed25519PublicKeyFromBase64(publicKeyBase64);
  return verify(
    null,
    Buffer.from(signingPayload(tag, pkg), "utf8"),
    key,
    Buffer.from(pkg.signature, "base64"),
  );
}

/** 单个 tree 元数据的签名是否与 (tag, package, tree) 匹配。 */
export function verifyTreeSignature(
  tag: string,
  pkg: Pick<UpdatePackage, "platform" | "arch" | "kind" | "file" | "size" | "sha256">,
  tree: Pick<UpdateTree, "file" | "size" | "sha256" | "signature">,
  publicKeyBase64: string,
): boolean {
  const key = ed25519PublicKeyFromBase64(publicKeyBase64);
  return verify(
    null,
    Buffer.from(treeSigningPayload(tag, pkg, tree), "utf8"),
    key,
    Buffer.from(tree.signature, "base64"),
  );
}

export interface VerifyOptions {
  /** 只验这个 platform/arch/kind 的条目（如 CI 的 macos/arm64/dmg）；缺省验全部。 */
  platform?: string;
  arch?: string;
  kind?: string;
}

/**
 * 校验整份清单：tag 严格、schema=1/2、至少一个匹配条目、package（schema 2 含 tree）签名有效。
 * 任一失败 throw，返回匹配到的条目列表（供调用方进一步核对 size 等）。
 */
export function verifyManifest(
  manifest: UpdateManifest,
  publicKeyBase64: string,
  opts: VerifyOptions = {},
): UpdatePackage[] {
  if (manifest.schemaVersion !== 1 && manifest.schemaVersion !== 2) {
    throw new Error(`unexpected manifest schemaVersion ${manifest.schemaVersion}`);
  }
  if (!/^v\d+\.\d+\.\d+$/.test(manifest.tag)) throw new Error(`manifest tag is not a strict release tag: ${manifest.tag}`);
  const matching = manifest.packages.filter(
    (p) =>
      (opts.platform === undefined || p.platform === opts.platform) &&
      (opts.arch === undefined || p.arch === opts.arch) &&
      (opts.kind === undefined || p.kind === opts.kind),
  );
  if (matching.length === 0) {
    throw new Error(`manifest has no package for ${opts.platform ?? "*"}/${opts.arch ?? "*"}/${opts.kind ?? "*"}`);
  }
  for (const pkg of matching) {
    const kindError = validateKind(pkg.platform, pkg.kind, manifest.schemaVersion);
    if (kindError) throw new Error(`manifest package invalid platform/kind: ${kindError}`);
    if (!verifyPackageSignature(manifest.tag, pkg, publicKeyBase64)) {
      throw new Error(`signature verification failed: ${pkg.platform}/${pkg.arch}/${pkg.kind} ${pkg.file}`);
    }
    if (manifest.schemaVersion === 2) {
      const tree = pkg.tree;
      if (!tree || typeof tree.file !== "string" || !Number.isInteger(tree.size) || tree.size <= 0 ||
          !/^[0-9a-f]{64}$/.test(tree.sha256) || typeof tree.signature !== "string" || tree.signature.length === 0) {
        throw new Error(`schema 2 package missing valid tree metadata: ${pkg.platform}/${pkg.arch}/${pkg.kind} ${pkg.file}`);
      }
      if (!verifyTreeSignature(manifest.tag, pkg, tree, publicKeyBase64)) {
        throw new Error(`tree signature verification failed: ${pkg.platform}/${pkg.arch}/${pkg.kind} ${tree.file}`);
      }
    }
  }
  return matching;
}

/**
 * 读取清单：本地文件或 http(s) URL（跟随重定向）。返回清单与「实际命中的 URL」——
 * GitHub 的 releases/latest/download 会 302 到版本化路径，CI 据此在日志里留下
 * latest 实际指向的 tag（不需要再 grep JSON 排版）。
 */
export async function loadManifest(
  source: string,
): Promise<{ manifest: UpdateManifest; finalUrl: string }> {
  let text: string;
  let finalUrl = source;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) {
    const res = await fetch(source, { redirect: "follow" });
    if (!res.ok) throw new Error(`fetch ${source} failed: HTTP ${res.status}`);
    text = await res.text();
    finalUrl = res.url || source;
  } else {
    text = await Bun.file(source).text();
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`manifest is not valid JSON: ${source}`);
  }
  const obj = parsed as Partial<UpdateManifest>;
  if (!obj || typeof obj !== "object" || !Array.isArray(obj.packages)) {
    throw new Error(`manifest is not an object with a packages array: ${source}`);
  }
  return { manifest: obj as UpdateManifest, finalUrl };
}

/** CI 入口：读 → 验签 →（可选）核对 tag；任一不符 throw，调用方打印结果。 */
export async function verifyFromSource(
  source: string,
  publicKeyBase64: string,
  opts: VerifyOptions & { expectTag?: string | null },
): Promise<{ manifest: UpdateManifest; finalUrl: string; packages: UpdatePackage[] }> {
  const { manifest, finalUrl } = await loadManifest(source);
  const packages = verifyManifest(manifest, publicKeyBase64, opts);
  if (opts.expectTag !== undefined && opts.expectTag !== null && manifest.tag !== opts.expectTag) {
    throw new Error(
      `latest manifest tag ${manifest.tag} does not match expected ${opts.expectTag} (${finalUrl})`,
    );
  }
  return { manifest, finalUrl, packages };
}
