/**
 * 转录的行模型与归约：Pi 的线上消息（会话条目 + 事件流）进，行出。
 * 行形状：UserEntry / AssistantEntry / ToolEntry / NoteEntry / SubagentEntry /
 * ModelChangeEntry / TranscriptDraft / TranscriptState。归约是纯函数：快照重放
 * （visibleBranch 逐条 reduceEntry）与实时事件（reduceEvent）走同一条路，落进行里的
 * 就是线上说的。
 *
 * 行的生命周期（对照 Pi SDK 1.5.0 源码核实，agent-session.js 的 _handleAgentEvent
 * 在 message_end 里先 _emit 再 appendMessage 落盘，之后**没有** entry_appended——
 * 它只在缓存预热的 usage、虚拟模型状态、压缩边界、上下文编辑、扩展自定义条目这
 * 五类条目上发出）：实时行完全以 agent 事件为准，message_end 即定稿——
 * - 用户消息：send/steer/followUp 先落乐观行（pending: 前缀）；后端消化时
 *   message_end(role user) 认领最老的未认领乐观行，重键为 user:<timestamp>；
 * - 助手消息：message_start 开草稿，若干 message_update 增量，message_end 用
 *   完整消息落定稿行 assistant:<timestamp>（重复到达按同 id 幂等替换）；
 * - 工具结果消息：message_end 定稿工具卡（reduceToolResultMessage）。
 * 落盘条目里的 message 就是事件里那个对象，所以 message.timestamp（毫秒）在
 * 实时事件与快照条目之间一致——这是实时行与快照行对齐的钥匙（mergeSnapshot）。
 * 条目只在两处出现：get_entries 快照（reduceEntry）与特殊条目（entry_appended
 * 对 type:"message" 的条目 1.5.0 不会发；若到了——未来 SDK 或脚本化夹具——
 * 按 entryId 幂等确认，只补 pi.entryId，绝不产生重复行）。
 * - 模型切换（model_change 条目）成轻量分隔行：切模型当刻条目就落盘，而正在
 *   流式的那条回复要到结束才落——分隔行不照落盘顺序画，只落在「切换之后才
 *   开始的第一条助手行」上方（reduceModelChange）。
 */
import {
  parseSkillInvocation,
  parseUserSelectTail,
  type JsonAgentSessionEvent,
  type RpcImageContent,
  type RpcResponse,
  type SkillInvocation,
  type UserSelectQuote,
} from "@steer/pi-contracts";

/** get_entries 应答里的条目与叶 id——线上类型的唯一定义在 @steer/pi-contracts */
type GetEntriesData = Extract<RpcResponse, { command: "get_entries"; success: true }>["data"];
export type SessionEntry = GetEntriesData["entries"][number];
export type CompactionEntry = Extract<SessionEntry, { type: "compaction" }>;

/** message_update 事件线上的用量（pi-ai 的 Usage 原样） */
export type PiUsage = Extract<JsonAgentSessionEvent, { type: "message_update" }>["usage"];

/** 条目上的 pi 元事实：settle 之后才有 entryId 与 settled */
export interface PiMeta {
  at?: number;
  model?: { provider: string; id: string; name?: string };
  entryId?: string;
  settled?: boolean;
  durationMs?: number;
  stopReason?: string;
  error?: string;
}

/** 一张工具卡结束时的渲染事实（从 Pi 自己的数据派生，见 deriveToolFacts） */
export interface ToolMeta {
  durationMs?: number;
  exitCode?: number;
  truncated?: boolean;
  totalLines?: number;
  fullOutputPath?: string;
  details?: unknown;
}

/** 工具卡的状态（用 ACP 的 ToolCallStatus 字面量） */
export type ToolStatus = "pending" | "in_progress" | "completed" | "failed";

/** edit 的红绿块从 details.patch 的 hunk 拆出来 */
export interface DiffBlock {
  path?: string;
  oldText?: string | null;
  newText: string;
}

/**
 * 用户行上的 skill 调用还原事实（§6：skill 命令在转录里只显示命令与参数）。
 * name/args 必有（发送即知，乐观行也带）；body/location 由落盘文本的解析补齐
 * （contracts 的 SkillInvocation 全量形状）——缺省表示还没被落盘文本确认过。
 */
export type UserInvocation = Pick<SkillInvocation, "name" | "args"> &
  Partial<Pick<SkillInvocation, "body" | "location">>;

/** 用户自己的消息 */
export interface UserEntry {
  kind: "user";
  id: string;
  text: string;
  /**
   * 随消息发出的图片（Pi 的 ImageContent 原样：type/image、base64 data、mimeType）。
   * 发送时来自 composer 的附件；快照重放时来自会话条目的用户消息内容块。
   * 文本与图片同一个出口（§4.2）：实时 message_end 与 get_entries 快照都落这里。
   */
  images?: RpcImageContent[];
  /**
   * 随消息发出的对话批注（对话批注尾块解析出的引用：原文 + 可选评论）。
   * 发送时来自 composer 的批注作用域；快照重放时从同一条消息的 userselect
   * 尾块解析（parseUserSelectTail）——两条路同一出口，与 images 同款纪律。
   * text 字段只存剥掉尾块后的可见正文，引用块由 UserBanner 按 quotes 渲染。
   */
  quotes?: UserSelectQuote[];
  /**
   * skill 调用的还原：Pi SDK 把 `/skill:<name> <args>` 原地展开落盘（<skill>
   * 全文加参数，agent-session.js 的 _expandSkillCommand），text 只留参数，其余
   * 事实落这里——实时 message_end 与快照条目同一条归约路（settleUserRow 的
   * 唯一出口），两路同形是构造保证，旧会话重载即得。呈现（技能标签、展开正文、
   * 复制格式）归视图层；本层只保证事实可还原。
   */
  invocation?: UserInvocation;
  /**
   * 流式中发出的乐观行（steer、follow_up、流式期间的 prompt）排队在本轮产出之后：
   * appendAt 只让过带这个标记的行。空闲时发出的首条消息不标——无论事件顺序如何
   * 它都不会被助手行越过。
   */
  queued?: boolean;
  pi?: PiMeta;
}

/** 一条助手回复：它的文本、它的思考、它的 settle 事实 */
export interface AssistantEntry {
  kind: "assistant";
  id: string;
  text: string;
  /** 文本之前折叠起来的思考增量 */
  thoughts?: string;
  pi?: PiMeta;
}

/** 一次工具调用：一张卡，按 toolCallId 认 */
export interface ToolEntry {
  kind: "tool";
  id: string;
  toolCallId: string;
  title: string;
  name?: string;
  /** 按工具名派生：bash→execute、read→read、edit→edit、write→write、grep/find/ls→search；扩展与 MCP 工具缺省 */
  toolKind?: string;
  status: ToolStatus;
  rawInput?: unknown;
  /** 结果内容块的文本（输出泳道）；bash 的退出码状态行不在这里（它进了 meta.exitCode） */
  output: string;
  /** edit 的红绿 diff（details.patch 每个 hunk 一块）；其余工具恒为空数组 */
  diffs: DiffBlock[];
  /** read/edit/write 的参数带字符串 path 时给一个位置 */
  locations?: Array<{ path: string }>;
  /** 执行结束的渲染事实：exitCode/truncated/totalLines/fullOutputPath 从 Pi 的原生数据派生，details 原样搬运 */
  meta?: ToolMeta;
}

/** 一条通知（notify 请求、压缩摘要、分支摘要、非 subagent 道 custom_message 的转录泳道） */
export interface NoteEntry {
  kind: "note";
  id: string;
  severity?: string;
  text: string;
  /** 来源标识：compaction＝压缩摘要（note 泳道内加压缩标识渲染，不新造泳道）；
   * 缺省是普通通知。快照重放与 entry_appended 走同一归约，两条路同标记 */
  source?: "compaction";
}

/**
 * 一条 subagent 交付（`zu.subagent.completion` 自定义消息，issue_7）：它是
 * 一条正式消息而不是通知——与用户消息同横幅形态（Markdown/复制/图片同款），
 * 左缘绿条区分来源。独立 kind 而不混入 user 行：message-rail 的不变量
 * 「user 行都是真实用户发送」保持为真，乐观行认领也绝不会碰到它。
 */
