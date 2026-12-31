// 本地/GitHub Releases 共用的更新协议常量与纯函数。
// 发布工具、签名与本地 HTTP 服务共用这里，保证前后端路径/字段只有一处事实源。
import { createHash } from "node:crypto";

export const MANIFEST_ASSET = "steer-update.json";
export const RELEASE_BASE_PATH = "/dspo/Qink";
export const DEFAULT_PORT = 3314;

export type Platform = "macos" | "linux";
export type Arch = "arm64" | "x86_64";
export type PackageKind = "dmg" | "tar-zst" | "zip";

export interface UpdateTree {
  file: string;
  size: number;
  sha256: string;
  signature: string;
}

export interface UpdatePackage {
  platform: Platform;
  arch: Arch;
  kind: PackageKind;
  file: string;
  size: number;
  sha256: string;
  signature: string;
  /** schema 2 only：签名 tree manifest 元数据。 */
  tree?: UpdateTree;
}

export interface UpdateManifest {
  schemaVersion: 1 | 2;
  tag: string;
  version: string;
  notes: string;
  packages: UpdatePackage[];
}

export function validateTag(tag: string): string | null {
  return /^v\d+\.\d+\.\d+$/.test(tag) ? null : "tag must be a strict release tag like v0.1.9";
}

export function parseReleaseTag(tag: string): [number, number, number] | null {
  const m = /^v(\d+)\.(\d+)\.(\d+)$/.exec(tag);
  if (!m) return null;
  return [Number(m[1]), Number(m[2]), Number(m[3])];
}

export function compareTags(a: string, b: string): number {
  const pa = parseReleaseTag(a);
  const pb = parseReleaseTag(b);
  if (!pa || !pb) return a.localeCompare(b);
  for (let i = 0; i < 3; i++) {
    if (pa[i]! !== pb[i]!) return pa[i]! - pb[i]!;
  }
  return 0;
}

export function assetFileName(tag: string, platform: Platform, arch: Arch, kind: PackageKind): string {
  if (kind === "dmg") return `Steer-${tag}-${platform}-${arch}.dmg`;
  if (kind === "zip") return `Steer-${tag}-${platform}-${arch}.zip`;
  return `Steer-${tag}-${platform}-${arch}.tar.zst`;
}

export function treeAssetFileName(packageFile: string): string {
  return `${packageFile}.tree`;
}

export function validateKind(platform: Platform, kind: PackageKind, schemaVersion: 1 | 2 = 1): string | null {
  if (schemaVersion === 1) {
    if (platform === "macos" && kind !== "dmg") return "macos package kind must be dmg";
    if (platform === "linux" && kind !== "tar-zst") return "linux package kind must be tar-zst";
    return null;
  }
  if (platform === "macos" && kind !== "zip") return "macos schema 2 package kind must be zip";
  if (platform === "linux" && kind !== "tar-zst") return "linux schema 2 package kind must be tar-zst";
  return null;
}

export function validateAssetName(file: string): string | null {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(file)) return "asset file name must be a simple ASCII basename";
  if (file === MANIFEST_ASSET) return "asset file name conflicts with manifest";
  return null;
}

export function signingPayload(tag: string, pkg: Pick<UpdatePackage, "platform" | "arch" | "kind" | "file" | "size" | "sha256">): string {
  return [
    "steer-update-v1",
    tag,
    pkg.platform,
    pkg.arch,
    pkg.kind,
    pkg.file,
    String(pkg.size),
    pkg.sha256,
  ].join("\n");
}

export function treeSigningPayload(
  tag: string,
  pkg: Pick<UpdatePackage, "platform" | "arch" | "kind" | "file" | "size" | "sha256">,
  tree: Pick<UpdateTree, "file" | "size" | "sha256">,
): string {
  return [
    "steer-update-tree-v1",
    tag,
    pkg.platform,
    pkg.arch,
    pkg.kind,
    pkg.file,
    String(pkg.size),
    pkg.sha256,
    tree.file,
    String(tree.size),
    tree.sha256,
  ].join("\n");
}

export async function sha256File(path: string): Promise<{ size: number; sha256: string }> {
  const stream = Bun.file(path).stream();
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of stream) {
    const bytes = chunk as Uint8Array;
    size += bytes.byteLength;
    hash.update(bytes);
  }
  return { size, sha256: hash.digest("hex") };
}

export function manifestPath(root: string, tag: string): string {
  return `${root}/releases/${tag}/${MANIFEST_ASSET}`;
}

export function assetPath(root: string, tag: string, file: string): string {
  return `${root}/releases/${tag}/${file}`;
}

export function manifestRoute(tag?: string): string {
  if (tag) return `${RELEASE_BASE_PATH}/releases/download/${tag}/${MANIFEST_ASSET}`;
  return `${RELEASE_BASE_PATH}/releases/latest/download/${MANIFEST_ASSET}`;
}

export function assetRoute(tag: string, file: string): string {
  return `${RELEASE_BASE_PATH}/releases/download/${tag}/${file}`;
}
