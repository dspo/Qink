/**
 * 平均缓存命中率（token 加权）与累计 prompt 侧计数。
 *
 * pi 的 usage.input 是普通输入、**不含 cache**（calculateContextTokens =
 * totalTokens || input+output+cacheRead+cacheWrite），所以：
 * - hitRate = ΣcacheRead / Σ(input + cacheRead + cacheWrite)，0–1 小数；
 * - input 累计 = Σ(input + cacheRead + cacheWrite)（prompt 侧总输入）。
 *
 * 只计有效 assistant usage：跳过 stopReason 为 aborted/error 与全零 usage
 * （照 SDK compaction 的 getAssistantUsage 判定）；compaction/usage 等非
 * message 条目天然不在扫描范围。无有效 usage → hitRate:null。
 */

import { calculateContextTokens, type SessionEntry, type SessionMessageEntry } from "@earendil-works/pi-coding-agent";

/** usage 类型经公开函数签名取（根入口不导出 Usage） */
export type ContextUsage = Parameters<typeof calculateContextTokens>[0];
type Message = SessionMessageEntry["message"];

export interface ContextCacheStats {
  /** token 加权平均命中率，0–1 小数；无有效 usage 时 null */
  hitRate: number | null;
  /** ΣcacheRead */
  read: number;
  /** ΣcacheWrite */
  write: number;
  /** Σ(input + cacheRead + cacheWrite)：prompt 侧总输入 */
  input: number;
}

/**
 * 有效 assistant usage（照 SDK getAssistantUsage 的判定）：assistant 角色、
 * 非 aborted/error 收尾、usage 存在且 calculateContextTokens > 0。
 */
export function validAssistantUsage(message: Message): ContextUsage | undefined {
  if (message.role !== "assistant") return undefined;
  if (message.stopReason === "aborted" || message.stopReason === "error") return undefined;
  if (!message.usage || calculateContextTokens(message.usage) <= 0) return undefined;
  return message.usage;
}

/** 遍历会话条目的 assistant usage，累计 prompt 侧计数并求加权命中率。 */
export function cacheStats(entries: readonly SessionEntry[]): ContextCacheStats {
  let read = 0;
  let write = 0;
  let input = 0;
  let valid = 0;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const usage = validAssistantUsage(entry.message);
    if (!usage) continue;
    valid += 1;
    read += usage.cacheRead;
    write += usage.cacheWrite;
    input += usage.input + usage.cacheRead + usage.cacheWrite;
  }
  return {
    hitRate: valid > 0 && input > 0 ? read / input : null,
    read,
    write,
    input,
  };
}