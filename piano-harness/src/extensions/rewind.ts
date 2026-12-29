/**
 * piano-rewind 扩展（docs/piano-protocol.md §12）：在工具任务钩子上捕获
 * write / edit / ast_edit（含 codemode 嵌套调用——钩子按解析后的工具名看到它们）
 * 的前镜像，落 `<stateRoot>/rewind/<conversationId>/<callId>/`。
 *
 * 钩子绝不抛错：捕获失败只丢一份前镜像，不能打断工具调用本身。beforeTool 幂等
 * （同键 meta 在场即跳过——钩子在每次唤醒/重启恢复时重放）；afterTool 只在结果
 * 非错误时补 postHash（harness 自写的错误结果 `isError: true`）。
 */
import { defineExtension, hook, ToolTask, type Extension } from "@earendil-works/pi-durable";
import type { ToolHookCall } from "@earendil-works/pi-durable";
import { capturePreImage, CAPTURED_TOOLS, recordPostImageHash, setActiveRewindStateRoot } from "../rewind/store";

/** 钩子关心的调用：名字在集合里且 arguments.path 是非空字符串。 */
function capturedPath(call: ToolHookCall): string | undefined {
  if (!CAPTURED_TOOLS.has(call.name)) return undefined;
  const path = call.arguments.path;
  return typeof path === "string" && path !== "" ? path : undefined;
}

export function createRewindExtension(options: { stateRoot: string }): Extension {
  setActiveRewindStateRoot(options.stateRoot);
  return defineExtension({
    name: "piano-rewind",
    hooks: [
      hook(ToolTask, {
        async beforeTool(call, api, context) {
          const path = capturedPath(call);
          if (path === undefined) return undefined;
          try {
            // cwd 缺省回落进程 cwd（无显式 cwd 的会话由 env 兜到 stateRoot，工具
            // 实际读写用的也是这条解析；钩子侧拿不到 env，用 node:fs 直读）
            const agent = await api.agent(context);
            await capturePreImage({
              stateRoot: options.stateRoot,
              conversationId: api.conversationId,
              callId: call.id,
              path,
              cwd: agent?.cwd ?? process.cwd(),
              now: api.now(),
            });
          } catch {
            // 捕获失败不打断工具调用
          }
          return undefined;
        },
        async afterTool(call, result, api, context) {
          const path = capturedPath(call);
          if (path === undefined || result.isError === true) return undefined;
          try {
            const agent = await api.agent(context);
            await recordPostImageHash({
              stateRoot: options.stateRoot,
              conversationId: api.conversationId,
              callId: call.id,
              path,
              cwd: agent?.cwd ?? process.cwd(),
            });
          } catch {
            // 后镜像指纹失败不影响工具结果
          }
          return undefined;
        },
      }),
    ],
  });
}
