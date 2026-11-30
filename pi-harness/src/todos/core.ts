/**
 * 会话的 TODO 计划：数据模型、存储，以及工具与宿主通道共用的纯操作（搬自
 *  的 todos/core.ts，语义逐条保留）。
 *
 * 一个 pi 会话一份计划，落在 `<状态根>/todos/<sessionId>.json`；状态根是
 * settings.ts 的 `zuStateDir()`（应用注入 `STEER_STATE_DIR` 时就是隔离目录）。
 * 两层结构：共享的散件道（任务成形前的草稿）与组（一次用户请求的步骤）。
 * 没有优先级，也不持久化组状态——组的状态从条目推导。
 *
 * 存储无缓存：每个操作重新读文件。用户会在回合运行中从面板改计划，模型下次
 * `todo_list` 必须看到用户的改动。写走临时文件再 rename，读者永远看不到半份
 * 计划。
 *
 * 本文件刻意不依赖 pi：`bun test` 不装 harness 也能跑；工具、面板通道与
 * runtime 都从这里取同一套语义。所有变更操作都是全函数：吃一个 `TodoFile`，
 * 回一个可判别结果，坏 id 或空标题是调用方去格式化的值，不是每个调用点都
 * 要 catch 的异常。
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// ── 模型 ────────────────────────────────────────────────────────────

export type TodoStatus = "pending" | "in_progress" | "done";
export type TodoOrigin = "agent" | "user";

export interface Todo {
  /** `t-<base36>`；promote 保留 id，所以一个步骤始终可寻址。 */
  id: string;
  /** 单行：存之前把空白压成单个空格。 */
  title: string;
  status: TodoStatus;
  /** 谁写的条目；面板自己的添加默认 `user`。 */
  origin: TodoOrigin;
  /** 模型的工作细节；面板不改它（v1）。 */
  note?: string;
  /** 完成时写：发生了什么。 */
  summary?: string;
  /** 完成时写：实际跑过的检查。 */
  verification?: string;
  /** 完成时写：这一步产出的可用提交标题。 */
  commitSubject?: string;
}

export interface TodoGroup {
  /** `g-<base36>`。 */
  id: string;
  /** 一次用户请求的结果，永远不是「第 1 步」。 */
  title: string;
  todos: Todo[];
}

export interface TodoFile {
  v: 1;
  /** 散件道：分组前用户与模型共享的草稿。 */
  todos: Todo[];
  groups: TodoGroup[];
}

/** 会话开局的计划（也是文件缺失或损坏时读到的）。 */
export const EMPTY_PLAN: TodoFile = { v: 1, todos: [], groups: [] };

const STATUSES: readonly TodoStatus[] = ["pending", "in_progress", "done"];

/** 会话 id 在这里是路径段；别的一律拒绝。 */
const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]+$/;

/** 存储生成的 id 方案；`todo_write` 也按它认 id。 */
const ID_PATTERN = /^t-[A-Za-z0-9]+$/;
const GROUP_ID_PATTERN = /^g-[A-Za-z0-9]+$/;

// ── 失败 ────────────────────────────────────────────────────────────

/**
 * 一个操作为什么被拒。每个值都同时有工具错误文案与线错误码
 * （`_zu/todos/write` 失败时把原因码当作 error 回），所以客户端与模型在
 * 各处看到同一套词汇。
 */
export type TodoOpReason =
  /** op 信封本身不可读（未知 kind、缺字段）。 */
  | "invalid-op"
  /** 客户端给的 id 不合方案，或与已有 id 撞车。 */
  | "invalid-id"
  | "invalid-status"
  | "unknown-id"
  | "unknown-group"
  /** `todo_promote` 用在一个已属于组的条目上。 */
  | "grouped-step"
  | "empty-title"
  | "title-collision"
  /** `todo_write` 把散件道的草稿列进了组；promote 是唯一入口，
   * 重组不能把草稿夹带进来。 */
  | "loose-item";

export type TodoOpResult =
  | { ok: true; file: TodoFile }
  | { ok: false; reason: TodoOpReason };

