import { describe, expect, test } from "bun:test";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_SESSION_ID,
  PROCESS_ROUTE,
  sessionRoute,
  type SessionActivity,
  type SessionLiveState,
} from "@steer/pi-contracts";
import { Mux, type MirrorFactory, type RuntimeFactory, type SessionRuntime } from "./mux";
import { UIDialogChannel, registerAttachChannel } from "./ui-channel";
import {
  parseSubagentMirrorAddress,
  SubagentMirror,
  type SubagentMirrorFace,
  type SubagentMirrorRecord,
  type SubagentMirrorResolution,
  type SubagentMirrorSource,
} from "./subagent-mirror";

/** 假 runtime：记录信纸与释放次数，出站原样回声（复用器加前缀后可断言归属） */
class FakeRuntime implements SessionRuntime {
  readonly letters: string[] = [];
  disposedCount = 0;
  gracefulCount = 0;
  sleepableOverride: boolean | null = null;
  statusOverride: SessionActivity | null = null;
  liveOverride: SessionLiveState | null = null;
  activeMarks = 0;
  clock: (() => number) | null = null;
  pending: unknown[] = [];
  /** 在途一轮的事件行（真实实现见 runtime.ts 的本轮缓存） */
  replay: string[] = [];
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

  status(): SessionActivity {
    return (
      this.statusOverride ?? {
        running: !this.sleepable,
        turnRunning: !this.sleepable,
        bashRunning: false,
        compacting: false,
        pendingUICount: this.pending.length,
        pendingAskCount: 0,
        subagentRunning: false,
      }
    );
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
    /** 只读镜像通道工厂（生产接线见 main.ts） */
    mirror?: MirrorFactory;
  } = {},
): Harness {
  const emitted: string[] = [];
  const runtimes: FakeRuntime[] = [];
  const clock = { value: 1_000_000 };
  const memory = { value: 0, readings: [] as number[] };
  let quits = 0;
  // 置为 true 时工厂拒绝创建（附着失败路径的测试用）
  let failAttachments = false;
  const factory: RuntimeFactory = async (id, cwd, out) => {
    if (failAttachments) throw new Error("attach exploded");
    if (id.includes(":")) {
      // 硬闸的地基：带 `:` 的 id 绝不该递到这里（镜像地址由 mirror 工厂接手）
      throw new Error(`factory must never see a namespaced id: ${id}`);
    }
    const runtime = new FakeRuntime(id, cwd, out);
    runtime.clock = () => clock.value;
    runtimes.push(runtime);
    return runtime;
  };
  const mux = new Mux({
    factory,
    ...(options.mirror ? { mirror: options.mirror } : {}),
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

describe("控制面 /process", () => {
  test("hello 回 SDK 版本与协议版本，带 /process 前缀", () => {
    const h = setup({ piVersion: "1.5.0" });
    h.mux.handleLine('/process {"op":"hello"}');
    expect(h.emitted).toEqual([
      '/process {"op":"hello","ok":true,"piVersion":"1.5.0","protocolVersion":2}',
    ]);
    expect(h.emitted[0].startsWith(PROCESS_ROUTE + " ")).toBe(true);
  });

  test("open 建立会话，cwd 传给工厂", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    expect(h.runtimes).toHaveLength(1);
    expect(h.runtimes[0].cwd).toBe("/tmp/proj");
    expect(h.emitted).toContain('/process {"op":"open","id":"s1","ok":true}');
  });

  test("close 立即释放 runtime，会话条目保留供重新附着", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    expect(h.runtimes[0].disposedCount).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(0);
    expect(h.mux.entryCount).toBe(1);
    expect(h.emitted).toContain('/process {"op":"close","id":"s1","ok":true}');
  });

  test("open 缺 cwd 回失败", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1"}');
    await settle();
    expect(h.emitted[0]).toBe('/process {"op":"open","id":"s1","ok":false,"error":"open requires id and cwd"}');
  });

  test("未知控制操作回失败", () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"nope"}');
    expect(h.emitted[0]).toBe('/process {"op":"nope","ok":false,"error":"unknown op"}');
  });
});

