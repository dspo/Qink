/**
 * nsh `Dialog` 的 DOM 移植：portal 到 body；桌面上「对话框是一个盖在窗口上
 * 的透明层」，应用自己的 popup（class/style 落在装 children 的那张卡上）与
 * 遮罩是它画的全部。Esc 与点遮罩走 `onCancel`（无论 closeOn* 放不放行），
 * 放行才补 `onOpenChange({open:false,reason})` + `onClose`——open 由应用持有。
 * 焦点：打开时移入对话框、Tab 圈在里头、关闭后回到原处；`aria-modal`。
 * 语义按 nsh 声明核实（DialogProps/DialogHostProps、DialogChangeReason）；
 * elicitation.tsx 的用法是目标形状（class 卡片样式 + backdropClass + onCancel）。
 *
 * 有意简化/不移植：进场动画只有 fade/slide 的 CSS 关键帧、退场即刻（nsh 的
 * 演示动画走原生布局动画）；`closeOnSwipe`（手机浏览器的下滑）不实现；
 * transitionShader/statusBar/presentation（宿主与移动端概念）不做。
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { expandStyle, type StyleObject } from "./nsh";

/** 什么关掉了对话框：Esc/返回键（"cancel"）、遮罩按下（"backdropPress"）、下滑（"swipe"） */
export type DialogChangeReason = "cancel" | "backdropPress" | "swipe";

export interface DialogProps {
  /** 测试里找到对话框 */
  testID?: string;
  /** 为真时显示（缺省 true） */
  open?: boolean;
  /** 进场动画（缺省 "slide"） */
  animation?: "slide" | "fade" | "none";
  /** 读屏器进焦点时怎么称呼它：标题 */
  accessibilityLabel?: string;
  /** 名称之后读的：消息（确认框的「不可撤销」） */
  accessibilityDescription?: string;
  /** 读屏器的角色（缺省 "dialog"；确认类用 "alertdialog"） */
  role?: "dialog" | "alertdialog";
  /** 出现完成 */
  onOpen?: () => void;
  /** 没了：用户关的，或应用摘掉的 */
  onClose?: () => void;
  /** 用户想关（Esc、遮罩按下），无论 closeOn* 放不放行 */
  onCancel?: () => void;
  /** 用户关掉了（closeOn* 放行了）：open 由应用持有，这里保持同步 */
  onOpenChange?: (event: { open: boolean; reason: DialogChangeReason }) => void;
  /** popup 的样式：装 children 的那张卡 */
  style?: StyleObject;
  /** popup 的类 */
  class?: string;
  /** 遮罩的样式：给了才有遮罩；按它是关闭尝试 */
  backdropStyle?: StyleObject;
  /** 遮罩的类 */
  backdropClass?: string;
  /** 测试里找到遮罩 */
  backdropTestID?: string;
  /** Esc 关（缺省 true）；无论放不放行都先走 onCancel */
  closeOnEscape?: boolean;
  /** 点遮罩关（缺省 true）；无论放不放行都先走 onCancel */
  closeOnBackdropPress?: boolean;
  children?: ReactNode;
}

/** 进场动画的关键帧（页级 <style>，重复注入无害） */
const KEYFRAMES =
  "@keyframes pi-dialog-slide-in{from{transform:translateY(12px);opacity:0}to{transform:translateY(0);opacity:1}}" +
  "@keyframes pi-dialog-fade-in{from{opacity:0}to{opacity:1}}";

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Dialog(props: DialogProps) {
  const open = props.open ?? true;
  const role = props.role ?? "dialog";
  const popupRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  /** 用户已经关过（onOpenChange 报出）而 open 还停在 true：保持关着，等 open 真的翻假 */
  const [dismissed, setDismissed] = useState(false);
  const descId = useId();
  const visible = open && !dismissed;

  useEffect(() => {
    if (!open) setDismissed(false);
  }, [open]);

  useEffect(() => {
    if (!visible) return;
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // 焦点移入对话框：第一颗可聚焦的，落不到就落在卡上
    const popup = popupRef.current;
    const first = popup?.querySelector<HTMLElement>(FOCUSABLE);
    (first ?? popup)?.focus();
    props.onOpen?.();
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel("cancel");
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      restoreRef.current?.focus();
      restoreRef.current = null;
    };
    // 依赖只有 visible：cancel/props 读取闭包取当下的即可
  }, [visible]);

  /** 关闭尝试：onCancel 总是走；closeOn* 放行才真正关（应用把 open 收下去） */
  const cancel = (reason: DialogChangeReason) => {
    props.onCancel?.();
    const allowed = reason === "cancel" ? props.closeOnEscape !== false : props.closeOnBackdropPress !== false;
    if (!allowed) return;
    setDismissed(true);
    props.onOpenChange?.({ open: false, reason });
    props.onClose?.();
  };

  if (!visible) return null;

  const animation =
    props.animation === "none"
      ? undefined
      : props.animation === "fade"
        ? "pi-dialog-fade-in 180ms ease-out"
        : "pi-dialog-slide-in 200ms ease-out";
  const description = props.accessibilityDescription;

  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: 1000 }}>
      <style>{KEYFRAMES}</style>
      {props.backdropClass || props.backdropStyle ? (
        <div
          data-testid={props.backdropTestID}
          className={props.backdropClass}
          style={{ position: "absolute", inset: 0, ...expandStyle(props.backdropStyle) }}
          onClick={() => cancel("backdropPress")}
        />
      ) : null}
      <div style={{ position: "absolute", inset: 0, display: "flex", pointerEvents: "none" }} onKeyDown={trapTab}>
        <div
          ref={popupRef}
          role={role}
          aria-modal="true"
          aria-label={props.accessibilityLabel}
          aria-describedby={description ? descId : undefined}
          tabIndex={-1}
          data-testid={props.testID}
          className={props.class}
          // 小 sheet 里对话框不越界：卡内自滚（视口减边距）
          style={{ pointerEvents: "auto", maxHeight: "calc(100vh - 32px)", overflowY: "auto", ...expandStyle(props.style), animation }}
        >
          {props.children}
          {description ? (
            <span id={descId} style={{ position: "absolute", width: 1, height: 1, overflow: "hidden", clip: "rect(0 0 0 0)", whiteSpace: "nowrap" }}>
              {description}
            </span>
          ) : null}
        </div>
      </div>
    </div>,
    document.body,
  );

  /** Tab 圈在对话框内（最小语义：查一遍可聚焦的，首尾回绕） */
  function trapTab(event: { key: string; shiftKey: boolean; preventDefault(): void }) {
    if (event.key !== "Tab") return;
    const popup = popupRef.current;
    if (!popup) return;
    const focusable = Array.from(popup.querySelectorAll<HTMLElement>(FOCUSABLE)).filter((element) => element.offsetParent !== null);
    if (focusable.length === 0) return;
    const current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const index = current ? focusable.indexOf(current) : -1;
    let target: HTMLElement;
    if (event.shiftKey) target = index <= 0 ? focusable[focusable.length - 1] : focusable[index - 1];
    else target = index === -1 || index === focusable.length - 1 ? focusable[0] : focusable[index + 1];
    event.preventDefault();
    target.focus();
  }
}
