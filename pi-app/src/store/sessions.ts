/**
 * 会话 store：把 Pi 的线上消息归约成会话视图（viewFor 返回的形状），
 * composer / 转录列表照它的字段读。Store 是投影，
 * 权威在后端和会话文件；启动顺序按 protocol.md §5——连上通道后发
 * get_state 与 get_entries 取快照，转录行以 agent 事件为准（message_end
 * 即定稿），快照经 mergeSnapshot 与实时层按身份键合并。
 *
 * 一个页面一座桥，桥就是地址：绑定桥的 sessionId（频道地址）即视图的键，
 * 页面地址不带路由。cwd 与只读形态是后端的事实，读 get_state 快照。
 * 页面发的、收的都是纯 Pi JSON。
 */
import { batch, computed, effect, signal, untracked } from "@preact/signals-core";
import {
  appendUserSelectTail,
  parseSkillCommand,
  skillCommandText,
  type AskAnswerData,
  type AskPendingData,
  type AskQuestion,
  type AskResponse,
  type ContextCompositionData,
  type ContextUsageSnapshot,
  type FilesSuggestData,
  type InterruptData,
  type PendingAskRecord,
  type QueueRebuildData,
  type RpcCommand,
  type RpcExtensionUIRequest,
  type RpcExtensionUIResponse,
  type RpcImageContent,
  type RpcResponse,
  type RpcSessionState,
  type RpcSlashCommand,
  type SessionTitleEntryData,
  type SubagentRun,
  type SubagentStatus,
  type SubagentsListData,
  type TasksListData,
  type TasksReadData,
  type TasksStopData,
  type ZuBackgroundTask,
  type Todo,
  type TodoFile,
  type TodoGroup,
  type TodoOp,
  type TodosListData,
  type TodosWriteData,
  type UserSelectQuote,
  type ZuJsonAgentSessionEvent,
  type ZuSessionState,
} from "@steer/pi-contracts";
import { connectWithDevFallback } from "@steer/web-sdk";
import { connectHostBridge } from "../bridge/host";
import type { BootState, SessionBridge } from "../bridge/types";
import { RpcClient, RpcFailure } from "../rpc/client";
import { loadSessionLoadout, resetLoadoutRequests, sessionLoadouts } from "./loadout";
import { resetLoadoutViewState } from "./loadout-view";
import {
  branchRowIds,
  deliveredSubagentRuns,
  emptyTranscript,
  insertNote,
  isPendingId,
  KNOWN_EVENT_TYPES,
  mergeSnapshot,
  reduceEntry,
  reduceEvent,
  textOfContent,
  visibleBranch,
  type PiUsage,
  type SessionEntry,
  type TranscriptState,
  type UserEntry,
} from "./transcript";
import {
  composerFor,
  composers,
  resetComposers,
  setOpenSection,
  unbindComposerUi,
} from "./composer";
import { clearAskDraft, requestAskJump, resetAskDrafts } from "./ask-drafts";
import {
  pruneSelectionCommentsBySources,
  recordSentSelectionComments,
  restoreSelectionComments,
  selectionComments,
  selectionCommentsFor,
  type SelectionCommentItem,
} from "./selection-comments";
import { hydratePageState, RESTORED_ROW_PREFIX, serializePageState } from "./page-state";

/** 会话条目里 type 为 "custom" 的条目（customType + data 原样保留） */
export type CustomEntry = Extract<SessionEntry, { type: "custom" }>;

/**
 * 扩展事件：线上不认识的负载，不报错也不丢，页面可以订阅。为 A2UI 之类的
 * 后续通道留的缝——两种来源：
 * - kind "uiRequest"：method 不在九种已知界面请求之列的 extension_ui_request；
 * - kind "line"：type 不在已知事件之列的行。
 */
export interface ExtensionEvent {
  sessionId: string;
  kind: "uiRequest" | "line";
  payload: unknown;
}

// --- 视图模型的词表 --------------

/** composer 读的模型信息 */
export interface SessionModelInfo {
  provider: string;
  id: string;
  name: string;
  contextWindow?: number;
  reasoning?: boolean;
  /** 模型接受的输入模态（Pi Model.input，"text" / "image"）；缺省表示目录没给 */
  input?: string[];
}

/** pi 的思考档位 */
export type SessionThinkingLevel = RpcSessionState["thinkingLevel"];

/**
 * 上下文占用的同口径测量（契约 ContextUsageSnapshot）：harness 单一测量源
 * 算好送过来，app 只画不算——本地不再从 usage 推算（消灭两套数并存）。
 */
export type SessionContextUsage = ContextUsageSnapshot;

/**
 * 会话配置选择器（composer 的档位控件读的就是
 * 这个形状）。这条线路没有 ACP 的 config_option_update，用 Pi 自己的数据合成：
 * get_available_thinking_levels 产出 id 为 "thought_level" 的一项。
 */
export interface SessionConfigOption {
  id: string;
  name: string;
  category?: string;
  type: "select";
  currentValue: string;
  options: Array<{ value: string; name: string; description?: string }>;
}

/** 模型选择器的数据（authSource 这条线上没有） */
export interface SessionModelsData {
  providers: Array<{ id: string; name: string; models: Array<SessionModelInfo & { reasoning?: boolean }> }>;
  current?: SessionModelInfo;
  thinkingLevel?: SessionThinkingLevel;
}

export type SessionModelsState = {
  status: "idle" | "loading" | "ready" | "error";
  data?: SessionModelsData;
  error?: string;
};

/** 一个绑定中的界面请求（扩展的 confirm / input / editor / select 表单） */
export interface PendingUiRequest {
  sessionId: string;
  request: RpcExtensionUIRequest;
}

/**
 * 一个待答的结构化提问（ask_user_question 的停车调用）。卡片一次显示一条；
 * 列表按到达顺序保留同会话的多条。
 */
export interface PendingAsk {
  toolCallId: string;
  questions: AskQuestion[];
  /**
   * 重启后经 `_zu/ask/pending` 种下的卡：进程里没有活等待者。用户直接打字
   * 取代它时，必须经 `_zu/ask/answer` 的 supersede 哨兵让后端写收据；
   * 活卡由 prompt 的 supersedeAll 结算（引导 steer 道没有这个结算，所以在那里
   * 两种卡都补发哨兵；排队道纯客户端暂存，投递时才经 prompt 结算）。
   */
  seeded: boolean;
}

/**
 * 暂存停靠的一条消息（运行中发送三态的客户端队列）。排队道纯客户端暂存，
 * turn 落定后自动投递；引导道入队即发 steer RPC 进后端注入道，steerAck 标记
 * 「后端队列已确认收录」，注入退休经 queue_update 对账（见 reconcileSteer）；
 * 打断在途时 queue_update 的退休被压制，改由用户消息 message_start 退休
 * （见 retireInjectedSteerMessage）。
 */
export interface StagingEntry {
  id: string;
  text: string;
  images: RpcImageContent[];
  /** true＝引导（下一安全点注入本轮）；false＝排队（本轮结束后投递） */
  steer: boolean;
  /** 引导条目是否已被后端队列确认收录（对账用，防误判已投递）；
   *  steer RPC 的 queued 应答即收录证明，queue_update 确认事件也可置位 */
  steerAck: boolean;
  /**
   * 随条目发出的对话批注（可见正文之外的引用，入列时冻结）。整条作用域条目
   * 原样带走（id/messageId/anchor 都在）：停靠区「编辑移回」时要整表送回
   * composer 作用域，锚点与身份不能丢。投递时经 appendUserSelectTail 组装进
   * 线上文本；停靠区列表只显示可见正文。
   */
  quotes?: SelectionCommentItem[];
  /**
   * 线上文本（可见正文 + userselect 尾块）：只给引导道用——后端注入队列按
   * 消息全文对账（reconcileSteer 按文本匹配），排队道投递时才组装，停靠区
   * 与对账两侧都以它为准。无批注时缺省（＝text）。
   */
  wire?: string;
}

/** 一个会话的暂存队列状态：条目、暂停旗标、停靠展开旗标。 */
export interface StagingState {
  entries: StagingEntry[];
  /** 手动停止后置 true：条目保留但不自动投递，直到再发/再入队恢复 */
  paused: boolean;
}

/**
 * 一个会话的共享 TODO 计划（`_zu/todos/*` 通道与 `todo_*` 工具事件共同维持
 * 的投影；权威在后端与计划文件）。三个刷新源：会话装载时 `_zu/todos/list`
 * 取初始；`todo_*` 工具的 tool_execution_end 原生带 details.plan；
 * `_zu/todos/write` 的应答带写后的计划。刷新是事件驱动——不轮询。
 */
export interface SessionPlan {
  /**
   * todos 扩展是否装载，首次 list 应答定值；此前 unknown（横幅不画，避免
   * mount 与首答之间的闪烁）。false（扩展被关）时面板仍可编辑——通道保留。
   */
  enabled?: boolean;
  /** 后端最近一次给出的计划 */
  plan: TodoFile;
  /** 最近一次写失败的原因码（TodoOpReason）或传输失败文案；成功即清 */
  error?: string;
}

/** 每个会话的计划投影，按 pi 会话 id */
export const sessionPlans = signal<Record<string, SessionPlan>>({});

/** 一个会话的计划；还没有任何应答时 undefined */
export function planFor(id: string | null | undefined): SessionPlan | undefined {
  return id ? sessionPlans.value[id] : undefined;
}

/** `todo_*` 工具名：tool_execution_end 认这六个名字消费 details.plan
 * （镜像 pi-harness/src/todos/tools.ts 的 TODO_TOOL_NAMES） */
const TODO_TOOL_NAMES: ReadonlySet<string> = new Set([
  "todo_list",
  "todo_add",
  "todo_update",
  "todo_promote",
  "todo_remove",
  "todo_write",
]);

const TODO_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress", "done"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 线上的计划是后端送来的不可信输入：读之前先验形状（同 dataOf 的纪律）。
 * 形状不对的条目丢掉、整体不对返回 null——宁缺毋错，不让组件对缺字段抛异常。
 */
function todoOf(raw: unknown): Todo | null {
  if (!isRecord(raw)) return null;
  const id = typeof raw.id === "string" ? raw.id : "";
  const title = typeof raw.title === "string" ? raw.title : "";
  if (!id || !title) return null;
  const status = TODO_STATUSES.has(raw.status as string) ? (raw.status as Todo["status"]) : "pending";
  const origin = raw.origin === "user" ? ("user" as const) : ("agent" as const);
  const todo: Todo = { id, title, status, origin };
  for (const field of ["note", "summary", "verification", "commitSubject"] as const) {
    const value = raw[field];
    if (typeof value === "string" && value !== "") todo[field] = value;
  }
  return todo;
}

function planOf(raw: unknown): TodoFile | null {
  if (!isRecord(raw) || raw.v !== 1 || !Array.isArray(raw.todos) || !Array.isArray(raw.groups)) return null;
  const todos = raw.todos.map(todoOf).filter((todo): todo is Todo => todo !== null);
  const groups: TodoGroup[] = [];
  for (const entry of raw.groups) {
    if (!isRecord(entry)) continue;
    const id = typeof entry.id === "string" ? entry.id : "";
    const title = typeof entry.title === "string" ? entry.title : "";
    if (!id || !title || !Array.isArray(entry.todos)) continue;
    groups.push({ id, title, todos: entry.todos.map(todoOf).filter((todo): todo is Todo => todo !== null) });
  }
  return { v: 1, todos, groups };
}

/** 组的推导状态（镜像 pi-harness/src/todos/core.ts 的 groupStatus）：不存储，读时现算 */
export function planGroupStatus(group: TodoGroup): "pending" | "active" | "done" {
  if (group.todos.length === 0) return "pending";
  if (group.todos.every((todo) => todo.status === "done")) return "done";
  if (group.todos.some((todo) => todo.status === "in_progress")) return "active";
  return "pending";
}

/** 计划此刻的当前项：进行中的一步；没有则在组的下一步、散件的下一步里找 */
export function planCurrentItem(file: TodoFile): { title: string; active: boolean } | null {
  const active = [...file.todos, ...file.groups.flatMap((group) => group.todos)].find(
    (todo) => todo.status === "in_progress",
  );
  if (active) return { title: active.title, active: true };
  for (const group of file.groups) {
    const next = group.todos.find((todo) => todo.status === "pending");
    if (next) return { title: next.title, active: false };
  }
  const next = file.todos.find((todo) => todo.status === "pending");
  return next ? { title: next.title, active: false } : null;
}

function patchPlan(id: string, next: SessionPlan): void {
  sessionPlans.value = { ...sessionPlans.value, [id]: next };
}

/** 一个会话的计划非空：横幅与面板的「有没有东西」判据 */
export function planHasItems(plan: TodoFile): boolean {
  return plan.todos.length > 0 || plan.groups.length > 0;
}

/** 计划的完成进度（散件 + 各组条目一并数，读时现算不存储）：摘要的
 * 完成态标识用——total > 0 且 done === total 即「全部完成 n/n」 */
export function planProgress(plan: TodoFile): { done: number; total: number } {
  const all = [...plan.todos, ...plan.groups.flatMap((group) => group.todos)];
  return { done: all.filter((todo) => todo.status === "done").length, total: all.length };
}

/** 一个会话的计划的写失败原因码（安静展示用）；没有失败时 undefined */
export function planErrorOf(id: string): string | undefined {
  return sessionPlans.value[id]?.error;
}

/**
 * 把用户的一次面板编辑送回后端（`_zu/todos/write`）。成功以应答的 plan 更新
 * 投影——不做乐观补丁，后端是权威；失败把原因码放上投影安静展示，返回 false。
 *
 * `run` 给出时写的是一条在飞子代理运行的计划（计划节里该 agent 头行的「+」）：
 * 只支持追加（`add`），`execution` 是该行 `stopControl` 带来的期望世代（Q45，
 * 缺省不带键）。计划文件归那条运行，页面的名册投影不就地改——成功后重拉一次
 * 名册（`run.plan` 是名册行上的只读投影）；失败原因落名册的安静失败行。
 */
export async function writeTodo(
  id: string,
  op: TodoOp,
  run?: { runId: string; execution?: string },
): Promise<boolean> {
  const client = clientOf();
  if (!client || boundId.value !== id) return false;
  const fail = (reason: unknown): boolean => {
    if (run) patchSubagentsError(id, reason);
    else {
      // 失败的 error 就是 core 的 TodoOpReason 原因码，原样给视图
      const current = sessionPlans.value[id];
      if (current) patchPlan(id, { ...current, error: typeof reason === "string" ? reason : "write failed" });
    }
    return false;
  };
  try {
    const reply = await client.request({
      type: "_zu/todos/write",
      op,
      ...(run?.runId ? { runId: run.runId } : {}),
      ...(run?.execution ? { execution: run.execution } : {}),
    });
    if (!reply.success) return fail((reply as { error?: unknown }).error);
    if (run) {
      await loadSubagents(id);
      return true;
    }
    const plan = planOf(dataOf<TodosWriteData>(reply)?.plan);
    if (!plan) return false;
    const current = sessionPlans.value[id];
    patchPlan(id, { ...(current ?? {}), plan, error: undefined });
    return true;
  } catch (failure) {
    // 后端死/已断：失败上视图，下一次工具事件或装载会给回诚实结果
    return fail(messageOf(failure));
  }
}

/**
 * 用户改名（Pi 原生 `set_session_name`，harness 路由为 custom 来源）。
 * 不做乐观补丁：权威条目经 entry_appended 回来才上屏——与 writeTodo 同
 * 纪律。custom 落定后自动生成永久短路；空白名页面侧先拒。
 */
export async function renameSession(id: string, name: string): Promise<boolean> {
  const client = clientOf();
  if (!client || boundId.value !== id || prefetchBlocked(id)) return false;
  const trimmed = name.trim();
  if (!trimmed) return false;
  try {
    const reply = await client.request({ type: "set_session_name", name: trimmed });
    return reply.success;
  } catch {
    // 后端死/已断：下一次装载会给回诚实结果
    return false;
  }
}

/** 本地提示进转录作一条 note（残缺斜杠命令的用法等）；不上桥、不落会话文件。 */
export function noteSession(id: string, text: string): void {
  if (!views.value[id]) return;
  patchTranscript(id, (state) => insertNote(state, { text, severity: "info" }));
}

/**
 * 会话装载的初始计划（`_zu/todos/list`）。拿不到（旧后端、进程刚死）就不建
 * 投影——没有横幅就是诚实的结果；面板打开时若仍没有，画空态。
 */
async function loadPlan(id: string): Promise<void> {
  const client = clientOf();
  if (!client || !views.value[id] || prefetchBlocked(id)) return;
  try {
    const response = await client.request({ type: "_zu/todos/list" });
    if (!response.success) return;
    const data = dataOf<TodosListData>(response);
    const plan = data ? planOf(data.plan) : null;
    if (!plan) return;
    patchPlan(id, { enabled: data?.enabled === true, plan });
  } catch {
    // 未决命令被作废等：留待下一次装载或工具事件
  }
}

/** `todo_*` 工具结束：结果里的 details.plan 是权威回，直接换投影 */
function applyToolPlan(id: string, details: unknown): void {
  if (!isRecord(details)) return;
  const plan = planOf(details.plan);
  if (!plan) return;
  const current = sessionPlans.value[id];
  patchPlan(id, { ...(current ?? {}), plan, error: undefined });
}

// --- 上下文组成（_zu/context/composition） ------------------------------------
//
// 面板数据专线：与高频 sessionUsage 分离——usage 的 message_update patch 不
// 碰这里，这里的刷新也不驱动 composer 主体。刷新是事件驱动的「pull-on-notify
// 等价」（契约注记）：面板打开拉一次；打开期间逢 wire 事件（message_end /
// compaction_end / agent_settled）、改变前缀构成的条目（见
// CONTEXT_INVALIDATING_ENTRY_TYPES）与换模型应答再拉；关闭停止拉取。revision
// 每会话单调递增，晚到的旧修订丢弃。单在途 + 合并：在途期间的刷新请求记脏，
// 应答落定后补拉一次（不并发轰后端）。

/** 一个会话的组成投影：enabled:false（会话不在内存/拉取失败）= 面板画空态 */
export interface SessionCompositionState {
  enabled: boolean;
  /** 最近一次接受的分解（按 revision 保新）；enabled:false 时不带 */
  data?: ContextCompositionData;
}

/** 每个会话的上下文组成投影，按 pi 会话 id */
export const sessionContextComposition = signal<Record<string, SessionCompositionState>>({});

/** 一个会话的组成投影；还没有任何应答时 undefined */
export function contextCompositionFor(id: string | null | undefined): SessionCompositionState | undefined {
  return id ? sessionContextComposition.value[id] : undefined;
}

function patchComposition(id: string, next: SessionCompositionState): void {
  sessionContextComposition.value = { ...sessionContextComposition.value, [id]: next };
}

/** 面板打开中的会话 id：只有打开期间才做事件驱动刷新（关闭停拉） */
const compositionOpen = new Set<string>();
/** 单在途门 + 脏位：在途期间的刷新合并成应答后的一次补拉 */
const compositionInFlight = new Set<string>();
const compositionDirty = new Set<string>();

/** 组成分解的变更信号（wire 事件）。换模型没有独立 wire 事件——pi 的模型
 * 切换以 set_model 应答为权威（chooseSessionModel），在那里补同样的刷新。 */
const COMPOSITION_REFRESH_EVENTS: ReadonlySet<string> = new Set([
  "message_end",
  "compaction_end",
  "agent_settled",
]);

/** 面板开合（触发器写）：开即拉一次；关即停拉（在途应答也不再落投影） */
export function setContextCompositionOpen(id: string, open: boolean): void {
  if (open) {
    compositionOpen.add(id);
    void loadContextComposition(id);
  } else {
    compositionOpen.delete(id);
  }
}

/**
 * 拉一次上下文组成（照 loadPlan 的纪律：client.request → dataOf → patch）。
 * enabled:false / 失败 → 空态；revision 比已接受的旧 → 丢弃。直接调用也合法
 * （不经面板开合），但「开着的面板中途关掉」时在途应答不落投影。
 */
