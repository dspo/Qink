/**
 * nsh `Input` 的 DOM 移植：受控文本输入（`value`/`onChange({value})`），
 * multiline 时是自动增高的 `<textarea>`，否则 `<input>`；回车按
 * `submitBehavior` 提交（`onSubmit({text})`），IME 组合期间的回车是选字、
 * 不提交。语义按 nsh 声明核实（/app/.nsh/types 的 InputHostProps、
 * InputStyle：`placeholderColor`/`caretColor`/`selectionColor`）；属性名照
 * nsh，透传与 ui/nsh.tsx 现有原语一致。composer.tsx / elicitation.tsx 的
 * 用法是目标形状：value + onChange + multiline + submitBehavior + style
 * （color/placeholderColor/caretColor/…）。
 *
 * 有意不移植（这条 DOM 线上没有对应物，或等调用方出现再说）：受控
 * selectedRange、onSelectionChange、onCaretMove、onPaste、
 * onContentSizeChange、scrollbar、keyboardType/returnKeyType（移动端键盘）、
 * allowFontScaling、ref 的 insertText。
 */
import { useImperativeHandle, useLayoutEffect, useRef, type CSSProperties, type CompositionEvent, type KeyboardEvent, type Ref } from "react";
import type { StyleObject } from "./nsh";
import { expandStyle as expandStyleBase } from "./nsh";

/** nsh `InputStyle`：文本样式外加 placeholder 与 caret 的颜色 */
export type InputStyleObject = StyleObject & {
  placeholderColor?: string;
  caretColor?: string;
  /** nsh 的 selectionColor：选区高亮（`selection:bg-*`） */
  selectionColor?: string;
};

