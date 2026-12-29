/**
 * 子代理的类型与纯函数（docs/piano-protocol.md「子会话」一节）。
 *
 * details 形状是宿主 ToolCard 的消费契约（勿改字段名）：中间进度用
 * status "running"（api.details 边跑边报，宿主据此开只读页签），最终结果只落
 * "done" | "error" | "aborted" | "unanswered" 四态。
 */

/** 工具参数（pi-schema 校验后的 JSON 形状；execute 里按此断言）。 */
export interface SubagentParams {
  prompt: string;
  title?: string;
  model?: { provider: string; modelId: string };
}

/** 子会话的 usage 合计（UsageState.models 各模型桶相加；契约里就是 object）。 */
export type SubagentUsage = {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
};

/** 工具结果 details（最终结果 status 四态；进度 details 另有 "running"）。 */
export type SubagentDetails = {
  kind: "subagent";
  conversationId: number;
  title: string;
  status: "running" | "done" | "error" | "aborted" | "unanswered";
  durationMs?: number;
  usage?: SubagentUsage;
};

/** api.memo 里记子会话 id 的名字（cancel 清理与 park 醒来共用）。 */
export const SUBAGENT_MEMO_CHILD = "subagents.child";

/** park 的 checkpoint（醒来重建现场用；纯 JSON）。 */
export type SubagentCheckpoint = {
  conversationId: number;
  startedAt: number;
};

/** park 的信号键： SubmissionSettled 按 callId 命名空间隔离，同调用唯一。 */
export function subagentSignalKey(callId: string): string {
  return `subagents:${callId}`;
}

/** 子会话标题：参数 title 优先，否则 prompt 截断（与列表标题回落同一条规则）。 */
export function subagentTitle(params: SubagentParams, truncate: (text: string) => string): string {
  const given = params.title?.trim();
  return given !== undefined && given !== "" ? given : truncate(params.prompt);
}

/** settled 记录 → details.status：done 之外，aborted 理由单列，其余按未回答。 */
export function settleStatus(status: string, reason: string | undefined): SubagentDetails["status"] {
  if (status === "done") return "done";
  return reason === "aborted" ? "aborted" : "unanswered";
}
