/**
 * composer 的批注 chip 行（挂载点独立组件，composer/input.tsx 只挂一行）：
 * 作用域非空时列在输入框上方——编号（=作用域位置，与正文标记、编辑卡共用）、
 * 引用原文、评论与移除。悬停一行与正文里的编号气泡互相同步高亮。
 * 头行点名「将随下一条消息发送 N 条批注」。空作用域不渲染任何东西。
 */
import { useEffect, useRef, useState } from "react";
import {
  selectionCommentsFor,
  setHoveredSelectionComment,
  subscribeHoveredSelectionComment,
  type SelectionCommentItem,
} from "../../store/selection-comments";
import { requestSelectionCommentEdit } from "../../store/selection-comments";
import { Glyph } from "../../ui/glyphs";
import { Text, View } from "../../ui/nsh";
import { K, t } from "../../ui/i18n";
import { token } from "../../ui/tokens";
import { useReactive } from "../../ui/reactive";
import { deleteSelectionCommentWithUndo } from "./undo";
import { useHoverEvents } from "./hover";
import { NumberBadge, annotationVariantOf } from "./number-badge";

/** 一行 chip：编号 + 原文（两行截断，悬停看全文）+ 评论（用户自己的话，加重）+ 移除 */
function SelectionChip(props: { sessionId: string; item: SelectionCommentItem; index: number }) {
  const { item, index } = props;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  useEffect(() => subscribeHoveredSelectionComment((id) => setHovered(id === item.id)), [item.id]);
  useHoverEvents(
    rowRef,
    () => setHoveredSelectionComment(item.id),
    () => setHoveredSelectionComment(null),
  );
  const comment = item.comment?.trim();
  return (
    <View
      ref={rowRef}
      testID={`selection-chip-${index + 1}`}
      data-selection-chip-id={item.id}
      class="group/chip flex-row items-start rounded-(--radius-small) hover:bg-hover"
      style={{ gap: "var(--space-3)", padding: "var(--space-2) var(--space-3)", backgroundColor: hovered ? token("hover") : undefined }}
    >
      <NumberBadge value={index + 1} variant={annotationVariantOf(comment)} />
      <View class="min-w-0 flex-1 flex-col" style={{ gap: "var(--space-1)" }}>
        <Text numberOfLines={2} class="break-words whitespace-pre-wrap text-ui-xs-half leading-[16px]" style={{ color: comment ? token("muted-foreground") : token("foreground") }} tooltip={item.text}>
          {item.text}
        </Text>
        {comment ? (
          <Text numberOfLines={3} testID={`selection-chip-comment-${index + 1}`} class="break-words whitespace-pre-wrap text-ui-xs-half leading-[16px] font-medium text-foreground">
            {comment}
          </Text>
        ) : (
          <View
            role="button"
            testID={`selection-chip-add-comment-${index + 1}`}
            accessibilityLabel={t(K.selections.addComment)}
            class="self-start flex-row items-center rounded-(--radius-small) hover:opacity-80 active:opacity-60"
            style={{ gap: "var(--space-1)" }}
            onPress={() =>
              requestSelectionCommentEdit({
                sessionId: props.sessionId,
                itemId: item.id,
                fallback: (() => {
                  const rect = rowRef.current?.getBoundingClientRect();
                  return rect
                    ? { center: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom }
                    : { center: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2 };
                })(),
              })
            }
          >
            <Glyph name="plus" size={9} tint={token("info")} />
            <Text class="text-ui-xs text-info">{t(K.selections.addComment)}</Text>
          </View>
        )}
      </View>
      <View
        role="button"
        testID={`selection-chip-remove-${index + 1}`}
        accessibilityLabel={t(K.selections.removeChip)}
        tooltip={t(K.selections.removeChip)}
        class="h-4 w-4 items-center justify-center rounded-(--radius-small) hover:bg-hover active:opacity-70"
        style={{ marginTop: 1 }}
        onPress={() => deleteSelectionCommentWithUndo(props.sessionId, item.id)}
      >
        <Glyph name="close" size={8} tint={token("muted-foreground")} />
      </View>
    </View>
  );
}

/** composer 上方的批注 chip 行；空作用域返回 null（不占布局） */
export function SelectionCommentChipRow(props: { sessionId: string }) {
  useReactive();
  const scope = selectionCommentsFor(props.sessionId);
  if (scope.length === 0) return null;
  return (
    <View testID="selection-chip-row" class="flex-col" style={{ gap: "var(--space-1)" }}>
      <Text testID="selection-chip-header" class="text-ui-xs leading-[16px] text-faint" style={{ paddingLeft: "var(--space-3)" }}>
        {t(K.selections.chipHeader, { count: scope.length })}
      </Text>
      {scope.map((item, index) => (
        <SelectionChip key={item.id} sessionId={props.sessionId} item={item} index={index} />
      ))}
    </View>
  );
}
