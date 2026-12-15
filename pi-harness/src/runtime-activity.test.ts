import { describe, expect, test } from "bun:test";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "./runtime";

/** 假 session：测试直接驱动订阅器发事件，并手动改主会话的三个活动分量；
 * 其余字段是 get_state 要读的事实（带缺省值，用例按需改） */
class FakeActivitySession {
  private listener: ((event: unknown) => void) | null = null;
  idle = true;
  bash = false;
  compacting = false;
  model = undefined;
  thinkingLevel = "off";
  isStreaming = false;
  steeringMode = "all" as const;
  followUpMode = "all" as const;
  sessionFile = undefined;
  sessionId = "activity-1";
  sessionName = undefined;
  autoCompactionEnabled = true;
  messages: unknown[] = [];
  pendingMessageCount = 0;

  subscribe(listener: (event: unknown) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  dispose(): void {}

  get isIdle(): boolean {
    return this.idle;
  }

  get isBashRunning(): boolean {
    return this.bash;
  }

  get isCompacting(): boolean {
    return this.compacting;
  }
}

function makeRuntime(session: FakeActivitySession, clock: { value: number }): PiSessionRuntime {
  return PiSessionRuntime.fromSession(session as unknown as AgentSession, {
    id: "activity-1",
    cwd: "/tmp",
    out: () => {},
    log: () => {},
    now: () => clock.value,
  });
}

function assistantEnd(stopReason: string, errorMessage?: string) {
  return {
    type: "message_end",
    message: {
      role: "assistant",
      content: [],
      stopReason,
      ...(errorMessage !== undefined ? { errorMessage } : {}),
    },
  };
}

/** 取私有的 uiContext（真实路径经 bindExtensions，单测直接拿） */
function uiOf(runtime: PiSessionRuntime): ExtensionUIContext {
  return (runtime as unknown as { uiContext: () => ExtensionUIContext }).uiContext();
}

describe("runtime 的容器行活态（channel.state 的 data.live）", () => {
  test("初始空闲；每个事件刷新 lastActiveAt；markActive 心跳续期", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    expect(runtime.liveState()).toMatchObject({
      running: false,
      turnRunning: false,
      lastTurnFailed: false,
      lastActiveAt: 1_000,
    });

    clock.value = 2_000;
    session.emit({ type: "turn_start" });
    expect(runtime.liveState().lastActiveAt).toBe(2_000);

    clock.value = 3_000;
    runtime.markActive();
    expect(runtime.liveState().lastActiveAt).toBe(3_000);
  });

  test("物理折叠：turn / bash / 压缩各自计入 running，互不冒充", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    session.idle = false;
    expect(runtime.liveState()).toMatchObject({ running: true, turnRunning: true });
    session.idle = true;

    session.bash = true;
    expect(runtime.liveState()).toMatchObject({ running: true, turnRunning: false, bashRunning: true });
    session.bash = false;

    session.compacting = true;
    expect(runtime.liveState()).toMatchObject({
      running: true,
      compacting: true,
      turnRunning: false,
    });
  });

  test("summary 是活跃分量拼成的人话：在跑的分量逐个点名，空闲不带", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    expect(runtime.liveState().summary).toBeUndefined();
    session.idle = false;
    expect(runtime.liveState().summary).toBe("正在运行 turn");
    session.bash = true;
    expect(runtime.liveState().summary).toBe("正在运行 turn · 后台命令执行中");
    // 压缩期间 turn 不单独点名（压缩就是 turn 在跑时的收尾动作）
    session.compacting = true;
    expect(runtime.liveState().summary).toBe("正在压缩上下文 · 后台命令执行中");
    session.idle = true;
    session.compacting = false;
    session.bash = false;
    expect(runtime.liveState().summary).toBeUndefined();
  });

  test("pending 界面请求不计入 liveState.running，但 summary 点名待应答（终止裁决读人话）", async () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    // 发一条需要应答的 select：通道挂起等待，pendingUICount 变 1
    void uiOf(runtime).select("请选择", ["a", "b"]).catch(() => {});
    await Promise.resolve();

    expect(runtime.liveState()).toMatchObject({
      running: false,
      turnRunning: false,
      pendingUICount: 1,
    });
    // 「在算」与「等人」分开：running 不含 pending，但人话告诉宿主有人在等
    expect(runtime.liveState().summary).toBe("1 个待应答请求");
  });

  test("assistant message_end 以最后一条为准：error 置位，stop/length/aborted 清位", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    session.emit(assistantEnd("error", "provider exploded"));
    expect(runtime.liveState()).toMatchObject({
      lastTurnFailed: true,
      lastErrorMessage: "provider exploded",
    });

    // 同一轮里后面的 assistant 消息正常收尾：红点必须撤回（「以 error 结束」的
    // 是整轮收尾消息，不是曾经出现过错误消息）
    session.emit(assistantEnd("stop"));
    expect(runtime.liveState()).toMatchObject({ lastTurnFailed: false });
    expect(runtime.liveState().lastErrorMessage).toBeUndefined();

    for (const stopReason of ["length", "aborted", "toolUse"]) {
      session.emit(assistantEnd("error", "boom"));
      session.emit(assistantEnd(stopReason));
      expect(runtime.liveState().lastTurnFailed).toBe(false);
    }
  });

  test("agent_start 清掉上一轮的失败；工具结果的消息不参与判定", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    session.emit(assistantEnd("error", "boom"));
    expect(runtime.liveState().lastTurnFailed).toBe(true);

    session.emit({ type: "agent_start" });
    expect(runtime.liveState().lastTurnFailed).toBe(false);
    expect(runtime.liveState().lastErrorMessage).toBeUndefined();

    // 工具报错不是主 agent 的收尾：role 不是 assistant，不进判定
    session.emit({
      type: "message_end",
      message: { role: "toolResult", stopReason: "error", errorMessage: "tool failed" },
    });
    expect(runtime.liveState().lastTurnFailed).toBe(false);
  });
});

