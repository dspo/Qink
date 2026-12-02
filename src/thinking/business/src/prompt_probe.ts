// prompt 探针（M14-b）：tests/prompt_test.py 经 `harness prompt --script` 驱动
// （mock Anthropic SSE 全链路）。先注册 M14-b 三个新 hook，再 await import("./agent.js")。
//
// 剧本：
//   1) system-prompt/assemble（waterfall）：把 sections 重写为唯一 marker section——
//      断言 wire system 文本即 marker（且默认 preamble 不再出现）。
//   2) llm/stream（waterfall）：对每个 text_delta 前置 STREAM_MARKER（其余事件 next()
//      直通）——断言流式输出/落盘 assistant 文本被变换。
//   3) agent/request-error（waterfall）：任何请求错误一律 {action:"abort"}——mock 持续
//      503 时断言 1 个请求后立即 aborted（默认 M11 会退避重试）。
//   4) agent/turn-end（emit）：turn 1 结束后动态增删工具（probe_ping 新增、get_weather
//      移除），驱动下一 turn 的 append-only 工具 delta。
import { emit, exit } from "engine:runtime";
import { hooks } from "./hooks.js";
import {
  HOOK_LLM_STREAM,
  HOOK_REQUEST_ERROR,
  HOOK_SYSTEM_PROMPT_ASSEMBLE,
  HOOK_TURN_END,
} from "./agent_hooks.js";
import type {
  LlmStreamDecision,
  LlmStreamEvent,
  RequestErrorDecision,
  RequestErrorEvent,
  SystemPromptAssembleDecision,
  SystemPromptAssembleEvent,
} from "./agent_hooks.js";
import { defineTool, unregisterTool } from "./tools.js";

// 与 tests/prompt_test.py 保持一致的标记常量。
export const ASSEMBLED_MARKER = "ASSEMBLED-PROMPT-MARKER: probe system prompt.";
export const STREAM_MARKER = "STREAM-HOOK:";
export const ADDED_TOOL = "probe_ping";
export const REMOVED_TOOL = "get_weather";

const r = {
  assembleFired: 0,
  streamTransformed: 0,
  toolDeltaApplied: false,
  requestError: null as { error: string; attempt: number; turn: number; action: string } | null,
};

// 1) system-prompt/assemble：整体重写为 marker section。
hooks.on<SystemPromptAssembleEvent, SystemPromptAssembleDecision | undefined>(
  HOOK_SYSTEM_PROMPT_ASSEMBLE,
  () => {
    r.assembleFired++;
    return { sections: [{ name: "preamble", text: ASSEMBLED_MARKER }] };
  },
);

// 2) llm/stream：变换 text_delta（其余事件委托下游 / finalNext）。
hooks.on<LlmStreamEvent, LlmStreamDecision | undefined>(HOOK_LLM_STREAM, (p, next) => {
  if (p.event.type !== "text_delta") return next();
  r.streamTransformed++;
  return { event: { ...p.event, text: STREAM_MARKER + (p.event.text || "") } };
});

// 3) agent/request-error：一律 abort（覆盖 M11 的 retry/fatal 默认分类）。
hooks.on<RequestErrorEvent, RequestErrorDecision | undefined>(HOOK_REQUEST_ERROR, (p) => {
  r.requestError = {
    error: p.error,
    attempt: p.attempt,
    turn: p.turn,
    action: "abort",
  };
  return { action: "abort" };
});

// 4) turn 1 完成后动态增删工具（下一 turn 请求前由 ToolStateTracker 检出）。
hooks.on<{ turn: number }>(HOOK_TURN_END, (p) => {
  if (p.turn !== 1 || r.toolDeltaApplied) return;
  defineTool({
    name: ADDED_TOOL,
    description: "Probe tool added mid-session.",
    input_schema: { type: "object", properties: {} },
    execute: async () => ({ output: "pong" }),
  });
  unregisterTool(REMOVED_TOOL);
  r.toolDeltaApplied = true;
});

// 完整 agent loop（顶层 main 跑完，含其 exit(0)）后回到这里，发汇总标记。
await import("./agent.js");
emit("prompt_probe", r);
exit(0);
