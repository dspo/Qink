// pi 格式会话存储（JS 业务层）。architecture.md §15.9 / §18.2 / §20；M10 起为 pi session
// schema v3 的完整保真实现：header + id/parentId 树 + 全 entry 词汇（compaction /
// context_edit / branch_summary / custom / custom_message / label / model_change /
// thinking_level_change / usage / session_info）。
// 引擎只提供机制原语（engine:jsonl 通用 JSONL IO + engine:fs 目录原语）；格式与策略全部在此。
//
// 两条读路径：
//   - buildContextEntries / buildSessionProjection / buildSessionContext：保真读（compaction
//     重建、context_edit append-only 投影、system prompt/tools replay），面向新业务。
//   - loadContext：Anthropic ChatMessage 兼容桥（既有 agent loop 不改仍可 resume）。
//
// 关键不变量：
//   - 写入恒为 append-only：每条 entry 的 parentId = 当前 leaf，自身成为新 leaf；分支仅通过
//     navigateTo/resetLeaf 移动 leaf 后追加实现（不改旧行）。
//   - context_edit 不重写目标行，只在投影期替换/省略；持久前缀字节不变（§20.3）。
//   - compaction 是唯一被许可的前缀重写：重建时用 latest compaction + firstKeptEntryId 之后
//     的保留段。（compaction 策略本身属 M12，本文件只定义重建语义。）
//   - v1（线性无 parentId）→ v2（补 id/parentId 链）→ v3（hookMessage→custom）迁移在
//     读路径自动应用；迁移函数纯、可单测，不改盘上文件。
import { append, read, writeAtomic, exists } from "engine:jsonl";
import { readdir } from "engine:fs";

// ---- 消息形状（Anthropic Messages 方言；pi 会话 entry 承载的就是它）----

export type ChatRole = "user" | "assistant" | "tool";

export interface TextBlock {
  type: "text";
  text: string;
}

export interface ToolUseBlock {
  type: "tool_use";
  id: string;
  name: string;
  input: unknown;
}

export interface ToolResultBlock {
  type: "tool_result";
  tool_use_id: string;
  /** 纯文本（既有形状）或 rich content 块数组（如 text + image，M16-c）。 */
  content: string | ContentBlock[];
  is_error?: boolean;
}

export interface ImageBlock {
  type: "image";
  data: string;
  mimeType: string;
}

/**
 * Anthropic extended thinking 推理块（pi 内容块同形）。
 * signature 为模型返回的签名，工具循环回传必须原样带回（thinking 开启时）；
 * 缺少 signature 的块仅作展示/落盘，不注入 Anthropic wire。
 */
export interface ThinkingBlock {
  type: "thinking";
  thinking: string;
  signature?: string;
}

/** redacted_thinking 块（opaque data 原样回传；不回显思考内容）。 */
export interface RedactedThinkingBlock {
  type: "redacted_thinking";
  data: string;
}

/**
 * 协议级回放状态（OpenAI Responses 等）：承载 provider 返回的原始 output items（reasoning/
 * encrypted_content、function_call id、message phase 等），持久化后下一轮请求原样重放。
 * 不参与 UI 展示/文本投影/压缩摘要；仅对应 wire 的请求构造消费。
 */
export interface ProviderStateBlock {
  type: "provider_state";
  provider: string;
  items: unknown[];
}

/**
 * 工具装载新增 block（M14-b）：wire 上作为尾部 user 消息的 append-only delta 内容，
 * 不修改 system/tools 前缀（architecture.md §20.2）。持久化时以 custom_message 承载，
 * 结构化工具状态另由 system message 的 toolsAdded/toolsRemoved 表达（M10 格式）。
 */
export interface ToolAdditionBlock {
  type: "tool_addition";
  name: string;
  description?: string;
  input_schema?: unknown;
}

/** 工具装载移除 block（M14-b）：与 ToolAdditionBlock 成对，仅携带名称。 */
export interface ToolRemovalBlock {
  type: "tool_removal";
  name: string;
}

export type ContentBlock =
  | TextBlock
  | ToolUseBlock
  | ToolResultBlock
  | ImageBlock
  | ThinkingBlock
  | RedactedThinkingBlock
  | ProviderStateBlock
  | ToolAdditionBlock
  | ToolRemovalBlock;

export interface ChatMessage {
  role: ChatRole;
  content: string | ContentBlock[];
}

// quotes 元素形状（UI 篇 §10 反向契约；业务只透传装配，不强校验）。
type QuotePayload = {
  text?: string;
  comment?: string;
  source?: { rowId?: string; blockId?: string; start?: number; end?: number };
};

/**
 * turn 输入 / 待发队列消息的 wire 装配：引用块文本追加进同一 user 消息。
 * content 保持 string（落盘/缓存路径与既有形状逐位一致）；携图时经
 * buildUserTurnContent 装配为块数组。
 */
export function buildUserTurnMessage(input: string, quotes?: unknown, images?: unknown): ChatMessage {
  return { role: "user", content: buildUserTurnContent(input, quotes, images) };
}

/**
 * user 消息 content 装配（纯函数）：引用块文本追加进正文；images 为空/缺省时返回
 * string（与 buildUserTurnMessage 既有形状**逐字节不变**——无图路径硬约束）；images
 * 非空时返回 [TextBlock(正文非空时), ...ImageBlock] 块数组（纯图无正文 → 只有图块）。
 * images 元素形状不做业务校验（形状守卫归 dispatch 的 queuedInput，此处只透传装配）；
 * 非 image 块/缺字段的元素按原样进入块数组，不静默丢弃（丢图比形状偏差更难排查）。
 */
