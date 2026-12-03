/**
 * 正文里的批注标记（P2）：选区下划线 + 末行编号气泡。
 *
 * 不改 Markdown 渲染树：标记画在转录行区（List 的 rows 容器，position
 * relative、随内容滚动）上的绝对定位覆盖层，坐标由文字锚点还原出的 Range
 * 计算。行未挂载（窗口化之外）或文字对不上（流式重渲染使锚点失效）就不画
 * ——隐藏而非错位。覆盖层整体不接鼠标，只有编号气泡露在文字行上方的一截
 * 可悬停/点击，正文划词不受影响。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { View } from "../../ui/nsh";
import { token } from "../../ui/tokens";
import { setHoveredSelectionComment, subscribeHoveredSelectionComment, type SelectionCommentItem } from "../../store/selection-comments";
import { lineRectsOf, resolveTextAnchor } from "./anchor";
import { NumberBadge, annotationVariantOf, type AnnotationVariant } from "./number-badge";
import { useHoverEvents } from "./hover";

/** 一条标记的布局（层坐标） */
interface MarkLayout {
  id: string;
  number: number;
  variant: AnnotationVariant;
  lines: { left: number; top: number; width: number; height: number }[];
  bubble: { left: number; top: number };
}

const BUBBLE_SIZE = 18;

/** 转录行区的定位宿主：任意行包装（data-list-key）的 parentElement */
function rowsHostOf(root: HTMLElement | null): HTMLElement | null {
  const row = root?.querySelector<HTMLElement>("[data-list-key]");
  return row?.parentElement ?? null;
}

function sameLayouts(a: readonly MarkLayout[], b: readonly MarkLayout[]): boolean {
  return (
    a.length === b.length &&
    a.every((current, index) => {
      const candidate = b[index];
      return (
        candidate !== undefined &&
        current.id === candidate.id &&
        current.number === candidate.number &&
        current.variant === candidate.variant &&
        JSON.stringify(current.lines) === JSON.stringify(candidate.lines) &&
        JSON.stringify(current.bubble) === JSON.stringify(candidate.bubble)
      );
    })
  );
}

/** 一个编号气泡：press 走 View 的 onPress，hover 经 ref 原生挂；chip 行悬停时加 ring */
function MarkBubble(props: {
  layout: MarkLayout;
  onActivate: (id: string, anchor: { center: number; top: number; bottom: number }) => void;
}) {
  const hitRef = useRef<HTMLDivElement | null>(null);
  const layout = props.layout;
  const [hovered, setHovered] = useState(false);
  useEffect(() => subscribeHoveredSelectionComment((id) => setHovered(id === layout.id)), [layout.id]);
  useHoverEvents(
    hitRef,
    () => setHoveredSelectionComment(layout.id),
    () => setHoveredSelectionComment(null),
  );
  return (
    <View
      class="absolute"
      style={{ left: layout.bubble.left, top: layout.bubble.top, width: BUBBLE_SIZE, height: BUBBLE_SIZE }}
    >
      <NumberBadge value={layout.number} variant={layout.variant} mark highlighted={hovered} />
      {/* 气泡本身不接鼠标，只有露在文字行上方的一截（14px）可悬停/点击：
          底边探入文字行的部分不挡正文划词 */}
      <View
        ref={hitRef}
        role="button"
        testID={`selection-mark-${layout.number}`}
        accessibilityLabel={String(layout.number)}
        class="pointer-events-auto absolute cursor-pointer"
        style={{ left: 0, top: 0, right: 0, height: 14 }}
        onPress={() =>
          props.onActivate(layout.id, {
            center: layout.bubble.left + BUBBLE_SIZE / 2,
            top: layout.bubble.top,
            bottom: layout.bubble.top + BUBBLE_SIZE,
          })
        }
      />
    </View>
  );
}

