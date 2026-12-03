/**
 * 批注删除的撤销窗（编辑卡与 composer chip 行共用）：先摘条目，再弹一条带
 * 「撤销」动作的 toast——6 秒内点撤销按原位置放回（其余编号随之恢复），超时
 * 即真删。撤销窗内又加了批注导致超限（条数/总长）时放弃撤销并提示，不挤掉
 * 别的条目。
 */
import { restoreSelectionCommentAt, removeSelectionCommentAt } from "../../store/selection-comments";
import { showToast } from "../../ui/toast";
import { K, t } from "../../ui/i18n";

/** 撤销窗口：删除后 6 秒内可撤销，其余编号自动补位、撤销后恢复 */
export const ANNOTATION_UNDO_MS = 6000;

export function deleteSelectionCommentWithUndo(
  sessionId: string,
  itemId: string,
  options: { durationMs?: number } = {},
): void {
  const removed = removeSelectionCommentAt(sessionId, itemId);
  if (!removed) return;
  showToast({
    message: t(K.selections.deleted),
    actionLabel: t(K.selections.undo),
    durationMs: options.durationMs ?? ANNOTATION_UNDO_MS,
    dedupeKey: `selection-comment-delete:${sessionId}:${itemId}`,
    onAction: () => {
      if (!restoreSelectionCommentAt(sessionId, removed)) {
        // 撤销被拒（窗口内作用域又满了）：提示而不静默丢
        showToast({ message: t(K.selections.limitCount), durationMs: ANNOTATION_UNDO_MS });
      }
    },
  });
}