export interface SubagentEntry {
  kind: "subagent";
  id: string;
  text: string;
  /** 来源运行 id（消息 details.runs，harness subagents.ts 的交付批）；旧消息可能缺失 */
  runs?: string[];
  /** 随消息的图片（与 user 行同款纪律：实时 message_end 与快照条目两条路同一出口） */
  images?: RpcImageContent[];
  pi?: PiMeta;
}

/**
 * 一次模型切换（`model_change` 条目）：转录里的轻量分隔行（issues-1209 #3）。
 * 只在新选择与之前的选择或产出不同时成行，且永远紧贴新模型第一条回复的
 * 上方——落点规则见 reduceModelChange。
 */
export interface ModelChangeEntry {
  kind: "model";
  id: string;
  provider: string;
  modelId: string;
  pi?: PiMeta;
}

/**
 * 未来的行种类从这里并入（declaration merging，与 Pi SDK 的 CustomAgentMessages
 * 同一模式）：新行（例如承载 A2UI 声明式界面的行）在需要它的模块里
 *
 *   declare module "<本模块路径>" {
 *     interface EntryKinds {
 *       surface: { kind: "surface"; id: string; markup: unknown };
 *     }
 *   }
 *
 * Entry 随之扩展，现有几种行与通用逻辑（摆放、渲染、搜索）不用改。
 * 约定：kind 用字面量、id 必带——字面量保证既有判别收窄不被稀释。
 */
export interface EntryKinds {}

export type Entry = UserEntry | AssistantEntry | ToolEntry | NoteEntry | SubagentEntry | ModelChangeEntry | EntryKinds[keyof EntryKinds];

/** 还在流式输出的那条助手消息；对应条目到达时并入它（settle） */
export interface TranscriptDraft {
  id: string;
  text: string;
  thoughts?: string;
  pi?: PiMeta;
}

/**
 * 落了盘、还没等到落点的模型切换：分隔行等着落在「切换之后才开始的第一条
 * 助手行」上方；那条还没来时排在转录末尾。
 */
export interface PendingModelChange {
  row: ModelChangeEntry;
  /** 切换当刻（条目 timestamp 的毫秒值）；解析不出则此后第一条助手行即落点 */
  at?: number;
  /**
   * 切换之前确有模型的产出。会话开头恢复上次的选择也落条目，而此前没有任何
   * 产出——那不是切换，不成行。流式中切换时，在途的那条回复在落盘顺序上
   * 排在条目之后，要等它落进来才确认；确认之前不画。
   */
  confirmed: boolean;
}

/** 一个会话的转录 */
export interface TranscriptState {
  entries: Entry[];
  draft: TranscriptDraft | null;
  /** 临时行与通知行的本地 id 铸造 */
  seq: number;
  pendingModel?: PendingModelChange;
}

export function emptyTranscript(): TranscriptState {
  return { entries: [], draft: null, seq: 0 };
}

/**
 * 事件线上已知的 type（json-event.d.ts 的 JsonAgentSessionEvent 全集）。
 * 不在名单里的行不是错误——它进「扩展事件」流（sessions.ts），给 A2UI
 * 之类的后续通道留缝。
 */
export const KNOWN_EVENT_TYPES: ReadonlySet<string> = new Set([
  "agent_start",
  "agent_end",
  "agent_settled",
  "turn_start",
  "turn_end",
  "message_start",
  "message_update",
  "message_end",
  "tool_execution_start",
  "tool_execution_update",
  "tool_execution_end",
  "queue_update",
  "compaction_start",
  "compaction_end",
  "entry_appended",
  "session_info_changed",
  "thinking_level_changed",
  "auto_retry_start",
  "auto_retry_end",
  "summarization_retry_scheduled",
  "summarization_retry_attempt_start",
  "summarization_retry_finished",
  "bash_execution_update",
]);

// --- 快照：会话树里从根到 leafId 的当前分支 ---------------------------------

/** 会话树里从根到 leafId 的路径（条目带 parentId，get_entries 返回的是全量条目） */
export function branchPath(entries: SessionEntry[], leafId: string | null): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const path: SessionEntry[] = [];
  let cursor = leafId ? byId.get(leafId) : undefined;
  const seen = new Set<string>();
  while (cursor && !seen.has(cursor.id)) {
    seen.add(cursor.id);
    path.push(cursor);
    cursor = cursor.parentId ? byId.get(cursor.parentId) : undefined;
  }
  return path.reverse();
}

/**
 * 渲染可见的分支：与 Pi 自己的 buildContextEntries 同一条规则——路径上有压缩
 * 条目时，最新的一次压缩由压缩条目本身代表，其后是它保留的条目
 * （firstKeptEntryId 起）与压缩之后的全部条目；被摘要掉的旧条目不再出现。
 */
export function visibleBranch(entries: SessionEntry[], leafId: string | null): SessionEntry[] {
  const path = branchPath(entries, leafId);
  let latest = -1;
  for (let index = 0; index < path.length; index += 1) {
    if (path[index]?.type === "compaction") latest = index;
  }
  if (latest < 0) return path;
  const compaction = path[latest] as CompactionEntry;
  const keptAt = path.findIndex((entry) => entry.id === compaction.firstKeptEntryId);
  const kept = keptAt >= 0 && keptAt < latest ? path.slice(keptAt, latest) : [];
  return [compaction, ...kept, ...path.slice(latest + 1)];
}

// --- 快照与实时层的合并 -------------------------------------------------------

/**
 * 快照应答与已到达的实时层的合并（重载时序，宿主现状）：页面连上通道后第一
 * 条命令触发 open，open 先重放在途一轮的事件行，页面自己发的 get_entries
 * 快照应答才到——实时行可能先于快照到达。
 *
 * 合并规则：从分支重建行（reduceEntry）；每个重建行按**身份键**对实时行——
 * user/assistant 用 `${kind}:${message.timestamp}`（落盘条目里的 message 就是
 * 事件里那个对象，timestamp 一致），工具卡用 toolCallId，note 等用行 id。
 * 对上的沿用实时行的对象与 id（React 不重挂载），补上 pi.entryId；实时层
 * 更丰富的状态（输出、展开等）保留。对不上的实时行——在途草稿、还没被
 * 消化所以仍 pending: 的乐观行、执行中的工具卡、快照里还没有的定稿行——
 * 按原相对顺序带回来，排在重建行之后。草稿照旧带回来。首次加载（实时为空）
 * 走同一条路。
 */
export function mergeSnapshot(live: TranscriptState, branch: SessionEntry[]): TranscriptState {
  let rebuilt = emptyTranscript();
  for (const entry of branch) rebuilt = reduceEntry(rebuilt, entry);
  const liveByKey = new Map<string, Entry>();
  for (const row of live.entries) {
    const key = identityKeyOf(row);
    if (key && !liveByKey.has(key)) liveByKey.set(key, row);
  }
  const used = new Set<Entry>();
  const entries: Entry[] = [];
  for (const row of rebuilt.entries) {
    const key = identityKeyOf(row);
    const match = key ? liveByKey.get(key) : undefined;
    if (match && !used.has(match)) {
      used.add(match);
      entries.push(adoptLiveRow(match, row));
      continue;
    }
    entries.push(row);
  }
  // 快照覆盖不了的实时层，按原相对顺序带回来。通知行与 subagent 交付行例外：
  // 同文的行不再带回——custom 消息的两条路（在途一轮重放的 message_end 与
  // 快照的 custom_message 条目）没有共同的身份键（条目不带消息的数值
  // timestamp），同文即同一条，带回来就是重复的完成通知/交付横幅。
  const rebuiltCustomTexts = new Set(
    rebuilt.entries
      .filter((row) => row.kind === "note" || row.kind === "subagent")
      .map((row) => (row as { text: string }).text),
  );
  for (const row of live.entries) {
    if (!used.has(row)) {
      if ((row.kind === "note" || row.kind === "subagent") && rebuiltCustomTexts.has(row.text)) continue;
      entries.push(row);
    }
  }
  return {
    entries,
    draft: live.draft,
    seq: Math.max(rebuilt.seq, live.seq),
    // 待落点的模型切换以重建为准；快照里压根没有那条条目（切换之后才拍的旧
    // 快照）时，实时层的才保留——有那条条目就该由重建说话，不管它判成行还是
    // 判不成，实时层的都不能再多画一条
    pendingModel: rebuilt.pendingModel ?? livePendingModel(live, branch),
  };
}