export function buildUserTurnContent(
  input: string,
  quotes?: unknown,
  images?: unknown,
): string | ContentBlock[] {
  let content = input;
  for (const q of (Array.isArray(quotes) ? quotes : []) as QuotePayload[]) {
    const src = q?.source;
    const where = src
      ? `（引用自 ${String(src.rowId ?? "")}:${String(src.blockId ?? "")}[${String(src.start ?? "")},${String(src.end ?? "")}]）`
      : "";
    content += "\n<quote>" + String(q?.text ?? "") + where +
      (q?.comment ? ` — ${q.comment}` : "") + "</quote>";
  }
  if (!Array.isArray(images) || images.length === 0) return content;
  const blocks: ContentBlock[] = [];
  if (content !== "") blocks.push({ type: "text", text: content });
  for (const image of images as ImageBlock[]) {
    blocks.push({ type: "image", data: image.data, mimeType: image.mimeType });
  }
  return blocks;
}

// ---- pi AgentMessage（session entry.message 的盘上形状）----

/** usage 全量核算字段（§20.4；cost 可选，业务/厂商方言填写）。 */
export interface UsageStats {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  /** cache creation 中 1h TTL 桶（Anthropic 扩展；可选）。 */
  cacheWrite1h?: number;
  /** 推理 token（output 的子集；OpenAI wire 携带，可选，缺省视为 0）。 */
  reasoningTokens?: number;
  totalTokens?: number;
  cost?: number;
}

/** 工具声明（system message 的 toolsAdded 增量；形状对齐 provider tools）。 */
export interface ToolDecl {
  name: string;
  description?: string;
  input_schema?: unknown;
  [key: string]: unknown;
}

/** 命名 prompt sections；null = 该 section 被删除（system message patch 语义）。 */
export type PromptSections = Record<string, string | null>;

export interface UserAgentMessage {
  role: "user";
  content: string | ContentBlock[];
  timestamp?: number;
}

export interface AssistantAgentMessage {
  role: "assistant";
  content: ContentBlock[];
  api?: string;
  provider?: string;
  model?: string;
  usage?: UsageStats;
  stopReason?: string;
  thinkingLevel?: string;
  timestamp?: number;
}

export interface ToolResultAgentMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: ContentBlock[];
  isError?: boolean;
  timestamp?: number;
}

/** 首条 system message 携带完整 sections + tools 声明；后续按名 patch/增删工具。 */
export interface SystemAgentMessage {
  role: "system";
  content: "";
  sections?: PromptSections;
  toolsAdded?: ToolDecl[];
  toolsRemoved?: { name: string }[];
  timestamp?: number;
}

export type AgentMessage =
  | UserAgentMessage
  | AssistantAgentMessage
  | ToolResultAgentMessage
  | SystemAgentMessage;

// ---- pi session schema v3：header / entry 盘上形状 ----

export interface SessionHeader {
  type: "session";
  version: number;
  id: string;
  timestamp: string;
  cwd: string;
  /** fork 来源会话文件路径（普通会话缺省）。 */
  parentSession?: string;
}

/** 所有非 header entry 的公共基底（树 via id/parentId；leaf = 当前追加位置）。 */
export interface EntryBase {
  type: string;
  id: string;
  parentId: string | null;
  timestamp: string;
}

export interface MessageEntry extends EntryBase {
  type: "message";
  message: AgentMessage;
}

export interface ModelChangeEntry extends EntryBase {
  type: "model_change";
  provider: string;
  modelId: string;
}

export interface ThinkingLevelChangeEntry extends EntryBase {
  type: "thinking_level_change";
  thinkingLevel: string;
}

export interface UsageEntry extends EntryBase {
  type: "usage";
  /** 归因 kind（如 "turn"/"tool"/"compaction"）；未知 kind 按普通 usage 处理。 */
  kind: string;
  provider?: string;
  model?: string;
  usage: UsageStats;
}

export interface CompactionEntry extends EntryBase {
  type: "compaction";
  summary: string;
  /** 保留段起点；retain-none 时存自身 id。 */
  firstKeptEntryId: string;
  tokensBefore: number;
  systemMessage?: SystemAgentMessage;
  usage?: UsageStats;
  details?: unknown;
  fromHook?: boolean;
}

export interface ContextEditEntry extends EntryBase {
  type: "context_edit";
  /** 被编辑 entry 的 id（append-only；不重写目标行）。 */
  targetId: string;
  /** null = 从模型上下文省略目标；非 null = 仅替换 content。 */
  replacement: ContentBlock[] | string | null;
}

export interface BranchSummaryEntry extends EntryBase {
  type: "branch_summary";
  /** 被放弃分支的 leaf。 */
  fromId: string;
  summary: string;
  usage?: UsageStats;
  details?: unknown;
  fromHook?: boolean;
}

export interface CustomEntry extends EntryBase {
  type: "custom";
  customType: string;
  data: unknown;
}

export interface CustomMessageEntry extends EntryBase {
  type: "custom_message";
  customType: string;
  content: string | ContentBlock[];
  display?: boolean;
  details?: unknown;
}

export interface LabelEntry extends EntryBase {
  type: "label";
  targetId: string;
  /** undefined/缺省 = 清除该 label。 */
  label?: string;
}

