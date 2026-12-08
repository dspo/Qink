/**
 * stdin 分帧：TextDecoder 流式解码，按 \n 切行；未终结的半行超过单行上限
 * 就丢弃余部直到下一个换行（不失步）；EOF 时无换行的尾行照常投递（超限则丢）。
 * 自 pi-harness 入口原样迁入（docs/subapp-framework.md §7.2）。
 *
 * 上限只约束**未终结的缓冲余部**：带换行的完整行原样投递（既有语义，逐字保持）。
 * 空行也投递——跳空行是应用分发层（handleLine）的事，分帧层不解释负载。
 */

import { MAX_FRAME_BYTES } from "@steer/protocol";

export interface StdinFramerOptions {
  /** 入站字节流（默认 Bun.stdin.stream()，测试注入假流） */
  input: AsyncIterable<Uint8Array>;
  /** 单行上限（默认 32 MiB）；按解码后的字符串长度比较，与既有实现同口径 */
  maxFrameBytes?: number;
  log: (line: string) => void;
  onLine: (line: string) => void;
}

export async function readStdinLines(options: StdinFramerOptions): Promise<void> {
  const maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
  const decoder = new TextDecoder();
  let buffer = "";
  let dropping = false; // 超长行的余部：丢弃直到下一个换行
  for await (const chunk of options.input) {
    buffer += decoder.decode(chunk, { stream: true });
    for (;;) {
      const newline = buffer.indexOf("\n");
      if (newline === -1) break;
      const line = buffer.slice(0, newline);
      buffer = buffer.slice(newline + 1);
      if (dropping) {
        dropping = false;
        continue;
      }
      try {
        options.onLine(line);
      } catch (error) {
        options.log(`处理入站行出错：${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (buffer.length > maxFrameBytes) {
      options.log(`入站行超过 ${maxFrameBytes} 字节上限，丢弃该行`);
      buffer = "";
      dropping = true;
    }
  }
  const tail = buffer + decoder.decode();
  if (tail.length > 0 && !dropping) {
    if (tail.length > maxFrameBytes) {
      options.log("入站行超过上限（EOF 前无换行），丢弃");
    } else {
      options.onLine(tail);
    }
  }
  options.log("stdin EOF");
}
