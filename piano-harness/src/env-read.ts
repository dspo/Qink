/**
 * 经 ExecutionEnv 的有界文件读取：frontmatter / AGENTS.md 护栏共用。
 *
 * `readCappedUtf8` 用 BinaryReader 只读前 `capBytes + 1` 字节（大文件不整读），
 * 超过 cap 即视为截断，并按 UTF-8 序列边界回退掉半个多字节字符再解码，
 * 保证截断处不出现 U+FFFD 乱码。
 */

import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

export interface CappedRead {
  ok: true;
  value: { text: string; truncated: boolean };
}

type ReadOutcome =
  | CappedRead
  | { ok: false; error: unknown };

export type CappedReadResult = ReadOutcome;

/**
 * 读一个文件的前 capBytes 字节（UTF-8）。缺失/不可读返回 ok:false（调用方
 * 按语义跳过或报告）；目标不是常规文件（目录等）同样按不可读处理。
 */
export async function readCappedUtf8(
  env: ExecutionEnv,
  path: string,
  capBytes: number,
  context: Context,
): Promise<CappedReadResult> {
  const opened = await env.openBinaryReader(path, undefined, context);
  if (!opened.ok) return { ok: false, error: opened.error };
  const reader = opened.value;
  try {
    const chunk = await reader.read(0, capBytes + 1, context);
    if (!chunk.ok) return { ok: false, error: chunk.error };
    const truncated = chunk.value.length > capBytes;
    const bytes = truncated ? chunk.value.subarray(0, capBytes) : chunk.value;
    return { ok: true, value: { text: decodeUtf8(bytes), truncated } };
  } finally {
    await reader.close(context);
  }
}

/** 按 UTF-8 序列边界裁掉尾部不完整字节后解码（fatal:false 兜底 U+FFFD）。 */
export function decodeUtf8(bytes: Uint8Array): string {
  let end = bytes.length;
  // 尾部至多 3 个字节可能是被截断的多字节序列前缀：从末尾回退到序列头
  for (let back = 0; back < 3 && end > 0; back++) {
    const byte = bytes[end - 1]!;
    if ((byte & 0xc0) !== 0x80) {
      // 找到序列头：按前缀长度判断这一序列是否完整
      const expected = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
      const available = bytes.length - (end - 1);
      if (expected > available) end -= 1;
      break;
    }
    end -= 1;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(bytes.subarray(0, end));
}
