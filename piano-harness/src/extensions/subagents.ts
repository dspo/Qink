/**
 * 子代理扩展（二期 #2）：装配 `subagent` 工具（实现在 src/subagents/）。
 *
 * 契约（harness.ts 注册缝与宿主 ToolCard 依赖，勿改）：
 *   - 工具 `subagent`：参数 { prompt, title?, model? }；为每次调用建一个任务持有的
 *     独立子会话（ownership { kind: "task", taskId: api.taskId }），提交 prompt 并等其
 *     收束（durable：park 在 SubmissionSettled 信号上，重启后可续）。
 *   - 结果 details：{ kind: "subagent", conversationId, title, status:
 *     "done" | "error" | "aborted" | "unanswered", durationMs?, usage? }。
 *   - 隔离：子会话不能再派生子代理（工具内校验父会话是否已是子会话，且子会话
 *     的 tools 里本就没有 subagent）。
 */
import { defineExtension, type Extension } from "@earendil-works/pi-durable";
import { createSubagentTool, SUBAGENT_TOOL_NAME } from "../subagents";

export { SUBAGENT_TOOL_NAME };

export function createSubagentsExtension(): Extension {
  return defineExtension({ name: "subagents", tools: [createSubagentTool()] });
}
