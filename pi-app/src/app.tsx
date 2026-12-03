/**
 * 会话页骨架：绑定桥 + 路由到 ChatView（session/chat-view.tsx——转录列表、
 * 加载页与会话错误面都归它）。本文件只留三样：主题绑定（<html data-theme>）、
 * 页面装载时的一次性绑定、桥失败面（bridge-error，不在 Qt 宿主里等）。
 * 稳定的 data-testid：session-page、transcript、composer、bridge-error、
 * session-error（后续端到端自检靠它们；transcript/composer 在 chat-view 里）。
 */
import { useEffect } from "react";
import { effect } from "@preact/signals-core";
import {
  bindBridgeFromHost,
  boundId,
  bridgeError,
  dark,
} from "./store/sessions";
import { ChatView } from "./session/chat-view";
import { Text, View } from "./ui/nsh";
import { Glyph } from "./ui/glyphs";
import { SHEET_FONT } from "./ui/fonts";
import { K, t } from "./ui/i18n";
import { token } from "./ui/tokens";
import { useReactive } from "./ui/reactive";
import { ToastHost } from "./ui/toast";

/** 主题绑定：<html data-theme> 由桥的 dark 决定，页面不读 prefers-color-scheme */
function useThemeBinding(): void {
  useEffect(() => {
    const html = document.documentElement;
    const dispose = effect(() => {
      html.dataset.theme = dark.value ? "dark" : "light";
    });
    return dispose;
  }, []);
}

/** 绑定一次：页面在功能上不依赖路由参数——桥才是地址 */
function useBindOnce(): void {
  useEffect(() => {
    void bindBridgeFromHost();
  }, []);
}

/** 桥连不上（不在 Qt 宿主里等）：页面只给原因与重试 */
function BridgeErrorFace(props: { reason: string; onRetry: () => void }) {
  return (
    <View testID="bridge-error" class="flex-1 items-center justify-center" style={{ gap: 8 }}>
      <Glyph name="alert" size={20} tint={token("faint")} />
      <Text class="text-[13px] font-semibold text-foreground">桥未连接</Text>
      <Text class="text-center text-[11px] text-faint" style={{ fontFamily: SHEET_FONT }}>
        {props.reason}
      </Text>
      <View
        role="button"
        testID="bridge-retry"
        accessibilityLabel={t(K.session.startRetry)}
        class="h-7 items-center justify-center rounded-lg border border-line px-3 hover:bg-hover active:opacity-70"
        onPress={props.onRetry}
      >
        <Text class="text-[11.5px] text-foreground">{t(K.session.startRetry)}</Text>
      </View>
    </View>
  );
}

/** 会话页：桥在就进 ChatView（加载页 / 错误面 / 对话页由它分派） */
export function PiSessionPage() {
  useReactive();
  useThemeBinding();
  useBindOnce();

  const bridgeFailure = bridgeError.value;
  const id = boundId.value;

  const retry = () => void bindBridgeFromHost();

  let body;
  if (!id && bridgeFailure) {
    body = <BridgeErrorFace reason={bridgeFailure} onRetry={retry} />;
  } else {
    // 桥已绑定（或绑定在途）：ChatView 自会画加载页；绑定失败时 store 的
    // boundId 保持 null，这里给空 id，ChatView 画加载页等 bindBridgeFromHost
    // 的失败落进 bridgeError 再翻面
    body = <ChatView id={id ?? ""} />;
  }

  return (
    <View testID="session-page" class="h-full min-h-0 bg-background text-foreground" style={{ fontFamily: SHEET_FONT }}>
      {body}
      {/* 短暂横幅（目前唯一消费方：批注删除的撤销窗）；页面根挂一次 */}
      <ToastHost />
    </View>
  );
}
