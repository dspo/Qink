/**
 * 最小 toast：一条短暂的横幅，可带一个动作按钮（如「撤销」）。本仓目前只有
 * 批注删除的撤销窗一个消费方（selection-comments/undo.ts），先不做堆叠——
 * 后来的 toast 顶掉前一条，同 dedupeKey 重置计时而不是闪两遍。
 *
 * 状态住模块级 signal（同 store 的独立信号根惯例，不落 React 树）；宿主
 * ToastHost 挂在页面根（app.tsx），portal 到 body、fixed 底部居中，不抢焦点
 * （role=status：屏幕阅读器播报但不打断）。
 */
import { useEffect } from "react";
import { createPortal } from "react-dom";
import { signal } from "@preact/signals-react";
import { Glyph } from "./glyphs";
import { Text, View } from "./nsh";
import { useReactive } from "./reactive";
import { token } from "./tokens";

export interface ToastOptions {
  message: string;
  /** 动作按钮文案（如「撤销」）；缺省只展示消息 */
  actionLabel?: string;
  /** 动作回调；toast 消失（超时或被顶掉）后按钮即失效 */
  onAction?: () => void;
  /** 展示时长（ms），到点自动消失 */
  durationMs: number;
  /** 同键的连续弹出去重：重置同一条的计时，不连闪两遍 */
  dedupeKey?: string;
}

interface ToastState extends ToastOptions {
  seq: number;
}

const toastState = signal<ToastState | null>(null);

let toastSeq = 0;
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

/** 弹一条 toast；后来的顶掉前一条，同 dedupeKey 视为同一条重置计时 */
export function showToast(options: ToastOptions): void {
  clearTimer();
  toastSeq += 1;
  const same = toastState.value !== null && options.dedupeKey !== undefined && toastState.value.dedupeKey === options.dedupeKey;
  // 同键重置：seq 不换（宿主按 seq 重挂计时），内容按值更新
  toastState.value = { ...options, seq: same ? (toastState.value?.seq ?? toastSeq) : toastSeq };
  timer = setTimeout(dismissToast, options.durationMs);
}

/** 页面根挂一次的 toast 宿主；没有活动 toast 时不渲染任何东西 */
export function ToastHost() {
  useReactive();
  const state = toastState.value;
  useEffect(() => dismissToast, []);
  if (!state) return null;
  const action = state.onAction;
  return createPortal(
    <View
      testID="toast"
      role="status"
      class="fixed flex-row items-center rounded-lg border bg-popover"
      style={{
        left: "50%",
        bottom: 24,
        transform: "translateX(-50%)",
        zIndex: 60,
        maxWidth: "min(420px, calc(100vw - 32px))",
        borderColor: token("line"),
        padding: "8px 10px",
        gap: 10,
        boxShadow: "var(--shadow)",
      }}
    >
      <Glyph name="check" size={11} tint={token("info")} />
      <Text class="min-w-0 flex-1 break-words text-[12px] leading-[16px] text-foreground">{state.message}</Text>
      {state.actionLabel && action ? (
        <View
          role="button"
          testID="toast-action"
          accessibilityLabel={state.actionLabel}
          class="shrink-0 h-6 items-center justify-center rounded-md border hover:bg-hover active:opacity-70"
          style={{ borderColor: token("line"), paddingInline: 8 }}
          onPress={() => {
            // 动作先于消失：回调里可以再弹新的 toast（如撤销被拒的限额提示）
            dismissToast();
            action();
          }}
        >
          <Text class="text-[11px] font-medium text-foreground">{state.actionLabel}</Text>
        </View>
      ) : null}
    </View>,
    document.body,
  );
}
