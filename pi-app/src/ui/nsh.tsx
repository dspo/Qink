/**
 * 一小撮同名 DOM 原语：会话界面的载体，不是 nsh 模拟器。
 * 语义按 nsh 的声明核实过（app/.nsh/types/nsh/types.d.ts）：
 * - View 未设 display 时子项按列排（"a view that sets no display lays its
 *   children out in a column"），且默认不收缩（"nothing shrinks unless
 *   flexShrink says so"）——基础样式 flexShrink: 0，`flex-1` 这类类自带
 *   shrink:1 会覆盖它；
 * - 嵌套的 Text 是同一段落里的行内 span；作为 flex 子项时浏览器自动块级化；
 * - style 是 CSS 属性式的对象，数字的单位是点——桌面上一个点就是一个
 *   CSS 像素，这里把数字落成 px，视觉与 nsh 引擎一致。
 * nsh 的 `class` 字符串是 Tailwind 命名，DOM 原样收下（见 ui/theme.css）。
 */
import type { CSSProperties, Key, KeyboardEvent as ReactKeyboardEvent, MouseEvent as ReactMouseEvent, ReactNode, Ref } from "react";
import { Fragment } from "react";

/** 数字不必落单位的属性（CSS 语义本来如此） */
const UNITLESS = new Set([
  "fontWeight",
  "zIndex",
  "opacity",
  "flex",
  "flexGrow",
  "flexShrink",
  "aspectRatio",
  "order",
]);

/** nsh 里写数字就是毫秒的时长属性（CSS 要带单位） */
const MILLISECONDS = new Set(["transitionDuration", "transitionDelay", "animationDuration", "animationDelay"]);

/**
 * nsh 风格对象：CSS 属性式，外加它常写的简写与文本属性。时长属性按 nsh 的
 * 声明收数字（数字就是毫秒；React 的 CSSProperties 只收字符串）
 */
export type StyleObject = Omit<
  CSSProperties,
  "transitionDuration" | "transitionDelay" | "animationDuration" | "animationDelay"
> & {
  transitionDuration?: Dimension;
  transitionDelay?: Dimension;
  animationDuration?: Dimension;
  animationDelay?: Dimension;
  paddingHorizontal?: Dimension;
  paddingVertical?: Dimension;
  marginHorizontal?: Dimension;
  marginVertical?: Dimension;
  numberOfLines?: number;
};

export type Dimension = number | string;

/** nsh 的 StyleProp：对象或 undefined（后续需要数组时再扩） */
export type StyleProp<S> = S | undefined;

/** 数字落 px（transitionDuration 落 ms），展开 paddingHorizontal 等简写 */
export function expandStyle(style: StyleObject | undefined): CSSProperties | undefined {
  if (!style) return undefined;
  const out: Record<string, string | number | undefined> = {};
  for (const [key, value] of Object.entries(style)) {
    if (value === undefined) continue;
    if (key === "numberOfLines") {
      out.display = "-webkit-box";
      out.WebkitLineClamp = value;
      out.WebkitBoxOrient = "vertical";
      out.overflow = "hidden";
      continue;
    }
    if (key === "paddingHorizontal") {
      out.paddingLeft = out.paddingRight = sizeOf(value);
      continue;
    }
    if (key === "paddingVertical") {
      out.paddingTop = out.paddingBottom = sizeOf(value);
      continue;
    }
    if (key === "marginHorizontal") {
      out.marginLeft = out.marginRight = sizeOf(value);
      continue;
    }
    if (key === "marginVertical") {
      out.marginTop = out.marginBottom = sizeOf(value);
      continue;
    }
    out[key] = typeof value === "number" ? sizeOf(MILLISECONDS.has(key) ? `${value}ms` : value, key) : value;
  }
  return out as CSSProperties;
}

function sizeOf(value: Dimension, key?: string): Dimension {
  if (typeof value === "number") return UNITLESS.has(key ?? "") ? value : `${value}px`;
  return value;
}

// --- 事件与透传 ----------------------------------------------------------------

