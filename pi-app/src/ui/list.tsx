/**
 * nsh 的 `List`（虚拟化转录列表）在本仓库的实现。选型说明：优先评估了
 * @tanstack/react-virtual（最新稳定 3.x，MIT、React 19 兼容），但它的窗口化
 * 完全建立在真实布局上（ResizeObserver + 滚动容器测量），happy-dom 没有布局，
 * 虚拟项永远为空——「窗口化计算/贴底判定做成可单测的纯函数、给 List 留测试
 * 可注入的视口高度与测量值」这条硬要求满足不了，所以按 nsh 声明的语义自己写：
 * 行高动态测量（ResizeObserver，缺席或无布局时退化为全渲染）、追加行不重建
 * 已挂载行（key 取 keyExtractor）、窗口化与贴底判定是本模块导出的纯函数。
 *
 * 语义对照 nsh 的声明（index.d.ts 的 ListProps/ListRef）与 chat-view.tsx 的
 * 用法：each / keyExtractor / estimatedItemSize / header / footer / empty /
 * contentClass / contentStyle（内边距与 gap）/ onScroll（事件带
 * offset/size/contentSize）/ testID / ref（scrollToEnd、scrollTo、
 * scrollToOffset、scrollToIndex、measureScrollPosition）。separator、sticky、
 * refresh、loadMore 这批 nsh 有而转录界面用不到的属性没有实现。
 */
import { useCallback, useLayoutEffect, useMemo, useReducer, useRef, useState, type ReactNode, type Ref } from "react";
import type { StyleObject } from "./nsh";
import { expandStyle } from "./nsh";
import { ScrollFade, useScrollMore } from "./scroll-more";

// --- 纯函数（单测面） ---------------------------------------------------------

/** 贴底判定的阈值（px）：与 nsh chat-view 的 onScroll 判定一致（40） */
export const FOLLOW_BOTTOM_THRESHOLD = 40;

/**
 * 视口是否贴在内容底部：nsh chat-view 的判据
 * `offset.y + size.height >= contentSize.height - 40`。
 */
export function isFollowingBottom(
  offsetY: number,
  viewportHeight: number,
  contentHeight: number,
  threshold: number = FOLLOW_BOTTOM_THRESHOLD,
): boolean {
  if (contentHeight <= 0) return true;
  return offsetY + viewportHeight >= contentHeight - threshold;
}

/**
 * 行起点的前缀偏移表（长度 count+1，末项是行的总高）：已测量的行用实测值，
 * 未测量的行用估算值。行与行之间垫 gap（contentStyle 的 gap，转录是 10）。
 */
export function rowOffsets(
  count: number,
  estimate: number,
  measured: Record<string, number> | undefined,
  gap: number,
  keyOf: (index: number) => string,
): number[] {
  const offsets = new Array<number>(count + 1);
  let cursor = 0;
  offsets[0] = 0;
  for (let index = 0; index < count; index += 1) {
    const height = measured?.[keyOf(index)] ?? estimate;
    cursor += height + (index < count - 1 ? gap : 0);
    offsets[index + 1] = cursor;
  }
  return offsets;
}

/** 视口要挂载的行区间（二分定位 + overscan 缓冲）；count 为 0 时 end < start */
export function windowRange(
  offsets: number[],
  viewportStart: number,
  viewportHeight: number,
  overscan: number,
): { start: number; end: number } {
  const count = offsets.length - 1;
  if (count <= 0) return { start: 0, end: -1 };
  // 第一个底边越过视口顶的行（offsets 单调不减，二分）
  let low = 0;
  let high = count - 1;
  let start = 0;
  while (low <= high) {
    const mid = (low + high) >> 1;
    if (offsets[mid + 1] > viewportStart) {
      start = mid;
      high = mid - 1;
    } else {
      low = mid + 1;
    }
  }
  // 第一个顶边越过视口底的行，再垫 overscan
  let end = start;
  const viewportEnd = viewportStart + viewportHeight;
  while (end < count - 1 && offsets[end] < viewportEnd) end += 1;
  return { start: Math.max(0, start - overscan), end: Math.min(count - 1, end + overscan) };
}

