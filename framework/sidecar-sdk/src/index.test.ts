import { expect, test } from "bun:test";
import { createSidecarHost, type SidecarHostOptions } from "./index";
import type { LineWriterOutput } from "./line-writer";

/** 假 stdout（背压可驱动）+ 日志/退出记录器 */
class FakeStdout implements LineWriterOutput {
  readonly chunks: string[] = [];
  private readonly drainListeners: Array<() => void> = [];
  private blocked = false;

  block(): void {
    this.blocked = true;
  }

  write(chunk: string): boolean {
    this.chunks.push(chunk);
    if (this.blocked) {
      this.blocked = false;
      return false;
    }
    return true;
  }

  once(_event: "drain", listener: () => void): this {
    this.drainListeners.push(listener);
    return this;
  }

  drain(): void {
    const listeners = this.drainListeners.splice(0);
    for (const listener of listeners) listener();
  }
}

const tick = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

function makeHost(overrides?: Partial<SidecarHostOptions>) {
  const out = new FakeStdout();
  const logs: string[] = [];
  const exits: number[] = [];
  const host = createSidecarHost({
    appId: "test",
    protocolVersion: 2,
    hello: () => ({ piVersion: "9.9.9" }),
    log: (line) => logs.push(line),
    stdout: out,
    exit: (code) => exits.push(code),
    ...overrides,
  });
  return { host, out, logs, exits };
}

async function* feed(...parts: string[]): AsyncGenerator<Uint8Array> {
  const encoder = new TextEncoder();
  for (const part of parts) yield encoder.encode(part);
}

// ── hello 握手编排 ────────────────────────────────────────────────────

test("hello：SDK 拼应答，键序与线协议逐字一致", async () => {
  const { host, out } = makeHost();
  host.handleLine('/process {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":2}\n']);
});

test("hello：请求里的多余字段不进应答", async () => {
  const { host, out } = makeHost();
  host.handleLine('/process {"op":"hello","extra":1}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":2}\n']);
});

test("hello：未提供内容字段时只有框架字段", async () => {
  const { host, out } = makeHost({ hello: undefined });
  host.handleLine('/process {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"protocolVersion":2}\n']);
});

// 评审 th_48TXF9：hello 回调抛错不能吞掉应答——宿主握手无超时，不应答会
// 永远停在「running 但未 ready」。ok:false 不带 protocolVersion → 宿主按
// 版本不匹配走握手失败路径（kill + 拉黑 + exited(-1)）
test("hello：内容回调抛错 → 应答 ok:false + error，不带 protocolVersion", async () => {
  const { host, out, logs } = makeHost({
    hello: () => {
      throw new Error("boom");
    },
  });
  expect(() => host.handleLine('/process {"op":"hello"}')).not.toThrow();
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":false,"error":"boom"}\n']);
  expect(logs.some((line) => line.includes("hello 内容回调抛错") && line.includes("boom"))).toBe(true);
});

test("hello：抛非 Error 值 → error 取 String(value)，仍应答", async () => {
  const { host, out } = makeHost({
    hello: () => {
      throw "plain failure"; // 故意抛非 Error：error 字段须取 String(value)
    },
  });
  host.handleLine('/process {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":false,"error":"plain failure"}\n']);
});

test("hello：自定义 controlRoute 下抛错应答仍走该路由信封", async () => {
  const { host, out } = makeHost({
    controlRoute: "/ctl",
    hello: () => {
      throw new Error("boom");
    },
  });
  host.handleLine('/ctl {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/ctl {"op":"hello","ok":false,"error":"boom"}\n']);
});

// ── 应用语义回调（SDK 不解释应用词汇）────────────────────────────────

test("非 hello 控制 op：信纸原样交应用回调，SDK 不代答", async () => {
  const { host, out } = makeHost();
  const letters: string[] = [];
  host.onAppControl((letter) => letters.push(letter));
  host.handleLine('/process {"op":"open","id":"s","cwd":"/tmp"}');
  await tick();
  expect(letters).toEqual(['{"op":"open","id":"s","cwd":"/tmp"}']);
  expect(out.chunks).toEqual([]);
});

