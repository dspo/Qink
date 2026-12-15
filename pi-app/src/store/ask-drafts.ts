/**
 * 问题卡（ask_user_question）的草稿状态，按 requestId（= toolCallId，一次
 * 停车提问一个 id）持久化：自由翻页、切会话、卸载重挂都不丢；请求结束
 * （收据退休 / 用户打字 supersede）由 sessions.ts 调 clearAskDraft 清理。
 *
 * **独立信号根**（与 store/composer 同款纪律）：绝不落 views——patchView 换
 * views.value 身份，草稿落 views 则每次按键失效整棵对话树。本模块不 import
 * sessions.ts（sessions 反向 import 本模块做退休清理，单向依赖）。
 *
 * 草稿形状对齐定案原型（.zu/artifacts/ask-card-prototype.html）：
 * - 单选 picked（与 Other 互斥）、多选 checked 数组（Other 是附加答案）；
 * - otherText/otherOn：Other 行的文字与选中态（有 trim 文字即选中）；
 * - page/active/navigated：分页位置、键盘高亮行（-1 不预选）、是否键盘
 *   导航过（「焦点即意图」的前提——导航过但没选时点继续自动补选聚焦项）。
 */
import { signal } from "@preact/signals-react";

/** 一道题的草稿 */
export interface AskQuestionDraft {
  /** 单选的选中项下标；null＝未选 */
  picked: number | null;
  /** 多选的勾选项下标 */
  checked: number[];
  /** Other 自由输入的文字（含未 trim 的原样，翻页回来不丢） */
  otherText: string;
  /** Other 行是否处于选中态（trim 后非空即真；单选时与选项互斥） */
  otherOn: boolean;
}

/** 一张卡（一次提问请求）的草稿与交互位置 */
export interface AskCardDraft {
  /** 当前页（题号） */
  page: number;
  /** 键盘高亮行：-1 不预选；0..n-1 选项；n＝Other 行 */
  active: number;
  /** 键盘导航过：焦点即意图的开关（从未导航的空答案＝明确跳过该题） */
  navigated: boolean;
  /** 按题号的草稿 */
  drafts: Record<number, AskQuestionDraft>;
}

export function blankQuestionDraft(): AskQuestionDraft {
  return { picked: null, checked: [], otherText: "", otherOn: false };
}

function blankCardDraft(): AskCardDraft {
  return { page: 0, active: -1, navigated: false, drafts: {} };
}

const BLANK_CARD = blankCardDraft();

export const askDrafts = signal<Record<string, AskCardDraft>>({});

/** 一张卡的草稿；没有则给空态（不写回，读侧免判空） */
export function askCardFor(toolCallId: string | null | undefined): AskCardDraft {
  return (toolCallId ? askDrafts.value[toolCallId] : undefined) ?? BLANK_CARD;
}

/** 一道题的草稿；没有则给空态（不写回，读侧免判空） */
export function askQuestionFor(toolCallId: string | null | undefined, qi: number): AskQuestionDraft {
  return askCardFor(toolCallId).drafts[qi] ?? BLANK_CARD.drafts[qi] ?? blankQuestionDraft();
}

function patchCard(toolCallId: string, patch: Partial<AskCardDraft>): void {
  askDrafts.value = { ...askDrafts.value, [toolCallId]: { ...askCardFor(toolCallId), ...patch } };
}

/** 卡级写入（分页 / 高亮 / 导航旗标）；id 为空是静止帧（收据间隙），忽略 */
export function patchAskCard(toolCallId: string | null | undefined, patch: Partial<Omit<AskCardDraft, "drafts">>): void {
  if (!toolCallId) return;
  patchCard(toolCallId, patch);
}

/** 题级写入（picked/checked/otherText/otherOn）；同值不写回，免按键风暴 */
export function patchAskQuestion(
  toolCallId: string | null | undefined,
  qi: number,
  patch: Partial<AskQuestionDraft>,
): void {
  if (!toolCallId) return;
  const card = askCardFor(toolCallId);
  const current = card.drafts[qi] ?? blankQuestionDraft();
  const next = { ...current, ...patch };
  if (
    current.picked === next.picked &&
    current.otherOn === next.otherOn &&
    current.otherText === next.otherText &&
    current.checked.length === next.checked.length &&
    current.checked.every((value, index) => value === next.checked[index])
  ) {
    return;
  }
  patchCard(toolCallId, { drafts: { ...card.drafts, [qi]: next } });
}

/** 请求结束（收据退休 / supersede）清理该请求的草稿 */
export function clearAskDraft(toolCallId: string): void {
  if (!askDrafts.value[toolCallId]) return;
  const next = { ...askDrafts.value };
  delete next[toolCallId];
  askDrafts.value = next;
}

/** 重置全部草稿（单测夹具；生产页面整页重载，天然重置） */
export function resetAskDrafts(): void {
  askDrafts.value = {};
  askJumpSeq.value = 0;
}

/**
 * ask 跳转意图（issue_14）：单调递增序号，AskCard 订阅后滚到首张待答卡
 * 并 flash 高亮（不强制 auto-scroll 转录）。两个来源：composer 等待条的
 * 「去回答」按钮；宿主经信纸桥 steer.jumpToPending 通知递来的跨 sheet 跳转
 * （toast 点击聚焦后，桥的 onAskJump）。与草稿同居本模块（ask 卡的纯 UI 态，
 * 独立信号根，不落 views）。
 */
export const askJumpSeq = signal(0);

export function requestAskJump(): void {
  askJumpSeq.value += 1;
}
