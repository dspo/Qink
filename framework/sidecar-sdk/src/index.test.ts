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
    protocolVersion: 3,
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

/** 记录调用参数的假 channels（open/close 可分别注入行为） */
function makeChannels(behaviour?: {
  open?: (address: string, params: Record<string, unknown>) => void | Promise<void>;
  close?: (address: string, params: Record<string, unknown>) => void | Promise<void>;
}) {
  const opens: Array<[string, Record<string, unknown>]> = [];
  const closes: Array<[string, Record<string, unknown>]> = [];
  const channels = {
    open: (address: string, params: Record<string, unknown>) => {
      opens.push([address, params]);
      return behaviour?.open?.(address, params);
    },
    close: (address: string, params: Record<string, unknown>) => {
      closes.push([address, params]);
      return behaviour?.close?.(address, params);
    },
  };
  return { channels, opens, closes };
}

// ── hello 握手编排 ────────────────────────────────────────────────────

test("hello：SDK 拼应答，键序与线协议逐字一致", async () => {
  const { host, out } = makeHost();
  host.handleLine('/process {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":3}\n']);
});

test("hello：请求里的多余字段不进应答", async () => {
  const { host, out } = makeHost();
  host.handleLine('/process {"op":"hello","extra":1}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":3}\n']);
});

