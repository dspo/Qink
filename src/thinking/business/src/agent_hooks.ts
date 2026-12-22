// Agent-loop 生命周期钩子契约（M3-b1）。事件名 / payload / 决策形状在此钉死，
// agent.js 与扩展/探针（business/lifecycle_probe.js）共同引用，避免字面量漂移。
// 模式是事件的公开契约（分发语义见 ./hooks.js）：
//   agent/pre-step       waterfall — 每 turn 进入 streamTurn 前；listener 可改写 messages
//                        （不调 next() 返回 {kind:"enter", messages: rewritten}）或拒绝
//                        （{kind:"reject"} → loop 优雅停止，agent_end 照常 emit）；
//                        无注册/调 next() → enter 直通（行为不变）。
//   agent/turn-stopping  serial    — 数据驱动停止点（本 turn 无 tool_calls，即将 break）；
//                        listener 返回 {continue:true}（steer）→ 不 break，继续下一 turn
//                        （受 cfg.maxTurns 安全上限约束）；undefined / 无 continue → 若无
//                        待发 follow-up 则 break（既有行为；M13-b 起队列非空也会继续）。
//                        自然停止点同时是 steering 的安全边界（无待配对 tool_calls）：待发
//                        steering 与 follow-up 都只做尾部追加。取消可达：listener 可经
//                        ./control.js 的 currentRunController().abort() 取消本 run。
//   agent/turn-start     emit      — 观察：每 turn 开始（紧随 runtime turn_start）。
//   agent/turn-end       emit      — 观察：每 turn 结束（紧随 runtime turn_end）。载荷含
//                        本 turn 工具批投影（doom 守卫/提醒通道签名观测）、活跃消息序列
//                        与成功 usage（预算估算）及当前生效窗口；监听器只读约定。
//                        首方提醒通道（./reminders.js）在此观测 doom/预算并在下一
//                        pre-step 注入 <harness> 尾部提醒；doom 语义为 warning（不断路）。
//   system-prompt/assemble waterfall — 每 run 装配 system prompt 前（agent 每 run 只装配一次,
//                        system 字符串跨 turn 复用）；payload {sections}；listener 返回
//                        {sections} 整体替换，undefined / next() → 直通。
//   agent/request-error  waterfall — LLM 请求错误路径（流错误 / transport 错误统一入口）；
//                        payload {error, attempt, turn, streamedOutput}；listener 返回 {action}：
//                        "retry"（有界重试，仍受 maxRetries 约束；显式意图优先于流级重试
//                        边界）/ "abort"（取消本 run，走 aborted 优雅收尾）/ "throw"（立即
//                        上抛）；undefined → 沿用默认策略（已提交输出后的错误不自动重试 /
//                        不降级，其余按 M11 错误分类；无 listener 时行为与 M11 逐位一致）。
//   llm/stream           waterfall — 每个流事件（for await 内）观察/变换；payload {event}；
//                        listener 返回 {event} 替换本事件，undefined / next() → 直通。
//                        无 listener 时行为与直接消费引擎流逐位一致。
import type { StreamEvent } from "engine:llm";
import type { SystemSection } from "./prompt.js";
import type { ChatMessage } from "./session.js";
import type { SignatureCall } from "./control.js";
import type { Usage } from "./usage.js";

// 事件名常量（扩展 hooks.on 时引用）。
export const HOOK_PRE_STEP = "agent/pre-step";
export const HOOK_TURN_STOPPING = "agent/turn-stopping";
export const HOOK_TURN_START = "agent/turn-start";
export const HOOK_TURN_END = "agent/turn-end";
export const HOOK_SYSTEM_PROMPT_ASSEMBLE = "system-prompt/assemble";
export const HOOK_REQUEST_ERROR = "agent/request-error";
export const HOOK_LLM_STREAM = "llm/stream";

