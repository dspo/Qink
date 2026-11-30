/**
 * 扩展层 `_zu/*` 的线上类型（docs/pi-harness-protocol.md §4.3）。
 *
 * 模型发起的结构化提问：`_zu/ask/pending` 拉取待答、`_zu/ask/answer`
 * 投递答案。推送不造命令——问题以 `zu.ask` 自定义条目经原生
 * `entry_appended` 到达页面（Q35），所以这里没有「创建提问」。
 *
 * 运行中发送三态（打断/引导/排队）的后端面：`_zu/interrupt` 原子接管
 * （abort→waitForIdle→prompt），`_zu/queue/rebuild` 把后端引导队列做成恰好
 * 一份列表（SDK 无单条移除，由 zu:queue 扩展账本补图片）。排队道纯客户端
 * 暂存，不经后端命令。
 *
 * 会话的共享 TODO 计划（`_zu/todos/list` 取初始、`_zu/todos/write` 应用面板
 * 编辑，模型的 `todo_*` 工具结果自带 details.plan 做第三条刷新源）。
 *
 * 会话标题不走命令：权威是 `zu.session_title` 自定义条目（带 source），
 * 经原生 `entry_appended` 推送、`get_entries` 快照恢复；用户改名复用 Pi
 * 原生 `set_session_name` 命令（harness 路由为 custom 来源）。
 *
 * 子代理名册：`_zu/subagents/list|transcript|dispatch|abort` 读写在飞的与
 * 已落盘的运行。名册刷新不造命令——派发/交付以 `zu.dispatch`/`zu.delivery`
 * 自定义条目经原生 `entry_appended` 到达页面；完成结果是进对话上下文的
 * `zu.subagent.completion` 自定义消息（转录里渲染，不经这里）。
 *
 * 形状与 pi-harness/src/extensions/{ask,queue}.ts、pi-harness/src/todos/core.ts、
 * pi-harness/src/title/core.ts、pi-harness/src/subagents.ts 逐字段对齐；本包
 * 只看不依赖 harness，照 Pi 信纸的转出风格手写镜像。
 */

import type { RpcImageContent } from "./rpc";

/** 一个选项：按钮文字、一行说明、可选的推荐理由 */
export interface AskOption {
  label: string;
  description: string;
  recommendedReason?: string;
}

/** 一道题：题干、很短的卡标题、能否多选、1–4 个选项 */
export interface AskQuestion {
  question: string;
  header: string;
  multiSelect: boolean;
  options: AskOption[];
}

/** 页面 → 后端的一道答案 */
export type AskAnswer =
  | { kind: "option"; labels: string[]; /** 打字的补充说明，与所选并存。 */ text?: string }
  | { kind: "custom"; text: string }
  | { kind: "discuss"; notes: string; /** 用户倾向的选项。 */ labels?: string[] };

/** `_zu/ask/answer` 的 response 值 */
export type AskResponse =
  | { action: "accept"; answers: AskAnswer[] }
  | { action: "cancel" }
  | { action: "supersede" };

/** 待答记录：信箱扫描出的一个停车调用（`args.questions` 供画卡） */
export interface PendingAskRecord {
  toolCallId: string;
  args: { questions: AskQuestion[] };
}

/** `_zu/ask/pending` 命令；`id` 由 RpcClient 补 */
export interface AskPendingCommand {
  type: "_zu/ask/pending";
  id?: string;
}

/** `_zu/ask/answer` 命令；`id` 由 RpcClient 补 */
export interface AskAnswerCommand {
  type: "_zu/ask/answer";
  id?: string;
  toolCallId: string;
  response: AskResponse;
}

/** `_zu/interrupt` 命令：打断当前一轮并立即发送（原子）；`id` 由 RpcClient 补 */
export interface InterruptCommand {
  type: "_zu/interrupt";
  id?: string;
  message: string;
  images?: RpcImageContent[];
}

