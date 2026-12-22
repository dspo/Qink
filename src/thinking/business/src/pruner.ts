// 模型无关的工具结果剪枝 seam（业务层，M18；architecture.md §19.6 M18 / §20.3）。
//
// 三元组：
//   - Service Definition：`ToolResultPruner`（prune：会话路径 + 策略参数 → 本次清空条目数）。
//   - Provider：`DefaultToolResultPruner`（保守 microcompact：仅贴近容量时清较旧 toolResult）。
//   - Consumer：`getPruner()` 解析当前实现；`setPruner()` 可换实现（测试/宿主定制）。
//
// 缓存不变量（§20.3）：剪枝只 append `context_edit`（targetId + replacement），原始 entry
// 字节不变，持久前缀零 churn；投影期才替换内容。重复调用幂等（已清空条目跳过）。
import * as session from "./session.js";
import { estimateEntriesTokens, estimateEntryTokens, estimateTokens } from "./tokenmeter.js";

/** 旧工具结果清空后的替换文案（投影期可见；原文仍在盘上）。 */
export const CLEARED_TOOL_RESULT = "[Old tool result content cleared]";

/** 仅给 contextWindow（无显式 maxContextTokens）时的容量触发比例。 */
export const DEFAULT_CAPACITY_RATIO = 0.9;

/** 保留最近 N 组工具结果原文（组 = 同一 assistant 工具批；缺省与 ZCode 同为 5）。 */
export const DEFAULT_KEEP_RECENT_GROUPS = 5;

/** 最小节省门槛（tokens）：预计节省低于此不动手（ZCode DEFAULT_MICROCOMPACT_MIN_TOKEN_SAVINGS）。 */
export const MICROCOMPACT_MIN_TOKEN_SAVINGS = 256;

/** prune 的策略参数。 */
export interface PruneOptions {
  /** 保留最近 N 组工具结果原文（缺省 5，至少 1；组 = 同一 assistant 工具批）。 */
  keepRecent?: number;
  /** 显式容量门（估算上下文严格超过它才清）；优先于 contextWindow。 */
  maxContextTokens?: number;
  /** 模型上下文窗口；未给 maxContextTokens 时按 DEFAULT_CAPACITY_RATIO 折算门限。 */
  contextWindow?: number;
}

/**
 * ToolResultPruner Service Definition：剪除会话中较旧的 toolResult 内容。
 * 返回本次清空的条目数；0 表示未动作（未越容量门 / 无可清条目）。
 */
export interface ToolResultPruner {
  prune(sessionPath: string, opts?: PruneOptions): number;
}

function finitePositive(value: number | undefined): value is number {
  return value !== undefined && Number.isFinite(value) && value > 0;
}

// 容量门：maxContextTokens 优先；否则 contextWindow × ratio；都没有 → 不动作。
function capacityLimit(opts: PruneOptions): number | undefined {
  if (finitePositive(opts.maxContextTokens)) return opts.maxContextTokens;
  if (finitePositive(opts.contextWindow)) return opts.contextWindow * DEFAULT_CAPACITY_RATIO;
  return undefined;
}

// 工具结果文本面（只取 text 块，与 compaction 的估算/序列化口径一致）。
function contentText(content: string | session.ContentBlock[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && block.text !== "") parts.push(block.text);
  }
  return parts.join("\n");
}

// 受保护结果不清（映射 ZCode clearErrorResults=false + hasMediaToolResultContent）：
// is_error 结果（模型需要看到失败原因才能重试）；含图像/媒体块的结果（文本占位符
// 无法表达，清掉会丢失后续轮依赖的视觉事实）。
function isProtectedToolResult(message: session.ToolResultAgentMessage): boolean {
  if (message.isError === true) return true;
  if (typeof message.content !== "string") {
    for (const block of message.content) {
      if (block.type === "image") return true;
    }
  }
  return false;
}

