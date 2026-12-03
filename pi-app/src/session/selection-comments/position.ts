/**
 * 浮层的视口钳位（纯函数）：优先锚点上方居中，放不下翻到下方，左右与上下
 * 都钳在视口内。选区工具条与编辑卡共用一套定位语义。
 */
export interface AnchoredPoint {
  center: number;
  top: number;
  bottom: number;
}

const VIEWPORT_MARGIN = 12;
const GAP = 8;

export function anchoredPosition(
  size: { width: number; height: number },
  anchor: AnchoredPoint,
): { left: number; top: number; side: "above" | "below" } {
  const maxWidth = typeof window === "undefined" ? 0 : window.innerWidth;
  const maxHeight = typeof window === "undefined" ? 0 : window.innerHeight;
  const left = Math.max(VIEWPORT_MARGIN, Math.min(maxWidth - size.width - VIEWPORT_MARGIN, anchor.center - size.width / 2));
  const above = anchor.top - size.height - GAP >= VIEWPORT_MARGIN;
  const preferred = above ? anchor.top - size.height - GAP : anchor.bottom + GAP;
  const top = Math.max(VIEWPORT_MARGIN, Math.min(maxHeight - size.height - VIEWPORT_MARGIN, preferred));
  return { left, top, side: above ? "above" : "below" };
}
