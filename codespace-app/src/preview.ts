/**
 * 预览类型路由与展示辅助：按扩展名识别图片，按 readText 结果分流
 * text / binary / large。纯函数，bun test 直接测。
 */
import type { TextOk } from "./bridge/types";
import { baseName } from "./tree";

export type PreviewKind = "image" | "text" | "binary" | "large";

/** 走 readImage → <img> 的扩展名（svg 也按图片嵌入，平台级沙箱） */
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "avif", "svg"]);

export function fileExtension(path: string): string {
  const name = baseName(path);
  const index = name.lastIndexOf(".");
  return index <= 0 ? "" : name.slice(index + 1).toLowerCase();
}

export function isImagePath(path: string): boolean {
  return IMAGE_EXTENSIONS.has(fileExtension(path));
}

/**
 * 预览路由：图片扩展名优先（readImage）；否则按 readText 的结果——
 * binary → 二进制提示；tooLarge → 截断展示（readRange 读前若干字节）；
 * 其余 → 文本高亮。
 */
export function classifyPreview(path: string, result: TextOk): PreviewKind {
  if (isImagePath(path)) return "image";
  if (result.binary === true) return "binary";
  if (result.tooLarge === true) return "large";
  return "text";
}

/** 超大文件截断预览读的字节数（64 KiB） */
export const LARGE_PREVIEW_BYTES = 64 * 1024;

/** base64 → UTF-8 文本（非法字节替换为 U+FFFD；截断切断的多字节字符同理） */
export function decodeRangeText(base64: string): string {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
}

/** 人类可读的文件大小 */
export function formatSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "未知大小";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KiB", "MiB", "GiB", "TiB"];
  let value = bytes;
  let unit = "B";
  for (const next of units) {
    if (value < 1024) break;
    value /= 1024;
    unit = next;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${unit}`;
}