/** 快照没覆盖到的实时层待落点切换：条目不在分支里才保留 */
function livePendingModel(live: TranscriptState, branch: SessionEntry[]): PendingModelChange | undefined {
  const pending = live.pendingModel;
  if (!pending) return undefined;
  return branch.some((entry) => entry.id === pending.row.id) ? undefined : pending;
}

/** 身份键：工具卡按 toolCallId，消息行按 kind:timestamp（timestamp 缺失则对不上），其余按行 id */
function identityKeyOf(row: Entry): string | undefined {
  if (row.kind === "tool") return `tool:${row.toolCallId}`;
  if (row.kind === "user" || row.kind === "assistant") {
    const at = row.pi?.at;
    return typeof at === "number" && Number.isFinite(at) ? `${row.kind}:${at}` : undefined;
  }
  return `id:${row.id}`;
}

/** 合并对上的行：沿用实时行的对象与 id，条目侧的 entryId 补上（工具卡实时状态整体保留） */
function adoptLiveRow(liveRow: Entry, rebuiltRow: Entry): Entry {
  const entryId = (rebuiltRow as { pi?: PiMeta }).pi?.entryId;
  if (liveRow.kind !== "user" && liveRow.kind !== "assistant") return liveRow;
  return { ...liveRow, pi: { ...(liveRow.pi ?? {}), ...(entryId ? { entryId } : {}) } };
}

// --- 归约入口 ---------------------------------------------------------------

/**
 * 归约一条会话条目（快照重放与 entry_appended 共用）。行 id 是从消息推导的
 * 规范 id（user:<timestamp> / assistant:<timestamp>），同一条目到达两次
 * （快照之后紧跟着 entry_appended，或页面重载后的重放）时按 pi.entryId 去重；
 * note 行仍以条目 id 为行 id，按行 id 去重。
 */
export function reduceEntry(state: TranscriptState, entry: SessionEntry): TranscriptState {
  if (state.entries.some((row) => row.id === entry.id)) return state;
  switch (entry.type) {
    case "message":
      return reduceMessageEntry(state, entry);
    case "compaction":
      // 压缩摘要带来源标识：note 泳道内可辨识（图标+标签），被摘要旧条目的
      // 折叠仍由 visibleBranch 负责（本行只是摘要自己的呈现）
      return insertNote(state, { id: entry.id, text: entry.summary, source: "compaction" });
    case "branch_summary":
      return insertNote(state, { id: entry.id, text: entry.summary });
    case "custom_message": {
      // display: false 的不渲染（Pi 的 TUI 同一约定）
      if (entry.display === false) return state;
      const text = textOfContent(entry.content);
      // subagent 交付走横幅泳道（与实时 message_end 路径同一条渲染惯例，issue_7）
      if (entry.customType === SUBAGENT_COMPLETION_TYPE) {
        return insertSubagentRow(state, {
          id: entry.id,
          text,
          runs: subagentRunsOf(entry.details),
          images: imagesOfContent(entry.content),
          entryId: entry.id,
        });
      }
      return insertNote(state, { id: entry.id, text });
    }
    case "model_change":
      return reduceModelChange(state, entry);
    default:
      // thinking_level_change / usage / label / session_info / context_edit /
      // custom 是会话状态，不是转录行。
      return state;
  }
}

/** 归约一条线上事件；只影响转录的事件在这里处理，会话侧状态由 store 处理 */
export function reduceEvent(state: TranscriptState, event: JsonAgentSessionEvent): TranscriptState {
  switch (event.type) {
    case "message_start":
      return reduceMessageStart(state, event.message);
    case "message_update":
      return reduceMessageUpdate(state, event.assistantMessageEvent);
    case "message_end":
      return reduceMessageEnd(state, event.message);
    case "tool_execution_start":
      return reduceToolExecutionStart(state, event);
    case "tool_execution_update":
      return reduceToolExecutionUpdate(state, event);
    case "tool_execution_end":
      return reduceToolExecutionEnd(state, event);
    case "entry_appended":
      return reduceEntry(state, event.entry);
    default:
      // turn/agent/queue/retry/bash 等是会话状态，不是转录行。
      // compaction_start/end 也不是行：它们驱动视图的 compacting 进行中态
      //（sessions.ts handleEvent）；摘要行由 compaction 条目画（reduceEntry）
      return state;
  }
}

// --- 会话条目 ---------------------------------------------------------------

type MessageEntry = Extract<SessionEntry, { type: "message" }>;

function reduceMessageEntry(state: TranscriptState, entry: MessageEntry): TranscriptState {
  const message = entry.message;
  if (message.role === "user")
    return settleUserRow(state, {
      text: textOfContent(message.content),
      images: imagesOfContent(message.content),
      at: message.timestamp,
      entryId: entry.id,
    });
  if (message.role === "assistant") return reduceAssistantEntry(state, entry, message);
  if (message.role === "toolResult") return reduceToolResultMessage(state, message);
  return state;
}

/**
 * 用户行的认领与确认（事件路径与条目路径共用）：认领最老的未认领乐观行——
 * 文本相同的优先；没有相同的（Pi 会把 `/` 输入展开后落盘）就收养最老的那条、
 * 以消息文本为准。认领后重键为规范 id `user:<timestamp>`，settled 即真；
 * pi.entryId 此刻未知（条目路径才带），留给 entry_appended/快照补。
 * 只有图片没有文字的消息（粘贴图片直接发）也是合法的一条：判空看文本与图片。
 */
function settleUserRow(
  state: TranscriptState,
  facts: { text: string; images?: RpcImageContent[]; at?: number; entryId?: string },
): TranscriptState {
  // 对话批注尾块（userselect）在唯一入口剥掉：text 只存可见正文，引用块单独落
  // quotes——乐观行（可见正文 + quotes）与本条消息（正文 + 尾块）在认领比对时
  // 因此同口径（parse 在先，row.text === text 才比得上）
  const parsed = parseUserSelectTail(facts.text);
  // skill 调用（§6）在剥尾块的同一出口、同一顺序之后还原：SDK 把 `/skill:` 命令
  // 原地展开成 <skill> 全文加参数，批注尾块跟着参数走——先剥尾块才剥得出净的
  // 参数，顺序反了尾块会并进参数、批注就丢了。还原成功的行 text 只留参数，
  // name/body/location 落 invocation；对不上的（模型仿写、未知技能透传）按普通
  // 消息显示。认领比对因此同口径：乐观行的 text 也是参数（sessions 的乐观行）
  const invocation = parseSkillInvocation(parsed.visible);
  const text = invocation ? invocation.args : parsed.visible;
  const quotes = parsed.quotes.length > 0 ? parsed.quotes : undefined;
  const images = facts.images ?? [];
  // 裸 skill 命令（/skill:name，无参数）还原出的 text 是空串，也是合法的一条：
  // 判空看文本、图片、批注与调用
  if (!text && images.length === 0 && !quotes && !invocation) return state;
  const at = typeof facts.at === "number" && Number.isFinite(facts.at) ? facts.at : undefined;
  // 同一条目（entryId）已经收进来过：幂等去重
  if (
    facts.entryId &&
    state.entries.some((row) => row.kind === "user" && row.pi?.entryId === facts.entryId)
  ) {
    return state;
  }
  const pi: PiMeta = {
    ...(at !== undefined ? { at } : {}),
    ...(facts.entryId ? { entryId: facts.entryId } : {}),
    settled: true,
  };
  // 规范 id 从消息的 timestamp 推导；timestamp 缺失才退回条目 id / 本地铸造
  const id = at !== undefined ? `user:${at}` : (facts.entryId ?? `live:${state.seq + 1}`);
  // 先定目标行（对象引用），再 flush 草稿（只会在尾部插助手行），按引用找回位置
  let target: { row: UserEntry; action: "claim" | "backfill" } | null = null;
  // 文本相同的优先（最老在前）；没有相同的：收养最老的未认领乐观行，以消息文本为准。
  // 已知取舍：收养不看 pi.entryId——负载里没有更多信息，同文本两条 + 快照
  // 交错时可能补到错的那条（低风险，entryId 幂等去重在上面兜着）
  for (const row of state.entries) {
    if (row.kind !== "user" || !isPendingId(row.id)) continue;
    if (target === null || (row.text === text && target.row.text !== text)) {
      target = { row, action: "claim" };
      if (row.text === text) break;
    }
  }
  if (target === null) {
    // 没有乐观行：同身份的行已定稿过——entry_appended 到达时补 entryId（幂等确认）
    const index = state.entries.findIndex((row) => row.kind === "user" && row.id === id);
    if (index >= 0) target = { row: state.entries[index] as UserEntry, action: "backfill" };
  }
  const base = flushDraft(at !== undefined || facts.entryId !== undefined ? state : { ...state, seq: state.seq + 1 });
  if (target) {
    const index = base.entries.indexOf(target.row);
    if (index >= 0) {
      const next = [...base.entries];
      if (target.action === "claim") {
        // 整行按落盘文本重建：乐观行的猜测（invocation 只有 name/args）就此被
        // 全量还原取代，猜错（SDK 透传）时 invocation 自然缺席
        next[index] = {
          kind: "user",
          id,
          text,
          ...(images.length > 0 ? { images } : {}),
          ...(quotes ? { quotes } : {}),
          ...(invocation ? { invocation } : {}),
          pi,
        };
        return { ...base, entries: next };
      }
      const row = target.row;
      const nextEntryId = facts.entryId && row.pi?.entryId !== facts.entryId ? facts.entryId : undefined;
      // 事件路径可能先落了行（message_end 带图片），条目路径再补 entryId；
      // 图片以任一路径到达的为准，不因快照先到而被抹掉
      const nextImages = images.length > 0 && !row.images?.length ? images : undefined;
      if (nextEntryId || nextImages) {
        next[index] = {
          ...row,
          ...(nextImages ? { images: nextImages } : {}),
          pi: { ...(row.pi ?? {}), ...(nextEntryId ? { entryId: nextEntryId } : {}) },
        };
        return { ...base, entries: next };
      }
      return base;
    }
  }
  // 全新的一条（重放路径、或没等来乐观行的消息）：直接成行
  const next = [...base.entries];
  next.splice(appendAt(next), 0, {
    kind: "user",
    id,
    text,
    ...(images.length > 0 ? { images } : {}),
    ...(quotes ? { quotes } : {}),
    ...(invocation ? { invocation } : {}),
    pi,
  });
  return { ...base, entries: next };
}