test("控制行不是合法 JSON：原样交应用（错误应答词汇归应用）", async () => {
  const { host, out } = makeHost();
  const letters: string[] = [];
  host.onAppControl((letter) => letters.push(letter));
  host.handleLine("/process not-json");
  await tick();
  expect(letters).toEqual(["not-json"]);
  expect(out.chunks).toEqual([]);
});

test("控制信纸是 JSON null：不崩，原样交应用", () => {
  const { host } = makeHost();
  const letters: string[] = [];
  host.onAppControl((letter) => letters.push(letter));
  expect(() => host.handleLine("/process null")).not.toThrow();
  expect(letters).toEqual(["null"]);
});

test("会话行：id + 信纸交应用分发回调", () => {
  const { host } = makeHost();
  const dispatched: Array<[string, string]> = [];
  host.onSessionLine((id, letter) => dispatched.push([id, letter]));
  host.handleLine('/sessions/s1 {"type":"get_state"}');
  expect(dispatched).toEqual([["s1", '{"type":"get_state"}']]);
});

test("无前缀行落默认会话（Pi RpcClient 兼容）", () => {
  const { host } = makeHost();
  const dispatched: Array<[string, string]> = [];
  host.onSessionLine((id, letter) => dispatched.push([id, letter]));
  host.handleLine('{"type":"x"}');
  expect(dispatched).toEqual([["default", '{"type":"x"}']]);
});

test("\\r 修剪与空行跳过；未注册回调不崩", async () => {
  const { host, out } = makeHost();
  host.handleLine('/process {"op":"hello"}\r');
  host.handleLine("");
  host.handleLine("\r");
  host.handleLine('/sessions/s {"type":"x"}'); // 未注册会话回调：静默丢弃
  host.handleLine('/process {"op":"open"}'); // 未注册控制回调：静默丢弃
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":2}\n']);
});

// ── 出站写 ───────────────────────────────────────────────────────────

test("write：路由 + 空格 + 信纸 + 换行，Promise 在本行写完时 resolve", async () => {
  const { host, out } = makeHost();
  await host.write("/sessions/s", '{"a":1}');
  expect(out.chunks).toEqual(['/sessions/s {"a":1}\n']);
});

// ── controlRoute 入站参数化（评审 th_HGYX3K：对齐 C++ 语义，不写死 /process）──

test("自定义 controlRoute：入站识别与 hello 出站信封都用它", async () => {
  const control: string[] = [];
  const sessions: Array<[string, string]> = [];
  const { host, out } = makeHost({ controlRoute: "/ctl", hello: () => ({ piVersion: "9.9.9" }) });
  host.onAppControl((letter) => control.push(letter));
  host.onSessionLine((id, letter) => sessions.push([id, letter]));
  host.handleLine('/ctl {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/ctl {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":2}\n']);
  host.handleLine('/ctl {"op":"open","id":"s"}');
  expect(control).toEqual(['{"op":"open","id":"s"}']);
  host.handleLine('/sessions/s {"x":1}');
  expect(sessions).toEqual([["s", '{"x":1}']]);
});

// ── shutdown 编排 ─────────────────────────────────────────────────────

test("shutdown：清理 → flush → exit；背压未放行不退出；幂等", async () => {
  const order: string[] = [];
  const { host, out, logs, exits } = makeHost({
    onCleanup: async () => {
      order.push("cleanup");
    },
    exit: (code) => {
      order.push("exit");
      exits.push(code);
    },
  });
  out.block();
  host.writeLine("/process x");
  const pending = host.shutdown(0);
  await tick();
  // flush 被背压挂住：exit 还没发生
  expect(exits).toEqual([]);
  out.drain();
  await pending;
  expect(order).toEqual(["cleanup", "exit"]);
  expect(exits).toEqual([0]);
  expect(logs).toContain("shutting down");
  expect(out.chunks).toEqual(["/process x\n"]);
  // 幂等：第二次 shutdown 不再清理、不再 exit
  await host.shutdown(1);
  expect(exits).toEqual([0]);
  expect(order).toEqual(["cleanup", "exit"]);
});

