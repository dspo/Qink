/**
 * 单一测量源（measureContextUsage）：Pi 原生 getContextUsage 的透传口径 +
 * harness 补的前缀时间戳守卫。native 用夹具桩（SDK 语义手工对齐：混合式 /
 * 条目级守卫后的纯估算 / post-compaction null），这里测的是 harness 在取数
 * 时的补判定与 usageTokens 旁标依据，不重测 SDK。
 */

import { describe, expect, test } from "bun:test";
import type { AgentSession, SessionEntry, SessionProjection } from "@earendil-works/pi-coding-agent";
import type { ContextUsageSnapshot } from "@steer/pi-contracts";
import { measureContextUsage, unknownContextUsage } from "./measure";
import type { ContextMessage } from "./classify";

function msg(value: unknown): ContextMessage {
  return value as ContextMessage;
}

function user(text: string, timestamp: number): ContextMessage {
  return msg({ role: "user", content: text, timestamp });
}

function assistantWithUsage(timestamp: number, usageFields?: { input: number; output: number }): ContextMessage {
  return msg({
    role: "assistant",
    content: [{ type: "text", text: "ok" }],
    api: "anthropic-messages",
    provider: "anthropic",
    model: "claude",
    usage: { input: 100, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 }, ...usageFields },
    stopReason: "stop",
    timestamp,
  });
}

/** 每条消息一个投影条目 + 对应 branch 条目（无 context_edit/compaction） */
function projectionOf(messages: ContextMessage[]): { projection: SessionProjection; branch: SessionEntry[] } {
  const entries = messages.map((message, index) => ({
    sourceEntry: { type: "message", id: `e${index}`, parentId: null, timestamp: "", message } as SessionEntry,
    messages: [message],
  }));
  return {
    projection: { entries, messages, thinkingLevel: "off", model: null } as SessionProjection,
    branch: entries.map((entry) => entry.sourceEntry),
  };
}

/** 假会话：只暴露测量读的面；native 是 SDK getContextUsage 语义的夹具桩 */
class FakeMeasureSession {
  model: { provider: string; id: string; contextWindow: number } | undefined = {
    provider: "anthropic",
    id: "claude",
    contextWindow: 1000,
  };
  private readonly projection: SessionProjection;
  private readonly branch: SessionEntry[];
  private readonly native: { tokens: number | null; contextWindow: number; percent: number | null } | undefined;

  constructor(
    messages: ContextMessage[],
    native: { tokens: number | null; contextWindow: number; percent: number | null } | undefined,
    branchOverride?: SessionEntry[],
  ) {
    const { projection, branch } = projectionOf(messages);
    this.projection = projection;
    this.branch = branchOverride ?? branch;
    this.native = native;
  }

  getContextUsage(): { tokens: number | null; contextWindow: number; percent: number | null } | undefined {
    return this.native;
  }

  get sessionManager(): {
    buildSessionProjection: () => SessionProjection;
    getBranch: () => SessionEntry[];
  } {
    return {
      buildSessionProjection: () => this.projection,
      getBranch: () => this.branch,
    };
  }

  asSession(): AgentSession {
    return this as unknown as AgentSession;
  }
}

/** SDK 混合式夹具：usage 120 + 尾随 user("x"*8) 估算 2 = 122 */
const MIXED_NATIVE = { tokens: 122, contextWindow: 1000, percent: 12.2 };