/** agent/pre-step payload：本 turn 请求将用的消息（可能已被上游 listener 改写）。 */
export interface PreStepEvent {
  messages: ChatMessage[];
  turn: number;
}

/**
 * agent/pre-step 决策（waterfall 值）：finalNext 默认 enter（透传当前 messages）。
 * - {kind:"enter", messages} → 决策的 messages 即本 turn 请求体，也是 loop 后续的活跃消息
 *   序列（in-memory 跨 turn 保持，assistant/tool 结果追加其上）；会话 transcript 不回写。
 * - {kind:"reject"} → 本 turn 不发请求，loop 优雅停止（agent_end 照常）。
 */
export type PreStepDecision =
  | { kind: "enter"; messages: ChatMessage[] }
  | { kind: "reject" };

/** agent/turn-end payload：每 turn 结束（工具批投影 + 预算观测输入；监听器只读约定）。 */
export interface TurnEndEvent {
  turn: number;
  /** 本 turn 完成执行的工具调用（模型序）：正常批为执行投影；截断批为合成的截断调用
   *  投影（与既有 doom 观测口径一致）；无工具 turn / pre-step 拒绝为空数组（守卫自复位）。 */
  calls: SignatureCall[];
  /** 活跃消息序列（提醒通道预算估算用；监听器不得改写——改写经 pre-step 决策面）。 */
  messages: ChatMessage[];
  /** 本 turn 成功结束后的最近 usage（可用性判定见 compaction.isUsableContextUsage；
   *  pre-step 拒绝路径为上一成功 turn 的 usage）。 */
  usage?: Usage;
  /** 当前生效上下文窗口（tokens）：activeRoute.contextWindow 优先，回落全局 cfg.contextWindow。 */
  contextWindow?: number;
}

/** agent/turn-stopping payload：自然停止点（本 turn assistant 无 tool_calls）。 */
export interface TurnStoppingEvent {
  turn: number;
  messages: ChatMessage[];
}

/** agent/turn-stopping 表态（serial 值）：{continue:true} → steer 继续；undefined = 不表态（break）。 */
export interface TurnStoppingDecision {
  continue?: boolean;
}

/** system-prompt/assemble payload：待装配的 sections（固定顺序；可整体改写）。 */
export interface SystemPromptAssembleEvent {
  sections: SystemSection[];
}

/** system-prompt/assemble 决策（waterfall 值）：返回改写后的完整 sections；undefined = 直通。 */
export interface SystemPromptAssembleDecision {
  sections: SystemSection[];
}

/** agent/request-error payload：错误文案 + 当前尝试序号（1-based）+ 当前 turn（1-based）+ 是否已提交输出。 */
export interface RequestErrorEvent {
  error: string;
  attempt: number;
  turn: number;
  /** 本次尝试是否已向用户流出非空 delta（true 时默认策略不自动重试；hook 仍可显式 retry）。 */
  streamedOutput: boolean;
}

/**
 * agent/request-error 表态（waterfall 值）：
 * - "retry" → 有界重试（仍受 RETRY_POLICY.maxRetries 约束，耗尽后上抛）；显式意图优先于
 *   流级重试边界（payload.streamedOutput === true 时默认不重试）；
 * - "abort" → 取消本 run（scope.abort()），由 agent loop 走 aborted 优雅收尾；
 * - "throw" → 立即上抛原错误（跳过 M11 分类）。
 * undefined → 沿用默认策略（overflow / 已提交输出不重试 / retryable / fatal）。
 */
export type RequestErrorAction = "retry" | "abort" | "throw";

export interface RequestErrorDecision {
  action: RequestErrorAction;
}

/** llm/stream payload：引擎产出的单个流事件。 */
export interface LlmStreamEvent {
  event: StreamEvent;
}

/** llm/stream 决策（waterfall 值）：返回替换后的流事件；undefined = 直通。 */
export interface LlmStreamDecision {
  event: StreamEvent;
}