/** 条目路径的助手消息：message_end 已定稿的同身份行只补 entryId，否则条目直接成行 */
function reduceAssistantEntry(
  state: TranscriptState,
  entry: MessageEntry,
  message: AssistantLike,
): TranscriptState {
  // 同一条目已收进来过（entryId 对上）：幂等去重
  if (state.entries.some((row) => row.kind === "assistant" && row.pi?.entryId === entry.id)) {
    return state;
  }
  const at = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : undefined;
  if (at !== undefined) {
    const id = `assistant:${at}`;
    const entries = [...state.entries];
    const index = entries.findIndex((row) => row.kind === "assistant" && row.id === id);
    if (index >= 0) {
      // message_end 已把这条消息定稿：沿用实时行的对象（React 身份），补 entryId
      const row = entries[index] as AssistantEntry;
      if (row.pi?.entryId === entry.id) return state;
      entries[index] = { ...row, pi: { ...(row.pi ?? {}), entryId: entry.id } };
      return { ...state, entries };
    }
  }
  // 重放路径：条目直接成行（规范 id，entryId 已知）
  const settlePi = piMetaOfMessage(entry.id, message, true);
  const withRow = insertAssistantRow(state, at !== undefined ? `assistant:${at}` : entry.id, message, settlePi);
  return reconcileMissingCards(withRow, message);
}

function reduceToolResultMessage(
  state: TranscriptState,
  message: {
    toolCallId: string;
    toolName: string;
    content: unknown;
    details?: unknown;
    isError: boolean;
    durationMs?: number;
  },
): TranscriptState {
  const entries = [...state.entries];
  const index = findTool(entries, message.toolCallId);
  const status: ToolStatus = message.isError ? "failed" : "completed";
  const facts = deriveToolFacts({
    name: message.toolName,
    rawInput: index >= 0 ? (entries[index] as ToolEntry).rawInput : undefined,
    output: textOfBlocks(message.content).replace(/[ \t\r\n]+$/, ""),
    isError: message.isError,
    details: message.details,
  });
  const meta = metaWithDuration(facts.meta, message.durationMs);
  if (index < 0) {
    // 结果到了而卡不在（重放里调用块被压缩摘要掉了）：结果自成一卡，事实照派
    entries.splice(appendAt(entries), 0, {
      kind: "tool",
      id: message.toolCallId,
      toolCallId: message.toolCallId,
      title: message.toolName,
      name: message.toolName,
      ...(facts.toolKind ? { toolKind: facts.toolKind } : {}),
      status,
      output: facts.output,
      diffs: facts.diffs,
      ...(facts.locations ? { locations: facts.locations } : {}),
      ...(meta ? { meta } : {}),
    });
    return { ...state, entries };
  }
  const card = entries[index] as ToolEntry;
  // 条目是事实源：卡上的流式临时事实以结果重建（meta 整个换新，不叠加）
  entries[index] = {
    ...card,
    status,
    output: facts.output,
    diffs: facts.diffs,
    ...(facts.toolKind ? { toolKind: facts.toolKind } : {}),
    ...(facts.locations ? { locations: facts.locations } : {}),
    ...(meta ? { meta } : {}),
  };
  return { ...state, entries };
}

/** 条目里声明的工具调用如果始终没有等来执行事件（被拦、被中止），补一张待定的卡 */
function reconcileMissingCards(state: TranscriptState, message: AssistantLike): TranscriptState {
  const calls = message.content.filter(
    (block): block is { type: "toolCall"; id: string; name: string; arguments?: unknown } =>
      block.type === "toolCall",
  );
  if (calls.length === 0) return state;
  const entries = [...state.entries];
  let changed = false;
  for (const call of calls) {
    if (findTool(entries, call.id) >= 0) continue;
    const toolKind = toolKindOf(call.name);
    const locations = locationsFor(call.name, call.arguments);
    entries.splice(appendAt(entries), 0, {
      kind: "tool",
      id: call.id,
      toolCallId: call.id,
      title: call.name,
      name: call.name,
      ...(toolKind ? { toolKind } : {}),
      status: "pending",
      ...(call.arguments !== undefined ? { rawInput: call.arguments } : {}),
      output: "",
      diffs: [],
      ...(locations ? { locations } : {}),
    });
    changed = true;
  }
  return changed ? { ...state, entries } : state;
}

// --- 工具卡事实的派生 ---------------------------------------------------------
//
// 工具卡事实（toolKind、diff、位置、退出码、截断信息）从 Pi 自己的数据派生：
// tool_execution_* 事件的 result/partialResult
// 与 toolResult 消息都带 details（整条消息落进会话文件，所以快照里也有），参数在
// rawInput。派生只有一个出口（deriveToolFacts）：同一工具调用无论从实时事件来还是
// 从快照重建，输入相同则卡片逐字段相同。details 是模型可控数据，Store 只搬运不解释。

