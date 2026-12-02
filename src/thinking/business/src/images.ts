// 图像内容辅助（M16-c，纯函数，无引擎依赖）：标准 base64 编解码 + 图片头部探测
// （PNG/JPEG/GIF/WebP）+ 字节/尺寸预算校验。
//
// 边界：像素级重编码/缩放不在本层——需要原生图像库（性能与正确性都由宿主提供）；
// 本层只做**拒绝式**校验，保证进入模型上下文的图像有界、格式可识别。宿主需要缩放时，
// 先在其侧完成重编码，再以 ImageBlock（base64 + mimeType）注入即可。
// 头部解析只读公开规范的签名字节，从不信任长度字段（越界即 null）。

/** 图片头部探测结果（只含识别所需的最小信息）。 */
export interface ImageHeader {
  mimeType: string;
  width: number;
  height: number;
}

/** 预算选项（字节数 + 单边像素上限）。 */
export interface ImageBudgetOptions {
  /** 原始字节上限（缺省 5MiB）。 */
  maxBytes?: number;
  /** 宽/高单边像素上限（缺省 8000）。 */
  maxDimension?: number;
}

/** 预算校验结论：ok=false 时 reason 说明拒绝原因。 */
export interface ImageBudgetVerdict {
  ok: boolean;
  /** 拒绝原因（ok=true 时缺省）。 */
  reason?: string;
  mimeType?: string;
  width?: number;
  height?: number;
}

/** 缺省字节预算：5MiB（Anthropic 单图建议上限同量级）。 */
export const DEFAULT_IMAGE_MAX_BYTES = 5 * 1024 * 1024;

/** 缺省单边像素预算：8000px（覆盖常见相机原图；超出由宿主缩放）。 */
export const DEFAULT_IMAGE_MAX_DIMENSION = 8000;

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

// 反向查表：字节码 → 6-bit 值；-1 = 非法字符。
const B64_INDEX: Int16Array = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_ALPHABET.length; i++) table[B64_ALPHABET.charCodeAt(i)] = i;
  return table;
})();

/** 标准 base64 编码（带 '=' 填充；空输入 → 空串）。 */
export function base64Encode(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      B64_ALPHABET[(n >> 6) & 63] +
      B64_ALPHABET[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + "==";
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      B64_ALPHABET[(n >> 6) & 63] +
      "=";
  }
  return out;
}

/**
 * 标准 base64 解码（容忍空白；要求 4 字符整组与合法字符，否则抛 Error）。
 * 返回独立 Uint8Array；空输入 → 零长数组。
 */
export function base64Decode(s: string): Uint8Array {
  const clean = normalizeImageData(s);
  if (clean === "") return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error("invalid base64: length " + clean.length + " is not a multiple of 4");
  }
  let padding = 0;
  if (clean.charCodeAt(clean.length - 1) === 0x3d) padding++;
  if (padding === 1 && clean.charCodeAt(clean.length - 2) === 0x3d) padding++;
  const body = clean.length - padding;
  const out = new Uint8Array((clean.length / 4) * 3 - padding);
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < body; i++) {
    const code = clean.charCodeAt(i);
    const v = code < 256 ? B64_INDEX[code] : -1;
    if (v < 0) throw new Error("invalid base64 character at index " + i);
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >> bits) & 0xff;
    }
  }
  return out;
}

/** 去掉 base64 数据中的空白（换行/空格/制表符等；不改动其余字符）。 */
export function normalizeImageData(data: string): string {
  return data.replace(/\s+/g, "");
}

// ---- 头部探测（全 big/little-endian 显式读取；越界一律 null）----

function asciiAt(b: Uint8Array, at: number, s: string): boolean {
  if (at < 0 || at + s.length > b.length) return false;
  for (let i = 0; i < s.length; i++) {
    if (b[at + i] !== s.charCodeAt(i)) return false;
  }
  return true;
}

function u16be(b: Uint8Array, at: number): number {
  return (b[at] << 8) | b[at + 1];
}

function u32be(b: Uint8Array, at: number): number {
  return ((b[at] << 24) | (b[at + 1] << 16) | (b[at + 2] << 8) | b[at + 3]) >>> 0;
}

function u16le(b: Uint8Array, at: number): number {
  return b[at] | (b[at + 1] << 8);
}

function u24le(b: Uint8Array, at: number): number {
  return b[at] | (b[at + 1] << 8) | (b[at + 2] << 16);
}