test("hello：未提供内容字段时只有框架字段", async () => {
  const { host, out } = makeHost({ hello: undefined });
  host.handleLine('/process {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"protocolVersion":3}\n']);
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

test("非 hello 控制 op：负载原样交应用回调，SDK 不代答", async () => {
  const { host, out } = makeHost();
  const payloads: string[] = [];
  host.onAppControl((payload) => payloads.push(payload));
  host.handleLine('/process {"op":"open","id":"s","cwd":"/tmp"}');
  await tick();
  expect(payloads).toEqual(['{"op":"open","id":"s","cwd":"/tmp"}']);
  expect(out.chunks).toEqual([]);
});

test("控制行不是合法 JSON：原样交应用（错误应答词汇归应用）", async () => {
  const { host, out } = makeHost();
  const payloads: string[] = [];
  host.onAppControl((payload) => payloads.push(payload));
  host.handleLine("/process not-json");
  await tick();
  expect(payloads).toEqual(["not-json"]);
  expect(out.chunks).toEqual([]);
});

test("控制负载是 JSON null：不崩，原样交应用", () => {
  const { host } = makeHost();
  const payloads: string[] = [];
  host.onAppControl((payload) => payloads.push(payload));
  expect(() => host.handleLine("/process null")).not.toThrow();
  expect(payloads).toEqual(["null"]);
});

// ── 数据面：onChannelMessage（地址原样，空串 = 公共频道）─────────────

test("数据面：地址 + 负载交 onChannelMessage（v3：地址就是频道地址）", () => {
  const { host } = makeHost();
  const dispatched: Array<[string, string]> = [];
  host.onChannelMessage((address, payload) => dispatched.push([address, payload]));
  host.handleLine('s1 {"type":"get_state"}');
  expect(dispatched).toEqual([["s1", '{"type":"get_state"}']]);
});

test("数据面：v2 的 /sessions/<id> 整个是地址（前缀不再剥）", () => {
  const { host } = makeHost();
  const dispatched: Array<[string, string]> = [];
  host.onChannelMessage((address, payload) => dispatched.push([address, payload]));
  host.handleLine('/sessions/s1 {"type":"get_state"}');
  expect(dispatched).toEqual([["/sessions/s1", '{"type":"get_state"}']]);
});

test("数据面：无空格整帧 → 地址空串（公共频道）+ 整行负载", () => {
  const { host } = makeHost();
  const dispatched: Array<[string, string]> = [];
  host.onChannelMessage((address, payload) => dispatched.push([address, payload]));
  host.handleLine('{"type":"x"}');
  host.handleLine(" 1 + 2"); // frameLine("", "1 + 2") 的形状：前导空格 = 空地址
  expect(dispatched).toEqual([
    ["", '{"type":"x"}'],
    ["", "1 + 2"],
  ]);
});

test("\\r 修剪与空行跳过；未注册回调不崩", async () => {
  const { host, out } = makeHost();
  host.handleLine('/process {"op":"hello"}\r');
  host.handleLine("");
  host.handleLine("\r");
  host.handleLine('s {"type":"x"}'); // 未注册数据面回调：静默丢弃
  host.handleLine('/process {"op":"open"}'); // 未注册控制回调：静默丢弃
  await tick();
  expect(out.chunks).toEqual(['/process {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":3}\n']);
});

// ── /host 频道面编排：channel.open / channel.close ─────────────────────

test("channel.open：调 channels.open(address, params)，应答 ok:true", async () => {
  const { channels, opens, closes } = makeChannels();
  const { host, out } = makeHost({ channels });
  host.handleLine('/host {"op":"channel.open","address":"s1","params":{"cwd":"/tmp"}}');
  // 回调的同步段在 handleLine 内即跑（async 函数到首个 await 前都是同步的），
  // 被推迟的只有应答：回调 settle 后才写
  expect(opens).toEqual([["s1", { cwd: "/tmp" }]]);
  expect(out.chunks).toEqual([]);
  await tick();
  expect(opens).toEqual([["s1", { cwd: "/tmp" }]]);
  expect(closes).toEqual([]);
  expect(out.chunks).toEqual(['/host {"op":"channel.open","address":"s1","ok":true}\n']);
});

test("channel.open：params 缺省为空对象；非对象 params 也归一为空对象", async () => {
  const { channels, opens } = makeChannels();
  const { host } = makeHost({ channels });
  host.handleLine('/host {"op":"channel.open","address":"a"}');
  host.handleLine('/host {"op":"channel.open","address":"b","params":"oops"}');
  await tick();
  expect(opens).toEqual([
    ["a", {}],
    ["b", {}],
  ]);
});

test("channel.open：回调抛错 → ok:false + 错误原话，记日志", async () => {
  const { channels } = makeChannels({
    open: () => {
      throw new Error("no such cwd");
    },
  });
  const { host, out, logs } = makeHost({ channels });
  expect(() => host.handleLine('/host {"op":"channel.open","address":"s1"}')).not.toThrow();
  await tick();
  expect(out.chunks).toEqual(['/host {"op":"channel.open","address":"s1","ok":false,"error":"no such cwd"}\n']);
  expect(logs.some((line) => line.includes("channel.open") && line.includes("s1") && line.includes("no such cwd"))).toBe(true);
});

test("channel.open：抛非 Error 值 → error 取 String(value)", async () => {
  const { channels } = makeChannels({
    open: async () => {
      throw "plain failure";
    },
  });
  const { host, out } = makeHost({ channels });
  host.handleLine('/host {"op":"channel.open","address":"s1"}');
  await tick();
  expect(out.chunks).toEqual(['/host {"op":"channel.open","address":"s1","ok":false,"error":"plain failure"}\n']);
});

test("channel.open：没有提供 channels → ok:false + channels not supported", async () => {
  const { host, out } = makeHost();
  host.handleLine('/host {"op":"channel.open","address":"s1"}');
  await tick();
  expect(out.chunks).toEqual(['/host {"op":"channel.open","address":"s1","ok":false,"error":"channels not supported"}\n']);
});

test("channel.close：调 channels.close(address, params)，应答 ok:true；抛错 / 无 channels 同 open", async () => {
  const { channels, closes } = makeChannels();
  const ok = makeHost({ channels });
  ok.host.handleLine('/host {"op":"channel.close","address":"s1","params":{"graceMs":0}}');
  await tick();
  expect(closes).toEqual([["s1", { graceMs: 0 }]]);
  expect(ok.out.chunks).toEqual(['/host {"op":"channel.close","address":"s1","ok":true}\n']);

  const failing = makeChannels({
    close: () => {
      throw new Error("busy");
    },
  });
  const bad = makeHost({ channels: failing.channels });
  bad.host.handleLine('/host {"op":"channel.close","address":"s2"}');
  await tick();
  expect(bad.out.chunks).toEqual(['/host {"op":"channel.close","address":"s2","ok":false,"error":"busy"}\n']);

  const none = makeHost();
  none.host.handleLine('/host {"op":"channel.close","address":"s3"}');
  await tick();
  expect(none.out.chunks).toEqual(['/host {"op":"channel.close","address":"s3","ok":false,"error":"channels not supported"}\n']);
});

test("channel.open：回调 resolve 之前写到同一频道的行先于应答出去（同一 stdout 顺序）", async () => {
  // 应用在 open 里先重放历史 / 报 loading，再 resolve：宿主收到 ok:true 时已能看到它们
  const { channels } = makeChannels({
    open: async (address) => {
      void okHost.write(address, '{"type":"replay","n":1}');
      await okHost.write(address, '{"type":"replay","n":2}');
      await okHost.channelState(address, "loading", { summary: "装载中" });
    },
  });
  const { host: okHost, out } = makeHost({ channels });
  okHost.handleLine('/host {"op":"channel.open","address":"s1"}');
  await tick();
  await tick();
  expect(out.chunks).toEqual([
    's1 {"type":"replay","n":1}\n',
    's1 {"type":"replay","n":2}\n',
    '/host {"op":"channel.state","address":"s1","state":"loading","summary":"装载中"}\n',
    '/host {"op":"channel.open","address":"s1","ok":true}\n',
  ]);
});

test("channel.close：this 绑回 channels 对象（方法语法里用到 this 不丢）", async () => {
  const opened = new Set<string>();
  const channels = {
    open(address: string) {
      opened.add(address);
    },
    close(address: string) {
      expect(this).toBe(channels);
      opened.delete(address);
    },
  };
  const { host, out } = makeHost({ channels });
  host.handleLine('/host {"op":"channel.open","address":"s1"}');
  await tick();
  host.handleLine('/host {"op":"channel.close","address":"s1"}');
  await tick();
  expect([...opened]).toEqual([]);
  expect(out.chunks).toEqual([
    '/host {"op":"channel.open","address":"s1","ok":true}\n',
    '/host {"op":"channel.close","address":"s1","ok":true}\n',
  ]);
});

test("/host：未知 op → 应答 {op, ok:false, error:unknown host op}", async () => {
  const { channels } = makeChannels();
  const { host, out } = makeHost({ channels });
  host.handleLine('/host {"op":"metrics","name":"x","value":1}');
  await tick();
  expect(out.chunks).toEqual(['/host {"op":"metrics","ok":false,"error":"unknown host op"}\n']);
});

test("/host：不是合法 JSON / 读不出 op → op 为 null 的 unknown host op 应答", async () => {
  const { host, out } = makeHost();
  host.handleLine("/host not-json");
  host.handleLine("/host null");
  await tick();
  expect(out.chunks).toEqual([
    '/host {"op":null,"ok":false,"error":"unknown host op"}\n',
    '/host {"op":null,"ok":false,"error":"unknown host op"}\n',
  ]);
});

test("/host：channel.open 地址不是字符串 → ok:false + address must be a string", async () => {
  const { channels, opens } = makeChannels();
  const { host, out } = makeHost({ channels });
  host.handleLine('/host {"op":"channel.open","address":42}');
  host.handleLine('/host {"op":"channel.close"}');
  await tick();
  expect(opens).toEqual([]);
  expect(out.chunks).toEqual([
    '/host {"op":"channel.open","address":42,"ok":false,"error":"address must be a string"}\n',
    '/host {"op":"channel.close","ok":false,"error":"address must be a string"}\n',
  ]);
});

test("/host 帧不进数据面也不进控制面回调", async () => {
  const { channels } = makeChannels();
  const { host, out } = makeHost({ channels });
  const data: Array<[string, string]> = [];
  const control: string[] = [];
  host.onChannelMessage((address, payload) => data.push([address, payload]));
  host.onAppControl((payload) => control.push(payload));
  host.handleLine('/host {"op":"channel.open","address":"s1"}');
  await tick();
  expect(data).toEqual([]);
  expect(control).toEqual([]);
  expect(out.chunks).toEqual(['/host {"op":"channel.open","address":"s1","ok":true}\n']);
});

// ── 出站写 ───────────────────────────────────────────────────────────

test("write：地址 + 空格 + 负载 + 换行，Promise 在本行写完时 resolve", async () => {
  const { host, out } = makeHost();
  await host.write("s1", '{"a":1}');
  expect(out.chunks).toEqual(['s1 {"a":1}\n']);
});

// ── channelState：报告状态（/host channel.state）──────────────────────

test("channelState：地址 + 状态，不带可选键", async () => {
  const { host, out } = makeHost();
  await host.channelState("s1", "running");
  expect(out.chunks).toEqual(['/host {"op":"channel.state","address":"s1","state":"running"}\n']);
});

test("channelState：summary / lastActiveAt / data 在场才带，键序即线协议键序", async () => {
  const { host, out } = makeHost();
  await host.channelState("s1", "waiting", { summary: "等你确认", lastActiveAt: 1765776000000, data: { turn: 3 } });
  expect(out.chunks).toEqual([
    '/host {"op":"channel.state","address":"s1","state":"waiting","summary":"等你确认","lastActiveAt":1765776000000,"data":{"turn":3}}\n',
  ]);
});

test("channelState：只带部分键；data 空对象视为不在场", async () => {
  const { host, out } = makeHost();
  await host.channelState("s1", "error", { data: {} });
  await host.channelState("s1", "ready", { lastActiveAt: 1 });
  await host.channelState("", "loading", { summary: "公共频道" });
  expect(out.chunks).toEqual([
    '/host {"op":"channel.state","address":"s1","state":"error"}\n',
    '/host {"op":"channel.state","address":"s1","state":"ready","lastActiveAt":1}\n',
    '/host {"op":"channel.state","address":"","state":"loading","summary":"公共频道"}\n',
  ]);
});

// ── emitEvent：上报宿主事件/事实（/host event）─────────────────────────

test("emitEvent：省略 opts 只写 op 与 name（/host event）", async () => {
  const { host, out } = makeHost();
  await host.emitEvent("steer.attentionCleared");
  expect(out.chunks).toEqual(['/host {"op":"event","name":"steer.attentionCleared"}\n']);
});

test("emitEvent：address / summary / data 在场才带，键序即线协议键序", async () => {
  const { host, out } = makeHost();
  await host.emitEvent("steer.workFailed", { address: "s1", summary: "provider exploded", data: { turn: 3 } });
  await host.emitEvent("steer.attention", { address: "s1", summary: "1 个待答提问" });
  await host.emitEvent("steer.attention", { address: "", data: {} });
  expect(out.chunks).toEqual([
    '/host {"op":"event","address":"s1","name":"steer.workFailed","summary":"provider exploded","data":{"turn":3}}\n',
    '/host {"op":"event","address":"s1","name":"steer.attention","summary":"1 个待答提问"}\n',
    '/host {"op":"event","name":"steer.attention"}\n',
  ]);
});

test("emitEvent：与 channelState 同形串行 flush（背压未放行前不 resolve，前一行写完才写）", async () => {
  const { host, out } = makeHost();
  out.block();
  let firstResolved = false;
  let secondResolved = false;
  const first = host.emitEvent("steer.attention", { address: "s1", summary: "等你确认" }).then(() => (firstResolved = true));
  const second = host.emitEvent("steer.attentionCleared", { address: "s1" }).then(() => (secondResolved = true));
  await tick();
  // 第一行被背压挂住：emitEvent 的 Promise 未 resolve，第二行也还没写出
  expect(firstResolved).toBe(false);
  expect(secondResolved).toBe(false);
  expect(out.chunks).toEqual(['/host {"op":"event","address":"s1","name":"steer.attention","summary":"等你确认"}\n']);
  out.drain();
  await first;
  await second;
  expect(firstResolved).toBe(true);
  expect(secondResolved).toBe(true);
  expect(out.chunks).toEqual([
    '/host {"op":"event","address":"s1","name":"steer.attention","summary":"等你确认"}\n',
    '/host {"op":"event","address":"s1","name":"steer.attentionCleared"}\n',
  ]);
});

// ── controlRoute 入站参数化（评审 th_HGYX3K：对齐 C++ 语义，不写死 /process）──

test("自定义 controlRoute：入站识别与 hello 出站信封都用它；缺省 /process 退为数据面", async () => {
  const control: string[] = [];
  const data: Array<[string, string]> = [];
  const { host, out } = makeHost({ controlRoute: "/ctl", hello: () => ({ piVersion: "9.9.9" }) });
  host.onAppControl((payload) => control.push(payload));
  host.onChannelMessage((address, payload) => data.push([address, payload]));
  host.handleLine('/ctl {"op":"hello"}');
  await tick();
  expect(out.chunks).toEqual(['/ctl {"op":"hello","ok":true,"piVersion":"9.9.9","protocolVersion":3}\n']);
  host.handleLine('/ctl {"op":"open","id":"s"}');
  expect(control).toEqual(['{"op":"open","id":"s"}']);
  host.handleLine('/process {"op":"hello"}'); // 不是本应用的 controlRoute：只是个叫 /process 的地址
  host.handleLine('captain/run {"x":1}');
  expect(data).toEqual([
    ["/process", '{"op":"hello"}'],
    ["captain/run", '{"x":1}'],
  ]);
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
  const payloads: string[] = [];
  host.onAppControl((payload) => payloads.push(payload));
  host.start();
  await tick();
  await tick();
  expect(exits).toEqual([0]);
  expect(logs).toContain("stdin EOF");
  expect(logs).toContain("shutting down");
  expect(payloads).toEqual([]); // hello 被 SDK 拦截，不进应用回调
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
