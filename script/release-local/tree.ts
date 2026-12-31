// tree manifest（文件树清单）格式：steer-tree-v1 文本行格式，客户端（Qt）与
// SteerUpdater（纯 POSIX C++）各自实现同一严格解析器；发布工具负责生成。
//
// 行格式：
//   steer-tree-v1
//   dir\t<mode octal>\t<pathHex>
//   symlink\t<mode octal>\t<targetHex>\t<pathHex>
//   file\t<mode octal>\t<size decimal>\t<sha256 hex>\t<packOffset decimal>\t<packLength decimal>\t<compression>\t<pathHex>[\t<nameHex=valueHex[,..]>]
//
// 条目按解码后 path 的 UTF-8 字节序严格递增；路径相对安装根，禁止前导 /、..、.、空段、NUL。
import { Buffer } from "node:buffer";

export const TREE_FORMAT_HEADER = "steer-tree-v1";
export const TREE_MAX_ENTRIES = 200000;
export const TREE_MAX_PATH_BYTES = 4096;
export const TREE_MAX_PACKAGE_BYTES = 4 * 1024 * 1024 * 1024;

export type TreeCompression = "deflate" | "zstd" | "none";

export interface TreeXattr {
  name: string;
  /** 原始 value 字节的小写十六进制（可空）。 */
  valueHex: string;
}

export interface TreeEntry {
  type: "file" | "dir" | "symlink";
  mode: number;
  path: string;
  /** file only */
  size?: number;
  sha256?: string;
  packOffset?: number;
  packLength?: number;
  compression?: TreeCompression;
  /** symlink only */
  target?: string;
  /** file only（可选，按 name UTF-8 字节序排序；macOS com.apple.cs.* 代码签名 xattr 等） */
  xattrs?: TreeXattr[];
}

const SHA256_RE = /^[0-9a-f]{64}$/;
const TREE_MAX_XATTRS = 64;
const TREE_MAX_XATTR_BYTES = 65536;
const DECIMAL_RE = /^(0|[1-9][0-9]*)$/;
const MODE_RE = /^[0-7]{1,4}$/;
const HEX_RE = /^[0-9a-f]*$/;

export function utf8Compare(a: string, b: string): number {
  return Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
}

export function validateTreePath(path: string): void {
  if (path.length === 0) throw new Error("tree path must not be empty");
  if (path.includes("\0")) throw new Error("tree path contains NUL");
  if (path.startsWith("/") || path.includes("\\")) throw new Error(`unsafe tree path: ${path}`);
  if (Buffer.byteLength(path, "utf8") > TREE_MAX_PATH_BYTES) throw new Error("tree path too long");
  for (const segment of path.split("/")) {
    if (segment === "" || segment === "." || segment === "..") {
      throw new Error(`unsafe tree path: ${path}`);
    }
  }
}

export function validateSymlinkTarget(target: string): void {
  if (target.length === 0) throw new Error("symlink target must not be empty");
  if (target.includes("\0")) throw new Error("symlink target contains NUL");
  if (Buffer.byteLength(target, "utf8") > TREE_MAX_PATH_BYTES) throw new Error("symlink target too long");
}

function decodeHexStrict(hex: string, what: string): string {
  if (hex.length % 2 !== 0 || !HEX_RE.test(hex)) throw new Error(`invalid ${what} hex encoding`);
  const bytes = Buffer.from(hex, "hex");
  // 必须是规范 UTF-8 且能字节级往返，避免非法编码/不同表示导致比较歧义
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (Buffer.from(text, "utf8").toString("hex") !== hex) {
    throw new Error(`invalid ${what} UTF-8 hex encoding`);
  }
  return text;
}

function parseDecimal(raw: string, what: string, max: number): number {
  if (!DECIMAL_RE.test(raw)) throw new Error(`invalid ${what}: ${raw}`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > max) throw new Error(`${what} out of range`);
  return value;
}

function parseMode(raw: string): number {
  if (!MODE_RE.test(raw)) throw new Error(`invalid tree mode: ${raw}`);
  const value = Number.parseInt(raw, 8);
  if (value < 0 || value > 0o777) throw new Error(`tree mode out of range: ${raw}`);
  return value;
}

