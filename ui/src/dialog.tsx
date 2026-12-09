/**
 * Modal dialog on plain DOM: portals to body; the card (className/style) and
 * the scrim are the whole visual surface — the host owns `open`. The scrim
 * always renders (transparent unless styled), so `aria-modal` holds: the page
 * behind is never click-through. Esc and scrim press always fire `onCancel`;
 * only when closeOn* allows does the dialog also dismiss and report
 * `onOpenChange({open:false,reason})` + `onClose`. Focus moves into the card
 * on open, Tab wraps inside it, and focus returns to the previously active
 * element on close.
 *
 * Deliberate simplifications: enter animation is a CSS keyframe (fade/slide,
 * reduced-motion aware via ui.css), exit is immediate; no swipe-to-dismiss,
 * no host transition shader / status bar / presentation concepts.
 */
import { useEffect, useId, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";
import "./ui.css";

/** What closed the dialog: Esc/back key ("cancel"), scrim press ("backdropPress"), swipe ("swipe") */
export type DialogChangeReason = "cancel" | "backdropPress" | "swipe";

export interface DialogProps {
  /** Test hook on the card */
  testID?: string;
  /** Shown when true (default true) */
  open?: boolean;
  /** Enter animation (default "slide") */
  animation?: "slide" | "fade" | "none";
  /** Accessible name: the title */
  accessibilityLabel?: string;
  /** Read after the name: the message (e.g. "this cannot be undone") */
  accessibilityDescription?: string;
  /** ARIA role (default "dialog"; confirmations use "alertdialog") */
  role?: "dialog" | "alertdialog";
  /** Appeared */
  onOpen?: () => void;
  /** Gone: dismissed by the user or removed by the app */
  onClose?: () => void;
  /** Close attempt (Esc, scrim press), regardless of closeOn* */
  onCancel?: () => void;
  /** User closed it (closeOn* allowed): the app owns `open` and syncs it here */
  onOpenChange?: (event: { open: boolean; reason: DialogChangeReason }) => void;
  /** Card styles (the surface holding children) */
  style?: CSSProperties;
  /** Card classes */
  className?: string;
  /** Scrim visuals only — the scrim itself always renders (transparent by default) to guarantee modal semantics; pressing it is a close attempt */
  backdropStyle?: CSSProperties;
  /** Scrim classes (visuals only; the intercept layer exists without them) */
  backdropClassName?: string;
  /** Test hook on the scrim */
  backdropTestID?: string;
  /** Esc closes (default true); onCancel fires either way */
  closeOnEscape?: boolean;
  /** Scrim press closes (default true); onCancel fires either way */
  closeOnBackdropPress?: boolean;
  children?: ReactNode;
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

export function Dialog(props: DialogProps) {
  const open = props.open ?? true;
  const role = props.role ?? "dialog";
  const popupRef = useRef<HTMLDivElement | null>(null);
  const restoreRef = useRef<HTMLElement | null>(null);
  // Latest-props ref: the keydown listener is armed once per visible spell,
  // but cancel semantics must follow the current render's callbacks.
  const propsRef = useRef(props);
  propsRef.current = props;
  /** The user already dismissed (onOpenChange reported) while `open` is still true: stay closed until open actually flips false */
  const [dismissed, setDismissed] = useState(false);
  const descId = useId();
  const visible = open && !dismissed;

  useEffect(() => {
    if (!open) setDismissed(false);
  }, [open]);

  useEffect(() => {
    if (!visible) return;
    restoreRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    // Focus moves into the card: first focusable, else the card itself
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
    // Deps are only `visible`: cancel reads the latest props through propsRef
  }, [visible]);

  /** Close attempt: onCancel always fires; closeOn* gates the actual dismissal (the app takes `open` down) */
  const cancel = (reason: DialogChangeReason) => {
    const current = propsRef.current;
    current.onCancel?.();
    const allowed = reason === "cancel" ? current.closeOnEscape !== false : current.closeOnBackdropPress !== false;
    if (!allowed) return;
    setDismissed(true);
    current.onOpenChange?.({ open: false, reason });
    current.onClose?.();
  };

  if (!visible) return null;

  const animation = props.animation ?? "slide";
  const description = props.accessibilityDescription;

  return createPortal(
    <div style={{ position: "fixed", inset: 0, zIndex: 1000 }}>
      {/* Modal intercept layer: always present, transparent unless the host
          styles it — aria-modal is backed by a real click barrier */}
      <div
        data-testid={props.backdropTestID}
        className={props.backdropClassName}
        style={{ position: "absolute", inset: 0, background: "transparent", ...props.backdropStyle }}
        onClick={() => cancel("backdropPress")}
      />
      <div style={{ position: "absolute", inset: 0, display: "flex", pointerEvents: "none" }} onKeyDown={trapTab}>
        <div
          ref={popupRef}
          role={role}
          aria-modal="true"
          aria-label={props.accessibilityLabel}
          aria-describedby={description ? descId : undefined}
          tabIndex={-1}
          data-testid={props.testID}
          data-animation={animation}
          // steer-dialog is the stable styling hook for ui.css (animation
          // selectors scope to it, never to the bare data-animation attribute)
          className={props.className ? `steer-dialog ${props.className}` : "steer-dialog"}
          // Small sheets: the card scrolls inside itself (viewport minus margin)
          style={{ pointerEvents: "auto", maxHeight: "calc(100vh - 32px)", overflowY: "auto", ...props.style }}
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

  /** Tab wraps inside the card (minimal semantics: query focusables, wrap at both ends) */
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

export interface ConfirmDialogProps {
  open: boolean;
  /** Accessible name and visible heading */
  title: string;
  /** Visible message body (the consequence being confirmed) */
  message?: ReactNode;
  confirmLabel: string;
  cancelLabel: string;
  /** Destructive confirmations fill the confirm button with the destructive color; ordinary ones use primary */
  destructive?: boolean;
  /** Operation in flight: confirm disabled, cancel stays available */
  busy?: boolean;
  onConfirm(): void;
  onCancel(): void;
  /** Test hook; buttons derive `${testID}-confirm` / `${testID}-cancel` */
  testID?: string;
}

/**
 * Confirmation built on Dialog: alertdialog semantics, scrim, focus trap and
 * Esc/backdrop cancel. Cancel comes first in DOM order so initial focus lands
 * on the safe action — Enter never confirms a destructive operation by default.
 */
export function ConfirmDialog(props: ConfirmDialogProps) {
  return (
    <Dialog
      open={props.open}
      animation="fade"
      role="alertdialog"
      accessibilityLabel={props.title}
      testID={props.testID}
      className="steer-dialog-card"
      backdropClassName="steer-dialog-backdrop"
      onCancel={props.onCancel}
    >
      <div className="steer-dialog-title">{props.title}</div>
      {props.message != null ? <div className="steer-dialog-message">{props.message}</div> : null}
      <div className="steer-dialog-actions">
        <button
          type="button"
          className="steer-button steer-button-outline"
          data-testid={props.testID ? `${props.testID}-cancel` : undefined}
          onClick={props.onCancel}
        >
          {props.cancelLabel}
        </button>
        <button
          type="button"
          className={`steer-button ${props.destructive ? "steer-button-destructive" : "steer-button-primary"}`}
          data-testid={props.testID ? `${props.testID}-confirm` : undefined}
          disabled={props.busy}
          onClick={props.onConfirm}
        >
          {props.confirmLabel}
        </button>
      </div>
    </Dialog>
  );
}