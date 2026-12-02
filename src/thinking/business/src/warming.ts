// prompt-cache warming（业务层，M16-a；architecture.md §20.3）。
//
// 空闲期在缓存 TTL 临近到期时，主动重放**最后一次成功请求的字节一致前缀**
//（仅 max_tokens=1），让 prompt cache 的命中窗口跨越空闲间隙。前缀缓存命中要求
// 前缀逐字节稳定（§20.1），因此 warming 绝不能改写 system/tools/messages，也不能
// 移除/移动 cache_control——只允许改 max_tokens。
//
// 经济学（只有划算才暖）：
//   - 暖一次 = 一次 cache read（整个前缀）+ 1 个输出 token；
//   - 不暖而下一轮 miss 的代价 = cache write 与 cache read 的差额（若厂商无
//     cache write 计价，则按普通 input 计价）；
//   - 空闲续暖的期望收益 = P(用户继续) × missCost − warmCost，P(idle)=0.15；
//   - 期望收益低于 MIN_EXPECTED_SAVINGS 即停（0.05，配置面最小货币单位）。
//
// budget-based thinking 不可重放：Anthropic 的 thinking.budget_tokens 必须
// < max_tokens，warming 把 max_tokens 压到 1 会改变（或非法化）派生预算，进而
// 改变缓存键；adaptive / disabled / 无 thinking 与 max_tokens 无关，可重放。
//
// 本模块纯策略（仅 replayWarming 触引擎一次）：可被任意业务/扩展复用；agent.ts
// 负责门控（cfg.cacheWarming，缺省关）与调度。
import { chat } from "engine:llm";
import type { LlmWire } from "engine:llm";
import type { AbortSignal } from "engine:runtime";
import { UsageAccumulator } from "./usage.js";
import type { Usage } from "./usage.js";

/** 缓存条目最老可暖年龄（1h = 最长 cache TTL）：更老的请求不再值得暖。 */
export const CACHE_WARMING_MAX_AGE_MS = 3_600_000;
/** 空闲续暖上限（30min）：会话闲置更久视为已放弃，不再持续烧钱续命。 */
export const CACHE_WARMING_MAX_IDLE_AGE_MS = 1_800_000;
/** 期望收益阈值（货币单位，与 prices 同口径）：低于即不暖。 */
export const MIN_EXPECTED_SAVINGS = 0.05;
/** 空闲态用户继续的概率估计（乐观上限；长活会话里多数空闲不会续）。 */
export const IDLE_CONTINUATION_PROBABILITY = 0.15;

/** 单 token 价格（货币单位/ token，与 usage 的 token 数同口径）。 */
export interface TokenPrices {
  /** 普通输入（缓存未命中且无 cache write 计价时使用）。 */
  input: number;
  /** 输出。 */
  output: number;
  /** cache read（命中缓存的前缀）。 */
  cacheRead: number;
  /** cache write（写入缓存的前缀）；0 = 厂商不计 cache write（回落 input）。 */
  cacheWrite: number;
}

/**
 * 缺省价格表（每 token，USD；Claude Sonnet 类档位：$3/M input、$15/M output、
 * $0.30/M cache read、$3.75/M 5m cache write）。仅作量级参考——真实成本随模型/
 * 厂商变化，生产由 cfg.cacheWarmingPrices 覆盖。
 */
export const DEFAULT_TOKEN_PRICES: TokenPrices = {
  input: 3 / 1_000_000,
  output: 15 / 1_000_000,
  cacheRead: 0.3 / 1_000_000,
  cacheWrite: 3.75 / 1_000_000,
};

/**
 * 解析价格配置（JSON 文本，如 '{"input":3e-6,"output":15e-6}'）。
 * 配置面容错：空/非法 JSON/非对象 → 整表回落缺省；单字段非法（非有限非负数）→
 * 该字段回落缺省。cacheWrite 允许 0（厂商无 cache write 计价）。
 */
export function parseTokenPrices(
  raw: string | undefined,
  fallback: TokenPrices = DEFAULT_TOKEN_PRICES,
): TokenPrices {
  const out: TokenPrices = { ...fallback };
  const text = (raw ?? "").trim();
  if (text === "") return out;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return out;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return out;
  const record = parsed as Record<string, unknown>;
  for (const key of ["input", "output", "cacheRead", "cacheWrite"] as const) {
    const value = record[key];
    if (typeof value === "number" && Number.isFinite(value) && value >= 0) out[key] = value;
  }
  return out;
}

/**
 * 刷新延迟：TTL 的 90% 处，且至少留 10s 裕量。
 * ttl <= 10s → undefined（裕量不足，暖一次可能刚结束缓存就过期）。
 */
export function getCacheWarmingDelayMs(ttlMs: number): number | undefined {
  if (!Number.isFinite(ttlMs) || ttlMs <= 10_000) return undefined;
  return Math.max(1, Math.min(ttlMs * 0.9, ttlMs - 10_000));
}

