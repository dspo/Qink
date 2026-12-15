/**
 * 对话批注的 composer 作用域（per-session）：待随下一条消息发出的引用列表，
 * 与图片附件同构地住在独立的信号根——绝不落 views（patchView 换 views.value
 * 身份会打崩整棵对话树的按键不变量，见 store/composer.ts 的规格 1）。
 *
 * 一条批注 = 被选原文 + 可选评论 + 定位（来源行 id 与文字锚点，仅渲染层使用，
 * 不进发送载荷）。发送时整表 take（读+清）——批注随消息走，composer 里不留
 * 已发送的条目；RPC 失败时内容（含 quotes）留在乐观行、错误挂视图（话不悄悄丢，
 * 也不回作用域——避免与乐观行重复）。restore 只服务于编辑移回（takeEntryForEdit）。
 *
 * 编号 = 列表位置（index+1），正文标记、chip 列表、编辑卡三处共用同一顺序。
 * 追加走 contracts 的 appendUserSelectItem（同段重复=更新原条目，条数/总长
 * 原子校验）。悬停互相同步（chip 行 ↔ 正文标记）走同一个 hoveredId 单值。
 *
 * 已发送（sent）：发送 ACK 后带锚点的条目记进同会话的 sent 表，正文改画灰色
 * 「已发送」标记（内存保留，上限 SENT_COMMENTS_MAX 条；同 id 重发只刷新不重记）。
 * 删除走 6s 撤销窗：先摘条目、快照交给 toast，撤销按原位置放回（超限放弃），
 * 超时即真删。来源行被 rewind/retry/分支截断删除时，作用域与 sent 各自按
 * 活性行集合剪除（本仓转录是分支全量投影，行不在集合里即已删）。
 */
import { signal } from "@preact/signals-react";
import {
  appendUserSelectItem,
  USER_SELECT_MAX_COMMENT_LENGTH,
  type UserSelectAppendResult,
  type UserSelectLimitReason,
  type UserSelectQuote,
} from "@steer/pi-contracts";

/** 文字锚点：选区在来源行文本节点拼接串里的字符区间（左闭右开），只给正文标记定位 */
export interface SelectionTextAnchor {
  start: number;
  end: number;
  /** 描述时的选区原文（去空白比较口径），还原时校验，对不上就不画 */
  text: string;
}

/** composer 作用域里的一条批注 */
export interface SelectionCommentItem extends UserSelectQuote {
  id: string;
  /** 来源转录行的 id（transcript 行身份，data-list-key 同源） */
  messageId: string;
  /** 还原 Range 用的文字锚点；缺失（无法定位）时正文不画标记，chip 照常 */
  anchor?: SelectionTextAnchor;
}

export const SELECTION_COMMENT_MAX_COMMENT_LENGTH = USER_SELECT_MAX_COMMENT_LENGTH;

/** 同段判定的键：同一来源行的同一文字区间（空锚点退化为纯文本比对） */
export function selectionCommentKey(item: Pick<SelectionCommentItem, "messageId" | "text" | "anchor">): string {
  return item.anchor
    ? [item.messageId, item.anchor.start, item.anchor.end].join(":")
    : [item.messageId, item.text].join(":");
}

/** 一个会话的作用域：独立信号根，per-session（同 composers/staging 的形状） */
export const selectionComments = signal<Record<string, SelectionCommentItem[]>>({});

export function selectionCommentsFor(id: string | null | undefined): SelectionCommentItem[] {
  return (id ? selectionComments.value[id] : undefined) ?? [];
}

function patchScope(id: string, items: SelectionCommentItem[]): void {
  selectionComments.value = { ...selectionComments.value, [id]: items };
}

let itemSeq = 0;

/**
 * 追加一条批注（原子）：同段重复=更新原条目评论；新段校验条数/总长，超出整笔
 * 拒绝并把原因交给调用方展示。返回与 contracts 同形的原子结果。
 */
export function appendSelectionComment(
  id: string,
  item: Omit<SelectionCommentItem, "id">,
): UserSelectAppendResult<SelectionCommentItem> {
  itemSeq += 1;
  const withId: SelectionCommentItem = { ...item, id: `sel:${itemSeq}` };
  const result = appendUserSelectItem(selectionCommentsFor(id), withId, selectionCommentKey);
  if (result.ok) patchScope(id, result.items);
  return result;
}