/** Pi 内置工具名到 ToolKind；扩展与 MCP 工具不在名单，界面走「其他」正文 */
function toolKindOf(name: string | undefined): string | undefined {
  switch (name) {
    case "bash":
      return "execute";
    case "read":
      return "read";
    case "edit":
      return "edit";
    case "write":
      return "write";
    case "grep":
    case "find":
    case "ls":
      return "search";
    default:
      return undefined;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** read/edit/write 的参数带字符串 path 时，卡片带一个位置 */
function locationsOf(rawInput: unknown): Array<{ path: string }> | undefined {
  const path = isRecord(rawInput) ? rawInput.path : undefined;
  return typeof path === "string" && path ? [{ path }] : undefined;
}

/** 位置只给 read/edit/write：参数里有 path 也不对其他工具猜 */
function locationsFor(name: string | undefined, rawInput: unknown): Array<{ path: string }> | undefined {
  const kind = toolKindOf(name);
  return kind === "read" || kind === "edit" || kind === "write" ? locationsOf(rawInput) : undefined;
}

/** bash 非零退出时 Pi 自己追加的状态行（bash.js 的 appendStatus：正文、空行、状态行） */
const EXIT_CODE_LINE = /^Command exited with code (\d+)$/;

/** bash / read / search 的截断事实（Pi 的 TruncationResult 字段映射；完整输出路径只有 bash 有） */
function truncationMetaOf(name: string | undefined, details: unknown, meta: ToolMeta): void {
  const kind = toolKindOf(name);
  if (kind !== "execute" && kind !== "read" && kind !== "search") return;
  const truncation = isRecord(details) && isRecord(details.truncation) ? details.truncation : undefined;
  if (truncation) {
    if (typeof truncation.truncated === "boolean") meta.truncated = truncation.truncated;
    if (typeof truncation.totalLines === "number") meta.totalLines = truncation.totalLines;
  }
  const fullOutputPath = isRecord(details) ? details.fullOutputPath : undefined;
  if (typeof fullOutputPath === "string") meta.fullOutputPath = fullOutputPath;
}

/**
 * edit 的 unified patch（details.patch，jsdiff createTwoFilesPatch 的产物）按 hunk
 * 拆成红绿块：- 行拼 oldText，+ 行拼 newText；path 取参数、没有再取补丁头。
 * details.diff 那个带行号的展示串不进视图模型——界面自己画红绿行。
 */
function diffsFromPatch(patch: unknown, rawInput: unknown): DiffBlock[] {
  if (typeof patch !== "string" || !patch) return [];
  let path = locationsOf(rawInput)?.[0]?.path;
  const diffs: DiffBlock[] = [];
  let oldLines: string[] | null = null;
  let newLines: string[] = [];
  const flush = () => {
    if (oldLines === null && newLines.length === 0) return;
    diffs.push({
      ...(path !== undefined ? { path } : {}),
      ...(oldLines !== null ? { oldText: oldLines.join("\n") } : {}),
      newText: newLines.join("\n"),
    });
    oldLines = null;
    newLines = [];
  };
  for (const line of patch.split("\n")) {
    if (line.startsWith("@@")) {
      flush();
    } else if (line.startsWith("--- ") || line.startsWith("+++ ")) {
      // 补丁头（jsdiff：--- path、+++ path，路径后可能跟 \t 说明）
      if (path === undefined && line.startsWith("--- ")) {
        path = line.slice(4).split("\t")[0] ?? "";
      }
    } else if (line.startsWith("-")) {
      oldLines = oldLines ?? [];
      oldLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      newLines.push(line.slice(1));
    } else {
      // 上下文行（空格开头）与 \ No newline at end of file 不进红绿块，
      // 但一段红绿到此为止：先 flush——同一 hunk 里多段 -/+ 各自成块，
      // 块内 oldText/newText 保持行对齐（原先只在 @@ 处 flush 会并成一块）
      flush();
    }
  }
  flush();
  return diffs;
}

/** 结束事实拼上耗时；空 meta 不落键（写文件成功这类没有事实的卡不带 meta） */
function metaWithDuration(meta: ToolMeta | undefined, durationMs: number | undefined): ToolMeta | undefined {
  const full = { ...(meta ?? {}), ...(durationMs !== undefined ? { durationMs } : {}) };
  return Object.keys(full).length > 0 ? full : undefined;
}

interface ToolFactsInput {
  name?: string;
  rawInput?: unknown;
  /** 结果文本（已去尾随空白）；bash 的退出码状态行从这里拿掉 */
  output: string;
  isError: boolean;
  /** Pi 的 details 原样（result.details / partialResult.details / 消息 details） */
  details?: unknown;
}

interface ToolFacts {
  toolKind?: string;
  diffs: DiffBlock[];
  locations?: Array<{ path: string }>;
  /** 结果文本；bash 的退出码状态行已拿掉 */
  output: string;
  meta?: ToolMeta;
}

/**
 * 从结果文本与 details 派生一张工具卡的渲染事实。实时事件与快照消息给出同样几样
 * 输入，所以两条路径产出相同。bash 的退出码：Pi 追加了状态行（appendStatus）就取
 * 那个 N——这一行是状态不是输出，从正文里拿掉，避免卡片的页脚与正文重复显示；
 * 正常结束没有状态行就是 0；中止/超时的状态行（Command aborted / Command timed
 * out after N seconds）是错误信息，保留在正文里，退出码缺省。
 */
function deriveToolFacts(input: ToolFactsInput): ToolFacts {
  const meta: ToolMeta = {};
  let output = input.output;
  if (input.name === "bash") {
    const at = output.lastIndexOf("\n");
    const last = at >= 0 ? output.slice(at + 1) : output;
    const match = EXIT_CODE_LINE.exec(last);
    if (match) {
      output = (at >= 0 ? output.slice(0, at) : "").replace(/[ \t\r\n]+$/, "");
      meta.exitCode = Number(match[1]);
    } else if (!input.isError) {
      meta.exitCode = 0;
    }
  }
  truncationMetaOf(input.name, input.details, meta);
  // Pi 的 details 原样进 meta
  if (input.details !== undefined) meta.details = input.details;
  const toolKind = toolKindOf(input.name);
  const diffs = toolKind === "edit" ? diffsFromPatch(isRecord(input.details) ? input.details.patch : undefined, input.rawInput) : [];
  const locations = locationsFor(input.name, input.rawInput);
  return {
    ...(toolKind !== undefined ? { toolKind } : {}),
    diffs,
    ...(locations !== undefined ? { locations } : {}),
    output,
    ...(Object.keys(meta).length > 0 ? { meta } : {}),
  };
}

// --- 事件流：流式增量是叠在末尾的临时层 -------------------------------------

type AssistantLike = {
  content: Array<{ type: string; text?: string; thinking?: string; id?: string; name?: string; arguments?: unknown }>;
  provider?: string;
  model?: string;
  timestamp?: number;
  stopReason?: string;
  errorMessage?: string;
  durationMs?: number;
};

function reduceMessageStart(state: TranscriptState, message: unknown): TranscriptState {
  const typed = message as AssistantLike | { role?: string } | null;
  if (!typed || typeof typed !== "object" || (typed as { role?: string }).role !== "assistant") return state;
  const assistant = typed as AssistantLike;
  const base = flushDraft(state);
  const seq = base.seq + 1;
  return {
    ...base,
    seq,
    draft: {
      id: `live:${seq}`,
      text: "",
      thoughts: "",
      pi: piMetaOfMessage(undefined, assistant, false),
    },
  };
}

function reduceMessageUpdate(state: TranscriptState, event: { type: string; delta?: string }): TranscriptState {
  // 只有文本与思考的增量动行：start/end 不动（最终内容以 message_end 为准），
  // toolcall_* 不动（工具卡以 tool_execution_* 为准，见 reduceToolExecutionStart）
  if (event.type !== "text_delta" && event.type !== "thinking_delta") return state;
  const delta = event.delta ?? "";
  if (!delta) return state;
  const draft = state.draft;
  if (!draft) {
    // message_start 丢了（隐藏期间）：增量自己开一份草稿
    const seq = state.seq + 1;
    const thinking = event.type === "thinking_delta";
    return {
      ...state,
      seq,
      draft: { id: `live:${seq}`, text: thinking ? "" : delta, thoughts: thinking ? delta : "" },
    };
  }
  if (event.type === "thinking_delta") {
    return { ...state, draft: { ...draft, thoughts: (draft.thoughts ?? "") + delta } };
  }
  return { ...state, draft: { ...draft, text: draft.text + delta } };
}

/**
 * message_end 即定稿（对照 Pi 1.5.0：agent-session.js 的 _handleAgentEvent 在
 * message_end 里先 _emit 再 appendMessage 落盘，之后没有 entry_appended）。
 * 助手消息用完整消息落定稿行 assistant:<timestamp>（重复到达按同 id 幂等替换）；
 * 用户消息认领最老的未认领乐观行；工具结果消息定稿工具卡；custom 消息
 * （扩展 sendMessage 的自定义消息）分流：zu.subagent.completion 的交付走
 * subagent 横幅泳道，其余走通知泳道——快照条目路径（custom_message）同一条
 * 渲染惯例（issue_7）。
 */
function reduceMessageEnd(state: TranscriptState, message: unknown): TranscriptState {
  const typed = message as { role?: string } | null;
  if (!typed || typeof typed !== "object") return state;
  if (typed.role === "assistant") return finalizeAssistantRow(state, typed as unknown as AssistantLike);
  if (typed.role === "user") {
    const user = typed as { content?: unknown; timestamp?: number };
    return settleUserRow(state, {
      text: textOfContent(user.content),
      images: imagesOfContent(user.content),
      at: user.timestamp,
    });
  }
  if (typed.role === "toolResult") return reduceToolResultMessage(state, typed as unknown as Parameters<typeof reduceToolResultMessage>[1]);
  if (typed.role === "custom") {
    const custom = typed as { customType?: unknown; content?: unknown; display?: unknown; timestamp?: unknown; details?: unknown };
    // display: false 的不渲染（Pi 的 TUI 同一约定，快照条目路径同款）
    if (custom.display === false) return state;
    const text = textOfContent(custom.content);
    const customType = typeof custom.customType === "string" ? custom.customType : "custom";
    const numericAt = typeof custom.timestamp === "number" && Number.isFinite(custom.timestamp) ? custom.timestamp : undefined;
    // 无 timestamp 时兜底 id 取自 seq，并与 insertNote 同款把 seq 推进一格：只读
    // 不写的话，两条无 timestamp 的 custom 消息先后到达会铸出同一个 id，第二条
    // 被下面的幂等去重静默吞掉
    const base = numericAt !== undefined ? state : { ...state, seq: state.seq + 1 };
    const id = `custom:${customType}:${numericAt ?? base.seq}`;
    // 同一条消息重复到达（重放/双送）：按 id 幂等
    if (state.entries.some((row) => row.id === id)) return state;
    // subagent 交付走横幅泳道；其余 custom 消息保持通知泳道（issue_7）
    if (customType === SUBAGENT_COMPLETION_TYPE) {
      return insertSubagentRow(base, {
        id,
        text,
        runs: subagentRunsOf(custom.details),
        images: imagesOfContent(custom.content),
        at: numericAt,
      });
    }
    if (!text) return state;
    return insertNote(base, { id, text });
  }
  return state;
}

/** 助手消息的定稿行：规范 id assistant:<timestamp>，settled 即真；同 id 已存在就原位替换 */
function finalizeAssistantRow(state: TranscriptState, message: AssistantLike): TranscriptState {
  const at = typeof message.timestamp === "number" && Number.isFinite(message.timestamp) ? message.timestamp : undefined;
  const id = at !== undefined ? `assistant:${at}` : `live:${state.seq + 1}`;
  const pi = piMetaOfMessage(undefined, message, true);
  const entries = [...state.entries];
  const index = entries.findIndex((row) => row.kind === "assistant" && row.id === id);
  if (index >= 0) {
    // 幂等：同一条消息重复到达（重放）——原位替换内容，不动位置
    const text = textOfAssistant(message);
    const thoughts = thoughtsOfAssistant(message);
    entries[index] = { kind: "assistant", id, text, ...(thoughts ? { thoughts } : {}), pi };
    return reconcileMissingCards({ ...state, entries, draft: null }, message);
  }
  // 草稿被定稿行取代：不再 flush 成另一行，定稿行落在草稿渲染的同一位置
  const base = at !== undefined ? state : { ...state, seq: state.seq + 1 };
  const withRow = insertAssistantRow(base, id, message, pi);
  return reconcileMissingCards({ ...withRow, draft: null }, message);
}

function reduceToolExecutionStart(
  state: TranscriptState,
  event: { toolCallId: string; toolName: string; args?: unknown },
): TranscriptState {
  const entries = [...state.entries];
  const index = findTool(entries, event.toolCallId);
  const toolKind = toolKindOf(event.toolName);
  if (index >= 0) {
    const card = entries[index] as ToolEntry;
    const locations =
      event.args !== undefined ? locationsFor(event.toolName, event.args) : locationsFor(event.toolName, card.rawInput);
    entries[index] = {
      ...card,
      name: event.toolName,
      ...(toolKind ? { toolKind } : {}),
      status: "in_progress",
      ...(event.args !== undefined ? { rawInput: event.args } : {}),
      ...(locations ? { locations } : {}),
    };
    return { ...state, entries };
  }
  const locations = locationsFor(event.toolName, event.args);
  const card: ToolEntry = {
    kind: "tool",
    id: event.toolCallId,
    toolCallId: event.toolCallId,
    title: event.toolName,
    name: event.toolName,
    ...(toolKind ? { toolKind } : {}),
    status: "in_progress",
    ...(event.args !== undefined ? { rawInput: event.args } : {}),
    output: "",
    diffs: [],
    ...(locations ? { locations } : {}),
  };
  entries.splice(appendAt(entries), 0, card);
  return { ...state, entries };
}

function reduceToolExecutionUpdate(
  state: TranscriptState,
  event: { toolCallId: string; partialResult?: { content?: unknown; details?: unknown } },
): TranscriptState {
  if (!event.partialResult) return state;
  const entries = [...state.entries];
  const index = findTool(entries, event.toolCallId);
  if (index < 0) return state;
  const card = entries[index] as ToolEntry;
  // 流式的 details（bash 的截断事实）先叠上，结束以后以权威结果为准；
  // 中间结果是累计快照：替换，不追加，否则流式输出会把每块翻倍
  const partialMeta: ToolMeta = {};
  truncationMetaOf(card.name, event.partialResult.details, partialMeta);
  if (event.partialResult.details !== undefined) partialMeta.details = event.partialResult.details;
  const meta =
    Object.keys(partialMeta).length > 0 ? { ...(card.meta ?? {}), ...partialMeta } : card.meta;
  entries[index] = {
    ...card,
    output: textOfBlocks(event.partialResult.content).replace(/[ \t\r\n]+$/, ""),
    ...(meta !== card.meta ? { meta } : {}),
  };
  return { ...state, entries };
}

function reduceToolExecutionEnd(
  state: TranscriptState,
  event: {
    toolCallId: string;
    toolName: string;
    result?: { content?: unknown; details?: unknown };
    isError: boolean;
    durationMs?: number;
  },
): TranscriptState {
  const entries = [...state.entries];
  const index = findTool(entries, event.toolCallId);
  const facts = deriveToolFacts({
    name: event.toolName,
    rawInput: index >= 0 ? (entries[index] as ToolEntry).rawInput : undefined,
    output: textOfBlocks(event.result?.content).replace(/[ \t\r\n]+$/, ""),
    isError: event.isError,
    details: event.result?.details,
  });
  const meta = metaWithDuration(facts.meta, event.durationMs);
  if (index < 0) {
    // 执行结束而卡不在（调用块的条目被摘要掉了）：结果自成一卡，事实照派
    entries.splice(appendAt(entries), 0, {
      kind: "tool",
      id: event.toolCallId,
      toolCallId: event.toolCallId,
      title: event.toolName,
      name: event.toolName,
      ...(facts.toolKind ? { toolKind: facts.toolKind } : {}),
      status: event.isError ? "failed" : "completed",
      output: facts.output,
      diffs: facts.diffs,
      ...(facts.locations ? { locations: facts.locations } : {}),
      ...(meta ? { meta } : {}),
    });
    return { ...state, entries };
  }
  const card = entries[index] as ToolEntry;
  // 结果是事实源：卡上的流式临时事实以结果重建（meta 整个换新，不叠加），
  // diffs 与位置一并落上——结束即权威，不等结果条目
  entries[index] = {
    ...card,
    status: event.isError ? "failed" : "completed",
    output: facts.output,
    diffs: facts.diffs,
    ...(facts.toolKind ? { toolKind: facts.toolKind } : {}),
    ...(facts.locations ? { locations: facts.locations } : {}),
    ...(meta ? { meta } : {}),
  };
  return { ...state, entries };
}

// --- 通知 -------------------------------------------------------------------

/** 一条通知进转录（notify 请求等）；条目自带 id 的用条目 id，否则本地铸造 */
export function insertNote(
  state: TranscriptState,
  note: { id?: string; severity?: string; text: string; source?: "compaction" },
): TranscriptState {
  if (!note.text) return state;
  const base = flushDraft(state);
  const seq = note.id ? base.seq : base.seq + 1;
  const entries = [...base.entries];
  entries.splice(appendAt(entries), 0, {
    kind: "note",
    id: note.id ?? `notice:${seq}`,
    ...(note.severity ? { severity: note.severity } : {}),
    ...(note.source ? { source: note.source } : {}),
    text: note.text,
  });
  return { ...base, entries, seq };
}

// --- subagent 交付 ------------------------------------------------------------

/**
 * subagent 完成交付的自定义消息类型（pi-harness/src/subagents.ts 的
 * dispatchExtension 经 pi.sendMessage 落消息；contracts/src/zu.ts 有载）。
 * 这一道是「一条正式消息」，走横幅泳道；其余 custom 消息仍是通知。
 */
const SUBAGENT_COMPLETION_TYPE = "zu.subagent.completion";

/** 交付批的来源运行 id（details.runs）；形状不对/缺失给 undefined，不臆造 */
function subagentRunsOf(details: unknown): string[] | undefined {
  if (!details || typeof details !== "object") return undefined;
  const runs = (details as { runs?: unknown }).runs;
  if (!Array.isArray(runs)) return undefined;
  const ids = runs.filter((run): run is string => typeof run === "string" && run.length > 0);
  return ids.length > 0 ? ids : undefined;
}

/**
 * 一条 subagent 交付进转录（实时 message_end 与快照 custom_message 共用）：
 * 落点与通知同款（appendAt，让过尾部排队的乐观行）；空文本且无图片不成行。
 * 实时路径带消息 timestamp（pi.at），快照路径带条目 id（pi.entryId）。
 */
function insertSubagentRow(
  state: TranscriptState,
  facts: { id: string; text: string; runs?: string[]; images?: RpcImageContent[]; at?: number; entryId?: string },
): TranscriptState {
  const images = facts.images ?? [];
  if (!facts.text && images.length === 0) return state;
  const base = flushDraft(state);
  const entries = [...base.entries];
  const pi: PiMeta = {
    ...(facts.at !== undefined ? { at: facts.at } : {}),
    ...(facts.entryId ? { entryId: facts.entryId } : {}),
    settled: true,
  };
  entries.splice(appendAt(entries), 0, {
    kind: "subagent",
    id: facts.id,
    text: facts.text,
    ...(facts.runs ? { runs: facts.runs } : {}),
    ...(images.length > 0 ? { images } : {}),
    pi,
  });
  return { ...base, entries };
}

/**
 * 一次 zu.subagent.completion 交付事件里的来源 runIds（details.runs）；
 * 非交付事件（别的 type / 别的 customType / role 非 custom / 形状不对）给
 * undefined。会话层的交付收敛（sessions.markSubagentRunsDelivered）据此清
 * 暂存卡——customType 判断只在这里做一次，调用方不重复解析。
 *
 * 不看 display：display 只管渲染，custom_message 本体照样进模型上下文，
 * 「模型已读过」的事实与显示无关。
 */
export function deliveredSubagentRuns(event: JsonAgentSessionEvent): string[] | undefined {
  if (event.type !== "message_end") return undefined;
  const message = event.message as { role?: unknown; customType?: unknown; details?: unknown } | null | undefined;
  if (!message || typeof message !== "object") return undefined;
  if (message.role !== "custom" || message.customType !== SUBAGENT_COMPLETION_TYPE) return undefined;
  return subagentRunsOf(message.details);
}

// --- 模型切换分隔行（issues-1209 #3） -------------------------------------------

/** 模型的同一性比较面：分隔行给它的目标，助手行给产出它的模型 */
interface ModelRef {
  provider: string;
  modelId: string;
}

function sameModel(a: ModelRef | undefined, b: ModelRef | undefined): boolean {
  return a !== undefined && b !== undefined && a.provider === b.provider && a.modelId === b.modelId;
}

/** 行对应的模型：分隔行与助手行有，其余没有 */
function modelOfRow(row: Entry): { model: ModelRef; kind: "model" | "assistant" } | undefined {
  if (row.kind === "model") return { model: { provider: row.provider, modelId: row.modelId }, kind: "model" };
  if (row.kind === "assistant" && row.pi?.model) {
    return { model: { provider: row.pi.model.provider, modelId: row.pi.model.id }, kind: "assistant" };
  }
  return undefined;
}

/**
 * 归约一条 model_change。SDK 的 setModel 不做同值判断，重选当前模型、空会话
 * 上恢复上次的选择都会落条目——分隔行只在选择确实变了、且切换之前确有模型
 * 的产出时才出现：
 * - 与待落点的切换是同一个：不变；
 * - 与上一个分隔行是同一个（那之后没再换过）：没有新的切换；
 * - 与最近一次产出的模型是同一个：切回原样，不算切换。
 * 此前没有任何产出时先不判：会话的第一条回复流式中切换，切换之前同样没有
 * 落行的产出——是不是初始选择，等下一条助手行来定（见 placeAssistantRow）。
 * 成行的分隔行先挂在 pendingModel 上等落点。
 */
function reduceModelChange(state: TranscriptState, entry: Extract<SessionEntry, { type: "model_change" }>): TranscriptState {
  const target: ModelRef = { provider: entry.provider, modelId: entry.modelId };
  if (sameModel(state.pendingModel?.row, target)) return state;
  // 从末尾往回找：上一个分隔行的目标、最近一条助手行的模型
  let selected: ModelRef | undefined;
  let produced: ModelRef | undefined;
  for (let index = state.entries.length - 1; index >= 0 && (!selected || !produced); index -= 1) {
    const found = modelOfRow(state.entries[index]!);
    if (!found) continue;
    if (found.kind === "model") selected ??= found.model;
    else produced ??= found.model;
  }
  if (sameModel(selected, target) || sameModel(produced, target)) {
    // 没有新的切换：此前挂着待落点的（选了别的又改了主意）一并清掉
    return state.pendingModel ? { ...state, pendingModel: undefined } : state;
  }
  const at = Date.parse(entry.timestamp);
  return {
    ...state,
    pendingModel: {
      row: { kind: "model", id: entry.id, provider: entry.provider, modelId: entry.modelId, pi: { entryId: entry.id } },
      at: Number.isFinite(at) ? at : undefined,
      // 实时路径上此刻正在流式的草稿就是切换之前的产出；快照重放没有草稿，
      // 在途的那条要等它落进来（见 placeAssistantRow）
      confirmed: produced !== undefined || state.draft !== null,
    },
  };
}

/**
 * 这条助手行是切换之后才开始的那一条吗。助手消息的 timestamp 是它开始的
 * 时刻（请求发出时写入，之后不改），条目的 timestamp 是切换当刻：开始时刻
 * 不早于切换时刻，就是切换之后才开始。时刻缺失一律当作是——分隔行宁可
 * 早落，也不压在切换当刻还在流式的那条回复下方干等。
 */
function startedAfterSwitch(pending: PendingModelChange, row: { pi?: PiMeta }): boolean {
  const since = pending.at;
  const started = row.pi?.at;
  return since === undefined || started === undefined || started >= since;
}

/**
 * 把一条助手行落进 entries 的 at 处，待落点的模型切换据此定位：
 * - 切换之后才开始的一条：分隔行落在同一处、排在它前面，并就此落成行。
 *   若切换此前未经确认（之前没有任何产出），它等的就是会话开头的初始
 *   选择——不成行。
 * - 切换当刻还在流式的旧消息：留在分隔行上方；它正是切换之前的产出，
 *   未确认的切换由它确认。
 */
function placeAssistantRow(state: TranscriptState, entries: Entry[], at: number, row: AssistantEntry): TranscriptState {
  const pending = state.pendingModel;
  if (!pending) {
    entries.splice(at, 0, row);
    return { ...state, entries };
  }
  if (!startedAfterSwitch(pending, row)) {
    entries.splice(at, 0, row);
    return { ...state, entries, pendingModel: pending.confirmed ? pending : { ...pending, confirmed: true } };
  }
  if (!pending.confirmed) {
    entries.splice(at, 0, row);
    return { ...state, entries, pendingModel: undefined };
  }
  entries.splice(at, 0, pending.row, row);
  return { ...state, entries, pendingModel: undefined };
}

// --- settle 与草稿 ----------------------------------------------------------

function flushDraft(state: TranscriptState, exceptId?: string): TranscriptState {
  const draft = state.draft;
  if (!draft || draft.id === exceptId) return state;
  const entries = [...state.entries];
  const settled: AssistantEntry = {
    kind: "assistant",
    id: draft.id,
    text: draft.text,
    ...(draft.thoughts ? { thoughts: draft.thoughts } : {}),
    ...(draft.pi ? { pi: { ...draft.pi } } : {}),
  };
  return { ...placeAssistantRow(state, entries, appendAt(entries), settled), draft: null };
}

function insertAssistantRow(
  state: TranscriptState,
  id: string,
  message: AssistantLike,
  pi: PiMeta,
): TranscriptState {
  const entries = [...state.entries];
  const text = textOfAssistant(message);
  const thoughts = thoughtsOfAssistant(message);
  // 落点：本轮排队的乐观消息之前；再往前让过这条消息自己的工具卡（重载合并
  // 带回来的执行中卡挂在尾部，助手行要落在它们前面，卡才跟着自己的消息）
  const ownCalls = new Set(
    message.content.filter((block) => block.type === "toolCall").map((block) => block.id ?? ""),
  );
  let at = appendAt(entries);
  while (at > 0) {
    const row = entries[at - 1];
    if (row.kind === "tool" && ownCalls.has(row.toolCallId)) {
      at -= 1;
      continue;
    }
    break;
  }
  return placeAssistantRow(
    state,
    entries,
    at,
    {
      kind: "assistant",
      id,
      text,
      ...(thoughts ? { thoughts } : {}),
      pi,
    },
  );
}

/** 消息侧的 pi 元事实；entryId 只有条目路径（快照/entry_appended）才带，settled 在 message_end 即真 */
function piMetaOfMessage(entryId: string | undefined, message: AssistantLike, settled: boolean): PiMeta {
  return {
    ...(message.timestamp !== undefined ? { at: message.timestamp } : {}),
    ...(message.provider && message.model
      ? { model: { provider: message.provider, id: message.model, name: message.model } }
      : {}),
    ...(entryId ? { entryId } : {}),
    ...(settled ? { settled: true } : {}),
    ...(message.durationMs !== undefined ? { durationMs: message.durationMs } : {}),
    ...(message.stopReason ? { stopReason: message.stopReason } : {}),
    ...(message.errorMessage ? { error: message.errorMessage } : {}),
  };
}

// --- 行的摆放 ---------------------------------------------------------------

/**
 * 新行的落点：在本轮运行期间**排队**的乐观用户行之前——流式中发出的消息
 * （steer、follow_up、流式期间的 prompt）属于它打断的那条回复之后，本轮
 * 产出的一切都插在它们前面。空闲时发出的首条消息不标 queued，它的乐观行
 * 无论事件顺序如何都不会被助手行越过。
 */
function appendAt(entries: Entry[]): number {
  let index = entries.length;
  while (index > 0) {
    const row = entries[index - 1];
    if (row.kind !== "user" || !isPendingId(row.id) || !row.queued) break;
    index -= 1;
  }
  return index;
}

function findTool(entries: Entry[], toolCallId: string): number {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const row = entries[index];
    if (row.kind === "tool" && row.toolCallId === toolCallId) return index;
  }
  return -1;
}

/**
 * 快照分支重建出的行 id 集合（与 mergeSnapshot 的重建段同一条 reduceEntry 路）。
 * rewind/retry 失锚剪除的活性真源用重建分支而不是合并后的转录：mergeSnapshot
 * 会把快照覆盖不了的实时行按原样带回，被删的行会以「带回行」的身份在转录里
 * 多活一阵，不能据此判断存活。多跑一遍归约只发生在快照应用（绑定与重取，低频）；
 * 剪除错杀的代价是丢用户批注，取权威源值得。
 */
export function branchRowIds(branch: SessionEntry[]): Set<string> {
  let rebuilt = emptyTranscript();
  for (const entry of branch) rebuilt = reduceEntry(rebuilt, entry);
  return new Set(rebuilt.entries.map((row) => row.id));
}

/**
 * 渲染的行：已落行的条目加草稿；草稿排在本轮排队消息的乐观行之前。
 * 待落点的模型切换排在末尾——除非新模型的草稿已经在写，那就紧贴它上方。
 * TranscriptState 不可变（每次 reduce 产出新对象），按状态身份缓存结果——
 * 一次渲染里同一个状态会被读多次（会话页的多处 entries()），不重复做
 * 全量 map；行的身份也由此稳定（同一状态两次取行是同一数组）。
 */
const rowsCache = new WeakMap<TranscriptState, Entry[]>();
const EMPTY_ROWS: Entry[] = [];

export function transcriptRows(state: TranscriptState | undefined): Entry[] {
  if (!state) return EMPTY_ROWS;
  const cached = rowsCache.get(state);
  if (cached) return cached;
  const entries = state.entries;
  const draftAt = state.draft ? appendAt(entries) : -1;
  const rows: Entry[] =
    draftAt < 0 ? [...entries] : [...entries.slice(0, draftAt), draftEntry(state.draft!), ...entries.slice(draftAt)];
  const pending = state.pendingModel;
  if (pending?.confirmed) {
    const draft = draftAt >= 0 ? (rows[draftAt]! as AssistantEntry) : undefined;
    rows.splice(draft && startedAfterSwitch(pending, draft) ? draftAt : rows.length, 0, pending.row);
  }
  const normalized = rows.map(normalizeEntry);
  rowsCache.set(state, normalized);
  return normalized;
}

function normalizeEntry(entry: Entry): Entry {
  if (entry.kind !== "tool") return entry;
  // 卡可以比一次 schema 变更更长寿（热重载、新构建恢复的旧状态），缺的泳道补默认值
  return { ...entry, output: entry.output ?? "", diffs: entry.diffs ?? [] };
}

/** 流式中的草稿作为可渲染行（永不像已落行那样带键） */
export function draftEntry(draft: TranscriptDraft): AssistantEntry {
  return {
    kind: "assistant",
    id: draft.id,
    text: draft.text,
    ...(draft.thoughts ? { thoughts: draft.thoughts } : {}),
    pi: { ...(draft.pi ?? {}) },
  };
}

// --- 辅助 -------------------------------------------------------------------

/** 消息内容的文本：字符串原样，内容块取 text 块相连 */
export function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  return textOfBlocks(content);
}