export async function loadContextComposition(id: string): Promise<void> {
  const client = clientOf();
  if (!client || !views.value[id] || prefetchBlocked(id)) return;
  if (compositionInFlight.has(id)) {
    compositionDirty.add(id);
    return;
  }
  compositionInFlight.add(id);
  const wasOpen = compositionOpen.has(id);
  try {
    const response = await client.request({ type: "_zu/context/composition" });
    // 面板开着时中途关掉：停止拉取语义覆盖在途应答
    if (wasOpen && !compositionOpen.has(id)) return;
    if (!response.success) {
      patchComposition(id, { enabled: false });
      return;
    }
    const data = dataOf<ContextCompositionData>(response);
    // 应答是不可信输入：最小形状不对按失败处理（同 dataOf 的纪律）
    if (!data || typeof data.enabled !== "boolean" || typeof data.revision !== "number") {
      patchComposition(id, { enabled: false });
      return;
    }
    if (data.enabled !== true) {
      patchComposition(id, { enabled: false });
      return;
    }
    const current = sessionContextComposition.value[id];
    if (current?.data && data.revision < current.data.revision) return; // 旧修订丢弃
    patchComposition(id, { enabled: true, data });
  } catch {
    // 未决命令被作废/后端死：空态是诚实的结果，下一次事件或重开再拉
    if (!wasOpen || compositionOpen.has(id)) patchComposition(id, { enabled: false });
  } finally {
    compositionInFlight.delete(id);
    // 在途期间攒下的刷新：补拉一次（面板已关就不拉）
    if (compositionDirty.delete(id) && compositionOpen.has(id)) void loadContextComposition(id);
  }
}

// --- 子代理名册（_zu/subagents/*） ---------------------------------------------
//
// captain 会话里的委派运行（pi-harness/src/subagents.ts）：在飞的在管理器内存
// 里，已落盘的在全局索引里，`_zu/subagents/list` 一次给全。三个刷新源（同计划
// 的事件驱动纪律，不轮询）：会话装载时的 list；`zu.dispatch`/`zu.delivery`
// 自定义条目（后端 appendCaptainNote 经原生 entry_appended 到达，派发与落定
// 各写一条）；中止/手动派发动作完成后的重拉。
//
// 这里**没有**转录投影：名册行是直达入口，转录属于宿主开的只读页签（镜像会话面，
// Q46），页面不再单独拉一份压扁的按-runId 快照。

const SUBAGENT_ENTRY_TYPES: ReadonlySet<string> = new Set(["zu.dispatch", "zu.delivery"]);

const SUBAGENT_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "running",
  "settled",
  "failed",
  "aborted",
  "interrupted",
]);

/** 一个会话的名册投影：后端最近一次给出的运行清单 + 动作失败的安静原因 */
export interface SessionSubagents {
  runs: SubagentRun[];
  /** 最近一次 abort/dispatch 失败的原因（传输失败或后端拒受理）；成功即清 */
  error?: string;
}

/** 每个会话的名册投影，按 pi 会话 id */
export const sessionSubagents = signal<Record<string, SessionSubagents>>({});

/** 一个会话的名册；还没有任何应答时 undefined */
export function subagentsFor(id: string | null | undefined): SessionSubagents | undefined {
  return id ? sessionSubagents.value[id] : undefined;
}

/**
 * 待交付的子代理结果（结果暂存节的投影）：终态可交付（settled/failed）且主
 * 会话的模型还没读过的运行。aborted/interrupted 是 settle 永不交付的终态
 * （用户停/归档/关停都不入 pending），把它们画成「待引导」是撒谎——不选。
 */
export function subagentStagingRuns(id: string | null | undefined): SubagentRun[] {
  const record = subagentsFor(id);
  if (!record) return [];
  return record.runs.filter(
    (run) => !run.collected && (run.status === "settled" || run.status === "failed"),
  );
}

function patchSubagents(id: string, next: SessionSubagents): void {
  sessionSubagents.value = { ...sessionSubagents.value, [id]: next };
}

/**
 * 线上的运行是后端送来的不可信输入：读之前先验形状（同 todoOf 的纪律）。这个函数就
 * 是「先验形状、宁缺毋错」的守门件：身份四件套（runId/agent/task/status）缺一即
 * 丢；可选字段形状不对不带，不让组件对缺字段抛异常。
 *
 * Q45 的两把校验同属这条纪律：`execution` 世代非空串才收；`stopControl` 能力位必须
 * `{ runId, execution } 两键齐备、且 runId 与本行同指`，否则**整个字段丢掉**——半残的
 * 能力位会画出一个按下去语义不确定的钮，错位的 runId 更会把中止打向**另一条运行**，
 * 两者都是这个字段要消灭的东西，不能因为投影留了半截而复活。
 */
function subagentRunOf(raw: unknown): SubagentRun | null {
  if (!isRecord(raw)) return null;
  const runId = typeof raw.runId === "string" ? raw.runId : "";
  const agent = typeof raw.agent === "string" ? raw.agent : "";
  const task = typeof raw.task === "string" ? raw.task : "";
  if (!runId || !agent || !task) return null;
  if (typeof raw.status !== "string" || !SUBAGENT_STATUSES.has(raw.status)) return null;
  const captainId = typeof raw.captainId === "string" ? raw.captainId : "";
  const startedAt = typeof raw.startedAt === "number" && Number.isFinite(raw.startedAt) ? raw.startedAt : 0;
  const run: SubagentRun = { runId, captainId, agent, task, status: raw.status as SubagentStatus, startedAt };
  if (typeof raw.settledAt === "number" && Number.isFinite(raw.settledAt)) run.settledAt = raw.settledAt;
  for (const field of ["verdict", "output", "sessionPath"] as const) {
    const value = raw[field];
    if (typeof value === "string" && value !== "") run[field] = value;
  }
  if (raw.collected === true) run.collected = true;
  // 世代身份（Q45）：空串等价于「没带」——带上线会让 abort 的严格比对比出一个
  // 永远不匹配的期望世代，反而把可停的行锁死。
  if (typeof raw.execution === "string" && raw.execution !== "") run.execution = raw.execution;
  // 停止能力位（Q45）：两键齐备且与本行 runId 同指才收，否则整字段丢（见上方注释）。
  // 等值校验不是洁癖：abort 命令的 runId 取的是能力位里那把，错位投影会把中止打在
  // 别的运行上——正是世代身份要消灭的「停错目标」。（非串的 runId 天然不等于 runId。）
  const control = isRecord(raw.stopControl) ? raw.stopControl : null;
  if (control && control.runId === runId && typeof control.execution === "string" && control.execution !== "") {
    run.stopControl = { runId, execution: control.execution };
  }
  // per-run plan 投影（issue_19 阶段 A 数据面 / 阶段 B 消费侧）：与 todos 同一把
  // 形状门（planOf），空计划等价缺席（镜像 harness planProjectionOf 的「无条目即
  // 不带」）——页面据此降级「无 plan」状态行，不画一份 0/0 的空计划。只读投影，
  // 绝不回写子会话；旧后端缺字段时 planOf(undefined) 返回 null，如实降级不崩。
  const plan = planOf(raw.plan);
  if (plan && (plan.todos.length > 0 || plan.groups.length > 0)) run.plan = plan;
  return run;
}

function subagentRunsOf(raw: unknown): SubagentRun[] | null {
  if (!Array.isArray(raw)) return null;
  return raw.map(subagentRunOf).filter((run): run is SubagentRun => run !== null);
}

/**
 * 会话装载的名册初始（`_zu/subagents/list`）。拿不到（旧后端、subagents 面
 * 没装配）就不建投影——没有横幅就是诚实的结果；面板打开时若仍没有，画空态。
 */
async function loadSubagents(id: string): Promise<void> {
  const client = clientOf();
  // 只读镜像没有名册面（_zu/subagents/list 会被逐条回绝），预取闸先拦下
  if (!client || !views.value[id] || prefetchBlocked(id)) return;
  try {
    const response = await client.request({ type: "_zu/subagents/list" });
    if (!response.success) return;
    const runs = subagentRunsOf(dataOf<SubagentsListData>(response)?.runs);
    if (!runs) return;
    patchSubagents(id, { runs });
    syncSubagentResultsSection(id);
  } catch {
    // 未决命令被作废等：留待下一次条目信号或装载
  }
}

/** 中止/手动派发失败的原因（后端 error 原样或传输失败文案）上投影安静展示 */
function patchSubagentsError(id: string, failure: unknown): void {
  const current = sessionSubagents.value[id];
  if (current) patchSubagents(id, { ...current, error: messageOf(failure) });
}

/**
 * 结果暂存节退场的收口：投影空即退场（同队列的「空即退场」），风琴槽若正指着
 * 这一节就清 null——不然退场后 openSection 会指着一个不存在的节（幽灵开合位：
 * 下一次结果到达时它不请自来地以展开态登场）。乐观收敛与权威重拉两条路都走这里。
 */
function syncSubagentResultsSection(id: string): void {
  if (subagentStagingRuns(id).length > 0) return;
  if (composerFor(id).openSection === "subagent-results") setOpenSection(id, null);
}

/** 交付对账的重拉计时器（按会话合并：同一拍的交付事件只触发一次重拉） */
const deliveryRepullTimers = new Map<string, ReturnType<typeof setTimeout>>();

/**
 * 清掉全部重拉计时器。unbind 走这里：计时器只随绑定存在——到点的重拉
 * （loadSubagents）用的是**当时闭包里的会话 id**与**此刻绑定着的 client**，桥
 * 拆掉之后若还活着，会在后来绑上的桥上发 `_zu/subagents/list`，把新会话的
 * 应答落进旧 id 的名册投影。resetStore 经 unbind 同路，不另清一遍。
 */
function clearDeliveryRepulls(): void {
  for (const timer of deliveryRepullTimers.values()) clearTimeout(timer);
  deliveryRepullTimers.clear();
}

/**
 * 一次交付的客户端收敛：zu.subagent.completion 的 message_end 到达（handleEvent
 * 是唯一同时知道会话 id 与事件的地方），对应 runId 乐观置 collected——结果暂存
 * 卡即刻退场，转录里的 subagent 横幅接管显示。再安排一拍后的权威重拉：flush
 * 在 sendMessage 之前已把 collected 落到后端，重拉只会确认不会翻回；`dispatch
 * (wait:true)` 抢先认领的竞态也由这一拍对账收口。
 */
function markSubagentRunsDelivered(id: string, runIds: readonly string[]): void {
  const current = sessionSubagents.value[id];
  if (current) {
    const delivered = new Set(runIds);
    let changed = false;
    const runs = current.runs.map((run) => {
      if (!delivered.has(run.runId) || run.collected) return run;
      changed = true;
      return { ...run, collected: true };
    });
    if (changed) patchSubagents(id, { ...current, runs });
  }
  syncSubagentResultsSection(id);
  const existing = deliveryRepullTimers.get(id);
  if (existing) clearTimeout(existing);
  deliveryRepullTimers.set(
    id,
    setTimeout(() => {
      deliveryRepullTimers.delete(id);
      void loadSubagents(id);
    }, 0),
  );
}

/**
 * 中止请求在途的运行：会话 id → runId → 期望世代（未带世代时空串占位）。
 * 在途期间该行 Stop 禁用；解锁以权威重拉为准，UI 不提前删行（Q45）。
 */
export const subagentAbortPending = signal<Record<string, Record<string, string>>>({});

/**
 * 该行的中止请求是否还在路上（Q45）。为什么要有这道门：名册的一次刷新不是原子
 * 的——迟到或重复点击会在同一条行上打出两发 abort。第二发按能力位虽然会被后端
 * 拒掉（世代已变或已请求过停止），但界面必须**当场**就不给按：让用户看到一条拒
 * 受理的失败行，等于把「我们本可以在本地挡住」的竞态推给后端解释。
 *
 * 一行一槽：同 runId 只记最后一次期望世代（不排队、不计数）。取这个取舍是因为门的
 * 目的只是「同一行的同一目标不重发」；刷新后拿到新一代是另一个合法中止目标，不该被
 * 旧请求锁住。
 */
export function abortInFlight(sessionId: string, runId: string, execution?: string): boolean {
  return subagentAbortPending.value[sessionId]?.[runId] === (execution ?? "");
}

/**
 * 中止一个运行（`_zu/subagents/abort`）。不做乐观改状态——后端是权威，
 * 名册由 abort 之后的重拉（或随后到达的 zu.delivery 条目）更新。
 *
 * `execution` 是从该行 `stopControl` 带来的期望世代（Q45）：后端与在飞条目严格
 * 比对，不匹配就回 success:false + 原因原话（落名册的安静失败行）。**缺省时不带
 * 这个键**（照本仓库「可选就不带」的惯例，也兼容不认世代的旧后端）。带了也不
 * 假设立刻落定：abort 一个已 started 的运行，应答里的 status 仍是 running，终态
 * 要等 runner 返回才写——所以成功路径只有重拉，没有本地改状态。
 */
export async function abortSubagentRun(id: string, runId: string, execution?: string): Promise<boolean> {
  const client = clientOf();
  if (!client || boundId.value !== id) return false;
  if (abortInFlight(id, runId, execution)) return false;
  const key = execution ?? "";
  subagentAbortPending.value = {
    ...subagentAbortPending.value,
    [id]: { ...subagentAbortPending.value[id], [runId]: key },
  };
  try {
    const reply = await client.request({ type: "_zu/subagents/abort", runId, ...(execution ? { execution } : {}) });
    if (!reply.success) {
      patchSubagentsError(id, (reply as { error?: unknown }).error ?? "abort failed");
      return false;
    }
    await loadSubagents(id);
    return true;
  } catch (failure) {
    patchSubagentsError(id, failure);
    return false;
  } finally {
    // 摘除在途位：解锁时机是「这次请求有了结论」，行的画法仍由权威重拉决定。
    // （finally 里不写 return：那会顶掉 try 的返回值。一行一个槽：同 runId 的新
    // 一代覆盖旧记录，因为新一代本身就是合法的新一轮中止目标。）
    const perSession = subagentAbortPending.value[id];
    if (perSession) {
      const { [runId]: _settled, ...rest } = perSession;
      subagentAbortPending.value = { ...subagentAbortPending.value, [id]: rest };
    }
  }
}

/**
 * 手动派发（`_zu/subagents/dispatch`，不带 wait）：与模型的 dispatch 工具走
 * 同一个管理器，四个并发槽与 FIFO 队列同一套。成功后重拉一次名册让面板立即
 * 有行——随后到达的 zu.dispatch 条目会再刷新一次，等值守卫在视图侧。
 *
 * `override` 是这一次运行的模型 / 思考档位（委派面板的两个下拉）：优先级
 * 本次 > 本对话 override > 代理定义 > captain 默认。空串不带键（随既有口径）。
 * 这里不走 `_zu/loadout/set` 的本对话 override——那条命令在首条消息发出后
 * 整条被拒，而手动委派恰恰发生在此后的会话里。
 */
export async function dispatchSubagentRun(
  id: string,
  agent: string,
  task: string,
  override: { model?: string; thinking?: string } = {},
): Promise<boolean> {
  const client = clientOf();
  if (!client || boundId.value !== id) return false;
  const agentName = agent.trim();
  const taskText = task.trim();
  if (!agentName || !taskText) return false;
  const model = override.model?.trim() ?? "";
  const thinking = override.thinking?.trim() ?? "";
  try {
    const reply = await client.request({
      type: "_zu/subagents/dispatch",
      agent: agentName,
      task: taskText,
      ...(model ? { model } : {}),
      ...(thinking ? { thinking } : {}),
    });
    if (!reply.success) {
      patchSubagentsError(id, (reply as { error?: unknown }).error ?? "dispatch failed");
      return false;
    }
    await loadSubagents(id);
    return true;
  } catch (failure) {
    patchSubagentsError(id, failure);
    return false;
  }
}

/** 一个会话的投影（差异见 README） */
export type SessionView = {
  id: string;
  path: string;
  /** 会话工作目录：快照 get_state 的 cwd（ZuSessionState），拿到快照前为空串 */
  cwd: string;
  /**
   * 只读形态：快照 get_state 的 readOnly === true（ZuSessionState；子代理的
   * 只读镜像通道恒带，真实会话不带），拿到快照前为 false。这是页面侧唯一的
   * 只读判据——输入面退场、自动预取闸、不写标题都读它；页面不解析 sessionId、
   * 不看地址形状（「桥才是地址」的延伸）。它不是桥的属性：宿主不知道后端
   * 给谁开了镜像面，后端才知道。一座桥一个结论（附着时定，不中途翻转）
   */
  readOnly: boolean;
  name: string;
  /** 转录（transcript.ts）：列表的行 */
  transcript: TranscriptState;
  streaming: boolean;
  /** 压缩进行中（compaction_start 置位；compaction_end 或 compaction 条目
   * 到达清——boundary-draft 路径不发 end，双清幂等；快照 get_state 的
   * isCompacting 种初值，重载途中也在压缩时页脚照样有进行中态） */
  compacting: boolean;
  interrupted: boolean;
  loaded: boolean;
  /** 快照在途：画加载面，不画空会话 */
  loading: boolean;
  /** 会话运行的模型（get_state / set_model 的 Model 折叠） */
  model?: SessionModelInfo;
  /** pi 的思考档位；off 表示模型不思考 */
  thinkingLevel?: SessionThinkingLevel;
  /** 配置选择器（本线路只产 thought_level 一项，get_available_thinking_levels 合成） */
  configOptions: readonly SessionConfigOption[];
  /** 斜杠命令（get_commands 的应答） */
  commands: RpcSlashCommand[];
  /** 待答的结构化提问（zu.ask 公告 / _zu/ask/pending 种卡），按 toolCallId 去重 */
  pendingAsks: readonly PendingAsk[];
  /** 排在运行中一轮后面的条数（queue_update） */
  queued: number;
  sessionState: "starting" | "ready" | "streaming" | "waiting_user" | "interrupted" | "dead";
  error?: string;
  /**
   * type 为 "custom" 的会话条目，原样保留、按当前分支的顺序。扩展的持久载荷
   * （例如 A2UI 声明式界面消息）落在这里；读它用 customEntries(id, customType?)。
   */
  customEntries: CustomEntry[];
  // --- 新字段（README 有说明）---
  /** set_editor_text 带来的 composer 预填文本：一次性信箱——composer 取走即清
   * （takeEditorText），所以它只表示「有待应用的预填」，不留历史值 */
  editorText?: string;
  /** setStatus 请求的状态文字，按 statusKey */
  status: Record<string, string | undefined>;
  /** setWidget 请求的工作指示，按 widgetKey */
  widgets: Record<string, { lines: string[] | undefined; placement?: "aboveEditor" | "belowEditor" }>;
};

// --- signals ----------------------------------------------------------------

/** 每个 sheet 一座桥：绑定中的会话 id */
export const boundId = signal<string | null>(null);
/** 连接桥本身失败的原因（不在 Qt 宿主里等） */
export const bridgeError = signal<string | null>(null);
/** 每个会话的投影，按 pi 会话 id */
export const views = signal<Record<string, SessionView>>({});

/** 一个会话的用量投影：最近一次 message_update 线上的用量（pi-ai Usage 原样）
 *  与 harness 单一测量源送来的同口径上下文测量（contextUsage，app 只画不算） */
export interface SessionUsageState {
  usage: PiUsage | null;
  contextUsage?: SessionContextUsage;
}

/**
 * 用量专线，按会话 id。流式期间 message_update 的高频 usage patch 走这里而
 * 不进 views——views 的订阅面（整棵对话树）不随 token 读数抖动，读用量的
 * 界面（composer 页脚的触发器小环、气泡头条行）自己订阅这条线，patch 只重渲染它们。
 */
export const sessionUsage = signal<Record<string, SessionUsageState>>({});

/** 一个会话的用量投影；没有读数给空态（不写回，读侧免判空） */
export function usageFor(id: string | null | undefined): SessionUsageState {
  return (id ? sessionUsage.value[id] : undefined) ?? { usage: null };
}

