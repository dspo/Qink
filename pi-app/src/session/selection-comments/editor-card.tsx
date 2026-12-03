/**
 * 选区批注的编辑卡（新增与编辑共用）：编号气泡 + 标题「添加注释 · 评论可选」
 * + textarea。评论可选：留空保存 = 纯引用（取代「仅添加引用」）；编辑态清空
 * 评论 = 回到纯引用，不删条目。Enter 保存 / Shift+Enter 换行 / Esc 取消 /
 * 点卡外取消 / IME 组合中的回车不保存（ui/Input 的提交道自带门控）。
 *
 * 定位独立于正文选区：聚焦输入会折叠选区并触发 selectionchange，跟着选区走
 * 的浮层会在输入第一个字时被关掉——所以卡片打开时选区已清，位置由编排层
 * （tooltip.tsx）给：锚点在视口里的坐标（fixed，视口内钳位）。滚动时编排层
 * 从正文文字锚点重解坐标（P3 的跟随），解不出就钉在上一次的位置——这里只
 * 按传入的 anchor 值摆放，不自己监听滚动。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Input } from "../../ui/input";
import { Glyph } from "../../ui/glyphs";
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
  /** 正文划线已标出原文时卡片不带引文；只有正文看不到划线（行未挂载）才带 */
  quote?: string;
  initialComment?: string;
  /** 保存被拒（条数/总长已满）时的本地化提示：卡片不关、输入保留 */
  error?: string | null;
  /** comment 已 trim，可能为空；返回 false = 未保存，卡片与输入原样保留 */
  onSave: (comment: string) => boolean;
  onCancel: () => void;
  /** 仅编辑态：删除整条批注 */
  onDelete?: () => void;
}

export function SelectionCommentEditorCard(props: SelectionCommentEditorCardProps) {
  const { mode, anchor } = props;
  const cardRef = useRef<HTMLDivElement | null>(null);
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
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(place);
    observer?.observe(card);
    return () => observer?.disconnect();
  }, [anchor]);
  // 点卡外取消（pointerdown 捕获）；Esc 取消由键道给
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
  const save = () => {
    props.onSave(value.trim());
  };
  const editing = mode === "edit";
  return createPortal(
    <View
      ref={cardRef}
      testID="selection-comment-card"
      role="dialog"
      accessibilityLabel={t(editing ? K.selections.editTitle : K.selections.addTitle)}
      class="fixed z-50 flex-col rounded-lg border bg-popover"
      style={{
        left: -9999,
        top: -9999,
        width: Math.min(CARD_WIDTH, (typeof window === "undefined" ? CARD_WIDTH : window.innerWidth) - VIEWPORT_MARGIN * 2),
        borderColor: token("line"),
        padding: 8,
        gap: 6,
        boxShadow: "var(--shadow)",
      }}
    >
      <View class="flex-row items-center" style={{ gap: 6, paddingHorizontal: 4, paddingTop: 2 }}>
        <NumberBadge value={props.number} variant={props.variant} />
        <Text class="truncate text-[11px] text-muted-foreground">
          {t(editing ? K.selections.editTitle : K.selections.addTitle)}
        </Text>
      </View>
      {props.quote ? (
        <View
          class="self-start"
          style={{
            maxWidth: "100%",
            borderLeftWidth: 2,
            borderLeftColor: token("line"),
            paddingLeft: 8,
            overflow: "hidden",
            display: "-webkit-box",
            WebkitLineClamp: 2,
            WebkitBoxOrient: "vertical",
          }}
        >
          <Text class="break-words text-[11px] leading-[16px] text-muted-foreground">{props.quote}</Text>
        </View>
      ) : null}
      <Input
        testID="selection-comment-input"
        multiline
        autoFocus
        value={value}
        maxLength={SELECTION_COMMENT_MAX_COMMENT_LENGTH}
        placeholder={t(K.selections.placeholder)}
        accessibilityLabel={t(K.selections.placeholder)}
        // 多行提交道（ui/Input）：Enter 提交、Shift/Alt+Enter 换行、IME 组合中的
        // 回车是选字不提交——三道门控都在 Input 里，这里只收提交事件
        submitBehavior="submit"
        onKeyDown={(event) => {
          if (event.key !== "Escape") return;
          event.preventDefault();
          props.onCancel();
        }}
        onSubmit={() => save()}
        class="w-full rounded-md border bg-background text-[12.5px] leading-[18px] text-foreground"
        style={{ borderColor: token("line"), padding: "6px 8px", minHeight: 44, maxHeight: 120, overflowY: "auto", placeholderColor: token("faint") }}
        onChange={(event) => setValue(event.value)}
      />
      {props.error ? (
        <Text role="alert" testID="selection-comment-error" class="text-[11px] leading-[16px] text-warn" style={{ paddingHorizontal: 4 }}>
          {props.error}
        </Text>
      ) : (
        <Text class="text-[11px] leading-[16px] text-faint" style={{ paddingHorizontal: 4 }}>
          {t(K.selections.hint)}
        </Text>
      )}
      <View class="flex-row items-center justify-between" style={{ gap: 8, paddingLeft: 4, paddingRight: 4, paddingBottom: 2 }}>
        {editing ? (
          <View
            role="button"
            testID="selection-comment-delete"
            accessibilityLabel={t(K.selections.delete)}
            tooltip={t(K.selections.delete)}
            class="flex-row items-center rounded-md hover:bg-hover active:opacity-70"
            style={{ gap: 4, height: 24, paddingHorizontal: 6 }}
            onPress={props.onDelete}
          >
            <Glyph name="close" size={10} tint={token("warn")} />
            <Text class="text-[11px] font-medium text-warn">{t(K.selections.delete)}</Text>
          </View>
        ) : (
          <Text class="flex-1 truncate text-[11px] text-faint">{t(K.selections.commentHint)}</Text>
        )}
        <View class="flex-row items-center" style={{ gap: 4 }}>
          <View
            role="button"
            testID="selection-comment-cancel"
            accessibilityLabel={t(K.selections.cancel)}
            tooltip={t(K.selections.cancel)}
            class="h-6 items-center justify-center rounded-md border hover:bg-hover active:opacity-70"
            style={{ borderColor: token("line"), paddingInline: 8 }}
            onPress={props.onCancel}
          >
            <Text class="text-[11px] text-foreground">{t(K.selections.cancel)}</Text>
          </View>
          <View
            role="button"
            testID="selection-comment-save"
            accessibilityLabel={t(K.selections.save)}
            tooltip={t(K.selections.save)}
            class="h-6 items-center justify-center rounded-md bg-primary hover:opacity-90 active:opacity-80"
            style={{ paddingInline: 8 }}
            onPress={save}
          >
            <Text class="text-[11px] font-medium" style={{ color: token("primary-foreground") }}>
              {t(K.selections.save)}
            </Text>
          </View>
        </View>
      </View>
    </View>,
    document.body,
  );
}
