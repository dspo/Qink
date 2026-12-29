/**
 * piano.todo：会话级待办清单文档（二期 #3）。
 *
 * - 值形状 `{ items: [{ id, content, status, priority? }] }`，version 1；
 *   scope conversation / history latest / fork initial——分叉得一份空白清单
 *   （子会话不继承父会话的待办），语义形状与 piano.meta 同构。
 * - 正文不进系统提示词：模型侧只经 todo_read / todo_write 工具读写
 *   （src/extensions/todo.ts）；宿主/服务面读经本模块导出的令牌 snapshot。
 * - 定义形状由契约钉死（kind "piano.todo"），不得改名。
 */

import { defineDoc } from "@earendil-works/pi-durable";
import type { ConversationDocToken, JsonObject } from "@earendil-works/pi-durable";

/** 单项状态：待办 / 进行中 / 已完成。 */
export type TodoStatus = "pending" | "in_progress" | "completed";

/** 可选优先级。 */
export type TodoPriority = "high" | "medium" | "low";

/**
 * 清单单项。id 由 sidecar 分配或保留（模型给的 id 存在则沿用，见 todo_write）。
 * 刻意用 type alias 而非 interface：对象字面量类型带隐式 index signature，
 * 能满足 durable 令牌/tx.doc 的 `T extends JsonObject` 约束（interface 不行）。
 */
export type TodoItem = {
  id: string;
  content: string;
  status: TodoStatus;
  priority?: TodoPriority;
};

/** piano.todo 的值（type alias，理由同 TodoItem）。 */
export type PianoTodoState = {
  items: TodoItem[];
};

/**
 * piano.todo 文档令牌。与 PianoMetaDoc 同一处理：`defineDoc`/令牌的泛型约束
 * 是 strict JsonObject（接口的可选属性语法与 index signature 不合），以
 * JsonObject 定义、令牌按 PianoTodoState 断言；值形状的守卫收口在读写两侧
 * （工具侧 src/extensions/todo.ts，服务面读 op 集成时同样经此防御）。
 */
export const PianoTodoDoc = defineDoc<JsonObject>({
  kind: "piano.todo",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): JsonObject => ({ items: [] }),
  // 清单小且每次 write 即整单替换，delta 存储已足够，无需 base checkpoint
  // （与 piano.meta 的 checkpointWhen 同判据）。
  checkpointWhen: () => false,
}) as unknown as ConversationDocToken<PianoTodoState>;

/** 读一个文档值里的清单（absent/非数组 → 空数组）。工具与服务面共用。 */
export function todoItemsOf(value: Readonly<PianoTodoState> | undefined): TodoItem[] {
  const items = value?.items;
  return Array.isArray(items) ? [...items] : [];
}
