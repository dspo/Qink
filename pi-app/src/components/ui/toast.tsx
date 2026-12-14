/**
 * 吐司：页面底部居中的一条临时横幅，可带一个动作钮（如「撤销」）。不堆叠——新
 * 的一条顶掉旧的：连发只换文案、从头重置计时；横幅节点复用，入场动画不重放
 * （「不闪两遍」是单横幅结构的自然结果，不靠任何按条目去的键）。
 *
 * 状态住模块级 signal（独立信号根，不在 React 树里）。宿主在页面根挂一次
 * ToastHost；它不抢焦点（role=status：读屏播报而不打断）。
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { signal } from "@preact/signals-react";
import { Button } from "./button";
import { useReactive } from "@/ui/reactive";

export interface ToastOptions {
  message: string;
  /** 动作钮文案（如「撤销」）；不带就只有消息 */
  actionLabel?: string;
  /** 动作回调；横幅一没（到时或被顶掉），钮也随之失效 */
  onAction?: () => void;
  /** 显示时长（毫秒），到点自散 */
  durationMs: number;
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

/** 弹一条：新的顶旧的——文案换掉、计时从头算；横幅是同一个节点，不重放入场 */
export function showToast(options: ToastOptions): void {
  clearTimer();
  toastState.value = { ...options };
  timer = setTimeout(dismissToast, options.durationMs);
}

/** 页面根的吐司宿主；没有吐司时什么都不画 */
export function ToastHost() {
  useReactive();
  const state = toastState.value;
  useEffect(() => dismissToast, []);
  if (!state) return null;
  const action = state.onAction;
  return createPortal(
    <div
      data-testid="toast"
      role="status"
      className="fixed bottom-4 left-1/2 z-50 flex w-max max-w-[min(420px,calc(100vw-32px))] -translate-x-1/2 animate-in items-center gap-2 rounded-lg bg-popover px-3 py-2 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10 duration-100 fade-in-0 slide-in-from-bottom-2"
    >
      <span className="min-w-0 truncate">{state.message}</span>
      {state.actionLabel && action ? (
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0 text-primary"
          data-testid="toast-action"
          aria-label={state.actionLabel}
          onClick={() => {
            // 先散再动：回调里可能再弹一条（如撤销被限额拒绝后的提示）
            dismissToast();
            action();
          }}
        >
          {state.actionLabel}
        </Button>
      ) : null}
    </div>,
    document.body,
  );
}