/** 每个失败一行英文；工具与线共用。 */
export const TODO_FAILURE_TEXT: Record<TodoOpReason, string> = {
  "invalid-op": "the operation is malformed (unknown kind or missing fields)",
  "invalid-id": "the id does not fit the plan's id scheme or duplicates an existing one",
  "invalid-status": "the status is not one of pending, in_progress, done",
  "unknown-id": "no item carries that id",
  "unknown-group": "no group carries that id",
  "grouped-step": "that item is already a step of a group; only loose drafts can be promoted",
  "empty-title": "the title is empty after collapsing whitespace",
  "title-collision": "a group with that title already exists",
  "loose-item": "that id belongs to the loose lane; use todo_promote to move it into a group",
};

// ── id ──────────────────────────────────────────────────────────────

/** `prefix-<n>` 形态 id 里最大的数字后缀，没有则 0。 */
function maxIdSuffix(ids: Iterable<string>, prefix: string): number {
  let max = 0;
  for (const id of ids) {
    if (!id.startsWith(`${prefix}-`)) continue;
    const suffix = id.slice(prefix.length + 1);
    if (!/^[0-9]+$/.test(suffix)) continue;
    max = Math.max(max, Number.parseInt(suffix, 10));
  }
  return max;
}

/** 文件里全部条目与组的 id。 */
function allIds(file: TodoFile): Set<string> {
  const ids = new Set<string>();
  for (const todo of file.todos) ids.add(todo.id);
  for (const group of file.groups) {
    ids.add(group.id);
    for (const todo of group.todos) ids.add(todo.id);
  }
  return ids;
}

/**
 * 下一个 `prefix-<base36>` id。顺序生成（t-1、t-2、…、t-a）让计划文件保持
 * 可读；扫描从当前最大值继续，客户端已占用的槽位顺延。
 */
function nextId(file: TodoFile, prefix: string): string {
  const taken = allIds(file);
  let n = maxIdSuffix(taken, prefix) + 1;
  let id = `${prefix}-${n.toString(36)}`;
  while (taken.has(id)) {
    n += 1;
    id = `${prefix}-${n.toString(36)}`;
  }
  return id;
}

// ── 路径 ────────────────────────────────────────────────────────────

/**
 * `<状态根>/todos`。状态根由调用方传 settings.ts 的 `zuStateDir()`——应用
 * 注入 `STEER_STATE_DIR` 时，计划就落在那个隔离目录里。测试传自己的根；
 * 生产路径里工具与宿主通道都用同一处派生，不会漂移。
 */
export function todosRoot(stateDir: string): string {
  return join(stateDir, "todos");
}

/** `<root>/<sessionId>.json`；会话 id 不是路径段时抛错。 */
export function planPath(sessionId: string, root: string): string {
  if (!SESSION_ID_PATTERN.test(sessionId)) {
    throw new Error(`invalid session id for a plan path: ${JSON.stringify(sessionId)}`);
  }
  return join(root, `${sessionId}.json`);
}

// ── 存储 ────────────────────────────────────────────────────────────

/** 文件里可能放的一个条目；非字符串字段直接丢掉。 */
function coerceTodo(raw: unknown): Todo | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const title = typeof record.title === "string" ? compress(record.title) : "";
  if (!id || !title) return null;
  const status = STATUSES.includes(record.status as TodoStatus) ? (record.status as TodoStatus) : "pending";
  const origin = record.origin === "user" ? "user" : "agent";
  const todo: Todo = { id, title, status, origin };
  for (const field of ["note", "summary", "verification", "commitSubject"] as const) {
    if (typeof record[field] === "string" && record[field] !== "") todo[field] = record[field] as string;
  }
  return todo;
}

function coerceGroup(raw: unknown): TodoGroup | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as Record<string, unknown>;
  const id = typeof record.id === "string" ? record.id : "";
  const title = typeof record.title === "string" ? compress(record.title) : "";
  if (!id || !title || !Array.isArray(record.todos)) return null;
  const todos: Todo[] = [];
  for (const entry of record.todos) {
    const todo = coerceTodo(entry);
    if (todo) todos.push(todo);
  }
  return { id, title, todos };
}

function coercePlan(raw: unknown): TodoFile {
  if (typeof raw !== "object" || raw === null) return EMPTY_PLAN;
  const record = raw as Record<string, unknown>;
  if (record.v !== 1 || !Array.isArray(record.todos) || !Array.isArray(record.groups)) return EMPTY_PLAN;
  const todos: Todo[] = [];
  for (const entry of record.todos) {
    const todo = coerceTodo(entry);
    if (todo) todos.push(todo);
  }
  const groups: TodoGroup[] = [];
  for (const entry of record.groups) {
    const group = coerceGroup(entry);
    if (group) groups.push(group);
  }
  return { v: 1, todos, groups };
}