function validateEntryShape(entry: TreeEntry): void {
  validateTreePath(entry.path);
  if (!Number.isInteger(entry.mode) || entry.mode < 0 || entry.mode > 0o777) {
    throw new Error(`invalid tree mode for ${entry.path}`);
  }
  if (entry.type === "file") {
    if (entry.size === undefined || !Number.isSafeInteger(entry.size) || entry.size < 0 ||
        entry.size > TREE_MAX_PACKAGE_BYTES) {
      throw new Error(`invalid file size for ${entry.path}`);
    }
    if (entry.sha256 === undefined || !SHA256_RE.test(entry.sha256)) {
      throw new Error(`invalid file sha256 for ${entry.path}`);
    }
    if (entry.packOffset === undefined || entry.packLength === undefined) {
      throw new Error(`missing pack offset/length for ${entry.path}`);
    }
    if (!Number.isSafeInteger(entry.packOffset) || entry.packOffset < 0 ||
        !Number.isSafeInteger(entry.packLength) || entry.packLength < 0) {
      throw new Error(`invalid pack offset/length for ${entry.path}`);
    }
    if (entry.compression !== "deflate" && entry.compression !== "zstd" && entry.compression !== "none") {
      throw new Error(`invalid compression for ${entry.path}`);
    }
    if (entry.compression === "none" && entry.packLength !== entry.size) {
      throw new Error(`uncompressed entry length mismatch for ${entry.path}`);
    }
    if (entry.compression !== "none" && entry.size > 0 && entry.packLength === 0) {
      throw new Error(`compressed entry has zero length for ${entry.path}`);
    }
    if (entry.xattrs !== undefined) {
      if (entry.xattrs.length > TREE_MAX_XATTRS) throw new Error(`too many xattrs for ${entry.path}`);
      let totalBytes = 0;
      let previousName: string | null = null;
      for (const attr of entry.xattrs) {
        if (!attr.name || attr.name.includes("\0") || Buffer.byteLength(attr.name, "utf8") > 4096) {
          throw new Error(`invalid xattr name for ${entry.path}`);
        }
        if (previousName !== null && utf8Compare(previousName, attr.name) >= 0) {
          throw new Error(`xattrs must be sorted and unique for ${entry.path}`);
        }
        previousName = attr.name;
        if (attr.valueHex.length % 2 !== 0 || !HEX_RE.test(attr.valueHex)) {
          throw new Error(`invalid xattr value hex for ${entry.path}`);
        }
        totalBytes += attr.valueHex.length / 2;
        if (totalBytes > TREE_MAX_XATTR_BYTES) throw new Error(`xattr payload too large for ${entry.path}`);
      }
    }
  } else if (entry.type === "symlink") {
    if (entry.target === undefined) throw new Error(`missing symlink target for ${entry.path}`);
    if (entry.xattrs !== undefined && entry.xattrs.length > 0) {
      throw new Error(`xattrs are only supported on file entries: ${entry.path}`);
    }
    validateSymlinkTarget(entry.target);
  } else if (entry.type === "dir") {
    if (entry.xattrs !== undefined && entry.xattrs.length > 0) {
      throw new Error(`xattrs are only supported on file entries: ${entry.path}`);
    }
  } else {
    throw new Error(`invalid tree entry type for ${entry.path}`);
  }
}

/** 校验条目集合（含父目录必须存在、排序、重复与 offset 边界）。 */
export function validateTreeEntries(entries: readonly TreeEntry[], packageSize?: number): void {
  if (entries.length === 0) throw new Error("tree manifest must contain at least one entry");
  if (entries.length > TREE_MAX_ENTRIES) throw new Error("tree manifest has too many entries");
  const byPath = new Map<string, TreeEntry>();
  let previous: string | null = null;
  for (const entry of entries) {
    validateEntryShape(entry);
    if (previous !== null && utf8Compare(previous, entry.path) >= 0) {
      throw new Error(`tree entries must be strictly sorted and unique: ${entry.path}`);
    }
    previous = entry.path;
    byPath.set(entry.path, entry);
  }
  if (packageSize !== undefined) {
    if (!Number.isSafeInteger(packageSize) || packageSize <= 0 || packageSize > TREE_MAX_PACKAGE_BYTES) {
      throw new Error("invalid package size for tree validation");
    }
  }
  for (const entry of entries) {
    // 父目录必须显式声明为 dir 且排在前面（字典序保证父先于子）
    const segments = entry.path.split("/");
    for (let i = 1; i < segments.length; i++) {
      const parent = segments.slice(0, i).join("/");
      const parentEntry = byPath.get(parent);
      if (!parentEntry || parentEntry.type !== "dir") {
        throw new Error(`tree entry parent directory missing: ${entry.path}`);
      }
    }
    if (entry.type === "file" && packageSize !== undefined) {
      const offset = entry.packOffset!;
      const length = entry.packLength!;
      if (offset + length > packageSize) {
        throw new Error(`tree entry pack range outside package: ${entry.path}`);
      }
    }
  }
}

