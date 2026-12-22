// <harness> 运行时提醒通道（第一方钩子监听模块；runtime reminders 改造）。
//
// 背景事故：某 session 199 轮串行零收敛、上下文 3.1MB 从未压缩、全程 tool_use 零文本
// 输出，最终用户手动终止。旧防线只有 doom-loop **断路**（第 4 批同签名停循环）与
// maxTurns 硬顶——两者都是「死后验尸」式兜底，从不向模型给出收敛信号。本模块建立
// **非阻塞提醒流**：把「预算将尽 / 重复调用」作为尾部 meta-user 消息注回对话，让模型
// 自行收敛；doom 守卫随之从断路改提醒（./control.js），maxTurns 缺省归零（agent 装配处）。
//
// 架构（对照 agent.ts 内联的 injectTodoReminder 先例——它工作正常但不效仿其方向）：
// 本模块自带状态（预算触发线、doom streak、每轮警告计数），经钩子总线挂接，agent loop
// 不因本模块增加任何内联注入点：
//   - HOOK_TURN_END（emit，观测）：每 turn 结束观测工具批（doom streak）与上下文估算
//     （预算阈值线），产出「待注入提醒」；
//   - HOOK_PRE_STEP（waterfall，注入）：下一次模型请求前把待注入提醒追加到消息尾部。
//
// 注入形态：`<harness type="budget|doom">…</harness>` 单条 user 消息（type 对齐事件名；
// todo reminder 既有通道不动）。字节确定（同输入恒同字节）、append-only（只追加尾部）、
// **绝不进 system/tools 前缀**（§20 缓存不变量：已提交前缀逐字节不变）。
//
// 持久化：注入即走 appendCustomMessage（customType harness_reminder，与 tool_delta
// 同构）——resume / compaction 重建活序列后仍在 wire 历史里。compaction 后如需在
// 新尾部重新提醒：预算状态机因重建检测 re-arm（触发线清空 → 剩余量重算后自然重触发，
// 数字更新故非重复字节）；再加「同字节内容已在活序列则跳过」的第二重去重（todo
// reminder「双条件去重」的保留侧），resume 回放 / compaction 保留段都不会重复注入。
//
// 事件协议：`doom_loop` 事件名保留、语义从「断路」变为 **warning**——在 streak 达到
// DOOM_WARN_THRESHOLD 的情节恰发一次，载荷 { signature, streak, tool }（tool 为新增）。
// 全仓无 UI 消费者；消费方应按「模型可能不听劝」的告警语义处理，而非终止信号。
import { emit } from "engine:runtime";
import { hooks } from "./hooks.js";
import { HOOK_PRE_STEP, HOOK_TURN_END } from "./agent_hooks.js";
import type { PreStepDecision, PreStepEvent, TurnEndEvent } from "./agent_hooks.js";
import { appendCustomMessage } from "./session.js";
import type { ChatMessage } from "./session.js";
import { estimateContextTokens, isUsableContextUsage } from "./compaction.js";
import { DOOM_WARN_THRESHOLD, DoomLoopGuard } from "./control.js";
import { HARNESS_TAG, RUNTIME_CONTEXT_TAG } from "./prompt.js";
import { TODO_REMINDER_TAG } from "./todo.js";

// ---- 常量（跨模块/测试共用，避免字面量漂移）----

/** 落盘 customType（custom_message entry；与 tool_delta 同构）。 */
export const HARNESS_REMINDER_CUSTOM_TYPE = "harness_reminder";
/** 提醒包装标签（`<harness type="…">…</harness>`）：常量单一出处收口在 prompt.ts
 *  （系统提示专业化改造起 system 段与压缩公告共用该通道），本名保留为兼容别名。 */
export { HARNESS_TAG as HARNESS_REMINDER_TAG };
/** 预算阈值线（剩余占窗口比例）：剩余量跌破各注入一次（状态机记录已触发线）。 */
export const BUDGET_REMINDER_LINES: readonly number[] = [0.5, 0.25, 0.1];
/** 同一 turn 内提醒注入上限（预算 + doom 合计；防提醒噪音，ZCode maxBudgetWarningsPerTurn 同值）。 */
export const MAX_WARNINGS_PER_TURN = 3;