function patchUsage(id: string, patch: Partial<SessionUsageState>): void {
  const current = sessionUsage.value[id] ?? { usage: null };
  sessionUsage.value = { ...sessionUsage.value, [id]: { ...current, ...patch } };
}
/** 外壳主题是否为深色：绑定时取桥的 dark，onDarkChanged 跟随切换 */
export const dark = signal<boolean>(false);

/**
 * 只读页的自动预取闸（A.3）：读视图的 readOnly（快照 get_state 的事实，见
 * SessionView.readOnly）。会话是子代理只读镜像时，除 get_state/get_entries
 * （转录的来源）外一律不发自动请求：镜像对写面与其他命令逐条回
 * 「read-only subagent session」，发了只是白往返、还把失败落进投影。档位/模型
 * 目录、斜杠命令、待答提问、计划、名册都是「主会话才有的上下文」，镜像没有
 * 这些面。快照落定前 readOnly 未知（false）：绑定时的模型目录预取会照发，
 * 应答落定后发现只读的，结果不落投影（见 loadSessionModels）
 */
function prefetchBlocked(id: string): boolean {
  return views.value[id]?.readOnly === true;
}

/**
 * 当前绑定会话是否只读：视图 readOnly 的派生投影（界面读它分流输入面、
 * 名册的派发面、初始化 loadout 的编辑面）。事实源只有一处——快照 get_state
 * 落下的 SessionView.readOnly；没有绑定（boundId 为空）就没有形态可判
 */
export const sessionReadOnly = computed<boolean>(() => {
  const id = boundId.value;
  return id ? views.value[id]?.readOnly === true : false;
});
/** 模型选择器的加载状态与数据，按会话 id */
export const sessionModels = signal<Record<string, SessionModelsState>>({});
/** 等待用户应答的界面请求，按请求 id */
export const pendingUi = signal<Record<string, PendingUiRequest>>({});
/** 扩展事件流：未知 method 的界面请求与未知 type 的行都进这里（按序保留） */
export const extensionEvents = signal<ExtensionEvent[]>([]);
/**
 * 当前绑定会话的装载播报（协议 §4.2：channel.state loading 的 data.boot，经桥
 * onBootProgress 转发）。
 * **只累积本次绑定期间活到的阶段**：绑定时清零，且订阅不回放频道的现值——
 * data.boot 是保留值（上次装载的阶段跨重连可读），热重开时回放它会把「恢复
 * 历史」画成「重新装载」（用户视角的事实错误：技能/上下文早已是对话的一
 * 部分）。加载屏（HistoryLoading）据此画播报清单；无活阶段时再由 bootFacts
 * 是否存在分两态：有事实 = 热重开（画「恢复中」），无事实 = 从没装载过
 *（新建会话/绑定前首帧，画「加载中」）——「恢复」不得用在无历史可恢复处。
 * 唤醒重附着（runtime 休眠后重装）的阶段是活到达的，照收照画——那是真的
 * 在装载；后端退出 / open 失败时同步清零（handleBackendExited /
 * handleOpenFailed；重试会重播）。首个「正在启动」是页面在绑定后合成的
 * （频道还没开也没报过状态，见 bridge/host.ts）。
 */
export const bootPhases = signal<BootState[]>([]);

/**
 * 最近一次装载的事实（转录开头装载块的数据源）：
 * 订阅即得频道 data.boot 的现值（含上一轮装载的保留值，晚连不丢），之后每次
 * 状态报告重报；**绑定时不清、不在场不清**——它描述的是「本会话装载了什么」，
 * 跨页签切换/后端退出保留最后已知清单是正确语义（与播报的分野见 bootPhases）。
 * 按阶段去重后追加（每阶段只留最新一份，上限即阶段种数）：消费者只取
 * findLast，重复堆积没有对应语义；页签级多次重连不再无界增长（评审 nit）。
 */
export const bootFacts = signal<BootState[]>([]);

/** 扩展事件环的上限：保留最近 N 条（评审 nit 6），防长寿命 sheet 无界增长 */
const EXTENSION_EVENTS_CAP = 500;

/** 绑定中的会话 id 下的视图；界面组件请用 viewFor（boundId 只是键的来源） */
export function viewFor(id: string | null | undefined): SessionView | undefined {
  return id ? views.value[id] : undefined;
}

/** 每个会话的暂存队列（运行中发送三态的客户端侧），按会话 id */
export const staging = signal<Record<string, StagingState>>({});

const BLANK_STAGING: StagingState = { entries: [], paused: false };

/** 一个会话的暂存状态；没有则给空态（不写回，读侧免判空） */
export function stagingFor(id: string | null | undefined): StagingState {
  return (id ? staging.value[id] : undefined) ?? BLANK_STAGING;
}

function patchStaging(id: string, patch: Partial<StagingState>): void {
  const current = staging.value[id] ?? BLANK_STAGING;
  staging.value = { ...staging.value, [id]: { ...current, ...patch } };
}

function setStagingEntries(id: string, entries: StagingEntry[]): void {
  // 暂存不再是折叠节（W6 staging）：条目增删不牵动任何开合位
  patchStaging(id, { entries });
}

/**
 * 重建在途计数（按会话）：rebuild 逐条重放会连发多次 queue_update（clearQueue
 * 的空表、每条 steer 的中间表），其间若照常对账，已确认的引导条目会被中间表
 * 误判成「已注入」而退休。在途期间 reconcileSteer 放行，待 rebuild 应答用
 * data.steering 一次性对齐后再清。用计数而非布尔：连续删除会叠发多次 rebuild，
 * 任一在途都要守住对账，最后一次应答才对齐。
 */
const rebuilding = new Map<string, number>();

/**
 * 打断在途计数（按会话，与 rebuilding 同款纪律）：`_zu/interrupt` 发出前置位，
 * 应答（后端 restore 完成后才回）/失败后归零。在途期间：
 * - reconcileSteer 对 queue_update 只补确认、不退休——park 的 clearQueue 会发
 *   queue_update{[],[]}，照常对账会把 steerAck 条目误判已注入退休、quotes 误记
 *   已发送（静默丢暂存）；打断轮里真正注入的引导由用户消息 message_start 退休
 *   （retireInjectedSteerMessage），其余由应答带的 restore 后终表一次性对账。
 * - agent_settled（打断轮自己的落定）不立即 autoDeliver，只记投递意向——批量投递
 *   必须等 restore 完成（应答到达），否则投递的 follow_up 会被 restore 的
 *   clearQueue 清掉。用计数而非布尔：嵌套打断（打断中再打断）任一在途都要守住。
 * - prompts 记打断消息自身的线上文本：它的 user message_start 要认领跳过，不能
 *   顶替同文的停靠引导退休。
 */
const interrupting = new Map<string, { count: number; deliver: boolean; prompts: string[] }>();

/** 叠发 rebuild 链的累积态：失败 rollback 并集（按 id）＋末次结果（成功 steering/失败标记）。 */
const rebuildChain = new Map<
  string,
  { rollback: Map<string, StagingEntry>; failed: boolean; steering: readonly string[] | undefined }
>();

/**
 * 取走 set_editor_text 的预填（读即清）。它是命令——「此刻替换编辑框内容」，
 * 不是状态：每到达一次就该应用一次，应用完不该再被贴回来（组件重挂、切走
 * 再切回都不该重现过期的预填）。返回 undefined 表示没有待应用的预填；空串
 * 是合法的命令（清空编辑框）。
 */
export function takeEditorText(id: string): string | undefined {
  const text = views.value[id]?.editorText;
  if (text !== undefined) patchView(id, { editorText: undefined });
  return text;
}

// --- 绑定 -------------------------------------------------------------------

interface Binding {
  bridge: SessionBridge;
  client: RpcClient;
  id: string;
  unsubscribe: () => void;
}

let binding: Binding | null = null;
let optimisticSeq = 0;

// 页面状态（宿主 SheetBridge.pageState）：已经还原过的会话（每页每会话只还原一次——
// 重绑/重试不重放，免得把恢复出来的行加两遍）与待快照落定后补挂的失败态（值 =
// 错误文案，空串 = 只有失败行没有文案）；落盘去抖的计时器（unbind 时清掉）
const hydratedPageStates = new Set<string>();
const restoredFailures = new Map<string, string>();
let pageStateTimer: ReturnType<typeof setTimeout> | null = null;

function blankView(id: string): SessionView {
  return {
    id,
    path: "",
    // cwd / readOnly 是快照 get_state 的事实：拿到快照前空串 / false
    cwd: "",
    readOnly: false,
    name: "",
    transcript: emptyTranscript(),
    streaming: false,
    compacting: false,
    interrupted: false,
    loaded: false,
    loading: false,
    configOptions: [],
    commands: [],
    pendingAsks: [],
    queued: 0,
    sessionState: "starting",
    status: {},
    widgets: {},
    customEntries: [],
  };
}

function patchView(id: string, patch: Partial<SessionView>): void {
  const current = views.value[id] ?? blankView(id);
  views.value = { ...views.value, [id]: { ...current, ...patch } };
}

function patchTranscript(id: string, reduce: (state: TranscriptState) => TranscriptState): void {
  const current = views.value[id];
  if (!current) return;
  const transcript = reduce(current.transcript);
  if (transcript !== current.transcript) patchView(id, { transcript });
}

/** 连接桥并绑定（页面挂载时调用一次）：Qt 宿主里经 @steer/plugin-shell
 * 取频道、@steer/web-sdk 取信纸桥（bridge/host.ts 的连接器，attach 后
 * establish 让后端重放在途一轮）；开发构建且不在宿主里时走开发夹具（dev.ts
 * 整棵只在 DEV 分支动态 import，生产构建摇掉）；其余维持原路径——不在 Qt
 * 宿主里时连接器异步 reject（web-sdk 注入的通道脚本加载失败），bridgeError 由
 * 那个异步失败来报（同步检查会过早覆盖 bridgeError，bridge-error 的断言依赖
 * 这个时序）。
 * 降级策略 transport-missing（web-sdk，§7.3）：仅 transport 缺失时降假桥，
 * 真实连接失败原样上报——与 codespace 的 dev-connect-failure 各保现状。 */
/** StrictMode 下 useBindOnce 的 effect 双跑会并发调两次：in-flight 门让并发
 * 调用共享同一次绑定（快照两连发与 open 只走一遍，dev 夹具 stderr 不再两份） */
let bindInFlight: Promise<void> | null = null;

export function bindBridgeFromHost(): Promise<void> {
  bindInFlight ??= doBindBridgeFromHost().finally(() => {
    bindInFlight = null;
  });
  return bindInFlight;
}

async function doBindBridgeFromHost(): Promise<void> {
  try {
    const bridge = await connectWithDevFallback<SessionBridge>(
      connectHostBridge,
      // DEV 才有夹具（动态 import 整棵在生产构建摇掉）；null = 生产无降级，
      // transport 缺失时连接器异步 reject，维持原错误时序
      import.meta.env.DEV
        ? async () => (await import("../bridge/dev")).connectDevBridge()
        : null,
      "transport-missing",
    );
    bindBridge(bridge);
    bridgeError.value = null;
  } catch (failure) {
    bridgeError.value = failure instanceof Error ? failure.message : String(failure);
  }
}

/**
 * 重试一个会话：已有绑定时在**现有连接**上重取快照（重走 loadSnapshot 的
 * get_state + get_entries）——通道是好的，坏的只是快照；没有绑定才去连桥
 * （bindBridgeFromHost）。旧骨架的「重试」直接重连通道，语义不对。
 */
export async function retrySession(id: string): Promise<void> {
  if (binding && binding.id === id) {
    // 失败的消息行还在（乐观行没被后端认领）：重试 = 按原文重发它们（撤下失败
    // 行与错误，重走发送道）——这是 prompt 失败后「重试」的语义
    if (resendFailedRows(id)) return;
    // 重试即清中断位：再失败会由失败路径重新置上
    patchView(id, { loading: true, error: undefined, interrupted: false, sessionState: "starting" });
    await loadSnapshot(id, binding.client);
    return;
  }
  await bindBridgeFromHost();
}

/**
 * 重发失败的消息行（prompt 失败留下的 pending: 乐观用户行）：撤下这些行与错误/
 * 中断位，按原文重走发送道——图片原样，批注从行上冻结的 quotes（text + comment）
 * 还原（无锚点，不进「已发送」灰标）。没有失败行返回 false（retrySession 落回
 * 「重取快照」的既有语义）。
 */
function resendFailedRows(id: string): boolean {
  const current = views.value[id];
  // 只在「真失败态」重发：快照已落定 + 有错误文案 + 不在流式。
  // - 快照没落定（loaded 为假）时「重试」该走重取快照（失败面是快照错误，不是消息行）
  // - 流式中 / queued 行是在途、已受理的投递，重发会把已发出去的消息再发一遍
  // - 别的错误（后端退出、abort 失败）不归「失败的消息行」语义
  if (!current || !current.loaded || !current.error || current.streaming) return false;
  // 失败态里的 pending 行都算（含 queued：流式中打断失败留下的行 — 打断 RPC
  // 失败时那一轮已被判失败，这条 queued 行同样是没送达的失败消息）
  const failed = current.transcript.entries.filter(
    (row): row is UserEntry => row.kind === "user" && isPendingId(row.id),
  );
  if (failed.length === 0) return false;
  batch(() => {
    patchTranscript(id, (state) => ({
      ...state,
      entries: state.entries.filter((row) => !(row.kind === "user" && isPendingId(row.id))),
    }));
    patchView(id, { error: undefined, interrupted: false, sessionState: "ready" });
  });
  for (const row of failed) {
    const quotes: SelectionCommentItem[] = (row.quotes ?? []).map((quote, index) => ({
      id: `resend:${row.id}:${index}`,
      messageId: "",
      text: quote.text,
      ...(quote.comment ? { comment: quote.comment } : {}),
    }));
    // skill 调用行：text 只存参数，命令形是 /skill:<name> <args>（逆运算在 contracts）
    const text = row.invocation ? skillCommandText(row.invocation) : row.text;
    turnCommand("prompt", text, row.images ?? [], quotes);
  }
  return true;
}

/** 绑定一座桥：接上信号，按启动顺序取快照（get_state + get_entries） */
export function bindBridge(bridge: SessionBridge): void {
  unbind();
  // 会话身份 = 频道地址（桥即地址）：绑定桥的 sessionId 即视图的键
  const id = bridge.sessionId;
  boundId.value = id;
  // 播报清零先于订阅：播报只画本次绑定的活阶段（频道的保留现值回放归横幅
  // 事实，见 bootFacts 的订阅——它不消费清零，也不参与清零次序）
  bootPhases.value = [];
  if (!views.value[id]) views.value = { ...views.value, [id]: blankView(id) };
  // cwd / readOnly 随绑定归零：它们是本次快照的事实，不沿上一座桥的旧值
  patchView(id, { cwd: "", readOnly: false, loading: true, sessionState: "starting" });
  // 页面状态（宿主 SheetBridge.pageState）：页面被卸载（隐藏即卸载）或重载后接着
  // 用的东西——composer 未完成的输入与失败的消息行。composer/批注直接写回 store；
  // 失败行先落转录（mergeSnapshot 会把快照覆盖不了的实时行带回来），错误文案等
  // 快照落定再挂（applyRestoredFailure）
  if (!hydratedPageStates.has(id)) {
    hydratedPageStates.add(id);
    const restored = hydratePageState(id, bridge.loadPageState());
    if (restored) {
      patchTranscript(id, (state) => ({ ...state, entries: [...state.entries, ...restored.rows] }));
      restoredFailures.set(id, restored.error ?? "");
    }
  }
  const client = new RpcClient(
    { send: (line) => bridge.send(line) },
    {
      onEvent: (event) => batch(() => handleEvent(id, event)),
      onUiRequest: (request) => batch(() => handleUiRequest(id, request)),
    },
  );
  const unsubs = [
    bridge.onLine((line) => batch(() => client.handleLine(line))),
    bridge.onBackendExited((exitCode) => batch(() => handleBackendExited(id, exitCode, client))),
    bridge.onOpenFailed((reason) => batch(() => handleOpenFailed(id, reason, client))),
    bridge.onPendingDropped(() => batch(() => handlePendingDropped(id, client))),
    // 装载播报（活流，不含订阅现值——见 onBootProgress 的注释）：按到达顺序
    // 累积；首个 starting 是桥在订阅时合成的（频道还没开）。加载屏读 bootPhases
    // 画播报清单；唤醒重附着的阶段是活到达的，照收照画。后端退出 / open
    // 失败的清零在 handleBackendExited / handleOpenFailed（桥不再发 null）
    bridge.onBootProgress((state) => {
      bootPhases.value = [...bootPhases.value, state];
      // 初始化 loadout 的拉取时机之一（issue_21）：resources 到达（六面目录
      // 就绪）即拉——编辑面板在播报清单旁候着。拉不到不建投影，诚实缺面板
      if (state.phase === "resources") void loadSessionLoadout(id);
    }),
    // 装载事实（订阅即得现值 + 之后每次状态报告重报，不在场不清）：横幅明细
    // 的数据源，跨重连保留最后已知清单；按阶段去重（每阶段最新一份，见
    // bootFacts 注释）
    bridge.onBootFacts((state) => {
      bootFacts.value = [...bootFacts.value.filter((phase) => phase.phase !== state.phase), state];
    }),
    // 外壳主题跟随信纸桥：绑定即初值，切换信号驱动（不读 prefers-color-scheme）
    bridge.onDarkChanged((value) => (dark.value = value)),
    // ask 跳转（issue_14）：宿主聚焦本页后递 steer.jumpToPending 通知 → 本地
    // 跳转意图（AskCard 滚动 + flash）。通知是事件不是属性：页面不在时宿主
    // 攒着、attach 时补投，到达即跳，没有「绑定现值作基准」一说
    bridge.onAskJump(() => requestAskJump()),
    // 系统通知内联回复（宿主系统通知里敲的回复文本，经 steer.notificationReply
    // 递回来源页）：当作当前会话的用户消息发送（与 composer 同一路 send →
    // prompt；待答 ask 按「用户敲下一条消息」语义 supersede 结算）。只读镜像页
    // 忽略；空/纯空白文本忽略
    bridge.onNotificationReply((text) => {
      if (views.value[id]?.readOnly) return;
      const t = text.trim();
      if (t === "") return;
      send(t);
    }),
    // 会话名上报给宿主（页签句柄）：快照的 sessionName 与扩展 setTitle 都落
    // view.name，这里跟着报；空名不报（写侧语义：空值维持上一值）。
    // 等值守卫：views 是粗粒度 signal，流式期间每个事件都触发 effect 重跑，
    // 同名不重报——信纸桥属性写入每条一次 IPC，省掉无谓的往返
    (() => {
      let lastReported: string | undefined;
      return effect(() => {
        const view = views.value[id];
        // 只读页不写标题：页签名归宿主的描述符（开页签时已按任务文本给）。
        // 镜像的 get_state 只回事实字段，本来也拿不到 sessionName——这道闸把
        // 「拿不到」变成「不发」，不依赖后端少给一个字段。readOnly 与 name 同在
        // 一份快照里落视图：effect 重跑时两者同时可见，不会抢在只读位之前写
        if (view?.readOnly) return;
        const name = view?.name;
        if (name && name !== lastReported) {
          lastReported = name;
          bridge.reportTitle(name);
        }
      });
    })(),
  ];
  // 页面状态落盘：composer/批注变即写（小文档、一次属性写，不设去抖窗口——页面
  // 随时可能被卸载（隐藏即卸载），窗口里的字就丢了）；视图侧（失败行与错误文案）
  // 随流式 token 动，去抖 200ms 再写。只在真变了才写（串行化后比对）。
  // 带图片附件 / 失败行图片时文档可达数 MB（base64）：这类大文档每键过一次 IPC
  // 太贵，也走 200ms 去抖（阈值 64 KiB）
  (() => {
    let last = "";
    const write = () => {
      if (pageStateTimer !== null) {
        clearTimeout(pageStateTimer);
        pageStateTimer = null;
      }
      const next = untracked(() => pageStateSnapshot(id));
      if (next === last) return;
      last = next;
      bridge.savePageState(next);
    };
    const schedule = () => {
      if (pageStateTimer === null) pageStateTimer = setTimeout(write, 200);
    };
    unsubs.push(
      effect(() => {
        void composers.value[id];
        void selectionComments.value[id];
        const next = untracked(() => pageStateSnapshot(id));
        if (next === last) return;
        if (next.length > 64 * 1024) {
          schedule();
          return;
        }
        if (pageStateTimer !== null) {
          clearTimeout(pageStateTimer);
          pageStateTimer = null;
        }
        last = next;
        bridge.savePageState(next);
      }),
    );
    unsubs.push(
      effect(() => {
        void views.value[id];
        schedule();
      }),
    );
  })();
  dark.value = bridge.dark;
  binding = { bridge, client, id, unsubscribe: () => unsubs.forEach((off) => off()) };
  // 模型目录**排最前**（预取提前到绑定，原在 composer 挂载时问，而挂载以快照
  // 落定为前提）：attach 完成后应答按发送序回来——目录先落 store，get_state/
  // get_entries 才翻转 loaded 挂载 composer，首点模型 picker 时目录必然已在，
  // 没有可见目录还没应用的缝（大目录在慢渲染器里 parse 的那几十毫秒恰好就是
  // 「首点迟钝」的体感来源）。空列表不缓存的规则不变；composer 挂载时的预取
  // 保留（共享在途，不重复发）
  void loadSessionModels(id);
  void loadSnapshot(id, client);
}

