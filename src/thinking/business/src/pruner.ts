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
import { estimateEntriesTokens } from "./tokenmeter.js";

/** 旧工具结果清空后的替换文案（投影期可见；原文仍在盘上）。 */
export const CLEARED_TOOL_RESULT = "[Old tool result content cleared]";

/** 仅给 contextWindow（无显式 maxContextTokens）时的容量触发比例。 */
export const DEFAULT_CAPACITY_RATIO = 0.9;

/** prune 的策略参数。 */
export interface PruneOptions {
  /** 保留最近 N 条工具结果原文（缺省 5，至少 1）。 */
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

/**
 * 默认 Provider：保守 microcompact。
 *
 * 估算上下文严格超过容量门时，把**较旧**的 toolResult 内容替换为 CLEARED_TOOL_RESULT
 * （append-only `context_edit`）；最近 keepRecent 条原文保留。容量门未越 / 工具结果不足
 * → 不动作。幂等：投影读已应用既有 context_edit，已清空条目不再重复追加。
 */
export class DefaultToolResultPruner implements ToolResultPruner {
  prune(sessionPath: string, opts: PruneOptions = {}): number {
    const limit = capacityLimit(opts);
    if (limit === undefined) return 0;
    const keep = Math.max(1, Math.floor(opts.keepRecent ?? 5));

    // 投影读（尊重既有 context_edit：已清空的条目不会重复清）。
    const entries = session.buildSessionProjection(sessionPath);
    if (estimateEntriesTokens(entries) <= limit) return 0;

    const toolResults = entries.filter(
      (entry): entry is session.MessageEntry =>
        entry.type === "message" && entry.message.role === "toolResult",
    );
    if (toolResults.length <= keep) return 0;

    let cleared = 0;
    for (let i = 0; i < toolResults.length - keep; i++) {
      const entry = toolResults[i];
      if (contentText(entry.message.content).trim() === CLEARED_TOOL_RESULT) continue;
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