import { describe, expect, test } from "bun:test";
import {
  DEFAULT_SESSION_ID,
  PROCESS_ROUTE,
  sessionRoute,
  type SessionActivity,
  type SessionLiveState,
} from "@steer/pi-contracts";
import { Mux, type RuntimeFactory, type SessionRuntime } from "./mux";
import { UIDialogChannel, registerAttachChannel } from "./ui-channel";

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
    const runtime = new FakeRuntime(id, cwd, out);
    runtime.clock = () => clock.value;
    runtimes.push(runtime);
    return runtime;
  };
  const mux = new Mux({
    factory,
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
