/**
 * 正文里的批注标记（P2）：选区下划线 + 末行编号气泡。
 *
 * 不改 Markdown 渲染树：标记画在转录行区（List 的 rows 容器，position
 * relative、随内容滚动）上的绝对定位覆盖层，坐标由文字锚点还原出的 Range
 * 计算。行未挂载（窗口化之外）或文字对不上（流式重渲染使锚点失效）就不画
 * ——隐藏而非错位。覆盖层整体不接鼠标，只有编号气泡露在文字行上方的一截
 * 可悬停/点击，正文划词不受影响。
 *
 * 已发送（P3）：发送 ACK 记进的 sent 条目改画灰色「已发送」标记（悬停看发送
 * 时的原文与评论，不可点开编辑）。同段多次注释发送只保留最新一条；同处又有
 * 现批注时 sent 被盖住（现批注优先）。sent 编号独立于现批注（各自 1..N）。
 */
import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { View } from "../../ui/nsh";
import { K, t } from "../../ui/i18n";
import { token } from "../../ui/tokens";
import { setHoveredSelectionComment, subscribeHoveredSelectionComment, type SelectionCommentItem } from "../../store/selection-comments";
import { lineRectsOf, resolveTextAnchor } from "./anchor";
import { NumberBadge, annotationVariantOf, isSentVariant, type AnnotationVariant } from "./number-badge";
import { useHoverEvents } from "./hover";

/** 一条标记的布局（层坐标） */
interface MarkLayout {
  id: string;
  number: number;
  variant: AnnotationVariant;
  /** 已发送标记的悬停内容：发送时的原文与评论（现批注没有——点气泡开编辑卡） */
  sentDetail?: { text: string; comment?: string };
  lines: { left: number; top: number; width: number; height: number }[];
  bubble: { left: number; top: number };
}

const BUBBLE_SIZE = 18;

/** 同段判定：同一来源行的同一文字区间（store 的 selectionCommentKey 同口径） */
function markKeyOf(item: SelectionCommentItem): string {
  return item.anchor ? `${item.messageId}:${item.anchor.start}:${item.anchor.end}` : `${item.messageId}:${item.text}`;
}

/**
 * 已发送标记的取材（纯函数）：同段多次注释发送只保留最新一条；同处有现批注
 * 的（键撞上作用域条目）被盖住不画。顺序即保留顺序，编号由调用方按位置铸。
 */
export function sentMarkItems(
  sent: readonly SelectionCommentItem[],
  live: readonly SelectionCommentItem[],
): SelectionCommentItem[] {
  const liveKeys = new Set(live.map(markKeyOf));
  const latest = new Map<string, SelectionCommentItem>();
  for (const item of sent) {
    if (!item.anchor) continue;
    const key = markKeyOf(item);
    if (liveKeys.has(key)) continue;
    latest.delete(key);
    latest.set(key, item);
  }
  return [...latest.values()];
}

/** 一条标记的取材：现批注（作用域位置即编号）与已发送标记（独立编号） */
interface MarkSource {
  id: string;
  number: number;
  variant: AnnotationVariant;
  sentDetail?: { text: string; comment?: string };
  item: SelectionCommentItem;
}

