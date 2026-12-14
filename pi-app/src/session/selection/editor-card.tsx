/**
 * 选区批注的编辑卡（新增与编辑共用）：编号气泡 + 批注原文一行截断（悬停看截断版
 * 全文）+ 多行输入。评论可选：留空保存 = 纯引用（取代「仅添加引用」）；编辑态清空
 * 评论 = 回到纯引用，不删条目。无按钮：Enter 保存 / Shift+Enter 换行 / Esc 取消 /
 * 点卡外取消 / IME 组合中的回车不保存。保存道只走 placeholder 空态与
 * aria-describedby 的隐藏描述，视觉上不再有说明行；「添加注释」语义只留给读屏
 * （aria-label），保存被拒时才出现错误文本。
 *
 * 定位独立于正文选区：聚焦输入会折叠选区并触发 selectionchange，跟着选区走的
 * 浮层会在输入第一个字时被关掉——所以卡片打开时选区已清，位置由编排层
 * （layer.tsx）给：锚点在视口里的坐标（fixed，视口内钳位）。滚动时编排层从正文
 * 文字锚点重解坐标（跟随），解不出就钉在上一次的位置——这里只按传入的 anchor
 * 值摆放，不自己监听滚动。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { K, t } from "@/ui/i18n";
import { SELECTION_COMMENT_MAX_COMMENT_LENGTH } from "@/store/selection-comments";
import { anchoredPosition, type AnchoredPoint } from "@/session/selection-comments/position";
import { Textarea } from "@/components/ui/textarea";
import { NumberBadge, type AnnotationVariant } from "./number-badge";

/** 编辑卡锚点（视口坐标）：一般取选区或正文气泡的包围盒 */
export interface CardAnchorPoint extends AnchoredPoint {}

const CARD_WIDTH = 380;
const VIEWPORT_MARGIN = 12;

export interface SelectionCommentEditorCardProps {
  mode: "add" | "edit";
  /** 这条批注在列表与正文里的编号；新增时为预占编号 */
  number: number;
  variant: AnnotationVariant;
  anchor: CardAnchorPoint;
  /** 被批注的原文：头部一行截断，新增/编辑都必传（编排层两处恒传） */
  quote: string;
  initialComment?: string;
  /** 保存被拒（条数/总长已满）时的本地化提示：卡片不关、输入保留 */
  error?: string | null;
  /** comment 已 trim，可能为空；返回 false = 未保存，卡片与输入原样保留 */
  onSave: (comment: string) => boolean;
  onCancel: () => void;
}

export function SelectionCommentEditorCard(props: SelectionCommentEditorCardProps) {
  const { mode, anchor } = props;
  const cardRef = useRef<HTMLDivElement | null>(null);
  // 隐藏描述的 DOM id：useId 生成，同文档多卡并存时不撞（硬编码 id 是未来
  // 分屏的重复 id 埋雷）
  const hintId = useId();
  const [value, setValue] = useState(props.initialComment ?? "");
  // 挂载后先量再摆（fixed 定位交给内联样式，避免一帧闪在左上角）
  useLayoutEffect(() => {
    const card = cardRef.current;
    if (!card) return;
    const place = () => {
      // 视口钳位与工具条同一套语义（position.ts）：优先锚点上方居中，放不下翻下方
      const position = anchoredPosition({ width: card.offsetWidth, height: card.offsetHeight }, anchor);
      card.style.left = `${position.left}px`;
      card.style.top = `${position.top}px`;
    };
    place();
    // RO 道 rAF 让一帧再摆（照 ui/list 先例）：回调内同步写布局虽不改自身尺寸，
    // 统一让帧杜绝观察通知级联（RO loop 控制台错误）
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => requestAnimationFrame(place));
    observer?.observe(card);
    return () => observer?.disconnect();
  }, [anchor]);
  // 点卡外取消（pointerdown 捕获）。Esc 取消走 document 捕获道：焦点落在卡头/
  // 原文行时输入框的键道够不着，容器层收口才恒可达；IME 组合中的 Esc 是选字
  // 取消，不关卡。输入框内的 Esc 同样由这道收（捕获先于目标），输入框不另设
  // Esc 分支避免双触发。
  const latestCancel = useRef(props.onCancel);
  latestCancel.current = props.onCancel;
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (cardRef.current?.contains(event.target as Node)) return;
      latestCancel.current();
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, []);
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.isComposing) return;
      event.preventDefault();
      latestCancel.current();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, []);
  // Enter 保存 / Shift、Alt+Enter 换行；IME 组合中的回车是选字确认，不保存
  // （isComposing || keyCode === 229，与全仓键道同一道门）。
  const onInputKeyDown = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== "Enter") return;
    const native = event.nativeEvent as KeyboardEvent;
    if (native.isComposing || native.keyCode === 229) return;
    if (event.shiftKey || event.altKey) return;
    event.preventDefault();
    props.onSave(value.trim());
  };
  const editing = mode === "edit";
  // 原生 title 单行不换行：截到 200 字符防长原文（上限 8000）被屏幕边缘裁掉
  // （与 chip-row/marks 的原生 tooltip 同一限制）；卡内显示的仍是全文
  const quoteTitle = props.quote.length > 200 ? `${props.quote.slice(0, 200)}…` : props.quote;
  const viewportWidth = typeof window === "undefined" ? CARD_WIDTH : window.innerWidth;
  return createPortal(
    <div
      ref={cardRef}
      data-testid="selection-comment-card"
      role="dialog"
      aria-label={t(editing ? K.selections.editTitle : K.selections.addTitle)}
      className="fixed z-50 flex flex-col gap-2.5 rounded-lg bg-popover p-4 text-popover-foreground shadow-md ring-1 ring-foreground/10"
      style={{ left: -9999, top: -9999, width: Math.min(CARD_WIDTH, viewportWidth - VIEWPORT_MARGIN * 2) }}
    >
      <div className="flex items-center gap-2.5 px-2 pt-1">
        <NumberBadge value={props.number} variant={props.variant} />
        {/* 必传但保留空串防御：selection 非空才可批注，理论上不达 */}
        {props.quote ? (
          <span
            data-testid="selection-comment-quote"
            className="min-w-0 flex-1 truncate text-xs text-muted-foreground"
            title={quoteTitle}
          >
            {props.quote}
          </span>
        ) : null}
      </div>
      {/* 读屏描述（visually-hidden）：完整保存道 + 模式语义，视觉零占位；
          placeholder 只承担空态一眼可见的最短提示 */}
      <span
        id={hintId}
        style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}
      >
        {t(editing ? K.selections.saveHintEdit : K.selections.saveHint)}
      </span>
      <Textarea
        data-testid="selection-comment-input"
        autoFocus
        value={value}
        maxLength={SELECTION_COMMENT_MAX_COMMENT_LENGTH}
        placeholder={t(K.selections.placeholder)}
        aria-label={t(K.selections.placeholder)}
        aria-describedby={hintId}
        onKeyDown={onInputKeyDown}
        onChange={(event) => setValue(event.target.value)}
        className="min-h-[44px] max-h-[120px] resize-none overflow-y-auto bg-background text-sm leading-[18px]"
      />
      {props.error ? (
        <div role="alert" data-testid="selection-comment-error" className="px-2 text-xs leading-4 text-warning">
          {props.error}
        </div>
      ) : null}
    </div>,
    document.body,
  );
}