/** 页面状态快照（store/page-state.ts 的 serializePageState 的原料）：composer 未
 * 完成的输入 + 批注作用域 + 转录里还没被后端认领的乐观用户行（失败的消息行）+
 * 视图错误文案 */
function pageStateSnapshot(id: string): string {
  const view = views.value[id];
  // 失败行只在真失败态（中断位）才落：流式期间的 in-flight 乐观行不是失败
  //（重载时后端可能已受理并落盘——带回去会与快照条目重复，还会让后续同文消息被
  // stale pending 行认领）。queued 行不排除：失败态里的 queued 行是打断失败等
  // 路径留下的、同样没送达的消息（打断 RPC 失败那一轮已被判失败）
  const failedMode = view !== undefined && view.interrupted === true;
  const failedRows =
    view && failedMode
      ? view.transcript.entries.filter(
          (row): row is UserEntry => row.kind === "user" && isPendingId(row.id),
        )
      : [];
  return serializePageState({
    composer: composerFor(id),
    quotes: selectionCommentsFor(id),
    failedRows,
    ...(view?.error ? { error: view.error } : {}),
  });
}

/** 页面状态恢复的失败态（loadSnapshot 落定后调用）：把失败行的错误与中断位挂回
 *（与失败当时同形：错误行 + 重试）；先把「后端其实已受理」的恢复行按同文对掉。
 * 快照没成（未 loaded）时不消耗——等下一次快照落定时再挂（快照失败面由
 * loadSnapshot 的失败分支给出，不叠）。流式中 / 无错误文案时不挂断态。 */
function applyRestoredFailure(id: string): void {
  if (!restoredFailures.has(id)) return;
  const current = views.value[id];
  if (!current || !current.loaded) return;
  const restoreError = restoredFailures.get(id) ?? "";
  restoredFailures.delete(id);
  const restoredRows = current.transcript.entries.filter(
    (row): row is UserEntry => row.kind === "user" && row.id.startsWith(RESTORED_ROW_PREFIX),
  );
  if (restoredRows.length > 0) {
    // 同文而已落盘的（非 pending）用户行存在 → 那条消息后端已受理：恢复行撤掉，
    // 不两条并存、也不让它被后续同文消息认领
    const confirmed = new Set(
      current.transcript.entries
        .filter((row): row is UserEntry => row.kind === "user" && !isPendingId(row.id))
        .map((row) => row.text),
    );
    const stale = restoredRows.filter((row) => confirmed.has(row.text));
    if (stale.length > 0) {
      const drop = new Set(stale.map((row) => row.id));
      patchTranscript(id, (state) => ({
        ...state,
        entries: state.entries.filter((row) => !drop.has(row.id)),
      }));
    }
    if (stale.length === restoredRows.length) return; // 全部已受理：失败态也就没了
  }
  if (!restoreError || current.streaming) return;
  patchView(id, { interrupted: true, error: restoreError, sessionState: "interrupted" });
}

export function unbind(): void {
  // 换绑/卸载时撤掉旧会话的界面请求：计时器清掉（到点不该再扰动新绑定的状态），
  // 挂起的等待面一并撤下——旧桥已断，这些请求再也应答不了；后端在重新 open 时
  // 会重发（与 handleBackendExited 同一语义）
  const previous = binding;
  if (pageStateTimer !== null) {
    clearTimeout(pageStateTimer);
    pageStateTimer = null;
  }
  clearAllUiRequestTimers();
  clearDeliveryRepulls();
  if (previous) dropPendingUi(previous.id);
  previous?.unsubscribe();
  // composer 的纯 UI 态（开合/排队发送）随桥撤下；草稿/附件/节草稿有意保留
  // （跨重载存活是好事——队列是投递承诺，草稿是用户未完成的输入，语义不同）
  if (previous) unbindComposerUi(previous.id);
  // 暂存是客户端侧状态，随桥断开撤下（重载后不复活，与 Zed 的队列同语义）。
  if (previous && staging.value[previous.id]) {
    const next = { ...staging.value };
    delete next[previous.id];
    staging.value = next;
  }
  if (previous) {
    rebuilding.delete(previous.id);
    rebuildChain.delete(previous.id);
    interrupting.delete(previous.id);
    // 组成面板的打开位随桥撤下：旧会话不再做事件驱动刷新
    compositionOpen.delete(previous.id);
  }
  binding = null;
  // loadout 明细的视图开合态也是会话内的内存态：桥拆下就回默认口径（编辑态
  // 全展开/定稿态全折叠），不让旧桥的显式开合追着同一 sessionId 进入新连接；
  // 同时作废在途的 loadout 拉取代次（旧桥的应答再也不能落投影）
  resetLoadoutViewState();
  resetLoadoutRequests();
}


/** 绑定中的 RpcClient（loadout 等邻接 store 模块也走这条道发命令） */
export function clientOf(): RpcClient | null {
  return binding?.client ?? null;
}

/**
 * 快照命令的超时。loadSnapshot 原本只依赖桥的三个失败信号：后端活着但
 * get_state/get_entries 不回应答时，页面会永久停在加载态、连重试入口都没有
 * （session-error 面画不出来）。给这两条命令加页面侧超时：到点按快照失败
 * 处理（interrupted + error，retrySession 在现有连接上重发）。数值取 15 秒——
 * 快照只受本地磁盘与会话重建约束，正常毫秒级；宽裕到慢机器也不误伤，
 * 又不至于让用户干等。
 */
const SNAPSHOT_TIMEOUT_MS = 15_000;

/** 快照命令的 id 自己铸：到点要经 client.expire(id) 把未决条目摘掉，
 * 不能让它一直占着 pending 表（晚到的应答因找不到条目被忽略） */
let snapshotSeq = 0;

/** client.request 没有超时参数，用 Promise.race 兜：到点按失败结算，并把
 * 未决条目从 client 的表里摘掉。真正的应答晚到也无害——孤儿 promise 只是
 * 被闲置，后端退出时由 failPending 收场。 */
