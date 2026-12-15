import { describe, expect, test } from "bun:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { DEFAULT_SESSION_ID, PROCESS_ROUTE, frameLine, parseFrame, type SessionLiveState } from "@steer/pi-contracts";
import { Mux, type MirrorFactory, type RuntimeFactory, type RuntimeFact, type SessionRuntime } from "./mux";
import { chatCwd } from "./settings";
import { UIDialogChannel, registerAttachChannel } from "./ui-channel";
import {
  parseSubagentMirrorAddress,
  SubagentMirror,
  type SubagentMirrorFace,
  type SubagentMirrorRecord,
  type SubagentMirrorResolution,
  type SubagentMirrorSource,
} from "./subagent-mirror";

/** 假 runtime：记录信纸与释放次数，出站原样回声（复用器加信封后可断言归属） */
class FakeRuntime implements SessionRuntime {
  readonly letters: string[] = [];
  disposedCount = 0;
  gracefulCount = 0;
  sleepableOverride: boolean | null = null;
  liveOverride: SessionLiveState | null = null;
  activeMarks = 0;
  clock: (() => number) | null = null;
  pending: unknown[] = [];
  /** 在途一轮的事件行（真实实现见 runtime.ts 的本轮缓存） */
  replay: string[] = [];
  /** 领域事实队列（真实实现见 runtime.ts 的 agent_settled 记录）；drainFacts 取走清空 */
  facts: RuntimeFact[] = [];
  drainFactsCalls = 0;
  /**
   * 只读镜像通道的数据源接缝（真实实现见 runtime.ts 的 `subagentMirror`）：
   * 镜像测试用它验证「只查询已活着的 captain」这条纪律。
   */
  subagentMirror?: SubagentMirrorSource;

  constructor(
    readonly id: string,
    readonly cwd: string,
    private readonly out: (line: string) => void,
  ) {}

  handleLetter(letter: string): void {
    this.letters.push(letter);
    this.out(JSON.stringify({ echo: letter }));
  }

  dispose(): void {
    this.disposedCount += 1;
  }

  get sleepable(): boolean {
    return this.sleepableOverride ?? true;
  }

  liveState(): SessionLiveState {
    if (this.liveOverride) return this.liveOverride;
    return {
      running: !this.sleepable,
      turnRunning: !this.sleepable,
      bashRunning: false,
      compacting: false,
      pendingUICount: this.pending.length,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: false,
      lastActiveAt: 1_000_000,
    };
  }

  markActive(): void {
    this.activeMarks += 1;
    if (this.liveOverride)
      this.liveOverride = { ...this.liveOverride, lastActiveAt: this.clock ? this.clock() : 1_000_000 };
  }

  async gracefulDispose(_graceMs: number): Promise<void> {
    this.gracefulCount += 1;
    this.dispose();
  }

  pendingUIRequests(): unknown[] {
    return this.pending;
  }

  turnReplayLines(): string[] {
    return this.replay;
  }

  drainFacts(): RuntimeFact[] {
    this.drainFactsCalls += 1;
    return this.facts.splice(0);
  }
}

interface Harness {
  mux: Mux;
  emitted: string[];
  runtimes: FakeRuntime[];
  clock: { value: number };
  /** 注入的内存读数：readings 非空时按次弹出，否则取 value */
  memory: { value: number; readings: number[] };
  quitted: () => number;
  setFailAttachments: (value: boolean) => void;
}

function setup(
  options: {
    idleSleepMs?: number;
    exitIdleMs?: number;
    piVersion?: string;
    recycleMemoryMB?: number;
    activityHeartbeatMs?: number;
    /** 只读镜像通道工厂（生产接线见 run.ts） */
    mirror?: MirrorFactory;
    /** 覆盖 channel.open 缺省 cwd 的回退（缺省是 settings 的 chatCwd） */
    chatCwd?: () => string;
  } = {},
): Harness {
  const emitted: string[] = [];
  const runtimes: FakeRuntime[] = [];
  const clock = { value: 1_000_000 };
  const memory = { value: 0, readings: [] as number[] };
  let quits = 0;
  // 置为 true 时工厂拒绝创建（附着失败路径的测试用）
  let failAttachments = false;
  const factory: RuntimeFactory = async (address, cwd, out) => {
    if (failAttachments) throw new Error("attach exploded");
    if (address.includes("/")) {
      // 硬闸的地基：带 `/` 的地址绝不该递到这里（镜像地址由 mirror 工厂接手）
      throw new Error(`factory must never see a mirror address: ${address}`);
    }
    const runtime = new FakeRuntime(address, cwd, out);
    runtime.clock = () => clock.value;
    runtimes.push(runtime);
    return runtime;
  };
  const mux = new Mux({
    factory,
    ...(options.mirror ? { mirror: options.mirror } : {}),
    ...(options.chatCwd ? { chatCwd: options.chatCwd } : {}),
    emit: (line) => emitted.push(line),
    log: () => {},
    piVersion: options.piVersion ?? "test",
    idleSleepMs: options.idleSleepMs,
    exitIdleMs: options.exitIdleMs,
    recycleMemoryMB: options.recycleMemoryMB,
    activityHeartbeatMs: options.activityHeartbeatMs,
    readMemoryMB: () => (memory.readings.length > 0 ? (memory.readings.shift() as number) : memory.value),
    onQuit: () => {
      quits += 1;
    },
    now: () => clock.value,
  });
  return {
    mux,
    emitted,
    runtimes,
    clock,
    memory,
    quitted: () => quits,
    setFailAttachments: (v: boolean) => (failAttachments = v),
  };
}

/** 让 open/重新附着这类异步路径落定 */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0));
}

// ── 帧的读法：录制 emit 的行，按 parseFrame 解析后断言 ──────────────────

type Notice = Record<string, unknown>;

/** /host 帧的负载（channel.state 等），按出站顺序 */
function hostNotices(emitted: string[]): Notice[] {
  return emitted
    .map((line) => parseFrame(line))
    .filter((frame) => frame.kind === "host")
    .map((frame) => JSON.parse(frame.payload) as Notice);
}

/** 某频道（缺省全部）的 channel.state 通知 */
function channelStates(emitted: string[], address?: string): Notice[] {
  return hostNotices(emitted).filter(
    (notice) => notice.op === "channel.state" && (address === undefined || notice.address === address),
  );
}

/** 某频道（缺省全部）的 /host event 通知 */
function eventNotices(emitted: string[], address?: string): Notice[] {
  return hostNotices(emitted).filter(
    (notice) => notice.op === "event" && (address === undefined || notice.address === address),
  );
}

/** 发到某信封地址上的数据帧负载（公共频道传 ""） */
function dataPayloads(emitted: string[], envelope: string): string[] {
  return emitted
    .map((line) => parseFrame(line))
    .filter((frame) => frame.kind === "data" && frame.address === envelope)
    .map((frame) => frame.payload);
}

/** 发到某信封地址上的 Pi 应答（按 id 找） */
function responsesOn(emitted: string[], envelope: string): Notice[] {
  return dataPayloads(emitted, envelope)
    .map((payload) => JSON.parse(payload) as Notice)
    .filter((message) => message.type === "response");
}

describe("控制路由 /process 只剩 hello", () => {
  test("hello 回 SDK 版本与协议版本 3，带 /process 前缀", () => {
    const h = setup({ piVersion: "1.5.0" });
    h.mux.handleLine('/process {"op":"hello"}');
    expect(h.emitted).toEqual(['/process {"op":"hello","ok":true,"piVersion":"1.5.0","protocolVersion":3}']);
    expect(h.emitted[0]!.startsWith(PROCESS_ROUTE + " ")).toBe(true);
  });

  test("开/关/状态不再是控制 op：/process 收到只记日志，不代答（应答面随频道化退役）", () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    h.mux.handleLine('/process {"op":"status","id":"s1"}');
    h.mux.handleLine('/process not-json');
    expect(h.emitted).toEqual([]);
    expect(h.runtimes).toHaveLength(0);
  });
});

