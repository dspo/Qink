/**
 * 用户消息导航 rail（v2）：转录区左缘一条刻度尺，一条 user 消息一个刻度，
 * 有提问即恒显示（User 定案：窄容器也不保留隐藏态，早期的宽度门 /
 * 左缘热区 / overlay 伸出机制已退役）。hover/focus 出「山形」梯度
 * （离交互刻度越近越长越浓）与两段预览气泡（用户的话 2 行 + 本轮助手
 * 回复 3 行），点击 align-start 跳过去，scroll-spy 把离视口顶最近的
 * 提问刻度加深。行为规格：10px 槽、2×12 刻度、120/80ms 气泡延迟、
 * 220 字两段预览；透明底，刻度浮在让出的左内边距上。v1 的
 * session/message-rail.tsx 是行为规格的出处（设计规格 §9.2：保留 v1 的
 * 交互，只换视觉），本文件与它逐行为对应；差异只在视觉层——样式全部
 * Tailwind 类（v2 令牌，无组件级 CSS），文本排版走 §3 的 12/16 档。
 * 实现仍走本仓库原语：刻度序列复用虚拟化 List（长转录 rail 自己也窗口
 * 化），scroll-spy 与预览截断是纯函数，跳转经 List 的偏移表（窗口外的
 * 行不需要 DOM 锚）。
 *
 * 装配在会话页的转录容器里（position relative 的覆盖层，session-page.tsx）：
 * rail 渲染时转录内容左内边距让出 12px，文字不滑到刻度下面（onEnabled 随
 * hasTicks 回报）。
 */
import { useSignal, useSignalEffect } from "@preact/signals-react";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { skillCommandText } from "@steer/pi-contracts";
import { K, t } from "@/ui/i18n";
import { List, type ListRef, type ListScrollEvent } from "@/ui/list";
import type { Entry } from "@/store/transcript";
import { reducedMotion } from "@/ui/motion";
import { useReactive } from "@/ui/reactive";
import { cn } from "cn";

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
  /**
   * 用户的话（气泡第一段的素材）。skill 调用的行给 `/skill:<name> <args>`——与 user
   * 气泡的复制同一口径（设计规格 §6，skillCommandText）：`UserEntry.text` 只留
   * 参数，单看参数认不出是哪次调用。
   */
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
    items.push({
      id: row.id,
      index,
      userText: row.invocation ? skillCommandText(row.invocation) : row.text,
      images: row.images?.length ?? 0,
      assistantText,
      running: false,
    });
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
/**
 * 跳转第二段（估高落点 → 实测对齐）要不要 smooth：估高与实测差得比一屏还远
 * 时也瞬跳——第一段已经是瞬跳，修正再 smooth 就是一段明显的回头路；差在
 * 一屏内才 smooth 过去。reduce-motion 下两段都瞬跳。
 */
/**
 * 跳转看护的时长：贴齐后这么久之内，目标行上方的内容一变就重新贴齐。行挂载后
 * 异步内容（代码高亮、公式字体、 mermaid）改变行高多发生在几百毫秒内，只看头
 * 两帧会漏掉。用户一有滚动输入立即收（见 JUMP_INPUT_EVENTS）。
 */
export const JUMP_WATCH_MS = 1200;
/** 目标行迟迟不挂载（估高落点离它太远）的作罢帧数 */
export const JUMP_MOUNT_FRAMES = 12;
/** 用户的滚动输入：命中任一，跳转看护立即收 */
const JUMP_INPUT_EVENTS = ["wheel", "touchstart", "pointerdown", "keydown"] as const;

export function correctionAnimated(distance: number, viewport: number, smooth: boolean): boolean {
  return smooth && Math.abs(distance) <= viewport;
}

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

/** 用户偏好减弱动效（跳转的 smooth/.instant 之别），读 ui/motion.ts 的共享信号。
 *  刻度过渡的 reduce-motion 由 Tailwind 的 motion-reduce: 变体管，不需要这里；
 *  happy-dom 的 matchMedia 返回 false，测试里走的是 smooth/过渡分支。 */
function reduceMotion(): boolean {
  return reducedMotion.value;
}

// --- 组件 ---------------------------------------------------------------------