// --- 组件 ---------------------------------------------------------------------

/** nsh 的 ScrollEvent 子集（onScroll 的负载） */
export interface ListScrollEvent {
  offset: { x: number; y: number };
  /** 滚动视口自己的尺寸 */
  size: { width: number; height: number };
  /** 内容的尺寸 */
  contentSize: { width: number; height: number };
}

/** nsh 的 ListRef 子集（转录界面用到与声明对齐的方法面）。
 * 坐标口径：scrollToOffset / scrollToIndex / measureScrollPosition 都是
 * **行区相对**（内部补 inset，即 header+内边距前缀），三者自洽——
 * scrollToOffset(offsets[i] + measureScrollPosition().offset) 回到原位；
 * scrollTo / scrollToEnd 是裸 scrollTop（内容全量口径）。 */
export interface ListRef {
  scrollTo(options: { x?: number; y?: number; animated?: boolean }): void;
  /** 行区相对偏移（内部补 inset，与 scrollToIndex 同口径） */
  scrollToOffset(options: { offset: number; animated?: boolean }): void;
  scrollToIndex(options: { index: number; animated?: boolean; viewPosition?: number; viewOffset?: number }): void;
  scrollToEnd(options?: { animated?: boolean }): void;
  /** 视口起点落在哪一行、过了那行起点多远（读阅读位置用） */
  measureScrollPosition(): { index: number; offset: number } | null;
  /** 行区布局快照：inset 是 header+内边距占掉的滚动内容前缀，offsets 是行起点前缀表，viewport 是视口高（导航 rail 的 scroll-spy 用） */
  measureLayout(): { inset: number; offsets: number[]; viewport: number } | null;
  /** 行的挂载锚（窗口化外的行不在 DOM 里，返回 null；跳转前判 mounting 用） */
  rowElement(index: number): HTMLElement | null;
}

/** 测试注入点：happy-dom 没有布局，注入视口高度与已测行高来驱动窗口化 */
export interface ListTestHooks {
  viewportHeight?: number;
  rowHeights?: Record<string, number>;
  /** header+内边距的滚动内容前缀（真实布局里量行区 rect 差，测试注入） */
  contentInset?: number;
}

export interface ListProps<T> {
  each: readonly T[];
  keyExtractor?: (item: T, index: number) => string;
  estimatedItemSize?: number;
  header?: ReactNode;
  footer?: ReactNode;
  /** `each` 为空时整个内容区改画它 */
  empty?: ReactNode;
  children?: (item: () => T, index: () => number) => ReactNode;
  class?: string;
  style?: StyleObject;
  contentClass?: string;
  contentStyle?: StyleObject;
  /** Opt-in edge-fade affordance: the surface color the fade gradients start
   * from (the scroll container's background). When set, a fade appears at each
   * scrollable edge (scroll-more semantics); scrollbars stay hidden globally. */
  fadeSurface?: string;
  onScroll?: (event: ListScrollEvent) => void;
  testID?: string;
  ref?: Ref<ListRef>;
  testHooks?: ListTestHooks;
}

/** 视口外两侧多挂几行，滚动时不露白 */
const ROW_OVERSCAN = 8;

/** contentStyle 里的 gap 转数字（转录界面写的是 10；其他单位按 0 处理） */
function gapOf(style: StyleObject | undefined): number {
  const gap = style?.gap;
  return typeof gap === "number" ? gap : 0;
}

/**
 * contentStyle 里上内边距的缓存键（原始写法归一成字符串，数字与 "20px" 各自成键）：
 * inset 缓存只在这些值变化时失效。用字符串而不是数字，是为了不把
 * `"20px" → "30px"` 这类变化都归成 0 而漏掉失效。
 */
function padKeyOf(style: StyleObject | undefined): string {
  return String(style?.paddingTop ?? style?.paddingVertical ?? "");
}

