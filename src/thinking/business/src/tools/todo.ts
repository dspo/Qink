// todo_write 工具（M24）：整表替换会话级 todo 清单（跨 turn / resume 持久，latest-wins）。
// 纯状态写入，不产生文件副作用：custom entry（customType:"todo"）落盘；模型可见的清单
// reminder 由 agent loop 在**尾部 meta-user** 注入（本工具不碰 system/tools 前缀，§20）。
// 与 M16-d durable 任务图不同：这是模型自己的规划面，durable 是执行器状态机。
import { defineTool } from "../tools.js";
import type { ToolResult } from "../tools.js";
import { todoSessionPath, validateTodos, writeTodos } from "../todo.js";
import type { TodoItem } from "../todo.js";

interface TodoWriteArgs {
  todos: TodoItem[];
}

function err(message: string): ToolResult {
  return { output: message, isError: true };
}

defineTool({
  name: "todo_write",
  description:
    "Create or replace the session todo list. Pass the FULL list every call (whole-list " +
    "replace; the latest write wins) — never a partial update. Each item has content, status " +
    "(pending | in_progress | completed) and an optional activeForm (short present-continuous " +
    "label). Keep exactly one item in_progress while working and mark items completed as soon " +
    "as they are done. An empty array clears the list.",
  input_schema: {
    type: "object",
    properties: {
      todos: {
        type: "array",
        description: "the complete todo list, in display order",
        items: {
          type: "object",
          properties: {
            content: { type: "string", minLength: 1, description: "task description" },
            status: { type: "string", enum: ["pending", "in_progress", "completed"] },
            activeForm: {
              type: "string",
              description: "present-continuous label shown while in_progress",
            },
          },
          required: ["content", "status"],
        },
      },
    },
    required: ["todos"],
  },
  isReadOnly: false,
  execute(args: TodoWriteArgs): ToolResult {
    const sessionPath = todoSessionPath();
    if (sessionPath === null) return err("todo_write: todo session not configured");
    try {
      const items = validateTodos(args.todos);
      writeTodos(sessionPath, items);
      // P3-H todo 卡：整表随 details 外发（tool_execution_end 载荷 → UI TodoCard
      // latest-wins 渲染）；details 不进模型上下文（tools.ts 契约）。
      return {
        output: "updated todo list (" + items.length + " items)",
        details: { todos: items },
      };
    } catch (e) {
      return err("todo_write: " + String(e instanceof Error ? e.message : e));
    }
  },
});