/**
 * 转录里图片的看图面：放大、缩小、平移、切图，然后离开。
 *
 * 交互只做「看图」本分——不做标注、编辑、下载：
 * - 滚轮缩放不需要修饰键，指针锚定（光标下的像素不动），50%–300% 有界；
 * - 缩放溢出后拖拽平移，平移夹在图的边界里；grab/grabbing 光标只在溢出时；
 * - 点空白关闭、点图片不关（只看 target 是不是舞台本身），Esc 由 Dialog 走
 *   onCancel；
 * - 同一条消息多图时左右箭头与 ArrowLeft/ArrowRight 切换，切图重置缩放；
 * - 关闭后焦点回到打开它的缩略图：缩略图在按下时先 focus 自己，Dialog 的
 *   焦点还原记的就是它。
 *
 * 缩放/平移的数学是纯函数（本文件导出），几何在单测里用显式尺寸验，
 * 组件测开关与焦点。
 */
import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Dialog } from "../ui/dialog";
import { View } from "../ui/nsh";
import { Glyph } from "../ui/glyphs";
import { K, t } from "../ui/i18n";
import { token } from "../ui/tokens";
import { imageDataUri } from "./attachments";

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

export function ImageLightbox(props: {
  /** 同一条消息里的图片（base64 data URI 的形状） */
  images: readonly { mimeType: string; data: string }[];
  index: number;
  onIndexChange: (index: number) => void;
  onClose: () => void;
}) {
  const count = props.images.length;
  const [state, setState] = useState<ZoomState>(INITIAL_ZOOM);
  /** 图的基础显示尺寸（布局尺寸；transform 不影响 offsetWidth/Height） */
  const [base, setBase] = useState<Size>({ width: 0, height: 0 });
  const stageRef = useRef<HTMLDivElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const moved = useRef(false);
  const [dragging, setDragging] = useState(false);

  // 切图重置缩放与平移（换了图，之前的取景没有意义）
  useEffect(() => {
    setState(INITIAL_ZOOM);
    drag.current = null;
    moved.current = false;
    setDragging(false);
  }, [props.index]);

  const go = (step: number) => {
    if (count < 2) return;
    props.onIndexChange((props.index + step + count) % count);
  };

  // 键盘左右切图；Esc 归 Dialog 的 onCancel
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "ArrowLeft") go(-1);
      else if (event.key === "ArrowRight") go(1);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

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
    if (!canPan || event.button !== 0) return;
    event.preventDefault();
    drag.current = { x: event.clientX, y: event.clientY };
    moved.current = false;
    setDragging(true);
    event.currentTarget.setPointerCapture(event.pointerId);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const last = drag.current;
    if (!last) return;
    const delta = { x: event.clientX - last.x, y: event.clientY - last.y };
    if (Math.abs(delta.x) + Math.abs(delta.y) > 2) moved.current = true;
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

  const onStageClick = (event: ReactMouseEvent<HTMLDivElement>) => {
    // 拖拽结束浏览器补发的 click 不算「点空白」
    if (moved.current) {
      moved.current = false;
      return;
    }
    if (event.target === event.currentTarget) props.onClose();
  };

  const current = props.images[props.index];
  if (!current) return null;
  const arrowClass =
    "absolute flex h-8 w-8 items-center justify-center rounded-(--radius-full) border border-line bg-popover hover:bg-hover active:opacity-70 focus-visible:bg-accent";

  return (
    <Dialog
      testID="image-lightbox"
      open
      animation="fade"
      class="m-0"
      style={{ width: "100%", height: "100%", maxHeight: "none", overflow: "hidden", background: "transparent", padding: 0 }}
      backdropClass="bg-scrim"
      accessibilityLabel={t(K.session.imageAttachment)}
      onCancel={props.onClose}
    >
      <div
        ref={stageRef}
        data-testid="image-lightbox-stage"
        onClick={onStageClick}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        style={{
          position: "relative",
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          overflow: "hidden",
          cursor: canPan ? (dragging ? "grabbing" : "grab") : "default",
          userSelect: "none",
        }}
      >
        <img
          ref={imageRef}
          data-testid="image-lightbox-image"
          data-zoom={Math.round(state.zoom * 100) / 100}
          src={imageDataUri(current)}
          alt={t(K.session.imageAttachment)}
          draggable={false}
          onLoad={(event) => {
            const image = event.currentTarget;
            setBase({ width: image.offsetWidth, height: image.offsetHeight });
          }}
          style={{
            display: "block",
            maxWidth: "calc(100vw - 96px)",
            maxHeight: "calc(100vh - 96px)",
            objectFit: "contain",
            transform: `translate(${state.offsetX}px, ${state.offsetY}px) scale(${state.zoom})`,
            transformOrigin: "center center",
          }}
        />
        {count > 1 ? (
          <>
            <View
              role="button"
              testID="image-lightbox-previous"
              accessibilityLabel={t(K.session.imagePrevious)}
              class={arrowClass}
              style={{ left: 20, top: "50%", marginTop: -16 }}
              onPress={() => go(-1)}
            >
              <Glyph name="chevron-left" size={12} tint={token("muted-foreground")} />
            </View>
            <View
              role="button"
              testID="image-lightbox-next"
              accessibilityLabel={t(K.session.imageNext)}
              class={arrowClass}
              style={{ right: 20, top: "50%", marginTop: -16 }}
              onPress={() => go(1)}
            >
              <Glyph name="chevron-right" size={12} tint={token("muted-foreground")} />
            </View>
            <div
              data-testid="image-lightbox-counter"
              style={{
                position: "absolute",
                bottom: 20,
                left: "50%",
                transform: "translateX(-50%)",
                color: token("faint"),
                fontSize: "var(--text-ui-xs)",
                lineHeight: "16px",
              }}
            >
              {`${props.index + 1} / ${count}`}
            </div>
          </>
        ) : null}
        <View
          role="button"
          testID="image-lightbox-close"
          accessibilityLabel={t(K.session.imageClose)}
          tooltip={t(K.session.imageClose)}
          class="absolute flex h-6 w-6 items-center justify-center rounded-(--radius-full) border border-line bg-popover hover:bg-hover active:opacity-70 focus-visible:bg-accent"
          style={{ right: 12, top: 12 }}
          onPress={props.onClose}
        >
          <Glyph name="close" size={10} tint={token("muted-foreground")} />
        </View>
      </div>
    </Dialog>
  );
}
