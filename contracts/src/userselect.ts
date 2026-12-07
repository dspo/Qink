/**
 * 对话批注（selection comment）的线上契约：一段被选原文 + 可选评论。
 *
 * Pi SDK 的 prompt/steer/follow_up 都只收字符串消息（rpc-types.d.ts 的
 * RpcCommand；AgentSession.prompt(text: string)），没有结构化旁字段——所以
 * 引用走兼容文本通道：可见正文之后追加一个 `# userselect:` 尾块
 * （```userselect 围栏 JSON，形状 [{text, comment?}]）。可见正文不被污染
 * （消费方 parse 之后剥掉）。尾块原样进持久化（历史渲染吃它）；模型
 * 边界则由 pi-harness 的 quote-projection 扩展（context 钩子）投影成
 * `<conversation_quote>` 材料块＋批注语义说明——裸 JSON 直接进模型时，
 * `comment` 会被当成引用原文的一部分，引用计划条目会被误当成选中/授权。
 *
 * 本模块是 pi-app（组块、历史解析）与 pi-harness（校验、标题剥块、模型
 * 投影）共用的唯一定义：形状、限额、正则一处收敛。纯函数、零依赖。
 */

/** 单条引用的原文上限（字符） */
export const USER_SELECT_MAX_TEXT_LENGTH = 8_000;
/** composer 作用域的条数上限 */
export const USER_SELECT_MAX_COUNT = 8;
/** 作用域原文总长上限（字符，只数 text，不数 comment） */
export const USER_SELECT_MAX_TOTAL_LENGTH = 16_000;
/** 单条评论上限（字符） */
export const USER_SELECT_MAX_COMMENT_LENGTH = 2_000;

/** 一条随消息发出的引用：被选原文 + 可选评论 */
export interface UserSelectQuote {
  text: string;
  /** 用户对这段选区的批注；普通引用（留空保存 = 纯引用）缺省 */
  comment?: string;
}

/** 追加被拒的原因：单条超限 / 条数已满 / 总长已满 */
export type UserSelectLimitReason = "single" | "count" | "total";

/** 作用域追加的原子结果；duplicate＝同段重复（已更新原条目或原样保留） */
export type UserSelectAppendResult<T> =
  | { ok: true; items: T[]; duplicate: boolean }
  | { ok: false; reason: UserSelectLimitReason };

/** 尾块的形状校验：text 必带非空字符串，comment 可带字符串；不认多余键 */
function isUserSelectQuote(value: unknown): value is UserSelectQuote {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<UserSelectQuote>;
  if (typeof candidate.text !== "string" || candidate.text.length === 0) return false;
  if ("comment" in value && candidate.comment !== undefined && typeof candidate.comment !== "string") return false;
  return Object.keys(value).every((key) => key === "text" || key === "comment");
}

/** 组尾块：可见正文不动，引用以围栏 JSON 追加在后；没有引用原样返回 */
export function appendUserSelectTail(visible: string, quotes: readonly UserSelectQuote[]): string {
  if (quotes.length === 0) return visible;
  const block = [
    "# userselect:",
    "```userselect",
    JSON.stringify(
      quotes.map((quote) =>
        quote.comment?.trim() ? { text: quote.text, comment: quote.comment.trim() } : { text: quote.text },
      ),
    ),
    "```",
  ].join("\n");
  return visible ? `${visible}\n\n${block}` : block;
}

/**
 * 尾块识别：全文末尾的 `# userselect:` 围栏（允许前面空两行与尾随空白）。
 * 围栏内容限定单行（`[^\n]*`）：JSON.stringify 不产裸换行（字符串里的换行
 * 转义成 `\n`），正文里恰好贴过同形文本时不会从第一个头一路吞到最末围栏。
 */
const USER_SELECT_TAIL_PATTERN = /(?:\n\n)?# userselect:\n```userselect\n([^\n]*)\n```\s*$/;

export interface ParsedUserSelectTail {
  /** 剥掉尾块后的可见正文（已去尾随空白） */
  visible: string;
  /** 尾块里的引用；没有尾块或解析失败都是空数组 */
  quotes: UserSelectQuote[];
}

/**
 * 解析一条消息里的 userselect 尾块。解析失败（形状不对、JSON 坏、数组空）
 * 一律按「没有尾块」处理——正文原样保留，宁可让历史显示原始文本也不丢话。
 */
export function parseUserSelectTail(message: string): ParsedUserSelectTail {
  const match = USER_SELECT_TAIL_PATTERN.exec(message);
  if (!match) return { visible: message, quotes: [] };
  try {
    const parsed: unknown = JSON.parse(match[1] ?? "");
    if (!Array.isArray(parsed)) throw new Error("userselect tail is not an array");
    const quotes: UserSelectQuote[] = [];
    for (const value of parsed) {
      if (!isUserSelectQuote(value)) throw new Error("invalid userselect quote");
      quotes.push(
        typeof value.comment === "string" && value.comment.trim()
          ? { text: value.text, comment: value.comment.trim() }
          : { text: value.text },
      );
    }
    if (quotes.length === 0) throw new Error("empty userselect tail");
    return { visible: message.slice(0, match.index ?? 0).trimEnd(), quotes };
  } catch {
    return { visible: message, quotes: [] };
  }
}

/**
 * 作用域追加（原子校验）：先看同段重复——同一（messageId,start,end）已在作用域里
 * 时更新那条的评论（空评论不覆盖已有评论），不算新条目、不触条数/总长校验；
 * 新段则依次校验单条上限、条数、总长，任一超出整笔拒绝。纯函数。
 */
export function appendUserSelectItem<T extends UserSelectQuote>(
  current: readonly T[],
  item: T,
  keyOf: (item: T) => string,
): UserSelectAppendResult<T> {
  if (item.text.length > USER_SELECT_MAX_TEXT_LENGTH) return { ok: false, reason: "single" };
  const key = keyOf(item);
  const index = current.findIndex((candidate) => keyOf(candidate) === key);
  if (index >= 0) {
    const existing = current[index];
    // 重复批注 = 更新原条目的评论；不带评论的重复不动原条目
    if (!item.comment?.trim() || existing.comment === item.comment) {
      return { ok: true, items: [...current], duplicate: true };
    }
    return {
      ok: true,
      items: current.map((candidate, at) => (at === index ? { ...candidate, comment: item.comment } : candidate)),
      duplicate: true,
    };
  }
  if (current.length >= USER_SELECT_MAX_COUNT) return { ok: false, reason: "count" };
  const total = current.reduce((sum, candidate) => sum + candidate.text.length, 0);
  if (total + item.text.length > USER_SELECT_MAX_TOTAL_LENGTH) return { ok: false, reason: "total" };
  return { ok: true, items: [...current, item], duplicate: false };
}