describe("终止控制面：status 与优雅 close", () => {
  test("status 活着的空闲会话不在跑", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.mux.handleLine('/process {"op":"status","id":"s1"}');
    expect(h.emitted).toContain(
      '/process {"op":"status","id":"s1","ok":true,"running":false,"turnRunning":false,"bashRunning":false,"compacting":false,"pendingUICount":0,"pendingAskCount":0,"subagentRunning":false}',
    );
  });

  test("status busy 会话在跑", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.runtimes[0].sleepableOverride = false;
    h.mux.handleLine('/process {"op":"status","id":"s1"}');
    expect(h.emitted.some((l) => l.startsWith('/process {"op":"status","id":"s1","ok":true,"running":true'))).toBe(true);
  });

  test("status 休眠会话不在跑；未知 id 回失败", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    h.mux.handleLine('/process {"op":"status","id":"s1"}');
    expect(h.emitted.some((l) => l.startsWith('/process {"op":"status","id":"s1","ok":true,"running":false'))).toBe(true);
    h.mux.handleLine('/process {"op":"status","id":"nope"}');
    expect(h.emitted).toContain('/process {"op":"status","id":"nope","ok":false,"error":"session not opened"}');
  });

  test("close graceMs=0 立即释放（不走优雅路径）", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.runtimes[0].sleepableOverride = false;
    h.mux.handleLine('/process {"op":"close","id":"s1","graceMs":0}');
    await settle();
    expect(h.runtimes[0].gracefulCount).toBe(0);
    expect(h.runtimes[0].disposedCount).toBe(1);
  });

  test("close graceMs>0 且 busy 走优雅路径，落定后才应答", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.runtimes[0].sleepableOverride = false;
    h.mux.handleLine('/process {"op":"close","id":"s1","graceMs":5000}');
    await settle();
    expect(h.runtimes[0].gracefulCount).toBe(1);
    expect(h.emitted).toContain('/process {"op":"close","id":"s1","ok":true}');
  });

  test("优雅关闭进行中拒新命令（closing），不重新附着", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.runtimes[0].sleepableOverride = false;
    let releaseGrace!: () => void;
    h.runtimes[0].gracefulDispose = () => new Promise<void>((r) => (releaseGrace = r));
    h.mux.handleLine('/process {"op":"close","id":"s1","graceMs":5000}');
    await settle();
    // 宽限窗口内到达的命令被拒，不复活正准备取消的工作
    h.mux.handleLine('/sessions/s1 {"id":"9","type":"prompt"}');
    await settle();
    expect(h.emitted.some((l) => l.includes("session closing"))).toBe(true);
    expect(h.emitted).not.toContain('/process {"op":"close","id":"s1","ok":true}');
    releaseGrace();
    await settle();
    expect(h.emitted).toContain('/process {"op":"close","id":"s1","ok":true}');
  });
});

describe("附着进度 op:progress", () => {
  /** 带可注入工厂的极简装配：进度测试只关心 /process 出站序列 */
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

  test("真实 attach 发 models + resources 两阶段，先于 open 应答，带耗时", async () => {
    const { emitted, mux } = setupWithFactory(async (id, cwd, out, onProgress) => {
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
      return new FakeRuntime(id, cwd, out);
    });
    mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    const parsed = emitted.map((line) => JSON.parse(line.slice(PROCESS_ROUTE.length + 1)) as Record<string, unknown>);
    const openIndex = parsed.findIndex((m) => m.op === "open");
    const modelsIndex = parsed.findIndex((m) => m.op === "progress" && m.phase === "models");
    const resourcesIndex = parsed.findIndex((m) => m.op === "progress" && m.phase === "resources");
    expect(modelsIndex).toBeGreaterThanOrEqual(0);
    expect(resourcesIndex).toBe(modelsIndex + 1);
    expect(openIndex).toBeGreaterThan(resourcesIndex);
    expect(parsed[modelsIndex]).toMatchObject({ op: "progress", id: "s1", phase: "models", providers: ["anthropic"], models: 42 });
    expect(parsed[resourcesIndex]).toMatchObject({ op: "progress", id: "s1", phase: "resources", skills: ["one", "two"], trusted: true });
    expect(typeof parsed[modelsIndex]!.elapsedMs).toBe("number");
  });

  test("幂等 open（命中活 runtime）不发 progress", async () => {
    const { emitted, mux } = setupWithFactory(async (id, cwd, out, onProgress) => {
      onProgress("models", { providers: [], models: 0 });
      return new FakeRuntime(id, cwd, out);
    });
    mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    const progressCountAfterFirst = emitted.filter((line) => line.includes('"op":"progress"')).length;
    expect(progressCountAfterFirst).toBe(1);
    mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    expect(emitted.filter((line) => line.includes('"op":"progress"')).length).toBe(progressCountAfterFirst);
  });
});

describe("幂等 open 与未决请求重发", () => {
  test("对活着的会话再次 open 不重建，只重发未决的界面请求", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    const pendingRequest = {
      type: "extension_ui_request",
      id: "ui-1",
      method: "select",
      title: "允许 bash?",
      options: ["允许一次", "始终允许", "拒绝"],
    };
    h.runtimes[0].pending = [pendingRequest];
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/other"}');
    await settle();
    // 不重建：仍是一个 runtime
    expect(h.runtimes).toHaveLength(1);
    // 未决请求按会话路由原样重发
    expect(h.emitted).toContain(`${sessionRoute("s1")} ${JSON.stringify(pendingRequest)}`);
    expect(h.emitted).toContain('/process {"op":"open","id":"s1","ok":true}');
  });
});

