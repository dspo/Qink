/**
 * todo 扩展（二期 #3）：会话级待办文档 + 读写工具，正文不进系统提示词
 * （无 section；宿主侧只经 PianoTodoDoc snapshot 读，见 src/todo/doc.ts）。
 *
 * - `todo_read`：读回当前清单（文本渲染：`- [x]`/`- [~]`/`- [ ]` 行，带序号
 *   与状态统计）。
 * - `todo_write({ items })`：整单替换，模型自管状态（同 Claude Code
 *   TodoWrite 语义）：接到多步任务先建清单，完成一项/计划变化时整单回写，
 *   一次只保一个 in_progress。id 由 sidecar 保留/分配：模型给的 id 沿用；
 *   未给的按 content 复用清单里既有的 id（两次 write 间稳定），否则生成新 id。
 */

import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import type { Extension, ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Context } from "@earendil-works/chord/context";
import { PianoTodoDoc, todoItemsOf } from "../todo/doc";
import type { TodoItem, TodoPriority, TodoStatus } from "../todo/doc";

// ── 参数 schema（JSON Schema 字面量；工具入参校验由 durable 侧统一做，
//    execute 内只做 JsonObject 边界的窄化守卫）──────────────────────────────

const TODO_ITEM_SCHEMA = {
  type: "object",
  properties: {
    id: {
      type: "string",
      description:
        "Optional stable id. Omit it: the tool keeps ids stable for unchanged content across writes.",
    },
    content: { type: "string", description: "The task, one imperative sentence." },
    status: {
      type: "string",
      enum: ["pending", "in_progress", "completed"],
      description: "pending (default), in_progress, or completed. Keep exactly one item in_progress.",
    },
    priority: { type: "string", enum: ["high", "medium", "low"], description: "Optional priority." },
  },
  required: ["content"],
};

const TODO_WRITE_SCHEMA = {
  type: "object",
  properties: {
    items: {
      type: "array",
      items: TODO_ITEM_SCHEMA,
      description: "The FULL todo list. It replaces the previous list entirely.",
    },
  },
  required: ["items"],
};

/** todo_write 的 structuredOutput（回写后的清单，给程序面调用者）。 */
const TODO_STRUCTURED_SCHEMA = {
  type: "object",
  properties: { items: { type: "array", items: TODO_ITEM_SCHEMA } },
  required: ["items"],
};

// ── 入参窄化（schema 已校验后的边界守卫，防御性，绝不抛）───────────────────

/** todo_write 的单项入参（id/status/priority 可缺省）。 */
interface WriteItemInput {
  id?: string;
  content: string;
  status?: TodoStatus;
  priority?: TodoPriority;
}

const TODO_STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "completed"];
const TODO_PRIORITIES: readonly TodoPriority[] = ["high", "medium", "low"];

/** 把已过 schema 校验的入参窄化为 WriteItemInput[]；不合法返回错误文案。 */
function parseWriteItems(args: unknown): { ok: true; items: WriteItemInput[] } | { ok: false; message: string } {
  if (typeof args !== "object" || args === null) {
    return { ok: false, message: 'todo_write requires { "items": [...] }.' };
  }
  const raw = (args as { items?: unknown }).items;
  if (!Array.isArray(raw)) return { ok: false, message: '"items" must be an array.' };
  const items: WriteItemInput[] = [];
  for (const entry of raw) {
    if (typeof entry !== "object" || entry === null) {
      return { ok: false, message: 'Every item must be an object with a "content" string.' };
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.content !== "string") {
      return { ok: false, message: 'Every item must have a "content" string.' };
    }
    const status = record.status;
    if (status !== undefined && !TODO_STATUSES.includes(status as TodoStatus)) {
      return { ok: false, message: '"status" must be pending, in_progress or completed.' };
    }
    const priority = record.priority;
    if (priority !== undefined && !TODO_PRIORITIES.includes(priority as TodoPriority)) {
      return { ok: false, message: '"priority" must be high, medium or low.' };
    }
    items.push({
      ...(typeof record.id === "string" && record.id !== "" ? { id: record.id } : {}),
      content: record.content,
      ...(status !== undefined ? { status: status as TodoStatus } : {}),
      ...(priority !== undefined ? { priority: priority as TodoPriority } : {}),
    });
  }
  return { ok: true, items };
}

// ── id 分配（保留 / 按 content 复用 / 生成）─────────────────────────────────