export interface SessionInfoEntry extends EntryBase {
  type: "session_info";
  name: string;
}

export type SessionEntry =
  | MessageEntry
  | ModelChangeEntry
  | ThinkingLevelChangeEntry
  | UsageEntry
  | CompactionEntry
  | ContextEditEntry
  | BranchSummaryEntry
  | CustomEntry
  | CustomMessageEntry
  | LabelEntry
  | SessionInfoEntry;

export type SessionRecord = SessionHeader | SessionEntry;

export interface SessionMeta {
  id?: string;
  cwd?: string;
  path: string;
  version?: number;
  parentSession?: string;
}

/** getTree 的节点：entry + 按文件序的子节点。 */
export interface SessionTreeNode {
  entry: SessionEntry;
  children: SessionTreeNode[];
}

/** buildSessionContext 的产出：LLM message 列表 + replay 出的 prompt/tools + 当前模型态。 */
export interface SessionContext {
  messages: AgentMessage[];
  /** 按 system message 顺序 replay 出的当前 prompt sections（稳定序 = 首次出现序）。 */
  sections: PromptSections;
  /** 按 system message 顺序 replay 出的当前工具声明（增删后）。 */
  tools: ToolDecl[];
  /** 活跃分支上 usage entry 的累计（未知 kind 按普通 usage 计入；不进 LLM 上下文）。 */
  usage: UsageStats;
  provider?: string;
  modelId?: string;
  thinkingLevel?: string;
}

// ---- 基础工具 ----

// 8 位 hex 随机 id（与旧 C++ SessionStore::NewEntryId 同形）
export function genId(): string {
  const hex = "0123456789abcdef";
  let s = "";
  for (let i = 0; i < 8; i++) s += hex[Math.floor(Math.random() * 16)];
  return s;
}

// ISO8601 UTC 毫秒时间戳（与旧 C++ IsoNow 同形：2026-01-01T00:00:00.000Z）
export function isoNow(): string {
  return new Date().toISOString();
}

// ---- pi 格式：session header（version 3）----

// 新建会话文件：写 header；文件已存在则不动（幂等）。
export function createSession(path: string, id: string, cwd: string, parentSession?: string): void {
  if (exists(path)) return;
  const header: SessionHeader = { type: "session", version: 3, id, timestamp: isoNow(), cwd };
  if (parentSession !== undefined) header.parentSession = parentSession;
  append(path, JSON.stringify(header));
}

// ---- 读路径：解析 + 迁移 ----

type RawRecord = Record<string, unknown>;

function isRecord(v: unknown): v is RawRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function cloneRecord(record: RawRecord): RawRecord {
  // JSON 值域深拷贝；undefined 字段在 JSON 语义下本就不可见。
  return JSON.parse(JSON.stringify(record)) as RawRecord;
}

// 8 hex 顺序 id（迁移 v1 时确定性生成；同一文件每次迁移结果一致 → resume 前缀字节稳定）。
function seqHex(n: number): string {
  return (n >>> 0).toString(16).padStart(8, "0");
}

const EPOCH_ISO = new Date(0).toISOString();

/**
 * 纯迁移：v1（线性、无 parentId）→ v2（补 id/parentId 链/时间戳）→ v3
 * （entry type `hookMessage` → `custom`；legacy message role 同名重命名）。
 * 输入为 JSONL 解析后的记录数组（可含 header）；返回新数组，不修改入参。
 * header.version >= 3 时原样返回（当前 thinking.js 线性会话无需迁移即可读）。
 */
export function migrateEntries(records: RawRecord[]): RawRecord[] {
  let headerIdx = -1;
  for (let i = 0; i < records.length; i++) {
    if (records[i].type === "session") {
      headerIdx = i;
      break;
    }
  }
  const srcHeader = headerIdx >= 0 ? records[headerIdx] : null;
  const version =
    srcHeader !== null && typeof srcHeader.version === "number" ? srcHeader.version : 1;
  if (version >= 3) return records;

  const out = records.map(cloneRecord);
  const header = headerIdx >= 0 ? out[headerIdx] : null;

  // v1 → v2：补 id（确定性顺序 hex，跳过已占用）+ 线性 parentId 链（保留已有 parentId）。
  const used = new Set<string>();
  for (const r of out) {
    if (r.type !== "session" && typeof r.id === "string" && r.id !== "") used.add(r.id);
  }
  const fallbackTimestamp =
    header !== null && typeof header.timestamp === "string" ? header.timestamp : EPOCH_ISO;
  let prevId: string | null = null;
  let counter = 0;
  for (const r of out) {
    if (r.type === "session") continue;
    if (typeof r.timestamp !== "string") r.timestamp = fallbackTimestamp;
    if (typeof r.id !== "string" || r.id === "") {
      let candidate = seqHex(++counter);
      while (used.has(candidate)) candidate = seqHex(++counter);
      r.id = candidate;
      used.add(candidate);
    }
    if (typeof r.parentId !== "string" && r.parentId !== null) r.parentId = prevId;
    if (typeof r.id === "string") prevId = r.id;
  }

  // v2 → v3：hookMessage entry type / legacy message role → custom。
  for (const r of out) {
    if (r.type === "hookMessage") r.type = "custom";
    const message = r.message;
    if (isRecord(message) && message.role === "hookMessage") message.role = "custom";
  }
  if (header !== null) header.version = 3;
  return out;
}