describe("频道面 /host：channel.open / channel.close（SDK 编排应答，复用器只提供语义）", () => {
  test("open 建立会话，cwd 传给工厂；复用器自己不写应答", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    expect(h.runtimes).toHaveLength(1);
    expect(h.runtimes[0]!.cwd).toBe("/tmp/proj");
    // 应答归 sidecar-sdk：/host 上没有任何 open / close 应答
    expect(hostNotices(h.emitted).filter((notice) => notice.op !== "channel.state")).toEqual([]);
  });

  test("open 不带 cwd（缺省或空串）→ 工厂收到的 cwd 是 chatCwd()", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "a", {});
    await h.mux.handleHostOp("channel.open", "b", { cwd: "" });
    expect(h.runtimes.map((runtime) => runtime.cwd)).toEqual([chatCwd(), chatCwd()]);
  });

  test("open 的 cwd 回退可注入（宿主给的状态根不同时 run.ts 可换）", async () => {
    const h = setup({ chatCwd: () => "/state/__chat__" });
    await h.mux.handleHostOp("channel.open", "a");
    expect(h.runtimes[0]!.cwd).toBe("/state/__chat__");
  });

  test("close 立即释放 runtime，会话条目保留供重新附着", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(0);
    expect(h.mux.entryCount).toBe(1);
    expect(hostNotices(h.emitted).filter((notice) => notice.op !== "channel.state")).toEqual([]);
  });

  test("close 未知地址也 resolve（幂等）", async () => {
    const h = setup();
    await expect(h.mux.handleHostOp("channel.close", "ghost", {})).resolves.toBeUndefined();
    expect(h.mux.entryCount).toBe(0);
  });

  test("handleLine 直驱 /host：认得出的频道 op 走同一条路，认不出的只记日志", async () => {
    const h = setup();
    h.mux.handleLine('/host {"op":"channel.open","address":"s1","params":{"cwd":"/tmp/proj"}}');
    await settle();
    expect(h.runtimes).toHaveLength(1);
    h.mux.handleLine('/host {"op":"metrics","name":"x"}');
    h.mux.handleLine('/host not-json');
    expect(hostNotices(h.emitted)).toEqual([]);
    // 失败的 op 直驱也只记日志（SDK 路径由 SDK 回 ok:false）
    h.mux.handleLine('/host {"op":"channel.open","address":"we/ird","params":{}}');
    await settle();
    expect(h.runtimes).toHaveLength(1);
  });

  test("/host 帧的 params 缺省或非对象归一为空对象；地址不是字符串不认", async () => {
    const h = setup({ chatCwd: () => "/state/__chat__" });
    h.mux.handleLine('/host {"op":"channel.open","address":"a"}');
    h.mux.handleLine('/host {"op":"channel.open","address":"b","params":"oops"}');
    h.mux.handleLine('/host {"op":"channel.close","address":42}');
    await settle();
    expect(h.runtimes.map((runtime) => runtime.id)).toEqual(["a", "b"]);
    expect(h.runtimes.every((runtime) => runtime.cwd === "/state/__chat__")).toBe(true);
  });
});

describe("终止契约：close 的 graceMs 路径", () => {
  test("close graceMs=0 立即释放（不走优雅路径）", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    h.runtimes[0]!.sleepableOverride = false;
    await h.mux.handleHostOp("channel.close", "s1", { graceMs: 0 });
    await settle();
    expect(h.runtimes[0]!.gracefulCount).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(1);
  });

  test("graceMs 缺省或非数字同样立即释放", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    h.runtimes[0]!.sleepableOverride = false;
    await h.mux.handleHostOp("channel.close", "s1", { graceMs: "soon" });
    await settle();
    expect(h.runtimes[0]!.gracefulCount).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(1);
  });

  test("close graceMs>0 且 busy 走优雅路径，落定后才 resolve", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    h.runtimes[0]!.sleepableOverride = false;
    await h.mux.handleHostOp("channel.close", "s1", { graceMs: 5000 });
    expect(h.runtimes[0]!.gracefulCount).toBe(1);
    // 收口快照随释放发出：活动全灭
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "ready" });
  });

  test("优雅关闭进行中拒新命令（closing），不重新附着", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    h.runtimes[0]!.sleepableOverride = false;
    let releaseGrace!: () => void;
    h.runtimes[0]!.gracefulDispose = () => new Promise<void>((r) => (releaseGrace = r));
    let closed = false;
    const closing = h.mux.handleHostOp("channel.close", "s1", { graceMs: 5000 }).then(() => (closed = true));
    await settle();
    // 宽限窗口内到达的命令被拒，不复活正准备取消的工作；close 还没 resolve
    h.mux.dispatchSession("s1", '{"id":"9","type":"prompt"}');
    expect(responsesOn(h.emitted, "s1")).toEqual([
      { id: "9", type: "response", command: "prompt", success: false, error: "session closing" },
    ]);
    expect(closed).toBe(false);
    releaseGrace();
    await closing;
    expect(closed).toBe(true);
  });

  test("释放出错不卡死 closing：close 照常 resolve，之后的命令可重新附着", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    h.runtimes[0]!.sleepableOverride = false;
    h.runtimes[0]!.gracefulDispose = async () => {
      throw new Error("dispose exploded");
    };
    await h.mux.handleHostOp("channel.close", "s1", { graceMs: 5000 });
    await settle();
    expect(h.mux.liveRuntimeCount).toBe(0);
    h.mux.dispatchSession("s1", '{"id":"1","type":"get_state"}');
    await settle();
    expect(h.runtimes).toHaveLength(2);
    expect(h.runtimes[1]!.letters).toEqual(['{"id":"1","type":"get_state"}']);
  });
});

describe("附着进度：channel.state loading 带 data.boot", () => {
  /** 带可注入工厂的极简装配：进度测试只关心 /host 出站序列 */
  function setupWithFactory(factory: RuntimeFactory): { emitted: string[]; mux: Mux } {
    const emitted: string[] = [];
    const mux = new Mux({
      factory,
      emit: (line) => emitted.push(line),
      log: () => {},
      piVersion: "test",
      now: () => 1_000_000,
    });
    return { emitted, mux };
  }

  test("真实 attach 发 models + resources 两阶段，先于 open resolve，带耗时", async () => {
    const { emitted, mux } = setupWithFactory(async (address, cwd, out, onProgress) => {
      onProgress("models", { providers: ["anthropic"], models: 42 });
      onProgress("resources", {
        contextFiles: ["/tmp/proj/AGENTS.md"],
        skills: ["one", "two"],
        skillWarnings: [],
        extensions: [],
        extensionErrors: [],
        trusted: true,
        tools: ["read", "bash"],
        mcps: [],
        subagents: ["worker"],
      });
      return new FakeRuntime(address, cwd, out);
    });
    let resolved = false;
    const opening = mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" }).then(() => (resolved = true));
    // 两阶段在 resolve 之前就已出站（SDK 的 ok:true 排在它们后面）
    expect(resolved).toBe(false);
    expect(channelStates(emitted, "s1")).toEqual([
      {
        op: "channel.state",
        address: "s1",
        state: "loading",
        data: { boot: { phase: "models", elapsedMs: 0, providers: ["anthropic"], models: 42 } },
      },
      {
        op: "channel.state",
        address: "s1",
        state: "loading",
        data: {
          boot: {
            phase: "resources",
            elapsedMs: 0,
            contextFiles: ["/tmp/proj/AGENTS.md"],
            skills: ["one", "two"],
            skillWarnings: [],
            extensions: [],
            extensionErrors: [],
            trusted: true,
            tools: ["read", "bash"],
            mcps: [],
            subagents: ["worker"],
          },
        },
      },
    ]);
    await opening;
    expect(resolved).toBe(true);
    // loading 只有 boot，没有 live（runtime 还没建出来）
    expect(channelStates(emitted, "s1").every((notice) => "live" in (notice.data as object))).toBe(false);
  });

  test("elapsedMs 是自附着起步到该阶段的耗时（注入时钟）", async () => {
    const emitted: string[] = [];
    const clock = { value: 5_000 };
    const resources = {
      contextFiles: [], skills: [], skillWarnings: [], extensions: [], extensionErrors: [], trusted: false,
      tools: [], mcps: [], subagents: [],
    };
    const mux = new Mux({
      factory: async (address, cwd, out, onProgress) => {
        clock.value += 30;
        onProgress("models", { providers: [], models: 0 });
        clock.value += 120;
        onProgress("resources", resources);
        return new FakeRuntime(address, cwd, out);
      },
      emit: (line) => emitted.push(line),
      log: () => {},
      piVersion: "test",
      now: () => clock.value,
    });
    await mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    mux.stopTimer();
    const boots = channelStates(emitted, "s1").map(
      (notice) => (notice.data as { boot: { elapsedMs: number } }).boot.elapsedMs,
    );
    expect(boots).toEqual([30, 150]);
  });

  test("幂等 open（命中活 runtime）不发 loading", async () => {
    const { emitted, mux } = setupWithFactory(async (address, cwd, out, onProgress) => {
      onProgress("models", { providers: [], models: 0 });
      return new FakeRuntime(address, cwd, out);
    });
    await mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    expect(channelStates(emitted, "s1")).toHaveLength(1);
    await mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    expect(channelStates(emitted, "s1")).toHaveLength(1);
    mux.stopTimer();
  });

  test("重新附着整体换新 boot：休眠后再 open 重发 loading，之后的活态带新 boot", async () => {
    const { emitted, mux } = setupWithFactory(async (address, cwd, out, onProgress) => {
      onProgress("models", { providers: ["p"], models: 1 });
      return new FakeRuntime(address, cwd, out);
    });
    await mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    mux.tickActivity();
    await mux.handleHostOp("channel.close", "s1", {});
    // 收口快照仍带 boot（跨休眠保留）
    const settled = channelStates(emitted, "s1").at(-1)!;
    expect(settled.state).toBe("ready");
    expect((settled.data as { boot: { providers: string[] } }).boot.providers).toEqual(["p"]);
    await mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    // 换新 boot 而活态未变：也要重发（宿主该重收一次清单）
    mux.tickActivity();
    const states = channelStates(emitted, "s1");
    // 第二次 open：新的 loading（新 boot）→ 活态（带新 boot）
    expect(states.filter((notice) => notice.state === "loading")).toHaveLength(2);
    expect(states.at(-1)).toMatchObject({ state: "ready" });
    expect((states.at(-1)!.data as { boot: object; live: unknown }).live).toBeDefined();
    mux.stopTimer();
  });
});