/** header / footer 的占位包装（行间距由内容层的 flex gap 统一给）；header 占位挂观察器用 */
function Slot(props: { style?: StyleObject; children?: ReactNode; ref?: Ref<HTMLDivElement | null> }) {
  return <div ref={props.ref} style={expandStyle(props.style)}>{props.children}</div>;
}

export function List<T>(props: ListProps<T>) {
  const count = props.each.length;
  const estimate = props.estimatedItemSize ?? 72;
  const gap = gapOf(props.contentStyle);

  // 注入的测量（测试）优先；生产行高靠 ResizeObserver 实测，落在 ref 里。
  // 可变容器 + bump：测量到位时重渲染，偏移表按下一次渲染的现值重算。
  const measuredRef = useRef<Record<string, number>>({ ...props.testHooks?.rowHeights });
  // version 进 offsets 的依赖：measuredRef 是可变容器、引用不变，靠它触发重算
  const [version, bump] = useReducer((c: number) => c + 1, 0);
  const measure = useCallback((key: string, height: number) => {
    // 0 高度照实记账：能走到这里的回调都来自观察器的 isConnected 过滤之后
    // （见 observeRow），在文档里的行量出 0 是真实测量——空助手行（只有
    // toolCall 的消息，无 thinking 无文本）渲染出来就是 0，不记的话它永远
    // 按 estimatedItemSize 估高占位，转录里两卡之间留一条空白带。曾在这里
    // 拒收 0（评审①）防「卸载行的最后一次回调带 0 进表、窗口外行集体塌
    // 成 0、翻不动历史」，那层担忧的真正防线是 isConnected 过滤：窗口外
    // 的行已卸载，根本不会回调；拒收反而把合法的 0 高行钉在估高上。
    // 记了 0 的行后来长出内容，ResizeObserver 的下一次回调照常覆盖
    if (measuredRef.current[key] === height) return;
    measuredRef.current[key] = height;
    bump();
  }, []);

  const each = props.each;
  const keyExtractor = props.keyExtractor;
  const keyOf = useCallback(
    (index: number): string => {
      const item = each[index];
      return String(keyExtractor ? keyExtractor(item, index) : index);
    },
    [each, keyExtractor],
  );

  const offsets = useMemo(
    () => rowOffsets(count, estimate, measuredRef.current, gap, keyOf),
    // measuredRef 是可变容器：测量到位时 bump 推进 version，这里读它的现值重算
    [count, estimate, gap, keyOf, version],
  );
  const totalHeight = offsets[count] ?? 0;
  // 滚动/测量回调里读的是 ref（渲染期同步刷新），避免闭包过期
  const offsetsRef = useRef(offsets);
  offsetsRef.current = offsets;

  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Edge-fade affordance (opt-in via fadeSurface): the scroll node is collected
  // into state so useScrollMore's listeners attach when the DOM truly mounts.
  const [scrollNode, setScrollNode] = useState<HTMLDivElement | null>(null);
  const more = useScrollMore(props.fadeSurface !== undefined ? scrollNode : null);
  const attachScroll = useCallback((node: HTMLDivElement | null) => {
    scrollRef.current = node;
    setScrollNode(node);
  }, []);
  const rowsRef = useRef<HTMLDivElement | null>(null);
  const viewportOf = useCallback((): number => {
    return props.testHooks?.viewportHeight ?? scrollRef.current?.clientHeight ?? 0;
  }, [props.testHooks]);
  // 行区起点在滚动内容里的前缀（header + 行间 flex gap + contentStyle 上内边距）。
  // 偏移表是行区相对的，scrollToIndex/measureScrollPosition 拿 scrollTop 直接对表
  // 会差这一段——导航 rail 是第一个消费方，跳转要 align-start 精确落顶。
  //
  // 量一次就存（评审 N3）：两个 rect 随 scroll 一起平移，inset 在两次 header
  // 布局变化之间是**滚动不变量**——onScroll 每个事件都现量的活统筹是每个
  // 滚动事件 2 次强制布局（流式输出期间按帧来，正是 message-rail 注释里说
  // 「每滚动事件一次强同步布局太贵」的那类开销）。缓存键 = 上内边距/行间 gap
  // 的原始写法（内联 contentStyle 对象每次渲染都是新引用，所以按键比而不是
  // 引用比）+ rows 层是否存在；失效入口 = header 观察器回调（横幅展开/折叠、
  // 定稿自动折叠）与上述键变化。
  // **rows 层缺席时不落缓存**（评审 P2-1）：转录空会话（count=0）不渲染行区，
  // 此时无布局可量，量出的 0 一旦入缓存就再也学不到真值（header 变高也只会
  // 再量出 0）；等首行挂载后键里的 rows 位翻转，才量到真 inset。
  // 无布局环境（happy-dom）rect 全 0，退化为 0 并缓存 0；与注入的 contentInset
  // 二选一（注入优先、不入缓存）。
  const padKey = padKeyOf(props.contentStyle);
  const insetRef = useRef<{ key: string; value: number } | null>(null);
  /** 行区布局的测量：行区未挂（count=0）或容器不在时返 null——**null 不进缓存** */
  const measureInset = useCallback((): number | null => {
    const el = scrollRef.current;
    const rows = rowsRef.current;
    if (!el || !rows) return null;
    const elRect = el.getBoundingClientRect();
    const rowsRect = rows.getBoundingClientRect();
    // 无布局环境（happy-dom）rect 全 0：公式会把 scrollTop 漏进 inset，退化为 0
    if (elRect.height === 0 && rowsRect.height === 0) return 0;
    return rowsRect.top - elRect.top + el.scrollTop;
  }, []);
  const contentInsetOf = useCallback((): number => {
    if (props.testHooks?.contentInset !== undefined) return props.testHooks.contentInset;
    // rows 位进键：行区从挂载→缺席（或反向）都会换键，缓存不跟错口径
    const key = `${padKey}|${gap}|${rowsRef.current ? "rows" : "none"}`;
    const cached = insetRef.current;
    if (cached && cached.key === key) return cached.value;
    const value = measureInset();
    if (value === null) return 0;
    insetRef.current = { key, value };
    return value;
  }, [props.testHooks, padKey, gap, measureInset]);

  // 当前挂载区间：滚动跨出行区间或视口尺寸变化时才重渲染（流式期间每帧
  // 都有 scroll/测量事件，按帧全量重渲染转录行太贵）
  const rangeRef = useRef<{ start: number; end: number }>({ start: 0, end: -1 });
  const reflow = useCallback(() => {
    const viewport = viewportOf();
    const scrollTop = scrollRef.current?.scrollTop ?? 0;
    // 视口顶换算到行区口径：扣掉 header+内边距的滚动前缀（与 measureScrollPosition
    // 同一口径）。raw scrollTop 对行区偏移表会高估窗口起点——横幅（loadout 明细
    // 树可数百 px 高）一高，视口顶部出现死带：行滚进顶部区域被裁不挂载，用户
    // 眼里就是「消息滚进一块区域就消失/被遮挡」
    const viewportStart = Math.max(0, scrollTop - contentInsetOf());
    const next =
      viewport > 0
        ? windowRange(offsetsRef.current, viewportStart, viewport, ROW_OVERSCAN)
        : // 视口未知（没有布局，happy-dom / 隐藏的页签）：全渲染——宁可多画不空屏
          { start: 0, end: offsetsRef.current.length - 2 };
    if (next.start !== rangeRef.current.start || next.end !== rangeRef.current.end) {
      rangeRef.current = next;
      bump();
    }
  }, [viewportOf, contentInsetOf]);

  // 挂载后视口尺寸第一次可得（真实 WebView 布局就绪），同步重算再上屏；
  // 行数变化（追加、收编）也要重算窗口——贴底跟流时新行必须挂出来。
  // version 也要进依赖（评审必修 3）：实测行高回来后偏移表重算，挂载区间
  // 也得跟着重算——否则「估算 72 定窗口、实测远短」时窗口尾部盖不住视口，
  // 停顶部读历史留白带。reflow 只在区间真变时 bump，不会成环
  useLayoutEffect(() => {
    reflow();
  }, [reflow, count, version]);

  // header 高度变化（横幅展开/折叠、定稿自动折叠、boot 明细到达）不改 count/
  // version 也不发滚动事件：观察 header 占位高度，变了就作废 inset 缓存并重算
  // 窗口——否则窗口停在旧 inset 口径上，正文顶部留一条死带直到下次滚动
  const headerRef = useRef<HTMLDivElement | null>(null);
  const hasHeader = props.header !== undefined;
  useLayoutEffect(() => {
    const node = headerRef.current;
    if (!node || typeof ResizeObserver === "undefined") return;
    let frame = 0;
    const observer = new ResizeObserver(() => {
      // header 高度变了：inset 缓存作废（下一次 contentInsetOf 现量一次）
      insetRef.current = null;
      // rAF 让一帧再重算：RO 回调内同步 bump 重渲染会让未交付的观察通知
      // 级联成「ResizeObserver loop completed with undelivered notifications」
      // 控制台错误（SCRIPTED 组的无错误门拦它）；晚一帧无感
      if (frame) cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        frame = 0;
        reflow();
      });
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      // 已排队的那一帧也要取消：卸载后再跑会对已卸载组件 bump（评审 N4）
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      insetRef.current = null;
    };
  }, [reflow, hasHeader]);

  // ref 面：滚动命令都落在滚动容器上
  const api = useMemo<ListRef>(() => {
    const jump = (top: number, animated?: boolean): void => {
      const el = scrollRef.current;
      if (!el) return;
      try {
        el.scrollTo({ top, behavior: animated ? "smooth" : "auto" });
      } catch {
        // 无 scrollTo 的环境（测试 DOM）：直接赋值
        el.scrollTop = top;
      }
    };
    return {
      scrollTo: (options) => jump(options.y ?? 0, options.animated),
      scrollToOffset: (options) => jump(contentInsetOf() + options.offset, options.animated),
      scrollToIndex: (options) => {
        const top = offsets[options.index];
        if (top === undefined) return;
        const height = offsets[options.index + 1] - offsets[options.index];
        const view = viewportOf();
        const position = options.viewPosition ?? 0;
        jump(Math.max(0, contentInsetOf() + top - position * Math.max(0, view - height) - (options.viewOffset ?? 0)), options.animated);
      },
      scrollToEnd: (options) => {
        const el = scrollRef.current;
        if (!el) return;
        // 真实布局下 scrollHeight 已含 header/footer 与内边距
        jump(el.scrollHeight, options?.animated);
      },
      measureScrollPosition: () => {
        const el = scrollRef.current;
        if (!el || count === 0) return null;
        const top = el.scrollTop - contentInsetOf();
        let index = 0;
        while (index < count - 1 && offsets[index + 1] <= top) index += 1;
        return { index, offset: top - offsets[index] };
      },
      measureLayout: () => {
        if (!scrollRef.current) return null;
        return { inset: contentInsetOf(), offsets, viewport: viewportOf() };
      },
      rowElement: (index) => {
        const key = keyOf(index);
        return rowsRef.current?.querySelector<HTMLElement>(`[data-list-key="${CSS.escape(key)}"]`) ?? null;
      },
    };
    // offsets 变了，滚动目标也变；api 每次重算
  }, [offsets, count, viewportOf, contentInsetOf, keyOf]);

  useLayoutEffect(() => {
    if (typeof props.ref === "function") props.ref(api);
    else if (props.ref && typeof props.ref === "object") (props.ref as { current: ListRef | null }).current = api;
  });

  // 行高的动态测量：末行在流式期间不断长高，ResizeObserver 把实测值喂回来；
  // 没有它的环境（happy-dom）靠 testHooks 注入
  const rowObserver = useRef<ResizeObserver | null>(null);
  const observeRow = useCallback(
    (element: HTMLElement | null, key: string) => {
      if (!element || typeof ResizeObserver === "undefined") return;
      rowObserver.current ??= new ResizeObserver((entries) => {
        // rAF 让一帧再记账（照 header 观察器先例）：回调内同步 bump 重渲染会
        // 让未交付的观察通知级联成「ResizeObserver loop completed with
        // undelivered notifications」控制台错误；帧内现量 offsetHeight 拿到
        // 的是布局落定后的高度
        const targets = entries.map((entry) => entry.target as HTMLElement);
        requestAnimationFrame(() => {
          for (const observed of targets) {
            // 只量还在文档里的行：卸载行的最后一次回调带着 0 高度来
            if (observed.isConnected && observed.dataset.listKey) measure(observed.dataset.listKey, observed.offsetHeight);
          }
        });
      });
      const observer = rowObserver.current;
      element.dataset.listKey = key;
      observer.unobserve(element);
      observer.observe(element);
    },
    [measure],
  );
  // 行卸载即解除观察（React 19 的 ref cleanup）：不 unobserve 的话观察者的
  // target 集合永不收缩，脱离文档的节点被强引用整会话持有
  const releaseRow = useCallback((element: HTMLElement | null) => {
    if (element) rowObserver.current?.unobserve(element);
  }, []);
  useLayoutEffect(() => () => rowObserver.current?.disconnect(), []);

  const onScroll = useCallback(
    (event: { currentTarget: HTMLDivElement }) => {
      const el = event.currentTarget;
      props.onScroll?.({
        offset: { x: el.scrollLeft, y: el.scrollTop },
        size: { width: el.clientWidth, height: el.clientHeight },
        contentSize: { width: el.scrollWidth, height: el.scrollHeight },
      });
      reflow();
    },
    [props.onScroll, reflow],
  );

  const range = rangeRef.current;
  const visible: number[] = [];
  for (let index = Math.max(0, range.start); index <= Math.min(count - 1, range.end); index += 1) visible.push(index);
  const render = props.children;

  return (
    <div
      ref={attachScroll}
      data-testid={props.testID}
      data-scroll-more={props.fadeSurface !== undefined ? more : undefined}
      className={props.class}
      style={{ ...{ display: "flex", flexDirection: "column", overflowY: "auto", flexShrink: 0 }, ...expandStyle(props.style) }}
      onScroll={onScroll}
    >
      {props.fadeSurface !== undefined && (more === "top" || more === "both") ? (
        <ScrollFade edge="top" surface={props.fadeSurface} />
      ) : null}
      <div
        className={props.contentClass}
        style={{ ...expandStyle(props.contentStyle), display: "flex", flexDirection: "column", flex: 1 }}
      >
        {count === 0 && props.empty !== undefined ? (
          props.empty
        ) : (
          <>
            {props.header ? <Slot ref={headerRef}>{props.header}</Slot> : null}
            {count > 0 ? (
              <div ref={rowsRef} style={{ position: "relative", height: totalHeight, flexShrink: 0 }}>
                {visible.map((index) => {
                  const item = each[index];
                  const key = keyOf(index);
                  return (
                    <div
                      key={key}
                      ref={(node) => {
                        observeRow(node, key);
                        return () => releaseRow(node);
                      }}
                      style={{ position: "absolute", top: offsets[index], left: 0, right: 0 }}
                    >
                      {render ? render(() => item, () => index) : null}
                    </div>
                  );
                })}
              </div>
            ) : null}
            {props.footer ? <Slot>{props.footer}</Slot> : null}
          </>
        )}
      </div>
      {props.fadeSurface !== undefined && (more === "bottom" || more === "both") ? (
        <ScrollFade edge="bottom" surface={props.fadeSurface} />
      ) : null}
    </div>
  );
}
