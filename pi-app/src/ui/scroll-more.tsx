/**
 * 滚动截断的可滚方向提示（从 ui/dropdown 抽出共享）：滚动条一律不画是全局
 * 既有行为（theme.css），内容被视口截断时在可滚方向渲染渐隐覆盖层
 * （data-scroll-more / data-scroll-fade，VS Code / macOS 菜单同款）。
 * 菜单与 composer 折叠节的展开体共用这一套，不重写第二份。
 */
import { useCallback, useLayoutEffect, useState } from "react";

export type ScrollMore = "top" | "bottom" | "both" | "none";

/**
 * 内容被可用高度截断时提示可滚方向：按实测的 scrollTop/clientHeight/
 * scrollHeight 算（挂载后、scroll、窗口 resize、内容尺寸变化时重算），
 * 结果由调用方落到 data-scroll-more 与两端的渐隐覆盖层。
 *
 * 两段式挂载（Radix Portal / 条件渲染的展开体）：内容的 DOM 与 ref 要到
 * container 就位后的那次 commit 才存在，所以 node 用 callback ref 收进
 * state，setup 跟着 node 走——DOM 真正挂上时监听才落。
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
    // 容器或内容（items 增减）尺寸变化都可能改变可滚性；ResizeObserver
    // observe 本身也会先回调一次，等于兜一次初始测量。RO 道 rAF 让一帧再
    // setState（照 ui/list 先例）：回调内同步 setState 重渲染会级联成
    // 「ResizeObserver loop completed with undelivered notifications」控制台
    // 错误；scroll/resize 道不改布局，保持同步
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => requestAnimationFrame(update));
      observer.observe(node);
      if (node.firstElementChild) observer.observe(node.firstElementChild);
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
 * 截断方向的渐隐提示层：sticky 钉在滚动容器可视边，负 margin 抵消自身高度
 * 所以不占内容空间；不接收指针事件，滚动与键盘漫游都不受阻。
 * surface 是渐隐起点色（菜单用 popover，折叠节展开体用 card）。
 */
export function ScrollFade(props: { edge: "top" | "bottom"; surface?: string }) {
  const surface = props.surface ?? "var(--popover)";
  return props.edge === "top" ? (
    <div
      aria-hidden="true"
      data-scroll-fade="top"
      className="pointer-events-none sticky top-0 z-10 h-6"
      style={{
        marginBottom: -24,
        background: `linear-gradient(to bottom, ${surface}, transparent)`,
      }}
    />
  ) : (
    <div
      aria-hidden="true"
      data-scroll-fade="bottom"
      className="pointer-events-none sticky bottom-0 z-10 h-6"
      style={{
        marginTop: -24,
        background: `linear-gradient(to top, ${surface}, transparent)`,
      }}
    />
  );
}
