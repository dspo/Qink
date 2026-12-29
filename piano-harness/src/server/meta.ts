/**
 * piano 自有文档与标题/摘要派生（docs/piano-protocol.md §7）。
 *
 * - `PianoMetaDoc`：会话标题的唯一存放处（`{ title?, key?, forkOrigin? }`，latest-only，
 *   fork 从 initial 起一份空白——fork 不继承标题/键；forkOrigin 由 fork 的创建提交
 *   写入）。定义形状由契约钉死，不得改名。创建发生在 `openPianoHarness` 的
 *   `conversationCreated` 钩子里（每个新建/分叉会话的创建提交内），本模块只供定义与读取。
 * - 标题缺省回落：首条 `pi.user` 的文本截断 60 字符。
 */

import { AgentDoc, defineDoc, LiveDoc, type ConversationId, type ConversationRecord, type EntryRecord, type Tx } from "@earendil-works/pi-durable";
import type { JsonObject } from "@earendil-works/pi-durable";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { isRecord } from "./util";

/** fork 来源标注（契约 §5 fork options.reason；graph 的 fork 边标签，§12）。 */
export interface ForkOrigin {
  conversationId: number;
  entryId: number;
  reason: string;
  /** piano.meta 的值是 JsonObject（索引签名是文档令牌的约束）。 */
  [key: string]: JsonValue;
}

/** piano.meta 的值：会话标题 + 宿主铸造的会话键 + fork 来源标注。读写在 meta.ts 内经访问器。 */
export interface PianoMetaState {
  title?: string;
  /** 宿主铸造的稳定会话键（`piano:<containerId>-<n>`）；创建提交写入，其后只读。 */
  key?: string;
  /** 分叉来源（来源会话、分叉点、原因）；fork 的创建提交写入，其后只读。 */
  forkOrigin?: ForkOrigin;
}

/**
 * piano.meta 文档令牌；定义与 docs/piano-protocol.md §7 逐字一致。
 * `defineDoc`/令牌的泛型约束是 strict JsonObject（可选属性语法与 index
 * signature 不合），这里以 JsonObject 定义、令牌按 `{ title: string; key: string }`
 * 断言，可空性收口在 readTitle/writeTitle/readKey/writeKey 访问器里——
 * JSON 契约边界的单点断言。
 */
export const PianoMetaDoc = defineDoc<JsonObject>({
  kind: "piano.meta",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({}),
  checkpointWhen: () => false,
}) as unknown as import("@earendil-works/pi-durable").ConversationDocToken<{ title: string; key: string; forkOrigin: ForkOrigin }>;

/** 读标题（absent/非字符串 → undefined）。 */
export async function readTitle(tx: Tx, conversationId: ConversationId): Promise<string | undefined> {
  const value: unknown = (await tx.doc(PianoMetaDoc, conversationId)).title;
  return typeof value === "string" ? value : undefined;
}

/** 写标题（创建提交 / setTitle 共用）。 */
export async function writeTitle(tx: Tx, conversationId: ConversationId, title: string): Promise<void> {
  (await tx.doc(PianoMetaDoc, conversationId)).title = title;
}

