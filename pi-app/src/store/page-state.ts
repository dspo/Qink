/**
 * 页面状态（page state）：页面被卸载（隐藏即卸载）或重载后还要接着用的东西。
 *
 * 宿主 SheetBridge.pageState 是 per-sheet 的一份不透明文本槽（跨页面重载还在——
 * 桥随 WebAppSheet 存活、卸载只拆 WebEngineView；sheet 关闭随桥销毁；只在内存，
 * 应用重启清空）。本模块把它读写作一份 JSON：
 *
 * - composer 未完成的输入：草稿、就绪附件、对话批注作用域（quotes）、计划节追加
 *   草稿、委派面板草稿。纯 UI 态（openSection / planInline / pendingSubmit /
 *   notice）不存——它们随桥撤下（docs/composer-dock.md §5 的 unbind 取舍）。
 * - 失败的消息行：快照里没有的乐观用户行（pending: 前缀）与错误文案。页面重载后
 *   这些行仍画在转录里，错误行与「重试」还在；重试会把它们重发（sessions.ts 的
 *   retrySession）。
 *
 * 不存：staging 队列（投递承诺，随桥撤下）、ask 卡草稿、loadout 开合等 UI 态。
 */
import type { RpcImageContent, UserSelectQuote } from "@steer/pi-contracts";
import { restoreComposerState, type ComposerState } from "./composer";
import { restoreSelectionComments, type SelectionCommentItem } from "./selection-comments";
import type { UserEntry } from "./transcript";

/** 当前文档版本（v 不是 1 的文档整份忽略：旧的/坏的不猜着读） */
const PAGE_STATE_VERSION = 1;

/** 恢复出来的乐观行 id 前缀（isPendingId 认得；与 sessions 铸的 pending:<n> 不撞号） */
export const RESTORED_ROW_PREFIX = "pending:restored:";

/** 一次落笔的快照原料（sessions.ts 从各 store 现取） */
export interface PageStateSnapshot {
  composer: ComposerState;
  quotes: readonly SelectionCommentItem[];
  /** 转录里还没被后端认领的乐观用户行（pending: 前缀） */
  failedRows: readonly UserEntry[];
  /** 视图上的错误文案（失败的消息行随之展示；没有则不带） */
  error?: string;
}

/** 持久化的 composer 未完成输入（纯 UI 态不在这里） */
interface PersistedComposer {
  draft?: string;
  attachments?: Array<{ id: string; image: RpcImageContent }>;
  planAddDrafts?: Record<string, string>;
  dispatch?: { agent?: string; task?: string; model?: string; thinking?: string };
}

/** 持久化的一条失败行（id 不存：恢复时另铸 pending:restored:<n>，不与新乐观行撞号） */
interface PersistedFailedRow {
  text: string;
  images?: RpcImageContent[];
  quotes?: UserSelectQuote[];
  queued?: boolean;
  invocation?: UserEntry["invocation"];
}

interface PageStateDocument {
  v: number;
  composer?: PersistedComposer;
  quotes?: SelectionCommentItem[];
  failed?: { rows: PersistedFailedRow[]; error?: string };
}

/**
 * 快照 → 落盘文本。什么都没存返回空串（宿主槽清空——草稿清掉之后要写空，
 * 不然重载又把清掉的草稿演回来）。
 */
export function serializePageState(input: PageStateSnapshot): string {
  const doc: PageStateDocument = { v: PAGE_STATE_VERSION };
  const composer = input.composer;
  const persistedComposer: PersistedComposer = {};
  if (composer.draft) persistedComposer.draft = composer.draft;
  const ready = composer.attachments.filter((entry) => entry.status === "ready");
  if (ready.length > 0) {
    persistedComposer.attachments = ready.map((entry) => ({
      id: entry.id,
      image: { type: "image", mimeType: entry.image.mimeType, data: entry.image.data },
    }));
  }
  if (Object.keys(composer.planAddDrafts).length > 0) {
    persistedComposer.planAddDrafts = { ...composer.planAddDrafts };
  }
  if (composer.dispatchAgent || composer.dispatchTask || composer.dispatchModel || composer.dispatchThinking) {
    persistedComposer.dispatch = {
      agent: composer.dispatchAgent,
      task: composer.dispatchTask,
      model: composer.dispatchModel,
      thinking: composer.dispatchThinking,
    };
  }
  if (Object.keys(persistedComposer).length > 0) doc.composer = persistedComposer;
  if (input.quotes.length > 0) doc.quotes = [...input.quotes];
  if (input.failedRows.length > 0) {
    doc.failed = {
      rows: input.failedRows.map((row) => ({
        text: row.text,
        ...(row.images && row.images.length > 0 ? { images: row.images } : {}),
        ...(row.quotes && row.quotes.length > 0 ? { quotes: row.quotes } : {}),
        ...(row.queued ? { queued: true } : {}),
        ...(row.invocation ? { invocation: row.invocation } : {}),
      })),
      ...(input.error ? { error: input.error } : {}),
    };
  }
  if (!doc.composer && !doc.quotes && !doc.failed) return "";
  return JSON.stringify(doc);
}