// ---- 提醒正文（字节确定；英文，语义映射 ZCode budget/model-anomaly 提醒）----

/** 预算提醒：剩余 N tokens（M% 窗口）→ 收尾：交付已有结论，勿再开辟新调查。 */
export function buildBudgetReminder(remainingTokens: number, windowTokens: number): ChatMessage {
  const remaining = Number.isFinite(remainingTokens) && remainingTokens > 0 ? Math.floor(remainingTokens) : 0;
  const pct =
    Number.isFinite(windowTokens) && windowTokens > 0
      ? Math.max(0, Math.min(100, Math.round((remainingTokens / windowTokens) * 100)))
      : 0;
  const content =
    '<harness type="budget">Context budget: approximately ' +
    remaining +
    " tokens remaining (" +
    pct +
    "% of window). Wrap up: deliver your conclusions from what you have; " +
    "avoid starting broad new investigation.</harness>";
  return { role: "user", content };
}

/** doom 提醒：同参重复调用 → 用已有结果换一步、说明阻塞或求助用户。 */
export function buildDoomReminder(tool: string, streak: number): ChatMessage {
  const content =
    '<harness type="doom">You have called ' +
    tool +
    " with the same input " +
    Math.max(1, Math.floor(streak)) +
    " times in a row. Use the existing result to take a different next step, " +
    "explain the blocker, or ask the user for guidance.</harness>";
  return { role: "user", content };
}

// ---- 配置与状态（模块级单例；每 worker realm 一份）----

const cfg: Record<string, string | undefined> = globalThis.__config || {};

// cfg 布尔解析（与 agent.ts parseEnabledCfg 同语义）：缺省开；"0/off/false/no/disabled" 关。
function parseEnabledCfg(raw: string | undefined): boolean {
  const text = (raw ?? "").trim().toLowerCase();
  if (text === "") return true;
  const disabled = text === "0" || text === "off" || text === "false" || text === "no" || text === "disabled";
  return !disabled;
}

export interface RemindersConfig {
  /** 会话文件路径（appendCustomMessage 落盘目标）；null/缺省 = 未接线，模块整体惰性。 */
  sessionPath?: string | null;
  /** 预算提醒开关（cfg.budgetReminders；缺省开）。doom 提醒不随此关（守卫语义的一部分）。 */
  budgetReminders?: boolean;
}

let sessionPath: string | null = null;
let budgetEnabled = true;
/** doom streak 状态机（阈值 DOOM_WARN_THRESHOLD；warning 语义）。 */
const doomGuard = new DoomLoopGuard(DOOM_WARN_THRESHOLD);
/** 本预算周期已触发的阈值线（剩余比例）；re-anchor / 重建时清空。 */
const budgetTriggered = new Set<number>();
/** 待注入提醒（TURN_END 产出 → PRE_STEP 消费；注入即落盘 + 尾部追加）。 */
let pendingReminders: ChatMessage[] = [];
/** 本 turn 已注入条数（PRE_STEP 进入时清零；上限 MAX_WARNINGS_PER_TURN）。 */
let warningsThisTurn = 0;
/** 最近一条真实 user 文本消息内容（变化 → 真实用户输入到达）。 */
let lastRealUserContent: string | null = null;
/** 上次观测的活序列长度（缩短 → compaction/pre-step 重建）。 */
let lastObservedLength = 0;

/** 配置提醒通道（agent 装配处模块初始化调用一次；测试可显式重接线）。 */
export function configureReminders(config: RemindersConfig | null): void {
  sessionPath = config?.sessionPath ?? null;
  budgetEnabled = config?.budgetReminders ?? true;
  resetReminders();
}

