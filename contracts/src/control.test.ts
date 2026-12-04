/**
 * 会话展示态折叠（issue_14）：activity 快照的 state 字段是宿主四面
 * （容器行/页签/composer/跨 sheet 注意力）共用的单一事实源，优先级
 * error > waiting > running > ready 在这里锁死。
 */
import { describe, expect, test } from "bun:test";
import { foldSessionState, sessionActivity, type SessionLiveState } from "./index";

function live(patch: Partial<SessionLiveState> = {}): SessionLiveState {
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

describe("foldSessionState 优先级", () => {
  test("全空 = ready", () => {
    expect(foldSessionState(live())).toBe("ready");
  });

  test("物理在跑 = running（turn / bash / 压缩 / 子代理任一）", () => {
    expect(foldSessionState(live({ running: true, turnRunning: true }))).toBe("running");
    expect(foldSessionState(live({ running: true, bashRunning: true }))).toBe("running");
    expect(foldSessionState(live({ running: true, compacting: true }))).toBe("running");
    expect(foldSessionState(live({ running: true, subagentRunning: true }))).toBe("running");
  });

  test("阻塞待答 = waiting：pendingUi 或 pendingAsk 任一非零（waitingUser 同语义）", () => {
    expect(foldSessionState(live({ pendingUICount: 1 }))).toBe("waiting");
    expect(foldSessionState(live({ pendingAskCount: 2 }))).toBe("waiting");
  });

  test("waiting 压过 running：阻塞期间物理在跑（后台 bash/子代理）不掩盖「等人」", () => {
    expect(foldSessionState(live({ running: true, bashRunning: true, pendingAskCount: 1 }))).toBe("waiting");
    expect(foldSessionState(live({ running: true, turnRunning: true, pendingUICount: 1 }))).toBe("waiting");
  });

  test("error 压过一切：最后一轮失败的红点语义不变", () => {
    expect(foldSessionState(live({ lastTurnFailed: true }))).toBe("error");
    expect(foldSessionState(live({ lastTurnFailed: true, pendingAskCount: 1, running: true, turnRunning: true }))).toBe("error");
  });

  test("clearing：应答退休 / 超时撤下后计数归零，状态回 running / ready", () => {
    const blocked = live({ pendingAskCount: 1 });
    expect(foldSessionState(blocked)).toBe("waiting");
    // 应答提交后 turn 继续跑：回 running
    expect(foldSessionState(live({ running: true, turnRunning: true }))).toBe("running");
    // elicitation 超时撤下且无在跑：回 ready
    expect(foldSessionState(live())).toBe("ready");
  });
});

describe("sessionActivity 通知形状", () => {
  test("state 随快照折叠下发，其余字段平铺原样", () => {
    const message = sessionActivity("s1", live({ pendingAskCount: 1, running: true, turnRunning: true }));
    expect(message.op).toBe("activity");
    expect(message.id).toBe("s1");
    expect(message.state).toBe("waiting");
    expect(message.pendingAskCount).toBe(1);
    expect(message.running).toBe(true);
    expect(message.lastActiveAt).toBe(1_000_000);
  });
});