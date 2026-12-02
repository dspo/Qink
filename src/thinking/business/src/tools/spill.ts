// spill_read 工具（M19）：按 locator 取回被 spill 到上下文之外的工具输出全文。
// 只读、无路径副作用（locator 为内容哈希，不含用户路径）；取回文本仍经 dispatch 的
// 常规输出预算（超预算时按 head/tail 截断）。工具自身声明 spillExempt：取回结果不再
// 二次落盘（否则同一内容会得到同一个 locator，形成无效循环）。
import { defineTool } from "../tools.js";
import type { ToolResult } from "../tools.js";
import { readSpill } from "../spill.js";

interface SpillReadArgs {
  locator: string;
}

function err(message: string): ToolResult {
  return { output: message, isError: true };
}

defineTool({
  name: "spill_read",
  description:
    "Retrieve the full text of a tool output that was stored out of context. Pass the exact " +
    "spill:// locator printed in the `[... full output spilled: spill://<id> ...]` marker of a " +
    "truncated tool result. The retrieved text is subject to the normal output budget (very " +
    "large artifacts are truncated head/tail again).",
  input_schema: {
    type: "object",
    properties: {
      locator: {
        type: "string",
        description: "spill locator, exactly as shown in the spill marker (spill://<id>)",
      },
    },
    required: ["locator"],
  },
  isReadOnly: true,
  spillExempt: true,
  execute(args: SpillReadArgs): ToolResult {
    try {
      return { output: readSpill(args.locator) };
    } catch (e) {
      return err("spill_read: " + String(e));
    }
  },
});