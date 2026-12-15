/**
 * 会话展示态折叠（issue_14）：channel.state 的 state 字段是宿主四面
 * （容器行/页签/composer/跨 sheet 注意力）共用的单一事实源，优先级
 * error > waiting > running > ready 在这里锁死。通知形状由 channelStateOp
 * 单一出口构造：键序即线协议键序，只带在场的键。
 */
import { describe, expect, test } from "bun:test";
import { DEFAULT_SESSION_ID, channelStateOp, foldSessionState, type SessionLiveState } from "./index";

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

describe("channelStateOp 通知形状（/host channel.state 的 Pi 侧单一出口）", () => {
  test("state 随活态折叠；summary / lastActiveAt 是顶层框架字段，live 进 data", () => {
    const snapshot = live({ pendingAskCount: 1, running: true, turnRunning: true, summary: "后台命令执行中 · 1 个待答提问" });
    const notice = channelStateOp("s1", foldSessionState(snapshot), {
      summary: snapshot.summary,
      lastActiveAt: snapshot.lastActiveAt,
      data: { live: snapshot },
    });
    expect(notice.op).toBe("channel.state");
    expect(notice.address).toBe("s1");
    expect(notice.state).toBe("waiting");
    expect(notice.summary).toBe("后台命令执行中 · 1 个待答提问");
    expect(notice.lastActiveAt).toBe(1_000_000);
    expect(notice.data).toEqual({ live: snapshot });
  });

  test("只带在场的键，键序即线协议键序（op, address, state, summary, lastActiveAt, data）", () => {
    expect(JSON.stringify(channelStateOp("s1", "loading"))).toBe('{"op":"channel.state","address":"s1","state":"loading"}');
    expect(JSON.stringify(channelStateOp("s1", "loading", { data: { boot: { phase: "models", elapsedMs: 3, providers: [], models: 0 } } }))).toBe(
      '{"op":"channel.state","address":"s1","state":"loading","data":{"boot":{"phase":"models","elapsedMs":3,"providers":[],"models":0}}}',
    );
    expect(JSON.stringify(channelStateOp("s1", "ready", { lastActiveAt: 1, data: {} }))).toBe(
      '{"op":"channel.state","address":"s1","state":"ready","lastActiveAt":1}',
    );
    // summary 空串算在场（人话由 runtime 拼，空串是调用方的事，构造函数不替它判断）
    expect(JSON.stringify(channelStateOp("", "error", { summary: "" }))).toBe(
      '{"op":"channel.state","address":"","state":"error","summary":""}',
    );
  });

  test("公共频道：默认会话 id 是 Pi 的概念，住 contracts 而非 @steer/protocol", () => {
    expect(DEFAULT_SESSION_ID).toBe("default");
    expect(channelStateOp("", "ready").address).toBe("");
  });
});