/**
 * 该请求是否可被 warming 重放（只关心 thinking 是否由 max_tokens 派生）。
 * budget-based（type==="enabled" 且带 budget_tokens）→ false：重放的 max_tokens=1
 * 会改变派生预算/缓存键，甚至非法（budget_tokens 必须 < max_tokens）。
 * adaptive / disabled / 无 thinking → true。
 */
export function isCacheWarmingReplayable(opts: {
  thinking?: { type: string; budget_tokens?: number };
}): boolean {
  const thinking = opts.thinking;
  if (thinking === undefined) return true;
  if (thinking.type === "enabled" && typeof thinking.budget_tokens === "number") return false;
  return true;
}

/** warming 时机：streaming = 请求仍在进行（用户必然继续到下一轮）；idle = 已空闲。 */
export type CacheWarmingPhase = "streaming" | "idle";

/** 经济学评估结果（action 为最终建议）。 */
export interface CacheWarmingEvaluation {
  /** 暖一次的成本：cache read（整个前缀）+ 1 个输出 token。 */
  warmCost: number;
  /** 下一轮若不暖而 miss 的额外成本（cache write/input − cache read，下界 0）。 */
  missCost: number;
  /** 用户继续到下一轮的概率（idle 0.15 / streaming 1）。 */
  continuationProbability: number;
  /** 期望净收益：P(继续) × missCost − warmCost（可为负）。 */
  expectedSavings: number;
  /** 价格/ token 面是否足以评估（promptTokens>0 且存在任一缓存计价）。 */
  economicsAvailable: boolean;
  /** "warm" = 期望收益达到阈值；否则 "stop"。 */
  action: "warm" | "stop";
}

/**
 * 评估是否值得暖一次（纯函数，无副作用）。
 * 公式见模块头；阈值判定用 >=（恰好等于阈值视为划算）。
 */
export function evaluateCacheWarming(
  promptTokens: number,
  phase: CacheWarmingPhase,
  prices: TokenPrices,
): CacheWarmingEvaluation {
  const cacheHitCost = promptTokens * prices.cacheRead;
  const cacheMissCost = promptTokens * (prices.cacheWrite > 0 ? prices.cacheWrite : prices.input);
  const warmCost = cacheHitCost + 1 * prices.output;
  const missCost = Math.max(0, cacheMissCost - cacheHitCost);
  const continuationProbability =
    phase === "idle" ? IDLE_CONTINUATION_PROBABILITY : 1;
  const expectedSavings = continuationProbability * missCost - warmCost;
  const economicsAvailable = promptTokens > 0 && (cacheHitCost > 0 || cacheMissCost > 0);
  return {
    warmCost,
    missCost,
    continuationProbability,
    expectedSavings,
    economicsAvailable,
    action: expectedSavings >= MIN_EXPECTED_SAVINGS ? "warm" : "stop",
  };
}

/**
 * 构造 warming 请求体：克隆最后一次请求体，仅把 max_tokens 压到 1。
 * system/tools/messages（含 cache_control 断点）逐字节保留——这是缓存命中的
 * 前提（§20.3）；浅拷贝足够，嵌套值不被改写，原 body 不变。
 */
export function buildWarmingRequest(lastBody: Record<string, unknown>): Record<string, unknown> {
  return { ...lastBody, max_tokens: 1 };
}

/** replayWarming 选项。 */
export interface ReplayWarmingOptions {
  /** SSE wire 方言（缺省 anthropic-messages；agent 仅支持该方言）。 */
  wire?: LlmWire;
  /** 取消信号：abort 后中断在途传输并以可捕获错误结束。 */
  signal?: AbortSignal;
}

/**
 * 重放一次 warming 请求（不重试）：发送 buildWarmingRequest(lastBody) 并消费最小
 * 流，返回本次用量。调用方负责落盘 usage（kind:"cache_warm"）与观察事件。
 * 流内 error 事件 / transport 错误直接抛出（一次失败不阻塞调用方）。
 */
export async function replayWarming(
  url: string,
  headers: string[],
  lastBody: Record<string, unknown>,
  opts: ReplayWarmingOptions = {},
): Promise<{ usage: Usage }> {
  if (opts.signal?.aborted) throw new Error("aborted");
  const usage = new UsageAccumulator();
  const request: Parameters<typeof chat>[0] = {
    url,
    headerList: headers,
    body: JSON.stringify(buildWarmingRequest(lastBody)),
  };
  if (opts.wire !== undefined) request.wire = opts.wire;
  const stream = chat(request);
  // 引擎 signal 只有注册面（无 remove）；stream.cancel 幂等，已结束的流无害。
  if (opts.signal !== undefined) {
    opts.signal.addEventListener("abort", () => {
      stream.cancel();
    });
    // 注册与置位之间存在跨线程窗口：注册后再查一次，已取消则立即中断。
    if (opts.signal.aborted) stream.cancel();
  }
  for await (const ev of stream) {
    usage.observe(ev);
    if (ev.type === "error") throw new Error(ev.error || "cache warming stream error");
  }
  return { usage: usage.endTurn() };
}
