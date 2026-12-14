/**
 * 注意力跳转（issue_14）：composer 等待行的「去回答」与宿主的跨 sheet 跳转
 * 都递增 askJumpSeq → 卡滚进视野（block nearest）+ 聚焦 + 警示光环闪一次
 * （1200ms 自散）。提问卡与扩展请求卡都住在转录末尾，用户可能正翻着历史——
 * 跳转把待答的卡带回眼前。
 *
 * reduceMotion 取非反应式快照：只订阅 askJumpSeq，偏好切换不重跑上一次
 * 跳转；每次执行现取现值。
 */
import { useEffect, useRef, type RefObject } from "react";
import { useSignal, useSignalEffect, untracked } from "@preact/signals-react";
import type { Signal } from "@preact/signals-react";
import { reducedMotion } from "@/ui/motion";
import { askJumpSeq } from "@/store/ask-drafts";

/** 卡根的引用进来，闪烁位出去（true 的 1200ms 里卡带警示光环） */
export function usePromptJump(cardRef: RefObject<HTMLElement | null>): Signal<boolean> {
  const flash = useSignal(false);
  const flashTimer = useRef<number | null>(null);
  useSignalEffect(() => {
    if (askJumpSeq.value === 0) return;
    const node = cardRef.current;
    if (!node) return;
    node.scrollIntoView?.({ block: "nearest", behavior: untracked(() => reducedMotion.value) ? "auto" : "smooth" });
    node.focus({ preventScroll: true });
    flash.value = true;
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
    flashTimer.current = window.setTimeout(() => {
      flash.value = false;
      flashTimer.current = null;
    }, 1200);
  });
  useEffect(() => () => {
    if (flashTimer.current !== null) window.clearTimeout(flashTimer.current);
  }, []);
  return flash;
}