function u32le(b: Uint8Array, at: number): number {
  return (b[at] | (b[at + 1] << 8) | (b[at + 2] << 16) | (b[at + 3] << 24)) >>> 0;
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

// PNG：8 字节签名 + 首个 chunk 必须是 IHDR（宽/高各 4 字节 big-endian）。
function pngHeader(b: Uint8Array): ImageHeader | null {
  if (b.length < 24) return null;
  for (let i = 0; i < PNG_SIGNATURE.length; i++) {
    if (b[i] !== PNG_SIGNATURE[i]) return null;
  }
  if (u32be(b, 8) !== 13 || !asciiAt(b, 12, "IHDR")) return null;
  return { mimeType: "image/png", width: u32be(b, 16), height: u32be(b, 20) };
}

// JPEG：FFD8 起始，逐段跳过可变长度 marker，首个 SOF（排除 DHT/JPG/DAC）给出
// 高/宽（各 2 字节 big-endian）；SOS/EOI 前未见 SOF → 不识别。
function jpegHeader(b: Uint8Array): ImageHeader | null {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= b.length) {
    if (b[i] !== 0xff) {
      i++; // 容错：跳过填充/垃圾字节，继续找 marker
      continue;
    }
    const marker = b[i + 1];
    if (marker === 0xff) {
      i++; // marker 前的 0xFF 填充
      continue;
    }
    // 无长度段：TEM(01) / RSTn(D0-D7) / 重复的 SOI
    if (marker === 0x01 || marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7)) {
      i += 2;
      continue;
    }
    if (marker === 0xd9 || marker === 0xda) return null; // EOI / SOS：图像数据前无 SOF
    const len = u16be(b, i + 2);
    if (len < 2) return null;
    const isSof =
      marker >= 0xc0 && marker <= 0xcf &&
      marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isSof) {
      if (i + 9 > b.length) return null;
      return { mimeType: "image/jpeg", width: u16be(b, i + 7), height: u16be(b, i + 5) };
    }
    i += 2 + len;
  }
  return null;
}

// GIF：GIF87a/GIF89a + 逻辑屏幕宽/高（各 2 字节 little-endian）。
function gifHeader(b: Uint8Array): ImageHeader | null {
  if (b.length < 10) return null;
  if (!asciiAt(b, 0, "GIF87a") && !asciiAt(b, 0, "GIF89a")) return null;
  return { mimeType: "image/gif", width: u16le(b, 6), height: u16le(b, 8) };
}

// WebP：RIFF....WEBP + 首个 chunk（VP8X 画布 / VP8L / VP8 关键帧）。
function webpHeader(b: Uint8Array): ImageHeader | null {
  if (b.length < 16 || !asciiAt(b, 0, "RIFF") || !asciiAt(b, 8, "WEBP")) return null;
  if (asciiAt(b, 12, "VP8X")) {
    if (b.length < 30) return null;
    // 画布尺寸以 24-bit little-endian 存「值 - 1」。
    return { mimeType: "image/webp", width: u24le(b, 24) + 1, height: u24le(b, 27) + 1 };
  }
  if (asciiAt(b, 12, "VP8L")) {
    // 0x2F 签名后 14-bit 宽-1 + 14-bit 高-1 打包在 4 字节 little-endian 中。
    if (b.length < 25 || b[20] !== 0x2f) return null;
    const bits = u32le(b, 21);
    return {
      mimeType: "image/webp",
      width: (bits & 0x3fff) + 1,
      height: ((bits >>> 14) & 0x3fff) + 1,
    };
  }
  if (asciiAt(b, 12, "VP8 ")) {
    // 帧 tag（3 字节）+ start code 9D 01 2A，随后 14-bit 宽/高（little-endian）。
    if (b.length < 30) return null;
    if (b[23] !== 0x9d || b[24] !== 0x01 || b[25] !== 0x2a) return null;
    return {
      mimeType: "image/webp",
      width: u16le(b, 26) & 0x3fff,
      height: u16le(b, 28) & 0x3fff,
    };
  }
  return null;
}

/**
 * 探测图片格式与尺寸（PNG/JPEG/GIF/WebP）；无法识别或头部残缺 → null。
 * 只读签名/头部字节，不校验像素数据完整性（校验由解码方负责）。
 */
export function parseImageHeader(bytes: Uint8Array): ImageHeader | null {
  return pngHeader(bytes) ?? jpegHeader(bytes) ?? gifHeader(bytes) ?? webpHeader(bytes);
}

/**
 * 图像预算校验：字节上限 → 格式识别 → 尺寸上限。
 * 拒绝时 reason 为可读文本（工具层直接回给模型）；通过时返回 mimeType/width/height。
 */
export function validateImageBudget(
  bytes: Uint8Array,
  opts?: ImageBudgetOptions,
): ImageBudgetVerdict {
  const maxBytes = opts?.maxBytes ?? DEFAULT_IMAGE_MAX_BYTES;
  const maxDimension = opts?.maxDimension ?? DEFAULT_IMAGE_MAX_DIMENSION;
  if (bytes.length === 0) return { ok: false, reason: "empty image data" };
  if (bytes.length > maxBytes) {
    return {
      ok: false,
      reason: "image too large: " + bytes.length + " bytes (max " + maxBytes + ")",
    };
  }
  const header = parseImageHeader(bytes);
  if (header === null) {
    return {
      ok: false,
      reason: "unrecognized image format (supported: PNG, JPEG, GIF, WebP)",
    };
  }
  if (header.width <= 0 || header.height <= 0) {
    return {
      ok: false,
      reason: "invalid image dimensions: " + header.width + "x" + header.height,
    };
  }
  if (header.width > maxDimension || header.height > maxDimension) {
    return {
      ok: false,
      reason:
        "image dimensions " + header.width + "x" + header.height +
        " exceed max " + maxDimension + "px",
    };
  }
  return {
    ok: true,
    mimeType: header.mimeType,
    width: header.width,
    height: header.height,
  };
}
