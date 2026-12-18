/**
 * 上下文占用的单一测量源：harness 算、app 画。
 *
 * 基数取 Pi 原生 `AgentSession.getContextUsage()`（vendored SDK 1.10.0）：
 * 混合式 = 最近有效 assistant usage（calculateContextTokens）+ 其后消息的
 * chars/4 估算；post-compaction 守卫（压缩后尚无有效 usage → tokens:null）
 * 与条目级守卫（usage 条目之后出现 context_edit/compaction → 弃用 usage 转
 * 纯估算）都是 SDK 自带。
 *
 * 1.10.0 的缺口仍是**前缀时间戳守卫**：有效 assistant usage 之后若插入了更新的
 * 前缀消息（如 compaction summary 回填进前缀），该 usage 不再描述当前前缀
 * （coding-agent 的 `estimateProjectedContextTokens` 仍走本地 `estimateContextTokens`，
 * 没有接入 pi-ai `estimate.ts` 里的时间戳守卫）。
 * 这里在取数时补判定——语义参考 upstream pi（MIT，Clean Room 语义参考）
 * packages/ai/src/utils/estimate.ts:71-95 的 getLastAssistantUsageInfo：
 * assistant.timestamp 早于其前缀里最新消息的时间戳 → 弃用该 usage，转纯
 * 估算（usageTokens=0，界面据此旁标「估算」）。常数跟随 vendored SDK
 * （chars/4，`estimateTokens`），不夹带上游的 3.5 或任何 SDK bump。
 *
 * 实现注记：upstream 是前向扫描逐条判定；这里倒扫首条有效 usage 后一票否决
 * ——有意比 upstream 更保守：任一更新的前缀消息否决全部更早的 usage。
 * 时间戳严格单调时两者等价（守卫永不触发）；差异只在非单调回填：如
 * [A1(usage,ts=1), S(回填,ts=10), A3(usage,ts=2)]，upstream 前向扫描会保留
 * A1 走混合式，但 A1 的 usage 同样不含 S——弃用转纯估算更合理。
 *
 * 消费方：tracker.get（组成应答的 contextUsage）与 runtime 的 message_update
 * relay（usage 专线同口径字段）。读面不齐（测试假 session / 镜像）回
 * undefined，由调用方落诚实未知态。
 */

import {
  calculateContextTokens,
  estimateTokens,
  type AgentSession,
  type SessionEntry,
  type SessionProjection,
} from "@earendil-works/pi-coding-agent";
import type { ContextUsageSnapshot } from "@steer/pi-contracts";
import { validAssistantUsage } from "./cache";
import type { ContextMessage } from "./classify";

/** 未知态快照：无测量（读面不齐/无模型）时的诚实空值 */
export function unknownContextUsage(contextWindow: number = 0): ContextUsageSnapshot {
  return { tokens: null, contextWindow, percent: null, usageTokens: 0 };
}

/** system 消息 content 的文本（字符串或文本块拼接，照 tracker 的同款规则） */
function systemText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as Array<{ type?: string; text?: string }>)
    .filter((block) => block.type === "text" && block.text)
    .map((block) => block.text)
    .join("\n");
}

/**
 * 回放全部 system 消息合成当前系统段（镜像 pi-ai getCurrentSystemMessage 的
 * 合并规则：content 追加、sections 按名补丁、工具 delta 回放），只为喂
 * SDK `estimateTokens` 计当前系统段大小——纯估算回落时旧 system 消息已被
 * 替换，不能逐条累计（与 SDK estimateProjectedContextTokens 回落同口径）。
 */
function mergedSystemMessage(messages: readonly ContextMessage[]): ContextMessage | undefined {
  const content: string[] = [];
  const sections = new Map<string, string>();
  const tools = new Map<string, unknown>();
  let timestamp: number | undefined;
  for (const message of messages) {
    if (message.role !== "system") continue;
    timestamp ??= message.timestamp;
    const text = systemText(message.content);
    if (text.length > 0) content.push(text);
    for (const [name, value] of Object.entries(message.sections ?? {})) {
      if (value === null) sections.delete(name);
      else sections.set(name, value);
    }
    for (const tool of message.toolsRemoved ?? []) tools.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) tools.set(tool.name, tool);
  }
  if (timestamp === undefined && tools.size === 0) return undefined;
  return {
    role: "system",
    content: content.join("\n\n"),
    ...(sections.size > 0 ? { sections: Object.fromEntries(sections) } : {}),
    ...(tools.size > 0 ? { toolsAdded: [...tools.values()] } : {}),
    timestamp: timestamp ?? 0,
  } as ContextMessage;
}

