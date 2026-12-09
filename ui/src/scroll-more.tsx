/**
 * Scrollable-direction affordance for truncated scroll surfaces: scrollbars
 * are never drawn (app-wide chrome contract), so when content is clipped the
 * scrollable edges get a fade overlay (data-scroll-more / data-scroll-fade,
 * the VS Code / macOS menu idiom). Menus, popovers and expanded collapsible
 * bodies share this one implementation.
 */
import { useCallback, useLayoutEffect, useState } from "react";
import "./ui.css";

export type ScrollMore = "top" | "bottom" | "both" | "none";

/**
 * Reports which directions the content can scroll, measured from actual
 * scrollTop/clientHeight/scrollHeight (recomputed on mount, scroll, window
 * resize and content size changes). The caller lands the result on
 * data-scroll-more and the edge fade overlays.
 *
 * Two-phase mounting (Radix Portal / conditionally rendered bodies): the DOM
 * and its ref only exist on the commit after the container lands, so the node
 * arrives via callback ref into state and the setup follows the node — the
 * listeners attach when the DOM is truly mounted.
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
    // Container or content size changes can alter scrollability; the
    // ResizeObserver's own initial callback doubles as the first measurement.
    // The RO path defers setState by one rAF: a synchronous re-render inside
    // the callback cascades into "ResizeObserver loop completed with
    // undelivered notifications" console errors; scroll/resize never change
    // layout and stay synchronous.
    let observer: ResizeObserver | undefined;
    if (typeof ResizeObserver === "function") {
      observer = new ResizeObserver(() => requestAnimationFrame(update));
      observer.observe(node);
      // Observe every child, not just the first: in a virtualized list the
      // scrollable content is a later sibling of the top fade, and its growth
      // (rows appending) is what changes scrollability.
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
 * Fade overlay pinned to the visible edge of the scroll container: sticky,
 * with negative margin cancelling its own height so it takes no content
 * space; pointer-events pass through, leaving scroll and keyboard roving
 * unobstructed. `surface` is the fade's starting color (menus use popover,
 * collapsible bodies use card).
 */
export function ScrollFade(props: { edge: "top" | "bottom"; surface?: string }) {
  const surface = props.surface ?? "var(--popover)";
  return props.edge === "top" ? (
    <div
      aria-hidden="true"
      data-scroll-fade="top"
      className="steer-scroll-fade"
      style={{ background: `linear-gradient(to bottom, ${surface}, transparent)` }}
    />
  ) : (
    <div
      aria-hidden="true"
      data-scroll-fade="bottom"
      className="steer-scroll-fade"
      style={{ background: `linear-gradient(to top, ${surface}, transparent)` }}
    />
  );
}