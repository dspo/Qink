// M24 会话级 todo 清单自测：
//   - writeTodos/readTodos round-trip（content/status/activeForm 归一，未知字段丢弃）；
//   - latest-wins（多次整表替换只认最近一次写入）；空清单清空；
//   - 校验：content 非空、status 合法、activeForm 类型；空数组合法；多 in_progress 软约定；
//   - buildTodoReminder 确定性渲染（pending/in_progress/completed 记号）与空清单 → null；
//   - 跨 resume / compaction 存活（从 session latest custom entry 重建）；
//   - todo_write 工具经 dispatch 往返（schema 校验 + 未配置/坏数据错误面，失败不落盘）。
// 经 `harness run tests/todo_selftest.js` 执行（ctest todo）；
// 结果以 {"kind":"selftest","suite":"todo",...} raw JSON 写 stdout。
// 各阶段间 await sleep(0)：切续体重置引擎中断 SLA 时钟（长纯同步段会被熔断）。
import { exit, print, sleep } from "engine:runtime";
import { mkdir, remove } from "engine:fs";
import { read } from "engine:jsonl";
import * as session from "../business/session.js";
import {
  TODO_CUSTOM_TYPE,
  TODO_REMINDER_TAG,
  buildTodoReminder,
  configureTodoSession,
  readTodos,
  todoRevision,
  todoSessionPath,
  validateTodos,
  writeTodos,
} from "../business/todo.js";
import { dispatch } from "../business/tools.js";
import "../business/tools/todo.js"; // todo_write（side-effect 注册）

const dir = "/tmp/tjs-todo-selftest-" + Date.now() + "-" + session.genId();
const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}
function throws(fn, needle) {
  try {
    fn();
    return false;
  } catch (e) {
    const text = String(e instanceof Error ? e.message : e);
    return needle === undefined || text.includes(needle);
  }
}
function entries(path) {
  return read(path).map((line) => JSON.parse(line));
}
function todoEntries(path) {
  return entries(path).filter((e) => e.type === "custom" && e.customType === TODO_CUSTOM_TYPE);
}