/**
 * 读一个会话的计划。文件缺失、不可读或形状不对都读成空计划——坏文件绝不
 * 能把会话拖垮，下一次成功写入会整体替换它。
 */
export function readPlan(sessionId: string, root: string): TodoFile {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(planPath(sessionId, root), "utf8"));
  } catch {
    return EMPTY_PLAN;
  }
  return coercePlan(parsed);
}

/**
 * 写一个会话的计划：建根目录，在目标旁写临时文件，再 rename。rename 是
 * 原子那一步——读者要么看到旧计划，要么看到新计划，绝不会是截断的文件。
 */
export function writePlan(sessionId: string, file: TodoFile, root: string): void {
  const path = planPath(sessionId, root);
  mkdirSync(root, { recursive: true });
  const temp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`, "utf8");
  renameSync(temp, path);
}

// ── 操作 ────────────────────────────────────────────────────────────

/** `\s+` → 一个空格，两端去空白；标题按定义是单行。 */
function compress(title: string): string {
  return title.replace(/\s+/g, " ").trim();
}

function todoById(file: TodoFile, id: string): { todo: Todo; group: TodoGroup | null } | null {
  for (const todo of file.todos) if (todo.id === id) return { todo, group: null };
  for (const group of file.groups) {
    for (const todo of group.todos) if (todo.id === id) return { todo, group };
  }
  return null;
}

/** 组的推导状态：不存储，每次读时现算。 */
export function groupStatus(group: TodoGroup): "pending" | "active" | "done" {
  if (group.todos.length === 0) return "pending";
  if (group.todos.every((todo) => todo.status === "done")) return "done";
  if (group.todos.some((todo) => todo.status === "in_progress")) return "active";
  return "pending";
}

export interface AddTodoInput {
  title: string;
  /** 已有组的 id；不给则进散件道。 */
  group?: string;
  /** 默认 `agent`；面板自己的添加传 `user`。 */
  origin?: TodoOrigin;
}

/** 加一个条目：散件草稿，或某个组的下一步。 */
export function addTodo(file: TodoFile, input: AddTodoInput): TodoOpResult {
  const title = compress(typeof input.title === "string" ? input.title : "");
  if (!title) return { ok: false, reason: "empty-title" };
  const todo: Todo = { id: nextId(file, "t"), title, status: "pending", origin: input.origin ?? "agent" };
  if (input.group !== undefined) {
    const group = file.groups.find((candidate) => candidate.id === input.group);
    if (!group) return { ok: false, reason: "unknown-group" };
    return { ok: true, file: replaceGroup(file, group.id, { ...group, todos: [...group.todos, todo] }) };
  }
  return { ok: true, file: { ...file, todos: [...file.todos, todo] } };
}

export interface UpdateTodoInput {
  id: string;
  status?: TodoStatus;
  note?: string;
  summary?: string;
  verification?: string;
  commitSubject?: string;
}

/**
 * 打补丁改一个条目。计划在散件道与组之间最多只有一个 `in_progress`：
 * 设一个就把另一个降回 pending。离开 `done` 会清掉完成记录，除非同一补丁
 * 重新给出（重开一步意味着旧记录已过期——重新跑会重写）。
 */
export function updateTodo(file: TodoFile, input: UpdateTodoInput): TodoOpResult {
  const found = todoById(file, input.id);
  if (!found) return { ok: false, reason: "unknown-id" };
  if (input.status !== undefined && !STATUSES.includes(input.status)) {
    return { ok: false, reason: "invalid-status" };
  }
  const todo = { ...found.todo };
  const wasDone = todo.status === "done";
  if (input.note !== undefined) {
    if (input.note === "") delete todo.note;
    else todo.note = input.note;
  }
  for (const field of ["summary", "verification", "commitSubject"] as const) {
    const value = input[field];
    if (value === undefined) continue;
    if (value === "") delete todo[field];
    else todo[field] = value;
  }
  if (input.status !== undefined) {
    todo.status = input.status;
    if (wasDone && input.status !== "done") {
      // 重开：完成记录已过期，除非这个补丁重新声明。
      for (const field of ["summary", "verification", "commitSubject"] as const) {
        if (input[field] === undefined) delete todo[field];
      }
    }
  }
  let next = replaceTodo(file, todo.id, todo);
  if (todo.status === "in_progress") {
    next = demoteOtherInProgress(next, todo.id);
  }
  return { ok: true, file: next };
}

/** 把其它所有 `in_progress` 条目降回 `pending`（单车道规则）。 */
function demoteOtherInProgress(file: TodoFile, keepId: string): TodoFile {
  const loose = file.todos.map((todo) =>
    todo.status === "in_progress" && todo.id !== keepId ? { ...todo, status: "pending" as const } : todo,
  );
  const groups = file.groups.map((group) => ({
    ...group,
    todos: group.todos.map((todo) =>
      todo.status === "in_progress" && todo.id !== keepId ? { ...todo, status: "pending" as const } : todo,
    ),
  }));
  return { ...file, todos: loose, groups };
}

function replaceTodo(file: TodoFile, id: string, todo: Todo): TodoFile {
  const loose = file.todos.map((candidate) => (candidate.id === id ? todo : candidate));
  const groups = file.groups.map((group) => {
    if (!group.todos.some((candidate) => candidate.id === id)) return group;
    return { ...group, todos: group.todos.map((candidate) => (candidate.id === id ? todo : candidate)) };
  });
  return { ...file, todos: loose, groups };
}

function replaceGroup(file: TodoFile, id: string, group: TodoGroup): TodoFile {
  return { ...file, groups: file.groups.map((candidate) => (candidate.id === id ? group : candidate)) };
}

/**
 * 从散件道进组的唯一通道：草稿变成以它命名的新组的第一个步骤，保留 id
 * （被 promote 的草稿还是同一个条目，只是有了家）。之后散件道为空没问题；
 * 文件别处也可以有零步骤的组。
 */
export function promoteTodo(file: TodoFile, id: string): TodoOpResult {
  const found = todoById(file, id);
  if (!found) return { ok: false, reason: "unknown-id" };
  if (found.group) return { ok: false, reason: "grouped-step" };
  const todo = found.todo;
  const title = compress(todo.title);
  if (!title) return { ok: false, reason: "empty-title" };
  if (file.groups.some((group) => group.title === title)) return { ok: false, reason: "title-collision" };
  const group: TodoGroup = { id: nextId(file, "g"), title, todos: [todo] };
  return {
    ok: true,
    file: {
      ...file,
      todos: file.todos.filter((candidate) => candidate.id !== id),
      groups: [...file.groups, group],
    },
  };
}

/** 只删一个条目；被它删空的组随之删除。 */
export function removeTodo(file: TodoFile, id: string): TodoOpResult {
  if (!todoById(file, id)) return { ok: false, reason: "unknown-id" };
  const todos = file.todos.filter((candidate) => candidate.id !== id);
  const groups: TodoGroup[] = [];
  for (const group of file.groups) {
    const had = group.todos.some((candidate) => candidate.id === id);
    const remaining = group.todos.filter((candidate) => candidate.id !== id);
    // 只有本次删除真正删空的组才消失；刻意留空的组在别处删除时保留。
    if (had && remaining.length === 0) continue;
    groups.push({ ...group, todos: remaining });
  }
  return { ok: true, file: { ...file, todos, groups } };
}

export interface WriteTodoInput {
  id?: string;
  title: string;
}

export interface WriteGroupInput {
  /** 已有组 id 表示改名该组；不给则新建。 */
  id?: string;
  title: string;
  todos?: WriteTodoInput[];
}

export interface WriteGroupsInput {
  groups: WriteGroupInput[];
}

/**
 * 按给定结构重整组（`todo_write` 的核心）：
 *
 * - 已知组 id 保留条目的状态（输入里的 status 被忽略——模型不能靠重列翻转
 *   步骤）并可以改名；
 * - 未知或缺省组 id 新建组；
 * - 已经在该组里的条目 id 原样保留，位置按输入；来自其它组的条目 id 移入
 *   （组↔组是重整，不是 promote）；
 * - 来自散件道的条目 id 拒绝（`loose-item`）：promote 是唯一车道→组的
 *   通道，散件道也永远不是本工具的目标；
 * - 没见过的条目 id 变成新的 pending 步骤；缺省 id 现造一个；
 * - 输入里缺席的组内条目 id 被删除——列出组里的步骤就是已完成、被取代的
 *   步骤离开计划的方式；
 * - 散件道完全不被触碰：不新建、不移动、不改名、不删除；
 * - 组标题压缩后保持唯一；重复则拒绝整个操作。
 */
export function writeGroups(file: TodoFile, input: WriteGroupsInput): TodoOpResult {
  if (!Array.isArray(input.groups)) return { ok: false, reason: "invalid-op" };
  // 文件的整个 id 宇宙；生成的与客户端给的 id 都必须避开它、也避开彼此，
  // 最终文件才能保持唯一。
  const universe = new Set<string>();
  const itemById = new Map<string, Todo>();
  const looseIds = new Set(file.todos.map((todo) => todo.id));
  const existingGroups = new Map<string, TodoGroup>();
  for (const todo of file.todos) {
    universe.add(todo.id);
    itemById.set(todo.id, todo);
  }
  for (const group of file.groups) {
    universe.add(group.id);
    existingGroups.set(group.id, group);
    for (const todo of group.todos) {
      universe.add(todo.id);
      itemById.set(todo.id, todo);
    }
  }

  const claimed = new Set<string>(); // 输入保留或移动的文件条目 id
  const minted = new Set<string>(); // 本次输入创建的条目 id
  const mintedGroups = new Set<string>();
  const freshId = (prefix: string): string => {
    let id = nextId(file, prefix);
    while (universe.has(id) || claimed.has(id) || minted.has(id) || mintedGroups.has(id)) {
      id = `${prefix}-${(Number.parseInt(id.slice(prefix.length + 1), 36) + 1).toString(36)}`;
    }
    return id;
  };

  const groups: TodoGroup[] = [];
  for (const spec of input.groups) {
    const title = compress(typeof spec.title === "string" ? spec.title : "");
    if (!title) return { ok: false, reason: "empty-title" };

    let groupId: string;
    if (spec.id !== undefined) {
      if (!GROUP_ID_PATTERN.test(spec.id)) return { ok: false, reason: "invalid-id" };
      if (!existingGroups.has(spec.id)) return { ok: false, reason: "unknown-group" };
      if (groups.some((group) => group.id === spec.id)) return { ok: false, reason: "invalid-id" };
      groupId = spec.id;
    } else {
      groupId = freshId("g");
      mintedGroups.add(groupId);
    }

    const steps: Todo[] = [];
    for (const entry of spec.todos ?? []) {
      const stepTitle = compress(typeof entry.title === "string" ? entry.title : "");
      if (!stepTitle) return { ok: false, reason: "empty-title" };
      if (entry.id !== undefined && itemById.has(entry.id)) {
        if (looseIds.has(entry.id)) return { ok: false, reason: "loose-item" };
        if (claimed.has(entry.id)) return { ok: false, reason: "invalid-id" };
        claimed.add(entry.id);
        steps.push(itemById.get(entry.id)!); // 状态、备注、完成记录全部保留
      } else if (entry.id !== undefined) {
        // 组 id 在 `universe` 里但不是条目：绝不把它强转成步骤（那曾把
        // `null` 写进文件、弄坏工具）。
        if (universe.has(entry.id)) return { ok: false, reason: "invalid-id" };
        if (!ID_PATTERN.test(entry.id) || minted.has(entry.id)) return { ok: false, reason: "invalid-id" };
        minted.add(entry.id);
        steps.push({ id: entry.id, title: stepTitle, status: "pending", origin: "agent" });
      } else {
        const id = freshId("t");
        minted.add(id);
        steps.push({ id, title: stepTitle, status: "pending", origin: "agent" });
      }
    }
    groups.push({ id: groupId, title, todos: steps });
  }

  // 组标题在结果文件里保持唯一：输入漏掉的组会被删掉（groups 数组完全按
  // 输入重建），所以下面旧标题只用来抓「陈旧的无 id 替换」。无 id 的组若
  // 与一个仍然存在的组同名则拒绝：模型必须传那个组的 id，不能悄悄替换
  // （并清空）它。
  const finalTitles = new Map<string, string>();
  for (const group of groups) finalTitles.set(group.id, group.title);
  for (const existing of file.groups) {
    if (!finalTitles.has(existing.id)) finalTitles.set(existing.id, existing.title);
  }
  const seenTitles = new Set<string>();
  for (const title of finalTitles.values()) {
    if (seenTitles.has(title)) return { ok: false, reason: "title-collision" };
    seenTitles.add(title);
  }

  // 输入里缺席的组内条目 id 就是没了：groups 完全按输入重建。散件道原样
  // 透传。
  return { ok: true, file: { ...file, groups } };
}

// ── op 派发（`_zu/todos/write` 的信封） ─────────────────────────────

/** 宿主通道唯一接受的 op 信封；工具自己构造调用。 */
export type TodoOp =
  | { kind: "add"; title: string; group?: string; origin?: TodoOrigin }
  | { kind: "update"; id: string; status?: TodoStatus; note?: string; summary?: string; verification?: string; commitSubject?: string }
  | { kind: "promote"; id: string }
  | { kind: "remove"; id: string }
  | { kind: "writeGroups"; groups: WriteGroupInput[] };

/**
 * 对一个会话的文件应用一个 op 并写回。读-操作-写是一个同步过程，所以同进程
 * 里面板编辑与工具调用不会在操作中途交错。
 */
export function applyTodoOp(sessionId: string, root: string, op: unknown): TodoOpResult {
  if (typeof op !== "object" || op === null) return { ok: false, reason: "invalid-op" };
  const record = op as Record<string, unknown>;
  const file = readPlan(sessionId, root);
  let result: TodoOpResult;
  switch (record.kind) {
    case "add":
      result = addTodo(file, {
        title: typeof record.title === "string" ? record.title : "",
        ...(typeof record.group === "string" ? { group: record.group } : {}),
        ...(record.origin === "user" ? { origin: "user" as const } : {}),
      });
      break;
    case "update":
      result = updateTodo(file, {
        id: typeof record.id === "string" ? record.id : "",
        ...(isStatus(record.status) ? { status: record.status } : {}),
        ...(typeof record.note === "string" ? { note: record.note } : {}),
        ...(typeof record.summary === "string" ? { summary: record.summary } : {}),
        ...(typeof record.verification === "string" ? { verification: record.verification } : {}),
        ...(typeof record.commitSubject === "string" ? { commitSubject: record.commitSubject } : {}),
      });
      break;
    case "promote":
      result = promoteTodo(file, typeof record.id === "string" ? record.id : "");
      break;
    case "remove":
      result = removeTodo(file, typeof record.id === "string" ? record.id : "");
      break;
    case "writeGroups":
      result = writeGroups(file, { groups: record.groups as WriteGroupInput[] });
      break;
    default:
      return { ok: false, reason: "invalid-op" };
  }
  if (result.ok) writePlan(sessionId, result.file, root);
  return result;
}

function isStatus(value: unknown): value is TodoStatus {
  return typeof value === "string" && STATUSES.includes(value as TodoStatus);
}

// ── 渲染（工具输出） ────────────────────────────────────────────────

/** 一个条目的紧凑行：`[x] t-3 标题`，方括号里是状态。 */
function renderTodo(todo: Todo, indent: string): string {
  const mark = todo.status === "done" ? "x" : todo.status === "in_progress" ? "~" : " ";
  const suffix =
    todo.status === "done"
      ? todo.verification
        ? ` — verified: ${todo.verification}`
        : ""
      : todo.note
        ? ` — ${todo.note}`
        : "";
  return `${indent}[${mark}] ${todo.id} ${todo.title}${suffix}`;
}

/** 模型读到的计划：先散件草稿，再逐个组。 */
export function formatPlan(file: TodoFile): string {
  const lines: string[] = [];
  if (file.todos.length > 0) {
    lines.push("loose drafts:");
    for (const todo of file.todos) lines.push(renderTodo(todo, "  "));
  }
  for (const group of file.groups) {
    lines.push(`group ${group.id} "${group.title}" — ${groupStatus(group)}`);
    for (const todo of group.todos) lines.push(renderTodo(todo, "  "));
  }
  if (lines.length === 0) return "the plan is empty";
  return lines.join("\n");
}