describe("幂等 open 重放在途一轮的事件行（B2）", () => {
  const turnLine1 = '{"type":"agent_start"}';
  const turnLine2 =
    '{"type":"message_update","usage":{},"assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"你"}}';

  test("流式中 open：先按序重放事件行，再重发未决请求，最后应答 open", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    h.runtimes[0].replay = [turnLine1, turnLine2];
    h.runtimes[0].pending = [{ type: "extension_ui_request", id: "ui-1", method: "select", title: "允许?" }];
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    // 不重建：仍是一个 runtime
    expect(h.runtimes).toHaveLength(1);
    // 顺序：事件行原样（带会话前缀）→ 未决请求 → open 应答；
    // 应答是宿主的「会话就绪」信号，重放必须赶在它前面。
    // 全部用 lastIndexOf 对齐到第二次 open 发出的那批行
    const replayIdx1 = h.emitted.findIndex((line) => line.endsWith(turnLine1));
    const replayIdx2 = h.emitted.findIndex((line) => line.endsWith(turnLine2));
    const pendingIdx = h.emitted.findIndex((line) => line.includes('"ui-1"'));
    const openIdx = h.emitted.lastIndexOf('/process {"op":"open","id":"s1","ok":true}');
    expect(replayIdx1).toBeGreaterThanOrEqual(0);
    expect(replayIdx2).toBeGreaterThan(replayIdx1);
    expect(pendingIdx).toBeGreaterThan(replayIdx2);
    expect(openIdx).toBeGreaterThan(pendingIdx);
  });

  test("一轮已结束（重放队列为空）：open 不重放，只重发未决请求", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    h.runtimes[0].replay = []; // agent_settled 已把缓存清空
    h.runtimes[0].pending = [{ type: "extension_ui_request", id: "ui-2", method: "confirm", title: "继续?" }];
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    const sessionLines = h.emitted.filter((line) => line.startsWith(`${sessionRoute("s1")} `));
    expect(sessionLines.some((line) => line.includes('"agent_start"'))).toBe(false);
    expect(sessionLines.some((line) => line.includes('"ui-2"'))).toBe(true);
    expect(h.emitted).toContain('/process {"op":"open","id":"s1","ok":true}');
  });
});

describe("会话路由 /sessions/<id>", () => {
  test("信纸交给活着 runtime，出站回声带该会话前缀", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    h.mux.handleLine('/sessions/s1 {"id":"1","type":"get_state"}');
    expect(h.runtimes[0].letters).toEqual(['{"id":"1","type":"get_state"}']);
    expect(h.emitted).toContain(`${sessionRoute("s1")} {"echo":"{\\"id\\":\\"1\\",\\"type\\":\\"get_state\\"}"}`);
  });

  test("两个会话交错出站，前缀各自正确（归属靠输出口身份）", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"a","cwd":"/tmp"}');
    h.mux.handleLine('/process {"op":"open","id":"b","cwd":"/tmp"}');
    await settle();
    h.mux.handleLine('/sessions/a {"id":"1","type":"get_state"}');
    h.mux.handleLine('/sessions/b {"id":"2","type":"get_state"}');
    h.mux.handleLine('/sessions/a {"id":"3","type":"abort"}');
    const echoes = h.emitted.filter((line) => line.includes('"echo"'));
    expect(echoes).toHaveLength(3);
    expect(echoes[0].startsWith("/sessions/a ")).toBe(true);
    expect(echoes[1].startsWith("/sessions/b ")).toBe(true);
    expect(echoes[2].startsWith("/sessions/a ")).toBe(true);
    expect(h.runtimes[0].letters).toHaveLength(2);
    expect(h.runtimes[1].letters).toHaveLength(1);
  });

  test("从未 open 过的 id：不自动新建，按 Pi 应答形状回失败", async () => {
    const h = setup();
    h.mux.handleLine('/sessions/ghost {"id":"7","type":"prompt","message":"hi"}');
    expect(h.emitted).toEqual([
      '/sessions/ghost {"id":"7","type":"response","command":"prompt","success":false,"error":"session not opened"}',
    ]);
    expect(h.runtimes).toHaveLength(0);
  });

  test("失败应答：信纸没有 id 时省略 id 字段", () => {
    const h = setup();
    h.mux.handleLine('/sessions/ghost {"type":"get_state"}');
    expect(h.emitted[0]).toBe(
      '/sessions/ghost {"type":"response","command":"get_state","success":false,"error":"session not opened"}',
    );
  });

  test("无前缀落到 default 会话，cwd 取进程工作目录", async () => {
    const h = setup();
    h.mux.handleLine('{"id":"9","type":"get_state"}');
    await settle();
    expect(h.runtimes).toHaveLength(1);
    expect(h.runtimes[0].id).toBe(DEFAULT_SESSION_ID);
    expect(h.runtimes[0].cwd).toBe(process.cwd());
    expect(h.runtimes[0].letters).toEqual(['{"id":"9","type":"get_state"}']);
    expect(h.emitted.some((line) => line.startsWith(`${sessionRoute(DEFAULT_SESSION_ID)} {"echo"`))).toBe(true);
  });

  test("已休眠的会话：命令到达时按同一 id 与 cwd 重新附着", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    h.mux.handleLine('/sessions/s1 {"id":"5","type":"get_state"}');
    await settle();
    // 第二个 runtime，同一个 id 与 cwd
    expect(h.runtimes).toHaveLength(2);
    expect(h.runtimes[1].id).toBe("s1");
    expect(h.runtimes[1].cwd).toBe("/tmp/proj");
    expect(h.runtimes[1].letters).toEqual(['{"id":"5","type":"get_state"}']);
  });
});

describe("EOF / disposeAll", () => {
  test("disposeAll 释放全部活着的 runtime", async () => {
    const h = setup();
    h.mux.handleLine('/process {"op":"open","id":"a","cwd":"/tmp"}');
    h.mux.handleLine('/process {"op":"open","id":"b","cwd":"/tmp"}');
    await settle();
    await h.mux.disposeAll();
    expect(h.runtimes[0].disposedCount).toBe(1);
    expect(h.runtimes[1].disposedCount).toBe(1);
  });
});