/** 修改一条批注的评论；清空评论 = 回到纯引用（不删条目） */
export function updateSelectionComment(id: string, itemId: string, comment: string): void {
  const trimmed = comment.trim();
  const current = selectionCommentsFor(id);
  let changed = false;
  const next = current.map((item) => {
    if (item.id !== itemId || item.comment === trimmed) return item;
    changed = true;
    const { comment: _previous, ...rest } = item;
    return (trimmed ? { ...rest, comment: trimmed } : rest) as SelectionCommentItem;
  });
  if (changed) patchScope(id, next);
}

/** 移除一条批注（composer chip 的垃圾桶 / 编辑卡的删除） */
export function removeSelectionComment(id: string, itemId: string): void {
  const current = selectionCommentsFor(id);
  if (!current.some((item) => item.id === itemId)) return;
  patchScope(
    id,
    current.filter((item) => item.id !== itemId),
  );
}

/** 发送时整表取走（读+清）：批注随消息走，作用域回到空 */
export function takeSelectionComments(id: string): SelectionCommentItem[] {
  const current = selectionCommentsFor(id);
  if (current.length > 0) patchScope(id, []);
  return current;
}

/**
 * 编辑移回时整表送回作用域（唯一调用点 takeEntryForEdit：chips 复现，可再改
 * 再随消息发；超限被拒的条目静默放弃）。发送失败不走这里——失败内容留在
 * 乐观行、错误挂视图，不回作用域（避免与乐观行重复）。
 */
export function restoreSelectionComments(id: string, items: readonly SelectionCommentItem[]): void {
  if (items.length === 0) return;
  let next = selectionCommentsFor(id);
  for (const item of items) {
    const result = appendUserSelectItem(next, item, selectionCommentKey);
    if (result.ok) next = result.items;
    // 序号接上：恢复出来的 id（sel:N）与新追加的不能撞号
    const seq = Number.parseInt(String(item.id ?? "").replace(/^sel:/, ""), 10);
    if (Number.isFinite(seq) && seq > itemSeq) itemSeq = seq;
  }
  patchScope(id, next);
}

/** 换会话/重置（测试与 store 重置共用） */
export function resetSelectionComments(): void {
  selectionComments.value = {};
  sentSelectionComments.value = {};
}

// --- 已发送（sent）：正文灰色标记的内存保留 -------------------------------------

/** 已发送标记的内存保留上限（条）：与参考语义一致（同段旧标被新发刷新，最旧的先挤出） */
export const SENT_COMMENTS_MAX = 32;

/** 一个会话已发送的批注（正文灰色标记的取材；跨重启不保留——锚点是内存事实） */
export const sentSelectionComments = signal<Record<string, SelectionCommentItem[]>>({});

export function sentSelectionCommentsFor(id: string | null | undefined): SelectionCommentItem[] {
  return (id ? sentSelectionComments.value[id] : undefined) ?? [];
}

/**
 * 发送 ACK 后记下这批批注：只收带锚点的（画不出位置的条目正文本来就不画，
 * 留着只会让 tooltip 语义含糊）；同 id 重发先摘旧再追加（刷新语义），超上限
 * 挤掉最旧。没有可记的（全是没有锚点的纯 chip 引用）不动表。
 */
export function recordSentSelectionComments(id: string, items: readonly SelectionCommentItem[]): void {
  const anchored = items.filter((item) => item.messageId && item.anchor);
  if (anchored.length === 0) return;
  const sentIds = new Set(anchored.map((item) => item.id));
  const previous = sentSelectionCommentsFor(id).filter((item) => !sentIds.has(item.id));
  sentSelectionComments.value = {
    ...sentSelectionComments.value,
    [id]: [...previous, ...anchored].slice(-SENT_COMMENTS_MAX),
  };
}

// --- 删除的撤销窗：摘除快照与原位置恢复 -----------------------------------------

/** removeSelectionCommentAt 的摘除快照：条目连同它在列表里的原位置 */
export interface RemovedSelectionComment {
  item: SelectionCommentItem;
  index: number;
}