function markSourcesOf(live: readonly SelectionCommentItem[], sent: readonly SelectionCommentItem[]): MarkSource[] {
  const sources: MarkSource[] = sentMarkItems(sent, live).map((item, index) => ({
    id: `sent:${item.id}`,
    number: index + 1,
    variant: annotationVariantOf(item.comment, true),
    sentDetail: { text: item.text, ...(item.comment ? { comment: item.comment } : {}) },
    item,
  }));
  live.forEach((item, index) => {
    sources.push({ id: item.id, number: index + 1, variant: annotationVariantOf(item.comment), item });
  });
  return sources;
}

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
function MarkBubble(props: { layout: MarkLayout; onActivate: (id: string, anchor: { center: number; top: number; bottom: number }) => void }) {
  const hitRef = useRef<HTMLDivElement | null>(null);
  const layout = props.layout;
  const sent = isSentVariant(layout.variant);
  const [hovered, setHovered] = useState(false);
  useEffect(() => subscribeHoveredSelectionComment((id) => setHovered(id === layout.id)), [layout.id]);
  useHoverEvents(
    hitRef,
    () => {
      if (!sent) setHoveredSelectionComment(layout.id);
    },
    () => {
      if (!sent) setHoveredSelectionComment(null);
    },
  );
  // 已发送：不可点开编辑，悬停一截 title 看发送时的原文与评论（多行 title 各端都认 \n）
  const sentTitle = layout.sentDetail
    ? `${t(K.selections.sentTitle)}\n${layout.sentDetail.text}${layout.sentDetail.comment ? `\n——\n${layout.sentDetail.comment}` : ""}`
    : undefined;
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
        {...(sent
          ? { testID: `selection-sent-mark-${layout.number}`, tooltip: sentTitle }
          : {
              role: "button",
              testID: `selection-mark-${layout.number}`,
              accessibilityLabel: String(layout.number),
            })}
        class={sent ? "pointer-events-auto absolute cursor-default" : "pointer-events-auto absolute cursor-pointer"}
        style={{ left: 0, top: 0, right: 0, height: 14 }}
        {...(sent
          ? {}
          : {
              onPress: () =>
                props.onActivate(layout.id, {
                  center: layout.bubble.left + BUBBLE_SIZE / 2,
                  top: layout.bubble.top,
                  bottom: layout.bubble.top + BUBBLE_SIZE,
                }),
            })}
      />
    </View>
  );
}

export function SelectionAnnotationMarks(props: {
  rootRef: RefObject<HTMLElement | null>;
  items: readonly SelectionCommentItem[];
  /** 已发送的批注（store 的 sent 表）：正文画灰色标记，编号独立 */
  sentItems?: readonly SelectionCommentItem[];
  onActivate: (id: string, anchor: { center: number; top: number; bottom: number }) => void;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  const [layouts, setLayouts] = useState<readonly MarkLayout[]>([]);
  const sourcesRef = useRef<readonly MarkSource[]>([]);
  sourcesRef.current = markSourcesOf(props.items, props.sentItems ?? []);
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
    sourcesRef.current.forEach((source) => {
      const anchor = source.item.anchor;
      if (!anchor) return;
      const row = root.querySelector<HTMLElement>(`[data-list-key="${CSS.escape(source.item.messageId)}"]`);
      if (!row) return;
      const range = resolveTextAnchor(row, anchor);
      if (!range) return;
      const lines = lineRectsOf(range);
      const last = lines[lines.length - 1];
      if (!last) return;
      next.push({
        id: source.id,
        number: source.number,
        variant: source.variant,
        ...(source.sentDetail ? { sentDetail: source.sentDetail } : {}),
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
  }, [props.items, props.sentItems, schedule]);

  const active = props.items.length > 0;
  useEffect(() => {
    const root = props.rootRef.current;
    if (!active || !root) return;
    const scroll = root.closest("[data-testid=session-transcript]") ?? root;
    const mutations = new MutationObserver((records) => {
      // 覆盖层自身的更新（style/形态变化）也在这棵子树里：过滤掉，否则自我触发成环
      const external = records.some(
        (record) =>
          !(record.target instanceof Element ? record.target : record.target.parentElement)?.closest("[data-testid=selection-marks]"),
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
    // testID 兼作观察器的自滤标记：覆盖层自身的更新（style/形态变化）不触发重量。
    // nsh 的 View 不透传任意 data-* 属性，标记只能走 testID（data-testid 落 DOM）
    <View testID="selection-marks" class="pointer-events-none select-none absolute" style={{ inset: 0 }}>
      {layouts.map((layout) => {
        const sent = isSentVariant(layout.variant);
        // 有评论系画实线、仅引用系画点线；现批注 info（蓝），已发送换中性灰
        const solid = layout.variant === "comment" || layout.variant === "sent-comment";
        const underlineColor = sent ? token("muted-foreground") : token("info");
        return (
          <View key={layout.id} class="absolute" style={{ inset: 0 }}>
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