describe("幂等 open 与未决请求重发", () => {
  test("对活着的会话再次 open 不重建，只重发未决的界面请求（帧地址无前缀）", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    const pendingRequest = {
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "允许 bash?",
      options: ["允许一次", "始终允许", "拒绝"],
    };
    h.runtimes[0]!.pending = [pendingRequest];
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/other" });
    // 不重建：仍是一个 runtime
    expect(h.runtimes).toHaveLength(1);
    // 未决请求按频道地址原样重发：地址就是 s1，没有 /sessions/ 前缀
    expect(h.emitted).toContain(frameLine("s1", JSON.stringify(pendingRequest)));
    expect(parseFrame(frameLine("s1", JSON.stringify(pendingRequest)))).toEqual({
      kind: "data",
      address: "s1",
      payload: JSON.stringify(pendingRequest),
    });
  });
});

describe("幂等 open 重放在途一轮的事件行（B2）", () => {
  const turnLine1 = '{"type":"agent_start"}';
  const turnLine2 =
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你"}}';

  test("流式中 open：先按序重放事件行，再重发未决请求，最后 resolve", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.replay = [turnLine1, turnLine2];
    h.runtimes[0]!.pending = [{ type: "extension_ui_request", id: "ui-1", method: "select", title: "允许?" }];
    const before = h.emitted.length;
    let resolved = false;
    const opening = h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" }).then(() => (resolved = true));
    // 不重建：仍是一个 runtime
    expect(h.runtimes).toHaveLength(1);
    // 顺序：事件行原样（带频道地址）→ 未决请求 → resolve（SDK 的 ok:true 排最后）。
    // 应答是宿主的「会话就绪」信号，重放必须赶在它前面。
    expect(h.emitted.slice(before)).toEqual([
      frameLine("s1", turnLine1),
      frameLine("s1", turnLine2),
      frameLine("s1", JSON.stringify({ type: "extension_ui_request", id: "ui-1", method: "select", title: "允许?" })),
    ]);
    expect(resolved).toBe(false);
    await opening;
    expect(resolved).toBe(true);
  });

  test("一轮已结束（重放队列为空）：open 不重放，只重发未决请求", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const before = h.emitted.length;
    h.runtimes[0]!.replay = []; // agent_settled 已把缓存清空
    h.runtimes[0]!.pending = [{ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "继续?" }];
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const payloads = dataPayloads(h.emitted.slice(before), "s1");
    expect(payloads.some((payload) => payload.includes('"agent_start"'))).toBe(false);
    expect(payloads).toEqual([JSON.stringify({ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "继续?" })]);
  });
});

describe("数据面：<address> <负载> 按频道表分发", () => {
  test("信纸交给活着 runtime，出站回声带该频道地址（归属靠输出口身份）", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.mux.dispatchSession("s1", '{"id":"1","type":"get_state"}');
    expect(h.runtimes[0]!.letters).toEqual(['{"id":"1","type":"get_state"}']);
    expect(h.emitted).toContain(frameLine("s1", JSON.stringify({ echo: '{"id":"1","type":"get_state"}' })));
  });

  test("两个会话交错出站，地址各自正确；v2 的 /sessions/<id> 整个是地址（前缀不再剥）", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "a", { cwd: "/tmp" });
    await h.mux.handleHostOp("channel.open", "b", { cwd: "/tmp" });
    h.mux.handleLine('a {"id":"1","type":"get_state"}');
    h.mux.handleLine('b {"id":"2","type":"get_state"}');
    h.mux.handleLine('a {"id":"3","type":"abort"}');
    const echoes = h.emitted.filter((line) => line.includes('"echo"'));
    expect(echoes.map((line) => parseFrame(line).address)).toEqual(["a", "b", "a"]);
    expect(h.runtimes[0]!.letters).toHaveLength(2);
    expect(h.runtimes[1]!.letters).toHaveLength(1);
  });

  test("从未 open 过的地址：不自动新建，按 Pi 应答形状回失败到同一地址", async () => {
    const h = setup();
    h.mux.dispatchSession("ghost", '{"id":"7","type":"prompt","message":"hi"}');
    expect(h.emitted).toEqual([
      'ghost {"id":"7","type":"response","command":"prompt","success":false,"error":"session not opened"}',
    ]);
    expect(h.runtimes).toHaveLength(0);
  });

  test("失败应答：信纸没有 id 时省略 id 字段", () => {
    const h = setup();
    h.mux.dispatchSession("ghost", '{"type":"get_state"}');
    expect(h.emitted[0]).toBe('ghost {"type":"response","command":"get_state","success":false,"error":"session not opened"}');
  });

  test("公共频道（地址空串）：落 default 会话，cwd 取进程工作目录，出站回到空地址", async () => {
    const h = setup();
    h.mux.handleLine('{"id":"9","type":"get_state"}');
    await settle();
    expect(h.runtimes).toHaveLength(1);
    expect(h.runtimes[0]!.id).toBe(DEFAULT_SESSION_ID);
    expect(h.runtimes[0]!.cwd).toBe(process.cwd());
    expect(h.runtimes[0]!.letters).toEqual(['{"id":"9","type":"get_state"}']);
    // 出站：frameLine("", …) 的前导空格 = 空地址，宿主按原信封地址收到
    expect(h.emitted).toContain(frameLine("", JSON.stringify({ echo: '{"id":"9","type":"get_state"}' })));
    expect(h.emitted.some((line) => line.startsWith('{"echo"'))).toBe(false);
    // 状态报告同样回到空地址
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "")).toHaveLength(1);
    expect(channelStates(h.emitted, DEFAULT_SESSION_ID)).toHaveLength(0);
  });

  test("显式 open 空地址视同公共频道：命中自动附着的 default 会话，不重建", async () => {
    const h = setup();
    h.mux.dispatchSession("", '{"id":"9","type":"get_state"}');
    await settle();
    await h.mux.handleHostOp("channel.open", "", { cwd: "/elsewhere" });
    expect(h.runtimes).toHaveLength(1);
    expect(h.runtimes[0]!.cwd).toBe(process.cwd());
  });

  test("已休眠的会话：命令到达时按同一地址与 cwd 重新附着", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    h.mux.dispatchSession("s1", '{"id":"5","type":"get_state"}');
    await settle();
    // 第二个 runtime，同一个地址与 cwd
    expect(h.runtimes).toHaveLength(2);
    expect(h.runtimes[1]!.id).toBe("s1");
    expect(h.runtimes[1]!.cwd).toBe("/tmp/proj");
    expect(h.runtimes[1]!.letters).toEqual(['{"id":"5","type":"get_state"}']);
  });
});

describe("EOF / disposeAll", () => {
  test("disposeAll 释放全部活着的 runtime", async () => {
    const h = setup();
    await h.mux.handleHostOp("channel.open", "a", { cwd: "/tmp" });
    await h.mux.handleHostOp("channel.open", "b", { cwd: "/tmp" });
    await h.mux.disposeAll();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.runtimes[1]!.disposedCount).toBe(1);
  });
});

describe("附着失败时的排队信纸（A4）", () => {
  test("open 附着失败：handleHostOp 抛原话，全部排队的信纸各回一条失败应答", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    h.setFailAttachments(true);
    const opening = h.mux.handleHostOp("channel.open", "s9", { cwd: "/tmp" });
    h.mux.dispatchSession("s9", '{"id":"1","type":"get_state"}');
    h.mux.dispatchSession("s9", '{"id":"2","type":"get_commands"}');
    await expect(opening).rejects.toThrow("attach exploded");
    // 每条排队信纸都有自己的失败应答（回在同一频道），页面不会挂死
    expect(responsesOn(h.emitted, "s9")).toEqual([
      { id: "1", type: "response", command: "get_state", success: false, error: "session attach failed" },
      { id: "2", type: "response", command: "get_commands", success: false, error: "session attach failed" },
    ]);
    // 复用器不写 open 应答（SDK 据拒绝写 ok:false）
    expect(hostNotices(h.emitted).some((notice) => notice.op === "channel.open")).toBe(false);
    expect(h.mux.entryCount).toBe(0);
  });

  test("已休眠会话重新附着失败：全部排队的信纸各回一条失败应答", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    h.setFailAttachments(true);
    h.mux.dispatchSession("s1", '{"id":"1","type":"get_state"}');
    h.mux.dispatchSession("s1", '{"id":"2","type":"abort"}');
    await settle();
    expect(responsesOn(h.emitted, "s1").slice(-2)).toEqual([
      { id: "1", type: "response", command: "get_state", success: false, error: "session reattach failed" },
      { id: "2", type: "response", command: "abort", success: false, error: "session reattach failed" },
    ]);
  });
});