/**
 * 消息内容里的图片块（Pi 的 ImageContent 原样）。会话文件是本地受控输入，
 * 但仍按形状验：type 必须是 image、data 非空、mimeType 以 image/ 开头——
 * 拼 data URI 渲染之前就只留下能安全交给 `<img>` 的东西。
 */
export function imagesOfContent(content: unknown): RpcImageContent[] {
  if (!Array.isArray(content)) return [];
  const images: RpcImageContent[] = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const candidate = block as { type?: unknown; data?: unknown; mimeType?: unknown };
    if (candidate.type !== "image" || typeof candidate.data !== "string" || !candidate.data) continue;
    if (typeof candidate.mimeType !== "string" || !candidate.mimeType.startsWith("image/")) continue;
    // SVG 是文档不是位图：不进 <img>（与 Markdown 的 svg 围栏走图片沙箱同一纪律）
    if (/^image\/svg/i.test(candidate.mimeType)) continue;
    images.push({ type: "image", data: candidate.data, mimeType: candidate.mimeType });
  }
  return images;
}

function textOfBlocks(content: unknown): string {
  if (!Array.isArray(content)) {
    if (content && typeof content === "object" && (content as { type?: unknown }).type === "text") {
      return String((content as { text?: unknown }).text ?? "");
    }
    return "";
  }
  let text = "";
  for (const block of content) {
    if (block && typeof block === "object" && (block as { type?: unknown }).type === "text") {
      text += String((block as { text?: unknown }).text ?? "");
    }
  }
  return text;
}

function textOfAssistant(message: AssistantLike): string {
  return message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

function thoughtsOfAssistant(message: AssistantLike): string {
  return message.content
    .filter((block) => block.type === "thinking")
    .map((block) => block.thinking ?? "")
    .join("");
}

/** 乐观行的 id 前缀：本地铸造，用户消息的 message_end 到达时认领重键 */
export function isPendingId(id: string): boolean {
  return id.startsWith("pending:");
}

/** 一行的展示文本（搜索、通知预览用）；未来的行种类自带 text 就用，否则空串 */
export function entryText(entry: Entry): string {
  if (entry.kind === "note") return entry.text;
  if (entry.kind === "tool") return entry.title;
  if (entry.kind === "user" || entry.kind === "assistant" || entry.kind === "subagent") return entry.text;
  const text = (entry as { text?: unknown }).text;
  return typeof text === "string" ? text : "";
}