interface BaseProps {
  /** nsh 的 Tailwind 类名，原样给 DOM */
  class?: string;
  testID?: string;
  tooltip?: string;
  role?: string;
  /** nsh 的无障碍标签 → aria-label */
  accessibilityLabel?: string;
  /** nsh 的无障碍状态 → aria-checked / aria-expanded / aria-haspopup */
  accessibilityState?: { checked?: boolean; expanded?: boolean; hasPopup?: boolean };
  id?: string;
}

/** 指针事件：Pi 模块用的是 onPress（nsh 声明的名字）；disabled 拦截按下。
 * 处理器可收合成鼠标事件（init-loadout 的 ×/菜单要在冒泡道上
 * stopPropagation，挡掉 chip 的点击与 document 级的「点外收起」）；
 * 键盘激活（Enter/Space）不带事件。 */
export interface PressProps {
  onPress?: (event?: ReactMouseEvent<HTMLElement>) => void;
  disabled?: boolean;
}

/**
 * 文本选中与「点击折叠」是两种交互：拖选结束后浏览器补发的 click 不该触发
 * onPress（否则选中思考块/工具卡里的文字会把块折叠掉）。判据：选区非折叠
 * 且两端都落在被按的元素内——选中别处的文字再点按钮不受影响。
 */
function selectingInside(target: HTMLElement): boolean {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return false;
  return target.contains(selection.anchorNode) && target.contains(selection.focusNode);
}

/** 事件目标是否落在可编辑元素上（input/textarea/contenteditable）。
 * 行级 press 的键盘激活道不得接管它们：Other 输入框里敲空格是输入
 * 内容，不是「激活本行」（卡级键道的 TEXTAREA 守卫在更外层，救不到
 * 行级 View 的 preventDefault）。contenteditable 兼看属性：happy-dom
 * 不实现 isContentEditable，真实浏览器两者皆有。 */
function editableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.tagName === "INPUT" || target.tagName === "TEXTAREA") return true;
  const ce = target.getAttribute("contenteditable");
  return target.isContentEditable || (ce !== null && ce !== "false");
}

function pressHandlers(props: PressProps & { role?: string }): {
  onClick?: (event: ReactMouseEvent<HTMLElement>) => void;
  onKeyDown?: (event: ReactKeyboardEvent<HTMLElement>) => void;
  tabIndex?: number;
  "aria-disabled"?: boolean;
} {
  if (!props.onPress) return {};
  const press = props.onPress;
  return {
    onClick: props.disabled
      ? undefined
      : (event) => {
          if (selectingInside(event.currentTarget)) return;
          press(event);
        },
    // role=button 的 View 键盘可达：Tab 停驻、Enter/Space 触发（评审⑥；
    // theme.css 的 [role=button]:focus-visible 底色高亮由此才命中得了）。
    // 交互子元素（输入框）里的 Enter/Space 不接管：那是输入内容，
    // 归输入框自己的键道（提交/换行/空格），行级 press 不得吞掉。
    onKeyDown: props.disabled
      ? undefined
      : (event) => {
          if (event.key !== "Enter" && event.key !== " ") return;
          if (event.target !== event.currentTarget && editableTarget(event.target)) return;
          event.preventDefault();
          press();
        },
    tabIndex: props.role === "button" && !props.disabled ? 0 : undefined,
    "aria-disabled": props.disabled || undefined,
  };
}

function baseAttrs(props: BaseProps): Record<string, unknown> {
  // nsh 的属性名叫 class；React 端落 className（DOM 效果一致）
  return {
    className: props.class,
    "data-testid": props.testID,
    title: props.tooltip,
    role: props.role,
    "aria-label": props.accessibilityLabel,
    "aria-checked": props.accessibilityState?.checked,
    "aria-expanded": props.accessibilityState?.expanded,
    "aria-haspopup": props.accessibilityState?.hasPopup,
    id: props.id,
  };
}

// --- View ---------------------------------------------------------------------

