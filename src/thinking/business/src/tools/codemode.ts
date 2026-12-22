// Codemode 工具（M4-c）：模型写 JS 在沙箱内编排本会话其余工具。机制全在引擎侧
//（engine:codemode：M4-a 隔离沙箱 + M4-b 跨运行时工具桥）；
// 本文件只有工具定义面：
//   - schema {code}（必填）+ max_output_tokens（可选，覆盖 @options 输出预算）；
//   - executionMode "sequential"：嵌套调用对顶层批次 DAG 不可见，脚本在
//     其批次内独跑（与批内一切调用冲突的屏障，Bash 同款）；
//   - 非只读、不声明 extractPaths：工具自身不触达任何 FS 路径（mutates_through_fs_paths
//     =false 的对应面）——嵌套变异由 dispatch 按各嵌套调用自身的 hints 逐个判定/上锁。
// SiblingAdapter（siblings = 工具表减 codemode 自身）：toolCallback = 宿主 dispatch
// —— hooks / per-file 变异锁 / 参数校验 / 错误收敛在每次嵌套调用上逐个生效，沙箱不加
// 旁路；codemode 自身被结构性排除（脚本内 tools.codemode 按 isError 结果 resolve，
// 杜绝无限自嵌套）。声明 Sequential 的 sibling（如 Bash）在脚本内经共享互斥槽串行
//（顶层 DAG 看不见嵌套调用，串行声明在此继承）。
// 取消（M13-b）：run 的 AbortSignal 经 execute options.signal 进引擎（中断在途脚本与
// 等待嵌套工具期），并随每次嵌套 dispatch 下传——嵌套 Bash 等可取消工具同样立即收敛。
// 结果装配：output = 脚本 text()/return 的渲染文本（嵌套工具原始结果只留在沙箱内）；
// isError = 执行失败（Script/Timeout/Aborted/Sandbox），错误消息附进 output；details 带
// value/calls/totalCalls/storeWrites/error。
import { execute } from "engine:codemode";
import type { ToolCallResult } from "engine:codemode";
import type { AbortSignal } from "engine:runtime";
import { defineTool, dispatch, getTool } from "../tools.js";
import type { ToolResult } from "../tools.js";

const TOOL_NAME = "codemode";

// 错误结果（isError 由 dispatch 透传，agent loop 据此打 tool_result.is_error）。
function err(message: string): ToolResult {
  return { output: message, isError: true };
}

interface CodemodeArgs {
  code: string;
  max_output_tokens?: number;
}

// 声明 Sequential 的 sibling 共享的互斥尾链（serial slot：彼此之间以及对自身都
// 互斥——顶层 Sequential 语义 = 「与一切调用冲突」）。仅脚本内的嵌套调用经此；顶层
// 批次的屏障仍由 scheduler.runBatch 的 DAG 负责。
let serialTail: Promise<unknown> = Promise.resolve();

// SiblingAdapter：嵌套调用面（engine:codemode toolCallback 的形状）。自身排除（递归
// 守卫）；Sequential sibling 排队串行；其余直接走宿主 dispatch——永不 reject，返回形状
// 即桥的 ToolCallResult：{output, isError?, details?}（isError 结果仍 resolve 进沙箱）。
function callSibling(name: string, args: unknown, signal?: AbortSignal): Promise<ToolCallResult> {
  if (name === TOOL_NAME) {
    return Promise.resolve({
      output: TOOL_NAME + ": a script cannot call " + TOOL_NAME +
        " itself (the script tool surface excludes it)",
      isError: true,
    });
  }
  const tool = getTool(name);
  if (tool === null || tool.executionMode !== "sequential") {
    return dispatch(name, args, undefined, signal);
  }
  const gate = serialTail.then(() => dispatch(name, args, undefined, signal));
  serialTail = gate.catch(() => undefined); // 尾链推进与结果解耦：失败不堵后续排队
  return gate;
}

defineTool({
  name: TOOL_NAME,
  description:
    "Write and run a JS script (an async function body) that orchestrates the session's " +
    "other tools. The script's ONLY capability is `tools.<name>(args)` — await any other " +
    "tool by name (e.g. `const w = await tools.get_weather({city:'Paris'});`); codemode " +
    "itself is not callable from a script. Nested tool results stay inside the sandbox: " +
    "ONLY what you pass to `text(...)` (plus console output and the `return` value) comes " +
    "back to the model. Also available: `store(key, value)` / `load(key)` persist JSON " +
    "across calls. A first line `// @options: {\"max_output_tokens\": N, \"timeout_ms\": N}` " +
    "sets the output budget (default 10000) / hard deadline (default 600000 ms = 10 min).",
  input_schema: {
    type: "object",
    properties: {
      code: {
        type: "string",
        description:
          "JavaScript source: an async function body. Optionally a first line `// @options: {...}`.",
      },
      max_output_tokens: {
        type: "integer",
        description:
          "soft token budget for the rendered output (default 10000); overrides the @options line",
      },
    },
    required: ["code"],
  },
  isReadOnly: false,
  executionMode: "sequential",
  async execute(args: CodemodeArgs, signal?: AbortSignal): Promise<ToolResult> {
    if (args.max_output_tokens !== undefined && !(args.max_output_tokens >= 1)) {
      return err(TOOL_NAME + ": max_output_tokens must be a positive integer, got " +
        args.max_output_tokens);
    }
    // 取消透传：signal 进引擎（options.signal）并随嵌套调用下传；无 signal 零行为变化。
    const opts = signal === undefined
      ? (args.max_output_tokens === undefined ? undefined : { maxOutputTokens: args.max_output_tokens })
      : (args.max_output_tokens === undefined
        ? { signal }
        : { maxOutputTokens: args.max_output_tokens, signal });
    const result = await execute(args.code, opts, (name, a) => callSibling(name, a, signal));

    // 结果装配：output = 渲染文本（嵌套工具原始结果不在此——只在沙箱内）；失败时附
    // 错误消息（kind + message；已有文本则追加，partial output 保留）。
    let output = result.text;
    if (result.error) {
      const msg = "Script error (" + result.error.kind + "): " + result.error.message;
      output = output === "" ? msg : output + "\n" + msg;
    }
    return {
      output,
      isError: result.error !== null,
      details: {
        value: result.value,
        calls: result.calls,
        totalCalls: result.totalCalls,
        storeWrites: result.storeWrites,
        error: result.error,
      },
    };
  },
});
