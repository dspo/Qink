/**
 * 入口装配的用例：用 SDK 的 stdin / stdout / exit 注入面驱动，验证
 * 「公共频道收到一行算式 → 写出一行结果」的帧形状逐字正确（address 为空
 * 的帧体恰是「空格 + 结果」），以及 hello 握手版本与 manifest 一致。
 * 算式本身的正确性归 calc.test.ts，这里只放几条代表值。
 */
import { expect, test } from "bun:test";
import type { LineWriterOutput } from "@steer/sidecar-sdk";
import { createCalcHost } from "./main";

/** 假 stdout：收集写出块，恒不背压 */
class FakeStdout implements LineWriterOutput {
  readonly chunks: string[] = [];

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    return true;
  }

  once(_event: "drain", _listener: () => void): this {
    return this;
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function makeCalc(stdin?: AsyncIterable<Uint8Array>) {
  const out = new FakeStdout();
  const logs: string[] = [];
  const exits: number[] = [];
  const host = createCalcHost({ stdin, stdout: out, exit: (code) => exits.push(code), log: (line) => logs.push(line) });
  return { host, out, logs, exits };
}

async function* feed(text: string): AsyncGenerator<Uint8Array> {
  yield new TextEncoder().encode(text);
}

test("hello：SDK 代答，protocolVersion 1（与 subapps/calc.ts 一致）", async () => {
  const { host, out } = makeCalc();
  host.handleLine('/process {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"protocolVersion":1}\n']);
});

test("公共频道帧 \" <算式>\" → 回帧 \" <结果>\"，一行换一行", async () => {
  const { host, out } = makeCalc();
  host.handleLine(" 1 + 2 * 3");
  host.handleLine(" (2 + 3) * 4");
  host.handleLine(" -5 / 2");
  await tick();
  expect(out.chunks).toEqual([" 7\n", " 20\n", " -2.5\n"]);
});

test("算式出错也是一行正常结果帧：错误：…", async () => {
  const { host, out } = makeCalc();
  host.handleLine(" 1 /");
  host.handleLine(" 1 / 0");
  await tick();
  expect(out.chunks).toEqual([" 错误：意外结尾：还差一个数字或「(」（第 4 个字符）\n", " 错误：除数为零（「/」在第 3 个字符）\n"]);
});

test("负载自带前导空白（宿主拼帧时多出的空格）被 trim", async () => {
  const { host, out } = makeCalc();
  host.handleLine("  1 + 2 ");
  await tick();
  expect(out.chunks).toEqual([" 3\n"]);
});

// 协议 v3：按第一个空格切地址——只有无空格整帧才是公共频道（地址 ""）；带空格的
// 裸行会被切成「地址 + 负载」，所以宿主给公共频道拼帧必须带前导空格（如上）
test("无空格裸行落公共频道；带空格裸行按首空格切成地址 + 负载（v3）", async () => {
  const { host, out } = makeCalc();
  host.handleLine("2*3");
  await tick();
  expect(out.chunks).toEqual([" 6\n"]);
  out.chunks.length = 0;
  host.handleLine("2 * 3"); // 地址 "2"、负载 "* 3"：算式出错，错误帧仍回公共频道（演示不认地址）
  await tick();
  expect(out.chunks).toHaveLength(1);
  expect(out.chunks[0]?.startsWith(" 错误：")).toBe(true);
});

/** start() 会往 process 挂 SIGINT / SIGTERM / uncaughtException 监听；收尾摘掉本测试新增的，不污染测试进程 */
const START_SIGNALS = ["SIGINT", "SIGTERM", "uncaughtException"] as const;

function startAndTrack(host: { start(): void }): () => void {
  type SignalName = (typeof START_SIGNALS)[number];
  const before = new Map<SignalName, Function[]>(START_SIGNALS.map((name) => [name, [...process.listeners(name)]]));
  host.start();
  const added = START_SIGNALS.flatMap((name) =>
    [...process.listeners(name)].filter((listener) => !before.get(name)?.includes(listener)).map((listener) => [name, listener] as const),
  );
  return () => {
    for (const [name, listener] of added) process.removeListener(name, listener);
  };
}

test("start：stdin 多行帧 → 逐行结果，EOF 后 exit(0)", async () => {
  const { host, out, logs, exits } = makeCalc(feed(" 1 + 2 * 3\n (2 + 3) * 4\n 1 /\n"));
  const cleanup = startAndTrack(host);
  try {
    await tick();
    await tick();
    expect(out.chunks).toEqual([" 7\n", " 20\n", " 错误：意外结尾：还差一个数字或「(」（第 4 个字符）\n"]);
    expect(exits).toEqual([0]);
    expect(logs).toContain("stdin EOF");
  } finally {
    cleanup();
  }
});