describe("休眠会话的 open 更新 cwd（A6）", () => {
  test("对已休眠会话 open 新 cwd 之后，命令驱动的重新附着按新目录", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/old" });
    expect(h.runtimes[0]!.cwd).toBe("/tmp/old");
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    // open 新 cwd：休眠条目重建，按新目录
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/new" });
    expect(h.runtimes).toHaveLength(2);
    expect(h.runtimes[1]!.cwd).toBe("/tmp/new");
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    // 关键：纯命令驱动的重新附着用 open 更新过的表项 cwd
    h.mux.dispatchSession("s1", '{"id":"1","type":"get_state"}');
    await settle();
    expect(h.runtimes).toHaveLength(3);
    expect(h.runtimes[2]!.cwd).toBe("/tmp/new");
  });

  test("休眠会话 open 不带 cwd：表项 cwd 回退 chatCwd()，重新附着按它", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/old" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    await h.mux.handleHostOp("channel.open", "s1", {});
    expect(h.runtimes[1]!.cwd).toBe(chatCwd());
  });

  test("休眠会话重新 open 失败：条目保留（id 与 cwd 留表里），与全新条目失败不留残行相反", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    h.setFailAttachments(true);
    await expect(h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" })).rejects.toThrow("attach exploded");
    expect(h.mux.entryCount).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(0);
  });
});

describe("休眠与退出计时（注入时钟，不真等）", () => {
  test("空闲满 idleSleepMs 且可休眠才释放", async () => {
    const h = setup({ idleSleepMs: 45_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;

    h.clock.value += 44_999;
    h.mux.tick();
    expect(runtime.disposedCount).toBe(0);

    h.clock.value += 1;
    h.mux.tick();
    expect(runtime.disposedCount).toBe(1);
  });

  test("有 turn 在跑（不可休眠）时不释放", async () => {
    const h = setup({ idleSleepMs: 45_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.sleepableOverride = false; // turn 在跑
    h.clock.value += 45_000;
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    h.runtimes[0]!.sleepableOverride = true; // turn 结束
    h.clock.value += 1;
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
  });

  test("没有活 runtime 满 exitIdleMs 才退出；活着期间重置计时", async () => {
    // 休眠时长拉大到 600s，让本测试只盯退出计时
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 60_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    // 活着：不断重置
    h.clock.value += 59_000;
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    // close 之后从表变空的时刻重新计 60 秒
    h.clock.value += 1_000;
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    h.clock.value += 59_999;
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    h.clock.value += 1;
    h.mux.tick();
    expect(h.quitted()).toBe(1);
  });
});

describe("环境变量覆盖（STEER_PI_RECYCLE_MB）", () => {
  test("不传构造参数时读环境变量", async () => {
    const previous = process.env.STEER_PI_RECYCLE_MB;
    process.env.STEER_PI_RECYCLE_MB = "50";
    try {
      const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
      await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
      h.memory.value = 60; // MB，超过 50
      h.mux.tick();
      expect(h.quitted()).toBe(1);
      expect(h.runtimes[0]!.disposedCount).toBe(1);
    } finally {
      if (previous === undefined) delete process.env.STEER_PI_RECYCLE_MB;
      else process.env.STEER_PI_RECYCLE_MB = previous;
    }
  });
});

describe("进程回收（内存超阈值，§3.1 的兜底）", () => {
  test("未超阈值：不休眠也不退出", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.memory.value = 100;
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    expect(h.mux.liveRuntimeCount).toBe(1);
  });

  test("超阈值但有 turn 在跑：不退出，空闲边界后再回收", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.sleepableOverride = false; // turn 在跑
    h.memory.value = 600;
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    // turn 结束：先休眠，再读一次内存（仍 600），退出
    h.runtimes[0]!.sleepableOverride = true;
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.quitted()).toBe(1);
  });

  test("超阈值但有待应答的界面请求：不退出，应答清空后再回收", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.pending = [{ type: "extension_ui_request", id: "ui-1", method: "select" }];
    h.memory.value = 600;
    h.mux.tick();
    // sleepable 为真也不行：有待应答请求就不算空闲边界
    expect(h.quitted()).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    h.runtimes[0]!.pending = [];
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.quitted()).toBe(1);
  });

  test("超阈值且全部空闲：先休眠全部会话再退出", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "a", { cwd: "/tmp" });
    await h.mux.handleHostOp("channel.open", "b", { cwd: "/tmp" });
    h.memory.value = 600;
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.runtimes[1]!.disposedCount).toBe(1);
    expect(h.quitted()).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(0);
  });

  test("休眠后内存回落到阈值以下：休眠但不退出", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    // 第一次读 600（超阈值），休眠后的第二次读 100（回落）
    h.memory.readings = [600, 100];
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.quitted()).toBe(0);
    expect(h.mux.entryCount).toBe(1); // 条目保留，命令到达可重新附着
  });
});

describe("环境变量覆盖（STEER_PI_IDLE_MS / STEER_PI_EXIT_MS）", () => {
  test("不传构造参数时读环境变量", async () => {
    const previousIdle = process.env.STEER_PI_IDLE_MS;
    const previousExit = process.env.STEER_PI_EXIT_MS;
    process.env.STEER_PI_IDLE_MS = "50";
    process.env.STEER_PI_EXIT_MS = "80";
    try {
      const h = setup();
      await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
      h.clock.value += 50;
      h.mux.tick();
      expect(h.runtimes[0]!.disposedCount).toBe(1);
      h.clock.value += 80;
      h.mux.tick();
      expect(h.quitted()).toBe(1);
    } finally {
      if (previousIdle === undefined) delete process.env.STEER_PI_IDLE_MS;
      else process.env.STEER_PI_IDLE_MS = previousIdle;
      if (previousExit === undefined) delete process.env.STEER_PI_EXIT_MS;
      else process.env.STEER_PI_EXIT_MS = previousExit;
    }
  });
});

describe("附着期间的界面应答（项目信任）", () => {
  test("附着期间发出的 confirm，应答直投给登记通道；open 等判定完才 resolve", async () => {
    const emitted: string[] = [];
    let confirmed: boolean | undefined;
    let answered = false;
    const mux = new Mux({
      factory: async (address, cwd, out) => {
        const channel = new UIDialogChannel(out, () => {}, `runtime ${address}`);
        const unregister = registerAttachChannel(address, channel);
        try {
          // 模拟装配期的信任询问：attach 在等服务装配，应答不来就往前走不了。
          const response = await channel.dialog("confirm", { title: "项目信任", message: `信任 ${cwd}？` });
          confirmed = response.cancelled !== true && response.confirmed === true;
          answered = true;
        } finally {
          unregister();
        }
        return new FakeRuntime(address, cwd, out);
      },
      emit: (line) => emitted.push(line),
      log: () => {},
      piVersion: "test",
      idleSleepMs: 120_000,
      exitIdleMs: 120_000,
    });

    let resolved = false;
    const opening = mux.handleHostOp("channel.open", "trust", { cwd: "/tmp/proj" }).then(() => (resolved = true));
    await settle();
    // 请求先到页面，open 还没 resolve；attach 卡在 confirm 上。
    expect(answered).toBe(false);
    expect(resolved).toBe(false);
    const requestLine = emitted.find((line) => line.includes('"method":"confirm"'));
    expect(requestLine).toBeDefined();
    expect(parseFrame(requestLine!)).toMatchObject({ kind: "data", address: "trust" });

    const request = JSON.parse(parseFrame(requestLine!).payload) as Record<string, unknown>;
    mux.dispatchSession("trust", JSON.stringify({ type: "extension_ui_response", id: request.id, confirmed: true }));
    await opening;
    expect(answered).toBe(true);
    expect(confirmed).toBe(true);
    expect(resolved).toBe(true);
    // 复用器不写 open 应答（SDK 在 resolve 后写）
    expect(hostNotices(emitted).some((notice) => notice.op === "channel.open")).toBe(false);
    // 应答被通道吞下，没有排进附着完成后才处理的信纸队列（假 runtime 会回声）。
    expect(emitted.every((line) => !line.includes('"echo"'))).toBe(true);
    mux.stopTimer();
  });
});