export interface ViewProps extends BaseProps, PressProps {
  style?: StyleObject;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

/** nsh `View` → `div`：默认 flex 列、不收缩（base 层类，工具类可覆盖） */
export function View(props: ViewProps) {
  return (
    <div
      {...baseAttrs(props)}
      {...pressHandlers(props)}
      data-nsh-view=""
      style={expandStyle(props.style)}
      ref={props.ref}
    >
      {props.children}
    </div>
  );
}

// --- Text ---------------------------------------------------------------------

export interface TextProps extends BaseProps {
  style?: StyleObject;
  /** 最多几行后截断（nsh 的 numberOfLines，style 里写也认） */
  numberOfLines?: number;
  children?: ReactNode;
  ref?: Ref<HTMLSpanElement>;
}

/** nsh `Text` → `span`：嵌套在 Text 里就是行内 span，同一段落 */
export function Text(props: TextProps) {
  const inline = props.numberOfLines !== undefined ? { numberOfLines: props.numberOfLines } : undefined;
  const style = expandStyle(inline ? { ...props.style, ...inline } : props.style);
  return (
    <span {...baseAttrs(props)} style={style} ref={props.ref}>
      {props.children}
    </span>
  );
}

// --- Scroll -------------------------------------------------------------------

export interface ScrollProps extends BaseProps {
  style?: StyleObject;
  contentClass?: string;
  contentStyle?: StyleObject;
  children?: ReactNode;
  ref?: Ref<HTMLDivElement>;
}

/** nsh `Scroll` → overflow auto 的容器；有 contentClass/contentStyle 时包一层内容容器 */
export function Scroll(props: ScrollProps) {
  const inner = props.contentClass || props.contentStyle;
  return (
    <div
      {...baseAttrs(props)}
      data-nsh-scroll=""
      style={expandStyle(props.style)}
      ref={props.ref}
    >
      {inner ? (
        <div className={props.contentClass} style={expandStyle(props.contentStyle)}>
          {props.children}
        </div>
      ) : (
        props.children
      )}
    </div>
  );
}

// --- If / Each ----------------------------------------------------------------

/**
 * `<If when={…} else={…}>…</If>`：when 为真渲染 children，否则渲染 else。
 * 函数 children 收到 when 的 accessor，只在显示期间被调用
 * （globals.d.ts 的声明）。
 */
export function If<T>(props: {
  when: T;
  else?: ReactNode;
  children?: ReactNode | ((value: () => NonNullable<T>) => ReactNode);
}): ReactNode {
  if (!props.when) return props.else ?? null;
  if (typeof props.children === "function") {
    const value = props.when;
    return props.children(() => value);
  }
  return props.children;
}

/**
 * `<Each of={items} keyOf={…}>{(item, index) => …}</Each>`：children 收到项
 * 与下标的 accessor；行按 keyOf 保持（默认对象按身份、基础值按值；
 * `keyOf="index"` 按位置）。nsh 的属性名叫 key，但 React 保留 key 剥走了
 * 它——移植时写成 keyOf（README 的对照表有这条）。accessor 是每次渲染
 * 重建的闭包：React 没有细粒度响应，行内容随组件重渲染而更新，调用面
 * 保持一致。留给后续移植（当前无调用方，
 * ui.test.tsx 覆盖其语义）。
 */
export function Each<T>(props: {
  of: readonly T[] | null | undefined;
  keyOf?: "index" | ((item: T, index: number) => unknown);
  children: (item: () => T, index: () => number) => ReactNode;
}): ReactNode {
  const items = props.of ?? [];
  return items.map((item, index): ReactNode => {
    let rowKey: Key = index;
    if (props.keyOf === "index") {
      rowKey = index;
    } else if (props.keyOf) {
      rowKey = keyOfValue(props.keyOf(item, index), index);
    } else {
      rowKey = keyOfValue(item, index);
    }
    return (
      <Fragment key={rowKey}>{props.children(() => item, () => index)}</Fragment>
    );
  });
}

function keyOfValue(value: unknown, index: number): Key {
  if (value === null || value === undefined) return index;
  if (typeof value === "object") return index; // 对象按身份：这里退化为位置
  return String(value);
}
