// 图像辅助 focused 自测（M16-c）：base64 编解码（含空白容忍）、PNG/JPEG/GIF/WebP 头部
// 探测、预算校验、normalizeImageData，以及 engine:fs.readBytes + read-image 工具回环。
// 经 harness run 直驱；结果以 {"kind":"image_selftest",...} raw JSON 写 stdout（print）。
import { create_dir, readBytes, remove, write_file, absolute_path } from "engine:fs";
import { print } from "engine:runtime";
import {
  DEFAULT_IMAGE_MAX_BYTES,
  DEFAULT_IMAGE_MAX_DIMENSION,
  base64Decode,
  base64Encode,
  normalizeImageData,
  parseImageHeader,
  validateImageBudget,
} from "../business/images.js";
import { dispatch, defineTool } from "../business/tools.js";
import "../business/tools/image.js"; // read-image（side-effect 注册）

// ---- 字节夹具构造（最小头部；只测头部探测，不要求完整像素数据）----

function ascii(s) {
  const out = [];
  for (let i = 0; i < s.length; i++) out.push(s.charCodeAt(i));
  return out;
}

function u16be(n) {
  return [(n >>> 8) & 0xff, n & 0xff];
}

function u32be(n) {
  return [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
}

function u16le(n) {
  return [n & 0xff, (n >>> 8) & 0xff];
}

function u24le(n) {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff];
}

function u32le(n) {
  return [n & 0xff, (n >>> 8) & 0xff, (n >>> 16) & 0xff, (n >>> 24) & 0xff];
}

// PNG：签名 + IHDR（宽/高 big-endian）。
function pngBytes(w, h) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...u32be(13), ...ascii("IHDR"),
    ...u32be(w), ...u32be(h),
    0x08, 0x06, 0x00, 0x00, 0x00,
  ]);
}

// JPEG：SOI + APP0（可跳过段）+ SOF0（高/宽 big-endian）+ EOI。
function jpegBytes(w, h) {
  return new Uint8Array([
    0xff, 0xd8,
    0xff, 0xe0, ...u16be(4), 0x00, 0x00,
    0xff, 0xc0, ...u16be(17), 0x08, ...u16be(h), ...u16be(w),
    0x03, 0x01, 0x11, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    0xff, 0xd9,
  ]);
}

// GIF：GIF89a + 逻辑屏幕宽/高（little-endian）+ 3 字节尾部。
function gifBytes(w, h) {
  return new Uint8Array([
    ...ascii("GIF89a"), ...u16le(w), ...u16le(h), 0x00, 0x00, 0x00,
  ]);
}

function webpVp8xBytes(w, h) {
  return new Uint8Array([
    ...ascii("RIFF"), ...u32le(22), ...ascii("WEBP"),
    ...ascii("VP8X"), ...u32le(10),
    0x00, 0x00, 0x00, 0x00,
    ...u24le(w - 1), ...u24le(h - 1),
  ]);
}

function webpVp8lBytes(w, h) {
  const bits = ((w - 1) & 0x3fff) | (((h - 1) & 0x3fff) << 14);
  return new Uint8Array([
    ...ascii("RIFF"), ...u32le(13), ...ascii("WEBP"),
    ...ascii("VP8L"), ...u32le(9),
    0x2f, ...u32le(bits),
  ]);
}

function webpVp8Bytes(w, h) {
  return new Uint8Array([
    ...ascii("RIFF"), ...u32le(18), ...ascii("WEBP"),
    ...ascii("VP8 "), ...u32le(10),
    0x00, 0x00, 0x00, 0x9d, 0x01, 0x2a,
    ...u16le(w & 0x3fff), ...u16le(h & 0x3fff),
  ]);
}

function bytesAsChars(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return s;
}