describe("附着失败时的排队信纸（A4）", () => {
  test("open 附着失败：全部排队的信纸各回一条失败应答", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    h.setFailAttachments(true);
    h.mux.handleLine('/process {"op":"open","id":"s9","cwd":"/tmp"}');
    h.mux.handleLine('/sessions/s9 {"id":"1","type":"get_state"}');
    h.mux.handleLine('/sessions/s9 {"id":"2","type":"get_commands"}');
    await settle();
    const sessionFailures = h.emitted.filter((line) => line.startsWith("/sessions/s9 "));
    // 每条排队信纸都有自己的失败应答，页面不会挂死
    expect(sessionFailures).toHaveLength(2);
    expect(JSON.parse(sessionFailures[0]!.slice("/sessions/s9 ".length))).toMatchObject({
      id: "1",
      type: "response",
      command: "get_state",
      success: false,
      error: "session attach failed",
    });
    expect(JSON.parse(sessionFailures[1]!.slice("/sessions/s9 ".length))).toMatchObject({
      id: "2",
      command: "get_commands",
      success: false,
    });
    // open 本身回失败
    expect(h.emitted.some((line) => line === '/process {"op":"open","id":"s9","ok":false,"error":"attach exploded"}')).toBe(
      true,
    );
  });

  test("已休眠会话重新附着失败：全部排队的信纸各回一条失败应答", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    h.setFailAttachments(true);
    h.mux.handleLine('/sessions/s1 {"id":"1","type":"get_state"}');
    h.mux.handleLine('/sessions/s1 {"id":"2","type":"abort"}');
    await settle();
    const sessionFailures = h.emitted.filter((line) => line.startsWith("/sessions/s1 "));
    expect(sessionFailures).toHaveLength(2);
    expect(JSON.parse(sessionFailures[0]!.slice("/sessions/s1 ".length))).toMatchObject({
      id: "1",
      command: "get_state",
      success: false,
      error: "session reattach failed",
    });
    expect(JSON.parse(sessionFailures[1]!.slice("/sessions/s1 ".length))).toMatchObject({
      id: "2",
      command: "abort",
      success: false,
    });
  });
});

describe("休眠会话的 open 更新 cwd（A6）", () => {
  test("对已休眠会话 open 新 cwd 之后，命令驱动的重新附着按新目录", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/old"}');
    await settle();
    expect(h.runtimes[0]!.cwd).toBe("/tmp/old");
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    // open 新 cwd：休眠条目重建，按新目录
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/new"}');
    await settle();
    expect(h.runtimes).toHaveLength(2);
    expect(h.runtimes[1]!.cwd).toBe("/tmp/new");
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    // 关键：纯命令驱动的重新附着用 open 更新过的表项 cwd
    h.mux.handleLine('/sessions/s1 {"id":"1","type":"get_state"}');
    await settle();
    expect(h.runtimes).toHaveLength(3);
    expect(h.runtimes[2]!.cwd).toBe("/tmp/new");
  });
});