/** 从 content 生成可读 id（非 ASCII 内容回落 "item"），加后缀去重。 */
function freshId(content: string, taken: ReadonlySet<string>): string {
  const base =
    content
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "item";
  let id = base;
  let counter = 2;
  while (taken.has(id)) {
    id = `${base}-${counter}`;
    counter += 1;
  }
  return id;
}

/**
 * 整单替换的 id 分配：模型给的 id 沿用（撞车时换新生成的）；未给 id 的项按
 * content 复用旧清单里尚未被本轮占用的 id，否则生成新 id。顺序按本轮入参。
 */
function assignIds(current: readonly TodoItem[], incoming: readonly WriteItemInput[]): TodoItem[] {
  const reusable = new Map<string, string[]>();
  for (const item of current) {
    const list = reusable.get(item.content) ?? [];
    if (!list.includes(item.id)) list.push(item.id);
    reusable.set(item.content, list);
  }
  const taken = new Set<string>();
  return incoming.map((input) => {
    let id = input.id ?? reusable.get(input.content)?.find((candidate) => !taken.has(candidate)) ?? freshId(input.content, taken);
    if (taken.has(id)) id = freshId(input.content, taken);
    taken.add(id);
    const item: TodoItem = {
      id,
      content: input.content,
      status: input.status ?? "pending",
      ...(input.priority !== undefined ? { priority: input.priority } : {}),
    };
    return item;
  });
}

// ── 写入与渲染 ────────────────────────────────────────────────────────────────

/** 在一个提交里整单替换当前会话的清单，返回落盘后的清单。 */
async function writeItems(
  api: ToolExecutionApi,
  context: Context,
  incoming: readonly WriteItemInput[],
): Promise<TodoItem[]> {
  return api.commit(async (tx) => {
    const draft = await tx.doc(PianoTodoDoc, api.conversationId);
    const current = todoItemsOf(draft);
    const items = assignIds(current, incoming);
    draft.items = items;
    return items;
  }, context);
}

/** 状态符号：completed → x，in_progress → ~，pending → 空格。 */
function statusMark(status: TodoStatus): string {
  return status === "completed" ? "x" : status === "in_progress" ? "~" : " ";
}

/**
 * 渲染文本清单：每行 `- [x] 序号. 内容`（in_progress 用 `- [~]`、pending 用
 * `- [ ]`），尾行状态统计。工具回显与服务面展示共用同一格式。
 */
export function renderTodoList(items: readonly TodoItem[]): string {
  if (items.length === 0) return "The todo list is empty.";
  const lines = items.map((item, index) => `- [${statusMark(item.status)}] ${index + 1}. ${item.content}`);
  const completed = items.filter((item) => item.status === "completed").length;
  const inProgress = items.filter((item) => item.status === "in_progress").length;
  lines.push(`${completed}/${items.length} completed, ${inProgress} in progress, ${items.length - completed - inProgress} pending.`);
  return lines.join("\n");
}

// ── 工具 ─────────────────────────────────────────────────────────────────────

const todoReadTool = defineTool({
  name: "todo_read",
  description: "Read the conversation's current todo list: items with ids, statuses and optional priorities.",
  parameters: { type: "object", properties: {} },
  execute: async (_args, api, context) => {
    const value = await api.snapshot(PianoTodoDoc, api.conversationId, context);
    return { output: [{ type: "text", text: renderTodoList(todoItemsOf(value)) }] };
  },
});

const todoWriteTool = defineTool({
  name: "todo_write",
  description:
    "Create and keep the conversation's todo list current. When a task involves multiple steps, write the " +
    "list first, then rewrite it after finishing an item or when the plan changes. The list REPLACES the " +
    "previous one entirely: always send every item in display order. Keep exactly one item in_progress at " +
    "a time; mark items completed as soon as they are done. Ids are handled for you: omit them and the " +
    "tool keeps ids stable for unchanged content across writes, or pass your own id to pin one. The result " +
    "echoes the saved list.",
  parameters: TODO_WRITE_SCHEMA,
  structuredOutputSchema: TODO_STRUCTURED_SCHEMA,
  execute: async (args, api, context) => {
    const parsed = parseWriteItems(args);
    if (!parsed.ok) return { isError: true, output: [{ type: "text", text: parsed.message }] };
    const items = await writeItems(api, context, parsed.items);
    return {
      output: [{ type: "text", text: renderTodoList(items) }],
      structuredOutput: { items },
    };
  },
});

/**
 * todo 扩展：只挂两个工具，不加 section——清单正文只存在文档里，模型经
 * 工具读写，不进系统提示词。
 */
export function createTodoExtension(): Extension {
  return defineExtension({ name: "piano-todo", tools: [todoReadTool, todoWriteTool] });
}