/** 重建引导队列的一条：文本 + 随附图片（账本补图片，SDK clearQueue 只回文本） */
export interface QueueSteerEntry {
  text: string;
  images?: RpcImageContent[];
}

/** `_zu/queue/rebuild` 命令：后端引导队列做成恰好这份列表；`id` 由 RpcClient 补 */
export interface QueueRebuildCommand {
  type: "_zu/queue/rebuild";
  id?: string;
  entries: QueueSteerEntry[];
}

/** `_zu/ask/pending` 应答的 data */
export interface AskPendingData {
  asks: PendingAskRecord[];
}

/** 一条落定答案的去向：活等待、迟答案/收据、或没有对应的停车提问 */
export type AskDelivery = "live" | "late" | "none";

/** `_zu/ask/answer` 应答的 data */
export interface AskAnswerData {
  delivered: AskDelivery;
}

/** `_zu/interrupt` 应答的 data：受理时机照 prompt（started/queued/handled） */
export interface InterruptData {
  disposition: "started" | "queued" | "handled";
}

/** `_zu/queue/rebuild` 应答的 data：重放后的后端引导文本，供页面对账 */
export interface QueueRebuildData {
  steering: string[];
}

// ── 共享 TODO 计划（_zu/todos/*，镜像 pi-harness/src/todos/core.ts） ────────

/** 一个条目的状态；面板的勾选在 done 与 pending 之间切换 */
export type TodoStatus = "pending" | "in_progress" | "done";

/** 谁写的条目；面板自己的添加默认 user，模型的默认 agent */
export type TodoOrigin = "agent" | "user";

/** 一个条目：`t-<base36>` id；完成记录四字段由模型在 done 时写 */
export interface Todo {
  id: string;
  /** 单行：存之前把空白压成单个空格 */
  title: string;
  status: TodoStatus;
  origin: TodoOrigin;
  /** 模型的工作细节 */
  note?: string;
  /** 完成时写：发生了什么 */
  summary?: string;
  /** 完成时写：实际跑过的检查 */
  verification?: string;
  /** 完成时写：这一步产出的可用提交标题 */
  commitSubject?: string;
}

/** 一个组：`g-<base36>` id；一次用户请求的步骤，状态不存储、读时推导 */
export interface TodoGroup {
  id: string;
  title: string;
  todos: Todo[];
}

/** 一份计划：散件道（分组前的草稿）+ 组 */
export interface TodoFile {
  v: 1;
  todos: Todo[];
  groups: TodoGroup[];
}

/** `_zu/todos/write` 失败时 error 上的原因码（与工具错误共用同一套词汇） */
export type TodoOpReason =
  | "invalid-op"
  | "invalid-id"
  | "invalid-status"
  | "unknown-id"
  | "unknown-group"
  | "grouped-step"
  | "empty-title"
  | "title-collision"
  | "loose-item";

/** writeGroups 的步骤输入：已知 id 原样保留（状态被忽略），缺省现造 */
export interface WriteTodoInput {
  id?: string;
  title: string;
}

/** writeGroups 的组输入：已有组 id 表示改名该组，缺省新建 */
export interface WriteGroupInput {
  id?: string;
  title: string;
  todos?: WriteTodoInput[];
}

/** `_zu/todos/write` 唯一接受的 op 信封；工具自己构造调用 */
export type TodoOp =
  | { kind: "add"; title: string; group?: string; origin?: TodoOrigin }
  | {
      kind: "update";
      id: string;
      status?: TodoStatus;
      note?: string;
      summary?: string;
      verification?: string;
      commitSubject?: string;
    }
  | { kind: "promote"; id: string }
  | { kind: "remove"; id: string }
  | { kind: "writeGroups"; groups: WriteGroupInput[] };

/** `_zu/todos/list` 命令；`id` 由 RpcClient 补 */
export interface TodosListCommand {
  type: "_zu/todos/list";
  id?: string;
}

/** `_zu/todos/write` 命令；`id` 由 RpcClient 补 */
export interface TodosWriteCommand {
  type: "_zu/todos/write";
  id?: string;
  op: TodoOp;
}