describe("休眠与退出计时（注入时钟，不真等）", () => {
  test("空闲满 idleSleepMs 且可休眠才释放", async () => {
    const h = setup({ idleSleepMs: 45_000, exitIdleMs: 600_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    const runtime = h.runtimes[0];

    h.clock.value += 44_999;
    h.mux.tick();
    expect(runtime.disposedCount).toBe(0);

    h.clock.value += 1;
    h.mux.tick();
    expect(runtime.disposedCount).toBe(1);
  });

  test("有 turn 在跑（不可休眠）时不释放", async () => {
    const h = setup({ idleSleepMs: 45_000, exitIdleMs: 600_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    h.runtimes[0].sleepableOverride = false; // turn 在跑
    h.clock.value += 45_000;
    h.mux.tick();
    expect(h.runtimes[0].disposedCount).toBe(0);
    h.runtimes[0].sleepableOverride = true; // turn 结束
    h.clock.value += 1;
    h.mux.tick();
    expect(h.runtimes[0].disposedCount).toBe(1);
  });

  test("没有活 runtime 满 exitIdleMs 才退出；活着期间重置计时", async () => {
    // 休眠时长拉大到 600s，让本测试只盯退出计时
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 60_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    // 活着：不断重置
    h.clock.value += 59_000;
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    // close 之后从表变空的时刻重新计 60 秒
    h.clock.value += 1_000;
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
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
      h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
      await settle();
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
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
    h.memory.value = 100;
    h.mux.tick();
    expect(h.quitted()).toBe(0);
    expect(h.runtimes[0]!.disposedCount).toBe(0);
    expect(h.mux.liveRuntimeCount).toBe(1);
  });

  test("超阈值但有 turn 在跑：不退出，空闲边界后再回收", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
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
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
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
    h.mux.handleLine('/process {"op":"open","id":"a","cwd":"/tmp"}');
    h.mux.handleLine('/process {"op":"open","id":"b","cwd":"/tmp"}');
    await settle();
    h.memory.value = 600;
    h.mux.tick();
    expect(h.runtimes[0]!.disposedCount).toBe(1);
    expect(h.runtimes[1]!.disposedCount).toBe(1);
    expect(h.quitted()).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(0);
  });

  test("休眠后内存回落到阈值以下：休眠但不退出", async () => {
    const h = setup({ idleSleepMs: 600_000, exitIdleMs: 600_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
    await settle();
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
      h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp"}');
      await settle();
      h.clock.value += 50;
      h.mux.tick();
      expect(h.runtimes[0].disposedCount).toBe(1);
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
  test("附着期间发出的 confirm，应答直投给登记通道；open 等判定完才应答", async () => {
    const emitted: string[] = [];
    let confirmed: boolean | undefined;
    let answered = false;
    const mux = new Mux({
      factory: async (id, cwd, out) => {
        const channel = new UIDialogChannel(out, () => {}, `runtime ${id}`);
        const unregister = registerAttachChannel(id, channel);
        try {
          // 模拟装配期的信任询问：attach 在等服务装配，应答不来就往前走不了。
          const response = await channel.dialog("confirm", { title: "项目信任", message: `信任 ${cwd}？` });
          confirmed = response.cancelled !== true && response.confirmed === true;
          answered = true;
        } finally {
          unregister();
        }
        return new FakeRuntime(id, cwd, out);
      },
      emit: (line) => emitted.push(line),
      log: () => {},
      piVersion: "test",
      idleSleepMs: 120_000,
      exitIdleMs: 120_000,
    });

    mux.handleLine('/process {"op":"open","id":"trust","cwd":"/tmp/proj"}');
    await settle();
    // 请求先到页面，open 应答还没发；attach 卡在 confirm 上。
    expect(answered).toBe(false);
    const requestLine = emitted.find((line) => line.includes('"method":"confirm"'));
    expect(requestLine).toBeDefined();
    expect(emitted.some((line) => line.startsWith(PROCESS_ROUTE + " ") && line.includes('"op":"open"'))).toBe(false);

    const request = JSON.parse(
      requestLine!.slice(sessionRoute("trust").length + 1),
    ) as Record<string, unknown>;
    mux.handleLine(
      sessionRoute("trust") + " " + JSON.stringify({ type: "extension_ui_response", id: request.id, confirmed: true }),
    );
    await settle();
    expect(answered).toBe(true);
    expect(confirmed).toBe(true);
    expect(emitted).toContain('/process {"op":"open","id":"trust","ok":true}');
    // 应答被通道吞下，没有排进附着完成后才处理的信纸队列（假 runtime 会回声）。
    expect(emitted.every((line) => !line.includes('"echo"'))).toBe(true);
    mux.stopTimer();
  });
});

describe("容器行活态 op:activity", () => {
  const activityLines = (emitted: string[]) =>
    emitted
      .filter((line) => line.startsWith(PROCESS_ROUTE + " "))
      .map((line) => JSON.parse(line.slice(PROCESS_ROUTE.length + 1)) as Record<string, unknown>)
      .filter((msg) => msg.op === "activity");

  test("活态快照变化才推 activity；等值不重发", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    const runtime = h.runtimes[0]!;

    // 初始空闲快照：running=false，lastActiveAt 原样带出
    h.mux.tickActivity();
    const first = activityLines(h.emitted);
    expect(first).toHaveLength(1);
    expect(first[0]).toMatchObject({
      op: "activity",
      id: "s1",
      running: false,
      turnRunning: false,
      lastTurnFailed: false,
      lastActiveAt: 1_000_000,
    });

    // 快照没变：不重发
    h.mux.tickActivity();
    expect(activityLines(h.emitted)).toHaveLength(1);

    // 打开 turn：running 折叠为 true，变化即发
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
    };
    h.mux.tickActivity();
    const afterRunning = activityLines(h.emitted);
    expect(afterRunning).toHaveLength(2);
    expect(afterRunning[1]).toMatchObject({ id: "s1", running: true, turnRunning: true });

    // pending 不计入 running（与 status 的终止谓词分开）
    runtime.liveOverride = {
      ...runtime.liveOverride,
      running: false,
      turnRunning: false,
      pendingUICount: 1,
      pendingAskCount: 1,
      lastActiveAt: 1_000_200,
    };
    h.mux.tickActivity();
    const afterPending = activityLines(h.emitted);
    expect(afterPending).toHaveLength(3);
    expect(afterPending[2]).toMatchObject({
      running: false,
      pendingUICount: 1,
      pendingAskCount: 1,
    });
    h.mux.stopTimer();
  });

  test("state 折叠（issue_14）：error > waiting > running > ready，clearing 同帧回落", async () => {
    const h = setup({ activityHeartbeatMs: 1_000_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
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
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "ready" });

    // 物理在跑：running
    runtime.liveOverride = { ...base, running: true, turnRunning: true, lastActiveAt: 1_000_100 };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "running" });

    // ask 停车（pendingAskCount>0）：waiting 压过物理在跑（后台 bash 仍在飞）
    runtime.liveOverride = { ...base, running: true, bashRunning: true, pendingAskCount: 1, lastActiveAt: 1_000_200 };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "waiting", running: true, pendingAskCount: 1 });

    // elicitation 请求（pendingUICount>0）同样 waiting
    runtime.liveOverride = { ...base, pendingUICount: 1, lastActiveAt: 1_000_300 };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "waiting" });

    // 应答提交 / 超时撤下（计数归零）：turn 继续跑则回 running
    runtime.liveOverride = { ...base, running: true, turnRunning: true, lastActiveAt: 1_000_400 };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "running" });

    // 落定且无 pending：回 ready
    runtime.liveOverride = { ...base, lastActiveAt: 1_000_500 };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "ready" });

    // 最后一轮失败：error 压过 waiting 与 running
    runtime.liveOverride = { ...base, running: true, turnRunning: true, pendingAskCount: 1, lastTurnFailed: true, lastActiveAt: 1_000_600 };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "error" });
    h.mux.stopTimer();
  });

  test("收口快照的 state：失败保留 error，否则 ready（runtime 释放后不残留 waiting/running）", async () => {
    const h = setup({ activityHeartbeatMs: 5_000_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
    const runtime = h.runtimes[0]!;
    // 阻塞中休眠（释放前 pending 非零）：收口快照物理活动全灭、pending 归零，
    // state 不得残留 waiting
    runtime.liveOverride = {
      running: false, turnRunning: false, bashRunning: false, compacting: false,
      pendingUICount: 0, pendingAskCount: 1, subagentRunning: false,
      lastTurnFailed: false, lastActiveAt: 1_000_000,
    };
    h.mux.tickActivity();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "waiting" });
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    expect(activityLines(h.emitted).at(-1)).toMatchObject({ state: "ready", pendingAskCount: 0 });
    h.mux.stopTimer();
  });

  test("running 时超过心跳间隔刷新 lastActiveAt 并重发", async () => {
    const h = setup({ activityHeartbeatMs: 30_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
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
    expect(activityLines(h.emitted)).toHaveLength(1);
    expect(runtime.activeMarks).toBe(1); // 首次推送即视为心跳起点

    // 未到心跳间隔：快照没变就不发，也不调 markActive
    h.clock.value += 10_000;
    h.mux.tickActivity();
    expect(activityLines(h.emitted)).toHaveLength(1);
    expect(runtime.activeMarks).toBe(1);

    // 到点：markActive 把 lastActiveAt 推到注入时钟，快照变化触发重发
    h.clock.value += 20_000;
    h.mux.tickActivity();
    const lines = activityLines(h.emitted);
    expect(lines).toHaveLength(2);
    expect(runtime.activeMarks).toBe(2);
    expect(lines[1]).toMatchObject({ running: true, lastActiveAt: 1_030_000 });
    h.mux.stopTimer();
  });

  test("runtime 释放后推收口快照：活动全灭，失败与最后活动保留", async () => {
    const h = setup({ activityHeartbeatMs: 5_000_000 });
    h.mux.handleLine('/process {"op":"open","id":"s1","cwd":"/tmp/proj"}');
    await settle();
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
    h.mux.handleLine('/process {"op":"close","id":"s1"}');
    await settle();
    const lines = activityLines(h.emitted);
    const last = lines[lines.length - 1]!;
    expect(last).toMatchObject({
      op: "activity",
      id: "s1",
      running: false,
      turnRunning: false,
      lastTurnFailed: true,
      lastErrorMessage: "provider exploded",
      lastActiveAt: 1_000_500,
    });
    h.mux.stopTimer();
  });
});