export function serializeTreeManifest(entries: readonly TreeEntry[]): string {
  const sorted = [...entries].sort((a, b) => utf8Compare(a.path, b.path));
  validateTreeEntries(sorted);
  const lines = [TREE_FORMAT_HEADER];
  for (const entry of sorted) {
    const pathHex = Buffer.from(entry.path, "utf8").toString("hex");
    if (entry.type === "dir") {
      lines.push(`dir\t${entry.mode.toString(8)}\t${pathHex}`);
    } else if (entry.type === "symlink") {
      const targetHex = Buffer.from(entry.target!, "utf8").toString("hex");
      lines.push(`symlink\t${entry.mode.toString(8)}\t${targetHex}\t${pathHex}`);
    } else {
      let line = `file\t${entry.mode.toString(8)}\t${entry.size}\t${entry.sha256}\t${entry.packOffset}\t${entry.packLength}\t${entry.compression}\t${pathHex}`;
      if (entry.xattrs && entry.xattrs.length > 0) {
        const encoded = entry.xattrs
          .map((attr) => `${Buffer.from(attr.name, "utf8").toString("hex")}=${attr.valueHex}`)
          .join(",");
        line += `\t${encoded}`;
      }
      lines.push(line);
    }
  }
  return `${lines.join("\n")}\n`;
}

export function parseTreeManifest(text: string, packageSize?: number): TreeEntry[] {
  const rawLines = text.split("\n");
  if (rawLines.length < 2) throw new Error("tree manifest is empty");
  if (rawLines[0] !== TREE_FORMAT_HEADER) throw new Error("tree manifest header mismatch");
  if (rawLines[rawLines.length - 1] === "") rawLines.pop();
  if (rawLines.length - 1 > TREE_MAX_ENTRIES) throw new Error("tree manifest has too many entries");
  const entries: TreeEntry[] = [];
  for (let i = 1; i < rawLines.length; i++) {
    const line = rawLines[i]!;
    if (line.length === 0) throw new Error("tree manifest contains blank line");
    const fields = line.split("\t");
    const type = fields[0];
    if (type === "dir") {
      if (fields.length !== 3) throw new Error(`invalid dir entry at line ${i + 1}`);
      entries.push({ type: "dir", mode: parseMode(fields[1]!), path: decodeHexStrict(fields[2]!, "path") });
    } else if (type === "symlink") {
      if (fields.length !== 4) throw new Error(`invalid symlink entry at line ${i + 1}`);
      entries.push({
        type: "symlink",
        mode: parseMode(fields[1]!),
        target: decodeHexStrict(fields[2]!, "symlink target"),
        path: decodeHexStrict(fields[3]!, "path"),
      });
    } else if (type === "file") {
      if (fields.length !== 8 && fields.length !== 9) {
        throw new Error(`invalid file entry at line ${i + 1}`);
      }
      const sha = fields[3]!;
      if (!SHA256_RE.test(sha)) throw new Error(`invalid file sha256 at line ${i + 1}`);
      const compression = fields[6]!;
      if (compression !== "deflate" && compression !== "zstd" && compression !== "none") {
        throw new Error(`invalid compression at line ${i + 1}`);
      }
      let xattrs: TreeXattr[] | undefined;
      if (fields.length === 9) {
        const spec = fields[8]!;
        if (spec.length === 0) throw new Error(`empty xattr field at line ${i + 1}`);
        xattrs = [];
        for (const pair of spec.split(",")) {
          const eq = pair.indexOf("=");
          if (eq <= 0 || pair.indexOf("=", eq + 1) >= 0) {
            throw new Error(`invalid xattr pair at line ${i + 1}`);
          }
          const nameHex = pair.slice(0, eq);
          const valueHex = pair.slice(eq + 1);
          if (nameHex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(nameHex) ||
              valueHex.length % 2 !== 0 || !HEX_RE.test(valueHex)) {
            throw new Error(`invalid xattr encoding at line ${i + 1}`);
          }
          xattrs.push({ name: decodeHexStrict(nameHex, "xattr name"), valueHex });
        }
      }
      entries.push({
        type: "file",
        mode: parseMode(fields[1]!),
        size: parseDecimal(fields[2]!, "size", TREE_MAX_PACKAGE_BYTES),
        sha256: sha,
        packOffset: parseDecimal(fields[4]!, "packOffset", TREE_MAX_PACKAGE_BYTES),
        packLength: parseDecimal(fields[5]!, "packLength", TREE_MAX_PACKAGE_BYTES),
        compression,
        path: decodeHexStrict(fields[7]!, "path"),
        ...(xattrs ? { xattrs } : {}),
      });
    } else {
      throw new Error(`unknown tree entry type at line ${i + 1}`);
    }
  }
  validateTreeEntries(entries, packageSize);
  return entries;
}
