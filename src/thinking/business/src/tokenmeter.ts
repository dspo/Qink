// Token 计量 seam（业务层，M18；architecture.md §19.6 M18 / §20.4）。
//
// 三元组：
//   - Service Definition：`TokenMeter`（measure：消息 + 最近 usage → 上下文 token 估算）。
//   - Provider：`DefaultTokenMeter`（provider usage 权威 + chars/4 本地估算兜底）。
//   - Consumer：`getTokenMeter()` 解析当前实现；`setTokenMeter()` 可换实现（测试/宿主定制）。
//
// 计量只用于阈值与切点决策，不作为计费/硬限制依据。`estimateTokens` 与 entry 级估算
// 是纯函数原语：compaction（阈值/切点）与 pruner（容量门控）共用同一套 chars/4 口径。
import type { ChatMessage, ContentBlock, SessionEntry } from "./session.js";
import type { Usage } from "./usage.js";

// ---- 纯估算原语 ----

/** 粗略 token 估算：chars/4 向上取整（英文约 4 chars/token；中文偏低估但仍可用）。 */
export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

/** 图像块的粗略 token 等价（Anthropic 图像计费约 1.6k tokens；无尺寸信息时取常量）。 */
const IMAGE_TOKEN_ESTIMATE = 1600;

function blocksTokens(blocks: readonly ContentBlock[]): number {
  let total = 0;
  for (const block of blocks) {
    if (block.type === "text") total += estimateTokens(block.text);
    else if (block.type === "tool_use") total += estimateTokens(block.name + JSON.stringify(block.input ?? {}));
    else if (block.type === "tool_result")
      total += typeof block.content === "string" ? estimateTokens(block.content) : blocksTokens(block.content);
    else if (block.type === "image") total += IMAGE_TOKEN_ESTIMATE;
    else if (block.type === "thinking") total += estimateTokens(block.thinking);
    else if (block.type === "redacted_thinking") total += estimateTokens(block.data);
  }
  return total;
}

// pi AgentMessage / Anthropic ChatMessage 共用的内容 token 估算（system 不计）。
function messageTokens(role: string, content: string | ContentBlock[]): number {
  if (role === "system") return 0;
  return typeof content === "string" ? estimateTokens(content) : blocksTokens(content);
}

/**
 * 单个 session entry 的模型上下文 token 估算（不进上下文的 entry 计 0）。
 * 投影后的 entry 直接喂给容量判定；compaction 的切点选择同口径。
 */
export function estimateEntryTokens(entry: SessionEntry): number {
  switch (entry.type) {
    case "message":
      return messageTokens(entry.message.role, entry.message.content);
    case "compaction":
    case "branch_summary":
      return estimateTokens(entry.summary);
    case "custom_message":
      return messageTokens("user", entry.content);
    default:
      return 0; // usage/custom/label/model_change/thinking_level_change/session_info/context_edit 不进模型上下文
  }
}

/** 多条 session entry 的合计估算。 */
export function estimateEntriesTokens(entries: readonly SessionEntry[]): number {
  let total = 0;
  for (const entry of entries) total += estimateEntryTokens(entry);
  return total;
}

// ---- Service Definition / Provider ----

/** measure 的可选上下文提示（默认 provider 不消费；供按窗口标定的 provider 使用）。 */
export interface TokenMeterOptions {
  /** 模型上下文窗口（tokens）。 */
  contextWindow?: number;
}

/**
 * TokenMeter Service Definition：估算下一次请求的上下文 token 规模。
 *
 * - `messages`：待发送的完整消息序列（system 消息不计内容，窗口/工具由 provider usage 覆盖）。
 * - `lastUsage`：最近一次成功请求的 usage；提供时作为已计量前缀的权威基线。
 * - `opts`：provider 可选的上下文提示（如 contextWindow）。
 */
export interface TokenMeter {
  measure(messages: readonly ChatMessage[], lastUsage?: Usage, opts?: TokenMeterOptions): number;
}

/**
 * 默认 Provider：provider usage 权威 + 本地估算兜底。
 *
 * 有 lastUsage 时：`input + cacheRead` 是上一次请求 prompt 的**已计量前缀**（provider 侧
 * 统计，含 system/tools），其后追加的消息（assistant 输出 + tool_result 等）用
 * estimateTokens 逐条估算累加。边界取「最后一条 assistant 消息」——usage 即该响应对应
 * 请求的计量，该 assistant 消息及其后内容均未被计入。
 * 无 lastUsage（冷启动/压缩后）时退化为全量逐条估算。
 *
 * 说明：cacheWrite 不计入基（M11 溢出探测同口径）；contextWindow 仅作提示，默认实现
 * 不改变计量结果（测量与容量策略分离）。
 */
export class DefaultTokenMeter implements TokenMeter {
  measure(messages: readonly ChatMessage[], lastUsage?: Usage, _opts?: TokenMeterOptions): number {
    const total = (): number => messages.reduce((sum, m) => sum + messageTokens(m.role, m.content), 0);
    if (lastUsage === undefined) return total();

    let boundary = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === "assistant") {
        boundary = i;
        break;
      }
    }
    if (boundary < 0) return total();

    let suffix = 0;
    for (let i = boundary; i < messages.length; i++) suffix += messageTokens(messages[i].role, messages[i].content);
    return Math.max(0, lastUsage.input + lastUsage.cacheRead) + suffix;
  }
}

// ---- Consumer 解析（seam 注册表）----

const defaultTokenMeter = new DefaultTokenMeter();
let activeTokenMeter: TokenMeter = defaultTokenMeter;

/** 当前生效的 token meter。 */
export function getTokenMeter(): TokenMeter {
  return activeTokenMeter;
}

/** 替换 token meter（undefined 恢复默认 provider）。进程内全局，影响所有消费者。 */
export function setTokenMeter(meter: TokenMeter | undefined): void {
  activeTokenMeter = meter ?? defaultTokenMeter;
}