export function SelectionAnnotationMarks(props: {
  rootRef: RefObject<HTMLElement | null>;
  items: readonly SelectionCommentItem[];
  onActivate: (id: string, anchor: { center: number; top: number; bottom: number }) => void;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [layouts, setLayouts] = useState<readonly MarkLayout[]>([]);
  const itemsRef = useRef(props.items);
  itemsRef.current = props.items;
  const layoutsRef = useRef<readonly MarkLayout[]>([]);
  const frameRef = useRef<number | null>(null);

  const measure = useCallback(() => {
    frameRef.current = null;
    const root = props.rootRef.current;
    const nextHost = rowsHostOf(root);
    setHost((current) => (current === nextHost ? current : nextHost));
    if (!root || !nextHost) {
      layoutsRef.current = [];
      setLayouts((current) => (current.length === 0 ? current : []));
      return;
    }
    const hostRect = nextHost.getBoundingClientRect();
    const next: MarkLayout[] = [];
    itemsRef.current.forEach((item, index) => {
      const anchor = item.anchor;
      if (!anchor) return;
      const row = root.querySelector<HTMLElement>(`[data-list-key="${CSS.escape(item.messageId)}"]`);
      if (!row) return;
      const range = resolveTextAnchor(row, anchor);
      if (!range) return;
      const lines = lineRectsOf(range);
      const last = lines[lines.length - 1];
      if (!last) return;
      next.push({
        id: item.id,
        number: index + 1,
        variant: annotationVariantOf(item.comment),
        lines: lines.map((line) => ({
          left: line.left - hostRect.left,
          top: line.top - hostRect.top,
          width: line.right - line.left,
          height: line.bottom - line.top,
        })),
        // 气泡贴在选区末尾右上方：底边探入文字行约 4px，其余在行间空隙
        bubble: { left: last.right - hostRect.left - 3, top: last.top - hostRect.top - 14 },
      });
    });
    if (!sameLayouts(layoutsRef.current, next)) {
      layoutsRef.current = next;
      setLayouts(next);
    }
  }, [props.rootRef]);

  const schedule = useCallback(() => {
    if (frameRef.current !== null) return;
    frameRef.current = requestAnimationFrame(measure);
  }, [measure]);

  // 条目变化即量；行挂载/卸载、流式增量、重排经观察器跟上（合并到下一帧）
  useEffect(() => {
    schedule();
  }, [props.items, schedule]);

  const active = props.items.length > 0;
  useEffect(() => {
    const root = props.rootRef.current;
    if (!active || !root) return;
    const scroll = root.closest("[data-testid=session-transcript]") ?? root;
    const mutations = new MutationObserver((records) => {
      // 覆盖层自身的更新（style/形态变化）也在这棵子树里：过滤掉，否则自我触发成环
      const external = records.some(
        (record) =>
          !(record.target instanceof Element ? record.target : record.target.parentElement)?.closest("[data-selection-marks]"),
      );
      if (external) schedule();
    });
    mutations.observe(scroll, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: ["style", "class", "open"],
    });
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(schedule);
    resize?.observe(scroll);
    window.addEventListener("resize", schedule);
    return () => {
      mutations.disconnect();
      resize?.disconnect();
      window.removeEventListener("resize", schedule);
      if (frameRef.current !== null) cancelAnimationFrame(frameRef.current);
      frameRef.current = null;
    };
  }, [active, props.rootRef, schedule]);

  if (!host || layouts.length === 0) return null;
  return createPortal(
    <View data-selection-marks="" aria-hidden="false" class="pointer-events-none select-none absolute" style={{ inset: 0 }}>
      {layouts.map((layout) => {
        const solid = layout.variant === "comment";
        const underlineColor = token("info");
        return (
          <View key={layout.id} data-selection-mark={layout.id} class="absolute" style={{ inset: 0 }}>
            {layout.lines.map((line, index) => (
              <View
                key={index}
                class="absolute"
                style={{
                  left: line.left,
                  top: line.top,
                  width: line.width,
                  height: line.height,
                  borderBottom: `1.5px ${solid ? "solid" : "dotted"} ${underlineColor}`,
                }}
              />
            ))}
            <MarkBubble layout={layout} onActivate={props.onActivate} />
          </View>
        );
      })}
    </View>,
    host,
  );
}