// ── start：stdin 循环 + 信号接线 ──────────────────────────────────────

test("start：stdin EOF → shutdown(0)，日志走注入的 log", async () => {
  const { host, logs, exits } = makeHost({ stdin: feed('/process {"op":"hello"}\n') });
  const letters: string[] = [];
  host.onAppControl((letter) => letters.push(letter));
  host.start();
  await tick();
  await tick();
  expect(exits).toEqual([0]);
  expect(logs).toContain("stdin EOF");
  expect(logs).toContain("shutting down");
  expect(letters).toEqual([]); // hello 被 SDK 拦截，不进应用回调
});

// ── start：退出码路径触发断言（评审 th_48TXF9：不只数监听器，要触发）──

/** 永不 EOF 的假 stdin：隔离信号路径，避免 EOF shutdown(0) 抢跑断言 */
const hangingStdin: AsyncIterable<Uint8Array> = {
  [Symbol.asyncIterator]: () => ({
    next: () => new Promise<IteratorResult<Uint8Array>>(() => {}),
  }),
};

/** start 后摘取本测试新增的监听器（断言恰一个），收尾负责摘掉不污染后续 */
function captureAddedListener(signal: "SIGINT" | "SIGTERM" | "uncaughtException", host: { start(): void }) {
  const before: Function[] = [...process.listeners(signal)];
  host.start();
  const added = [...process.listeners(signal)].filter((listener) => !before.includes(listener));
  expect(added).toHaveLength(1);
  return {
    listener: added[0] as (...args: unknown[]) => void,
    cleanup: () => process.removeListener(signal, added[0] as (...args: unknown[]) => void),
  };
}

test("start：SIGINT 触发 → shutdown(0)，退出码 0", async () => {
  const { host, exits, logs } = makeHost({ stdin: hangingStdin });
  const { listener, cleanup } = captureAddedListener("SIGINT", host);
  try {
    listener();
    await tick();
    expect(exits).toEqual([0]);
    expect(logs).toContain("shutting down");
  } finally {
    cleanup();
  }
});

test("start：SIGTERM 触发 → shutdown(0)，退出码 0", async () => {
  const { host, exits, logs } = makeHost({ stdin: hangingStdin });
  const { listener, cleanup } = captureAddedListener("SIGTERM", host);
  try {
    listener();
    await tick();
    expect(exits).toEqual([0]);
    expect(logs).toContain("shutting down");
  } finally {
    cleanup();
  }
});

test("start：uncaughtException 触发 → 记日志 + shutdown(1)，退出码 1", async () => {
  const { host, exits, logs } = makeHost({ stdin: hangingStdin });
  const { listener, cleanup } = captureAddedListener("uncaughtException", host);
  try {
    listener(new Error("boom"));
    await tick();
    expect(exits).toEqual([1]);
    expect(logs.some((line) => line.includes("uncaught exception:") && line.includes("boom"))).toBe(true);
    expect(logs).toContain("shutting down");
  } finally {
    cleanup();
  }
});

test("start：stdin 读取失败 → 记日志 + shutdown(1)，退出码 1", async () => {
  const failingStdin: AsyncIterable<Uint8Array> = {
    [Symbol.asyncIterator]: () => ({
      next: () => Promise.reject(new Error("io broken")),
    }),
  };
  const { host, exits, logs } = makeHost({ stdin: failingStdin });
  host.start();
  await tick();
  await tick();
  expect(exits).toEqual([1]);
  expect(logs.some((line) => line.includes("stdin 读取失败") && line.includes("io broken"))).toBe(true);
  expect(logs).toContain("shutting down");
});
