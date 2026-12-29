/**
 * 子代理模块（二期 #2）公共出口：工具工厂与事务内读取器。
 * 扩展装配见 src/extensions/subagents.ts；服务面只读语义在 src/server/{channel,process,meta}.ts。
 */
export { SUBAGENT_TOOL_NAME, createSubagentTool } from "./tool";
export { readChildAnswer, readChildUsage } from "./read";
export {
  SUBAGENT_MEMO_CHILD,
  settleStatus,
  subagentSignalKey,
  subagentTitle,
  type SubagentCheckpoint,
  type SubagentDetails,
  type SubagentParams,
  type SubagentUsage,
} from "./types";