function withSnapshotTimeout(client: RpcClient, command: RpcCommand): Promise<RpcResponse> {
  const id = `snapshot:${command.type}:${++snapshotSeq}`;
  const promise = client.request({ ...command, id });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<RpcResponse>((_, reject) => {
    timer = setTimeout(() => {
      client.expire(id);
      reject(new Error(`${command.type} ${Math.round(SNAPSHOT_TIMEOUT_MS / 1000)} 秒无应答`));
    }, SNAPSHOT_TIMEOUT_MS);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

/** 启动顺序（protocol.md §5）：先 get_state 与 get_entries 取快照，之后靠增量 */
async function loadSnapshot(id: string, client: RpcClient): Promise<void> {
  const [stateResult, entriesResult] = await Promise.allSettled([
    withSnapshotTimeout(client, { type: "get_state" }),
    withSnapshotTimeout(client, { type: "get_entries" }),
  ]);
  batch(() => {
    let failure: string | null = null;
    // get_state 的应答可用才去拉档位列表（它的现值取自快照）
    let stateUsable = false;
    if (stateResult.status === "fulfilled") {
      const stateFailure = applySessionState(id, stateResult.value);
      stateUsable = stateFailure === null;
      failure ??= stateFailure;
    } else failure = messageOf(stateResult.reason);
    if (entriesResult.status === "fulfilled") failure ??= applyEntries(id, entriesResult.value);
    else failure ??= messageOf(entriesResult.reason);
    const current = views.value[id];
    if (!current) return;
    if (failure && !current.loaded) {
      // 快照失败：会话从未投影出来，错误留给重试（重发命令即可）
      patchView(id, { loading: false, error: failure, sessionState: "interrupted" });
      return;
    }
    patchView(id, {
      loading: false,
      loaded: true,
      // 快照到手即会话活着（retrySession 的重取与首载同路）：中断位清掉
      interrupted: false,
      ...(failure ? { error: failure } : {}),
      sessionState: current.streaming
        ? "streaming"
        : waitingUser(id)
          ? "waiting_user"
          : "ready",
    });
    // 斜杠命令清单与 get_state 无依赖，快照落定（loaded 置位）即拉；
    // 拿不到不影响对话，slash 补全按空清单渲染
    void loadCommands(id);
    // 重启后仍待答的提问不在常规快照行里，靠信箱扫描找回（Q35）
    void loadPendingAsks(id);
    // 计划的初始装载：enabled 定值之前横幅不画，面板打开也只在有投影后画内容
    void loadPlan(id);
    // 名册的初始装载：横幅有运行才画，面板打开也只在有投影后画内容
    void loadSubagents(id);
    // 后台任务清单的初始装载：转录里的后台命令行从这里取状态
    void loadSessionTasks(id);
    // 初始化 loadout 的另一拉取时机（issue_21）：open 的快照落定即拉——
    // boot 播报缺席（快路径 attach）时面板仍有着落
    void loadSessionLoadout(id);
    if (stateUsable) void loadThinkingLevels(id);
    // 页面状态恢复的失败态（失败行 + 错误）在快照落定后挂回——放这里而不是
    // bindBridge 的 .then：重试（retrySession）走的也是 loadSnapshot
    applyRestoredFailure(id);
  });
}

/**
 * 应答里的 data 是后端送来的不可信输入：读之前先验形状。形状不对按失败处理，
 * 走的也是 success:false 那条路——不让页面抛未捕获异常（自检的「页面控制台
 * 无错误」判据抓到过：测试桩对一切命令回 data:{stub:true}，get_entries 的
 * entries.map 当场崩）。
 */
function dataOf<T>(response: RpcResponse): T | null {
  const data = (response as { data?: unknown }).data;
  return typeof data === "object" && data !== null ? (data as T) : null;
}

/** 快照的 get_state；返回失败原因，形状正确则为 null */
function applySessionState(id: string, response: RpcResponse): string | null {
  if (!response.success) return null;
  const state = dataOf<ZuSessionState>(response);
  if (!state) return "get_state 的应答形状不对（缺 data）";
  patchView(id, {
    ...(state.model ? { model: modelInfoOfModel(state.model) } : {}),
    thinkingLevel: state.thinkingLevel,
    streaming: state.isStreaming,
    // 压缩途中重载：快照的 isCompacting 种初值（=== true 防旧后端缺字段）
    compacting: state.isCompacting === true,
    queued: state.pendingMessageCount,
    ...(state.sessionFile ? { path: state.sessionFile } : {}),
    ...(state.sessionName ? { name: state.sessionName } : {}),
    // 会话工作目录：真实会话恒带，镜像只在能证实时带（拿不到维持空串）
    ...(typeof state.cwd === "string" ? { cwd: state.cwd } : {}),
    // 只读形态：镜像恒带 readOnly:true，真实会话不带（=== true 防脏值）——
    // 快照落定的这一刻预取闸才开始分流，之前的预取（模型目录）已照发
    readOnly: state.readOnly === true,
  });
  return null;
}

/** 快照的 get_entries；返回失败原因，形状正确则为 null */
function applyEntries(id: string, response: RpcResponse, options: { prune?: boolean } = {}): string | null {
  if (!response.success) return null;
  const data = dataOf<{ entries?: unknown; leafId?: unknown }>(response);
  if (!data || !Array.isArray(data.entries)) return "get_entries 的应答形状不对（缺 entries 数组）";
  // 条目的最小形状：带字符串 id 与 type 的对象（其余字段由归约器按种类自己认）
  const entries = data.entries;
  if (!entries.every((entry) => isEntryLike(entry))) return "get_entries 的应答形状不对（条目缺 id 或 type）";
  const branch = visibleBranch(entries as SessionEntry[], typeof data.leafId === "string" ? data.leafId : null);
  // 重载时序（宿主现状）：open 先重放在途一轮的事件行（在途消息的
  // message_end 定稿行），快照应答在其后到达。快照从分支重建，与已到达的
  // 实时行按身份键（kind:timestamp / toolCallId）合并；实时层（草稿、
  // pending: 乐观行、执行中的卡、快照还没有的定稿行）快照覆盖不了，
  // 由 mergeSnapshot 带回来。
  const current = views.value[id];
  const transcript = mergeSnapshot(current?.transcript ?? emptyTranscript(), branch);
  // custom 条目不进转录，但也不丢（A2UI 等扩展载荷）：与实时层按条目 id 合并——
  // 快照的为准；快照计算之后、应答到达之前经 entry_appended 已到达而快照里
  // 没有的，追加在后（保持相对顺序），别让快照把实时到的条目覆盖丢失。
  const snapshotCustom = branch.filter((entry): entry is CustomEntry => entry.type === "custom");
  const snapshotIds = new Set(snapshotCustom.map((entry) => entry.id));
  const liveOnly = (current?.customEntries ?? []).filter((entry) => !snapshotIds.has(entry.id));
  patchView(id, { transcript, customEntries: [...snapshotCustom, ...liveOnly] });
  // rewind/retry/分支切换的剪除点：活性集合取重建分支（后端权威）——mergeSnapshot
  // 会把被删的行以带回行身份在转录里多活一阵，不能据此判断存活；known 给剪除前
  // 的实时行集合，快照滞后的实时新行（乐观行、流式定稿行）不在分支里不算已删。
  // 只为补行的重取（换模型）不剪：它不删行，运行中重取时在途的行还不在分支里
  if (options.prune !== false) {
    pruneSelectionCommentsBySources(
      id,
      branchRowIds(branch),
      new Set((current?.transcript.entries ?? []).map((row) => row.id)),
    );
  }
  // 标题权威条目随快照恢复：重载/重启后页签名字从这里来
  projectTitle(id);
  return null;
}

/**
 * 只重取条目快照（get_entries），不给会话态。换模型后转录里的分隔行靠它落位：
 * 线上没有模型切换事件（SDK 的 model_select 只发扩展面），条目是唯一来源——
 * 与换模型既有的「重拉档位、重拉上下文组成」同一收尾。失败不影响切换本身，
 * 下一次快照（重载、重试）自愈。
 */
async function refreshEntries(id: string): Promise<void> {
  const client = clientOf();
  if (!client) return;
  try {
    const response = await withSnapshotTimeout(client, { type: "get_entries" });
    batch(() => {
      applyEntries(id, response, { prune: false });
    });
  } catch {
    // 后端没应答：分隔行等下一次快照
  }
}

/** 会话条目的最小形状：带字符串 id 与 type 的对象 */
function isEntryLike(entry: unknown): entry is SessionEntry {
  return typeof entry === "object" && entry !== null && typeof (entry as { id?: unknown }).id === "string" && typeof (entry as { type?: unknown }).type === "string";
}

// --- 线上行 ------------------------------------------------------------------

/** 改变前缀构成、使旧 contextUsage 测量失效的条目类型，经原生 entry_appended
 * 到达即清 usage 专线（与换模型同纪律）。SDK 1.5.0 真实可达的只有两类：
 * context_edit（removeMessages 替换/移除早期消息）与 compaction（boundary-draft
 * 压缩路径不发 compaction_end，entry_appended 是唯一清信号；与 compaction_end
 * 双清幂等）。branch_summary/model_change 在 1.5.0 不经 entry_appended——
 * navigateTree/setModel 只发扩展面 session_tree/model_select（不上 wire），
 * 成员作防御性/前瞻保留：SDK 未来若把它们送上 wire 即自动生效。外部换模型
 * 当前靠下一次响应立即重测自愈（发生在请求边界，旧数字窗口有界）；app 自身
 * 换模型已由 chooseSessionModel 清。custom_message 只追加新消息不否决 usage
 * （混合式本就估算 usage 之后的消息），不在此列。 */
const CONTEXT_INVALIDATING_ENTRY_TYPES: ReadonlySet<string> = new Set([
  "compaction",
  "branch_summary",
  "context_edit",
  "model_change",
]);

function handleEvent(id: string, event: ZuJsonAgentSessionEvent): void {
  // 不在已知名单里的 type 不是错误：进扩展事件流，给后续通道留缝
  if (!KNOWN_EVENT_TYPES.has(event.type)) {
    pushExtensionEvent(id, "line", event);
    return;
  }
  patchTranscript(id, (state) => reduceEvent(state, event));
  // 子代理交付的客户端收敛：交付批的 message_end 到达即乐观置 collected
  // （暂存卡退场）＋安排权威重拉。customType 解析在 transcript 一处。
  if (event.type === "message_end") {
    const delivered = deliveredSubagentRuns(event);
    if (delivered && delivered.length > 0) markSubagentRunsDelivered(id, delivered);
  }
  const current = views.value[id];
  if (!current) return;
  // 上下文组成的事件驱动刷新：只在面板打开期间拉（关闭停拉，不轮询）
  if (COMPOSITION_REFRESH_EVENTS.has(event.type) && compositionOpen.has(id)) void loadContextComposition(id);
  switch (event.type) {
    case "agent_start":
    case "turn_start":
      patchView(id, { streaming: true, interrupted: false, error: undefined, sessionState: "streaming" });
      break;
    case "agent_settled":
      patchView(id, {
        streaming: false,
        sessionState: waitingUser(id) ? "waiting_user" : "ready",
      });
      // 正常落定才自动投递；被中止的落定（停止/打断）不投递——停止已暂停
      // 队列，打断的新 turn 由其 prompt 起。打断在途时投递延后到应答（restore
      // 完成）：此处只记意向，见 interrupting 注释。
      if (!event.aborted) {
        const inflight = interrupting.get(id);
        if (inflight) inflight.deliver = true;
        else autoDeliverStaging(id);
      }
      break;
    case "message_start":
      retireInjectedSteerMessage(id, event.message);
      break;
    case "message_update": {
      // Zu 扩展字段：harness 单一测量源的同口径读数（relay 有 ≤250ms 节流，
      // 缺省保持上一次测量不清空）；形状不对按不可信输入丢弃。先解析再判
      // usage：contextUsage 落库不依赖 usage 字段存在（生产 toWireEvent 恒有
      // usage ?? {}，但那是耦合不是契约）。
      const contextUsage = parseContextUsage(event.contextUsage);
      // usage 线上可能缺省（界面上事件只带增量）——缺省就不动上一次的读数
      const usage = event.usage;
      if (!usage && !contextUsage) break;
      patchUsage(id, { ...(usage ? { usage } : {}), ...(contextUsage ? { contextUsage } : {}) });
      break;
    }
    case "compaction_start":
      // 压缩是一次 LLM 调用（数秒起）：进行中态上视图，页脚画进行中行
      patchView(id, { compacting: true });
      break;
    case "compaction_end":
      // 压缩落定（成功/失败/中止都发）：清进行中态。摘要走 completeSimple
      // 不产生 message_update，到下一次响应前没有 relay 测量——旧测量不再
      // 描述新前缀，清专线回未知态（与换模型同纪律）。中止/失败的压缩不改
      // 前缀，保留原测量。
      patchView(id, { compacting: false });
      if (!event.aborted && event.result) patchUsage(id, { contextUsage: undefined });
      break;
    case "queue_update":
      patchView(id, { queued: event.steering.length + event.followUp.length });
      reconcileSteer(id, event.steering);
      break;
    case "session_info_changed":
      if (event.name) patchView(id, { name: event.name });
      break;
    case "thinking_level_changed":
      patchView(id, { thinkingLevel: event.level });
      patchThoughtConfig(id, event.level);
      break;
    case "tool_execution_end": {
      // 计划的第二个刷新源：todo_* 工具的结果原生带 details.plan（工具写后
      // 的权威计划，失败时是现状）。别的工具的 details 不看。
      if (TODO_TOOL_NAMES.has(event.toolName)) applyToolPlan(id, event.result?.details);
      break;
    }
    case "entry_appended":
      // 改变前缀构成的条目到达：旧测量失效，清 usage 专线；面板开着同步重拉组成
      if (CONTEXT_INVALIDATING_ENTRY_TYPES.has(event.entry.type)) {
        patchUsage(id, { contextUsage: undefined });
        if (compositionOpen.has(id)) void loadContextComposition(id);
      }
      // boundary-draft 压缩路径不发 compaction_end：compaction 条目到达即
      // 压缩落定，清进行中态（与 compaction_end 双清幂等，同 contextUsage 纪律）
      if (event.entry.type === "compaction") patchView(id, { compacting: false });
      if (event.entry.type === "session_info" && event.entry.name) {
        patchView(id, { name: event.entry.name });
      }
      if (event.entry.type === "custom") {
        appendCustomEntry(id, event.entry);
        // ask 的两条特殊条目都落在这里：公告挂卡，收据退休（Q35 的推送通道）
        handleAskEntry(id, event.entry);
        // 标题权威条目：到达即派生投影（与快照同一条推导）
        projectTitle(id);
        // 名册的刷新信号：派发（zu.dispatch）与落定（zu.delivery）条目经原生
        // entry_appended 到达即重拉清单——不轮询（subagents.ts 的 appendCaptainNote）
        if (SUBAGENT_ENTRY_TYPES.has(event.entry.customType)) void loadSubagents(id);
        // 后台任务同理：起跑（phase started）与结束（phase exited）各有一条 zu.task
        // 条目。条目自带任务记录——先按它就地更新，再重拉对账
        if (event.entry.customType === "zu.task") applyTaskEntry(id, event.entry.data);
      }
      break;
    default:
      break;
  }
}

function handleUiRequest(id: string, request: RpcExtensionUIRequest): void {
  switch (request.method) {
    case "notify": {
      // 通知不等待应答：进转录作一条 note
      patchTranscript(id, (state) =>
        insertNote(state, { id: request.id, text: request.message, severity: request.notifyType }),
      );
      return;
    }
    case "setStatus": {
      const status = { ...views.value[id]?.status };
      if (request.statusText === undefined) delete status[request.statusKey];
      else status[request.statusKey] = request.statusText;
      patchView(id, { status });
      return;
    }
    case "setWidget": {
      const widgets = { ...views.value[id]?.widgets };
      if (request.widgetLines === undefined) delete widgets[request.widgetKey];
      else
        widgets[request.widgetKey] = {
          lines: request.widgetLines,
          ...(request.widgetPlacement ? { placement: request.widgetPlacement } : {}),
        };
      patchView(id, { widgets });
      return;
    }
    case "setTitle":
      patchView(id, { name: request.title });
      return;
    case "set_editor_text":
      patchView(id, { editorText: request.text });
      return;
    case "select":
    case "confirm":
    case "input":
    case "editor": {
      // 需要应答的界面请求：挂起等用户（会话态随之等待）；带 timeout 的由
      // 页面计时到点撤下（后端到点自行取消，不发应答）
      pendingUi.value = {
        ...pendingUi.value,
        [request.id]: { sessionId: id, request },
      };
      patchView(id, { sessionState: "waiting_user" });
      armUiRequestTimer(id, request);
      return;
    }
    default: {
      // 九种已知 method 之外的界面请求：进扩展事件流（A2UI 等后续通道的缝）
      pushExtensionEvent(id, "uiRequest", request);
    }
  }
}

function pushExtensionEvent(sessionId: string, kind: ExtensionEvent["kind"], payload: unknown): void {
  // 扩展事件只增不减会是长寿命 sheet 的内存账（A2UI 接入后可能持续到达）：
  // 保留最近 EXTENSION_EVENTS_CAP 条，整表复制也被这个上限封住
  const nextEvents = [...extensionEvents.value, { sessionId, kind, payload }];
  extensionEvents.value = nextEvents.length > EXTENSION_EVENTS_CAP ? nextEvents.slice(nextEvents.length - EXTENSION_EVENTS_CAP) : nextEvents;
}

/** custom 条目增量追加；同一条目再次到达（快照与增量的重叠）时按 id 去重 */
function appendCustomEntry(id: string, entry: CustomEntry): void {
  const current = views.value[id];
  if (!current || current.customEntries.some((existing) => existing.id === entry.id)) return;
  patchView(id, { customEntries: [...current.customEntries, entry] });
}

/** 按 customType 读取某会话的自定义条目。在 computed 或组件渲染里调用，
 * 读 views 信号的动作本身就会建立订阅。 */
export function customEntries(id: string, customType?: string): CustomEntry[] {
  const all = views.value[id]?.customEntries ?? [];
  return customType ? all.filter((entry) => entry.customType === customType) : all;
}

// --- 会话标题（zu.session_title 权威条目） -----------------------------------

/** 权威条目的 customType（镜像 pi-harness/src/title/core.ts） */
const TITLE_ENTRY_TYPE = "zu.session_title";

const TITLE_SOURCES = new Set(["default", "first_input", "generated", "custom"]);

/** 不可信 data 先验形状：v:1 + 非空标题 + source 在词汇内；宁缺毋投影。 */
function titleEntryOf(data: unknown): SessionTitleEntryData | null {
  if (!isRecord(data) || data.v !== 1) return null;
  const { title, source } = data;
  if (typeof title !== "string" || !title.trim()) return null;
  if (typeof source !== "string" || !TITLE_SOURCES.has(source)) return null;
  return { v: 1, title, source: source as SessionTitleEntryData["source"] };
}

/**
 * 从自定义条目派生标题投影：最后一条形状合法的权威条目赢。快照与增量
 * 两条路都汇到这里（applyEntries / entry_appended），空/坏条目不动 name
 * ——占位不覆盖真值。原生 sessionName 镜像（get_state/session_info_changed）
 * 与条目同值，等值守卫挡住重复上报。
 */
function projectTitle(id: string): void {
  const entries = views.value[id]?.customEntries ?? [];
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.customType !== TITLE_ENTRY_TYPE) continue;
    const data = titleEntryOf(entry.data);
    if (data) {
      patchView(id, { name: data.title });
      return;
    }
  }
}

// --- 结构化提问（ask_user_question） -----------------------------------------

/** 公告条目：提问停车时由 ask 扩展写入，经原生 entry_appended 到页面（Q35） */
const ASK_ANNOUNCE_TYPE = "zu.ask";
/** 收据条目：答案落定（live / late / supersede）后写入；到达即退休对应卡片 */
const ASK_ANSWER_TYPE = "zu.ask.answer";

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/**
 * 公告里的参数是后端送来的不可信输入：只认形状完整的题目与选项，画不出来
 * 的条目宁可不挂卡，也不让组件对缺字段抛异常。
 */
function questionsOfAskArgs(args: unknown): AskQuestion[] | null {
  if (!isObject(args)) return null;
  const raw = args.questions;
  if (!Array.isArray(raw) || raw.length === 0) return null;
  const questions: AskQuestion[] = [];
  for (const item of raw) {
    if (!isObject(item)) continue;
    const question = typeof item.question === "string" ? item.question : "";
    const optionsRaw = Array.isArray(item.options) ? item.options : [];
    const options = optionsRaw
      .filter(isObject)
      .map((option) => {
        const label = typeof option.label === "string" ? option.label : "";
        const description = typeof option.description === "string" ? option.description : "";
        const recommendedReason = typeof option.recommendedReason === "string" ? option.recommendedReason : undefined;
        return { label, description, ...(recommendedReason === undefined ? {} : { recommendedReason }) };
      })
      .filter((option) => option.label.length > 0);
    if (question.length === 0 || options.length === 0) continue;
    questions.push({
      question,
      header: typeof item.header === "string" ? item.header : "",
      multiSelect: item.multiSelect === true,
      options,
    });
  }
  return questions.length > 0 ? questions : null;
}

function toolCallIdOf(data: unknown): string {
  if (!isObject(data) || typeof data.toolCallId !== "string") return "";
  return data.toolCallId;
}

/** 同一提问的收据已到：公告晚到（快照合并等）也不该再把卡片种回来 */
function hasAskReceipt(id: string, toolCallId: string): boolean {
  return (views.value[id]?.customEntries ?? []).some(
    (entry) => entry.customType === ASK_ANSWER_TYPE && toolCallIdOf(entry.data) === toolCallId,
  );
}

function mountAsk(id: string, ask: PendingAsk): void {
  const current = views.value[id];
  if (!current) return;
  if (current.pendingAsks.some((existing) => existing.toolCallId === ask.toolCallId)) return;
  patchView(id, {
    pendingAsks: [...current.pendingAsks, ask],
    // 提问停车期间模型在等用户：会话态跟着卡片走（与挂起表单同一词表）
    sessionState: "waiting_user",
  });
}

function retireAsk(id: string, toolCallId: string): void {
  const current = views.value[id];
  if (!current) return;
  const next = current.pendingAsks.filter((ask) => ask.toolCallId !== toolCallId);
  if (next.length === current.pendingAsks.length) return;
  patchView(id, { pendingAsks: next });
  // 请求结束：这张卡的草稿（分页/选择/Other 文字）一并退休
  clearAskDraft(toolCallId);
  resumeAfterAnswer(id);
}

function handleAskEntry(id: string, entry: CustomEntry): void {
  if (entry.customType === ASK_ANNOUNCE_TYPE) {
    const toolCallId = toolCallIdOf(entry.data);
    const questions = questionsOfAskArgs(isObject(entry.data) ? entry.data.args : undefined);
    if (!toolCallId || !questions) return;
    if (hasAskReceipt(id, toolCallId)) return;
    mountAsk(id, { toolCallId, questions, seeded: false });
    return;
  }
  if (entry.customType === ASK_ANSWER_TYPE) {
    const toolCallId = toolCallIdOf(entry.data);
    if (toolCallId) retireAsk(id, toolCallId);
  }
}

/**
 * 重启侧的待答（Q35）：问题条目落过会话文件，但进程里的活等待者已经没了。
 * 后端做信箱扫描（`_zu/ask/pending`），页面只把结果种成卡片；进程里仍有
 * 活等待者的卡已在推送里挂上，按 toolCallId 去重、不降级成 seeded。
 */
async function loadPendingAsks(id: string): Promise<void> {
  const client = clientOf();
  if (!client || !views.value[id] || prefetchBlocked(id)) return;
  try {
    const response = await client.request({ type: "_zu/ask/pending" });
    if (!response.success) return;
    const asks = dataOf<AskPendingData>(response)?.asks;
    if (!Array.isArray(asks)) return;
    for (const record of asks as PendingAskRecord[]) {
      if (!isObject(record)) continue;
      const toolCallId = typeof record.toolCallId === "string" ? record.toolCallId : "";
      const questions = questionsOfAskArgs(record.args);
      if (!toolCallId || !questions) continue;
      if (hasAskReceipt(id, toolCallId)) continue;
      mountAsk(id, { toolCallId, questions, seeded: true });
    }
  } catch {
    // 旧后端没有这条命令、或进程刚死：没有卡片就是诚实的结果
  }
}

/**
 * 用户敲了自己的下一句：本地卡片立即退休，后端补一条幂等的 supersede 哨兵。
 * prompt 由后端自己 supersedeAll 结算活等待；引导 steer 没有这个结算，种子卡
 * 又永远没有活等待者——这两种情况页面必须补哨兵，否则旧提问会挂到下次打开
 * （收据是重启时唯一的退休凭据）。排队道暂存不调这里，投递经 prompt 结算。
 */
function retireAsksForUserTurn(id: string, command: "prompt" | "steer" | "follow_up"): void {
  const current = views.value[id];
  const asks = current?.pendingAsks ?? [];
  if (!current || asks.length === 0) return;
  const client = clientOf();
  patchView(id, { pendingAsks: [] });
  for (const ask of asks) clearAskDraft(ask.toolCallId);
  if (client) {
    for (const ask of asks) {
      if (!ask.seeded && command === "prompt") continue;
      client
        .request({ type: "_zu/ask/answer", toolCallId: ask.toolCallId, response: { action: "supersede" } })
        .catch(() => {
          // 后端已死/已结算：收据或下一次种卡会给出诚实结果
        });
    }
  }
  resumeAfterAnswer(id);
}

/**
 * 把用户答案送回后端（`_zu/ask/answer`）。卡片不在本地立刻消失：收据条目
 * 经 entry_appended 回来才退休（live 与 late 都写收据）。后端说没有这条
 * 停车提问（`delivered: "none"`）时本地卡已是孤儿，直接撤下。
 */
export async function answerAsk(id: string, toolCallId: string, response: AskResponse): Promise<void> {
  const client = clientOf();
  if (!client || boundId.value !== id) return;
  try {
    const reply = await client.request({ type: "_zu/ask/answer", toolCallId, response });
    if (!reply.success) return;
    if (dataOf<AskAnswerData>(reply)?.delivered === "none") retireAsk(id, toolCallId);
  } catch (failure) {
    patchView(id, { error: messageOf(failure) });
  }
}

function waitingUser(id: string): boolean {
  return (
    Object.values(pendingUi.value).some((entry) => entry.sessionId === id) ||
    (views.value[id]?.pendingAsks.length ?? 0) > 0
  );
}

/**
 * 待答计数（issue_14 composer 等待条）：待答提问 + 挂起界面请求，与
 * waitingUser 谓词同一事实源（非空即 waiting），只多给出数量。
 */
export function pendingAnswerCount(id: string): number {
  return (
    (views.value[id]?.pendingAsks.length ?? 0) +
    Object.values(pendingUi.value).filter((entry) => entry.sessionId === id).length
  );
}

function dropPendingUi(id: string): void {
  const next: Record<string, PendingUiRequest> = {};
  let changed = false;
  for (const [requestId, entry] of Object.entries(pendingUi.value)) {
    if (entry.sessionId === id) {
      changed = true;
      clearUiRequestTimer(requestId);
      continue;
    }
    next[requestId] = entry;
  }
  if (changed) pendingUi.value = next;
}

// --- 界面请求的 timeout（页面侧计时） -----------------------------------------

/**
 * 请求带 timeout（毫秒，协议给页面用的）时后端到点自行以 cancelled 结算扩展
 * 侧的 Promise，但不给页面发任何消息——页面必须自己计时：到点把请求从
 * pendingUi 撤下并重算会话态（复用 resumeAfterAnswer），**不发应答**（应答
 * 会被后端静默忽略）。计时器随正常应答/取消（respondUi）、失败信号
 * （dropPendingUi）与解绑清掉，不泄漏；缺省或非正数的 timeout 不过期。
 */
const uiRequestTimers = new Map<string, ReturnType<typeof setTimeout>>();

function armUiRequestTimer(sessionId: string, request: RpcExtensionUIRequest): void {
  const timeout = "timeout" in request ? request.timeout : undefined;
  if (typeof timeout !== "number" || timeout <= 0) return;
  // 同一 id 重挂：旧计时器先清，免得它到点把新请求提前撤下
  clearUiRequestTimer(request.id);
  const timer = setTimeout(() => {
    uiRequestTimers.delete(request.id);
    expireUiRequest(sessionId, request.id);
  }, timeout);
  uiRequestTimers.set(request.id, timer);
}

function clearUiRequestTimer(requestId: string): void {
  const timer = uiRequestTimers.get(requestId);
  if (timer === undefined) return;
  clearTimeout(timer);
  uiRequestTimers.delete(requestId);
}

function clearAllUiRequestTimers(): void {
  for (const timer of uiRequestTimers.values()) clearTimeout(timer);
  uiRequestTimers.clear();
}

/** 界面请求到点：撤下等待面、重算会话态；不发应答 */
function expireUiRequest(sessionId: string, requestId: string): void {
  const entry = pendingUi.value[requestId];
  if (!entry) return;
  const next = { ...pendingUi.value };
  delete next[requestId];
  pendingUi.value = next;
  resumeAfterAnswer(sessionId);
}

// --- 桥的失败信号 ------------------------------------------------------------

function handleBackendExited(id: string, exitCode: number, client: RpcClient): void {
  // 未决的命令与界面请求都作废；界面请求在重新 open 时由后端重发。
  // 装载播报同步清零（与旧宿主 clearBootState 同语义）：进程没了装载就没在
  // 进行，加载屏不该继续画一串永远到不了下一阶段的行；重试/重绑会重播
  client.failPending("backendExited", `后端进程退出（exitCode ${exitCode}）`);
  dropPendingUi(id);
  bootPhases.value = [];
  const current = views.value[id];
  if (!current) return;
  if (exitCode === 0) {
    // 空闲回收：没有在途的一轮，回到就绪；下一条命令会把进程拉起来
    patchView(id, { streaming: false, sessionState: "ready" });
    return;
  }
  patchView(id, {
    streaming: false,
    interrupted: true,
    error: `后端进程退出（exitCode ${exitCode}）`,
    sessionState: "interrupted",
  });
}

function handleOpenFailed(id: string, reason: string, client: RpcClient): void {
  client.failPending("openFailed", `会话建立失败：${reason}`);
  dropPendingUi(id);
  // 装载播报清零：这次建立没成，装载没有发生（重试会重播）
  bootPhases.value = [];
  patchView(id, {
    streaming: false,
    interrupted: true,
    error: `会话建立失败：${reason}`,
    sessionState: "interrupted",
  });
}

function handlePendingDropped(id: string, client: RpcClient): void {
  // 命令各自的 rejection 会把等待中的一轮标失败，这里只作废它们
  client.failPending("pendingDropped", "在途命令已作废");
  dropPendingUi(id);
}

// --- 应答界面请求 ------------------------------------------------------------

/** 把用户的应答送回后端（extension_ui_response），并撤下等待面 */
export function respondUi(requestId: string, build: (request: RpcExtensionUIRequest) => RpcExtensionUIResponse): void {
  const entry = pendingUi.value[requestId];
  if (!entry) return;
  clearUiRequestTimer(requestId);
  const next = { ...pendingUi.value };
  delete next[requestId];
  pendingUi.value = next;
  clientOf()?.respondUi(build(entry.request));
  resumeAfterAnswer(entry.sessionId);
}

/** select 的应答：选中的字符串（选项来自请求本身） */
export function answerSelect(requestId: string, value: string): void {
  respondUi(requestId, () => ({ type: "extension_ui_response", id: requestId, value }));
}

/** 任何需要应答的请求都可以取消：后端按 cancelled 收场 */
export function cancelUi(requestId: string): void {
  respondUi(requestId, () => ({ type: "extension_ui_response", id: requestId, cancelled: true }));
}

function resumeAfterAnswer(id: string): void {
  const current = views.value[id];
  if (!current || waitingUser(id)) return;
  patchView(id, { sessionState: current.streaming ? "streaming" : "ready" });
}

// --- 后台 bash 任务（_zu/tasks/*） ---------------------------------------------
//
// 模型经 `background_bash` 放到后台跑的命令（pi-harness/src/bgtasks.ts）。清单
// 是转录里后台命令行的状态来源：会话装载时 list 一次；起跑与结束各有一条
// `zu.task` 自定义条目经原生 entry_appended 到达，条目自带任务记录——按它就地
// 更新后再重拉对账（与名册同一套事件驱动纪律，不轮询）。输出预览走
// readTaskOutput：展开预览的终端按固定间隔拉字节区间（拉不推，见 Q50）。

/** 一个会话的后台任务投影：最近的在前（后端给的次序） */
export interface SessionTasks {
  tasks: ZuBackgroundTask[];
}

/** 每个会话的任务投影，按 pi 会话 id */
export const sessionTasks = signal<Record<string, SessionTasks>>({});

/** 一个会话的任务；还没有任何应答时 undefined */
export function tasksFor(id: string | null | undefined): SessionTasks | undefined {
  return id ? sessionTasks.value[id] : undefined;
}

/** 某个任务的记录（按 taskId）；清单没到或没有这个任务时 undefined */
export function backgroundTaskFor(id: string | null | undefined, taskId: string | undefined): ZuBackgroundTask | undefined {
  return taskId ? tasksFor(id)?.tasks.find((task) => task.taskId === taskId) : undefined;
}

/** 记录的形状闸：taskId 与 status 是字面量才采信（契约见 contracts/src/zu.ts） */
function backgroundTaskOf(raw: unknown): ZuBackgroundTask | null {
  if (!raw || typeof raw !== "object") return null;
  const task = raw as Record<string, unknown>;
  if (typeof task.taskId !== "string" || !task.taskId) return null;
  if (task.status !== "running" && task.status !== "exited" && task.status !== "killed") return null;
  return task as unknown as ZuBackgroundTask;
}

function sortTasks(tasks: ZuBackgroundTask[]): ZuBackgroundTask[] {
  // 最近的在前：起跑时间降序，同毫秒按任务号
  return [...tasks].sort((a, b) => b.startedAt - a.startedAt || b.taskId.localeCompare(a.taskId, "en", { numeric: true }));
}

/**
 * 会话装载的任务清单（`_zu/tasks/list`）。拿不到（旧后端）就不建投影——转录里
 * 没有后台命令行可画，这是诚实的结果。
 */
async function loadSessionTasks(id: string): Promise<void> {
  const client = clientOf();
  // 只读镜像没有任务面（_zu/tasks/* 会被逐条回绝），预取闸先拦下
  if (!client || !views.value[id] || prefetchBlocked(id)) return;
  try {
    const response = await client.request({ type: "_zu/tasks/list" });
    if (!response.success) return;
    const raw = dataOf<TasksListData>(response)?.tasks;
    if (!Array.isArray(raw)) return;
    sessionTasks.value = { ...sessionTasks.value, [id]: { tasks: sortTasks(raw.map(backgroundTaskOf).filter((t): t is ZuBackgroundTask => t !== null)) } };
  } catch {
    // 未决命令被作废等：留待下一条 zu.task 条目
  }
}

/**
 * `zu.task` 条目到达：按条目自带的记录就地更新（status/bytes/exitCode 立刻对），
 * 再重拉对账（条目与清单同源，重拉只会确认）。形状不对的记录丢弃，只重拉。
 */
function applyTaskEntry(id: string, data: unknown): void {
  const task = backgroundTaskOf(data && typeof data === "object" ? (data as { task?: unknown }).task : undefined);
  if (task) {
    const current = sessionTasks.value[id]?.tasks ?? [];
    const rest = current.filter((candidate) => candidate.taskId !== task.taskId);
    sessionTasks.value = { ...sessionTasks.value, [id]: { tasks: sortTasks([task, ...rest]) } };
  }
  void loadSessionTasks(id);
}

/**
 * 读任务的输出（`_zu/tasks/read`）：从字节偏移 `offset` 起的原始字节（base64）。
 * 终端预览按固定间隔调它接力（nextOffset → 下一次的 offset）。失败或未知任务
 * 回 null——调用方按「这一拍没读到」处理，下一拍再试。
 */
export async function readTaskOutput(
  sessionId: string,
  taskId: string,
  offset: number,
  maxBytes?: number,
): Promise<TasksReadData | null> {
  const client = clientOf();
  if (!client || boundId.value !== sessionId) return null;
  try {
    const reply = await client.request({
      type: "_zu/tasks/read",
      taskId,
      offset: Math.max(0, Math.floor(offset)),
      ...(maxBytes ? { maxBytes } : {}),
    });
    if (!reply.success) return null;
    const data = dataOf<TasksReadData>(reply);
    return data && typeof data.chunk === "string" && Number.isFinite(data.nextOffset) ? data : null;
  } catch {
    return null;
  }
}

/**
 * 停一个后台任务（`_zu/tasks/stop`）。不做乐观改状态——后端是权威，应答带回
 * 的记录与随后的 zu.task 条目更新清单。
 */
export async function stopBackgroundTask(sessionId: string, taskId: string): Promise<boolean> {
  const client = clientOf();
  if (!client || boundId.value !== sessionId) return false;
  try {
    const reply = await client.request({ type: "_zu/tasks/stop", taskId });
    if (!reply.success) return false;
    const task = backgroundTaskOf(dataOf<TasksStopData>(reply)?.task);
    if (task) applyTaskEntry(sessionId, { task });
    return true;
  } catch {
    return false;
  }
}

// --- 动作 --------------------------------------------------------------------

/** 发一条 prompt（quotes＝随消息发出的对话批注，可见正文之外走 userselect 尾块）：
 * 运行中的一轮由 Pi 自己决定排队或立即注入（应答带 disposition） */
export function send(
  text: string,
  images: RpcImageContent[] = [],
  quotes: readonly SelectionCommentItem[] = [],
  opts: TurnCommandOpts = {},
): void {
  resumeStaging();
  turnCommand("prompt", text, images, quotes, opts);
}

/** 压缩上下文（Pi 原生 compact 命令）；customInstructions 是 /compact 附带的
 * 自定义摘要指令（Pi TUI parity），经 RPC 同名字段透传给 harness 的
 * session.compact——缺省不带字段（裸 /compact 现状不变）。失败（空会话/
 * 已压缩等 SDK 拒绝）把原因放上视图，照契约如实呈现，不夹带排队语义 */
export async function compactSession(id: string, customInstructions?: string): Promise<void> {
  const client = clientOf();
  if (!client || boundId.value !== id) return;
  try {
    await client.request({ type: "compact", ...(customInstructions ? { customInstructions } : {}) });
  } catch (failure) {
    patchView(id, { error: messageOf(failure) });
  }
}

// --- 运行中发送三态：客户端暂存队列 ------------------------------------------
//
// 排队（默认）纯客户端暂存，turn 落定且未暂停时整批自动投递（队首 prompt +
// 其余 follow_up，issue_8）；引导入队即发 steer RPC 进后端注入道（下一安全点
// 注入本轮），经 queue_update 对账退休；打断走 _zu/interrupt 原子接管（队列
// 停靠隔离）。停靠区的转换/编辑/删除/立即发送都在这层。

let stagingSeq = 0;

/** 再发/再入队即「重新参与」：解除手动停止留下的暂停（Zed 的 resume 语义）。 */
function resumeStaging(): void {
  const id = boundId.value;
  if (id && staging.value[id]?.paused) patchStaging(id, { paused: false });
}

/** 排队道（quotes 随条目冻结，投递时组装尾块）：运行中暂存客户端（不落转录、不发 RPC），空闲则直接发送。 */
export function queueMessage(text: string, images: RpcImageContent[] = [], quotes: readonly SelectionCommentItem[] = []): void {
  const id = boundId.value;
  const trimmed = text.trim();
  if (!id || (!trimmed && images.length === 0 && quotes.length === 0)) return;
  if (!views.value[id]?.streaming) {
    send(trimmed, images, quotes);
    return;
  }
  stagingSeq += 1;
  const entry: StagingEntry = {
    id: `stg:${stagingSeq}`,
    text: trimmed,
    images,
    steer: false,
    steerAck: false,
    ...(quotes.length > 0 ? { quotes: [...quotes] } : {}),
  };
  batch(() => {
    setStagingEntries(id, [...stagingFor(id).entries, entry]);
    patchStaging(id, { paused: false });
  });
}

/**
 * 引导道：运行中暂存并发 steer RPC（下一安全点注入）；空闲岔交引擎裁决
 * （steerIdleSend）：prompt+steer 行为——引擎忙则 ACK queued 后才落暂存
 * 待引导，引擎闲则直发。引导要求可认领的线上文本：SDK 注入按文本认领
 * （空串跳过），纯图片引导会成永不退休的幽灵条目堵住排队道——空文本且无
 * 批注一律落排队道（prompt 支持纯图片）；quotes-only 的 wire（尾块）非空，
 * 可认领，照常走引导。
 */
export function steerMessage(text: string, images: RpcImageContent[] = [], quotes: readonly SelectionCommentItem[] = []): void {
  const id = boundId.value;
  const trimmed = text.trim();
  if (!id || (!trimmed && images.length === 0 && quotes.length === 0)) return;
  if (!trimmed && quotes.length === 0) {
    queueMessage(text, images, quotes);
    return;
  }
  if (!views.value[id]?.streaming) {
    steerIdleSend(id, trimmed, images, quotes);
    return;
  }
  stagingSeq += 1;
  // 引导条目带 wire（可见正文 + 尾块）：后端注入队列按全文对账，停靠区只显示可见正文
  const entry: StagingEntry = {
    id: `stg:${stagingSeq}`,
    text: trimmed,
    images,
    steer: true,
    steerAck: false,
    ...(quotes.length > 0 ? { quotes: [...quotes], wire: appendUserSelectTail(trimmed, quotes) } : {}),
  };
  batch(() => {
    setStagingEntries(id, [...stagingFor(id).entries, entry]);
    patchStaging(id, { paused: false });
  });
  steerRpc(id, entry.id, entry.wire ?? trimmed, images);
}

/**
 * 引导道的空闲岔（视图说闲，可能陈旧）：交引擎裁决——prompt 恒带 steer 行为：
 * 引擎闲时 SDK 忽略该字段照常开轮（ACK started，落乐观行直发）；引擎忙时注入
 * 引导道（ACK queued，那时才落暂存待引导条目；queued 应答本身即后端已收录，
 * 落条即带 steerAck: true——确认用的 queue_update 可能先于应答到达，不能靠它
 * 再认领；注入退休归 queue_update / message_start 对账）——条目等裁决再落，
 * 空闲直发的正常路径不闪停靠区（review P3-3）。
 * 页面投影无论对错都收敛到正确归置，不再有裸 prompt 被引擎硬拒
 * （already processing）的岔。RPC 失败不丢话：落排队条目可重发/改道。
 */
function steerIdleSend(id: string, trimmed: string, images: RpcImageContent[], quotes: readonly SelectionCommentItem[]): void {
  const client = clientOf();
  if (!client || !views.value[id]) return;
  retireAsksForUserTurn(id, "steer");
  const wire = quotes.length > 0 ? appendUserSelectTail(trimmed, quotes) : trimmed;
  client
    .request({ type: "prompt", message: wire, streamingBehavior: "steer", ...(images.length > 0 ? { images } : {}) })
    .then((response) => {
      const disposition = dataOf<{ disposition?: string }>(response)?.disposition;
      if (disposition === "queued") {
        // 引擎本就在跑：此刻才落暂存待引导（带 wire 与冻结批注），视图对齐
        // 引擎真相；认领/退休归 queue_update 对账，注入时批注记已发送
        stagingSeq += 1;
        const entry: StagingEntry = {
          id: `stg:${stagingSeq}`,
          text: trimmed,
          images,
          steer: true,
          // ACK queued 即后端已受理入队：直接确认收录（确认 queue_update 先于
          // 应答发出，落条时已错过）
          steerAck: true,
          ...(quotes.length > 0 ? { quotes: [...quotes], wire } : {}),
        };
        batch(() => {
          setStagingEntries(id, [...stagingFor(id).entries, entry]);
          patchStaging(id, { paused: false });
          patchView(id, { streaming: true, interrupted: false, error: undefined, sessionState: "streaming" });
        });
        return;
      }
      // 引擎闲（started 直发；handled 是扩展命令消费、不开轮）：直发口径，
      // 行照落（转录记用户发过什么），只差 streaming 不置
      batch(() => {
        optimisticUser(id, trimmed, false, images, quotes);
        patchView(id, {
          streaming: disposition !== "handled",
          interrupted: false,
          error: undefined,
          sessionState: disposition === "handled" ? (waitingUser(id) ? "waiting_user" : "ready") : "streaming",
        });
      });
      recordSentSelectionComments(id, quotes);
      void loadSessionLoadout(id);
    })
    .catch((failure: unknown) => {
      // 失败不丢话：落排队条目（可重发/改道），错误挂视图（同 steerRpc 纪律）
      stagingSeq += 1;
      const entry: StagingEntry = {
        id: `stg:${stagingSeq}`,
        text: trimmed,
        images,
        steer: false,
        steerAck: false,
        ...(quotes.length > 0 ? { quotes: [...quotes] } : {}),
      };
      batch(() => {
        setStagingEntries(id, [...stagingFor(id).entries, entry]);
        patchStaging(id, { paused: false });
        patchView(id, { error: messageOf(failure) });
      });
    });
}

/** 打断道：_zu/interrupt 原子接管（abort→park→prompt→settle 后 restore）；队列保留且恢复。
 * 应答在 restore 完成后才到（issue_8）：归零在途计数、按终表对账、补投递。 */
export function interruptMessage(text: string, images: RpcImageContent[] = [], quotes: readonly SelectionCommentItem[] = []): void {
  const id = boundId.value;
  const trimmed = text.trim();
  const client = clientOf();
  if (!id || (!trimmed && images.length === 0 && quotes.length === 0) || !client || !views.value[id]) return;
  if (!views.value[id].streaming) {
    // 打断道的空闲岔（视图说闲，可能陈旧）：先按直发走——引擎闲时打断语义就
    // 是立即开轮；引擎本就在跑会拒绝裸 prompt（already processing），此时升级
    // 为 _zu/interrupt 原子接管。打断意图不能降级成排队（那会不打断、只排队）。
    send(trimmed, images, quotes, {
      streamingBehavior: null,
      onBusyRejection: () => interruptBusy(id, trimmed, images, quotes),
    });
    return;
  }
  interruptBusy(id, trimmed, images, quotes);
}

/** 打断道的引擎接管段（busy 岔与空闲岔的忙拒升级共用）：abort→park→prompt
 * →settle 后 restore；队列保留且恢复。应答在 restore 完成后才到（issue_8）：
 * 归零在途计数、按终表对账、补投递。 */
function interruptBusy(id: string, trimmed: string, images: RpcImageContent[], quotes: readonly SelectionCommentItem[]): void {
  const client = clientOf();
  if (!client || !views.value[id]) return;
  retireAsksForUserTurn(id, "prompt");
  batch(() => {
    resumeStaging();
    // 打断时旧一轮还在跑：乐观行标 queued（同 turnCommand 口径），让旧回复的
    // 流式草稿与定稿行插到它前面——打断消息在模型上下文里本就位于完整旧回复之后。
    optimisticUser(id, trimmed, true, images, quotes);
    patchView(id, { streaming: true, interrupted: false, error: undefined, sessionState: "streaming" });
  });
  // 在途计数先于 RPC 置位：park 的 queue_update{[],[]} 可能先于应答到达
  const wire = quotes.length > 0 ? appendUserSelectTail(trimmed, quotes) : trimmed;
  const inflight = interrupting.get(id) ?? { count: 0, deliver: false, prompts: [] };
  inflight.count += 1;
  // 打断消息自身的 user message_start 记下来，对账时认领跳过（不顶替同文引导）；
  // 后端当前拒绝空文本打断（message is required），空 wire 不起轮；守卫仍保留：
  // 即便将来接受空文本，无文本的 message_start 也会被 retireInjectedSteerMessage
  // 的 !text 早退，无从认领。失败/嵌套打断的残留 claim 保守留到计数归零（map
  // 删除）：期间同文注入被吞一条的 message_start 只会把退休推迟到终表对账，
  // 不会永久滞留或误删
  if (wire !== "") inflight.prompts.push(wire);
  interrupting.set(id, inflight);
  client
    .request({
      type: "_zu/interrupt",
      message: wire,
      ...(images.length > 0 ? { images } : {}),
    })
    .then((reply) => {
      const steering = dataOf<InterruptData>(reply)?.steering;
      settleInterrupt(id, Array.isArray(steering) ? steering : undefined);
    })
    .catch((failure: unknown) => {
      settleInterrupt(id, undefined);
      // 嵌套打断（review 意见 6）：另一条仍在途（count>0）时视图属于最新
      // 打断的乐观态，本条失败不得把它打成 interrupted/非流式。
      if ((interrupting.get(id)?.count ?? 0) > 0) return;
      patchView(id, { streaming: false, interrupted: true, error: messageOf(failure), sessionState: "interrupted" });
    });
}

/**
 * 打断应答/失败的结算：计数归零时用应答带的引导终表一次性对账（打断期间
 * 注入的条目通常已经由 message_start 退休，这里兜底并记 quotes 已发送），再补
 * 投递（打断轮正常落定记下的意向）。失败路径无终表：条目原样保留（后端状态
 * 未知，不臆断退休）。
 */
function settleInterrupt(id: string, steering: readonly string[] | undefined): void {
  const inflight = interrupting.get(id);
  if (!inflight) return;
  inflight.count -= 1;
  if (inflight.count > 0) return;
  interrupting.delete(id);
  if (steering) reconcileSteer(id, steering);
  if (inflight.deliver && views.value[id] && !views.value[id].streaming) autoDeliverStaging(id);
}

/**
 * 引导 RPC（不落乐观行——停靠区即其可见存在）。失败把条目标回排队：它既没进
 * 后端注入道，就不能留在引导态——否则 rebuild 的 steer&&steerAck 过滤摘不走它、
 * autoDeliver 又因引导队首早退而堵住整条排队道。标回排队后可经排队道投递或重建
 * 摘除，错误同时挂上视图。
 */
function steerRpc(id: string, entryId: string, text: string, images: RpcImageContent[]): void {
  const client = clientOf();
  if (!client) return;
  retireAsksForUserTurn(id, "steer");
  client
    .request({ type: "steer", message: text, ...(images.length > 0 ? { images } : {}) })
    .then((response) => {
      // queued 应答即后端已收录（SDK _queueSteer 在应答前已入队）：queue_update
      // 确认若被错过（或与应答交错），这里补确认，避免条目停在未确认态永不退休
      const disposition = dataOf<{ disposition?: string }>(response)?.disposition;
      if (disposition !== "queued") return;
      const entries = stagingFor(id).entries;
      const index = entries.findIndex((entry) => entry.id === entryId);
      if (index === -1) return;
      const entry = entries[index]!;
      if (!entry.steer || entry.steerAck) return;
      setStagingEntries(
        id,
        entries.map((candidate) => (candidate.id === entryId && candidate.steer ? { ...candidate, steerAck: true } : candidate)),
      );
    })
    .catch((failure: unknown) => {
      setStagingEntries(
        id,
        stagingFor(id).entries.map((entry) =>
          entry.id === entryId ? { ...entry, steer: false, steerAck: false } : entry,
        ),
      );
      patchView(id, { error: messageOf(failure) });
    });
}

/**
 * 把后端引导队列重建成「当前暂存里仍标记引导且已确认收录」的那些条目。
 * `before` 是调用方改动暂存**之前**的快照：失败（扩展被关/后端死）时据此回滚——
 * 把本次想摘走或改道的条目恢复为 steer+steerAck（与后端实际持有的一致）并挂错误。
 * 否则页面以为摘走了、后端仍持有，注入后对账不认领、落定后 autoDeliver 把同一段话
 * 再发一遍（静默双送）。
 */
function rebuildSteerQueue(id: string, before: readonly StagingEntry[]): void {
  const client = clientOf();
  if (!client) return;
  const entries = stagingFor(id)
    .entries.filter((entry) => entry.steer && entry.steerAck)
    .map((entry) => ({ text: entry.wire ?? entry.text, ...(entry.images.length > 0 ? { images: entry.images } : {}) }));
  // 回滚集合：改动前已确认收录、改动后不再 steer+steerAck 的条目（被转回排队/
  // 删除/编辑取走/清空）。失败时恢复它们，保持「页面 == 后端」的对账闭环。
  const after = stagingFor(id).entries;
  const rollback = before.filter(
    (prev) =>
      prev.steer &&
      prev.steerAck &&
      !after.some((entry) => entry.id === prev.id && entry.steer && entry.steerAck),
  );
  // 在途计数：重放的中间 queue_update 不对账（见 rebuilding 注释），归零时结算。
  rebuilding.set(id, (rebuilding.get(id) ?? 0) + 1);
  // 叠发链：累积各次失败 rebuild 的 rollback 并集与末次结果。全失败时统一回滚
  // 并集（否则只有末次生效，前一条被客户端删掉而后端持有 → 幽灵注入）；末次成功
  // 则走 align（成功的 rebuild 已 clearQueue+重放，是权威全量，前败被它覆盖）。
  const chain = rebuildChain.get(id) ?? { rollback: new Map<string, StagingEntry>(), failed: false, steering: undefined };
  rebuildChain.set(id, chain);
  const settle = (steering: readonly string[] | undefined, failed: boolean) => {
    if (failed) {
      chain.failed = true;
      for (const entry of rollback) chain.rollback.set(entry.id, entry);
    } else {
      chain.failed = false;
      chain.steering = steering;
    }
    const left = (rebuilding.get(id) ?? 1) - 1;
    if (left > 0) {
      rebuilding.set(id, left);
      return;
    }
    rebuilding.delete(id);
    rebuildChain.delete(id);
    if (chain.failed) {
      rollbackSteerEntries(id, [...chain.rollback.values()]);
      return;
    }
    if (chain.steering) alignSteerAfterRebuild(id, chain.steering);
  };
  client
    .request({ type: "_zu/queue/rebuild", entries })
    .then((reply) => {
      if (reply.success) settle(dataOf<QueueRebuildData>(reply)?.steering, false);
      else {
        patchView(id, { error: messageOf(reply.error) });
        settle(undefined, true);
      }
    })
    .catch((failure: unknown) => {
      patchView(id, { error: messageOf(failure) });
      settle(undefined, true);
    });
}

/** rebuild 失败回滚：把受影响条目恢复为 steer+steerAck（按 id 认领；已取走的补回）。 */
function rollbackSteerEntries(id: string, rollback: StagingEntry[]): void {
  if (rollback.length === 0) return;
  const state = staging.value[id];
  if (!state) return;
  const byId = new Map(rollback.map((entry) => [entry.id, entry]));
  const entries = state.entries.map((entry) => {
    const prev = byId.get(entry.id);
    if (!prev) return entry;
    byId.delete(entry.id);
    return { ...entry, steer: true, steerAck: true };
  });
  // 已被删除/编辑取走的条目不在暂存里：补回（仍是后端持有的引导）。
  for (const entry of byId.values()) entries.push({ ...entry, steer: true, steerAck: true });
  setStagingEntries(id, entries);
}

/** rebuild 应答后一次性对齐：已确认的引导条目按后端最终队列退休/保留。 */
function alignSteerAfterRebuild(id: string, steeringTexts: readonly string[]): void {
  const state = staging.value[id];
  if (!state || state.entries.length === 0) return;
  const remaining = [...steeringTexts];
  let changed = false;
  const entries: StagingEntry[] = [];
  for (const entry of state.entries) {
    if (entry.steer && entry.steerAck) {
      // 引导按线上全文对账（后端队列存的是 wire；无批注时 wire 缺省＝text）
      const index = remaining.indexOf(entry.wire ?? entry.text);
      if (index === -1) {
        changed = true; // 后端最终队列里没有＝已注入：退休
        continue;
      }
      remaining.splice(index, 1);
    }
    entries.push(entry);
  }
  if (changed) setStagingEntries(id, entries);
}

/** 立即发送某条（Send Now / 空草稿 fast-track）：运行中等同打断。 */
export function sendEntryNow(entryId: string): void {
  const id = boundId.value;
  if (!id) return;
  const before = stagingFor(id).entries;
  const entry = before.find((candidate) => candidate.id === entryId);
  if (!entry) return;
  const wasSteer = entry.steer && entry.steerAck;
  setStagingEntries(id, before.filter((candidate) => candidate.id !== entryId));
  if (wasSteer) rebuildSteerQueue(id, before);
  // 「立即」只有一条道：统一走打断接管。打断道内部已处理两态——引擎闲即裸
  // prompt 直发、引擎忙拒裸 prompt 升级 _zu/interrupt 中止在途轮。若按视图
  // 分岔走 send，陈旧窗口下会变成 prompt+followUp 排到本轮之后，与「立即」
  // 正相反（本 PR 要消灭的那类岔口，review P2-2）。
  interruptMessage(entry.text, entry.images, entry.quotes ?? []);
}

/**
 * 空草稿 Enter 的 fast-track：立即发队首（Zed 的 try_fast_track）。
 * 等待应答（提问卡/挂起表单）时不触发：Enter 语义上不像「放弃回答并打断」。
 */
export function fastTrackFirst(): void {
  const id = boundId.value;
  if (!id || waitingUser(id)) return;
  const first = stagingFor(id).entries[0];
  if (first) sendEntryNow(first.id);
}

/** 引导↔排队双向转换：转引导发 steer RPC；转回排队经扩展重建摘走后端那条。 */
export function toggleEntrySteer(entryId: string): void {
  const id = boundId.value;
  if (!id) return;
  const entries = stagingFor(id).entries;
  const entry = entries.find((candidate) => candidate.id === entryId);
  if (!entry) return;
  const nextSteer = !entry.steer;
  // 引导要求可认领的线上文本（同 steerMessage）：纯图片条目不可转引导；
  // quotes-only 的 wire（尾块）非空可转。转引导经 wire（可见正文＋批注尾块）
  // 发 RPC，与 steerMessage 入队同口径——否则批注在转换中丢失。
  const wire = entry.quotes?.length ? appendUserSelectTail(entry.text, entry.quotes) : entry.text;
  if (nextSteer && !wire.trim()) return;
  setStagingEntries(
    id,
    entries.map((candidate) =>
      candidate.id === entryId
        ? { ...candidate, steer: nextSteer, steerAck: false, ...(nextSteer && entry.quotes?.length ? { wire } : {}) }
        : candidate,
    ),
  );
  if (nextSteer) steerRpc(id, entry.id, wire, entry.images);
  else rebuildSteerQueue(id, entries);
}

/** 单条删除：引导且已收录的经扩展重建摘走。 */
export function removeEntry(entryId: string): void {
  const id = boundId.value;
  if (!id) return;
  const before = stagingFor(id).entries;
  const entry = before.find((candidate) => candidate.id === entryId);
  if (!entry) return;
  const wasSteer = entry.steer && entry.steerAck;
  setStagingEntries(id, before.filter((candidate) => candidate.id !== entryId));
  if (wasSteer) rebuildSteerQueue(id, before);
}

/** 编辑：取走条目（文本与图片）交回 composer，引导且已收录的经扩展重建摘走；
 * 条目冻结的批注送回 composer 作用域（编辑移回后 chips 复现，可再改再随消息发）。 */
export function takeEntryForEdit(entryId: string): { text: string; images: RpcImageContent[] } | null {
  const id = boundId.value;
  if (!id) return null;
  const before = stagingFor(id).entries;
  const entry = before.find((candidate) => candidate.id === entryId);
  if (!entry) return null;
  const wasSteer = entry.steer && entry.steerAck;
  setStagingEntries(id, before.filter((candidate) => candidate.id !== entryId));
  if (wasSteer) rebuildSteerQueue(id, before);
  if (entry.quotes?.length) restoreSelectionComments(id, entry.quotes);
  return { text: entry.text, images: entry.images };
}

/** 清空暂存：引导且已收录的经扩展重建清空后端。 */
export function clearStaging(): void {
  const id = boundId.value;
  if (!id) return;
  const before = stagingFor(id).entries;
  const hadSteer = before.some((entry) => entry.steer && entry.steerAck);
  setStagingEntries(id, []);
  if (hadSteer) rebuildSteerQueue(id, before);
}

/**
 * 打断在途的引导注入退休：queue_update 的退休被刻意压住（park 的空表与
 * restore 的中间表不是注入信号），改以「用户消息真正 message_start 上屏」为
 * 注入权威——文本按线上全文（wire）比对，命中即退休并记批注已发送。不要求
 * steerAck：message_start 是注入事实本身，也兜底确认事件丢失的情况。打断
 * 消息自身的 user message_start 经 inflight.prompts 认领跳过（同文的停靠引导
 * 不误退休）。只在打断在途时启用：常态注入退休归 queue_update 对账，避免同一
 * 注入被两路各退休一条（同文多条）。
 *
 * 已知边界（同 reconcileSteer 的文本认领）：/skill 命令经 SDK 展开后，message_start
 * 的 content 是 <skill …> 展开全文、与客户端手里的命令 wire 不同，命中不了——
 * 这类条目（若能绕过 composer 的斜杠道进入引导）不会即时退休，留待终表对账
 * 兜底（本项非本次修复范围，不新增处理）。
 */
function retireInjectedSteerMessage(id: string, message: unknown): void {
  const inflight = interrupting.get(id);
  if (!inflight || inflight.count === 0) return;
  const typed = message as { role?: unknown; content?: unknown } | null | undefined;
  if (!typed || typeof typed !== "object" || typed.role !== "user") return;
  const text = textOfContent(typed.content);
  if (!text) return;
  const promptIndex = inflight.prompts.indexOf(text);
  if (promptIndex !== -1) {
    inflight.prompts.splice(promptIndex, 1);
    return;
  }
  const state = staging.value[id];
  if (!state || state.entries.length === 0) return;
  // 不要求 steerAck：message_start 即注入事实（也兜底确认事件丢失）
  const index = state.entries.findIndex((entry) => entry.steer && (entry.wire ?? entry.text) === text);
  if (index === -1) return;
  const entry = state.entries[index]!;
  setStagingEntries(id, state.entries.filter((_, candidate) => candidate !== index));
  if (entry.quotes?.length) recordSentSelectionComments(id, entry.quotes);
}

/**
 * 引导对账（queue_update）：后端引导文本是权威。已确认收录（steerAck）的条目
 * 若不再在后端队列里＝已注入退休；未确认的若出现在后端队列里＝补确认。
 * 先补确认再退休，避免「刚发 steer 还没收录」被误判成已投递。
 *
 * 已知边角（同文多条，留账）：对账按全文 indexOf，分不清队列里的某一处同文
 * 对应哪一条暂存条目。后端先入先注入，队列里剩下的本应是较新的几条；这里按
 * 暂存序认领，两条都已确认时留下的是较早（已注入）的那条、退休的是较晚（仍
 * 在队列）的那条——退休错位，但只换身份、不丢行：留下的同文行数与后端队列
 * 里的同文条数一致，直到队列里不再有同文才退休干净；注入的话本体另经消息
 * 条目落转录，与暂存行的去留无关。同文即同 wire（批注相同），可见面无差别
 * （只有图片不在 wire 里，可能随留下的那条走）。改成「较晚的先认领」在两条
 * 都已确认时更贴后端语义，但较晚那条还在途（未收录）时会顶掉仍在队列里的
 * 较早那条；rebuild 失败回滚又会把条目补回暂存末尾（rollbackSteerEntries）
 * ——暂存序并不总等于后端序。两种认领序各错一半、后果同级（都只是换身份），
 * 故维持现状，以本注与单测钉住。
 */
function reconcileSteer(id: string, steeringTexts: readonly string[]): void {
  // 重建在途：中间 queue_update 不是权威，放行（应答后 alignSteerAfterRebuild 对齐）
  if ((rebuilding.get(id) ?? 0) > 0) return;
  // 打断在途：park 的空表/restore 的中间表都不是注入信号——queue_update 只补
  // 确认、不退休；真正注入的条目由用户消息 message_start 退休（见
  // retireInjectedSteerMessage），其余由打断应答带的终表一次性结算（settleInterrupt）。
  const interruptInFlight = (interrupting.get(id)?.count ?? 0) > 0;
  const state = staging.value[id];
  if (!state || state.entries.length === 0) return;
  const remaining = [...steeringTexts];
  let changed = false;
  const entries: StagingEntry[] = [];
  for (const entry of state.entries) {
    if (!entry.steer) {
      entries.push(entry);
      continue;
    }
    // 引导按线上全文对账（后端队列存的是 wire；无批注时 wire 缺省＝text）。
    // 同文多条时这一处 indexOf 认的是最早的未认领项（见函数注释的已知边角）
    const index = remaining.indexOf(entry.wire ?? entry.text);
    if (entry.steerAck) {
      if (index === -1) {
        if (interruptInFlight) {
          entries.push(entry);
          continue;
        }
        changed = true; // 已注入：退休
        // 注入即已发送：随条目冻结的批注转正文灰色标记
        if (entry.quotes?.length) recordSentSelectionComments(id, entry.quotes);
        continue;
      }
      remaining.splice(index, 1);
      entries.push(entry);
    } else if (index !== -1) {
      remaining.splice(index, 1);
      entries.push({ ...entry, steerAck: true });
      changed = true;
    } else {
      entries.push(entry);
    }
  }
  if (changed) setStagingEntries(id, entries);
}

/**
 * turn 落定后的自动投递（issue_8 整批语义）：未暂停时把暂存里的排队道条目
 * 全部摘出一批发出。投递形态＝队首 prompt + 其余 follow_up：纯 followUp 入队
 * 不起 run，必须队首 prompt 带跑；后端 followUpMode=all，run 将停时一次 drain
 * 整批。每条独立乐观行/独立 wire（quotes 尾块各自组装），转录保留多条 user
 * 行粒度，不合并文本单 prompt。
 *
 * 引导条目一律不入批（review 意见 3）：已确认收录（steerAck）的在后端注入道，
 * 由后端投递，重复发会双送；未确认的 steer RPC 在途（失败路径已标回排队，
 * steer:false），若混入批量而 steer 信在旧轮 settle 之后才被后端处理（空闲
 * steer 只入队不起 run），批量队首 prompt 起的 run 启动 poll 会注入它，批内
 * 同文再发一遍→双条。在途未确认的留在暂存等对账结算（确认/注入退休）。
 *
 * 已知边角（review 意见 2，书面知情留观）：批量投递后该轮被打断，park/restore
 * 把未消费的 follow_up 放回后端排队道，而暂存在投递时已摘空——queued 徽标
 * 非零但队列面板为空，条目暂不可删/改/转道，直到下一条用户 prompt 的 settle
 * 才消费。话不丢（后端持有，转录乐观行也在），只是短暂不可管理。完整修复
 * 需要 followUp 道的 ack/对账状态机 + 双道 rebuild + 乐观行回收协同：简单的
 * 「快照重新暂存」会与后端 restore 放回的那份双送（重投递时后端仍持有），
 * 复杂度超出本次评审收口范围，由队长记入账本留观。
 */
function autoDeliverStaging(id: string): void {
  const state = staging.value[id];
  if (!state || state.paused || state.entries.length === 0) return;
  const deliverable = state.entries.filter((entry) => !entry.steer);
  if (deliverable.length === 0) return;
  const kept = state.entries.filter((entry) => entry.steer);
  batch(() => {
    setStagingEntries(id, kept);
    // 乐观行按暂存序一次落齐（队首在前），都不标 queued——它们是新一轮的输入，
    // 新回复排在其后；若交给 turnCommand 逐条落，首条之后的会因 streaming 已置位
    // 而误标 queued（新回复反而插到它们前面）。
    for (const entry of deliverable) {
      optimisticUser(id, entry.text, false, entry.images, entry.quotes ?? []);
    }
  });
  // wire 序：第 2..N 条先 follow_up 入队，队首 prompt 最后带跑——反过来的话
  // prompt 起的 run 可能在 follow_up 到达前就 settle，剩下的条搭不上本轮。
  for (const entry of deliverable.slice(1)) {
    turnCommand("follow_up", entry.text, entry.images, entry.quotes ?? [], { skipOptimistic: true });
  }
  const head = deliverable[0];
  turnCommand("prompt", head.text, head.images, head.quotes ?? [], { skipOptimistic: true });
}

/** SDK 拒绝裸 prompt 的固定文案（pi AgentSession.prompt 的忙碌守卫，
 * @earendil-works/pi-coding-agent 1.10.0；跨版本若改文案会静默失效，失效
 * 表现＝退回错误横幅不再是硬伤，版本升级时对一眼。docs/pi-harness-protocol.md
 * §5 的 streamingBehavior 条目记有同一耦合）：空闲岔以它识别「视图说闲、
 * 引擎本就在跑」的陈旧分叉并升级接管 */
const ENGINE_BUSY_REJECTION = /already processing/i;

/** turnCommand 的可选项：streamingBehavior 缺省 followUp（引擎裁决），显式
 * null = 裸 prompt（打断道升级用，忙拒走 onBusyRejection） */
type TurnCommandOpts = {
  skipOptimistic?: boolean;
  streamingBehavior?: "followUp" | null;
  onBusyRejection?: () => void;
};

/**
 * 三条道共用的一条发送：文本可空（只发图片或只发批注都是合法的 prompt），
 * 但文本、图片、批注不能三者同时为空。images 进 Pi 原生命令的 images 字段，
 * 本线 runtime 已透传；SDK 侧 processImage 会按模型归一化，前端只管传。
 *
 * 引擎裁决（归置权威）：prompt 恒带 streamingBehavior="followUp"——引擎闲时
 * SDK 忽略该字段照常开轮（ACK started），引擎忙时入 followUp 队回合落定后
 * 投递（ACK queued，harness 侧对称入账本，park/restore/rebuild 不丢话）。
 * 页面的 streaming 投影只是初始猜测，归置以引擎应答为准（queued ACK 下乐观
 * 行就地转 queued）；「Agent is already processing」硬拒绝在这条道上不存在。
 */
function turnCommand(
  type: "prompt" | "steer" | "follow_up",
  text: string,
  images: RpcImageContent[] = [],
  quotes: readonly SelectionCommentItem[] = [],
  opts: TurnCommandOpts = {},
): void {
  const id = boundId.value;
  const trimmed = text.trim();
  const client = clientOf();
  if (!id || (!trimmed && images.length === 0 && quotes.length === 0) || !client || !views.value[id]) return;
  // 用户自己的话取代任何待答卡片：本地先退休，后端补幂等哨兵
  retireAsksForUserTurn(id, type);
  // 线上文本 = 可见正文 + 对话批注尾块（持久化契约；模型边界由 harness
  // 的 quote-projection 投影成引用材料块＋批注语义说明）；
  // 乐观行只带可见正文与 quotes（结构化渲染，不把 JSON 尾块示人）
  const wire = quotes.length > 0 ? appendUserSelectTail(trimmed, quotes) : trimmed;
  // 流式中发出（steer、follow_up、流式期间的 prompt）才排队：乐观行标 queued，
  // 本轮产出的行都插在它前面。空闲时的首条消息不标——它不会被助手行越过。
  const queued = views.value[id].streaming ?? false;
  // 引擎裁决排队还是直发：prompt 恒带 followUp——引擎闲时 SDK 忽略该字段照常
  // 开轮（ACK started），引擎忙时入 followUp 队回合落定后投递（ACK queued）。
  // 「Agent is already processing」的硬拒绝在这条道上不再存在，页面投影陈旧
  // 也不砖死；归置以引擎应答为准（queued ACK 下乐观行就地转 queued）。
  const behavior = type === "prompt" && opts.streamingBehavior !== null ? (opts.streamingBehavior ?? "followUp") : undefined;
  let rowId: string | undefined;
  batch(() => {
    // 批量投递（autoDeliverStaging）已按暂存序落齐乐观行：逐条跳过，不重复落行
    if (!opts.skipOptimistic) rowId = optimisticUser(id, trimmed, queued, images, quotes);
    patchView(id, { streaming: true, interrupted: false, error: undefined, sessionState: "streaming" });
  });
  const request =
    type === "prompt"
      ? {
          type,
          message: wire,
          ...(images.length > 0 ? { images } : {}),
          ...(behavior ? { streamingBehavior: behavior } : {}),
        }
      : { type, message: wire, ...(images.length > 0 ? { images } : {}) };
  client
    .request(request)
    .then((response) => {
      // ACK 即记「已发送」：正文里改画灰色标记（带锚点的条目）。失败路径不记：
      // 内容（含 quotes）留在乐观行、错误挂视图——与纯文本失败同款纪律，
      // 话不悄悄丢，也不 restore 回作用域（避免与乐观行重复）
      recordSentSelectionComments(id, quotes);
      if (type === "prompt") {
        const disposition = dataOf<{ disposition?: string }>(response)?.disposition;
        if (disposition === "queued") {
          // 引擎裁决回填：queued 应答说明引擎本就在跑（页面投影陈旧），乐观行
          // 就地转 queued——appendAt 让本轮产出插到它前面，排到旧回复之后
          if (rowId) markRowQueued(id, rowId);
        } else if (disposition === "handled") {
          // 扩展命令受理不开轮：撤回乐观 streaming（既有缝，review §4 顺手兜），
          // 不自愈会永远停在流式态
          patchView(id, { streaming: false, sessionState: waitingUser(id) ? "waiting_user" : "ready" });
        }
        // prompt ACK（受理）即 loadout 定稿（issue_21）：此刻重拉投影——后端已
        // 定稿，应答必是 editable:false，横幅明细由编辑态转同结构只读（issue_24
        // 两态同 UI：控件消失、结构保留；编辑窗口 = 会话就绪 → 首条 prompt）。
        // 排队/引导道不走这里（它们只在已有首条之后发生，投影早已定稿）；
        // 重拉幂等，定稿前的 ACK 也无害
        void loadSessionLoadout(id);
      }
    })
    .catch((failure: unknown) => {
      const message = messageOf(failure);
      if (opts.onBusyRejection && ENGINE_BUSY_REJECTION.test(message)) {
        // 忙拒升级（打断道）：撤掉本条乐观行，交回调用方的打断接管——排队
        // 语义满足不了打断意图（它要求中止在途轮）
        if (rowId) removeRow(id, rowId);
        opts.onBusyRejection();
        return;
      }
      batch(() => {
        patchView(id, {
          streaming: false,
          interrupted: true,
          error: message,
          sessionState: "interrupted",
        });
      });
    });
}

/**
 * 停止当前一轮（abort）；被中止的 prompt 以 agent_settled(aborted) 收场。
 * 手动停止把暂存队列暂停（条目保留、不自动投递），直到再发/再入队恢复。
 */
export async function stop(): Promise<void> {
  const id = boundId.value;
  const client = clientOf();
  if (!id || !client) return;
  if (stagingFor(id).entries.length > 0) patchStaging(id, { paused: true });
  try {
    await client.request({ type: "abort" });
  } catch (failure) {
    patchView(id, { error: messageOf(failure) });
  }
}

/**
 * 用户自己的行在应答受理前先落（乐观行）：铸 pending: 前缀的本地 id，
 * 用户消息的 message_end 到达时原地认领重键（transcript.ts 的 settleUserRow）。
 * 流式中发出的行标 queued（appendAt 让本轮产出排在它前面）。请求失败也不删
 * 行——话不能悄悄丢——错误挂在视图上安静展示。
 *
 * skill 命令（§6）的乐观行按「参数先行」落：SDK 在落盘时才展开，认领前的显示
 * 靠猜。「已知技能」的判据是会话广告的命令清单（get_commands 的 source "skill"）——
 * SDK 的命令广告与展开读的是同一份技能目录，清单里有 `skill:<name>` 才猜；清单
 * 是快照落定后拉的（loadCommands），缺席或没列上的名字一律按普通文本落。猜错
 * 无害：认领以落盘文本为准整行重建（settleUserRow），至多认领前一瞬显示回原文。
 */
function optimisticUser(
  id: string,
  text: string,
  queued: boolean,
  images: RpcImageContent[] = [],
  quotes: readonly SelectionCommentItem[] = [],
): string {
  const current = views.value[id];
  if (!current) return "";
  optimisticSeq += 1;
  const rowId = `pending:${optimisticSeq}`;
  const command = parseSkillCommand(text);
  const known =
    command !== null &&
    current.commands.some((entry) => entry.source === "skill" && entry.name === `skill:${command.name}`);
  const invocation = known && command ? { name: command.name, args: command.args } : undefined;
  const row: UserEntry = {
    kind: "user",
    id: rowId,
    text: invocation ? invocation.args : text,
    ...(invocation ? { invocation } : {}),
    ...(images.length > 0 ? { images } : {}),
    ...(quotes.length > 0 ? { quotes: quotes.map(({ text, comment }) => ({ text, ...(comment ? { comment } : {}) })) } : {}),
    ...(queued ? { queued: true } : {}),
  };
  patchView(id, {
    transcript: { ...current.transcript, entries: [...current.transcript.entries, row] },
  });
  return rowId;
}

/** 引擎裁决回填：busy 应答（引擎本就在跑）时把乐观行就地转 queued——appendAt
 * 让本轮产出插到它前面，消息排到旧回复之后（引擎裁决排队/直发的归置修正）。
 *
 * 知情接受（review P3-5，与 autoDeliverStaging 的已知边角同类但更持久）：
 * 入引擎 followUp 队的消息在停靠区没有条目——composer 的 queued 徽标
 * （pendingMessageCount）有计数，但停靠区看不见、无从删/改/转道，只能等
 * 消费或打断清。要做停靠区可视/可管理，得把账本镜像投到页面（后续 issue）。 */
function markRowQueued(id: string, rowId: string): void {
  patchTranscript(id, (state) => ({
    ...state,
    entries: state.entries.map((row) =>
      row.id === rowId && row.kind === "user" ? { ...row, queued: true } : row,
    ),
  }));
}

/** 忙拒升级前撤掉本条乐观行：打断道的接管段会按打断口径重落（queued 行） */
function removeRow(id: string, rowId: string): void {
  patchTranscript(id, (state) => ({
    ...state,
    entries: state.entries.filter((row) => row.id !== rowId),
  }));
}

// --- 模型与档位 ---------------------------------------------------------------

function modelInfoOfModel(model: NonNullable<RpcSessionState["model"]>): SessionModelInfo {
  return {
    provider: model.provider,
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    reasoning: model.reasoning,
    ...(Array.isArray(model.input) ? { input: [...model.input] } : {}),
  };
}

/** 线上的 contextUsage 是不可信输入：最小形状不对回 undefined（保持上一次测量） */
function parseContextUsage(value: unknown): SessionContextUsage | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as Record<string, unknown>;
  const tokens = candidate.tokens;
  const percent = candidate.percent;
  if (
    (tokens !== null && typeof tokens !== "number") ||
    typeof candidate.contextWindow !== "number" ||
    (percent !== null && typeof percent !== "number") ||
    typeof candidate.usageTokens !== "number"
  ) {
    return undefined;
  }
  return {
    tokens: tokens as number | null,
    contextWindow: candidate.contextWindow,
    percent: percent as number | null,
    usageTokens: candidate.usageTokens,
  };
}

