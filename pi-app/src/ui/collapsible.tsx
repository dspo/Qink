/**
 * nsh `Collapsible` 的 DOM 移植：children（触发器、摘要）总在，`content`
 * 在 `open` 时排在它们后面；`reveal` 时 content 待在一个裁剪区域里，高度在
 * 0 与内容自身高度之间过渡（`reduceMotion()` 为真时不过渡、即时切换），
 * 收拢期间内容留在树里，收完才出去。不自带触发器/箭头/标签——触发器是
 * 应用自己的 child（展开态的无障碍声明也归它的触发器，见 thinking-block
 * 的 accessibilityState={{expanded}} 用法）。语义按 nsh 声明核实
 * （CollapsibleProps：open/reveal/content/children）。
 *
 * 有意简化：nsh 的高度过渡是原生弹簧布局动画，这里落 CSS 过渡
 * （ease-out-expo 近似）；「content 造一次留着、开合之间保留内部状态」
 * 在 DOM 里与「收拢后出树」不可兼得，取后者（收拢动画期间仍在树里，
 * 完全收拢后卸载——声明字面如此）。nsh 的 gap 语义由区域元素在关着时
 * 也占位（零高）达成，父容器的 gap 自然生效。
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { reduceMotion } from "./glyphs";
import { expandStyle, type StyleObject } from "./nsh";

export interface CollapsibleProps {
  /** Tailwind 类名，原样给 DOM */
  class?: string;
  testID?: string;
  tooltip?: string;
  role?: string;
  accessibilityLabel?: string;
  id?: string;
  /** 展开：content 在树里。应用持有值：触发器（child 里带 onPress 的 view）翻转它 */
  open?: boolean;
  /** 开合走 reveal：区域高度在 0 与内容自身之间过渡；缺省即时出现/消失 */
  reveal?: boolean;
  /** 展开什么：open 时排在 children 后面，否则出树 */
  content?: ReactNode;
  /** 一直显示的：头部、触发器、摘要 */
  children?: ReactNode;
  style?: StyleObject;
}

/** 收拢动画的兜底时长（比过渡略长；happy-dom 不发 transitionend） */
const SETTLE_FALLBACK_MS = 340;
const TRANSITION = "height 240ms cubic-bezier(0.16, 1, 0.3, 1)";

export function Collapsible(props: CollapsibleProps) {
  const open = props.open ?? false;
  const reveal = props.reveal === true;
  const regionRef = useRef<HTMLDivElement | null>(null);
  const innerRef = useRef<HTMLDivElement | null>(null);
  /** 内容在树里：open，或（reveal 的）收拢动画还没收完 */
  const [mounted, setMounted] = useState(open);
  /** 内容自身高度（reveal 的过渡目标） */
  const [height, setHeight] = useState(0);

  useEffect(() => {
    if (open) {
      setMounted(true);
      return;
    }
    if (!reveal || reduceMotion()) {
      setMounted(false);
      return;
    }
    // 收拢：内容留到区域收完（transitionend；happy-dom/无过渡环境靠兜底计时）
    const region = regionRef.current;
    const settle = () => setMounted(false);
    const onEnd = (event: TransitionEvent) => {
      if (event.target === region && event.propertyName === "height") settle();
    };
    region?.addEventListener("transitionend", onEnd);
    const timer = window.setTimeout(settle, SETTLE_FALLBACK_MS);
    return () => {
      region?.removeEventListener("transitionend", onEnd);
      window.clearTimeout(timer);
    };
  }, [open, reveal]);

  useLayoutEffect(() => {
    if (!reveal || !mounted) return;
    // 内容自己的高度（流式长内容在每次渲染后重测；同值 setState 会空转返回）
    setHeight(innerRef.current?.scrollHeight ?? 0);
  });

  const animated = reveal && !reduceMotion();
  const base = { display: "flex", flexDirection: "column", flexShrink: 0 } as CSSProperties;
  const attrs = {
    className: props.class,
    "data-testid": props.testID,
    title: props.tooltip,
    role: props.role,
    "aria-label": props.accessibilityLabel,
    id: props.id,
    "data-open": open ? "true" : "false",
  };

  return (
    <div {...attrs} style={{ ...base, ...expandStyle(props.style) }}>
      {props.children}
      {reveal ? (
        <div
          ref={regionRef}
          aria-hidden={!open}
          style={{
            overflow: "hidden",
            flexShrink: 0,
            height: open ? `${height}px` : "0px",
            transition: animated ? TRANSITION : undefined,
          }}
        >
          {mounted ? <div ref={innerRef}>{props.content}</div> : null}
        </div>
      ) : mounted ? (
        <>{props.content}</>
      ) : null}
    </div>
  );
}
