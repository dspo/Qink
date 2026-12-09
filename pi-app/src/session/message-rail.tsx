/**
 * 用户消息导航 rail：转录区左缘一条刻度尺，一条 user 消息一个刻度，
 * 有提问即恒显示（User 定案：窄容器也不保留隐藏态，早期的宽度门 /
 * 左缘热区 / overlay 伸出机制已退役）。hover/focus 出「山形」梯度
 * （离交互刻度越近越长越浓）与两段预览气泡（用户的话 2 行 + 本轮助手
 * 回复 3 行），点击 align-start 跳过去，scroll-spy 把离视口顶最近的
 * 提问刻度加深。行为规格：10px 槽、2×12 刻度、120/80ms 气泡延迟、
 * 220 字两段预览；透明底，刻度浮在让出的左内边距上。实现走本仓库
 * 原语与令牌：刻度序列复用虚拟化 List（长转录 rail 自己也窗口化），
 * scroll-spy 与预览截断是纯函数，跳转经 List 的偏移表（窗口外的行
 * 不需要 DOM 锚）。
 *
 * 装配在 chat-view 的转录容器里（position relative 的覆盖层，与计划面板
 * 同形态）：rail 渲染时转录内容左内边距让出 12px，文字不滑到刻度下面
 * （onEnabled 随 hasTicks 回报）。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Text } from "../ui/nsh";
import { reduceMotion, shadowRaised } from "../ui/glyphs";
import { SHEET_FONT } from "../ui/fonts";
import { K, t } from "../ui/i18n";
import { token } from "../ui/tokens";
import { List, type ListRef, type ListScrollEvent } from "../ui/list";
import type { Entry } from "../store/transcript";
import { useReactive } from "../ui/reactive";

// --- 几何与延迟（行为规格常量） -----------------------------------------------

/** rail 距转录区左缘 12、自身宽 24 */
export const RAIL_LEFT = 12;
export const RAIL_WIDTH = 24;
/** 一个刻度的虚拟槽高 */
export const TICK_SLOT = 10;
/** 气泡：宽 320、rail 右侧 8、开 120ms / 关 80ms */
export const POPOVER_WIDTH = 320;
export const POPOVER_SIDE_OFFSET = 8;
export const POPOVER_OPEN_DELAY = 120;
export const POPOVER_CLOSE_DELAY = 80;
/** 预览：最多 220 字、两段 */
export const PREVIEW_MAX_CHARS = 220;
export const PREVIEW_MAX_PARAGRAPHS = 2;

// --- 纯函数（单测面） ---------------------------------------------------------

/**
 * 预览文本：空白折成单空格、空行分段取前两段、段间留一个换行（气泡里
 * pre-line 画两段）；超长按 217 截 + 「...」。空文本原样返回空串，兜底
 * 文案由调用方给。
 */