// 逐行解析（坏行跳过：不因脏行丢弃整个文件）；随后应用迁移。
function readRecords(path: string): RawRecord[] {
  if (!exists(path)) return [];
  const parsed: RawRecord[] = [];
  for (const line of read(path)) {
    if (!line) continue;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      continue;
    }
    if (isRecord(value) && typeof value.type === "string") parsed.push(value);
  }
  return migrateEntries(parsed);
}

interface SessionFile {
  header: SessionHeader | null;
  entries: SessionEntry[];
}

// 读整文件 → header + 非 header entry（id/parentId 归一：缺失 parentId 视为根）。
function readSession(path: string): SessionFile {
  const records = readRecords(path);
  let header: SessionHeader | null = null;
  const entries: SessionEntry[] = [];
  for (const r of records) {
    if (r.type === "session") {
      if (header === null && typeof r.id === "string") header = r as unknown as SessionHeader;
      continue;
    }
    if (typeof r.id !== "string") continue;
    const parentId = typeof r.parentId === "string" ? r.parentId : null;
    entries.push({ ...r, parentId } as unknown as SessionEntry);
  }
  return { header, entries };
}

// ---- leaf / 树 ----

// 进程内 leaf 导航游标（append-only 文件本身不记录「当前位置」；navigateTo 后追加即分支）。
// 未导航时 leaf = 文件末条 entry（跨进程 resume 的自然语义）。
const leafOverrides = new Map<string, string | null>();

function activeLeaf(entries: SessionEntry[], path: string): string | null {
  if (leafOverrides.has(path)) {
    const override = leafOverrides.get(path) ?? null;
    // 显式新根（null）无条件生效；指向已不存在 entry 的陈旧游标回退到文件末条。
    if (override === null || entries.some((e) => e.id === override)) return override;
    leafOverrides.delete(path);
  }
  let leaf: string | null = null;
  for (const e of entries) leaf = e.id;
  return leaf;
}

function byIdOf(entries: SessionEntry[]): Map<string, SessionEntry> {
  const byId = new Map<string, SessionEntry>();
  for (const e of entries) if (!byId.has(e.id)) byId.set(e.id, e);
  return byId;
}

// leaf→root 回溯后反转为 root→leaf 的活跃分支。
function branchOf(entries: SessionEntry[], leaf: string | null): SessionEntry[] {
  const byId = byIdOf(entries);
  const out: SessionEntry[] = [];
  const seen = new Set<string>();
  let cur = leaf;
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const e = byId.get(cur);
    if (e === undefined) break;
    out.push(e);
    cur = e.parentId;
  }
  return out.reverse();
}

function activeBranch(path: string): SessionEntry[] {
  const file = readSession(path);
  return branchOf(file.entries, activeLeaf(file.entries, path));
}

// 当前 leaf id（文件末条 entry，或 navigateTo/resetLeaf 设定的位置）。缺文件/空 → null。
export function leafId(path: string): string | null {
  const file = readSession(path);
  return activeLeaf(file.entries, path);
}

// 全树（含所有分支）：返回根节点数组，children 按文件序。
export function getTree(path: string): SessionTreeNode[] {
  const { entries } = readSession(path);
  const nodes = new Map<string, SessionTreeNode>();
  for (const e of entries) nodes.set(e.id, { entry: e, children: [] });
  const roots: SessionTreeNode[] = [];
  for (const e of entries) {
    const node = nodes.get(e.id);
    if (node === undefined) continue;
    const parent = e.parentId !== null ? nodes.get(e.parentId) : undefined;
    if (parent !== undefined && parent !== node) parent.children.push(node);
    else roots.push(node);
  }
  return roots;
}

// 移动 leaf 到既有 entry：下一次 append 从该点开新分支（旧行不改）。
export function navigateTo(path: string, id: string): void {
  const { entries } = readSession(path);
  if (!entries.some((e) => e.id === id)) throw new Error("navigateTo: unknown entry id: " + id);
  leafOverrides.set(path, id);
}

// 移动 leaf；id=null 表示下一次 append 成为新根（新会话树）。
export function resetLeaf(path: string, id: string | null): void {
  if (id !== null) navigateTo(path, id);
  else leafOverrides.set(path, null);
}

// ---- 分支读面（P3 泳道 I，edit 命令族的 rowId/turnId 解析与轮定位）----
// 只读：不触碰 leaf 游标，不改盘上字节；append-only 不变量在这里没有写入面。

/**
 * 回放 rowSeq → entry。rowSeq 语义与 C++ SnapshotEntriesOf（ThinkingChannel.h）一致：
 * 非空行 0 起连续编号（含 header 行）。越界 / 命中 header / 行无 id → null
 * （UI 的 live rowId 是 "u"+Date.now()，解析出超界 rowSeq 自然落 null，不抛异常）。
 */
export function entryAtRow(path: string, rowSeq: number): SessionEntry | null {
  const records = readRecords(path);
  if (!Number.isInteger(rowSeq) || rowSeq < 0 || rowSeq >= records.length) return null;
  const record = records[rowSeq];
  if (record.type === "session" || typeof record.id !== "string") return null;
  return record as unknown as SessionEntry;
}

/** 按 id 找 entry（全文件树，不限于活跃分支；未命中 → null）。 */
export function findEntry(path: string, id: string): SessionEntry | null {
  const { entries } = readSession(path);
  return entries.find((e) => e.id === id) ?? null;
}