/** 一个刻度：原生 button（键盘可达），里面一条 origin-left 的横线。
 * idle 淡墨走类（foreground 40%，深色 30%——v1 的 alpha 混合同口径），
 * focus/active 换满墨类；键盘聚焦不画描边、底色高亮替代（全局纪律）。 */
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
  const scale = Math.min(props.visual.scale, 2);
  return (
    <button
      type="button"
      className="flex h-2.5 w-6 items-center rounded-xs border-0 bg-transparent p-0 focus-visible:bg-hover focus-visible:outline-none"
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
    >
      <span
        className={cn(
          "h-0.5 w-3 origin-left rounded-xs",
          props.visual.tone === "idle" ? "bg-foreground/40 dark:bg-foreground/30" : "bg-foreground",
          "transition-[transform,opacity,background-color] duration-150 ease-out motion-reduce:transition-none",
        )}
        style={{ transform: `scaleX(${scale})`, opacity: props.visual.opacity }}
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
  /** 跳转看护时长（毫秒，缺省 JUMP_WATCH_MS）；测试注入缩短 */
  jumpWatchMs?: number;
}) {
  useReactive();
  const items = buildRailItems(props.entries(), props.streaming());
  // 单条提问也画（issue #10）：刻度的作用不只是「多条之间导航」，还标出这一问
  // 在转录里的位置。版式代价：内容左内边距让出 12px，单条时文字也左移。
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

  // 跳转（挂载行与窗口外的行走同一条看护循环）：
  // 1. 第一段——挂载行按 DOM 实测贴齐位 smooth 过去；窗口外的行先瞬跳落估高。
  // 2. 看护——逐帧读目标行的 DOM 实测贴齐位（List.rowScrollTop，滚动不变量）：
  //    变了说明它上方的内容变了（实测高度落表、异步内容改变行高），重新贴齐；
  //    目标行没挂载就按新偏移表再瞬跳逼近。看护期满、用户有滚动输入、或连点
  //    别的刻度时收。修正段的动效见 correctionAnimated。
  const jumpCleanup = useRef<(() => void) | null>(null);
  const stopJump = () => {
    jumpCleanup.current?.();
    jumpCleanup.current = null;
  };
  useEffect(() => stopJump, []);
  const jumpTo = (i: number) => {
    const list = props.list();
    if (!list || !items[i]) return;
    stopJump();
    const target = items[i].index;
    const smooth = !reduceMotion();
    const layout = list.measureLayout();
    const exact = list.rowScrollTop(target);
    if (exact !== null) {
      list.scrollTo({ y: exact, animated: smooth });
    } else {
      list.scrollToIndex({ index: target, animated: false });
    }
    // 上一次贴齐位（内容坐标）：之后每次修正的距离都相对它算
    let alignedAt = exact ?? (layout ? layout.inset + (layout.offsets[target] ?? 0) : null);
    let frames = 0;
    let frame: number | null = null;
    // 用户一有滚动输入（滚轮、触摸、拖滚动条、按键）看护立即收——别把人拽回去。
    // 监听在刻度的 click 里挂：本次点击自己的 pointerdown 已经过去
    const onInput = () => stopJump();
    for (const type of JUMP_INPUT_EVENTS) window.addEventListener(type, onInput, { capture: true, passive: true });
    jumpCleanup.current = () => {
      if (frame !== null) cancelAnimationFrame(frame);
      for (const type of JUMP_INPUT_EVENTS) window.removeEventListener(type, onInput, true);
    };
    const deadline = performance.now() + (props.jumpWatchMs ?? JUMP_WATCH_MS);
    const retry = () => {
      frame = null;
      // 每帧现取句柄：行挂载后实测高度落表，api 随偏移表重建——点击时捕获的
      // 那个还揣着估高表，拿它对齐等于没对齐（估高落点与实测差多少就差多少）
      const current = props.list();
      if (!current) {
        stopJump();
        return;
      }
      frames += 1;
      const landed = current.rowScrollTop(target);
      if (landed === null) {
        // 目标行还没挂载：估高落点附近新量到的行高改进了偏移表，再瞬跳一次逼近；
        // 这么多帧还没挂载就作罢
        if (frames >= JUMP_MOUNT_FRAMES) {
          stopJump();
          return;
        }
        current.scrollToIndex({ index: target, animated: false });
      } else if (alignedAt === null || Math.abs(landed - alignedAt) >= 1) {
        // 估高落点与实测差得比一屏还远时这一段也瞬跳（第一段已是瞬跳，再 smooth
        // 就是一段明显的回头路）；差在一屏内才 smooth 过去
        const viewport = current.measureLayout()?.viewport ?? 0;
        current.scrollTo({
          y: landed,
          animated: correctionAnimated(landed - (alignedAt ?? landed), viewport, smooth),
        });
        alignedAt = landed;
      }
      if (performance.now() >= deadline) {
        stopJump();
        return;
      }
      frame = requestAnimationFrame(retry);
    };
    frame = requestAnimationFrame(retry);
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
      className="pointer-events-none absolute inset-y-0 left-3 z-10 w-6"
    >
      {/* 刻度序列自己也是虚拟化 List：槽高 10，垂直居中、上下共留 96 */}
      <List
        testID="message-rail-list"
        each={items}
        keyExtractor={(item) => item.id}
        estimatedItemSize={TICK_SLOT}
        class="pointer-events-auto absolute left-0 top-1/2 max-h-[calc(100%_-_96px)] w-6 -translate-y-1/2"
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
          className="pointer-events-auto absolute left-8 flex w-80 flex-col gap-2 rounded-lg bg-popover p-3 text-xs text-popover-foreground shadow-md ring-1 ring-foreground/10 max-w-[calc(100vw_-_2rem)]"
          // 纵向随刻度对齐（布局效应里夹进容器），横向固定 rail 右 8
          style={{ top: popoverTop }}
        >
          <p className="line-clamp-2 whitespace-pre-line font-medium">
            {buildPreviewText(openItem.userText) ||
              (openItem.images > 0 ? t(K.session.navImages, { count: openItem.images }) : t(K.session.navUserFallback))}
          </p>
          <p
            data-testid="message-rail-popover-assistant"
            className={cn("line-clamp-3 whitespace-pre-line", openItem.assistantText ? "text-foreground/80" : "text-faint")}
          >
            {openItem.assistantText
              ? buildPreviewText(openItem.assistantText)
              : openItem.running
                ? t(K.session.navRunning)
                : t(K.session.navNoAssistant)}
          </p>
        </div>
      ) : null}
    </nav>
  );
}