function throws(fn) {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

async function main() {
  const r = {};

  // ---- base64 编解码（标准填充 + 空白容忍 + 非法输入）----
  {
    const bytes = new Uint8Array([0x00, 0x01, 0x02, 0xfd, 0xfe, 0xff]);
    const enc = base64Encode(bytes);
    const dec = base64Decode(enc);
    const decWs = base64Decode(" " + enc.slice(0, 4) + "\n\t" + enc.slice(4) + " \r\n");
    r.base64Ok =
      enc === "AAEC/f7/" &&
      dec.length === bytes.length &&
      dec.every((v, i) => v === bytes[i]) &&
      decWs.length === bytes.length &&
      decWs.every((v, i) => v === bytes[i]) &&
      base64Encode(new Uint8Array(0)) === "" &&
      base64Decode("").length === 0 &&
      base64Decode("TWE=").length === 2 &&
      base64Decode("TWE=")[0] === 0x4d && base64Decode("TWE=")[1] === 0x61 &&
      throws(() => base64Decode("A")) &&
      throws(() => base64Decode("!!!!")) &&
      throws(() => base64Decode("AA=A"));
    r.normalizeOk =
      normalizeImageData("a b\nc\r\td") === "abcd" &&
      normalizeImageData("  ") === "" &&
      normalizeImageData("ABC+/=") === "ABC+/=";
  }

  // ---- 头部探测：四种格式 + 三种 WebP 变体 ----
  {
    const png = parseImageHeader(pngBytes(640, 480));
    const jpeg = parseImageHeader(jpegBytes(123, 77));
    const gif = parseImageHeader(gifBytes(256, 128));
    const vp8x = parseImageHeader(webpVp8xBytes(1024, 768));
    const vp8l = parseImageHeader(webpVp8lBytes(300, 200));
    const vp8 = parseImageHeader(webpVp8Bytes(111, 222));
    r.parseOk =
      png !== null && png.mimeType === "image/png" && png.width === 640 && png.height === 480 &&
      jpeg !== null && jpeg.mimeType === "image/jpeg" && jpeg.width === 123 && jpeg.height === 77 &&
      gif !== null && gif.mimeType === "image/gif" && gif.width === 256 && gif.height === 128 &&
      vp8x !== null && vp8x.mimeType === "image/webp" && vp8x.width === 1024 && vp8x.height === 768 &&
      vp8l !== null && vp8l.width === 300 && vp8l.height === 200 &&
      vp8 !== null && vp8.width === 111 && vp8.height === 222 &&
      parseImageHeader(new Uint8Array([1, 2, 3, 4])) === null &&
      parseImageHeader(new Uint8Array(0)) === null &&
      parseImageHeader(pngBytes(640, 480).subarray(0, 10)) === null;
  }

  // ---- 预算校验：通过 / 字节超限 / 未知格式 / 尺寸超限 / 空数据 ----
  {
    const png = pngBytes(640, 480);
    const ok = validateImageBudget(png);
    const tooBig = validateImageBudget(png, { maxBytes: 10 });
    const unknown = validateImageBudget(new Uint8Array(64).fill(0x41));
    const tooWide = validateImageBudget(png, { maxDimension: 100 });
    const empty = validateImageBudget(new Uint8Array(0));
    r.budgetOk =
      DEFAULT_IMAGE_MAX_BYTES === 5 * 1024 * 1024 &&
      DEFAULT_IMAGE_MAX_DIMENSION === 8000 &&
      ok.ok === true && ok.mimeType === "image/png" && ok.width === 640 && ok.height === 480 &&
      ok.reason === undefined &&
      tooBig.ok === false && tooBig.reason.includes("too large") &&
      unknown.ok === false && unknown.reason.includes("unrecognized") &&
      tooWide.ok === false && tooWide.reason.includes("exceed") &&
      empty.ok === false && empty.reason.includes("empty") &&
      validateImageBudget(png, { maxBytes: png.length, maxDimension: 640 }).ok === true;
  }

  // ---- engine:fs.readBytes：原始字节回环（ASCII 字节序列；write_file 不改写 ASCII）----
  const dir = absolute_path(".image-selftest");
  create_dir(dir);
  {
    const bytes = new Uint8Array([
      ...ascii("GIF89a"), 0x01, 0x01, 0x01, 0x01, 0x00, 0x00, 0x00,
    ]);
    const path = dir + "/tiny.gif";
    write_file(path, bytesAsChars(bytes));
    const back = readBytes(path);
    r.readBytesOk =
      back instanceof Uint8Array && back.length === bytes.length &&
      back.every((v, i) => v === bytes[i]) &&
      throws(() => readBytes(dir + "/missing.bin"));
  }

  // ---- 输出预算只截断 output 文本，rich content（图像块）绝不被丢弃 ----
  {
    defineTool({
      name: "tjs_image_big_output",
      description: "image content with oversized text output",
      input_schema: { type: "object", properties: {} },
      isReadOnly: true,
      execute: () => ({
        output: "x".repeat(40000),
        content: [{ type: "image", data: "AA==", mimeType: "image/png" }],
      }),
    });
    const big = await dispatch("tjs_image_big_output", {});
    r.truncateOk =
      big.isError !== true &&
      big.output.length < 40000 &&
      big.details !== undefined && big.details.truncated === true &&
      Array.isArray(big.content) && big.content.length === 1 &&
      big.content[0].type === "image" && big.content[0].data === "AA==";
  }

  // ---- read-image 工具：rich content 图像块 + 文本摘要；坏输入收敛为 isError ----
  {
    const tiny = await dispatch("read-image", { path: dir + "/tiny.gif" });
    const missing = await dispatch("read-image", { path: dir + "/nope.png" });
    write_file(dir + "/not-image.txt", "this is not an image ".repeat(8));
    const unknown = await dispatch("read-image", { path: dir + "/not-image.txt" });
    const content = Array.isArray(tiny.content) ? tiny.content : [];
    r.toolOk =
      tiny.isError !== true &&
      tiny.output === "Image: 257x257 image/gif (13 bytes)" &&
      content.length === 1 && content[0].type === "image" &&
      content[0].mimeType === "image/gif" &&
      content[0].data === base64Encode(readBytes(dir + "/tiny.gif")) &&
      missing.isError === true && missing.output.includes("cannot read") &&
      unknown.isError === true && unknown.output.includes("unrecognized image format") &&
      unknown.content === undefined;
  }
  remove(dir);

  const allOk =
    r.base64Ok && r.normalizeOk && r.parseOk && r.budgetOk && r.truncateOk &&
    r.readBytesOk && r.toolOk;
  print(JSON.stringify({ kind: "image_selftest", ok: allOk, ...r }));
  if (!allOk) throw new Error("image_selftest failed: " + JSON.stringify(r));
}

await main();