/** 读会话键（absent/非字符串 → undefined）。 */
export async function readKey(tx: Tx, conversationId: ConversationId): Promise<string | undefined> {
  const value: unknown = (await tx.doc(PianoMetaDoc, conversationId)).key;
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** 写会话键（只在创建提交里写一次；此后不改）。 */
export async function writeKey(tx: Tx, conversationId: ConversationId, key: string): Promise<void> {
  (await tx.doc(PianoMetaDoc, conversationId)).key = key;
}

/** 读 fork 来源（absent/形状不对 → undefined）。 */
export async function readForkOrigin(tx: Tx, conversationId: ConversationId): Promise<ForkOrigin | undefined> {
  const value: unknown = (await tx.doc(PianoMetaDoc, conversationId)).forkOrigin;
  if (!isRecord(value)) return undefined;
  const { conversationId: parent, entryId, reason } = value;
  if (typeof parent !== "number" || typeof entryId !== "number" || typeof reason !== "string") return undefined;
  return { conversationId: parent, entryId, reason };
}

/** 写 fork 来源（fork 的创建提交里写一次；此后不改）。 */
export async function writeForkOrigin(tx: Tx, conversationId: ConversationId, origin: ForkOrigin): Promise<void> {
  (await tx.doc(PianoMetaDoc, conversationId)).forkOrigin = origin;
}

/** 标题截断上限（契约：首条用户输入文本截断 60 字符）。 */
const TITLE_FALLBACK_LIMIT = 60;

/** 文本串按上限截断（不省略号，纯截断）。 */
export function truncateTitle(text: string): string {
  return text.length > TITLE_FALLBACK_LIMIT ? text.slice(0, TITLE_FALLBACK_LIMIT) : text;
}

/** UserMessage content 里的纯文本拼接（字符串 content 原样；image/thinking 块忽略）。 */
function userEntryText(entry: EntryRecord): string {
  const message: unknown = entry.model?.[0];
  if (!isRecord(message) || message.role !== "user") return "";
  const content: unknown = message.content;
  if (typeof content === "string") return content;
  const texts: string[] = [];
  if (Array.isArray(content)) {
    for (const block of content) {
      const candidate: unknown = block;
      if (isRecord(candidate) && candidate.type === "text" && typeof candidate.text === "string") {
        texts.push(candidate.text);
      }
    }
  }
  return texts.join("");
}

/** 契约 §4 的 ConversationSummary（线形状，id 为 durable 数值 id）。 */
export interface ConversationSummary {
  id: number;
  title: string;
  key?: string;
  cwd?: string;
  model?: { provider: string; modelId: string };
  parent?: { conversationId: number; at: number };
  /** fork 来源标注（§5 fork 的 reason；graph fork 边的人类标签，§12）。仅分叉会话带。 */
  forkOrigin?: ForkOrigin;
  newestEntryId?: number;
  busy: boolean;
  /** 子会话标记（仅子会话带，随带 parentConversationId；非子会话两字段都省略）。 */
  child?: true;
  parentConversationId?: number;
}

/** 对子会话的写操作统一错误（channel 频道 op 与 process conversations.setTitle 共用）。 */
export const CHILD_SESSION_READ_ONLY = "子会话只读";

/** 在事务内构造一个会话的摘要（conversations.list / create / fork 共用）。 */
export async function conversationSummary(tx: Tx, record: ConversationRecord): Promise<ConversationSummary> {
  const [newestEntryId, title, key, forkOrigin, agent, live] = [
    await tx.latestEntryId(record.id),
    await conversationTitle(tx, record.id),
    await readKey(tx, record.id),
    await readForkOrigin(tx, record.id),
    await tx.doc(AgentDoc, record.id),
    await tx.doc(LiveDoc, record.id),
  ];
  // 子会话 = ConversationRecord.owner 在场（subagent 工具的 task 持有创建）；父会话 id 在 owner 边上
  const child = record.owner !== undefined;
  return {
    id: record.id,
    title,
    ...(key !== undefined ? { key } : {}),
    ...(agent.cwd !== undefined ? { cwd: agent.cwd } : {}),
    ...(agent.model !== undefined ? { model: { ...agent.model } } : {}),
    ...(record.parent !== undefined
      ? { parent: { conversationId: record.parent.conversationId, at: record.parent.at } }
      : {}),
    ...(forkOrigin !== undefined ? { forkOrigin } : {}),
    ...(newestEntryId !== undefined ? { newestEntryId } : {}),
    busy: live.run !== undefined,
    ...(child ? { child: true as const, parentConversationId: record.owner.conversationId } : {}),
  };
}

/**
 * key → conversationId 的进程内索引（契约 §5：首用时扫一遍 conversations 建
 * 立，create/fork 命中时登记；attach 不再每次扫描）。单进程单写者（§8），
 * 无失效问题。
 */
export class ConversationKeyIndex {
  private readonly map = new Map<string, ConversationId>();
  private built = false;

  constructor(private readonly harness: import("@earendil-works/pi-durable").Harness) {}

  /** 首用建索引：扫全部会话，读各 piano.meta.key。 */
  async ensureBuilt(): Promise<void> {
    if (this.built) return;
    await this.harness.commit(async (tx) => {
      const page = await tx.scanConversations({ order: "ascending" }, 10_000, undefined);
      for (const record of page.items) {
        const key = await readKey(tx, record.id);
        if (key !== undefined && !this.map.has(key)) this.map.set(key, record.id);
      }
    }, BACKGROUND_CONTEXT);
    this.built = true;
  }

  has(key: string): boolean {
    return this.map.has(key);
  }

  idOf(key: string): ConversationId | undefined {
    return this.map.get(key);
  }

  register(key: string, conversationId: ConversationId): void {
    this.map.set(key, conversationId);
  }
}

/**
 * 会话标题：piano.meta 在场即其 title；否则首条 pi.user 文本截断。
 * 在事务内读（conversations.list / fork 的摘要构造共用）。
 */
export async function conversationTitle(tx: Tx, conversationId: ConversationId): Promise<string> {
  const stored = await readTitle(tx, conversationId);
  if (stored !== undefined && stored !== "") return stored;
  const page = await tx.scanEntries({ conversationId, order: "ascending" }, 200, undefined);
  for (const entry of page.items) {
    if (entry.kind !== "pi.user") continue;
    const text = userEntryText(entry);
    if (text !== "") return truncateTitle(text);
  }
  return "";
}