describe("runtime 的落定事实（agent_settled → RuntimeFact / work* 事件来源）", () => {
  test("aborted 落定不记事实（即使最后一轮以 error 收尾）", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    session.emit(assistantEnd("error", "boom"));
    session.emit({ type: "agent_settled", aborted: true });
    expect(runtime.drainFacts()).toEqual([]);
  });

  test("最后一轮失败 → failed，summary = lastErrorMessage（无则省略）", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    session.emit(assistantEnd("error", "provider exploded"));
    session.emit({ type: "agent_settled", aborted: false });
    expect(runtime.drainFacts()).toEqual([
      { kind: "turnSettled", outcome: "failed", summary: "provider exploded" },
    ]);

    // 没有 errorMessage：summary 缺省
    session.emit({ type: "agent_start" });
    session.emit(assistantEnd("error"));
    session.emit({ type: "agent_settled", aborted: false });
    expect(runtime.drainFacts()).toEqual([{ kind: "turnSettled", outcome: "failed" }]);
  });

  test("正常落定 → completed（不带 summary）；drainFacts 取走并清空", () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    session.emit({ type: "agent_settled", aborted: false });
    expect(runtime.drainFacts()).toEqual([{ kind: "turnSettled", outcome: "completed" }]);
    expect(runtime.drainFacts()).toEqual([]);
  });

  test("落定时仍在等用户（waiting）→ 不记；应答后的下一轮落定再报 completed", async () => {
    const clock = { value: 1_000 };
    const session = new FakeActivitySession();
    const runtime = makeRuntime(session, clock);

    void uiOf(runtime).select("等你确认", ["a", "b"]).catch(() => {});
    await Promise.resolve();
    expect(runtime.liveState()).toMatchObject({ pendingUICount: 1 });
    session.emit({ type: "agent_settled", aborted: false });
    expect(runtime.drainFacts()).toEqual([]);

    // 用户应答（待答归零）后的下一轮落定：报 completed
    const pending = runtime.pendingUIRequests()[0] as { id: string };
    runtime.handleLetter(JSON.stringify({ type: "extension_ui_response", id: pending.id, value: "a" }));
    await Promise.resolve();
    expect(runtime.liveState()).toMatchObject({ pendingUICount: 0 });
    session.emit({ type: "agent_settled", aborted: false });
    expect(runtime.drainFacts()).toEqual([{ kind: "turnSettled", outcome: "completed" }]);
    runtime.dispose();
  });
});

describe("get_state 的事实字段", () => {
  test("带本会话的 cwd（Pi 的 RpcSessionState 没有，harness 自己加）；真实会话不带 readOnly", () => {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(new FakeActivitySession() as unknown as AgentSession, {
      id: "state-1",
      cwd: "/tmp/proj",
      out: (line) => emitted.push(line),
      log: () => {},
    });
    runtime.handleLetter('{"id":"1","type":"get_state"}');
    const reply = JSON.parse(emitted[0]!) as { data: Record<string, unknown> };
    expect(reply.data).toMatchObject({ sessionId: "activity-1", messageCount: 0, cwd: "/tmp/proj" });
    expect("readOnly" in reply.data).toBe(false);
    runtime.dispose();
  });
});
