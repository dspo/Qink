import { describe, expect, test } from "bun:test";
import type { AgentSession, ExtensionUIContext } from "@earendil-works/pi-coding-agent";
import { PiSessionRuntime } from "./runtime";

/** 假 session：测试直接驱动订阅器发事件，并手动改主会话的三个活动分量 */
class FakeActivitySession {
  private listener: ((event: unknown) => void) | null = null;
  idle = true;
  bash = false;
  compacting = false;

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

describe("runtime 的容器行活态（activity）", () => {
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

  test("pending 界面请求不计入 liveState.running，但 status 的终止谓词照旧算在跑", async () => {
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
    // 终止裁决保守：有人等着应答也算「别急着退出」
    expect(runtime.status()).toMatchObject({ running: true, pendingUICount: 1 });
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
