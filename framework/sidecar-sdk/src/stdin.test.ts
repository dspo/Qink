import { expect, test } from "bun:test";
import { readStdinLines } from "./stdin";

const encoder = new TextEncoder();

async function* feed(...parts: Array<string | Uint8Array>): AsyncGenerator<Uint8Array> {
  for (const part of parts) {
    yield typeof part === "string" ? encoder.encode(part) : part;
  }
}

async function collect(
  input: AsyncIterable<Uint8Array>,
  maxFrameBytes?: number,
  onLine?: (line: string) => void,
): Promise<{ lines: string[]; logs: string[] }> {
  const lines: string[] = [];
  const logs: string[] = [];
  await readStdinLines({
    input,
    maxFrameBytes,
    log: (line) => logs.push(line),
    onLine: (line) => {
      lines.push(line);
      onLine?.(line);
    },
  });
  return { lines, logs };
}

test("跨 chunk 切行：多字节字符被劈开也不乱码（TextDecoder 流式）", async () => {
  const full = encoder.encode("中文\nok\n");
  // 「中」3 字节，slice(0,4) 把「文」劈成两半
  const { lines } = await collect(feed(full.slice(0, 4), full.slice(4)));
  expect(lines).toEqual(["中文", "ok"]);
});

test("一个 chunk 多行按序投递", async () => {
  const { lines } = await collect(feed("a\nb\nc\n"));
  expect(lines).toEqual(["a", "b", "c"]);
});

test("未终结半行超限：丢到下一个换行，后续正常行不失步", async () => {
  const { lines, logs } = await collect(feed("x".repeat(20), "rest\nok\n"), 16);
  expect(lines).toEqual(["ok"]);
  expect(logs).toContain("入站行超过 16 字节上限，丢弃该行");
});

test("带换行的完整超限行原样投递（上限只约束未终结余部，既有语义锁定）", async () => {
  const long = "y".repeat(30);
  const { lines } = await collect(feed(`${long}\n`), 16);
  expect(lines).toEqual([long]);
});

test("EOF 尾行（无换行）照常投递，并记 stdin EOF", async () => {
  const { lines, logs } = await collect(feed("tail"));
  expect(lines).toEqual(["tail"]);
  expect(logs).toContain("stdin EOF");
});

test("EOF 尾行超限：丢弃并记日志", async () => {
  // 缓冲恰好贴限（循环内不触发丢弃）；尾部不完整多字节在 EOF flush 成 U+FFFD，
  // 尾行因此越限——这是「EOF 前无换行」丢弃日志的可达路径
  const bytes = new Uint8Array([...encoder.encode("z".repeat(16)), 0xe4, 0xb8]);
  const { lines, logs } = await collect(feed(bytes), 16);
  expect(lines).toEqual([]);
  expect(logs).toContain("入站行超过上限（EOF 前无换行），丢弃");
});

test("丢弃态下 EOF：余部不投递", async () => {
  const { lines } = await collect(feed("x".repeat(20), "rest"), 16);
  expect(lines).toEqual([]);
});

test("onLine 抛错记日志，不中断后续行", async () => {
  const { lines, logs } = await collect(feed("bad\nok\n"), undefined, (line) => {
    if (line === "bad") throw new Error("boom");
  });
  expect(lines).toEqual(["bad", "ok"]);
  expect(logs).toContain("处理入站行出错：boom");
});

test("空行也投递（跳空行是分发层的事，分帧层不解释负载）", async () => {
  const { lines } = await collect(feed("\n\n"));
  expect(lines).toEqual(["", ""]);
});