/** 纯估算回落：当前系统段 + 全部非 system 消息，逐条 SDK estimateTokens */
function pureEstimate(messages: readonly ContextMessage[]): number {
  const system = mergedSystemMessage(messages);
  let tokens = system ? estimateTokens(system) : 0;
  for (const message of messages) {
    if (message.role !== "system") tokens += estimateTokens(message);
  }
  return tokens;
}

/**
 * 条目级守卫（镜像 SDK estimateProjectedContextTokens）：usage 所在条目必须
 * 晚于 branch 上最近的 context_edit/compaction 条目，否则 SDK 已弃用 usage
 * （native 回的是纯估算），这里只据此判 usageTokens，不重算。
 */
function usageEntrySurvivesEdits(
  projection: SessionProjection,
  branch: readonly SessionEntry[],
  usageIndex: number,
): boolean {
  let messageIndex = 0;
  let usageEntryId: string | undefined;
  for (const entry of projection.entries) {
    const next = messageIndex + entry.messages.length;
    if (usageIndex < next) {
      usageEntryId = entry.sourceEntry.id;
      break;
    }
    messageIndex = next;
  }
  const usageEntryIndex = usageEntryId ? branch.findIndex((entry) => entry.id === usageEntryId) : -1;
  let latestInvalidating = -1;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i]!;
    if (entry.type === "context_edit" || entry.type === "compaction") {
      latestInvalidating = i;
      break;
    }
  }
  return usageEntryIndex > latestInvalidating;
}

/**
 * 取一次同口径测量。undefined = 会话读面不齐（假 session / 只读镜像），
 * 调用方落未知态；tokens:null = SDK 的诚实未知（post-compaction / 无模型）。
 */
export function measureContextUsage(session: AgentSession): ContextUsageSnapshot | undefined {
  if (
    typeof session.getContextUsage !== "function" ||
    !session.sessionManager ||
    typeof session.sessionManager.buildSessionProjection !== "function" ||
    typeof session.sessionManager.getBranch !== "function"
  ) {
    return undefined;
  }
  const native = session.getContextUsage();
  if (!native) return unknownContextUsage(session.model?.contextWindow ?? 0);
  // post-compaction 守卫是 SDK 的：tokens:null 原样透传（未知不估算）
  if (native.tokens === null) return { ...native, usageTokens: 0 };

  const projection = session.sessionManager.buildSessionProjection();
  const branch = session.sessionManager.getBranch();
  const messages = projection.messages as ContextMessage[];
  // 倒扫首条有效 usage（SDK getLastAssistantUsageInfo 语义，判定照 cache.ts）
  let usageIndex = -1;
  let usage: ReturnType<typeof validAssistantUsage> = undefined;
  for (let i = messages.length - 1; i >= 0; i--) {
    const found = validAssistantUsage(messages[i]!);
    if (found) {
      usageIndex = i;
      usage = found;
      break;
    }
  }
  // 无有效 usage / 条目级守卫已弃用：native 已是纯估算，只补 usageTokens=0
  if (!usage || !usageEntrySurvivesEdits(projection, branch, usageIndex)) {
    return { ...native, usageTokens: 0 };
  }
  // 前缀时间戳守卫（upstream estimate.ts:71-95 语义）：usage 之前存在更新的
  // 前缀消息 → usage 不描述当前前缀，弃用转纯估算
  let latestPrefixTimestamp = Number.NEGATIVE_INFINITY;
  for (let i = 0; i < usageIndex; i++) {
    latestPrefixTimestamp = Math.max(latestPrefixTimestamp, messages[i]!.timestamp);
  }
  if (messages[usageIndex]!.timestamp < latestPrefixTimestamp) {
    const tokens = pureEstimate(messages);
    return {
      tokens,
      contextWindow: native.contextWindow,
      percent: native.contextWindow > 0 ? (tokens / native.contextWindow) * 100 : null,
      usageTokens: 0,
    };
  }
  // 混合式与 Pi TUI 同口径：native 原样，usageTokens 供界面判「纯估算」旁标
  return { ...native, usageTokens: calculateContextTokens(usage) };
}
