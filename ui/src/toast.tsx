/**
 * Minimal toast: one transient banner with an optional action button (e.g.
 * "Undo"). No stacking — a newer toast replaces the previous one; the same
 * dedupeKey resets the timer instead of flashing twice.
 *
 * State lives in a module-level signal (independent signal root, outside the
 * React tree). The host mounts ToastHost once at the page root; it portals
 * to body, fixed bottom-center, and never steals focus (role=status: screen
 * readers announce without interrupting).
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { signal } from "@preact/signals-react";
import { useSignals } from "@preact/signals-react/runtime";
import { Glyph } from "@steer/icons";
import "./ui.css";

export interface ToastOptions {
  message: string;
  /** Action button label (e.g. "Undo"); without it the toast only shows the message */
  actionLabel?: string;
  /** Action callback; the button dies once the toast is gone (timeout or replaced) */
  onAction?: () => void;
  /** Display duration (ms), auto-dismisses at the end */
  durationMs: number;
  /** Consecutive toasts with the same key dedupe: reset the one toast's timer */
  dedupeKey?: string;
}

const toastState = signal<ToastOptions | null>(null);

let timer: ReturnType<typeof setTimeout> | null = null;

function clearTimer(): void {
  if (timer !== null) {
    clearTimeout(timer);
    timer = null;
  }
}

export function dismissToast(): void {
  clearTimer();
  toastState.value = null;
}

/** Show a toast; newer replaces older, same dedupeKey counts as one toast and resets its timer */
export function showToast(options: ToastOptions): void {
  clearTimer();
  toastState.value = { ...options };
  timer = setTimeout(dismissToast, options.durationMs);
}

/** Page-root toast host; renders nothing while no toast is active */
export function ToastHost() {
  useSignals();
  const state = toastState.value;
  useEffect(() => dismissToast, []);
  if (!state) return null;
  const action = state.onAction;
  return createPortal(
    <div data-testid="toast" role="status" className="steer-toast">
      <Glyph name="check" size={11} tint="var(--info)" />
      <span className="steer-toast-message">{state.message}</span>
      {state.actionLabel && action ? (
        <button
          type="button"
          data-testid="toast-action"
          aria-label={state.actionLabel}
          className="steer-toast-action"
          onClick={() => {
            // Action before dismissal: the callback may show a new toast
            // (e.g. an undo-rejected limit notice)
            dismissToast();
            action();
          }}
        >
          {state.actionLabel}
        </button>
      ) : null}
    </div>,
    document.body,
  );
}