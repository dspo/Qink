/**
 * 审批门（搬自  acp/pi-session.ts 的 PermissionGate，去掉审批策略模式）。
 *
 * 常开的 Pi 扩展，不进扩展注册表也不受 `disabledExtensions` 影响：它挂在
 * `tool_call` 钩子上，需要审批的工具经 `ctx.ui.select` 问用户，产生一条标准
 * 的 `extension_ui_request`（method 为 `select`）。页面把它渲染成 composer
 * 上方的审批卡并原样送回选中的字符串（docs/pi-harness-protocol.md §4.4）。
 *
 * - 三个选项的文案与页面既有 ApprovalCard 的约定一致：首项是主操作、末项是
 *   破坏性操作，顺序固定为「允许一次 / 始终允许 / 拒绝」。前端按「下标 + 顺序」
 *   挂稳定 testID，不依赖字面量；这里的字面量仍与它的语义对齐。
 * - 「始终允许」按工具记在本门内部，只在当前会话生命周期内有效，不上线、
 *   不持久化。Q30：审批策略（ask/auto/read-only 三模式）不做，门只有单一
 *   ask 行为。
 * - 取消、异常、页面回了未知选项一律按拒绝处理（fail-closed）；只读工具不
 *   开审批卡。
 */

import type { ExtensionAPI, ExtensionUIContext, ToolCallEvent, ToolCallEventResult } from "@earendil-works/pi-coding-agent";
import { TODO_TOOL_NAMES } from "../todos/tools";

/** 审批卡三选项，顺序即语义：允许一次 / 始终允许 / 拒绝。 */
export const APPROVAL_ALLOW_ONCE = "Allow once";
export const APPROVAL_ALLOW_ALWAYS = "Always allow";
export const APPROVAL_REJECT = "Reject";

export const APPROVAL_OPTIONS = [APPROVAL_ALLOW_ONCE, APPROVAL_ALLOW_ALWAYS, APPROVAL_REJECT] as const;

/**
 * 只读工具白名单：不写工作区、不起命令、不碰网络。计划工具的名字从
 * `TODO_TOOL_NAMES` 取，改名不会在这里漂移。
 */
export const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "read",
  "ls",
  "find",
  "grep",
  "glob",
  "search",
  "view",
  // 提问只读用户意图，不写工作区、不起命令、不碰网络。
  "ask_user_question",
  // visualize 只返回工作区文件的有界引用：不写、不起命令、不碰网络，
  // 连文件内容都不读（渲染与打开在客户端）——纯只读，免审批。
  "visualize",
  // 计划工具只写会话自己的状态文件（<状态根>/todos/，即应用注入
  // STEER_STATE_DIR 时的隔离目录），永不写工作区。
  ...TODO_TOOL_NAMES,
]);

/** 审批卡标题里可以引用的参数键，按显著性排序。 */
const TITLE_ARG_KEYS = ["path", "file_path", "command", "pattern", "url", "query", "name", "description"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function truncate(value: string, max = 80): string {
  const line = value.split("\n")[0] ?? value;
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/** 工具卡标题：工具名加一个最显著的参数。 */
export function describeToolCall(toolName: string, args: unknown): string {
  if (!isRecord(args)) return toolName;
  for (const key of TITLE_ARG_KEYS) {
    const value = args[key];
    if (typeof value === "string" && value.trim().length > 0) {
      return `${toolName} ${truncate(value.trim())}`;
    }
  }
  return toolName;
}

/** 会话的审批门：按工具记住的「始终允许」与日志出口。 */
export class PermissionGate {
  private readonly allowed = new Set<string>();

  constructor(private readonly log: (line: string) => void = () => {}) {}

  /** 装到 Pi 上；先绑定，保证它看到每一个工具调用。 */
  extension(): (pi: ExtensionAPI) => void {
    return (pi: ExtensionAPI): void => {
      pi.on("tool_call", async (event: ToolCallEvent, ctx) => this.check(event, ctx.ui));
    };
  }

  /** 某工具是否已被「始终允许」（诊断与测试用）。 */
  isAlwaysAllowed(toolName: string): boolean {
    return this.allowed.has(toolName);
  }

  private async check(
    event: ToolCallEvent,
    ui: Pick<ExtensionUIContext, "select">,
  ): Promise<ToolCallEventResult | void> {
    const tool = String(event.toolName ?? "");
    if (READ_ONLY_TOOLS.has(tool)) return;
    if (this.allowed.has(tool)) return;
    let choice: string | undefined;
    try {
      choice = await ui.select(describeToolCall(tool, event.input), [...APPROVAL_OPTIONS]);
    } catch (failure) {
      this.log(`permission request failed for ${tool}: ${String(failure)}`);
      return { block: true, reason: "the approval request failed" };
    }
    if (choice === undefined) return { block: true, reason: "the approval was cancelled" };
    if (choice === APPROVAL_ALLOW_ALWAYS) {
      this.allowed.add(tool);
      return;
    }
    if (choice === APPROVAL_ALLOW_ONCE) return;
    // 拒绝，或页面回了不在选项里的值：fail-closed。
    return { block: true, reason: "rejected by the user" };
  }
}
