/**
 * `context` 扩展条目：上下文组成的事件钩子，喂每会话的追踪器。
 *
 * 条目按会话构建（追踪器是 per-session 状态），照 todos 条目的范例由
 * `PiSessionRuntime.attach` 组合，而不是进静态 `ZU_EXTENSIONS`。关掉扩展
 * 后宿主通道（`_zu/context/composition`）保留可用：没有请求快照，每次都
 * 以会话当前状态回 draft-preview。
 *
 * 事件面（pi 1.5.0 ExtensionAPI，1.10.0 复核仍成立）：
 * - `context_with_system`：每次 LLM 调用前的完整转录（含 system 段），连同
 *   当时的工具表记为请求快照；
 * - `message_end`：assistant 收尾时补该请求的服务商 usage（provider 对照数）；
 * - `session_compact` / `model_select` / `mcp_servers_change`：作废快照。
 *
 * 头条测量不在这里：单一测量源是 context/measure.ts（Pi 原生
 * getContextUsage + 前缀时间戳守卫），由 tracker.get（组成应答）与 runtime
 * 的 message_update relay（usage 专线）在取数时消费；本扩展只喂分解快照。
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ZuExtension } from "../registry";
import type { ContextCompositionTracker } from "../context/tracker";

export function contextExtensionEntry(tracker: ContextCompositionTracker): ZuExtension {
  return {
    name: "context",
    factory: () => (pi: ExtensionAPI): void => {
      pi.on("context_with_system", (event, ctx) => {
        const model = ctx.model;
        tracker.captureRequest(
          event.messages,
          pi.getAllTools(),
          model ? { providerId: model.provider, modelId: model.id, contextWindow: model.contextWindow ?? null } : null,
        );
      });
      pi.on("message_end", (event) => {
        tracker.recordUsage(event.message);
      });
      pi.on("session_compact", () => {
        tracker.invalidate();
      });
      pi.on("model_select", () => {
        tracker.invalidate();
      });
      pi.on("mcp_servers_change", () => {
        tracker.invalidate();
      });
    },
  };
}