describe("状态报告 /host channel.state（取代 progress 与 activity）", () => {
  test("活态快照变化才推；等值不重发；summary / lastActiveAt 在顶层，live 在 data", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    const runtime = h.runtimes[0]!;

    // 初始空闲快照：running=false，lastActiveAt 原样带出；空闲无人话
    h.mux.tickActivity();
    const first = channelStates(h.emitted, "s1");
    expect(first).toHaveLength(1);
    expect(first[0]).toEqual({
      op: "channel.state",
      address: "s1",
      state: "ready",
      lastActiveAt: 1_000_000,
      data: { live: { running: false, turnRunning: false, bashRunning: false, compacting: false, pendingUICount: 0, pendingAskCount: 0, subagentRunning: false, lastTurnFailed: false, lastActiveAt: 1_000_000 } },
    });

    // 快照没变：不重发
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1")).toHaveLength(1);

    // 打开 turn：running 折叠为 true，变化即发；人话进顶层 summary，data.live 同带
    runtime.liveOverride = {
      running: true,
      turnRunning: true,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: false,
      lastActiveAt: 1_000_100,
      summary: "正在运行 turn",
    };
    h.mux.tickActivity();
    const afterRunning = channelStates(h.emitted, "s1");
    expect(afterRunning).toHaveLength(2);
    expect(afterRunning[1]).toMatchObject({ state: "running", summary: "正在运行 turn", lastActiveAt: 1_000_100 });
    expect((afterRunning[1]!.data as { live: SessionLiveState }).live.summary).toBe("正在运行 turn");

    // pending 不计入 running：state 折叠为 waiting
    runtime.liveOverride = { ...runtime.liveOverride, running: false, turnRunning: false, pendingUICount: 1, pendingAskCount: 1, lastActiveAt: 1_000_200, summary: "1 个待应答请求 · 1 个待答提问" };
    h.mux.tickActivity();
    const afterPending = channelStates(h.emitted, "s1");
    expect(afterPending).toHaveLength(3);
    expect(afterPending[2]).toMatchObject({ state: "waiting", summary: "1 个待应答请求 · 1 个待答提问" });
    expect((afterPending[2]!.data as { live: SessionLiveState }).live).toMatchObject({ running: false, pendingUICount: 1, pendingAskCount: 1 });

    // 分量全同、只有人话变了：也算变化（summary 是宿主消费的框架字段）
    runtime.liveOverride = { ...runtime.liveOverride, summary: "换了个说法" };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1")).toHaveLength(4);
    h.mux.stopTimer();
  });

  test("state 折叠（issue_14）：error > waiting > running > ready，clearing 同帧回落", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    const runtime = h.runtimes[0]!;
    const base: SessionLiveState = {
      running: false,
      turnRunning: false,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: false,
      lastActiveAt: 1_000_000,
    };

    // 空闲：ready
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "ready" });

    // 物理在跑：running
    runtime.liveOverride = { ...base, running: true, turnRunning: true, lastActiveAt: 1_000_100 };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "running" });

    // ask 停车（pendingAskCount>0）：waiting 压过物理在跑（后台 bash 仍在飞）
    runtime.liveOverride = { ...base, running: true, bashRunning: true, pendingAskCount: 1, lastActiveAt: 1_000_200 };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "waiting", data: { live: { running: true, pendingAskCount: 1 } } });

    // elicitation 请求（pendingUICount>0）同样 waiting
    runtime.liveOverride = { ...base, pendingUICount: 1, lastActiveAt: 1_000_300 };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "waiting" });

    // 应答提交 / 超时撤下（计数归零）：turn 继续跑则回 running
    runtime.liveOverride = { ...base, running: true, turnRunning: true, lastActiveAt: 1_000_400 };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "running" });

    // 落定且无 pending：回 ready
    runtime.liveOverride = { ...base, lastActiveAt: 1_000_500 };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "ready" });

    // 最后一轮失败：error 压过 waiting 与 running
    runtime.liveOverride = { ...base, running: true, turnRunning: true, pendingAskCount: 1, lastTurnFailed: true, lastActiveAt: 1_000_600 };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "error" });
    h.mux.stopTimer();
  });

  test("收口快照的 state：失败保留 error，否则 ready（runtime 释放后不残留 waiting/running，人话退场）", async () => {
    const h = setup({ activityHeartbeatMs: 5_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    const runtime = h.runtimes[0]!;
    // 阻塞中休眠（释放前 pending 非零）：收口快照物理活动全灭、pending 归零，
    // state 不得残留 waiting
    runtime.liveOverride = {
      running: false, turnRunning: false, bashRunning: false, compacting: false,
      pendingUICount: 0, pendingAskCount: 1, subagentRunning: false,
      lastTurnFailed: false, lastActiveAt: 1_000_000, summary: "1 个待答提问",
    };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "waiting", summary: "1 个待答提问" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    const last = channelStates(h.emitted, "s1").at(-1)!;
    expect(last).toMatchObject({ state: "ready", lastActiveAt: 1_000_000, data: { live: { pendingAskCount: 0 } } });
    expect("summary" in last).toBe(false);
    h.mux.stopTimer();
  });

  test("running 时超过心跳间隔刷新 lastActiveAt 并重发", async () => {
    const h = setup({ activityHeartbeatMs: 30_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = {
      running: true,
      turnRunning: true,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: true,
      lastTurnFailed: false,
      lastActiveAt: 1_000_000,
    };
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1")).toHaveLength(1);
    expect(runtime.activeMarks).toBe(1); // 首次推送即视为心跳起点

    // 未到心跳间隔：快照没变就不发，也不调 markActive
    h.clock.value += 10_000;
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1")).toHaveLength(1);
    expect(runtime.activeMarks).toBe(1);

    // 到点：markActive 把 lastActiveAt 推到注入时钟，快照变化触发重发
    h.clock.value += 20_000;
    h.mux.tickActivity();
    const states = channelStates(h.emitted, "s1");
    expect(states).toHaveLength(2);
    expect(runtime.activeMarks).toBe(2);
    expect(states[1]).toMatchObject({ state: "running", lastActiveAt: 1_030_000 });
    h.mux.stopTimer();
  });

  test("runtime 释放后推收口快照：活动全灭，失败与最后活动保留", async () => {
    const h = setup({ activityHeartbeatMs: 5_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp/proj" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = {
      running: true,
      turnRunning: true,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: true,
      lastErrorMessage: "provider exploded",
      lastActiveAt: 1_000_500,
    };
    h.mux.tickActivity();
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    const states = channelStates(h.emitted, "s1");
    expect(states.at(-1)).toMatchObject({
      op: "channel.state",
      address: "s1",
      state: "error",
      lastActiveAt: 1_000_500,
      data: { live: { running: false, turnRunning: false, lastTurnFailed: true, lastErrorMessage: "provider exploded", lastActiveAt: 1_000_500 } },
    });
    h.mux.stopTimer();
  });

  test("休眠再唤醒：重新附着后的首拍与收口快照等值就不重发（去重跨休眠生效）", async () => {
    const h = setup({ idleSleepMs: 45_000, exitIdleMs: 600_000, activityHeartbeatMs: 5_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.mux.tickActivity();
    h.clock.value += 45_000;
    h.mux.tick(); // 休眠（收口快照：lastActiveAt 仍是 1_000_000）
    await settle();
    expect(channelStates(h.emitted, "s1").at(-1)).toMatchObject({ state: "ready" });
    // 假 runtime 的 lastActiveAt 恒为 1_000_000：重新附着后首拍与收口快照等值，
    // 不重发——这正是去重的目的（宿主手里的快照仍准确）
    const count = channelStates(h.emitted, "s1").length;
    h.mux.dispatchSession("s1", '{"id":"1","type":"get_state"}');
    await settle();
    h.mux.tickActivity();
    expect(channelStates(h.emitted, "s1")).toHaveLength(count);
    h.mux.stopTimer();
  });
});

// ── 宿主事件/事实面：attention 边沿与 work 事实（/host event，设计 §7）──────

function idleLive(patch: Partial<SessionLiveState> = {}): SessionLiveState {
  return {
    running: false,
    turnRunning: false,
    bashRunning: false,
    compacting: false,
    pendingUICount: 0,
    pendingAskCount: 0,
    subagentRunning: false,
    lastTurnFailed: false,
    lastActiveAt: 1_000_000,
    ...patch,
  };
}

describe("宿主事件：attention 边沿（channel.state 快照后发 /host event）", () => {
  test("waiting 上升沿 → steer.attention（state 行在前，summary 透传、键序即线协议）", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = idleLive({ pendingAskCount: 1, lastActiveAt: 1_000_100, summary: "1 个待答提问" });
    h.mux.tickActivity();

    const notices = hostNotices(h.emitted);
    expect(notices.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(notices[0]).toMatchObject({ op: "channel.state", address: "s1", state: "waiting", summary: "1 个待答提问" });
    expect(notices[1]).toEqual({ op: "event", address: "s1", name: "steer.attention", summary: "1 个待答提问" });
    expect(h.emitted[1]).toBe('/host {"op":"event","address":"s1","name":"steer.attention","summary":"1 个待答提问"}');
    h.mux.stopTimer();
  });

  test("waiting 回落 → steer.attentionCleared（state 行在前）", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = idleLive({ pendingAskCount: 1, lastActiveAt: 1_000_100, summary: "1 个待答提问" });
    h.mux.tickActivity();
    const before = hostNotices(h.emitted).length;

    runtime.liveOverride = idleLive({ lastActiveAt: 1_000_200 });
    h.mux.tickActivity();
    const after = hostNotices(h.emitted).slice(before);
    expect(after.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(after[0]).toMatchObject({ op: "channel.state", address: "s1", state: "ready" });
    expect(after[1]).toEqual({ op: "event", address: "s1", name: "steer.attentionCleared" });
    expect("summary" in after[1]!).toBe(false);
    h.mux.stopTimer();
  });

  test("首份快照即 waiting → 仍发 steer.attention（B1）；无 summary 则省略", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.liveOverride = idleLive({ pendingUICount: 1, lastActiveAt: 1_000_100 });
    h.mux.tickActivity();

    const notices = hostNotices(h.emitted);
    expect(notices.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(notices[0]).toMatchObject({ op: "channel.state", address: "s1", state: "waiting" });
    expect(notices[1]).toEqual({ op: "event", address: "s1", name: "steer.attention" });
    expect("summary" in notices[1]!).toBe(false);
    h.mux.stopTimer();
  });

  test("同 state 不重发：完全等值不重发，仅 summary / 活动时刻变化也只发 state", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = idleLive({ pendingAskCount: 1, lastActiveAt: 1_000_100, summary: "1 个待答提问" });
    h.mux.tickActivity();
    expect(hostNotices(h.emitted)).toHaveLength(2);

    // 完全等值：一个行也不添
    h.mux.tickActivity();
    expect(hostNotices(h.emitted)).toHaveLength(2);

    // state 仍 waiting（summary / 活动时刻变了）：只发 state 快照，不重发 attention
    runtime.liveOverride = { ...runtime.liveOverride, lastActiveAt: 1_000_200, summary: "换了个说法" };
    h.mux.tickActivity();
    const notices = hostNotices(h.emitted);
    expect(notices).toHaveLength(3);
    expect(notices[2]).toMatchObject({ op: "channel.state", state: "waiting", summary: "换了个说法" });
    expect(eventNotices(h.emitted, "s1")).toHaveLength(1);
    h.mux.stopTimer();
  });

  test("公共频道：事件行不带 address（envelope 空串 → eventOp 省略 address）", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "", { cwd: "/tmp" });
    h.runtimes[0]!.liveOverride = idleLive({ pendingAskCount: 1, summary: "1 个待答提问" });
    h.mux.tickActivity();
    const event = eventNotices(h.emitted).at(-1)!;
    expect(event).toEqual({ op: "event", name: "steer.attention", summary: "1 个待答提问" });
    expect("address" in event).toBe(false);
    expect(h.emitted.at(-1)).toBe('/host {"op":"event","name":"steer.attention","summary":"1 个待答提问"}');
    h.mux.stopTimer();
  });

  test("收口快照：prev waiting → attentionCleared（且不带 work*）", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.liveOverride = idleLive({ pendingAskCount: 1, summary: "1 个待答提问" });
    h.mux.tickActivity();
    const before = hostNotices(h.emitted).length;

    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    const after = hostNotices(h.emitted).slice(before);
    expect(after.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(after[0]).toMatchObject({ state: "ready", data: { live: { pendingAskCount: 0 } } });
    expect(after[1]).toEqual({ op: "event", address: "s1", name: "steer.attentionCleared" });
    expect(
      eventNotices(h.emitted).some(
        (notice) => notice.name === "steer.workCompleted" || notice.name === "steer.workFailed",
      ),
    ).toBe(false);
    h.mux.stopTimer();
  });

  test("重附着首份快照仍 waiting → 再发 steer.attention", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    h.runtimes[0]!.liveOverride = idleLive({ pendingAskCount: 1, summary: "1 个待答提问" });
    h.mux.tickActivity();
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();

    // 命令驱动重新附着：新的 runtime 首份快照仍是 waiting
    h.mux.dispatchSession("s1", '{"id":"1","type":"get_state"}');
    await settle();
    expect(h.runtimes).toHaveLength(2);
    h.runtimes[1]!.liveOverride = idleLive({ pendingAskCount: 1, lastActiveAt: 1_000_500, summary: "1 个待答提问" });
    h.mux.tickActivity();

    expect(eventNotices(h.emitted, "s1").map((notice) => notice.name)).toEqual([
      "steer.attention",
      "steer.attentionCleared",
      "steer.attention",
    ]);
    const notices = hostNotices(h.emitted);
    expect(notices.at(-2)).toMatchObject({ op: "channel.state", state: "waiting" });
    expect(notices.at(-1)).toMatchObject({ op: "event", name: "steer.attention" });
    h.mux.stopTimer();
  });

  test("只读镜像表项不发 attention / work 事件，也不 drain 事实", async () => {
    const state: { runtime?: FakeRuntime } = {};
    const h = setup({
      activityHeartbeatMs: 1_000_000,
      mirror: (address, out) => {
        const runtime = new FakeRuntime(address, "/tmp", out);
        state.runtime = runtime;
        return runtime;
      },
    });
    await h.mux.handleHostOp("channel.open", "cap-1/run-1", { cwd: "/tmp" });
    const mirror = state.runtime!;
    mirror.liveOverride = idleLive({ pendingAskCount: 1, lastActiveAt: 1_000_100, summary: "1 个待答提问" });
    mirror.facts.push({ kind: "turnSettled", outcome: "completed" });
    h.mux.tickActivity();

    // 镜像照常报告 channel.state，但不产生事件、不取走事实
    expect(channelStates(h.emitted, "cap-1/run-1")).toHaveLength(1);
    expect(eventNotices(h.emitted)).toEqual([]);
    expect(mirror.drainFactsCalls).toBe(0);
    expect(mirror.facts).toHaveLength(1);

    // 收口快照同样跳过
    await h.mux.handleHostOp("channel.close", "cap-1/run-1", {});
    await settle();
    expect(eventNotices(h.emitted)).toEqual([]);
    expect(mirror.facts).toHaveLength(1);
    expect(mirror.drainFactsCalls).toBe(0);
    h.mux.stopTimer();
  });
});

describe("宿主事实：work 系列（runtime drainFacts → steer.workCompleted / workFailed）", () => {
  test("completed → steer.workCompleted（不带 summary）；只 drain 一次", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    // 即使事实对象里误带 summary，completed 也不透传
    runtime.facts.push({ kind: "turnSettled", outcome: "completed", summary: "不该出现" });
    h.mux.tickActivity();

    const notices = hostNotices(h.emitted);
    expect(notices.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(notices[1]).toEqual({ op: "event", address: "s1", name: "steer.workCompleted" });
    expect(runtime.facts).toEqual([]);

    // 已 drain 清空：再 tick 不重发，直接 drainFacts 也回空
    h.mux.tickActivity();
    expect(eventNotices(h.emitted)).toHaveLength(1);
    expect(runtime.drainFacts()).toEqual([]);
    h.mux.stopTimer();
  });

  test("failed → steer.workFailed，summary 透传；无 summary 则省略", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    runtime.facts.push({ kind: "turnSettled", outcome: "failed", summary: "provider exploded" });
    h.mux.tickActivity();
    expect(eventNotices(h.emitted, "s1").at(-1)).toEqual({
      op: "event",
      address: "s1",
      name: "steer.workFailed",
      summary: "provider exploded",
    });

    runtime.facts.push({ kind: "turnSettled", outcome: "failed" });
    h.mux.tickActivity();
    const last = eventNotices(h.emitted, "s1").at(-1)!;
    expect(last).toEqual({ op: "event", address: "s1", name: "steer.workFailed" });
    expect("summary" in last).toBe(false);
    h.mux.stopTimer();
  });

  test("dispose 前 drain 不丢：关闭时收口快照之后发出待 drain 的事实", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = idleLive({ running: true, turnRunning: true, lastActiveAt: 1_000_100 });
    h.mux.tickActivity();
    const before = hostNotices(h.emitted).length;

    // 事实已记但还没被 tickActivity drain：close 走 disposeRuntime 收口快照后 drain
    runtime.facts.push({ kind: "turnSettled", outcome: "completed" });
    await h.mux.handleHostOp("channel.close", "s1", {});
    await settle();
    const after = hostNotices(h.emitted).slice(before);
    expect(after.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(after[0]).toMatchObject({ op: "channel.state", address: "s1", state: "ready" });
    expect(after[1]).toEqual({ op: "event", address: "s1", name: "steer.workCompleted" });
    h.mux.stopTimer();
  });

  test("waiting→error 同帧：先 attentionCleared 后 workFailed（state 行最前）", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    runtime.liveOverride = idleLive({ pendingAskCount: 1, lastActiveAt: 1_000_100, summary: "1 个待答提问" });
    h.mux.tickActivity();
    const before = hostNotices(h.emitted).length;

    runtime.liveOverride = idleLive({
      lastTurnFailed: true,
      lastErrorMessage: "provider exploded",
      lastActiveAt: 1_000_200,
    });
    runtime.facts.push({ kind: "turnSettled", outcome: "failed", summary: "provider exploded" });
    h.mux.tickActivity();

    const after = hostNotices(h.emitted).slice(before);
    expect(after.map((notice) => (notice.op === "event" ? notice.name : `${notice.op}:${notice.state}`))).toEqual([
      "channel.state:error",
      "steer.attentionCleared",
      "steer.workFailed",
    ]);
    expect(after[2]).toEqual({
      op: "event",
      address: "s1",
      name: "steer.workFailed",
      summary: "provider exploded",
    });
    h.mux.stopTimer();
  });

  test("state 未变事实照发（不看采样 / 不依赖快照变化）", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    await h.mux.handleHostOp("channel.open", "s1", { cwd: "/tmp" });
    const runtime = h.runtimes[0]!;
    h.mux.tickActivity(); // 首份快照 ready
    expect(hostNotices(h.emitted).map((notice) => notice.op)).toEqual(["channel.state"]);

    runtime.facts.push({ kind: "turnSettled", outcome: "failed", summary: "caught in same frame" });
    h.mux.tickActivity(); // live 完全没变：pushActivity 早退，drainFacts 照跑
    const notices = hostNotices(h.emitted);
    expect(notices.map((notice) => notice.op)).toEqual(["channel.state", "event"]);
    expect(notices[1]).toEqual({
      op: "event",
      address: "s1",
      name: "steer.workFailed",
      summary: "caught in same frame",
    });
    h.mux.stopTimer();
  });
});

