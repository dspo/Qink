// 会话级 todo 清单（M24）：模型面向的**规划列表**（todo_write 整表替换），与 M16-d
// durable 任务图（执行器状态机）刻意分离——本模块只承载模型上下文里的清单 + 尾部 reminder。
//
// 持久化：session custom entry（customType:"todo"，data:{items}），latest-wins；读取走
// latestCustomEntry（活跃分支全量扫描，不受 compaction firstKeptEntryId 选择影响），因此
// 清单跨 turn / resume / compaction 存活。
//
// 缓存不变量（§20）：reminder 只作为**尾部 meta-user 消息**注入（buildTodoReminder），
// 绝不进 system/tools 前缀；同一清单内容恒得同一 reminder 字节（确定性），agent 据此
// 去重，已提交前缀永不 churn。
import { appendCustomEntry, latestCustomEntry } from "./session.js";
import type { ChatMessage } from "./session.js";

export type TodoStatus = "pending" | "in_progress" | "completed";

export interface TodoItem {
  content: string;
  status: TodoStatus;
  /** 进行中时的 UI 展示文案（可选；reminder 渲染不使用，保持清单紧凑）。 */
  activeForm?: string;
}

/** custom entry 的 customType（跨模块/测试共用，避免字面量漂移）。 */
export const TODO_CUSTOM_TYPE = "todo";
/** reminder 包装标签（确定性；测试可用同一常量断言）。 */
export const TODO_REMINDER_TAG = "todo-list";

// 模块级会话路径（每模块单例）：agent.js 启动时 configureTodoSession(spath) 一次；
// todo_write 工具在 execute 时读取（工具注册是 side-effect，早于配置，故不能捕获值）。
let configuredSessionPath: string | null = null;

/** 配置 todo_write 的持久化目标会话；null = 复位（测试/宿主多会话切换）。 */
export function configureTodoSession(sessionPath: string | null): void {
  configuredSessionPath = sessionPath;
}

/** 当前配置的会话路径（未配置 → null；工具据此给出错误面而非静默写错文件）。 */
export function todoSessionPath(): string | null {
  return configuredSessionPath;
}

function isTodoStatus(value: unknown): value is TodoStatus {
  return value === "pending" || value === "in_progress" || value === "completed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * 严格校验并归一 todo 列表（写路径）：content 必须为非空白字符串、status 必须合法、
 * activeForm 若出现必须为字符串。未知字段丢弃（只持久化契约字段，保持 entry 形状稳定）。
 * 「至多一个 in_progress」是软约定，不在此硬拒——模型阶段性汇报可能短暂多一个。
 */
export function validateTodos(raw: unknown): TodoItem[] {
  if (!Array.isArray(raw)) throw new Error("todos must be an array");
  const out: TodoItem[] = [];
  for (let i = 0; i < raw.length; i++) {
    const where = "todos[" + i + "]";
    const value: unknown = raw[i];
    if (!isRecord(value)) throw new Error(where + ": expected object");
    const content = value.content;
    if (typeof content !== "string" || content.trim() === "") {
      throw new Error(where + ".content: non-empty string required");
    }
    const status = value.status;
    if (!isTodoStatus(status)) {
      throw new Error(where + ".status: expected pending | in_progress | completed");
    }
    const item: TodoItem = { content, status };
    const activeForm = value.activeForm;
    if (activeForm !== undefined) {
      if (typeof activeForm !== "string") {
        throw new Error(where + ".activeForm: string required");
      }
      if (activeForm !== "") item.activeForm = activeForm;
    }
    out.push(item);
  }
  return out;
}

// todo_write 成功写入的进程内版本号：agent loop 据此门控每 turn 的磁盘读（清单未变时
// 复用 run 启动时的内存快照，避免长会话每 turn 全量解析 JSONL）。跨进程变化以 run 启动
// 时的 readTodos 为准。
let revision = 0;

/** 最近一次成功 writeTodos 的版本号（单调递增；仅进程内有效）。 */
export function todoRevision(): number {
  return revision;
}

/**
 * 整表替换并持久化（latest-wins）。校验失败抛错且**不落盘**（无部分写入）。
 * 空数组合法（显式清空清单；reminder 随之消失）。
 */
export function writeTodos(sessionPath: string, items: TodoItem[]): void {
  const normalized = validateTodos(items);
  appendCustomEntry(sessionPath, {
    customType: TODO_CUSTOM_TYPE,
    data: { items: normalized },
  });
  revision++;
}

/**
 * 读取最新清单（resume/compaction 后同一路径仍得最近一次写入）。缺 entry / 数据损坏 →
 * 尽力而为：跳过非法项；整体不可用 → []（状态读路径绝不因坏数据打断会话）。
 */
export function readTodos(sessionPath: string): TodoItem[] {
  const entry = latestCustomEntry(sessionPath, TODO_CUSTOM_TYPE);
  if (entry === null || !isRecord(entry.data)) return [];
  const raw = entry.data.items;
  if (!Array.isArray(raw)) return [];
  const out: TodoItem[] = [];
  for (const value of raw as unknown[]) {
    if (!isRecord(value)) continue;
    const content = value.content;
    const status = value.status;
    if (typeof content !== "string" || content.trim() === "" || !isTodoStatus(status)) continue;
    const item: TodoItem = { content, status };
    if (typeof value.activeForm === "string" && value.activeForm !== "") {
      item.activeForm = value.activeForm;
    }
    out.push(item);
  }
  return out;
}

// 清单渲染的 checkbox 记号：pending / in_progress / completed。
const STATUS_MARK: Record<TodoStatus, string> = {
  pending: "[ ]",
  in_progress: "[~]",
  completed: "[x]",
};

/**
 * 清单 → 尾部 meta-user reminder（模型可见）。空清单 → null（不注入空壳，避免无意义
 * 的逐 turn 尾部噪音）。渲染确定性：同一 items 恒得同一 content 字节（agent 以此去重）。
 */
export function buildTodoReminder(items: readonly TodoItem[]): ChatMessage | null {
  if (items.length === 0) return null;
  const lines: string[] = [
    "<" + TODO_REMINDER_TAG + ">",
    "Current todo list (keep it up to date with todo_write):",
  ];
  for (const item of items) lines.push("- " + STATUS_MARK[item.status] + " " + item.content);
  lines.push("</" + TODO_REMINDER_TAG + ">");
  return { role: "user", content: lines.join("\n") };
}