export interface InputProps {
  /** Tailwind 类名，原样给 DOM */
  class?: string;
  testID?: string;
  tooltip?: string;
  role?: string;
  accessibilityLabel?: string;
  /** 无障碍描述 → aria-describedby（指向同文档内的元素 id；视觉不占位的长描述走这里） */
  accessibilityDescribedBy?: string;
  id?: string;
  /** 受控文本（nsh：The text, controlled by JS） */
  value?: string;
  /** 非受控的初始文本 */
  defaultValue?: string;
  /** 空的时候显示 */
  placeholder?: string;
  /** 多行；自动增高 */
  multiline?: boolean;
  /** 最多多少字符 */
  maxLength?: number;
  /** 密码（单行） */
  masked?: boolean;
  /** 只读：可选可拷贝，不可改 */
  readonly?: boolean;
  /** 出现时即聚焦 */
  autoFocus?: boolean;
  /** 光标（false 隐藏） */
  caret?: boolean;
  /** 浏览器自动填充（off、email……原样给 autocomplete） */
  autoComplete?: string;
  /**
   * 回车做什么：`"submit"`（onSubmit、保持焦点）、`"blurAndSubmit"`（还失焦）、
   * `"newline"`（换行，仅 multiline）。缺省：单行 blurAndSubmit，多行 newline；
   * 多行提交时 Shift+Return / Option(Alt)+Return 仍是换行。
   */
  submitBehavior?: "submit" | "blurAndSubmit" | "newline";
  style?: InputStyleObject;
  /** 文本变了（受控回写） */
  onChange?: (event: { value: string }) => void;
  /**
   * 回车提交（submitBehavior 允许时）。modifiers 带平台归一的 mod（mac＝⌘，
   * Win/Linux＝Ctrl）与 shift/alt，供调用方区分发送道（Enter/⌘Enter/⇧⌘Enter）。
   */
  onSubmit?: (event: { text: string; modifiers?: SubmitModifiers }) => void;
  /** 按键（文本变化前；Backspace、Enter、字符） */
  onKeyPress?: (event: { key: string }) => void;
  /**
   * 键按下（原样 React 合成键事件，含方向/Tab/Esc 等非提交键）。处理器可以
   * preventDefault 接管这个键：已被阻止的键 Input 不再走自己的提交道（Enter
   * 的选字门控与修饰键归 Input；组合期间的回车 Input 自己拦）。
   */
  onKeyDown?: (event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => void;
  /** IME 组合的开始/进行/结束（text 为组合中的串，结束时空） */
  onCompositionChange?: (event: { composing: boolean; text: string }) => void;
  /** nsh InputRef 的 DOM 等价：focus / blur / setSelection */
  ref?: Ref<InputHandle>;
}

export interface InputHandle {
  focus(): void;
  blur(): void;
  setSelection(start: number, end?: number): void;
}

/** 提交回车携带的修饰键：定义住 store/composer（领域状态），这里转出供
 * UI 消费方沿用旧路径——store 不依赖 UI 基元，方向反过来。 */
import type { SubmitModifiers } from "../store/composer";
export type { SubmitModifiers } from "../store/composer";

/** 主修饰键是否 mac（⌘）：探针已抽到 ui/platform（bridge/open-link 也用），
 * 这里转出保持既有 import 路径不变。 */
import { isMacPlatform } from "./platform";
export { isMacPlatform };

// --- 样式展开复用 nsh.tsx 的 expandStyle（数字落 px、时长落 ms 同一套）---------

/** placeholderColor/selectionColor 走伪元素（skinOf），不进内联；caretColor 内联即可；
 * extra（outline:none 与 caret=false 的 transparent 覆盖）最后落，赢过 style 本身 */
function expandStyle(style: InputStyleObject | undefined, extra: CSSProperties = {}): CSSProperties | undefined {
  if (!style) return Object.keys(extra).length > 0 ? extra : undefined;
  const { placeholderColor: _p, selectionColor: _s, ...rest } = style;
  return { ...expandStyleBase(rest), ...extra } as CSSProperties;
}

function baseAttrs(props: InputProps) {
  return {
    className: props.class,
    "data-testid": props.testID,
    title: props.tooltip,
    role: props.role,
    "aria-label": props.accessibilityLabel,
    "aria-describedby": props.accessibilityDescribedBy,
    id: props.id,
  };
}

/**
 * placeholderColor / selectionColor 是伪元素的样式，内联 style 落不进去：
 * 按颜色值铸一个稳定类名，附一小段页面级样式；同色的输入共享一个类。
 */
function skinOf(style: InputStyleObject | undefined): { className: string | null; css: string | null } {
  if (!style?.placeholderColor && !style?.selectionColor) return { className: null, css: null };
  const key = `${style.placeholderColor ?? ""}|${style.selectionColor ?? ""}`.replace(/[^a-zA-Z0-9]/g, (ch) => ch.charCodeAt(0).toString(36));
  const className = `pi-input-skin-${key}`;
  const selector = `.${className}`;
  const rules: string[] = [];
  if (style.placeholderColor) rules.push(`${selector}::placeholder{color:${style.placeholderColor}}`);
  if (style.selectionColor) rules.push(`${selector}::selection{background:${style.selectionColor}}`);
  return { className, css: rules.join("") };
}

// --- Input ---------------------------------------------------------------------

export function Input(props: InputProps) {
  const elementRef = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
  const composingRef = useRef(false);

  // 多行自动增高：先收回 auto 再量 scrollHeight（value 变化与挂载时）
  useLayoutEffect(() => {
    const element = elementRef.current;
    if (!element || !props.multiline) return;
    element.style.height = "auto";
    element.style.height = `${element.scrollHeight}px`;
  }, [props.multiline, props.value, props.defaultValue]);

  useImperativeHandle(
    props.ref,
    (): InputHandle => ({
      focus: () => elementRef.current?.focus(),
      blur: () => elementRef.current?.blur(),
      setSelection: (start, end) => elementRef.current?.setSelectionRange(start, end ?? start),
    }),
  );

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement | HTMLInputElement>) => {
    props.onKeyPress?.({ key: event.key });
    // 调用方的键道（斜杠菜单的 ↑/↓/Tab/Esc 等）：接管（preventDefault）的键
    // Input 不再自己处理
    props.onKeyDown?.(event);
    if (event.defaultPrevented) return;
    if (event.key !== "Enter") return;
    // IME 组合期间的回车是选字，不是提交（isComposing；Safari 只给 keyCode 229）
    if (composingRef.current || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    const behavior = props.submitBehavior ?? (props.multiline ? "newline" : "blurAndSubmit");
    // newline 只对 multiline 有意义（声明如此）；单行写了 newline 按 blurAndSubmit
    const effective = behavior === "newline" && !props.multiline ? "blurAndSubmit" : behavior;
    if (effective === "newline") return; // textarea 默认插入换行
    const mod = isMacPlatform() ? event.metaKey : event.ctrlKey;
    // 多行提交时 Shift+Return / Option(Alt)+Return（不带主修饰键）仍是换行；
    // 主修饰键（⌘/Ctrl）与 ⇧主修饰键 走提交并带修饰键，供调用方分发送道。
    if (props.multiline && (event.shiftKey || event.altKey) && !mod) return;
    event.preventDefault();
    props.onSubmit?.({
      text: event.currentTarget.value,
      modifiers: { mod, shift: event.shiftKey, alt: event.altKey },
    });
    if (effective === "blurAndSubmit") event.currentTarget.blur();
  };

  const compositionHandlers = {
    onCompositionStart: (event: CompositionEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      composingRef.current = true;
      props.onCompositionChange?.({ composing: true, text: event.data });
    },
    onCompositionUpdate: (event: CompositionEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      props.onCompositionChange?.({ composing: true, text: event.data });
    },
    onCompositionEnd: (event: CompositionEvent<HTMLTextAreaElement | HTMLInputElement>) => {
      composingRef.current = false;
      props.onCompositionChange?.({ composing: false, text: "" });
    },
  };

  const shared = {
    ...baseAttrs(props),
    className: props.class,
    value: props.value === undefined ? undefined : props.value,
    defaultValue: props.value === undefined ? props.defaultValue : undefined,
    placeholder: props.placeholder,
    maxLength: props.maxLength,
    readOnly: props.readonly,
    autoFocus: props.autoFocus,
    autoComplete: props.autoComplete,
    onChange: (event: { currentTarget: { value: string } }) => props.onChange?.({ value: event.currentTarget.value }),
    onKeyDown: handleKeyDown,
    ...compositionHandlers,
  };

  const skin = skinOf(props.style);
  // outline: none 内联在元素上（extra 最后落，赢过调用方 style）：任何聚焦态
  // 都不出现 UA 默认描边——User 要求「永远不要让用户感受到这里有个边框」，
  // 且不依赖样式表加载顺序。边框类 prop 不受影响（调用方显式要的 borderWidth 仍生效）。
  const style = expandStyle(props.style, {
    outline: "none",
    ...(props.caret === false ? { caretColor: "transparent" as const } : {}),
  });
  const className = skin.className ? [props.class, skin.className].filter(Boolean).join(" ") : props.class;

  const attach = (node: HTMLTextAreaElement | HTMLInputElement | null) => {
    elementRef.current = node;
  };

  return (
    <>
      {props.multiline ? (
        <textarea {...shared} style={{ ...style, resize: "none", overflow: "hidden" }} rows={1} className={className} ref={attach} />
      ) : (
        <input {...shared} type={props.masked ? "password" : "text"} style={style} className={className} ref={attach} />
      )}
      {skin.css ? <style data-input-skin={skin.className}>{skin.css}</style> : null}
    </>
  );
}