function patchModels(id: string, next: SessionModelsState): void {
  sessionModels.value = { ...sessionModels.value, [id]: next };
}

/**
 * provider id → 显示名。Pi 原生的 get_available_models 只带模型自己的 provider
 * id（信纸一个字段不改），显示名由 `_zu/providers/list` 给：后端的模型运行时
 * 合成的名字——内置目录名（Anthropic、GitHub Copilot…）、models.json 里自定义
 * 或覆盖时写的 name；没写就是 id。同一个 agent 目录下的会话共用一份。
 *
 * 显示名独立于模型目录到达：拿不到（旧后端、瞬时失败）就先按 id 画行上的第一
 * 行，不拖累目录本身；到了再翻。
 */
const providerNames = signal<Readonly<Record<string, string>>>({});
let providerNamesLoaded = false;
/**
 * 在途的一次问的是哪座 client。换绑后旧桥的应答永不到（unbind 不作废未决命令），
 * 不能让它占着在途位挡住新桥——所以按 client 认，不记全局的 Promise
 */
let providerNamesInFlight: RpcClient | null = null;

/** `_zu/providers/list` 的 data 是后端送来的不可信输入：逐项验形状，坏项丢弃 */
function providerNamesOf(data: unknown): Record<string, string> {
  const list = (data as { providers?: unknown } | null)?.providers;
  if (!Array.isArray(list)) return {};
  const names: Record<string, string> = {};
  for (const entry of list) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, name } = entry as { id?: unknown; name?: unknown };
    if (typeof id === "string" && id && typeof name === "string") names[id] = name;
  }
  return names;
}