/** 状态复位（新会话接线 / 测试隔离）：状态机、待发队列与观测锚点全部归零。 */
export function resetReminders(): void {
  doomGuard.reset();
  budgetTriggered.clear();
  pendingReminders = [];
  warningsThisTurn = 0;
  lastRealUserContent = null;
  lastObservedLength = 0;
}

/** 观测面（探针/测试用；纯读取）。 */
export interface ReminderStatus {
  /** 是否已接线（sessionPath 非空）；未接线时两钩子均惰性直通。 */
  armed: boolean;
  budgetEnabled: boolean;
  /** 已触发的预算阈值线（0.5/0.25/0.1）。 */
  budgetTriggeredLines: number[];
  /** 待注入提醒条数。 */
  pending: number;
  /** doom 守卫当前最大连续同签名批次数。 */
  doomStreak: number;
  /** 本 turn 已注入条数。 */
  warningsThisTurn: number;
}

export function reminderStatus(): ReminderStatus {
  return {
    armed: sessionPath !== null,
    budgetEnabled,
    budgetTriggeredLines: [...budgetTriggered].sort(),
    pending: pendingReminders.length,
    doomStreak: doomGuard.streak,
    warningsThisTurn,
  };
}

// ---- 真实用户输入识别 ----

// meta-user 消息前缀（字符串内容的 user 消息里，这些是 harness 自注入的 meta 内容，
// 不是真实用户输入）：todo reminder（M24）/ 运行时上下文（M14-b）/ 本模块提醒。
// 工具结果批与 tool_delta 是块数组内容，已被 typeof content === "string" 过滤。
const META_USER_PREFIXES: readonly string[] = [
  "<" + TODO_REMINDER_TAG + ">",
  "<" + RUNTIME_CONTEXT_TAG + ">",
  '<' + HARNESS_TAG + ' type=',
];

function isMetaUserContent(content: string): boolean {
  return META_USER_PREFIXES.some((prefix) => content.startsWith(prefix));
}

// 活序列里最近一条真实 user 文本消息内容（无 → null）。
function lastRealUserContentOf(messages: readonly ChatMessage[]): string | null {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message.role !== "user" || typeof message.content !== "string") continue;
    if (isMetaUserContent(message.content)) continue;
    return message.content;
  }
  return null;
}

/**
 * 序列形状观测（两个钩子入口共用）：
 * - 真实用户输入到达（新 turn 输入 / steering / follow-up 插话；按「最近真实 user 文本
 *   内容变化」识别）→ **re-anchor**：预算触发线清空（用户主动给信息视为新预算周期开始），
 *   doom streak 清零（用户插话后合理重试不算循环）。
 * - 活序列缩短（compaction 摘要重写 / pre-step 整体替换）→ 预算 re-arm（压缩后剩余量
 *   重算，旧触发线在新周期重新可用）。doom streak 不因重建重置（模型仍在同一调用循环，
 *   重建是否打断由断档本身判定）。
 */
function observeSequenceShape(messages: readonly ChatMessage[]): void {
  const latest = lastRealUserContentOf(messages);
  if (latest !== null && latest !== lastRealUserContent) {
    lastRealUserContent = latest;
    budgetTriggered.clear();
    doomGuard.reset();
  }
  if (messages.length < lastObservedLength) budgetTriggered.clear();
  lastObservedLength = messages.length;
}

// ---- 待发队列与注入 ----

function queueReminder(message: ChatMessage): void {
  pendingReminders.push(message);
}

/**
 * 取走待注入提醒（PRE_STEP 消费点）：跳过同字节内容已在活序列的条目（resume 回放 /
 * compaction 保留段 / 同内容重复触发——「双条件去重」的保留侧）；受每轮上限约束，
 * 上限外的余量直接丢弃（状态机已记录触发线/情节，不重发，防提醒噪音）。
 */