// ── 子代理名册（_zu/subagents/*，镜像 pi-harness/src/subagents.ts） ────────────

/** 一个运行的状态（SubagentStatus 原样镜像） */
export type SubagentStatus = "queued" | "running" | "settled" | "failed" | "aborted" | "interrupted";

/** 转录里的一条最小消息视图（页面只需角色、文本与时间） */
export interface PlainMessage {
  role: string;
  text: string;
  at?: number;
}

/**
 * 一次子代理运行：在飞的（管理器内存）与已落盘的（全局索引）同形。
 * `collected` 是「结果已交付给（或被）主会话的模型读过」。
 */
export interface SubagentRun {
  runId: string;
  captainId: string;
  agent: string;
  task: string;
  status: SubagentStatus;
  startedAt: number;
  settledAt?: number;
  verdict?: string;
  output?: string;
  sessionPath?: string;
  collected?: boolean;
}

/** `_zu/subagents/transcript` 应答的 data（SubagentTranscriptData 原样镜像） */
export interface SubagentTranscriptData {
  run?: SubagentRun;
  messages: PlainMessage[];
}

/** `_zu/subagents/list` 命令；`id` 由 RpcClient 补 */
export interface SubagentsListCommand {
  type: "_zu/subagents/list";
  id?: string;
}

/** `_zu/subagents/transcript` 命令；`id` 由 RpcClient 补 */
export interface SubagentsTranscriptCommand {
  type: "_zu/subagents/transcript";
  id?: string;
  runId: string;
}

/**
 * `_zu/subagents/dispatch` 命令：面板的手动派发，与模型的 `dispatch` 工具走
 * 同一个管理器（四个并发槽、FIFO 队列同一套）。`wait` 页面不用（挂起一个
 * RPC 等落定没意义）；`id` 由 RpcClient 补。
 */
export interface SubagentsDispatchCommand {
  type: "_zu/subagents/dispatch";
  id?: string;
  agent: string;
  task: string;
  wait?: boolean;
}

/** `_zu/subagents/abort` 命令；`id` 由 RpcClient 补 */
export interface SubagentsAbortCommand {
  type: "_zu/subagents/abort";
  id?: string;
  runId: string;
}

/** `_zu/subagents/list` 应答的 data */
export interface SubagentsListData {
  runs: SubagentRun[];
}

/** `_zu/subagents/dispatch` 应答的 data */
export interface SubagentsDispatchData {
  run: SubagentRun;
}

/** `_zu/subagents/abort` 应答的 data：中止受理后该运行的当前状态 */
export interface SubagentsAbortData {
  runId: string;
  status: string;
}

/** 前端可能发出的 `_zu/*` 命令 */
export type ZuCommand =
  | AskPendingCommand
  | AskAnswerCommand
  | InterruptCommand
  | QueueRebuildCommand
  | TodosListCommand
  | TodosWriteCommand
  | SubagentsListCommand
  | SubagentsTranscriptCommand
  | SubagentsDispatchCommand
  | SubagentsAbortCommand;

/** `_zu/todos/list` 应答的 data；enabled 是 todos 扩展是否装载（关掉后通道仍在） */
export interface TodosListData {
  enabled: boolean;
  plan: TodoFile;
}

/** `_zu/todos/write` 成功应答的 data；失败时 error 是 TodoOpReason 原因码 */
export interface TodosWriteData {
  plan: TodoFile;
}

// ── 会话标题（zu.session_title 权威条目） ─────────────────────────

/**
 * 标题来源，一条优先级链：custom > generated > first_input > default
 * （default = 尚无条目）。中途话题漂移不重生成；改名永远赢。
 */
export type SessionTitleSource = "default" | "first_input" | "generated" | "custom";

/** `zu.session_title` 自定义条目的 data（镜像 title/core.ts 的 SessionTitleEntryData） */
export interface SessionTitleEntryData {
  v: 1;
  title: string;
  source: SessionTitleSource;
}