// ── 只读镜像通道（<captainId>/<runId> 地址）─────────────────────────────

const MIRROR_ID = "cap-1/run-1";
const MIRROR_ENVELOPE = MIRROR_ID;

/**
 * 镜像数据源的假件：三态可配。live 面把订阅 listener 收在 listeners 里，
 * 测试据此推事件；file 面没有事件流；missing 面显式失败。
 */
class FakeMirrorSource implements SubagentMirrorSource {
  listeners: Array<(event: AgentSessionEvent) => void> = [];
  subscribes = 0;
  unsubscribes = 0;
  /** 当前世代的标识：改它即模拟 live 期间的 `resume` 换代（Q45） */
  execution = "exec-1";
  /** false = 退成文件面（记录还在，事件流没了） */
  streaming = true;
  runRecord: SubagentMirrorRecord | undefined = { status: "running", startedAt: 1_000, execution: "exec-1" };

  constructor(private readonly kind: "live" | "file" | "missing" = "live") {}

  resolve(): SubagentMirrorResolution {
    if (this.kind === "missing") {
      return { ok: false, error: "run run-1: its transcript is not recoverable after a restart" };
    }
    const source = this;
    const face: SubagentMirrorFace = {
      execution: this.execution,
      entries: () => ({
        entries: [{ type: "message", id: "e1", parentId: null, timestamp: "1", message: { role: "user" } }],
        leafId: "e1",
      }),
      messages: () => [],
      facts: () => ({ sessionId: "run-1", messageCount: 1 }),
      // file 面没有 subscribe：镜像只有 live 态才有事件流
      ...(this.kind === "live" && this.streaming
        ? {
            subscribe: (listener: (event: AgentSessionEvent) => void) => {
              source.listeners.push(listener);
              source.subscribes += 1;
              return () => {
                source.unsubscribes += 1;
                const index = source.listeners.indexOf(listener);
                if (index >= 0) source.listeners.splice(index, 1);
              };
            },
          }
        : {}),
    };
    return { ok: true, face };
  }