describe("measureContextUsage", () => {
  test("混合式：native 原样透传，usageTokens = calculateContextTokens(usage)", () => {
    const session = new FakeMeasureSession(
      [user("u".repeat(40), 1), assistantWithUsage(2), user("x".repeat(8), 3)],
      MIXED_NATIVE,
    );
    expect(measureContextUsage(session.asSession())).toEqual({ ...MIXED_NATIVE, usageTokens: 120 });
  });

  test("前缀时间戳守卫：usage 之前插入更新的前缀消息 → 弃用 usage 转纯估算（usageTokens=0）", () => {
    // compaction summary 回填进前缀（ts=10 比 assistant 的 ts=2 新）：SDK 1.10.0
    // coding-agent 侧仍无此前缀守卫，native 仍是混合式 122；harness 补判定后弃用。
    // 纯估算 = user(40 chars→10) + summary(40→10) + assistant("ok"→1) + user(8→2) = 23
    const summary = msg({ role: "compactionSummary", summary: "s".repeat(40), tokensBefore: 500, timestamp: 10 });
    const session = new FakeMeasureSession(
      [user("u".repeat(40), 1), summary, assistantWithUsage(2), user("x".repeat(8), 3)],
      MIXED_NATIVE,
    );
    expect(measureContextUsage(session.asSession())).toEqual({
      tokens: 23,
      contextWindow: 1000,
      percent: 2.3,
      usageTokens: 0,
    });
  });

  test("前缀守卫不误伤：前缀消息都不比 usage 新 → 混合式照旧", () => {
    const summary = msg({ role: "compactionSummary", summary: "s".repeat(40), tokensBefore: 500, timestamp: 1 });
    const session = new FakeMeasureSession(
      [summary, assistantWithUsage(2), user("x".repeat(8), 3)],
      { tokens: 122, contextWindow: 1000, percent: 12.2 },
    );
    expect(measureContextUsage(session.asSession())).toEqual({ tokens: 122, contextWindow: 1000, percent: 12.2, usageTokens: 120 });
  });

  test("post-compaction：native tokens:null 原样透传（未知不估算）", () => {
    const session = new FakeMeasureSession([user("u".repeat(40), 1)], { tokens: null, contextWindow: 1000, percent: null });
    expect(measureContextUsage(session.asSession())).toEqual({ tokens: null, contextWindow: 1000, percent: null, usageTokens: 0 });
  });

  test("无模型/窗口：native undefined → 诚实未知态", () => {
    const session = new FakeMeasureSession([], undefined);
    session.model = undefined;
    expect(measureContextUsage(session.asSession())).toEqual(unknownContextUsage());
  });

  test("无有效 usage：native 已是纯估算，原样透传只补 usageTokens=0", () => {
    const session = new FakeMeasureSession([user("u".repeat(40), 1)], { tokens: 10, contextWindow: 1000, percent: 1 });
    expect(measureContextUsage(session.asSession())).toEqual({ tokens: 10, contextWindow: 1000, percent: 1, usageTokens: 0 });
  });

  test("aborted/error 的 assistant 不算有效 usage：倒扫跳过，取更早的有效条", () => {
    const aborted = msg({
      role: "assistant",
      content: [],
      usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { total: 0 } },
      stopReason: "aborted",
      timestamp: 3,
    });
    const session = new FakeMeasureSession(
      [user("u".repeat(40), 1), assistantWithUsage(2), aborted],
      { tokens: 120, contextWindow: 1000, percent: 12 },
    );
    expect(measureContextUsage(session.asSession())).toEqual({ tokens: 120, contextWindow: 1000, percent: 12, usageTokens: 120 });
  });

  test("条目级守卫（SDK 已弃用）：usage 条目后有 context_edit → native 纯估算透传，不重算", () => {
    const messages = [user("u".repeat(40), 1), assistantWithUsage(2), user("x".repeat(8), 3)];
    const { branch } = projectionOf(messages);
    // usage 条目（e1）之后落了一条 context_edit：SDK 的 native 已回落纯估算
    //（夹具给 30，与 harness 的 pureEstimate 结果刻意不同，证明不重算）
    const edited = [...branch, { type: "context_edit", id: "edit-1", parentId: null, timestamp: "" } as unknown as SessionEntry];
    const session = new FakeMeasureSession(messages, { tokens: 30, contextWindow: 1000, percent: 3 }, edited);
    expect(measureContextUsage(session.asSession())).toEqual({ tokens: 30, contextWindow: 1000, percent: 3, usageTokens: 0 });
  });

  test("读面不齐（假 session / 只读镜像）→ undefined，由调用方落未知态", () => {
    const bare = { model: { contextWindow: 1000 } } as unknown as AgentSession;
    expect(measureContextUsage(bare)).toBeUndefined();
  });
});
