/**
 * 选区批注的编辑卡（新增与编辑共用）：编号气泡 + 批注原文一行截断（悬停看截断版全文）
 * + textarea。评论可选：留空保存 = 纯引用（取代「仅添加引用」）；编辑态清空
 * 评论 = 回到纯引用，不删条目。无按钮：Enter 保存 / Shift+Enter 换行 / Esc 取消 /
 * 点卡外取消 / IME 组合中的回车不保存（ui/Input 的提交道自带门控）。
 * 保存道与「评论可选/清空=纯引用」只走 placeholder 空态（输入后消失）与
 * aria-describedby 的隐藏描述，视觉上不再有说明行；「添加注释」语义只留给
 * 读屏（aria-label），保存被拒时才出现错误文本。
 *
 * 定位独立于正文选区：聚焦输入会折叠选区并触发 selectionchange，跟着选区走
 * 的浮层会在输入第一个字时被关掉——所以卡片打开时选区已清，位置由编排层
 * （tooltip.tsx）给：锚点在视口里的坐标（fixed，视口内钳位）。滚动时编排层
 * 从正文文字锚点重解坐标（P3 的跟随），解不出就钉在上一次的位置——这里只
 * 按传入的 anchor 值摆放，不自己监听滚动。
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Input } from "../../ui/input";
import { Text, View } from "../../ui/nsh";
import { K, t } from "../../ui/i18n";
import { token } from "../../ui/tokens";
import { SELECTION_COMMENT_MAX_COMMENT_LENGTH } from "../../store/selection-comments";
import { anchoredPosition, type AnchoredPoint } from "./position";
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
  // 隐藏描述的 DOM id：useId 生成，同文档多卡并存时不撞（评审：硬编码 id 是
  // 未来分屏的重复 id 埋雷）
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
    // RO 道 rAF 让一帧再摆（照 ui/list 先例，与工具条同一套）：回调内同步写
    // 布局虽不改自身尺寸，统一让帧杜绝观察通知级联（RO loop 控制台错误）
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => requestAnimationFrame(place));
    observer?.observe(card);
    return () => observer?.disconnect();
  }, [anchor]);
  // 点卡外取消（pointerdown 捕获）。Esc 取消走 document 捕获道：焦点落在卡头/
  // 原文行（autoFocus 之外）时输入框的键道够不着，容器层收口才恒可达；IME
  // 组合中的 Esc 是选字取消，不关卡。输入框内的 Esc 同样由这道收（捕获先于
  // 目标），Input 不另设 Esc 分支避免双触发。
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
  const editing = mode === "edit";
  // 原生 title 单行不换行：截到 200 字符防长原文（上限 8000）被屏幕边缘裁掉
  // （与 chip-row/marks 的原生 tooltip 同一限制）；卡内显示的仍是全文
  const quoteTitle = props.quote.length > 200 ? `${props.quote.slice(0, 200)}…` : props.quote;
  return createPortal(
    <View
      ref={cardRef}
      testID="selection-comment-card"
      role="dialog"
      accessibilityLabel={t(editing ? K.selections.editTitle : K.selections.addTitle)}
      class="fixed z-50 flex-col rounded-(--radius-control) border bg-popover"
      style={{
        left: -9999,
        top: -9999,
        width: Math.min(CARD_WIDTH, (typeof window === "undefined" ? CARD_WIDTH : window.innerWidth) - VIEWPORT_MARGIN * 2),
        borderColor: token("line"),
        padding: "var(--space-4)",
        gap: "var(--space-3)",
        boxShadow: "var(--elevation-2)",
      }}
    >
      <View class="flex-row items-center" style={{ gap: "var(--space-3)", paddingHorizontal: "var(--space-2)", paddingTop: "var(--space-1)" }}>
        <NumberBadge value={props.number} variant={props.variant} />
        {/* 必传但保留空串防御：selection 非空才可批注，理论上不达 */}
        {props.quote ? (
          <Text
            testID="selection-comment-quote"
            class="min-w-0 flex-1 truncate text-ui-xs text-muted-foreground"
            tooltip={quoteTitle}
          >
            {props.quote}
          </Text>
        ) : null}
      </View>
      {/* 读屏描述（visually-hidden，同 ui/dialog 的写法）：完整保存道 + 模式语义，
          视觉零占位；placeholder 只承担空态一眼可见的最短提示 */}
      <span
        id={hintId}
        style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}
      >
        {t(editing ? K.selections.saveHintEdit : K.selections.saveHint)}
      </span>
      <Input
        testID="selection-comment-input"
        multiline
        autoFocus
        value={value}
        maxLength={SELECTION_COMMENT_MAX_COMMENT_LENGTH}
        placeholder={t(K.selections.placeholder)}
        accessibilityLabel={t(K.selections.placeholder)}
        accessibilityDescribedBy={hintId}
        // 多行提交道（ui/Input）：Enter 提交、Shift/Alt+Enter 换行、IME 组合中的
        // 回车是选字不提交——三道门控都在 Input 里，这里只收提交事件。
        // Esc 取消在卡容器的 document 捕获道（见上），不在此处。
        submitBehavior="submit"
        onSubmit={() => props.onSave(value.trim())}
        class="w-full rounded-(--radius-small) border bg-background text-ui-sm-half leading-[18px] text-foreground"
        style={{ borderColor: token("line"), padding: "var(--space-3) var(--space-4)", minHeight: 44, maxHeight: 120, overflowY: "auto", placeholderColor: token("faint") }}
        onChange={(event) => setValue(event.value)}
      />
      {props.error ? (
        <Text role="alert" testID="selection-comment-error" class="text-ui-xs leading-[16px] text-warn" style={{ paddingHorizontal: "var(--space-2)" }}>
          {props.error}
        </Text>
      ) : null}
    </View>,
    document.body,
  );
}