/** 活跃分支 entries（root→leaf；调用方在 navigateTo **之前**读 = 被弃分支全量）。 */
export function activeBranchEntries(path: string): SessionEntry[] {
  return activeBranch(path);
}

/** 活跃分支上的 user message entries（root→leaf；轮定位 = 第 n 条 user 消息，1 起）。 */
export function userMessagesOnBranch(path: string): MessageEntry[] {
  const out: MessageEntry[] = [];
  for (const e of activeBranch(path)) {
    if (e.type === "message" && e.message.role === "user") out.push(e);
  }
  return out;
}

/** message entry 的纯文本投影（string content 直取；块数组取 text 块按序拼接）。 */
export function messageTextOf(entry: SessionEntry | null): string {
  if (entry === null || entry.type !== "message") return "";
  const content = entry.message.content;
  if (typeof content === "string") return content;
  const texts: string[] = [];
  for (const block of content) {
    if (block.type === "text") texts.push(block.text);
  }
  return texts.join("\n");
}

// ---- 写路径：通用 entry + typed helpers ----

// 追加任意 entry：分配 id，parentId = 当前 leaf，timestamp = now；返回新 id（新 leaf）。
export function appendEntry<T extends { type: string }>(path: string, entry: T): string {
  if (entry.type === "session") {
    throw new Error("appendEntry: header is created by createSession");
  }
  const id = genId();
  const parentId = leafId(path);
  const timestamp = isoNow();
  const payload: Record<string, unknown> = {};
  const src = entry as unknown as Record<string, unknown>;
  for (const key of Object.keys(src)) {
    if (key === "type" || key === "id" || key === "parentId" || key === "timestamp") continue;
    payload[key] = src[key];
  }
  append(path, JSON.stringify({ type: entry.type, id, parentId, timestamp, ...payload }));
  leafOverrides.set(path, id);
  return id;
}

// Anthropic tool_result block content（string | rich blocks）→ pi toolResult message content blocks。
function toolResultBlocks(block: ToolResultBlock): ContentBlock[] {
  if (typeof block.content === "string") return [{ type: "text", text: block.content }];
  return block.content;
}

// pi toolResult content blocks → Anthropic tool_result content：全 text 时折叠为字符串
// （与既有 resume 前缀逐字节一致）；含图像等非文本块时保留块数组。图像块按持久化时
// 的 base64 原样重放（不重编码），resume 的 wire 前缀与 live 一致（§20 不变量）。
function toolResultContent(blocks: ContentBlock[]): string | ContentBlock[] {
  if (blocks.every((b) => b.type === "text")) {
    return blocks.map((b) => (b.type === "text" ? b.text : "")).join("\n");
  }
  return blocks;
}

// 从活跃分支的 assistant tool_use 反查工具名（tool_result 块本身不带 name）。
function toolNamesOnBranch(path: string): Map<string, string> {
  const names = new Map<string, string>();
  for (const e of activeBranch(path)) {
    if (e.type !== "message" || e.message.role !== "assistant") continue;
    for (const b of e.message.content) {
      if (b.type === "tool_use") names.set(b.id, b.name);
    }
  }
  return names;
}

function userFromChat(message: ChatMessage): UserAgentMessage {
  const src = message as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "role" || key === "content") continue;
    out[key] = src[key];
  }
  return { role: "user", content: message.content, ...out } as unknown as UserAgentMessage;
}

function assistantFromChat(message: ChatMessage): AssistantAgentMessage {
  const src = message as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(src)) {
    if (key === "role" || key === "content") continue;
    out[key] = src[key];
  }
  const content =
    typeof src.content === "string"
      ? ([{ type: "text", text: src.content }] as ContentBlock[])
      : (src.content as ContentBlock[]);
  return { role: "assistant", content, ...out } as unknown as AssistantAgentMessage;
}

function toolResultFromChat(
  block: ToolResultBlock,
  toolName: string
): ToolResultAgentMessage {
  return {
    role: "toolResult",
    toolCallId: block.tool_use_id,
    toolName,
    content: toolResultBlocks(block),
    isError: block.is_error === true,
  };
}

/**
 * 兼容桥：既有 agent 的 Anthropic 形状 ChatMessage → pi message entry。
 * - assistant → pi assistant（content 字符串归一为 text block；model/stopReason 等元数据保留）
 * - user 且 content 全为 tool_result 块 → 每个 tool_use_id 一条 pi toolResult entry
 *   （toolName 从活跃分支上对应的 assistant tool_use 反查）
 * - 其余 user → pi user
 * - legacy role "tool"（旧会话方言）原样承载
 * 返回最后一条 entry 的 id（即新 leaf）。
 */
export function appendMessage(path: string, message: ChatMessage | AgentMessage): string {
  const role = (message as { role?: unknown }).role;
  if (role === "toolResult") {
    return appendEntry(path, { type: "message", message: message as ToolResultAgentMessage });
  }
  if (role === "assistant") {
    return appendEntry(path, { type: "message", message: assistantFromChat(message as ChatMessage) });
  }
  if (role === "system") {
    return appendEntry(path, { type: "message", message: message as SystemAgentMessage });
  }
  if (role === "user") {
    const content = (message as UserAgentMessage).content;
    if (
      Array.isArray(content) &&
      content.length > 0 &&
      content.every((b) => b.type === "tool_result")
    ) {
      const names = toolNamesOnBranch(path);
      let last = "";
      for (const block of content as ToolResultBlock[]) {
        last = appendEntry(path, {
          type: "message",
          message: toolResultFromChat(block, names.get(block.tool_use_id) ?? ""),
        });
      }
      return last;
    }
    return appendEntry(path, { type: "message", message: userFromChat(message as ChatMessage) });
  }
  // legacy "tool" role（旧 thinking.js 会话）：按 message 原样承载，读回仍为 tool。
  return appendEntry(path, { type: "message", message: message as unknown as AgentMessage });
}