/** 摘除一条批注并交回快照（撤销窗的原料）；不存在返回 null */
export function removeSelectionCommentAt(id: string, itemId: string): RemovedSelectionComment | null {
  const current = selectionCommentsFor(id);
  const index = current.findIndex((item) => item.id === itemId);
  if (index < 0) return null;
  removeSelectionComment(id, itemId);
  return { item: current[index]!, index };
}

/**
 * 撤销删除：先按追加规则校验（撤销窗内可能又加了批注，超限放弃而不是挤掉
 * 别的），再放回原位置——其余编号随之恢复。重复条目已在（同一处又批注了同段）
 * 视为撤销成功，不重复插入。
 */
export function restoreSelectionCommentAt(id: string, removed: RemovedSelectionComment): boolean {
  const current = selectionCommentsFor(id);
  const appended = appendUserSelectItem(current, removed.item, selectionCommentKey);
  if (!appended.ok) return false;
  if (appended.duplicate) return true;
  const next = [...current];
  next.splice(Math.min(removed.index, next.length), 0, removed.item);
  patchScope(id, next);
  return true;
}

// --- rewind/retry 失锚剪除 -----------------------------------------------------

/**
 * 来源行集合变化（快照重投影）后的剪除：锚定其上的批注失去所指，作用域与
 * sent 各自剪掉。活性集合取重建分支（后端权威）；`knownRowIds`（剪除前的
 * 实时行集合）给出时只剪「曾见过而被删」的行——快照滞后的实时新行（乐观行、
 * 流式定稿行）不在分支里是常态，不能当已删错杀。纯引用也一并剪——锚着的行
 * 没了，冻结文字的 chip 只会指向不存在的行。
 */
export function pruneSelectionCommentsBySources(
  id: string,
  liveRowIds: ReadonlySet<string>,
  knownRowIds?: ReadonlySet<string>,
): void {
  const gone = (messageId: string): boolean =>
    !liveRowIds.has(messageId) && (knownRowIds === undefined || knownRowIds.has(messageId));
  const prune = (items: readonly SelectionCommentItem[]): SelectionCommentItem[] =>
    items.filter((item) => !gone(item.messageId));
  const scope = selectionCommentsFor(id);
  const sent = sentSelectionCommentsFor(id);
  const nextScope = prune(scope);
  const nextSent = prune(sent);
  if (nextScope.length !== scope.length) patchScope(id, nextScope);
  if (nextSent.length !== sent.length) {
    sentSelectionComments.value = { ...sentSelectionComments.value, [id]: nextSent };
  }
}

// --- 悬停互相同步 -------------------------------------------------------------

let hoveredItemId: string | null = null;
const hoverListeners = new Set<(id: string | null) => void>();

/** 列表行与正文气泡互相高亮：任一侧悬停都写同一个 id */
export function setHoveredSelectionComment(id: string | null): void {
  if (hoveredItemId === id) return;
  hoveredItemId = id;
  for (const listener of hoverListeners) listener(id);
}

export function subscribeHoveredSelectionComment(listener: (id: string | null) => void): () => void {
  hoverListeners.add(listener);
  listener(hoveredItemId);
  return () => {
    hoverListeners.delete(listener);
  };
}

/** 悬停态的限额原因文案键（读侧自己 i18n）；写侧只记账 */
export type { UserSelectLimitReason };

// --- chip 行 → 正文编辑卡的打开请求 ---------------------------------------------

export interface SelectionCommentEditRequest {
  /** 同一会话多个转录面都在监听时，第一个打开浮层的置 true，其余跳过 */
  handled?: boolean;
  sessionId: string;
  itemId: string;
  /** 正文标记不可见（行未挂载、锚点失效）时，编辑卡退回指向这个位置 */
  fallback: { center: number; top: number; bottom: number };
}

const editListeners = new Set<(request: SelectionCommentEditRequest) => void>();

/** chip 行请求转录面在正文编号处打开编辑卡 */
export function requestSelectionCommentEdit(request: SelectionCommentEditRequest): void {
  for (const listener of editListeners) listener({ ...request });
}

export function subscribeSelectionCommentEdit(listener: (request: SelectionCommentEditRequest) => void): () => void {
  editListeners.add(listener);
  return () => {
    editListeners.delete(listener);
  };
}