// ── 只读镜像通道（subsession: 地址）─────────────────────────────────────

const MIRROR_ID = "subsession:cap-1/run-1";
const MIRROR_ROUTE = `${sessionRoute(MIRROR_ID)} `;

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
    mirror: (id, out) => {
      if (!parseSubagentMirrorAddress(id)) return undefined;
      const mirror = SubagentMirror.create({ id, out, log: () => {}, toWireEvent: (event) => event, resolve: () => live });
      mirrors.push(mirror);
      return mirror;
    },
  });
  const openMirror = async (): Promise<void> => {
    h.mux.handleLine(`/process {"op":"open","id":"${MIRROR_ID}","cwd":"/tmp"}`);
    await settle();
  };
  return { ...h, live, mirrors, openMirror };
}

/**
 * 镜像的地基接线（与 main.ts 同形）：镜像的数据源来自 `ctx.peek(captainId)`
 * ——只查询已活着的 captain；查不到就退回只读文件态。
 */
function mirrorSetup(options: { live?: FakeMirrorSource; detached?: FakeMirrorSource } = {}) {
  const live = options.live ?? new FakeMirrorSource("live");
  const detached = options.detached ?? new FakeMirrorSource("file");
  const mirrors: SubagentMirror[] = [];
  const h = setup({
    idleSleepMs: 45_000,
    exitIdleMs: 600_000,
    mirror: (id, out, ctx) => {
      // 与 main.ts 同一接线：地址不是 `subsession:<captainId>/<runId>` 形状就交回
      // undefined，由复用器按非法会话 id 拒（这种 id 绝不进 runtime 工厂）
      if (!parseSubagentMirrorAddress(id)) return undefined;
      const mirror = SubagentMirror.create({
        id,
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
    h.mux.handleLine('/process {"op":"open","id":"cap-1","cwd":"/tmp"}');
    await settle();
    const captain = h.runtimes[h.runtimes.length - 1]!;
    captain.subagentMirror = live;
    return captain;
  };
  const openMirror = async (): Promise<void> => {
    h.mux.handleLine(`/process {"op":"open","id":"${MIRROR_ID}","cwd":"/tmp"}`);
    await settle();
  };
  return { ...h, live, detached, mirrors, openCaptain, openMirror };
}

describe("只读镜像通道：路由与控制面", () => {
  test("open 镜像：不建 captain runtime，独立表项，应答 ok", async () => {
    const h = mirrorSetup();
    await h.openMirror();
    // 镜像不装会话：runtime 工厂一次都没被调（captain 也没被拉起来）
    expect(h.runtimes).toHaveLength(0);
    expect(h.emitted).toContain(`/process {"op":"open","id":"${MIRROR_ID}","ok":true}`);
    expect(h.mux.entryCount).toBe(1);
    expect(h.mux.liveRuntimeCount).toBe(1);
    h.mux.stopTimer();
  });

  test("镜像的快照走数据源：get_entries 原样条目，get_state 只带事实", async () => {
    const h = mirrorSetup();
    await h.openMirror();
    h.mux.handleLine(`${MIRROR_ROUTE}{"id":"3","type":"get_entries"}`);
    h.mux.handleLine(`${MIRROR_ROUTE}{"id":"4","type":"get_state"}`);
    expect(h.emitted).toContain(
      `${MIRROR_ROUTE}{"id":"3","type":"response","command":"get_entries","success":true,"data":{"entries":[{"type":"message","id":"e1","parentId":null,"timestamp":"1","message":{"role":"user"}}],"leafId":"e1"}}`,
    );
    expect(h.emitted).toContain(
      `${MIRROR_ROUTE}{"id":"4","type":"response","command":"get_state","success":true,"data":{"sessionId":"run-1","messageCount":1}}`,
    );
    h.mux.stopTimer();
  });

  test("镜像的写面命令在复用器层同样只见到只读拒绝，且不惊动 captain", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    h.emitted.length = 0;
    h.mux.handleLine(`${MIRROR_ROUTE}{"id":"5","type":"prompt","message":"改一下"}`);
    expect(h.emitted).toEqual([
      `${MIRROR_ROUTE}{"id":"5","type":"response","command":"prompt","success":false,"error":"read-only subagent session"}`,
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
    // 两条都在镜像的路由上
    expect(h.emitted.filter((line) => line.startsWith(MIRROR_ROUTE))).toHaveLength(2);
    // captain 的信封上一条也不许有（归属靠输出口身份，绝不裸投）
    expect(h.emitted.filter((line) => line.startsWith(`${sessionRoute("cap-1")} `))).toHaveLength(0);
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
    h.mux.handleLine(`${MIRROR_ROUTE}{"id":"6","type":"get_entries"}`);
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

  test("close 幂等：只摘镜像自己的订阅，不影响 captain 的 status 与 activity", async () => {
    const h = mirrorSetup();
    const captain = await h.openCaptain();
    await h.openMirror();
    h.mux.handleLine(`/process {"op":"close","id":"${MIRROR_ID}"}`);
    await settle();
    h.mux.handleLine(`/process {"op":"close","id":"${MIRROR_ID}"}`);
    await settle();
    expect(h.emitted.filter((line) => line === `/process {"op":"close","id":"${MIRROR_ID}","ok":true}`)).toHaveLength(2);
    expect(h.live.unsubscribes).toBe(1);
    // captain 既没被释放也没被 abort：它自己那条会话照常活着
    expect(captain.disposedCount).toBe(0);
    expect(captain.gracefulCount).toBe(0);
    expect(h.mux.liveRuntimeCount).toBe(1);
    h.mux.handleLine(`/process {"op":"status","id":"cap-1"}`);
    expect(h.emitted.some((line) => line.includes('"op":"status"') && line.includes('"id":"cap-1"') && line.includes('"ok":true'))).toBe(true);
    h.mux.stopTimer();
  });

  test("close 后再 open：重建一个新镜像（重新订阅）", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    expect(h.mirrors).toHaveLength(1);
    h.mux.handleLine(`/process {"op":"close","id":"${MIRROR_ID}"}`);
    await settle();
    h.mux.handleLine(`/process {"op":"open","id":"${MIRROR_ID}","cwd":"/tmp"}`);
    await settle();
    expect(h.mirrors).toHaveLength(2);
    expect(h.live.unsubscribes).toBe(1);
    expect(h.live.listeners).toHaveLength(1);
    h.mux.stopTimer();
  });

  test("流式中重载 open：先按序重放镜像的事件行，最后应答 open", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    // 在途一轮：agent_start 起缓存（agent_settled 未到）
    h.live.emit({ type: "agent_start" } as AgentSessionEvent);
    h.live.emit({ type: "turn_start" } as AgentSessionEvent);
    h.emitted.length = 0;
    await h.openMirror();
    const replayStart = h.emitted.indexOf(`${MIRROR_ROUTE}{"type":"agent_start"}`);
    const replayTurn = h.emitted.indexOf(`${MIRROR_ROUTE}{"type":"turn_start"}`);
    const openIdx = h.emitted.lastIndexOf(`/process {"op":"open","id":"${MIRROR_ID}","ok":true}`);
    expect(replayStart).toBe(0);
    expect(replayTurn).toBe(1);
    expect(openIdx).toBeGreaterThan(replayTurn);
    // 不重建：镜像表项命中活 runtime
    expect(h.mirrors).toHaveLength(1);
    h.mux.stopTimer();
  });

  test("镜像不可证：open 回失败带原因，不留残行", async () => {
    const h = mirrorSetup({ live: new FakeMirrorSource("missing"), detached: new FakeMirrorSource("missing") });
    await h.openMirror();
    expect(h.emitted.some((line) =>
      line === `/process {"op":"open","id":"${MIRROR_ID}","ok":false,"error":"run run-1: its transcript is not recoverable after a restart"}`,
    )).toBe(true);
    // 失败的全新条目不留残行：命令到达时按「会话未打开」拒，绝不落 create
    expect(h.mux.entryCount).toBe(0);
    h.mux.stopTimer();
  });

  test("含 `:` 的普通 id 走 attach 路被硬闸拒：不触工厂、不落 create", async () => {
    const h = mirrorSetup();
    h.mux.handleLine('/process {"op":"open","id":"we:ird","cwd":"/tmp"}');
    await settle();
    expect(h.emitted).toContain('/process {"op":"open","id":"we:ird","ok":false,"error":"invalid session id"}');
    expect(h.runtimes).toHaveLength(0);
    expect(h.mux.entryCount).toBe(0);
    // 信纸直接来也一样：从未 open 过的 id 不自动新建
    h.mux.handleLine('/sessions/we:ird {"id":"8","type":"get_state"}');
    expect(h.emitted).toContain(
      '/sessions/we:ird {"id":"8","type":"response","command":"get_state","success":false,"error":"session not opened"}',
    );
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("不是镜像形状的带 `:` 地址：工厂交不出东西，同按非法会话 id 拒", async () => {
    const h = mirrorSetup();
    h.mux.handleLine('/process {"op":"open","id":"subsession:cap-1-no-slash","cwd":"/tmp"}');
    await settle();
    expect(h.emitted).toContain(
      '/process {"op":"open","id":"subsession:cap-1-no-slash","ok":false,"error":"invalid session id"}',
    );
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("没接镜像工厂时，带 `:` 的 id 一律非法（绝不允许触到 runtime 工厂）", async () => {
    const h = setup();
    h.mux.handleLine(`/process {"op":"open","id":"${MIRROR_ID}","cwd":"/tmp"}`);
    await settle();
    expect(h.emitted).toContain(`/process {"op":"open","id":"${MIRROR_ID}","ok":false,"error":"invalid session id"}`);
    expect(h.runtimes).toHaveLength(0);
    h.mux.stopTimer();
  });

  test("镜像的 status 与 activity 现算于运行记录：在飞的 run 算在跑", async () => {
    const h = mirrorSetup();
    await h.openCaptain();
    await h.openMirror();
    h.mux.handleLine(`/process {"op":"status","id":"${MIRROR_ID}"}`);
    expect(h.emitted).toContain(
      `/process {"op":"status","id":"${MIRROR_ID}","ok":true,"running":true,"turnRunning":true,"bashRunning":false,"compacting":false,"pendingUICount":0,"pendingAskCount":0,"subagentRunning":false,"summary":"子代理运行中"}`,
    );
    h.mux.tickActivity();
    const activity = h.emitted
      .filter((line) => line.startsWith(PROCESS_ROUTE + " "))
      .map((line) => JSON.parse(line.slice(PROCESS_ROUTE.length + 1)) as Record<string, unknown>)
      .filter((msg) => msg.op === "activity" && msg.id === MIRROR_ID);
    expect(activity).toHaveLength(1);
    expect(activity[0]).toMatchObject({ running: true, turnRunning: true, lastTurnFailed: false, lastActiveAt: 1_000 });
    // 等值不重发：再 tick 一次不添新行
    h.mux.tickActivity();
    expect(h.emitted.filter((line) => line.includes(`"activity","id":"${MIRROR_ID}"`))).toHaveLength(1);
    // 运行落定：activity 跟着翻面，红点来自 run.status
    h.live.runRecord = { status: "failed", startedAt: 1_000, settledAt: 2_000, execution: "exec-1" };
    h.mux.tickActivity();
    const lines = h.emitted
      .filter((line) => line.startsWith(PROCESS_ROUTE + " "))
      .map((line) => JSON.parse(line.slice(PROCESS_ROUTE.length + 1)) as Record<string, unknown>)
      .filter((msg) => msg.op === "activity" && msg.id === MIRROR_ID);
    expect(lines).toHaveLength(2);
    expect(lines[1]).toMatchObject({ running: false, lastTurnFailed: true, lastActiveAt: 2_000 });
    h.mux.stopTimer();
  });

  test("镜像不发 progress：open 只有一条应答，没有装载阶段播报", async () => {
    const h = mirrorSetup();
    await h.openMirror();
    expect(h.emitted.filter((line) => line.includes('"op":"progress"'))).toHaveLength(0);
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
    expect(h.emitted.filter((line) => line.startsWith(MIRROR_ROUTE))).toHaveLength(1);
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
    h.mux.handleLine(`/process {"op":"close","id":"${MIRROR_ID}"}`);
    await settle();
    expect(h.mux.liveRuntimeCount).toBe(0);
    h.clock.value += 31_000;
    h.mux.tick();
    expect(h.quitted()).toBe(1);
    h.mux.stopTimer();
  });

  test("镜像 open 的 cwd 为空串：按既有的 open requires id and cwd 拒，不建表项", async () => {
    const h = mirrorSetup();
    h.mux.handleLine(`/process {"op":"open","id":"${MIRROR_ID}","cwd":""}`);
    await settle();
    expect(h.emitted).toContain(
      `/process {"op":"open","id":"${MIRROR_ID}","ok":false,"error":"open requires id and cwd"}`,
    );
    expect(h.mirrors).toHaveLength(0);
    expect(h.runtimes).toHaveLength(0);
    expect(h.mux.entryCount).toBe(0);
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
