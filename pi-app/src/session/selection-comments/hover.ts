/**
 * hover 事件挂载助手：nsh 的 View 只透传 onPress，不透传 pointerenter/leave
 * ——批注的悬停互相同步（chip 行 ↔ 正文气泡）经 ref 在 DOM 节点上原生挂监听。
 * 回调经 ref 现取，不因渲染闭包过期。
 */
import { useEffect, useRef, type RefObject } from "react";

export function useHoverEvents(
  ref: RefObject<HTMLElement | null>,
  onEnter: () => void,
  onLeave: () => void,
): void {
  const enterRef = useRef(onEnter);
  enterRef.current = onEnter;
  const leaveRef = useRef(onLeave);
  leaveRef.current = onLeave;
  useEffect(() => {
    const node = ref.current;
    if (!node) return;
    const enter = () => enterRef.current();
    const leave = () => leaveRef.current();
    node.addEventListener("pointerenter", enter);
    node.addEventListener("pointerleave", leave);
    return () => {
      node.removeEventListener("pointerenter", enter);
      node.removeEventListener("pointerleave", leave);
    };
  }, [ref]);
}
