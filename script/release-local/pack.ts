// 确定性发布包构建器：为 schema 2 自动更新产出 package + tree manifest sidecar。
// - macOS：标准 zip（顶层 Steer.app/，raw deflate 或 store），tree 条目偏移指向
//   zip 内每个文件条目压缩数据起点（客户端按 HTTP Range 直接抓取变化文件条目）。
// - Linux：确定性 ustar 流按条目切分为独立 zstd 帧拼接（zstd -d / tar --zstd
//   可解多帧），tree 条目偏移指向对应文件内容的 zstd 帧。
//
// tree sidecar 文件路径约定：`<artifact>.tree`（publish schema 2 默认读取它）。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync, lstatSync, mkdirSync, openSync, readFileSync, readdirSync, readlinkSync,
  writeFileSync, writeSync,
} from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { crc32, deflateRawSync } from "node:zlib";
import {
  serializeTreeManifest, utf8Compare, validateSymlinkTarget, validateTreePath,
  type TreeEntry, type TreeXattr,
} from "./tree";

const S_IFREG = 0o100000;
const S_IFDIR = 0o040000;
const S_IFLNK = 0o120000;

export interface BuildPackOptions {
  /** 待打包的根目录（macOS 为 Steer.app 目录；Linux 为安装树根）。 */
  rootDir: string;
  /** 输出 package 文件绝对/相对路径。 */
  outPath: string;
  /** 输出 tree manifest sidecar 路径（缺省 `${outPath}.tree`）。 */
  treePath?: string;
  /** zip 顶层前缀目录（macOS 用 "Steer.app"）。 */
  rootPrefix?: string;
}

export interface PackResult {
  packagePath: string;
  treePath: string;
  entries: TreeEntry[];
}

type ItemType = "file" | "dir" | "symlink";

interface WalkItem {
  relPath: string;
  absPath: string;
  type: ItemType;
  mode: number;
  size: number;
  target?: string;
  xattrs?: TreeXattr[];
}

class Writer {
  private readonly fd: number;
  private pos = 0;

  constructor(path: string) {
    mkdirSync(dirname(path), { recursive: true });
    this.fd = openSync(path, "w");
  }

  get offset(): number {
    return this.pos;
  }

  append(data: Uint8Array): number {
    const start = this.pos;
    let off = 0;
    while (off < data.length) {
      const written = writeSync(this.fd, data, off, data.length - off, this.pos);
      if (written <= 0) throw new Error("short write while building update package");
      off += written;
      this.pos += written;
    }
    return start;
  }

  close(): void {
    closeSync(this.fd);
  }
}

