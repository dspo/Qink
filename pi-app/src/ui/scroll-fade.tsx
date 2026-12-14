/**
 * 可滚动面的「还有更多」提示（pi-app 自有）：滚动条一律不画（既有裁决），内容
 * 被裁时在可滚动的边上盖一层渐隐（data-scroll-more / data-scroll-fade，VS Code /
 * macOS 菜单的惯例）。转录列表用它；菜单、弹层、折叠体同理可用。
 *
 * 与 @steer/ui 的 scroll-more 同源——那份留给 codespace-app；pi-app v2 不再依赖
 * 那个包（codespace 将用 QML 原生重构，不会复用它），所以这份自给自足。
 */
import { useCallback, useLayoutEffect, useState } from "react";

export type ScrollMore = "top" | "bottom" | "both" | "none";

/**
 * 报告内容还能往哪些方向滚，量的是真实的 scrollTop / clientHeight / scrollHeight
 * （挂载、滚动、窗口 resize、内容尺寸变化时重算）。调用方把结果落在
 * data-scroll-more 与两侧的渐隐上。
 *
 * 两段式挂载（Portal 或条件渲染的内容）：DOM 与它的 ref 在容器落地后的那一次
 * 提交里才有，所以节点经回调 ref 进 state，setup 跟着节点走——监听在 DOM 真
 * 挂上之后才接。
 */
export function useScrollMore(node: HTMLDivElement | null): ScrollMore {
  const [more, setMore] = useState<ScrollMore>("none");
  const update = useCallback(() => {
    if (!node) return;
    const canScrollUp = node.scrollTop > 0;
    const canScrollDown = node.scrollTop + node.clientHeight < node.scrollHeight - 1;
    setMore(canScrollUp && canScrollDown ? "both" : canScrollUp ? "top" : canScrollDown ? "bottom" : "none");
  }, [node]);
  useLayoutEffect(() => {
    if (!node) return;
    update();
    node.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    // 容器或内容的尺寸变化会改可滚性；ResizeObserver 自己的首次回调兼作第一次
    // 测量。RO 这条路把 setState 推迟一帧：回调里同步重渲染会级联成
    // "ResizeObserver loop completed with undelivered notifications" 控制台错误；
    // scroll / resize 不改布局，保持同步。
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => requestAnimationFrame(update));
      observer.observe(node);
      // 观察每一个子节点而不只是第一个：虚拟化列表里可滚动的内容是顶部渐隐的
      // 后继兄弟，它的增高（追加行）才改可滚性。
      for (const child of Array.from(node.children)) observer.observe(child);
    }
    return () => {
      node.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [node, update]);
  return more;
}

/**
 * 钉在滚动容器可见边上的渐隐：sticky，负外边距抵掉自身高度所以不占内容空间；
 * 指针事件穿透，滚动与键盘漫游不受阻。`surface` 是渐隐的起始色（缺省用弹层底）。
 */
export function ScrollFade(props: { edge: "top" | "bottom"; surface?: string }) {
  const surface = props.surface ?? "var(--popover)";
  return props.edge === "top" ? (
    <div
      aria-hidden="true"
      data-scroll-fade="top"
      className="pointer-events-none sticky top-0 z-10 -mb-6 h-6 shrink-0"
      style={{ background: `linear-gradient(to bottom, ${surface}, transparent)` }}
    />
  ) : (
    <div
      aria-hidden="true"
      data-scroll-fade="bottom"
      className="pointer-events-none sticky bottom-0 z-10 -mt-6 h-6 shrink-0"
      style={{ background: `linear-gradient(to top, ${surface}, transparent)` }}
    />
  );
}