export interface CompactionInput {
  summary: string;
  firstKeptEntryId: string;
  tokensBefore: number;
  systemMessage?: SystemAgentMessage;
  usage?: UsageStats;
  details?: unknown;
  fromHook?: boolean;
}

export function appendCompaction(path: string, input: CompactionInput): string {
  return appendEntry(path, { type: "compaction", ...input });
}

export interface ContextEditInput {
  targetId: string;
  replacement: ContentBlock[] | string | null;
}

export function appendContextEdit(path: string, input: ContextEditInput): string {
  return appendEntry(path, { type: "context_edit", ...input });
}

export interface BranchSummaryInput {
  fromId: string;
  summary: string;
  usage?: UsageStats;
  details?: unknown;
  fromHook?: boolean;
}

// 分支摘要：调用方先把 leaf 移到继续点（navigateTo），parentId 即该继续点；
// fromId 记录被放弃分支的 leaf。
export function appendBranchSummary(path: string, input: BranchSummaryInput): string {
  return appendEntry(path, { type: "branch_summary", ...input });
}

export interface CustomEntryInput {
  customType: string;
  data: unknown;
}

export function appendCustomEntry(path: string, input: CustomEntryInput): string {
  return appendEntry(path, { type: "custom", ...input });
}

export interface CustomMessageInput {
  customType: string;
  content: string | ContentBlock[];
  display?: boolean;
  details?: unknown;
}

export function appendCustomMessage(path: string, input: CustomMessageInput): string {
  return appendEntry(path, { type: "custom_message", ...input });
}

export interface UsageInput {
  kind: string;
  provider?: string;
  model?: string;
  usage: UsageStats;
}

export function appendUsage(path: string, input: UsageInput): string {
  return appendEntry(path, { type: "usage", ...input });
}

export interface LabelInput {
  targetId: string;
  label?: string;
}

export function appendLabel(path: string, input: LabelInput): string {
  return appendEntry(path, { type: "label", ...input });
}

export function appendModelChange(path: string, provider: string, modelId: string): string {
  return appendEntry(path, { type: "model_change", provider, modelId });
}

export function appendThinkingLevelChange(path: string, thinkingLevel: string): string {
  return appendEntry(path, { type: "thinking_level_change", thinkingLevel });
}

export function appendSessionInfo(path: string, name: string): string {
  return appendEntry(path, { type: "session_info", name });
}

// ---- 重建：compaction 选择 ----

// 活跃分支 → 模型上下文 entry 选择（root→leaf 顺序）：
// 无 compaction → 全分支；有则取 latest compaction 为首，续 firstKeptEntryId 起的保留段
// （跳过保留段内的 system/更早 compaction），再接 compaction 之后的 entry。
function contextEntriesOf(branch: SessionEntry[]): SessionEntry[] {
  let latest: CompactionEntry | null = null;
  let latestIdx = -1;
  for (let i = 0; i < branch.length; i++) {
    const e = branch[i];
    if (e.type === "compaction") {
      latest = e;
      latestIdx = i;
    }
  }
  if (latest === null) return branch;

  let keptIdx = -1;
  for (let i = 0; i < branch.length; i++) {
    if (branch[i].id === latest.firstKeptEntryId) {
      keptIdx = i;
      break;
    }
  }

  const out: SessionEntry[] = [latest];
  if (keptIdx >= 0 && keptIdx < latestIdx) {
    for (let i = keptIdx; i < latestIdx; i++) {
      const e = branch[i];
      if (e.type === "compaction") continue;
      if (e.type === "message" && e.message.role === "system") continue;
      out.push(e);
    }
  }
  for (let i = latestIdx + 1; i < branch.length; i++) out.push(branch[i]);
  return out;
}

// ---- 重建：context_edit 投影 ----

function replaceMessageContent(
  message: AgentMessage,
  replacement: ContentBlock[] | string
): AgentMessage {
  const role = (message as { role?: string }).role;
  if (role === "system") return message; // system prompt 走 sections patch，不做 content 替换
  const content: string | ContentBlock[] =
    typeof replacement === "string" && role !== "user"
      ? [{ type: "text", text: replacement }]
      : replacement;
  return { ...(message as unknown as Record<string, unknown>), content } as unknown as AgentMessage;
}

// 对选择后的 entry 应用活跃分支上的 latest context_edit（同 target 后来者胜）：
// null → 省略；非 null → 仅替换 content（role/metadata 保留；assistant/toolResult 的字符串
// 归一为一个 text block）。原始 entry 不变。
function projectEntries(selected: SessionEntry[], branch: SessionEntry[]): SessionEntry[] {
  const edits = new Map<string, ContextEditEntry>();
  for (const e of branch) {
    if (e.type === "context_edit") edits.set(e.targetId, e);
  }
  if (edits.size === 0) return selected;

  const out: SessionEntry[] = [];
  for (const entry of selected) {
    const edit = edits.get(entry.id);
    if (edit === undefined) {
      out.push(entry);
      continue;
    }
    if (edit.replacement === null) continue; // 从模型上下文省略
    if (entry.type === "message") {
      out.push({ ...entry, message: replaceMessageContent(entry.message, edit.replacement) });
    } else if (entry.type === "custom_message") {
      out.push({ ...entry, content: edit.replacement });
    } else {
      // 非 content-bearing entry：保持原样（编辑只对内容型 entry 有意义）。
      out.push(entry);
    }
  }
  return out;
}