/** 显示名到了：已就绪的目录把分组上的名字翻过来（行上第一行随之更新） */
function applyProviderNames(names: Readonly<Record<string, string>>): void {
  const next: typeof sessionModels.value = {};
  let changed = false;
  for (const [id, state] of Object.entries(sessionModels.value)) {
    const providers = state.data?.providers;
    if (!providers) {
      next[id] = state;
      continue;
    }
    const renamed = providers.map((provider) => {
      const name = names[provider.id] ?? provider.id;
      return name === provider.name ? provider : { ...provider, name };
    });
    if (renamed.every((provider, index) => provider === providers[index])) {
      next[id] = state;
      continue;
    }
    changed = true;
    next[id] = { ...state, data: { ...state.data, providers: renamed } };
  }
  if (changed) sessionModels.value = next;
}

/**
 * 拉 provider 显示名：同一座 client 在途共享，成功过一次就不重拉（force 除外）。
 * 不返回 Promise——没有调用方等它，目录与它互不等待
 */
function loadProviderNames(client: RpcClient | null, force: boolean): void {
  if (!client) return;
  if (providerNamesInFlight === client) return;
  if (providerNamesLoaded && !force) return;
  providerNamesInFlight = client;
  void (async () => {
    try {
      const response = await client.request({ type: "_zu/providers/list" });
      const names = providerNamesOf(dataOf(response));
      if (Object.keys(names).length === 0) throw new Error("_zu/providers/list 的应答形状不对（缺 providers）");
      // 换绑/重置后晚到的应答作废：它回答的不是当前这次绑定问的后端
      if (clientOf() !== client) return;
      providerNames.value = names;
      providerNamesLoaded = true;
      applyProviderNames(names);
    } catch {
      // 显示名拿不到（拒绝、形状不对）：行上先按 id 画，下次加载目录再试；
      // 目录本身不受影响
    } finally {
      if (providerNamesInFlight === client) providerNamesInFlight = null;
    }
  })();
}

