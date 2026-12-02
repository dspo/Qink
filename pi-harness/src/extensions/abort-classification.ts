/**
 * Abort 分类守卫：run signal 已 aborted 时，error 收口的 assistant 消息在
 * message_end 边界改判为 aborted。
 *
 * 背景：pi-ai 的 lazyStream setup 窗口（auth/credential 解析）对 setup 拒绝
 * 不做 abort 分类（lazy.js createSetupErrorMessage 无条件 error）。abort 落在
 * 「工具批结束 → 下一请求 setup」窗口时，原生 abort reason（Bun DOMException
 * "The operation was aborted."）被落成红色 error（空 content、零 usage）。
 * 内层 provider 流本就有这条分类（signal.aborted ? aborted : error），本扩展
 * 把同一规则补到公开 message_end 边界：替换发生在落盘与公开监听之前，转录、
 * 线上事件与容器行红点因此一致。常开不进注册表（同 artifacts）：这是正确性
 * 守卫，不是功能开关。
 */
import type { AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";

/**
 * 客户端 abort 措辞（pi 各层归一化 + 运行时原生 reason）。signal 不可得时的
 * 兜底判据；都是客户端中止语义，不含 provider 服务端错误。
 */
const ABORT_MESSAGES = new Set([
  "The operation was aborted.", // Bun/WHATWG 原生 abort reason
  "The operation was aborted", // pi-ai abortReason 兜底
  "This operation was aborted", // undici
  "Request aborted", // pi-ai provider-retry
  "Request was aborted", // pi-ai 内层流
  "Aborted", // pi-ai retry sleep
]);

/**
 * 会话引用按会话建立（工厂在资源装配期执行，早于会话对象）：handler 在
 * message_end 时才读，那时引用已就位。captain 与子代理共用。
 */
export function abortClassificationExtension(sessionOf: () => AgentSession | null | undefined) {
  return (pi: ExtensionAPI): void => {
    pi.on("message_end", (event) => {
      const message = event.message;
      if (message.role !== "assistant" || message.stopReason !== "error") return;
      const signal = sessionOf()?.agent.signal;
      if (signal?.aborted || ABORT_MESSAGES.has(message.errorMessage ?? "")) {
        return { message: { ...message, stopReason: "aborted" } };
      }
      return undefined;
    });
  };
}