function readNonProvenanceXattrs(rootDir: string): Map<string, TreeXattr[]> {
  const result = new Map<string, TreeXattr[]>();
  if (process.platform !== "darwin") return result;
  const resolvedRoot = resolve(rootDir);
  const listing = execFileSync("/usr/bin/xattr", ["-r", "-s", resolvedRoot], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  const namesByPath = new Map<string, Set<string>>();
  for (const line of listing.split("\n")) {
    if (!line) continue;
    const idx = line.lastIndexOf(": ");
    if (idx < 0) continue;
    const filePath = resolve(line.slice(0, idx));
    const name = line.slice(idx + 2).trim();
    if (!name || name === "com.apple.provenance") continue;
    const prefix = `${resolvedRoot}${sep}`;
    if (!filePath.startsWith(prefix)) continue;
    const rel = filePath.slice(prefix.length).split(sep).join("/");
    let names = namesByPath.get(rel);
    if (!names) {
      names = new Set<string>();
      namesByPath.set(rel, names);
    }
    names.add(name);
  }
  for (const [rel, names] of namesByPath) {
    const fullPath = join(resolvedRoot, ...rel.split("/"));
    const attrs: TreeXattr[] = [];
    for (const name of [...names].sort(utf8Compare)) {
      const hex = execFileSync("/usr/bin/xattr", ["-p", "-s", "-x", name, fullPath], {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
      })
        .replace(/\s+/g, "")
        .toLowerCase();
      if (hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) {
        throw new Error(`invalid xattr hex value for ${rel} (${name})`);
      }
      attrs.push({ name, valueHex: hex });
    }
    if (attrs.length > 0) result.set(rel, attrs);
  }
  return result;
}

function walkTree(rootDir: string): WalkItem[] {
  const items: WalkItem[] = [];
  const xattrsByPath = readNonProvenanceXattrs(rootDir);
  const visit = (absDir: string, relDir: string): void => {
    const names = readdirSync(absDir).sort(utf8Compare);
    for (const name of names) {
      const absPath = join(absDir, name);
      const relPath = relDir ? `${relDir}/${name}` : name;
      validateTreePath(relPath);
      const st = lstatSync(absPath);
      const mode = st.mode & 0o777;
      if (st.isSymbolicLink()) {
        const target = readlinkSync(absPath);
        validateSymlinkTarget(target);
        items.push({ relPath, absPath, type: "symlink", mode, size: 0, target });
      } else if (st.isDirectory()) {
        items.push({ relPath, absPath, type: "dir", mode, size: 0 });
        visit(absPath, relPath);
      } else if (st.isFile()) {
        const xattrs = xattrsByPath.get(relPath);
        items.push({
          relPath,
          absPath,
          type: "file",
          mode,
          size: st.size,
          ...(xattrs && xattrs.length > 0 ? { xattrs } : {}),
        });
      } else {
        throw new Error(`unsupported filesystem entry in package tree: ${absPath}`);
      }
    }
  };
  visit(rootDir, "");
  items.sort((a, b) => utf8Compare(a.relPath, b.relPath));
  return items;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

function writeTree(treePath: string, entries: TreeEntry[]): void {
  mkdirSync(dirname(treePath), { recursive: true });
  writeFileSync(treePath, serializeTreeManifest(entries));
}

// ---- 确定性 zip ----------------------------------------------------------------

interface ZipCentralRecord {
  name: Buffer;
  method: number;
  crc: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
  externalAttrs: number;
}

function zipExternalAttrs(fileType: number, mode: number, dirBit = false): number {
  const value = (((fileType | mode) << 16) | (dirBit ? 0x10 : 0)) >>> 0;
  return value;
}

function writeZipEntry(
  w: Writer,
  name: string,
  data: Buffer,
  uncompressedSize: number,
  crc: number,
  method: number,
  externalAttrs: number,
  central: ZipCentralRecord[],
): { dataOffset: number; dataLength: number } {
  const nameBuf = Buffer.from(name, "utf8");
  if (nameBuf.length === 0 || nameBuf.length > 0xffff) throw new Error(`invalid zip entry name: ${name}`);
  if (data.length > 0xffffffff) throw new Error(`zip entry too large: ${name}`);
  if (w.offset > 0xffffffff) throw new Error("zip archive exceeds 4GiB (ZIP64 unsupported)");
  const localOffset = w.offset;
  const header = Buffer.alloc(30);
  header.writeUInt32LE(0x04034b50, 0);
  header.writeUInt16LE(20, 4); // version needed
  header.writeUInt16LE(0x0800, 6); // UTF-8 names
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(0, 10); // fixed 00:00:00
  header.writeUInt16LE(0x0021, 12); // 1980-01-01
  header.writeUInt32LE(crc >>> 0, 14);
  header.writeUInt32LE(data.length, 18);
  header.writeUInt32LE(uncompressedSize, 22);
  header.writeUInt16LE(nameBuf.length, 26);
  header.writeUInt16LE(0, 28);
  w.append(header);
  w.append(nameBuf);
  const dataOffset = w.offset;
  w.append(data);
  central.push({
    name: nameBuf,
    method,
    crc: crc >>> 0,
    compSize: data.length,
    uncompSize: uncompressedSize,
    localOffset,
    externalAttrs,
  });
  return { dataOffset, dataLength: data.length };
}

export function buildZipPack(opts: BuildPackOptions): PackResult {
  const rootPrefix = opts.rootPrefix ?? "";
  if (rootPrefix) validateTreePath(rootPrefix);
  const treePath = opts.treePath ?? `${opts.outPath}.tree`;
  const items = walkTree(opts.rootDir);
  const central: ZipCentralRecord[] = [];
  const treeEntries: TreeEntry[] = [];
  const w = new Writer(opts.outPath);
  try {
    if (rootPrefix) {
      writeZipEntry(
        w,
        `${rootPrefix}/`,
        Buffer.alloc(0),
        0,
        0,
        0,
        zipExternalAttrs(S_IFDIR, 0o755, true),
        central,
      );
    }
    for (const item of items) {
      const name = rootPrefix ? `${rootPrefix}/${item.relPath}` : item.relPath;
      if (item.type === "dir") {
        writeZipEntry(
          w,
          `${name}/`,
          Buffer.alloc(0),
          0,
          0,
          0,
          zipExternalAttrs(S_IFDIR, item.mode, true),
          central,
        );
        treeEntries.push({ type: "dir", mode: item.mode, path: item.relPath });
      } else if (item.type === "symlink") {
        const targetBuf = Buffer.from(item.target!, "utf8");
        const { dataOffset, dataLength } = writeZipEntry(
          w,
          name,
          targetBuf,
          targetBuf.length,
          crc32(targetBuf) >>> 0,
          0,
          zipExternalAttrs(S_IFLNK, 0o777),
          central,
        );
        void dataOffset;
        void dataLength;
        treeEntries.push({
          type: "symlink",
          mode: item.mode,
          target: item.target!,
          path: item.relPath,
        });
      } else {
        const raw = readFileSync(item.absPath);
        if (raw.length > 0xffffffff) throw new Error(`file too large for zip: ${item.relPath}`);
        const compressed = deflateRawSync(raw, { level: 6 });
        const useDeflate = compressed.length < raw.length;
        const data = useDeflate ? compressed : raw;
        const method = useDeflate ? 8 : 0;
        const { dataOffset, dataLength } = writeZipEntry(
          w,
          name,
          data,
          raw.length,
          crc32(raw) >>> 0,
          method,
          zipExternalAttrs(S_IFREG, item.mode),
          central,
        );
        treeEntries.push({
          type: "file",
          mode: item.mode,
          path: item.relPath,
          size: raw.length,
          sha256: sha256Hex(raw),
          packOffset: dataOffset,
          packLength: dataLength,
          compression: useDeflate ? "deflate" : "none",
          ...(item.xattrs && item.xattrs.length > 0 ? { xattrs: item.xattrs } : {}),
        });
      }
    }
    if (central.length > 0xffff) throw new Error("too many zip entries (ZIP64 unsupported)");
    const centralOffset = w.offset;
    for (const rec of central) {
      if (centralOffset > 0xffffffff) throw new Error("zip central directory exceeds 4GiB");
      const header = Buffer.alloc(46);
      header.writeUInt32LE(0x02014b50, 0);
      header.writeUInt16LE(0x0314, 4); // version made by: Unix, 2.0
      header.writeUInt16LE(20, 6);
      header.writeUInt16LE(0x0800, 8);
      header.writeUInt16LE(rec.method, 10);
      header.writeUInt16LE(0, 12);
      header.writeUInt16LE(0x0021, 14);
      header.writeUInt32LE(rec.crc, 16);
      header.writeUInt32LE(rec.compSize, 20);
      header.writeUInt32LE(rec.uncompSize, 24);
      header.writeUInt16LE(rec.name.length, 28);
      header.writeUInt16LE(0, 30);
      header.writeUInt16LE(0, 32);
      header.writeUInt16LE(0, 34);
      header.writeUInt16LE(0, 36);
      header.writeUInt32LE(rec.externalAttrs, 38);
      header.writeUInt32LE(rec.localOffset, 42);
      w.append(header);
      w.append(rec.name);
    }
    const centralSize = w.offset - centralOffset;
    if (centralOffset > 0xffffffff || centralSize > 0xffffffff) {
      throw new Error("zip central directory exceeds 4GiB");
    }
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(0, 4);
    eocd.writeUInt16LE(0, 6);
    eocd.writeUInt16LE(central.length, 8);
    eocd.writeUInt16LE(central.length, 10);
    eocd.writeUInt32LE(centralSize, 12);
    eocd.writeUInt32LE(centralOffset, 16);
    eocd.writeUInt16LE(0, 20);
    w.append(eocd);
  } finally {
    w.close();
  }
  writeTree(treePath, treeEntries);
  return { packagePath: opts.outPath, treePath, entries: treeEntries };
}

// ---- 确定性多帧 tar.zst --------------------------------------------------------

function writeOctalField(buf: Buffer, offset: number, length: number, value: number): void {
  const digits = length - 1;
  const text = value.toString(8);
  if (text.length > digits) throw new Error(`tar field overflow: ${value}`);
  buf.write(text.padStart(digits, "0"), offset, digits, "ascii");
  buf[offset + digits] = 0;
}

function tarSplitName(path: string): { name: string; prefix: string } {
  if (Buffer.byteLength(path, "utf8") <= 100) return { name: path, prefix: "" };
  let idx = path.lastIndexOf("/");
  while (idx > 0) {
    const prefix = path.slice(0, idx);
    const name = path.slice(idx + 1);
    if (name.length > 0 &&
        Buffer.byteLength(prefix, "utf8") <= 155 &&
        Buffer.byteLength(name, "utf8") <= 100) {
      return { name, prefix };
    }
    idx = path.lastIndexOf("/", idx - 1);
  }
  throw new Error(`path too long for ustar tar header: ${path}`);
}

function buildTarHeader(item: WalkItem): Buffer {
  const headerPath = item.type === "dir" ? `${item.relPath}/` : item.relPath;
  const { name, prefix } = tarSplitName(headerPath);
  const nameBuf = Buffer.from(name, "utf8");
  const prefixBuf = Buffer.from(prefix, "utf8");
  if (nameBuf.length > 100 || prefixBuf.length > 155) throw new Error(`tar name overflow: ${item.relPath}`);
  const header = Buffer.alloc(512);
  nameBuf.copy(header, 0);
  writeOctalField(header, 100, 8, item.mode);
  writeOctalField(header, 108, 8, 0); // uid
  writeOctalField(header, 116, 8, 0); // gid
  writeOctalField(header, 124, 12, item.type === "file" ? item.size : 0);
  writeOctalField(header, 136, 12, 0); // mtime
  header.fill(0x20, 148, 156); // checksum placeholder spaces
  let typeflag = "0";
  if (item.type === "dir") typeflag = "5";
  else if (item.type === "symlink") typeflag = "2";
  header.write(typeflag, 156, 1, "ascii");
  if (item.type === "symlink") {
    const targetBuf = Buffer.from(item.target!, "utf8");
    if (targetBuf.length > 100) throw new Error(`symlink target too long for ustar: ${item.relPath}`);
    targetBuf.copy(header, 157);
  }
  header.write("ustar\0", 257, 6, "binary");
  header.write("00", 263, 2, "ascii");
  // uname/gname/devmajor/devminor 保持 0 字节（确定性）
  prefixBuf.copy(header, 345);
  let checksum = 0;
  for (let i = 0; i < 512; i++) checksum += header[i]!;
  const checksumText = checksum.toString(8).padStart(6, "0");
  header.write(checksumText, 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function appendZstdFrame(w: Writer, data: Buffer): { offset: number; length: number } {
  const compressed = Buffer.from(Bun.zstdCompressSync(data));
  const offset = w.append(compressed);
  return { offset, length: compressed.length };
}

export function buildTarZstPack(opts: BuildPackOptions): PackResult {
  if (opts.rootPrefix) throw new Error("rootPrefix is not supported for tar-zst pack");
  const treePath = opts.treePath ?? `${opts.outPath}.tree`;
  const items = walkTree(opts.rootDir);
  const treeEntries: TreeEntry[] = [];
  const w = new Writer(opts.outPath);
  try {
    for (const item of items) {
      const header = buildTarHeader(item);
      appendZstdFrame(w, header);
      if (item.type === "dir") {
        treeEntries.push({ type: "dir", mode: item.mode, path: item.relPath });
      } else if (item.type === "symlink") {
        treeEntries.push({
          type: "symlink",
          mode: item.mode,
          target: item.target!,
          path: item.relPath,
        });
      } else {
        const raw = readFileSync(item.absPath);
        const { offset, length } = appendZstdFrame(w, raw);
        if (raw.length % 512 !== 0) {
          appendZstdFrame(w, Buffer.alloc(512 - (raw.length % 512)));
        }
        treeEntries.push({
          type: "file",
          mode: item.mode,
          path: item.relPath,
          size: raw.length,
          sha256: sha256Hex(raw),
          packOffset: offset,
          packLength: length,
          compression: "zstd",
          ...(item.xattrs && item.xattrs.length > 0 ? { xattrs: item.xattrs } : {}),
        });
      }
    }
    appendZstdFrame(w, Buffer.alloc(1024)); // tar EOF 两个全零块
  } finally {
    w.close();
  }
  writeTree(treePath, treeEntries);
  return { packagePath: opts.outPath, treePath, entries: treeEntries };
}