/** provider 的显示名（没拿到显示名时就是 id） */
export function providerNameOf(provider: string): string {
  return providerNames.value[provider] ?? provider;
}

/**
 * 模型选择器的数据（get_available_models + `_zu/providers/list` 的显示名）。就绪
 * 的列表复用到 force；在途的加载共享；空列表不缓存——凭据配置好之后下一次
 * 打开就能找到。
 */
export async function loadSessionModels(id = boundId.value, force = false): Promise<void> {
  if (!id) return;
  // 只读页不预取目录（composer 不渲染，没有读目录的界面）：不发请求也不落 error 态
  if (prefetchBlocked(id)) return;
  const current = sessionModels.value[id];
  const reusable = current?.status === "ready" && (current.data?.providers.length ?? 0) > 0;
  if (!force && (reusable || current?.status === "loading")) {
    // 目录可复用，但显示名还没拿到过（旧后端或上一次瞬时失败）：补一次
    if (!providerNamesLoaded) loadProviderNames(clientOf(), false);
    return;
  }
  const client = clientOf();
  if (!client) {
    patchModels(id, { status: "error", error: "桥未连接" });
    return;
  }
  patchModels(id, { status: "loading" });
  // 目录排最前（见 bindBridge 的启动顺序），显示名紧随其后发，两者互不等待：
  // 应答按序回来，目录落定后名字才到也来得及翻（applyProviderNames）
  const catalog = client.request({ type: "get_available_models" });
  loadProviderNames(client, force);
  try {
    const response = await catalog;
    if (!response.success) throw new Error((response as { error?: string }).error || "get_available_models 失败");
    const data = dataOf<{ models?: unknown }>(response);
    if (!data || !Array.isArray(data.models)) throw new Error("get_available_models 的应答形状不对（缺 models 数组）");
    const providers: SessionModelsData["providers"] = [];
    for (const model of data.models as NonNullable<RpcSessionState["model"]>[]) {
      let group = providers.find((entry) => entry.id === model.provider);
      if (!group) {
        // 第一行是显示名（`_zu/providers/list`），第二行才是 id；没拿到显示名
        // 时两行同为 id——不是把 id 当名字用，是显示名还没到
        group = { id: model.provider, name: providerNames.value[model.provider] ?? model.provider, models: [] };
        providers.push(group);
      }
      group.models.push({
        provider: model.provider,
        id: model.id,
        name: model.name,
        contextWindow: model.contextWindow,
        reasoning: model.reasoning,
        ...(Array.isArray(model.input) ? { input: [...model.input] } : {}),
      });
    }
    const viewData = views.value[id];
    patchModels(id, {
      status: "ready",
      data: {
        providers,
        ...(viewData?.model ? { current: viewData.model } : {}),
        ...(viewData?.thinkingLevel ? { thinkingLevel: viewData.thinkingLevel } : {}),
      },
    });
  } catch (failure) {
    // 在途期间快照落定出只读（RpcClient 对 success:false 一律 reject）：composer
    // 不渲染，镜像的回绝不落 error 态——与「只读页不预取目录」同一承诺，只是
    // 这里慢了一拍（readOnly 是快照的事实，绑定时未知）
    if (prefetchBlocked(id)) return;
    patchModels(id, { status: "error", error: messageOf(failure) });
  }
}

/**
 * 换模型（set_model）；应答的 Model 立即折进视图，档位列表随模型可能变化，重新拉取。
 * 成功后重取一次条目快照：转录里的模型切换分隔行来自落盘的 model_change 条目
 *（线上没有切换事件），见 refreshEntries
 */
export async function chooseSessionModel(id: string, provider: string, modelId: string): Promise<boolean> {
  const client = clientOf();
  if (!id || !provider || !modelId || !client) return false;
  try {
    const response = await client.request({ type: "set_model", provider, modelId });
    if (!response.success) throw new Error((response as { error?: string }).error || "set_model 失败");
    const model = dataOf<NonNullable<RpcSessionState["model"]>>(response);
    if (!model || typeof model.id !== "string") throw new Error("set_model 的应答形状不对（缺 model）");
    patchView(id, { model: modelInfoOfModel(model) });
    const models = sessionModels.value[id];
    if (models?.data) {
      patchModels(id, { status: "ready", data: { ...models.data, current: modelInfoOfModel(model) } });
    }
    void loadThinkingLevels(id);
    // 换模型作废 request 组成 → 预演：面板开着即重拉（pi 无独立 model_change
    // wire 事件，set_model 应答就是换模型的权威信号）
    if (compositionOpen.has(id)) void loadContextComposition(id);
    // 旧模型的测量不再描述新窗口：清掉 usage 专线的 contextUsage，环与头条
    // 回未知态直到下一次响应（或面板重拉的新测量）
    patchUsage(id, { contextUsage: undefined });
    void refreshEntries(id);
    return true;
  } catch (failure) {
    patchView(id, { error: messageOf(failure) });
    return false;
  }
}

/** 换思考档位（set_thinking_level）；应答成功即更新 currentValue，事件随后确认 */
export async function setThinkingLevel(id: string, level: SessionThinkingLevel): Promise<boolean> {
  const client = clientOf();
  if (!client) return false;
  try {
    await client.request({ type: "set_thinking_level", level });
    patchView(id, { thinkingLevel: level });
    patchThoughtConfig(id, level);
    return true;
  } catch (failure) {
    patchView(id, { error: messageOf(failure) });
    return false;
  }
}

/**
 * 档位选择器（get_available_thinking_levels）： 的 composer 读
 * configOptions 里 id 为 thought_level 的一项，形状照它的 PiConfigOption
 * （name "Thinking"、options 的 name 就是档位字符串）。拿不到就保持现状，
 * 界面按无档位控件渲染。
 */
async function loadThinkingLevels(id: string): Promise<void> {
  const client = clientOf();
  if (!client || !views.value[id] || prefetchBlocked(id)) return;
  try {
    const response = await client.request({ type: "get_available_thinking_levels" });
    if (!response.success) return;
    // 形状不对就保持现状：选择器留待下一次拉取
    const levels = dataOf<{ levels?: unknown }>(response)?.levels;
    if (!Array.isArray(levels)) return;
    const current = views.value[id];
    if (!current) return;
    const option: SessionConfigOption = {
      id: "thought_level",
      name: "Thinking",
      category: "thought_level",
      type: "select",
      currentValue: current.thinkingLevel ?? levels[levels.length - 1] ?? "off",
      options: (levels as SessionThinkingLevel[]).map((level) => ({ value: level, name: level })),
    };
    const others = current.configOptions.filter((item) => item.id !== "thought_level");
    patchView(id, { configOptions: [...others, option] });
  } catch {
    // 未决命令被作废等失败：选择器留待下一次拉取
  }
}

/** 档位现值变化（set_thinking_level 应答、thinking_level_changed 事件）刷新选择器 */
function patchThoughtConfig(id: string, currentValue: SessionThinkingLevel): void {
  const current = views.value[id];
  if (!current?.configOptions.some((option) => option.id === "thought_level")) return;
  patchView(id, {
    configOptions: current.configOptions.map((option) =>
      option.id === "thought_level" ? { ...option, currentValue } : option,
    ),
  });
}

/** 斜杠命令清单（get_commands），composer 的补全用 */
export async function loadCommands(id = boundId.value): Promise<void> {
  const client = clientOf();
  if (!id || !client || prefetchBlocked(id)) return;
  try {
    const response = await client.request({ type: "get_commands" });
    if (!response.success) return;
    // 形状不对就保持现状：清单拿不到不影响对话，下次加载再试
    const commands = dataOf<{ commands?: unknown }>(response)?.commands;
    if (!Array.isArray(commands)) return;
    patchView(id, { commands: commands as RpcSlashCommand[] });
  } catch {
    // 清单拿不到不影响对话；下次加载再试
  }
}

// --- composer @ 文件补全（_zu/files/suggest） -----------------------------------

/**
 * 会话 cwd 子树的文件建议（composer 的 @ 补全候选拉取）。cwd 不入参——绑定
 * 桥的会话路由自带；枚举/缓存/模糊排序全在后端。失败（后端死、旧后端、形状
 * 不对）回 null，补全源按无候选处理——拉取失败不该打扰输入。
 */
export async function suggestSessionFiles(query: string, limit?: number): Promise<string[] | null> {
  const client = clientOf();
  if (!client) return null;
  try {
    const response = await client.request({
      type: "_zu/files/suggest",
      query,
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!response.success) return null;
    // 应答是不可信输入：paths 必须全是字符串，否则整份丢弃
    const data = dataOf<FilesSuggestData>(response);
    if (!data || !Array.isArray(data.paths) || !data.paths.every((path) => typeof path === "string")) return null;
    return data.paths;
  } catch {
    return null;
  }
}

// --- 杂项 --------------------------------------------------------------------

function messageOf(failure: unknown): string {
  if (failure instanceof RpcFailure || failure instanceof Error) return failure.message;
  return String(failure);
}

/** 重置整个 store（单测的夹具；生产页面整页重载，天然重置） */
export function resetStore(): void {
  unbind();
  boundId.value = null;
  bridgeError.value = null;
  dark.value = false;
  views.value = {};
  sessionUsage.value = {};
  sessionModels.value = {};
  providerNames.value = {};
  providerNamesLoaded = false;
  sessionPlans.value = {};
  sessionContextComposition.value = {};
  compositionOpen.clear();
  compositionInFlight.clear();
  compositionDirty.clear();
  sessionSubagents.value = {};
  sessionTasks.value = {};
  subagentAbortPending.value = {};
  sessionLoadouts.value = {};
  pendingUi.value = {};
  resetComposers();
  resetAskDrafts();
  extensionEvents.value = [];
  // 播报与事实都清：resetStore 是测试缝，模拟「页面从零装载」——生产里新页
  // 面是全新模块（两 store 天然空）；事实跨重连保留的语义由 bindBridge 侧的
  // 订阅现值回放承担，不靠 resetStore
  bootPhases.value = [];
  bootFacts.value = [];
  optimisticSeq = 0;
  hydratedPageStates.clear();
  restoredFailures.clear();
}