function takePendingInjections(messages: readonly ChatMessage[]): ChatMessage[] {
  const out: ChatMessage[] = [];
  while (pendingReminders.length > 0 && warningsThisTurn + out.length < MAX_WARNINGS_PER_TURN) {
    const reminder = pendingReminders.shift();
    if (reminder === undefined) break;
    const present =
      messages.some((m) => m.role === "user" && m.content === reminder.content) ||
      out.some((m) => m.content === reminder.content);
    if (!present) out.push(reminder);
  }
  pendingReminders = [];
  warningsThisTurn += out.length;
  return out;
}

// ---- 预算观测（复用 commit 1 的混合估算；窗口 = activeRoute.contextWindow）----

/**
 * 预算观测（TURN_END）：用量 = estimateContextTokens(messages, 有效 usage 基线)——
 * 与 compaction 同一估算口径（usage 权威 + 尾部 chars/4，无 usage 全量兜底），不另造
 * estimator。剩余量 = window − 估算；取「已跌破且未触发」的最深线注入（一次观测至多
 * 一条：跳变连穿多线不刷屏，渐进增长时各线自然随推进逐个触发）。
 */
function observeBudget(payload: TurnEndEvent): void {
  const windowTokens = payload.contextWindow;
  if (windowTokens === undefined || !Number.isFinite(windowTokens) || windowTokens <= 0) return;
  const baseline = isUsableContextUsage(payload.usage) ? payload.usage : undefined;
  const tokens = estimateContextTokens(payload.messages, baseline);
  const remaining = windowTokens - tokens;
  const ratio = remaining / windowTokens;
  let fire: number | null = null;
  for (const line of BUDGET_REMINDER_LINES) {
    if (ratio < line && !budgetTriggered.has(line)) fire = line;
  }
  if (fire === null) return;
  budgetTriggered.add(fire);
  queueReminder(buildBudgetReminder(remaining, windowTokens));
}

// ---- 钩子接线（模块装载即注册；未接线时惰性直通，行为零变化）----

hooks.on<TurnEndEvent>(HOOK_TURN_END, (payload: TurnEndEvent): void => {
  if (sessionPath === null) return;
  observeSequenceShape(payload.messages);
  // doom 观测（warning 语义）：空批（无工具 turn / pre-step 拒绝）→ 守卫自复位。
  // 事件协议见模块头注：doom_loop = warning（每情节恰一次），载荷新增 tool。
  const doom = doomGuard.observe(payload.calls);
  if (doom.warning && doom.tool !== undefined) {
    emit("doom_loop", { signature: doom.signature, streak: doom.streak, tool: doom.tool });
    queueReminder(buildDoomReminder(doom.tool, doom.streak));
  }
  if (budgetEnabled) observeBudget(payload);
});

hooks.on<PreStepEvent, PreStepDecision>(
  HOOK_PRE_STEP,
  async (payload: PreStepEvent, next: () => Promise<PreStepDecision>): Promise<PreStepDecision> => {
    if (sessionPath === null) return next();
    warningsThisTurn = 0; // 每 turn 注入计数复位
    observeSequenceShape(payload.messages);
    const injected = takePendingInjections(payload.messages);
    if (injected.length === 0) return next();
    const decision = await next();
    if (decision.kind !== "enter") return decision; // reject：本 turn 不发请求，不注入
    // 注入即落盘（append-only custom_message，与 tool_delta 同构）：resume/compaction
    // 重建活序列后提醒仍在 wire 历史里；in-memory 侧追加到决策消息尾部。
    if (sessionPath !== null) {
      for (const reminder of injected) {
        appendCustomMessage(sessionPath, {
          customType: HARNESS_REMINDER_CUSTOM_TYPE,
          content: reminder.content,
        });
      }
    }
    return { kind: "enter", messages: [...decision.messages, ...injected] };
  },
);

// 模块初始化：cfg 直接接线（agent.js 装配处保证 cfg.sessionPath 存在——agent.ts 缺它即抛）。
configureReminders({
  sessionPath: typeof cfg.sessionPath === "string" && cfg.sessionPath !== "" ? cfg.sessionPath : null,
  budgetReminders: parseEnabledCfg(cfg.budgetReminders),
});