// ---- 重建：LLM 上下文 ----

function summaryMessage(summary: string): UserAgentMessage {
  return { role: "user", content: summary };
}

function addTool(tools: ToolDecl[], decl: ToolDecl): void {
  const idx = tools.findIndex((t) => t.name === decl.name);
  if (idx >= 0) tools[idx] = decl;
  else tools.push(decl);
}

function removeTool(tools: ToolDecl[], name: string): void {
  const idx = tools.findIndex((t) => t.name === name);
  if (idx >= 0) tools.splice(idx, 1);
}

// 选择后的 entry → AgentMessage 列表 + system prompt/tools replay + 模型态。
function contextOf(entries: SessionEntry[], branch: SessionEntry[]): SessionContext {
  const messages: AgentMessage[] = [];
  const sections: PromptSections = {};
  const tools: ToolDecl[] = [];
  let sectionsInitialized = false;

  const applySystem = (m: SystemAgentMessage): void => {
    if (m.sections !== undefined) {
      if (!sectionsInitialized) {
        for (const key of Object.keys(sections)) delete sections[key];
        sectionsInitialized = true;
      }
      for (const [key, value] of Object.entries(m.sections)) {
        if (value === null) delete sections[key];
        else sections[key] = value;
      }
    }
    if (m.toolsRemoved !== undefined) {
      for (const t of m.toolsRemoved) removeTool(tools, t.name);
    }
    if (m.toolsAdded !== undefined) {
      for (const t of m.toolsAdded) addTool(tools, t);
    }
  };

  for (const e of entries) {
    switch (e.type) {
      case "message": {
        messages.push(e.message);
        if (e.message.role === "system") applySystem(e.message);
        break;
      }
      case "compaction": {
        if (e.systemMessage !== undefined) {
          messages.push(e.systemMessage);
          applySystem(e.systemMessage);
        }
        messages.push(summaryMessage(e.summary));
        break;
      }
      case "branch_summary": {
        messages.push(summaryMessage(e.summary));
        break;
      }
      case "custom_message": {
        messages.push({ role: "user", content: e.content });
        break;
      }
      default:
        break; // usage/custom/label/model_change/thinking_level_change/session_info/context_edit
    }
  }

  let provider: string | undefined;
  let modelId: string | undefined;
  let thinkingLevel: string | undefined;
  const usage: UsageStats = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  for (const e of branch) {
    if (e.type === "model_change") {
      provider = e.provider;
      modelId = e.modelId;
    } else if (e.type === "thinking_level_change") {
      thinkingLevel = e.thinkingLevel;
    } else if (e.type === "usage") {
      usage.input += e.usage.input ?? 0;
      usage.output += e.usage.output ?? 0;
      usage.cacheRead += e.usage.cacheRead ?? 0;
      usage.cacheWrite += e.usage.cacheWrite ?? 0;
      if (e.usage.cacheWrite1h !== undefined) {
        usage.cacheWrite1h = (usage.cacheWrite1h ?? 0) + e.usage.cacheWrite1h;
      }
      if (e.usage.reasoningTokens !== undefined) {
        usage.reasoningTokens = (usage.reasoningTokens ?? 0) + e.usage.reasoningTokens;
      }
      if (e.usage.totalTokens !== undefined) {
        usage.totalTokens = (usage.totalTokens ?? 0) + e.usage.totalTokens;
      }
      if (e.usage.cost !== undefined) usage.cost = (usage.cost ?? 0) + e.usage.cost;
    }
  }

  return { messages, sections, tools, usage, provider, modelId, thinkingLevel };
}

// 活跃分支（root→leaf）的 entry 选择：尊重 latest compaction（firstKeptEntryId 保留段）。
export function buildContextEntries(path: string): SessionEntry[] {
  return contextEntriesOf(activeBranch(path));
}

// 上下文投影：选择后应用 latest context_edit（append-only；原始 entry 不改）。
export function buildSessionProjection(path: string): SessionEntry[] {
  const branch = activeBranch(path);
  return projectEntries(contextEntriesOf(branch), branch);
}

// LLM 上下文重建：message/compaction/branch_summary/custom_message → AgentMessage；
// usage/custom/label/model_change/thinking_level_change/session_info/context_edit 不进上下文。
// 同时 replay system message 得当前 sections/tools，并取 path 上最新模型/思考档。
export function buildSessionContext(path: string): SessionContext {
  const branch = activeBranch(path);
  const projected = projectEntries(contextEntriesOf(branch), branch);
  return contextOf(projected, branch);
}

/**
 * 活跃分支上指定 customType 的最新 custom entry（不进 LLM 上下文的状态读路径，如
 * M15-c 路由态）。不走 compaction 选择：状态类 custom entry 应跨压缩存活；无匹配 → null。
 */
