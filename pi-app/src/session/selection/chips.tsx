/**
 * composer 的批注 chip 行（挂载点独立组件，输入道里挂一行）：作用域非空时列
 * 在输入框上方——编号（=作用域位置，与正文标记、编辑卡共用）、引用原文、评论
 * 与移除。悬停一行与正文里的编号气泡互相同步高亮。头行点名「将随下一条消息
 * 发送 N 条批注」。空作用域不渲染任何东西。
 *
 * 删除的撤销窗在纯逻辑模块 selection-comments/undo.ts（6 秒）：先摘条目，再弹
 * 一条带「撤销」动作的 toast——撤销按原位置放回（其余编号随之恢复），超时即
 * 真删。撤销窗内又加了批注导致超限（条数/总长）时放弃撤销并提示，不挤掉别的
 * 条目。这里原样再导出，调用方不必知道它在哪。
 */
import { useEffect, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { cn } from "cn";
import { K, t } from "@/ui/i18n";
import { useReactive } from "@/ui/reactive";
import {
  requestSelectionCommentEdit,
  selectionCommentsFor,
  setHoveredSelectionComment,
  subscribeHoveredSelectionComment,
  type SelectionCommentItem,
} from "@/store/selection-comments";
import { deleteSelectionCommentWithUndo } from "@/session/selection-comments/undo";
import { NumberBadge, annotationVariantOf } from "./number-badge";

// 撤销窗只有一份实现（undo.ts）；从这里再导出，调用方不必知道它在哪
export { ANNOTATION_UNDO_MS, deleteSelectionCommentWithUndo } from "@/session/selection-comments/undo";

/** 一行 chip：编号 + 原文（两行截断，悬停看全文）+ 评论（用户自己的话，加重）+ 移除 */
function SelectionChip(props: { sessionId: string; item: SelectionCommentItem; index: number }) {
  const { item, index } = props;
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState(false);
  useEffect(() => subscribeHoveredSelectionComment((id) => setHovered(id === item.id)), [item.id]);
  const comment = item.comment?.trim();
  return (
    <div
      ref={rowRef}
      data-testid={`selection-chip-${index + 1}`}
      data-selection-chip-id={item.id}
      onPointerEnter={() => setHoveredSelectionComment(item.id)}
      onPointerLeave={() => setHoveredSelectionComment(null)}
      className={cn(
        "group/chip flex items-start gap-2.5 rounded-md bg-muted/60 px-2.5 py-1.5 transition-colors motion-reduce:transition-none",
        hovered ? "bg-accent" : "hover:bg-accent",
      )}
    >
      <NumberBadge value={index + 1} variant={annotationVariantOf(comment)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span
          title={item.text}
          className={cn(
            "line-clamp-2 whitespace-pre-wrap break-words text-xs leading-4",
            comment ? "text-muted-foreground" : "text-foreground",
          )}
        >
          {item.text}
        </span>
        {comment ? (
          <span
            data-testid={`selection-chip-comment-${index + 1}`}
            className="line-clamp-3 whitespace-pre-wrap break-words text-xs font-medium leading-4 text-foreground"
          >
            {comment}
          </span>
        ) : (
          <button
            type="button"
            data-testid={`selection-chip-add-comment-${index + 1}`}
            aria-label={t(K.selections.addComment)}
            onClick={() => {
              const rect = rowRef.current?.getBoundingClientRect();
              requestSelectionCommentEdit({
                sessionId: props.sessionId,
                itemId: item.id,
                fallback: rect
                  ? { center: rect.left + rect.width / 2, top: rect.top, bottom: rect.bottom }
                  : { center: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2 },
              });
            }}
            className="flex w-fit items-center gap-1 rounded-sm text-xs text-info hover:opacity-80 active:opacity-60"
          >
            <Plus className="size-2.5" aria-hidden="true" />
            {t(K.selections.addComment)}
          </button>
        )}
      </div>
      <button
        type="button"
        data-testid={`selection-chip-remove-${index + 1}`}
        aria-label={t(K.selections.removeChip)}
        title={t(K.selections.removeChip)}
        onClick={() => deleteSelectionCommentWithUndo(props.sessionId, item.id)}
        className="mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-sm hover:bg-accent active:opacity-70"
      >
        <X className="size-2 text-muted-foreground" aria-hidden="true" />
      </button>
    </div>
  );
}

/** composer 上方的批注 chip 行；空作用域返回 null（不占布局） */
export function SelectionCommentChipRow(props: { sessionId: string }) {
  useReactive();
  const scope = selectionCommentsFor(props.sessionId);
  if (scope.length === 0) return null;
  return (
    <div data-testid="selection-chip-row" className="flex flex-col gap-1">
      <div data-testid="selection-chip-header" className="px-2.5 text-xs leading-4 text-faint">
        {t(K.selections.chipHeader, { count: scope.length })}
      </div>
      {scope.map((item, index) => (
        <SelectionChip key={item.id} sessionId={props.sessionId} item={item} index={index} />
      ))}
    </div>
  );
}