/** 恢复回来的失败部分：行交回 sessions 落转录，错误文案等快照落定后再挂 */
export interface RestoredPageFailure {
  rows: UserEntry[];
  error?: string;
}

/**
 * 落盘文本 → store：composer（草稿/就绪附件/节草稿/派发草稿）与批注作用域直接
 * 写回各自信号根；失败的消息行（含错误文案）交回调用方（sessions.ts）装——它们
 * 住在视图的转录里。文档坏/版本不对整份忽略，返回 null。
 */
export function hydratePageState(id: string, raw: string): RestoredPageFailure | null {
  if (!raw) return null;
  const doc = parsePageState(raw);
  if (!doc) return null;
  // 宿主槽里的东西不信任（可能被手改/旧版/半截）：形状不对的字段丢掉，整份
  // 读写过程包 try/catch——hydrate 在 bindBridge 里同步跑，绝不能抛出去
  try {
    if (doc.composer && typeof doc.composer === "object") restoreComposerState(id, doc.composer);
    const quotes = Array.isArray(doc.quotes) ? doc.quotes.filter(isSelectionCommentItem) : [];
    if (quotes.length > 0) restoreSelectionComments(id, quotes);
    const rows = doc.failed && Array.isArray(doc.failed.rows) ? doc.failed.rows.filter(isPersistedRow) : [];
    if (rows.length > 0) {
      const error = typeof doc.failed?.error === "string" ? doc.failed.error : undefined;
      return {
        rows: rows.map((row, index) => toRestoredRow(row, index)),
        ...(error ? { error } : {}),
      };
    }
    return null;
  } catch {
    return null;
  }
}

/** 形状判据：恢复的批注条目（text / messageId / id 须为字符串；comment 可缺） */
function isSelectionCommentItem(item: unknown): item is SelectionCommentItem {
  if (typeof item !== "object" || item === null) return false;
  const value = item as Partial<SelectionCommentItem>;
  return (
    typeof value.id === "string" &&
    typeof value.messageId === "string" &&
    typeof value.text === "string" &&
    (value.comment === undefined || typeof value.comment === "string")
  );
}

/** 形状判据：恢复的失败行（至少 text 是字符串） */
function isPersistedRow(row: unknown): row is PersistedFailedRow {
  return typeof row === "object" && row !== null && typeof (row as PersistedFailedRow).text === "string";
}

/** 恢复行的 id：pending: 前缀（认领/重发道的判据是 isPendingId），restored 段与
 * 新乐观行的 pending:<n> 不撞号 */
function toRestoredRow(row: PersistedFailedRow, index: number): UserEntry {
  return {
    kind: "user",
    id: `${RESTORED_ROW_PREFIX}${index + 1}`,
    text: row.text,
    ...(Array.isArray(row.images) && row.images.length > 0 ? { images: row.images } : {}),
    ...(Array.isArray(row.quotes) && row.quotes.length > 0 ? { quotes: row.quotes } : {}),
    ...(row.queued === true ? { queued: true } : {}),
    ...(row.invocation ? { invocation: row.invocation } : {}),
  };
}

/** 读文档：形状宽松验（宿主槽里的东西不信任）；v 不对 / 不是对象返回 null */
function parsePageState(raw: string): PageStateDocument | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const doc = parsed as Partial<PageStateDocument>;
  if (doc.v !== PAGE_STATE_VERSION) return null;
  return doc as PageStateDocument;
}