  record(): SubagentMirrorRecord | undefined {
    return this.kind === "missing" ? undefined : this.runRecord;
  }

  emit(event: AgentSessionEvent): void {
    for (const listener of [...this.listeners]) listener(event);
  }
}

/** 只看退出计时的镜像装配：休眠计时极大、退出计时 30s */
function mirrorExitSetup() {
  const live = new FakeMirrorSource("live");
  const mirrors: SubagentMirror[] = [];
  const h = setup({
    idleSleepMs: 600_000,
    exitIdleMs: 30_000,
    mirror: (address, out) => {
      if (!parseSubagentMirrorAddress(address)) return undefined;
      const mirror = SubagentMirror.create({ id: address, out, log: () => {}, toWireEvent: (event) => event, resolve: () => live });
      mirrors.push(mirror);
      return mirror;
    },
  });
  const openMirror = async (): Promise<void> => {
    await h.mux.handleHostOp("channel.open", MIRROR_ID, { cwd: "/tmp" });
  };
  return { ...h, live, mirrors, openMirror };
}

/**
 * 镜像的地基接线（与 run.ts 同形）：镜像的数据源来自 `ctx.peek(captainId)`
 * ——只查询已活着的 captain；查不到就退回只读文件态。
 */
function mirrorSetup(options: { live?: FakeMirrorSource; detached?: FakeMirrorSource } = {}) {
  const live = options.live ?? new FakeMirrorSource("live");
  const detached = options.detached ?? new FakeMirrorSource("file");
  const mirrors: SubagentMirror[] = [];
  const h = setup({
    idleSleepMs: 45_000,
    exitIdleMs: 600_000,
    mirror: (address, out, ctx) => {
      // 与 run.ts 同一接线：地址不是 `<captainId>/<runId>` 形状就交回 undefined，
      // 由复用器按非法地址拒（这种地址绝不进 runtime 工厂）
      if (!parseSubagentMirrorAddress(address)) return undefined;
      const mirror = SubagentMirror.create({
        id: address,
        out,
        log: () => {},
        toWireEvent: (event) => event,
        resolve: (captainId) => ctx.peek(captainId)?.subagentMirror ?? detached,
      });
      mirrors.push(mirror);
      return mirror;
    },
  });
  const openCaptain = async (): Promise<FakeRuntime> => {
    await h.mux.handleHostOp("channel.open", "cap-1", { cwd: "/tmp" });
    const captain = h.runtimes[h.runtimes.length - 1]!;
    captain.subagentMirror = live;
    return captain;
  };
  const openMirror = async (): Promise<void> => {
    await h.mux.handleHostOp("channel.open", MIRROR_ID, { cwd: "/tmp" });
  };
  return { ...h, live, detached, mirrors, openCaptain, openMirror };
}

