/**
 * 转录里图片的看图面：放大、缩小、平移、切图，然后收起。
 *
 * pi-app 不设对话框：看图面是对话的一部分——点一条消息里的缩略图，查看器就地在
 * 那条消息里展开（缩略图行下方），不盖住页面，其余对话与 composer 照常可用。
 *
 * 交互只做「看图」本分——不做标注、编辑、下载：
 * - 滚轮缩放不需要修饰键，指针锚定（光标下的像素不动），50%–300% 有界；
 * - 缩放溢出后拖拽平移，平移夹在图的边界里；grab/grabbing 光标只在溢出时；
 * - 收起：✕，或焦点在查看器里时按 Esc；收起后焦点回到正在看的那张图的缩略图
 *   （键盘用户不掉到文档开头）；
 * - 同一条消息多图时左右箭头钮与 ←/→ 切换，切图重置缩放。键道只认查看器里的
 *   焦点——它不是模态的，composer 里打字时的方向键不会被它截走。
 *
 * 开合位按消息 id 记在模块 signal 里：行会被虚拟化列表回收，状态不活在行里。
 * 缩放/平移的数学是纯函数（本文件导出），几何在单测里用显式尺寸验。
 */
import { useEffect, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { signal } from "@preact/signals-react";
import { ChevronLeft, ChevronRight, X } from "lucide-react";
import { K, t } from "@/ui/i18n";
import { imageDataUri } from "@/session/attachments";
import { cn } from "cn";

// --- 开合位（按消息 id；行回收不丢）--------------------------------------------

/** 哪条消息的查看器开着、停在第几张 */
const openViewers = signal<Record<string, number>>({});
/**
 * 刚被打开、还没把焦点接过去的查看器（按消息 id）：挂载副作用消费一次。行被
 * 虚拟化列表回收再挂回时没有它——不滚动、不抢焦点（焦点可能正在 composer 里）
 */
const focusPending = new Set<string>();

/** 这条消息的查看器开着时停在第几张；没开是 null */
export function viewerIndexFor(entryId: string): number | null {
  return openViewers.value[entryId] ?? null;
}

/** 开（或切到第 index 张）；传 null 收起 */
export function setViewerIndex(entryId: string, index: number | null): void {
  const rest = { ...openViewers.value };
  if (index === null) {
    delete rest[entryId];
  } else {
    // 从收起到打开才算「刚打开」；开着时切图不算
    if (openViewers.value[entryId] === undefined) focusPending.add(entryId);
    rest[entryId] = index;
  }
  openViewers.value = rest;
}

/** 这一次挂载是不是用户刚打开的（不是回收重挂）：是则消费掉标记 */
function consumeViewerFocus(entryId: string): boolean {
  if (!focusPending.has(entryId)) return false;
  focusPending.delete(entryId);
  return true;
}

/** 测试复位：模块 signal 跨用例共享 */
export function resetImageViewers(): void {
  openViewers.value = {};
  focusPending.clear();
}

// --- 缩放/平移的纯数学 --------------------------------------------------------

/** 视口坐标系里的一个点（相对舞台中心） */
export interface Point {
  x: number;
  y: number;
}

/** 一个尺寸（图的基础显示尺寸或舞台尺寸） */
export interface Size {
  width: number;
  height: number;
}

/** 看图状态：缩放倍数与图像中心相对舞台中心的平移 */
export interface ZoomState {
  zoom: number;
  offsetX: number;
  offsetY: number;
}

export const MIN_ZOOM = 0.5;
export const MAX_ZOOM = 3;
/** 滚轮增量 → 缩放比的平均灵敏度（指数曲线：同样的滚动量给同样的缩放比） */
const WHEEL_RATE = 0.0015;

export const INITIAL_ZOOM: ZoomState = { zoom: 1, offsetX: 0, offsetY: 0 };

/** 缩放夹在 [MIN_ZOOM, MAX_ZOOM]；非法值回到 1 */
export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** 滚轮增量 → 新的缩放（向上滚 deltaY < 0，放大） */
export function zoomAfterWheel(zoom: number, deltaY: number): number {
  return clampZoom(zoom * Math.exp(-deltaY * WHEEL_RATE));
}

/** 缩放后的溢出量：图比舞台大多少（0 表示该轴装得下，不能在该轴平移） */
export function overflowOf(zoom: number, base: Size, viewport: Size): { x: number; y: number } {
  return {
    x: Math.max(0, (base.width * zoom - viewport.width) / 2),
    y: Math.max(0, (base.height * zoom - viewport.height) / 2),
  };
}

/** 平移夹到边界内：图边不越过舞台边 */
export function clampOffset(offset: Point, zoom: number, base: Size, viewport: Size): Point {
  const limit = overflowOf(zoom, base, viewport);
  return {
    x: Math.min(limit.x, Math.max(-limit.x, offset.x)),
    y: Math.min(limit.y, Math.max(-limit.y, offset.y)),
  };
}

/**
 * 指针锚定缩放：舞台坐标 point 下的图像点保持不动（先换算再夹边界；
 * 夹边界可能牺牲锚点，但图到底了就该停）。
 */
export function zoomAt(state: ZoomState, nextZoom: number, point: Point, base: Size, viewport: Size): ZoomState {
  const zoom = clampZoom(nextZoom);
  const imageX = (point.x - state.offsetX) / state.zoom;
  const imageY = (point.y - state.offsetY) / state.zoom;
  const offset = clampOffset({ x: point.x - imageX * zoom, y: point.y - imageY * zoom }, zoom, base, viewport);
  return { zoom, offsetX: offset.x, offsetY: offset.y };
}

/** 拖拽平移（delta 是屏幕像素） */
export function panBy(state: ZoomState, delta: Point, base: Size, viewport: Size): ZoomState {
  const offset = clampOffset({ x: state.offsetX + delta.x, y: state.offsetY + delta.y }, state.zoom, base, viewport);
  return { ...state, offsetX: offset.x, offsetY: offset.y };
}

// --- 组件 ---------------------------------------------------------------------

const ARROW_CLASS =
  "absolute flex h-6 w-6 items-center justify-center rounded-full border border-line bg-popover text-muted-foreground shadow-sm hover:bg-hover active:opacity-70 focus-visible:bg-accent focus-visible:outline-none";

export function ImageViewer(props: {
  /** 查看器所属的消息 id：开合位与「刚打开」的标记按它记 */
  entryId: string;
  /** 同一条消息里的图片（base64 data URI 的形状） */
  images: readonly { mimeType: string; data: string }[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
  /**
   * 收起时焦点还给的缩略图：按正在看的第几张现取。调用方在当前文档里找——
   * 行被回收重挂后，先前打开它的那枚旧元素已脱离文档
   */
  restoreTo?: (index: number) => HTMLElement | undefined;
}) {
  const count = props.images.length;
  const [state, setState] = useState<ZoomState>(INITIAL_ZOOM);
  /** 图的基础显示尺寸（布局尺寸；transform 不影响 offsetWidth/Height） */
  const [base, setBase] = useState<Size>({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  // 正在看第几张：收起时按它找缩略图
  const shownIndex = useRef(props.index);
  shownIndex.current = props.index;

  // 用户刚打开（点了缩略图）：把查看器带进视野并聚焦——键道（←/→、Esc）只认
  // 查看器里的焦点。行被虚拟化列表回收后又挂回不算打开：不滚动、不抢焦点
  // （焦点可能正在 composer 里，被抢走后按 Esc 会误关查看器）。卸载分两种：
  // 真收起时焦点还给缩略图（调用方现取；没给就还给挂载时的焦点元素）；回收
  // 导致的卸载查看器仍开着，焦点不动
  useEffect(() => {
    const fallback = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (consumeViewerFocus(props.entryId)) {
      stageRef.current?.scrollIntoView?.({ block: "nearest" });
      stageRef.current?.focus({ preventScroll: true });
    }
    return () => {
      if (viewerIndexFor(props.entryId) !== null) return;
      (props.restoreTo?.(shownIndex.current) ?? fallback)?.focus();
    };
    // restoreTo 只在收起时调用，读的是调用方当前的文档
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 切图重置缩放与平移（换了图，之前的取景没有意义）
  useEffect(() => {
    setState(INITIAL_ZOOM);
    drag.current = null;
    setDragging(false);
  }, [props.index]);

  const go = (step: number) => {
    if (count < 2) return;
    props.onIndexChange((props.index + step + count) % count);
  };

  // 滚轮要能 preventDefault：React 的 onWheel 在根上是 passive，装原生的非 passive
  useEffect(() => {
    const stage = stageRef.current;
    if (!stage) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const image = imageRef.current;
      if (!image) return;
      const rect = stage.getBoundingClientRect();
      const sizes = { width: image.offsetWidth, height: image.offsetHeight };
      const point = {
        x: event.clientX - rect.left - rect.width / 2,
        y: event.clientY - rect.top - rect.height / 2,
      };
      setState((current) =>
        zoomAt(current, zoomAfterWheel(current.zoom, event.deltaY), point, sizes, {
          width: rect.width,
          height: rect.height,
        }),
      );
    };
    stage.addEventListener("wheel", onWheel, { passive: false });
    return () => stage.removeEventListener("wheel", onWheel);
  }, []);

  const stageRect = stageRef.current?.getBoundingClientRect();
  const overflow = overflowOf(state.zoom, base, { width: stageRect?.width ?? 0, height: stageRect?.height ?? 0 });
  const canPan = overflow.x > 0 || overflow.y > 0;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // 控件上的按下不进入拖拽：指针捕获会把随后的 click 改派给舞台，钮就点不动了
    if ((event.target as HTMLElement).closest("button")) return;
    if (!canPan || event.button !== 0) return;
    event.preventDefault();
    drag.current = { x: event.clientX, y: event.clientY };
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const last = drag.current;
    if (!last) return;
    const delta = { x: event.clientX - last.x, y: event.clientY - last.y };
    drag.current = { x: event.clientX, y: event.clientY };
    const image = imageRef.current;
    const rect = event.currentTarget.getBoundingClientRect();
    if (!image) return;
    const sizes = { width: image.offsetWidth, height: image.offsetHeight };
    setState((current) => panBy(current, delta, sizes, { width: rect.width, height: rect.height }));
  };

  const endDrag = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!drag.current) return;
    drag.current = null;
    setDragging(false);
    if (event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.releasePointerCapture(event.pointerId);
    }
  };

  // 键道挂在查看器上（不是 window）：它不模态，别处的方向键与 Esc 各归各位
  const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "ArrowLeft") {
      event.preventDefault();
      go(-1);
    } else if (event.key === "ArrowRight") {
      event.preventDefault();
      go(1);
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      props.onClose();
    }
  };

  const current = props.images[props.index];
  if (!current) return null;

  return (
    <div
      ref={stageRef}
      data-testid="image-viewer"
      tabIndex={0}
      role="region"
      aria-label={t(K.session.imageAttachment)}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      className="relative mt-1.5 flex h-[min(52vh,420px)] min-h-[160px] w-full items-center justify-center overflow-hidden rounded-md border border-line bg-inset p-2 outline-none select-none focus-visible:ring-2 focus-visible:ring-ring"
      style={{ cursor: canPan ? (dragging ? "grabbing" : "grab") : "default" }}
    >
      <img
        ref={imageRef}
        data-testid="image-viewer-image"
        data-zoom={Math.round(state.zoom * 100) / 100}
        src={imageDataUri(current)}
        alt={t(K.session.imageAttachment)}
        draggable={false}
        onLoad={(event) => {
          const image = event.currentTarget;
          setBase({ width: image.offsetWidth, height: image.offsetHeight });
        }}
        style={
          {
            display: "block",
            maxWidth: "100%",
            maxHeight: "100%",
            objectFit: "contain",
            transform: `translate(${state.offsetX}px, ${state.offsetY}px) scale(${state.zoom})`,
            transformOrigin: "center center",
          } as CSSProperties
        }
      />
      {count > 1 ? (
        <>
          <button
            type="button"
            data-testid="image-viewer-previous"
            aria-label={t(K.session.imagePrevious)}
            title={t(K.session.imagePrevious)}
            onClick={() => go(-1)}
            className={cn(ARROW_CLASS, "top-1/2 left-2 -translate-y-1/2")}
          >
            <ChevronLeft className="size-3" />
          </button>
          <button
            type="button"
            data-testid="image-viewer-next"
            aria-label={t(K.session.imageNext)}
            title={t(K.session.imageNext)}
            onClick={() => go(1)}
            className={cn(ARROW_CLASS, "top-1/2 right-2 -translate-y-1/2")}
          >
            <ChevronRight className="size-3" />
          </button>
          <div
            data-testid="image-viewer-counter"
            // 计数放左上：底部居中是转录「回到最新」浮标的位置，查看器落在视口底时会被它盖住
            className="absolute top-2 left-2 flex h-6 items-center rounded-full border border-line bg-popover px-2.5 text-2xs leading-4 tabular-nums text-muted-foreground"
          >
            {`${props.index + 1} / ${count}`}
          </div>
        </>
      ) : null}
      <button
        type="button"
        data-testid="image-viewer-close"
        aria-label={t(K.session.imageClose)}
        title={t(K.session.imageClose)}
        onClick={props.onClose}
        className="absolute top-2 right-2 flex h-6 w-6 items-center justify-center rounded-full border border-line bg-popover text-muted-foreground shadow-sm hover:bg-hover active:opacity-70 focus-visible:bg-accent focus-visible:outline-none"
      >
        <X className="size-2.5" />
      </button>
    </div>
  );
}