async function main() {
  mkdir(dir);
  const id = session.genId();
  const path = dir + "/" + id + ".jsonl";
  session.createSession(path, id, "/tmp/todo-proj");

  // ---- 1. 缺 entry → 空清单 ----
  check("missing_entry_empty", same(readTodos(path), []));
  check("missing_file_empty", same(readTodos(dir + "/no-such.jsonl"), []));

  // ---- 2. round-trip（归一：未知字段丢弃，空 activeForm 省略）----
  const first = [
    { content: "design schema", status: "completed", activeForm: "designing schema" },
    { content: "  implement tool  ", status: "in_progress" },
  ];
  const rev0 = todoRevision();
  writeTodos(path, first);
  check("revision_bumps", todoRevision() > rev0);
  check(
    "roundtrip",
    same(readTodos(path), [
      { content: "design schema", status: "completed", activeForm: "designing schema" },
      { content: "  implement tool  ", status: "in_progress" },
    ]),
  );
  check("entry_custom_type", todoEntries(path).length === 1 &&
    todoEntries(path)[0].data.items.length === 2);
  await sleep(0);

  // ---- 3. latest-wins（整表替换；空清单清空）----
  const second = [
    { content: "write tests", status: "pending" },
    { content: "design schema", status: "completed" },
    { content: "implement tool", status: "in_progress" },
  ];
  writeTodos(path, second);
  check("latest_wins", same(readTodos(path), second));
  check("two_todo_entries", todoEntries(path).length === 2);
  writeTodos(path, []);
  check("empty_clears", same(readTodos(path), []));
  writeTodos(path, second); // 恢复，供后续 resume/工具用例使用
  await sleep(0);

  // ---- 4. 校验：写路径拒绝坏数据且不落盘 ----
  const beforeValidation = todoEntries(path).length;
  const revBeforeBad = todoRevision();
  check("validate_non_array", throws(() => validateTodos("nope"), "array"));
  check("validate_null_item", throws(() => validateTodos([null]), "expected object"));
  check("validate_array_item", throws(() => validateTodos([["x"]]), "expected object"));
  check("validate_empty_content", throws(() => validateTodos([{ content: "", status: "pending" }]), "content"));
  check("validate_blank_content", throws(() => validateTodos([{ content: "   ", status: "pending" }]), "content"));
  check("validate_bad_status", throws(() => validateTodos([{ content: "x", status: "done" }]), "status"));
  check("validate_missing_status", throws(() => validateTodos([{ content: "x" }]), "status"));
  check("validate_bad_active_form", throws(() => validateTodos([
    { content: "x", status: "pending", activeForm: 7 },
  ]), "activeForm"));
  check("write_invalid_throws", throws(() => writeTodos(path, [{ content: "", status: "pending" }])));
  check("rejected_not_persisted", todoEntries(path).length === beforeValidation);
  check("rejected_no_revision_bump", todoRevision() === revBeforeBad);
  check(
    "soft_multiple_in_progress",
    validateTodos([
      { content: "a", status: "in_progress" },
      { content: "b", status: "in_progress" },
    ]).length === 2,
  );
  check("unknown_field_dropped", same(validateTodos([
    { content: "a", status: "pending", bogus: true },
  ]), [{ content: "a", status: "pending" }]));
  await sleep(0);

  // ---- 5. reminder 渲染（确定性 + 状态记号 + 空 → null）----
  check("reminder_empty_null", buildTodoReminder([]) === null);
  const reminder = buildTodoReminder(second);
  check("reminder_role_user", reminder !== null && reminder.role === "user");
  const text = reminder === null ? "" : String(reminder.content);
  check(
    "reminder_body",
    text.includes("<" + TODO_REMINDER_TAG + ">") &&
      text.includes("</" + TODO_REMINDER_TAG + ">") &&
      text.includes("- [ ] write tests") &&
      text.includes("- [x] design schema") &&
      text.includes("- [~] implement tool") &&
      text.includes("todo_write"),
  );
  check("reminder_deterministic", same(reminder, buildTodoReminder(second)));
  await sleep(0);

  // ---- 6. 跨 compaction / resume 存活（latest custom entry 读活跃分支全量）----
  const beforeCompaction = readTodos(path);
  const user1 = session.appendMessage(path, { role: "user", content: "hello" });
  session.appendCompaction(path, {
    summary: "summary before todo persistence check",
    firstKeptEntryId: user1,
    tokensBefore: 1234,
  });
  check("survives_compaction", same(readTodos(path), beforeCompaction));
  await sleep(0);
  // resume：从盘重建上下文后清单仍在（新读取路径不依赖进程内状态）。
  const resumed = session.loadContext(path);
  check("resume_context_loaded", resumed.length >= 1);
  check("survives_resume", same(readTodos(path), beforeCompaction));
  const lastTodo = todoEntries(path).slice(-1)[0];
  check("latest_entry_data", lastTodo !== undefined && same(lastTodo.data.items, beforeCompaction));

  // ---- 7. todo_write 工具（dispatch）----
  check("session_unconfigured", todoSessionPath() === null);
  const unconfigured = await dispatch("todo_write", { todos: [{ content: "x", status: "pending" }] });
  check("unconfigured_error", unconfigured.isError === true &&
    unconfigured.output.includes("not configured"));
  configureTodoSession(path);
  check("session_configured", todoSessionPath() === path);

  const written = await dispatch("todo_write", {
    todos: [
      { content: "ship M24", status: "in_progress", activeForm: "shipping M24" },
      { content: "review", status: "pending" },
    ],
  });
  check("tool_ok", written.isError === false && written.output === "updated todo list (2 items)");
  check("tool_persisted", same(readTodos(path), [
    { content: "ship M24", status: "in_progress", activeForm: "shipping M24" },
    { content: "review", status: "pending" },
  ]));
  // P3-H todo 卡：整表随 details 外发（tool_execution_end 载荷 → UI TodoCard
  // latest-wins 渲染；details 不进模型上下文，tools.ts 契约）。
  const writtenDetails = written.details;
  check("tool_details_whole_list", writtenDetails !== undefined && writtenDetails !== null
    && Array.isArray(writtenDetails.todos) && writtenDetails.todos.length === 2
    && writtenDetails.todos[0].content === "ship M24"
    && writtenDetails.todos[0].status === "in_progress");

  const beforeBadCalls = todoEntries(path).length;
  const badStatus = await dispatch("todo_write", { todos: [{ content: "x", status: "bogus" }] });
  check("tool_schema_rejects_status", badStatus.isError === true &&
    badStatus.output.includes("invalid arguments"));
  const blank = await dispatch("todo_write", { todos: [{ content: "   ", status: "pending" }] });
  check("tool_execute_rejects_blank", blank.isError === true &&
    blank.output.includes("content"));
  check("tool_rejected_not_persisted", todoEntries(path).length === beforeBadCalls);

  const cleared = await dispatch("todo_write", { todos: [] });
  check("tool_clear", cleared.isError === false && cleared.output === "updated todo list (0 items)" &&
    same(readTodos(path), []));
  check("tool_clear_reminder_null", buildTodoReminder(readTodos(path)) === null);

  // 坏 entry 的读路径容错（跳过非法项，绝不抛）。
  session.appendCustomEntry(path, {
    customType: TODO_CUSTOM_TYPE,
    data: { items: [{ content: "ok", status: "pending" }, { content: "", status: "pending" }, "junk"] },
  });
  check("read_skips_bad_items", same(readTodos(path), [{ content: "ok", status: "pending" }]));
  session.appendCustomEntry(path, { customType: TODO_CUSTOM_TYPE, data: { items: "not-an-array" } });
  check("read_bad_shape_empty", same(readTodos(path), []));

  configureTodoSession(null);
  check("session_reset", todoSessionPath() === null);

  await sleep(0);
  remove(dir);
  const ok = failures.length === 0;
  print(JSON.stringify({ kind: "selftest", suite: "todo", ok, failures, ...checks }));
  exit(ok ? 0 : 1);
}

await main();