export function buildPreviewText(
  text: string,
  maxChars: number = PREVIEW_MAX_CHARS,
  maxParagraphs: number = PREVIEW_MAX_PARAGRAPHS,
): string {
  const paragraphs = text
    .split(/\n[ \t]*\n/)
    .map((paragraph) => paragraph.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .slice(0, maxParagraphs);
  const joined = paragraphs.join("\n");
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, maxChars - 3).trimEnd()}...`;
}

/** 一个刻度：user 行在转录里的下标（跳转用）、两段预览素材、是否在跑 */
export interface RailItem {
  id: string;
  index: number;
  userText: string;
  /** 随消息图片数：纯图片消息的气泡兜底文案用 */
  images: number;
  assistantText: string;
  running: boolean;
}

/**
 * 刻度序列：每条 user 行一个（Steer 的 user 行都是真实用户发送，系统上下文
 * 不走 user 行）；助手预览取它之后、下一条 user 之前的首条助手文本。
 * 流式中最后一条提问标 running（本轮还在产出）。
 */
export function buildRailItems(entries: readonly Entry[], streaming: boolean): RailItem[] {
  const items: RailItem[] = [];
  for (let index = 0; index < entries.length; index += 1) {
    const row = entries[index];
    if (row.kind !== "user") continue;
    let assistantText = "";
    for (let next = index + 1; next < entries.length; next += 1) {
      const ahead = entries[next];
      if (ahead.kind === "user") break;
      if (ahead.kind === "assistant" && !assistantText) assistantText = ahead.text;
    }
    items.push({ id: row.id, index, userText: row.text, images: row.images?.length ?? 0, assistantText, running: false });
  }
  if (streaming && items.length > 0) items[items.length - 1].running = true;
  return items;
}

/** 刻度的视觉态：tone 决定墨色（focus/active 用 foreground，idle 用淡墨） */
export interface BarVisual {
  scale: number;
  opacity: number;
  tone: "focus" | "active" | "idle";
}

/**
 * 山形梯度：交互（hover/focus）刻度距离 0/1/2/3+ → scaleX 2.6/1.7/1.25/1、
 * 不透明度 1/0.86/0.72/0.58（渲染时 scale 夹到 2）。无交互时只有 scroll-active
 * 刻度加深（foreground @0.9、不拉长）。running 刻度不透明度下限 0.72。
 */
export function barVisualState(distance: number | undefined, active: boolean, running: boolean): BarVisual {
  let visual: BarVisual;
  if (distance === undefined) {
    visual = active ? { scale: 1, opacity: 0.9, tone: "active" } : { scale: 1, opacity: 0.58, tone: "idle" };
  } else if (distance === 0) {
    visual = { scale: 2.6, opacity: 1, tone: "focus" };
  } else if (distance === 1) {
    visual = { scale: 1.7, opacity: 0.86, tone: "idle" };
  } else if (distance === 2) {
    visual = { scale: 1.25, opacity: 0.72, tone: "idle" };
  } else {
    visual = { scale: 1, opacity: 0.58, tone: "idle" };
  }
  if (running) visual = { ...visual, opacity: Math.max(visual.opacity, 0.72) };
  return visual;
}

/**
 * scroll-spy：视口 [scrollTop, scrollTop+viewportHeight] 内挑起点离视口顶
 * 最近的 user 行（平局取起点更小者）；没有重叠的取视口顶之上最后一条，
 * 再没有取顶之下第一条。offsets 是 List 的行起点前缀表，inset 是
 * header+内边距前缀——与 scrollToIndex 同一坐标口径。
 */
export function resolveActiveUserIndex(
  items: readonly RailItem[],
  layout: { inset: number; offsets: number[] },
  scrollTop: number,
  viewportHeight: number,
): number {
  if (items.length === 0) return -1;
  const viewportEnd = scrollTop + viewportHeight;
  let best = -1;
  let bestDistance = Infinity;
  let bestStart = Infinity;
  let lastAbove = -1;
  let firstBelow = -1;
  for (let i = 0; i < items.length; i += 1) {
    const start = layout.inset + (layout.offsets[items[i].index] ?? 0);
    const end = layout.inset + (layout.offsets[items[i].index + 1] ?? start);
    if (start <= scrollTop) lastAbove = i;
    if (firstBelow < 0 && start > scrollTop) firstBelow = i;
    if (start < viewportEnd && end > scrollTop) {
      const distance = Math.abs(start - scrollTop);
      if (distance < bestDistance || (distance === bestDistance && start < bestStart)) {
        best = i;
        bestDistance = distance;
        bestStart = start;
      }
    }
  }
  if (best >= 0) return best;
  if (lastAbove >= 0) return lastAbove;
  if (firstBelow >= 0) return firstBelow;
  return 0;
}

/** 气泡纵向碰撞避让：align-start 的期望顶夹进容器 [pad, bound-pad-height] */
export function clampPopoverTop(desired: number, height: number, bound: number, pad = 8): number {
  const max = Math.max(pad, bound - pad - height);
  return Math.min(Math.max(desired, pad), max);
}

/** rail 自滚的 align-auto：active 槽在 rail 视口外时最小滚动量，在内返回 null */
export function railSelfScrollTarget(start: number, end: number, top: number, height: number): number | null {
  if (start < top) return start;
  if (end > top + height) return end - height;
  return null;
}

// --- 组件 ---------------------------------------------------------------------

/** 一个刻度：原生 button（键盘可达），里面一条 origin-left 的横线。
 * idle 底色走 class（内联 background 会压过 :focus-visible 的底色高亮）。 */
function Tick(props: {
  i: number;
  item: RailItem;
  visual: BarVisual;
  active: boolean;
  onEnter: (source: "hover" | "focus") => void;
  onLeave: (source: "hover" | "focus") => void;
  onPointerDown: () => void;
  onPress: () => void;
}) {
  const still = reduceMotion();
  const scale = Math.min(props.visual.scale, 2);
  return (
    <button
      type="button"
      className="rail-tick"
      data-testid={`message-rail-tick-${props.i}`}
      data-tick={props.i}
      data-active={props.active ? "true" : "false"}
      data-running={props.item.running ? "true" : "false"}
      data-visual-scale={props.visual.scale}
      aria-label={t(K.session.navJump, { index: props.i + 1 })}
      aria-current={props.active ? "location" : undefined}
      onPointerEnter={() => props.onEnter("hover")}
      onPointerLeave={() => props.onLeave("hover")}
      onPointerDown={props.onPointerDown}
      onFocus={() => props.onEnter("focus")}
      onBlur={() => props.onLeave("focus")}
      onClick={props.onPress}
      style={{
        width: RAIL_WIDTH,
        height: TICK_SLOT,
        display: "flex",
        alignItems: "center",
        padding: 0,
        border: "none",
        borderRadius: "var(--radius-small)",
      }}
    >
      <span
        className="rail-tick-line"
        style={{
          height: 2,
          width: 12,
          borderRadius: "var(--radius-small)",
          transformOrigin: "left center",
          transform: `scaleX(${scale})`,
          opacity: props.visual.opacity,
          ...(props.visual.tone !== "idle" ? { backgroundColor: token("foreground") } : {}),
          ...(still
            ? {}
            : {
                transitionProperty: "transform, opacity, background-color",
                transitionDuration: "150ms",
                transitionTimingFunction: "ease-out",
              }),
        }}
      />
    </button>
  );
}

export function MessageRail(props: {
  entries: () => Entry[];
  streaming: () => boolean;
  /** 转录 List 的命令面（跳转与布局快照） */
  list: () => ListRef | null;
  /** 转录的滚动事件（scroll-spy 的驱动） */
  scroll: () => ListScrollEvent | null;
  /** 启用位回报：转录内容据此让出左内边距 */
  onEnabled: (enabled: boolean) => void;
}) {
  useReactive();
  const items = buildRailItems(props.entries(), props.streaming());
  // 单条提问也画（issue #10）：刻度的作用不只是「多条之间导航」，还标出这一问
  // 在转录里的位置。版式代价：内容左内边距 24→36，单条时文字也左移 12px。
  const hasTicks = items.length >= 1;

  const navRef = useRef<HTMLElement | null>(null);
  // 启用位回报：恒显示语义下 hasTicks 是唯一的门，转录内容据此让出左内边距。
  // 回调走 latest ref（调用方传内联箭头，本体进依赖会每渲染重触发）；
  // 语义只在 hasTicks 变化沿回报（评审：裸依赖 [hasTicks] 靠调用方守约）
  const onEnabledRef = useRef(props.onEnabled);
  onEnabledRef.current = props.onEnabled;
  useLayoutEffect(() => {
    onEnabledRef.current(hasTicks);
  }, [hasTicks]);

  // scroll-spy：滚动事件驱动，布局读放在 effect（render 期读 rect 是强同步
  // 布局，每个滚动事件一次太贵）；active 存信号，render 只读值
  const activeIndex = useSignal(items.length > 0 ? 0 : -1);
  useSignalEffect(() => {
    const event = props.scroll();
    const rows = buildRailItems(props.entries(), props.streaming());
    const layout = props.list()?.measureLayout() ?? null;
    activeIndex.value =
      event && layout ? resolveActiveUserIndex(rows, layout, event.offset.y, event.size.height) : rows.length > 0 ? 0 : -1;
  });

  // 交互位分 hover/focus 两源：山形中心取 focus 优先。rail 自滚后静止指针
  // 可能落在别的刻度上，mountain 过渡改变 hit-test 会发 pointerleave——若
  // 共用一个交互位，鼠标边界事件会把键盘 focus 刚开的气泡清掉。各源只清自己。
  const hover = useSignal<number | null>(null);
  const focus = useSignal<number | null>(null);
  // pointer 触发的 focus 不算 focus 源：Chromium 点 button 必落焦点，若记进
  // focus 源，点过一次后山形钉死、气泡关不掉（hover 永远输）。pointerdown
  // 标记一次、focus 消费一次——键盘 Tab 无 pointerdown 前置，照旧进 focus 源。
  // （:focus-visible 是平台同义判据，happy-dom 无点击/键盘模态区分，标记法两环境同行为）
  const pointerFocus = useRef(false);
  const interaction = focus.value ?? hover.value;
  const popoverFor = useSignal<number | null>(null);

  const openTimer = useRef<number | null>(null);
  const closeTimer = useRef<number | null>(null);
  const clearTimers = () => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    openTimer.current = null;
    closeTimer.current = null;
  };
  const scheduleClose = () => {
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    openTimer.current = null;
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = window.setTimeout(() => {
      popoverFor.value = null;
      closeTimer.current = null;
    }, POPOVER_CLOSE_DELAY);
  };
  const enterTick = (i: number, source: "hover" | "focus") => {
    if (source === "hover") hover.value = i;
    else focus.value = i;
    if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
    closeTimer.current = null;
    if (popoverFor.value !== null) {
      // 气泡开着：刻度间移动立即换内容（不再等开延迟）
      popoverFor.value = i;
      return;
    }
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    openTimer.current = window.setTimeout(() => {
      popoverFor.value = i;
      openTimer.current = null;
    }, POPOVER_OPEN_DELAY);
  };
  const leaveTick = (source: "hover" | "focus") => {
    if (source === "hover") hover.value = null;
    else focus.value = null;
    const rest = focus.value ?? hover.value;
    if (rest === null) {
      scheduleClose();
      return;
    }
    // 另一源还在：山形与气泡跟过去，不关
    if (popoverFor.value !== null) {
      popoverFor.value = rest;
      return;
    }
    // 气泡未开：待开定时器可能指着离开的源，归位到剩余源
    if (openTimer.current !== null) window.clearTimeout(openTimer.current);
    openTimer.current = window.setTimeout(() => {
      popoverFor.value = rest;
      openTimer.current = null;
    }, POPOVER_OPEN_DELAY);
  };
  useEffect(
    () => () => {
      clearTimers();
    },
    [],
  );

  // 跳转：挂载行直接 smooth align-start；窗口外的行先 instant 落估高、
  // 等行挂载（≤12 帧）再精确 align——偏移表实测沉降后落顶才准
  const jumpFrame = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (jumpFrame.current !== null) cancelAnimationFrame(jumpFrame.current);
    },
    [],
  );
  const jumpTo = (i: number) => {
    const list = props.list();
    if (!list || !items[i]) return;
    // 连点两个刻度：取消上一次的挂载重试，别让它最后一次 smooth 覆盖本次
    if (jumpFrame.current !== null) cancelAnimationFrame(jumpFrame.current);
    const target = items[i].index;
    const smooth = !reduceMotion();
    if (list.rowElement(target)) {
      list.scrollToIndex({ index: target, animated: smooth });
      return;
    }
    list.scrollToIndex({ index: target, animated: false });
    let frames = 0;
    const retry = () => {
      jumpFrame.current = null;
      if (list.rowElement(target) || frames >= 12) {
        list.scrollToIndex({ index: target, animated: smooth });
        return;
      }
      frames += 1;
      jumpFrame.current = requestAnimationFrame(retry);
    };
    jumpFrame.current = requestAnimationFrame(retry);
  };

  // rail 自滚：active 刻度保持在 rail 视口内（align-auto 最小滚动）。
  // start/end/top 都行区相对口径，scrollToOffset 内部补 inset（与 scrollToIndex 同）
  let railList: ListRef | null = null;
  const active = activeIndex.value;
  useEffect(() => {
    if (!railList || active < 0 || !hasTicks) return;
    const railLayout = railList.measureLayout();
    const pos = railList.measureScrollPosition();
    if (!railLayout || !pos) return;
    const start = railLayout.offsets[active] ?? 0;
    const end = railLayout.offsets[active + 1] ?? start;
    const top = (railLayout.offsets[pos.index] ?? 0) + pos.offset;
    const target = railSelfScrollTarget(start, end, top, railLayout.viewport);
    if (target !== null) railList.scrollToOffset({ offset: target, animated: false });
  }, [active, hasTicks]);

  // 气泡纵向位置：align-start（刻度顶）夹进转录容器；横向 rail 右 8
  const popoverRef = useRef<HTMLDivElement | null>(null);
  const [popoverTop, setPopoverTop] = useState(0);
  const openItem = popoverFor.value !== null ? items[popoverFor.value] : undefined;
  useLayoutEffect(() => {
    if (popoverFor.value === null) return;
    const nav = navRef.current;
    const pop = popoverRef.current;
    const host = nav?.parentElement;
    if (!nav || !pop || !host) return;
    const tick = nav.querySelector<HTMLElement>(`[data-tick="${popoverFor.value}"]`);
    const hostRect = host.getBoundingClientRect();
    const tickRect = tick?.getBoundingClientRect();
    const popRect = pop.getBoundingClientRect();
    const desired = (tickRect ? tickRect.top : hostRect.top) - hostRect.top;
    setPopoverTop(clampPopoverTop(desired, popRect.height, hostRect.height));
  }, [popoverFor.value, items.length]);

  if (!hasTicks) return null;
  // 恒显示：透明底、刻度浮在让出的左内边距上，无进出过渡（常驻即无隐显）
  return (
    <nav
      ref={navRef}
      data-testid="message-rail"
      data-setsize={items.length}
      aria-label={t(K.session.navLabel)}
      style={{
        position: "absolute",
        left: RAIL_LEFT,
        top: 0,
        bottom: 0,
        width: RAIL_WIDTH,
        zIndex: 10,
        pointerEvents: "none",
      }}
    >
      {/* 刻度序列自己也是虚拟化 List：槽高 10，垂直居中、上下共留 96 */}
      <List
        testID="message-rail-list"
        each={items}
        keyExtractor={(item) => item.id}
        estimatedItemSize={TICK_SLOT}
        style={{
          position: "absolute",
          top: "50%",
          transform: "translateY(-50%)",
          width: RAIL_WIDTH,
          maxHeight: "calc(100% - 96px)",
          pointerEvents: "auto",
        }}
        onScroll={() => {
          // rail 自己滚动时收起山形与气泡（规格同）
          hover.value = null;
          focus.value = null;
          popoverFor.value = null;
          clearTimers();
        }}
        ref={(node) => {
          railList = node;
        }}
      >
        {(item, index) => {
          const i = index();
          const distance = interaction !== null ? Math.abs(i - interaction) : undefined;
          return (
            <Tick
              i={i}
              item={item()}
              visual={barVisualState(distance, i === active, item().running)}
              active={i === active}
              onEnter={(source) => {
                if (source === "focus" && pointerFocus.current) {
                  pointerFocus.current = false;
                  return;
                }
                enterTick(i, source);
              }}
              onLeave={leaveTick}
              onPointerDown={() => {
                pointerFocus.current = true;
              }}
              onPress={() => jumpTo(i)}
            />
          );
        }}
      </List>
      {/* 预览气泡：纯文本两段（用户 2 行 + 助手 3 行），可移入（宽限内不关） */}
      {openItem ? (
        <div
          ref={popoverRef}
          data-testid="message-rail-popover"
          onPointerEnter={() => {
            if (closeTimer.current !== null) window.clearTimeout(closeTimer.current);
            closeTimer.current = null;
          }}
          onPointerLeave={scheduleClose}
          style={{
            position: "absolute",
            left: RAIL_WIDTH + POPOVER_SIDE_OFFSET,
            top: popoverTop,
            width: POPOVER_WIDTH,
            // 百分比相对 nav（24px）会算出负值：按视口口径夹（规格同）
            maxWidth: "calc(100vw - 2rem)",
            display: "flex",
            flexDirection: "column",
            gap: "var(--space-4)",
            padding: "var(--space-6)",
            borderRadius: "var(--radius-control)",
            borderWidth: 1,
            borderStyle: "solid",
            borderColor: token("line"),
            backgroundColor: token("popover"),
            boxShadow: shadowRaised(),
            pointerEvents: "auto",
          }}
        >
          <Text
            numberOfLines={2}
            style={{
              fontFamily: SHEET_FONT,
              fontSize: "var(--text-ui-sm)",
              lineHeight: "20px",
              fontWeight: 500,
              whiteSpace: "pre-line",
              color: token("popover-foreground"),
            }}
          >
            {buildPreviewText(openItem.userText) ||
              (openItem.images > 0 ? t(K.session.navImages, { count: openItem.images }) : t(K.session.navUserFallback))}
          </Text>
          <Text
            testID="message-rail-popover-assistant"
            numberOfLines={3}
            style={{
              fontFamily: SHEET_FONT,
              fontSize: "var(--text-ui-sm)",
              lineHeight: "20px",
              whiteSpace: "pre-line",
              color: openItem.assistantText
                ? `color-mix(in srgb, ${token("foreground")} 80%, transparent)`
                : token("faint"),
            }}
          >
            {openItem.assistantText
              ? buildPreviewText(openItem.assistantText)
              : openItem.running
                ? t(K.session.navRunning)
                : t(K.session.navNoAssistant)}
          </Text>
        </div>
      ) : null}
  </nav>
  );
}