export function latestCustomEntry(path: string, customType: string): CustomEntry | null {
  const branch = activeBranch(path);
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i];
    if (entry.type === "custom" && entry.customType === customType) return entry;
  }
  return null;
}

// ---- 兼容桥：Anthropic ChatMessage[]（既有 agent loop 不感知 pi 保真结构）----

// pi AgentMessage → Anthropic 形状 ChatMessage（toolResult/system 由调用方聚合/过滤）。
function toChatMessage(message: AgentMessage): ChatMessage {
  const role = (message as { role?: string }).role;
  if (role === "assistant") {
    const src = message as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      if (key === "role" || key === "content") continue;
      out[key] = src[key];
    }
    return { role: "assistant", content: message.content, ...out } as unknown as ChatMessage;
  }
  if (role === "user") {
    const src = message as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(src)) {
      if (key === "role" || key === "content") continue;
      out[key] = src[key];
    }
    return { role: "user", content: message.content, ...out } as unknown as ChatMessage;
  }
  // legacy role "tool"（旧会话）原样返回。
  return message as unknown as ChatMessage;
}

/**
 * 既有 agent 的读路径：buildSessionContext → ChatMessage[]。
 * - toolResult entries（同批连续）聚合为一条 user 消息，content 为 tool_result 块（保持模型序）
 * - system message 不进 chat 数组（agent 自带 system 字符串；prompt/tools replay 由
 *   buildSessionContext 的 sections/tools 提供）
 * 内容与顺序与 live 内存消息序列一致 → resume 的 wire 前缀字节稳定（§20）。
 */
export function loadContext(path: string): ChatMessage[] {
  const context = buildSessionContext(path);
  const out: ChatMessage[] = [];
  let pending: ToolResultBlock[] | null = null;

  const flushToolResults = (): void => {
    if (pending === null) return;
    out.push({ role: "user", content: pending });
    pending = null;
  };

  for (const message of context.messages) {
    if (message.role === "toolResult") {
      if (pending === null) pending = [];
      pending.push({
        type: "tool_result",
        tool_use_id: message.toolCallId,
        content: toolResultContent(message.content),
        is_error: message.isError === true,
      });
      continue;
    }
    flushToolResults();
    if (message.role === "system") continue; // system prompt 不入 chat 数组
    out.push(toChatMessage(message));
  }
  flushToolResults();
  return out;
}

// 读 header → { id, cwd, path, version, parentSession? }（无 header → null）
export function meta(path: string): SessionMeta | null {
  const { header } = readSession(path);
  if (header === null) return null;
  const out: SessionMeta = { id: header.id, cwd: header.cwd, path, version: header.version };
  if (header.parentSession !== undefined) out.parentSession = header.parentSession;
  return out;
}

// 枚举目录下 *.jsonl，逐个读 header → [{ id, cwd, path, version?, parentSession? }]
export function listSessions(dir: string): SessionMeta[] {
  const out: SessionMeta[] = [];
  for (const name of readdir(dir)) {
    if (!name.endsWith(".jsonl")) continue;
    const p = dir + "/" + name;
    const m = meta(p);
    if (m && m.id !== undefined) out.push(m);
  }
  return out;
}

// ---- fork / clone ----

export interface ForkOptions {
  /** 从该 entry 截断（含）；缺省 = 源会话当前 leaf（即完整 clone）。 */
  fromId?: string;
}

/**
 * fork：把源会话选定历史（root→fromId，缺省 leaf）复制到新文件。header 全新
 * （新 id/timestamp + parentSession = 源路径）；entry id/parentId 原样保留（引用型字段
 * ——context_edit.targetId、compaction.firstKeptEntryId——继续有效）。
 * 目标文件已存在 → 抛错（不静默覆盖）。返回新 session id。
 */
export function forkSession(srcPath: string, dstPath: string, options?: ForkOptions): string {
  const src = readSession(srcPath);
  if (src.header === null) throw new Error("forkSession: source session has no header");
  if (exists(dstPath)) throw new Error("forkSession: destination exists: " + dstPath);

  const fromId = options?.fromId ?? activeLeaf(src.entries, srcPath);
  if (options?.fromId !== undefined && !src.entries.some((e) => e.id === options.fromId)) {
    throw new Error("forkSession: unknown fromId: " + options.fromId);
  }
  const branch = fromId !== null ? branchOf(src.entries, fromId) : [];

  const id = genId();
  const header: SessionHeader = {
    type: "session",
    version: 3,
    id,
    timestamp: isoNow(),
    cwd: src.header.cwd,
    parentSession: srcPath,
  };
  const lines = [JSON.stringify(header)];
  for (const e of branch) lines.push(JSON.stringify(e));
  writeAtomic(dstPath, lines.join("\n") + "\n");
  leafOverrides.delete(dstPath);
  return id;
}

// 合并相邻同角色消息（失败 turn 可能留下孤儿 user 消息，避免破坏 user/assistant 交替）
export function normalizeMessages(
  msgs: ChatMessage[]
): { role: ChatRole; content: ContentBlock[] }[] {
  const out: { role: ChatRole; content: ContentBlock[] }[] = [];
  for (const m of msgs) {
    const content: ContentBlock[] = Array.isArray(m.content)
      ? m.content
      : [{ type: "text", text: String(m.content) }];
    const last = out[out.length - 1];
    if (last && last.role === m.role) {
      last.content = last.content.concat(content);
    } else {
      out.push({ role: m.role, content });
    }
  }
  return out;
}