// 工具结果按 assistant 工具批分组（映射 ZCode collectCompactableToolResultGroups 的
// 组语义）：每个含 tool_use 的 assistant 消息开启新组，其后连续 toolResult 归入该组；
// 无锚点 assistant 的孤立结果单条自成一组（退化历史，ZCode 同语义）。
function groupToolResults(entries: readonly session.SessionEntry[]): session.MessageEntry[][] {
  const groups: session.MessageEntry[][] = [];
  let current: session.MessageEntry[] | undefined;
  for (const entry of entries) {
    if (entry.type !== "message") continue;
    const message = entry.message;
    if (message.role === "assistant") {
      if (message.content.some((block) => block.type === "tool_use")) {
        current = [];
        groups.push(current);
      }
      continue;
    }
    if (message.role === "toolResult") {
      if (current === undefined) {
        groups.push([entry]);
        continue;
      }
      current.push(entry);
    }
  }
  return groups;
}

/**
 * 默认 Provider：保守 microcompact。
 *
 * 估算上下文严格超过容量门时，把**较旧**的工具结果组内容替换为 CLEARED_TOOL_RESULT
 * （append-only `context_edit`）；最近 keepRecent 组原文保留（组 = 同一 assistant 工具
 * 批，映射 ZCode 分组规则）。is_error / 含图像/媒体的结果受保护；预计节省低于
 * MICROCOMPACT_MIN_TOKEN_SAVINGS 时不动作（below_min_savings，全有全无：不追加
 * 半截 context_edit）。容量门未越 / 可清条目不足 → 不动作。幂等：投影读已应用既有
 * context_edit，已清空条目不再重复清。
 */
export class DefaultToolResultPruner implements ToolResultPruner {
  prune(sessionPath: string, opts: PruneOptions = {}): number {
    const limit = capacityLimit(opts);
    if (limit === undefined) return 0;
    const keep = Math.max(1, Math.floor(opts.keepRecent ?? DEFAULT_KEEP_RECENT_GROUPS));

    // 投影读（尊重既有 context_edit：已清空的条目不会重复清）。
    const entries = session.buildSessionProjection(sessionPath);
    if (estimateEntriesTokens(entries) <= limit) return 0;

    const groups = groupToolResults(entries);
    if (groups.length <= keep) return 0;

    // 清理对象 = 较旧组里的可清结果；受保护/已清空条目跳过。
    const targets: session.MessageEntry[] = [];
    for (const group of groups.slice(0, groups.length - keep)) {
      for (const entry of group) {
        const message = entry.message as session.ToolResultAgentMessage;
        if (isProtectedToolResult(message)) continue;
        if (contentText(message.content).trim() === CLEARED_TOOL_RESULT) continue;
        targets.push(entry);
      }
    }
    if (targets.length === 0) return 0;

    // 最小节省门槛：模拟清空后的估算增量不足 → 全有全无地放弃（不追加半截编辑）。
    const replacementTokens = estimateTokens(CLEARED_TOOL_RESULT);
    let savings = 0;
    for (const entry of targets) savings += estimateEntryTokens(entry) - replacementTokens;
    if (savings < MICROCOMPACT_MIN_TOKEN_SAVINGS) return 0;

    let cleared = 0;
    for (const entry of targets) {
      session.appendContextEdit(sessionPath, { targetId: entry.id, replacement: CLEARED_TOOL_RESULT });
      cleared++;
    }
    return cleared;
  }
}

// ---- Consumer 解析（seam 注册表）----

const defaultPruner = new DefaultToolResultPruner();
let activePruner: ToolResultPruner = defaultPruner;

/** 当前生效的工具结果剪枝器。 */
export function getPruner(): ToolResultPruner {
  return activePruner;
}

/** 替换剪枝器（undefined 恢复默认 provider）。进程内全局，影响所有消费者。 */
export function setPruner(pruner: ToolResultPruner | undefined): void {
  activePruner = pruner ?? defaultPruner;
}