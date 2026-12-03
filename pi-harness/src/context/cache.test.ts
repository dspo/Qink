/**
 * 缓存命中率：token 加权（ΣcacheRead / Σprompt 侧输入）、有效 usage 判定
 * （跳过 aborted/error/全零，照 SDK getAssistantUsage）、非 message 条目
 * 不参与、空数据 hitRate:null。
 */

import { describe, expect, test } from "bun:test";
import type { SessionEntry, SessionMessageEntry } from "@earendil-works/pi-coding-agent";
import { cacheStats, validAssistantUsage, type ContextUsage } from "./cache";
import type { ContextMessage } from "./classify";

function usage(fields: Partial<ContextUsage>): ContextUsage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    ...fields,
  } as ContextUsage;
}

function assistantEntry(fields: Partial<ContextUsage>, stopReason = "stop"): SessionEntry {
  return {
    type: "message",
    id: `e${Math.random()}`,
    parentId: null,
    timestamp: "2025-01-01T00:00:00Z",
    message: {
      role: "assistant",
      content: [],
      api: "anthropic-messages",
      provider: "anthropic",
      model: "m",
      usage: usage(fields),
      stopReason,
      timestamp: 0,
    },
  } as unknown as SessionEntry;
}

describe("cacheStats", () => {
  test("token 加权命中率与累计（input 累计 = prompt 侧总输入）", () => {
    const entries = [
      assistantEntry({ input: 100, cacheRead: 900, cacheWrite: 0, output: 10, totalTokens: 1010 }),
      assistantEntry({ input: 50, cacheRead: 50, cacheWrite: 0, output: 5, totalTokens: 105 }),
    ];
    const stats = cacheStats(entries);
    expect(stats.read).toBe(950);
    expect(stats.write).toBe(0);
    expect(stats.input).toBe(1100);
    expect(stats.hitRate).toBeCloseTo(950 / 1100, 10);
    expect(stats.hitRate!).toBeLessThanOrEqual(1);
  });

  test("cacheWrite 计入分母；命中率是 0–1 小数", () => {
    const entries = [assistantEntry({ input: 10, cacheRead: 0, cacheWrite: 90, output: 5 })];
    const stats = cacheStats(entries);
    expect(stats.hitRate).toBe(0);
    expect(stats.write).toBe(90);
    expect(stats.input).toBe(100);
  });

  test("跳过 aborted/error 与全零 usage", () => {
    const entries = [
      assistantEntry({ input: 100, cacheRead: 900, totalTokens: 1000 }),
      assistantEntry({ input: 9999, cacheRead: 0, totalTokens: 9999 }, "aborted"),
      assistantEntry({ input: 9999, cacheRead: 0, totalTokens: 9999 }, "error"),
      assistantEntry({}), // 全零
    ];
    const stats = cacheStats(entries);
    expect(stats.input).toBe(1000);
    expect(stats.hitRate).toBeCloseTo(0.9, 10);
  });

  test("compaction/usage 等非 message 条目不参与", () => {
    const entries = [
      assistantEntry({ input: 10, cacheRead: 90, totalTokens: 100 }),
      {
        type: "compaction",
        id: "c1",
        parentId: null,
        timestamp: "2025-01-01T00:00:00Z",
        summary: "s",
        firstKeptEntryId: "e1",
        tokensBefore: 100,
        usage: usage({ input: 0, cacheRead: 100000, totalTokens: 100000 }),
      } as unknown as SessionEntry,
      {
        type: "usage",
        id: "u1",
        parentId: null,
        timestamp: "2025-01-01T00:00:00Z",
        kind: "cache_warm",
        provider: "anthropic",
        model: "m",
        usage: usage({ input: 0, cacheRead: 100000, totalTokens: 100000 }),
      } as unknown as SessionEntry,
    ];
    const stats = cacheStats(entries);
    expect(stats.read).toBe(90);
    expect(stats.input).toBe(100);
  });

  test("空数据与无有效 usage → hitRate:null", () => {
    expect(cacheStats([])).toEqual({ hitRate: null, read: 0, write: 0, input: 0 });
    expect(cacheStats([assistantEntry({}, "aborted")])).toEqual({ hitRate: null, read: 0, write: 0, input: 0 });
  });
});

describe("validAssistantUsage", () => {
  test("非 assistant 角色无 usage", () => {
    expect(validAssistantUsage({ role: "user", content: "x", timestamp: 0 } as ContextMessage)).toBeUndefined();
  });
  test("totalTokens 缺失时按分量求和判有效", () => {
    const message = (assistantEntry({ input: 5, cacheRead: 5, totalTokens: 0 }) as SessionMessageEntry).message;
    expect(validAssistantUsage(message)).toBeDefined();
  });
});