describe("只读镜像通道：地址与频道面", () => {
  test("镜像地址 = sheet id 去 kind: 前缀：<captainId>/<runId> 恰好两段", () => {
    expect(parseSubagentMirrorAddress("cap-1/run-9")).toEqual({ captainId: "cap-1", runId: "run-9" });
    for (const id of ["s1", "cap-1", "/run-1", "cap-1/", "cap-1/run/1", "cap 1/run-1", "cap-1/run 1", "", "../run-1", "cap-1/..", "./run-1"]) {
      expect(parseSubagentMirrorAddress(id)).toBeUndefined();
    }
  });

  test("open 镜像：不建 captain runtime，独立表项，帧地址就是 <captainId>/<runId>", async () => {
    const h = mirrorSetup();
    await h.openMirror();
    // 镜像不装会话：runtime 工厂一次都没被调（captain 也没被拉起来）
    expect(h.runtimes).toHaveLength(0);
    expect(hostNotices(h.emitted).some((notice) => notice.op === "channel.open")).toBe(false);
    expect(h.mux.entryCount).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(1);
    h.mux.stopTimer();
  });

  test("镜像的快照走数据源：get_entries 原样条目，get_state 只带事实 + readOnly", async () => {
    const h = mirrorSetup();
    await h.openMirror();
    h.mux.dispatchSession(MIRROR_ID, '{"id":"3","type":"get_entries"}');
    h.mux.dispatchSession(MIRROR_ID, '{"id":"4","type":"get_state"}');
    expect(h.emitted).toContain(
      frameLine(MIRROR_ENVELOPE, '{"id":"3","type":"response","command":"get_entries","success":true,"data":{"entries":[{"type":"message","id":"e1","parentId":null,"timestamp":"1","message":{"role":"user"}}],"leafId":"e1"}}'),
    );
    // readOnly 由镜像盖戳（真实会话不带），页面据此走只读形态
    expect(h.emitted).toContain(
      frameLine(MIRROR_ENVELOPE, '{"id":"4","type":"response","command":"get_state","success":true,"data":{"sessionId":"run-1","messageCount":1,"readOnly":true}}'),
    );
    h.mux.stopTimer();
  });

  test("镜像的写面命令在复用器层同样只见到只读拒绝，且不惊动 captain", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    h.emitted.length = 0;
    h.mux.dispatchSession(MIRROR_ID, '{"id":"5","type":"prompt","message":"改一下"}');
    expect(h.emitted).toEqual([
      frameLine(MIRROR_ENVELOPE, '{"id":"5","type":"response","command":"prompt","success":false,"error":"read-only subagent session"}'),
    ]);
    expect(captain.letters).toEqual([]);
    h.mux.stopTimer();
  });

  test("事件转发只出现在镜像口：captain 口零出现", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    h.emitted.length = 0;
    h.live.emit({ type: "agent_start" } as AgentSessionEvent);
    h.live.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "你" } } as AgentSessionEvent);
    // 两条都在镜像的地址上
    expect(dataPayloads(h.emitted, MIRROR_ENVELOPE)).toHaveLength(2);
    // captain 的信封上一条也不许有（归属靠输出口身份，绝不裸投）
    expect(dataPayloads(h.emitted, "cap-1")).toHaveLength(0);
    expect(captain.letters).toEqual([]);
    h.mux.stopTimer();
  });

  test("镜像转发不 bump captain 的活动：captain 照常休眠，镜像不被休眠", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    const mirrorDisposes = () => h.detached.unsubscribes + h.live.unsubscribes;
    // 镜像一直有事件在转，captain 自己完全 idle：满 45s 后 captain 该休眠
    for (let i = 0; i < 5; i++) {
      h.live.emit({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "字" } } as unknown as AgentSessionEvent);
    }
    h.clock.value += 45_000;
    h.mux.tick();
    await settle();
    expect(captain.disposedCount).toBe(1);
    // 镜像不进休眠候选：它没有内存代价，休眠只会把只读页签掉断
    expect(mirrorDisposes()).toBe(0);
    expect(h.mux.liveRuntimeCount).toBe(1);
    h.mux.dispatchSession(MIRROR_ID, '{"id":"6","type":"get_entries"}');
    expect(h.emitted.some((line) => line.includes('"command":"get_entries","success":true'))).toBe(true);
    h.mux.stopTimer();
  });

  test("回收遍历不把镜像休眠掉：内存超阈值只休眠真会话", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    h.memory.value = 600;
    h.mux.tick();
    await settle();
    expect(captain.disposedCount).toBe(1);
    // 镜像仍在表里且未被释放（进程随后退出是另一回事：由宿主重新拉起）
    expect(h.detached.unsubscribes + h.live.unsubscribes).toBe(0);
    expect(h.mux.entryCount).toBe(2);
    h.mux.stopTimer();
  });

  test("close 幂等：只摘镜像自己的订阅，不影响 captain", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    await h.mux.handleHostOp("channel.close", MIRROR_ID, {});
    await settle();
    await h.mux.handleHostOp("channel.close", MIRROR_ID, {});
    await settle();
    expect(h.live.unsubscribes).toBe(1);
    // captain 既没被释放也没被 abort：它自己那条会话照常活着
    expect(captain.disposedCount).toBe(0);
    expect(captain.gracefulCount).toBe(0);
    expect(h.mux.liveRuntimeCount).toBe(1);
    expect(hostNotices(h.emitted).some((notice) => notice.op === "channel.close")).toBe(false);
    h.mux.stopTimer();
  });

  test("close 后再 open：重建一个新镜像（重新订阅）", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    expect(h.mirrors).toHaveLength(1);
    await h.mux.handleHostOp("channel.close", MIRROR_ID, {});
    await settle();
    await h.openMirror();
    expect(h.mirrors).toHaveLength(2);
    expect(h.live.unsubscribes).toBe(1);
    expect(h.live.listeners).toHaveLength(1);
    h.mux.stopTimer();
  });

  test("流式中重载 open：先按序重放镜像的事件行，最后 resolve", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    // 在途一轮：agent_start 起缓存（agent_settled 未到）
    h.live.emit({ type: "agent_start" } as AgentSessionEvent);
    h.live.emit({ type: "turn_start" } as AgentSessionEvent);
    h.emitted.length = 0;
    await h.openMirror();
    expect(h.emitted.slice(0, 2)).toEqual([
      frameLine(MIRROR_ENVELOPE, '{"type":"agent_start"}'),
      frameLine(MIRROR_ENVELOPE, '{"type":"turn_start"}'),
    ]);
    // 不重建：镜像表项命中活 runtime
    expect(h.mirrors).toHaveLength(1);
    h.mux.stopTimer();
  });

  test("镜像不可证：open 抛原因（SDK 回 ok:false），不留残行", async () => {
    const h = mirrorSetup({ live: new FakeMirrorSource("missing"), detached: new FakeMirrorSource("missing") });
    await expect(h.openMirror()).rejects.toThrow("run run-1: its transcript is not recoverable after a restart");
    // 失败的全新条目不留残行：命令到达时按「会话未打开」拒，绝不落 create
    expect(h.mux.entryCount).toBe(0);
    expect(hostNotices(h.emitted).some((notice) => notice.op === "channel.open")).toBe(false);
    h.mux.stopTimer();
  });

  test("硬闸按 `/` 判别：含 `/` 但不是两段的地址一律非法，不触工厂、不落 create", async () => {
    const h = mirrorSetup();
    await expect(h.mux.handleHostOp("channel.open", "cap-1/run/1", { cwd: "/tmp" })).rejects.toThrow("invalid session id");
    await expect(h.mux.handleHostOp("channel.open", "/run-1", { cwd: "/tmp" })).rejects.toThrow("invalid session id");
    expect(h.runtimes).toHaveLength(0);
    expect(h.mux.entryCount).toBe(0);
    // 信纸直接来也一样：从未 open 过的地址不自动新建
    h.mux.dispatchSession("cap-1/run/1", '{"id":"8","type":"get_state"}');
    expect(h.emitted).toContain(
      'cap-1/run/1 {"id":"8","type":"response","command":"get_state","success":false,"error":"session not opened"}',
    );
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("任何两段地址都是镜像候选：captain 不在就退回只读文件态，仍不触工厂", async () => {
    const h = mirrorSetup();
    await h.mux.handleHostOp("channel.open", "we/ird", { cwd: "/tmp" });
    expect(h.mirrors).toHaveLength(1);
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("不带 `/` 的地址是普通会话：v2 的 `subsession:` 前缀如今只是 id 的一部分，照常建会话", async () => {
    const h = mirrorSetup();
    await h.mux.handleHostOp("channel.open", "subsession:cap-1-no-slash", { cwd: "/tmp" });
    expect(h.runtimes).toHaveLength(1);
    expect(h.runtimes[0]!.id).toBe("subsession:cap-1-no-slash");
    h.mux.stopTimer();
  });

  test("没接镜像工厂时，含 `/` 的地址一律非法（绝不允许触到 runtime 工厂）", async () => {
    const h = setup();
    await expect(h.mux.handleHostOp("channel.open", MIRROR_ID, { cwd: "/tmp" })).rejects.toThrow("invalid session id");
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("镜像的 channel.state 现算于运行记录：在飞的 run 算在跑，人话「子代理运行中」", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    h.mux.tickActivity();
    const states = channelStates(h.emitted, MIRROR_ID);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({
      op: "channel.state",
      address: MIRROR_ID,
      state: "running",
      summary: "子代理运行中",
      lastActiveAt: 1_000,
      data: { live: { running: true, turnRunning: true, lastTurnFailed: false, lastActiveAt: 1_000 } },
    });
    // 等值不重发：再 tick 一次不添新行
    h.mux.tickActivity();
    expect(channelStates(h.emitted, MIRROR_ID)).toHaveLength(1);
    // 运行落定：状态跟着翻面，红点来自 run.status，人话退场
    h.live.runRecord = { status: "failed", startedAt: 1_000, settledAt: 2_000, execution: "exec-1" };
    h.mux.tickActivity();
    const lines = channelStates(h.emitted, MIRROR_ID);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ state: "error", lastActiveAt: 2_000, data: { live: { running: false, lastTurnFailed: true } } });
    expect("summary" in lines[1]!).toBe(false);
    h.mux.stopTimer();
  });

  test("镜像不发 loading：open 只接订阅，没有装载阶段播报", async () => {
    const h = mirrorSetup();
    await h.openMirror();
    expect(channelStates(h.emitted, MIRROR_ID)).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("换代重挂搭在复用器的活态心跳上：tickActivity 一跳即重挂（不加新计时器）", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    expect(h.live.subscribes).toBe(1);
    // live 期间 resume 起新一代（Q45）：runId 沿用，execution 新开
    h.live.execution = "exec-2";
    h.mux.tickActivity();
    expect(h.live.subscribes).toBe(2);
    expect(h.live.unsubscribes).toBe(1);
    expect(h.live.listeners).toHaveLength(1);
    // 再拍几跳不抖：订阅不叠加，一条事件不出两行
    h.mux.tickActivity();
    h.mux.tickActivity();
    expect(h.live.subscribes).toBe(2);
    h.emitted.length = 0;
    h.live.emit({ type: "agent_start" } as AgentSessionEvent);
    expect(dataPayloads(h.emitted, MIRROR_ENVELOPE)).toHaveLength(1);
    h.mux.stopTimer();
  });

  test("run 落定退成文件面：镜像把已死的订阅摘掉，captain 不受影响", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    h.live.streaming = false; // 子会话已 dispose，面退成只读文件
    h.live.runRecord = { status: "settled", startedAt: 1_000, settledAt: 2_000, execution: "exec-1" };
    h.mux.tickActivity();
    expect(h.live.unsubscribes).toBe(1);
    expect(h.live.listeners).toHaveLength(0);
    h.mux.tickActivity();
    expect(h.live.unsubscribes).toBe(1); // 幂等，不反复摘
    expect(captain.disposedCount).toBe(0);
    h.mux.stopTimer();
  });

  test("镜像计入 liveRuntimeCount：只读页开着就不自判空闲退出（失败安全）", async () => {
    const h = mirrorExitSetup();
    await h.openMirror();
    expect(h.mux.liveRuntimeCount).toBe(1);
    h.clock.value += 31_000;
    h.mux.tick();
    // 只读页没有再发命令的通路（会话页靠用户下一次 send 触发重 open 自动拉起）：
    // 后端一退，那张页签就静默搁浅成打开那一刻的快照，且没有恢复动作。
    expect(h.quitted()).toBe(0);
    // close 之后表里不再有活 runtime，退出计时照常生效
    await h.mux.handleHostOp("channel.close", MIRROR_ID, {});
    await settle();
    expect(h.mux.liveRuntimeCount).toBe(0);
    h.clock.value += 31_000;
    h.mux.tick();
    expect(h.quitted()).toBe(1);
    h.mux.stopTimer();
  });

  test("镜像 open 不带 cwd：回退 chatCwd()（镜像不看 cwd），照常建", async () => {
    const h = mirrorSetup();
    await h.mux.handleHostOp("channel.open", MIRROR_ID, { cwd: "" });
    expect(h.mirrors).toHaveLength(1);
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("disposeAll 释放镜像的订阅，不碰 captain 的 runtime 之外的事", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    await h.mux.disposeAll();
    expect(captain.disposedCount).toBe(1);
    expect(h.live.unsubscribes).toBe(1);
    expect(h.live.listeners).toHaveLength(0);
  });
});
