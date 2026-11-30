/**
 * 计划模型的不变量（搬自  的 todos/core.test.ts）：单 `in_progress`
 * 规则、done 条目留在列表、writeGroups 的重整、promote 的可判别失败、空白
 * 压缩、宽容的读者、原子写者，以及会话 id 的路径守卫。纯函数跑临时根——
 * 不装 pi、不碰网络。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EMPTY_PLAN,
  addTodo,
  applyTodoOp,
  formatPlan,
  groupStatus,
  planPath,
  promoteTodo,
  readPlan,
  removeTodo,
  todosRoot,
  updateTodo,
  writeGroups,
  writePlan,
  type TodoFile,
} from "./core";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "zu-todos-"));
  roots.push(root);
  return root;
}

const SESSION = "sess-1";

function planWith(overrides: Partial<TodoFile> = {}): TodoFile {
  return { ...EMPTY_PLAN, ...overrides };
}

/** 两个散件草稿、一个两步的组。 */
function samplePlan(): TodoFile {
  return planWith({
    todos: [
      { id: "t-1", title: "Draft the API sketch", status: "pending", origin: "agent" },
      { id: "t-2", title: "Ask about the format", status: "in_progress", origin: "user" },
    ],
    groups: [
      {
        id: "g-1",
        title: "Ship the exporter",
        todos: [
          { id: "t-3", title: "Write the module", status: "done", origin: "agent", summary: "exporter.ts lands", verification: "bun test", commitSubject: "feat: exporter" },
          { id: "t-4", title: "Review with the user", status: "pending", origin: "agent" },
        ],
      },
    ],
  });
}

describe("paths", () => {
  test("todosRoot 在状态根下建 todos", () => {
    expect(todosRoot("/home/u/.steer")).toBe(join("/home/u/.steer", "todos"));
  });

  test("会话 id 不是路径段时被拒", () => {
    expect(() => planPath("../escape", "/tmp")).toThrow();
    expect(() => planPath("a/b", "/tmp")).toThrow();
    expect(() => planPath("", "/tmp")).toThrow();
    expect(planPath("sess-1", "/tmp")).toBe(join("/tmp", "sess-1.json"));
  });
});

describe("the store", () => {
  test("文件缺失读成空计划", () => {
    expect(readPlan(SESSION, tempRoot())).toEqual(EMPTY_PLAN);
  });

  test("损坏或形状不对的文件读成空计划，绝不抛", () => {
    const root = tempRoot();
    for (const body of ["{ not json", "null", "[]", '{"v":2}', '{"v":1,"todos":{}}', '{"todos":[]}']) {
      writeFileSync(planPath(SESSION, root), body, "utf8");
      expect(readPlan(SESSION, root)).toEqual(EMPTY_PLAN);
    }
  });

  test("半个形状的条目被丢掉，其余存活", () => {
    const root = tempRoot();
    writeFileSync(
      planPath(SESSION, root),
      JSON.stringify({
        v: 1,
        todos: [{ id: "t-1", title: "Keep me", status: "pending", origin: "user" }, { id: "t-2", title: "  " }, 42],
        groups: [{ id: "g-1", title: "Group", todos: [null, { id: "t-3", title: "Step", status: "weird", origin: "nobody" }] }],
      }),
      "utf8",
    );
    const plan = readPlan(SESSION, root);
    expect(plan.todos.map((todo) => todo.id)).toEqual(["t-1"]);
    expect(plan.groups).toHaveLength(1);
    expect(plan.groups[0]!.todos).toEqual([{ id: "t-3", title: "Step", status: "pending", origin: "agent" }]);
  });

  test("写后再读是同一份计划，经临时文件与 rename", () => {
    const root = tempRoot();
    const plan = samplePlan();
    writePlan(SESSION, plan, root);
    expect(readPlan(SESSION, root)).toEqual(plan);
    // 计划文件旁没有临时文件残留。
    expect(existsSync(planPath(SESSION, root) + ".tmp-")).toBe(false);
    expect(readFileSync(planPath(SESSION, root), "utf8").endsWith("\n")).toBe(true);
  });

  test("计划文件在 <root>/<sessionId>.json", () => {
    const root = tempRoot();
    writePlan(SESSION, samplePlan(), root);
    expect(existsSync(join(root, "sess-1.json"))).toBe(true);
  });
});

describe("addTodo", () => {
  test("裸标题进散件道，id 由存储生成", () => {
    const result = addTodo(EMPTY_PLAN, { title: "First draft" });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.file.todos).toHaveLength(1);
    expect(result.file.todos[0]).toMatchObject({ title: "First draft", status: "pending", origin: "agent" });
    expect(result.file.todos[0]!.id).toMatch(/^t-[0-9a-z]+$/);
  });

  test("id 从文件最大值继续，base36", () => {
    const file = planWith({
      todos: [{ id: "t-9", title: "Nine", status: "pending", origin: "agent" }],
      groups: [{ id: "g-3", title: "Ship", todos: [{ id: "t-a", title: "Ten", status: "pending", origin: "agent" }] }],
    });
    const result = addTodo(file, { title: "Eleven" });
    if (!result.ok) return;
    expect(result.file.todos.at(-1)!.id).toBe("t-b");
  });

  test("空白压成单个空格并去两端", () => {
    const result = addTodo(EMPTY_PLAN, { title: "  run   the\ttests\nnow  " });
    if (!result.ok) return;
    expect(result.file.todos[0]!.title).toBe("run the tests now");
  });

  test("空标题被拒；组 id 必须存在", () => {
    expect(addTodo(EMPTY_PLAN, { title: "   " })).toMatchObject({ ok: false, reason: "empty-title" });
    expect(addTodo(EMPTY_PLAN, { title: "Step", group: "g-404" })).toMatchObject({ ok: false, reason: "unknown-group" });
  });

  test("加进组只追加到那个组", () => {
    const file = samplePlan();
    const result = addTodo(file, { title: "Polish the README", group: "g-1", origin: "user" });
    if (!result.ok) return;
    expect(result.file.groups[0]!.todos.map((todo) => todo.id)).toEqual(["t-3", "t-4", "t-5"]);
    expect(result.file.todos).toHaveLength(2); // 散件道未动
    expect(result.file.groups[0]!.todos.at(-1)!.origin).toBe("user");
  });
});

describe("updateTodo", () => {
  test("设第二个 in_progress 会降级第一个，跨散件道与组", () => {
    const file = samplePlan(); // t-2 散件是 in_progress
    const result = updateTodo(file, { id: "t-4", status: "in_progress" });
    if (!result.ok) return;
    expect(result.file.todos.find((todo) => todo.id === "t-2")!.status).toBe("pending");
    expect(result.file.groups[0]!.todos.find((todo) => todo.id === "t-4")!.status).toBe("in_progress");
  });

  test("done 条目留在列表；完成字段随补丁落盘", () => {
    const file = samplePlan();
    const result = updateTodo(file, { id: "t-4", status: "done", summary: "reviewed", verification: "nsh check app" });
    if (!result.ok) return;
    const done = result.file.groups[0]!.todos.find((todo) => todo.id === "t-4")!;
    expect(done.status).toBe("done");
    expect(done.summary).toBe("reviewed");
    expect(done.verification).toBe("nsh check app");
    expect(result.file.groups[0]!.todos).toHaveLength(2);
  });

  test("离开 done 清掉完成字段，除非补丁重新声明", () => {
    const file = samplePlan();
    const reopened = updateTodo(file, { id: "t-3", status: "pending" });
    if (!reopened.ok) return;
    const reopenedTodo = reopened.file.groups[0]!.todos.find((todo) => todo.id === "t-3")!;
    expect(reopenedTodo.summary).toBeUndefined();
    expect(reopenedTodo.verification).toBeUndefined();
    expect(reopenedTodo.commitSubject).toBeUndefined();

    const restated = updateTodo(file, { id: "t-3", status: "pending", summary: "still ours" });
    if (!restated.ok) return;
    const restatedTodo = restated.file.groups[0]!.todos.find((todo) => todo.id === "t-3")!;
    expect(restatedTodo.summary).toBe("still ours");
    expect(restatedTodo.verification).toBeUndefined();
  });

  test("空备注清掉它；未知 id 与坏状态被拒", () => {
    const file = planWith({ todos: [{ id: "t-1", title: "A", status: "pending", origin: "agent", note: "old" }] });
    const cleared = updateTodo(file, { id: "t-1", note: "" });
    if (!cleared.ok) return;
    expect(cleared.file.todos[0]!.note).toBeUndefined();

    expect(updateTodo(file, { id: "t-404", status: "done" })).toMatchObject({ ok: false, reason: "unknown-id" });
    expect(updateTodo(file, { id: "t-1", status: "later" as never })).toMatchObject({ ok: false, reason: "invalid-status" });
  });
});

describe("promoteTodo", () => {
  test("散件草稿变成以它命名的组，保留 id", () => {
    const file = samplePlan();
    const result = promoteTodo(file, "t-1");
    if (!result.ok) return;
    expect(result.file.todos.map((todo) => todo.id)).toEqual(["t-2"]); // 只有 t-1 离开散件道
    expect(result.file.groups).toHaveLength(2);
    const group = result.file.groups.at(-1)!;
    expect(group.title).toBe("Draft the API sketch");
    expect(group.todos).toHaveLength(1);
    expect(group.todos[0]!.id).toBe("t-1"); // 同一个条目
    expect(group.todos[0]!.status).toBe("pending");
  });

  test("把草稿提升进已有同名组的计划被拒", () => {
    const file = samplePlan();
    expect(promoteTodo(file, "t-2").ok).toBe(true); // "Ask about the format" 没占用
    const clash = planWith({
      todos: [{ id: "t-5", title: "Ship the exporter", status: "pending", origin: "agent" }],
      groups: [{ id: "g-1", title: "Ship the exporter", todos: [] }],
    });
    expect(promoteTodo(clash, "t-5")).toMatchObject({ ok: false, reason: "title-collision" });
  });

  test("四种失败是可判别的值", () => {
    const file = samplePlan();
    expect(promoteTodo(file, "t-404")).toMatchObject({ ok: false, reason: "unknown-id" });
    expect(promoteTodo(file, "t-3")).toMatchObject({ ok: false, reason: "grouped-step" });
    const blank = planWith({ todos: [{ id: "t-9", title: "  ", status: "pending", origin: "agent" }] });
    expect(promoteTodo(blank, "t-9")).toMatchObject({ ok: false, reason: "empty-title" });
  });
});

describe("removeTodo", () => {
  test("散件条目被删；邻居保留", () => {
    const file = samplePlan();
    const result = removeTodo(file, "t-1");
    if (!result.ok) return;
    expect(result.file.todos.map((todo) => todo.id)).toEqual(["t-2"]);
    expect(result.file.groups).toHaveLength(1);
  });

  test("删掉组的最后一步，组随之删除", () => {
    const file = planWith({
      groups: [
        { id: "g-1", title: "One step only", todos: [{ id: "t-1", title: "The step", status: "pending", origin: "agent" }] },
        { id: "g-2", title: "Stays", todos: [{ id: "t-2", title: "Other", status: "pending", origin: "agent" }] },
      ],
    });
    const result = removeTodo(file, "t-1");
    if (!result.ok) return;
    expect(result.file.groups.map((group) => group.id)).toEqual(["g-2"]);
  });

  test("删别的条目时，刻意留空的组保留", () => {
    const result = removeTodo(
      planWith({
        todos: [{ id: "t-1", title: "Draft", status: "pending", origin: "agent" }],
        groups: [{ id: "g-1", title: "Planning…", todos: [] }],
      }),
      "t-1",
    );
    if (!result.ok) return;
    expect(result.file.todos).toEqual([]);
    expect(result.file.groups).toEqual([{ id: "g-1", title: "Planning…", todos: [] }]);
  });

  test("未知 id 被拒", () => {
    expect(removeTodo(samplePlan(), "t-404")).toMatchObject({ ok: false, reason: "unknown-id" });
  });
});

describe("writeGroups (reconcile)", () => {
  test("列出的 id 保留状态；输入里的状态被忽略", () => {
    const file = samplePlan();
    const result = writeGroups(file, {
      groups: [
        { id: "g-1", title: "Ship the exporter", todos: [{ id: "t-3", title: "ignored" }, { id: "t-4", title: "ignored" }] },
      ],
    });
    if (!result.ok) return;
    const done = result.file.groups[0]!.todos.find((todo) => todo.id === "t-3")!;
    expect(done.status).toBe("done");
    expect(done.title).toBe("Write the module"); // 已知 id 用存下的标题
    expect(done.summary).toBe("exporter.ts lands");
    expect(result.file.todos.map((todo) => todo.id)).toEqual(["t-1", "t-2"]); // 散件道未动
  });

  test("未知 id 变成新的 pending 步骤，缺席的组内 id 被删除", () => {
    const file = samplePlan(); // g-1 持有 t-3、t-4
    const result = writeGroups(file, {
      groups: [
        { id: "g-1", title: "Ship the exporter", todos: [{ id: "t-fresh-9", title: "New step" }] },
      ],
    });
    if (!result.ok) return;
    expect(result.file.groups[0]!.todos).toHaveLength(1);
    expect(result.file.groups[0]!.todos[0]).toMatchObject({ id: "t-fresh-9", title: "New step", status: "pending" });
    // t-3 与 t-4 没列出：离开计划。散件草稿存活。
    expect(result.file.todos).toHaveLength(2);
  });

  test("无 id 的条目现造 id；空组是合法组", () => {
    const file = samplePlan();
    const result = writeGroups(file, {
      groups: [{ id: "g-1", title: "Ship the exporter" }, { title: "Brand new group", todos: [{ title: "Fresh step" }] }],
    });
    if (!result.ok) return;
    expect(result.file.groups).toHaveLength(2);
    expect(result.file.groups[0]!.todos).toEqual([]); // 列出为空，保持为空
    const fresh = result.file.groups[1]!;
    expect(fresh.id).toMatch(/^g-[0-9a-z]+$/);
    expect(fresh.todos[0]!.id).toMatch(/^t-[0-9a-z]+$/);
    expect(fresh.todos[0]!.status).toBe("pending");
  });

  test("条目在组间移动保留状态；散件 id 被拒", () => {
    const file = samplePlan();
    const moved = writeGroups(file, {
      groups: [
        { id: "g-1", title: "Ship the exporter", todos: [{ title: "Only this" }] },
        { title: "Second pass", todos: [{ id: "t-3", title: "ignored" }] },
      ],
    });
    if (!moved.ok) return;
    expect(moved.file.groups[1]!.todos[0]!.id).toBe("t-3");
    expect(moved.file.groups[1]!.todos[0]!.status).toBe("done"); // 移动后状态保留
    expect(moved.file.groups[0]!.todos).toHaveLength(1);

    expect(
      writeGroups(file, { groups: [{ title: "No smuggling", todos: [{ id: "t-1", title: "loose" }] }] }),
    ).toMatchObject({ ok: false, reason: "loose-item" });
  });

  test("改名已有组可行；重复标题与未知组 id 被拒", () => {
    const file = samplePlan();
    const renamed = writeGroups(file, { groups: [{ id: "g-1", title: "Export, shipped", todos: [{ id: "t-3", title: "x" }] }] });
    if (!renamed.ok) return;
    expect(renamed.file.groups[0]!.title).toBe("Export, shipped");

    expect(
      writeGroups(file, { groups: [{ title: "Ship the exporter" }] }),
    ).toMatchObject({ ok: false, reason: "title-collision" });
    expect(
      writeGroups(file, { groups: [{ title: "A" }, { title: "A" }] }),
    ).toMatchObject({ ok: false, reason: "title-collision" });
    expect(
      writeGroups(file, { groups: [{ id: "g-404", title: "Nowhere" }] }),
    ).toMatchObject({ ok: false, reason: "unknown-group" });
    expect(writeGroups(file, { groups: [{ title: "   " }] })).toMatchObject({ ok: false, reason: "empty-title" });
  });

  test("拿组 id 当步骤 id 被拒，且不改文件", () => {
    const file = planWith({
      groups: [{ id: "g-1", title: "Ship", todos: [{ id: "t-1", title: "Draft", status: "pending", origin: "agent" }] }],
    });
    const result = writeGroups(file, {
      groups: [{ id: "g-1", title: "Ship", todos: [{ id: "g-1", title: "Bogus step" }] }],
    });
    expect(result).toMatchObject({ ok: false, reason: "invalid-id" });
    expect(file.groups[0]!.todos.map((todo) => todo.id)).toEqual(["t-1"]);
    expect(formatPlan(file)).toContain("Draft");
  });

  test("同一文件条目不能列两次；生成的 id 保持唯一", () => {
    const file = samplePlan();
    expect(
      writeGroups(file, {
        groups: [
          { title: "A", todos: [{ id: "t-3", title: "x" }] },
          { title: "B", todos: [{ id: "t-3", title: "x" }] },
        ],
      }),
    ).toMatchObject({ ok: false, reason: "invalid-id" });

    const minted = writeGroups(file, { groups: [{ title: "A", todos: [{ title: "one" }, { title: "two" }] }] });
    if (!minted.ok) return;
    const [first, second] = minted.file.groups[0]!.todos;
    expect(first!.id).not.toBe(second!.id);
    expect(minted.file.groups[0]!.id).not.toBe("g-1"); // g-1 没被提到，id 不复用
  });
});

describe("groupStatus", () => {
  test("推导而来，永不存储：空 pending、全 done、有活跃、否则 pending", () => {
    expect(groupStatus({ id: "g-1", title: "t", todos: [] })).toBe("pending");
    expect(groupStatus({ id: "g-1", title: "t", todos: [{ id: "t-1", title: "a", status: "done", origin: "agent" }] })).toBe("done");
    expect(
      groupStatus({
        id: "g-1",
        title: "t",
        todos: [
          { id: "t-1", title: "a", status: "done", origin: "agent" },
          { id: "t-2", title: "b", status: "in_progress", origin: "agent" },
        ],
      }),
    ).toBe("active");
    expect(
      groupStatus({
        id: "g-1",
        title: "t",
        todos: [
          { id: "t-1", title: "a", status: "pending", origin: "agent" },
          { id: "t-2", title: "b", status: "done", origin: "agent" },
        ],
      }),
    ).toBe("pending");
  });
});

describe("applyTodoOp (the wire envelope)", () => {
  test("每种 kind 都对着磁盘文件跑并持久化结果", () => {
    const root = tempRoot();
    expect(applyTodoOp(SESSION, root, { kind: "add", title: "First" })).toMatchObject({ ok: true });
    expect(readPlan(SESSION, root).todos[0]!.title).toBe("First");

    const id = readPlan(SESSION, root).todos[0]!.id;
    expect(applyTodoOp(SESSION, root, { kind: "update", id, status: "done", summary: "s" })).toMatchObject({ ok: true });
    expect(readPlan(SESSION, root).todos[0]!.status).toBe("done");

    expect(applyTodoOp(SESSION, root, { kind: "promote", id })).toMatchObject({ ok: true });
    expect(readPlan(SESSION, root).groups).toHaveLength(1);
    expect(readPlan(SESSION, root).todos).toHaveLength(0);

    expect(applyTodoOp(SESSION, root, { kind: "add", title: "Second", origin: "user" })).toMatchObject({ ok: true });
    const second = readPlan(SESSION, root).todos[0]!;
    expect(second.origin).toBe("user");
    expect(applyTodoOp(SESSION, root, { kind: "remove", id: second.id })).toMatchObject({ ok: true });
    expect(readPlan(SESSION, root).todos).toHaveLength(0);

    expect(
      applyTodoOp(SESSION, root, { kind: "writeGroups", groups: [{ title: "New layout", todos: [{ title: "Step" }] }] }),
    ).toMatchObject({ ok: true });
    expect(readPlan(SESSION, root).groups[0]!.title).toBe("New layout");
  });

  test("畸形 op 是 invalid-op，失败的操作什么都不写", () => {
    const root = tempRoot();
    writePlan(SESSION, samplePlan(), root);
    for (const op of [null, undefined, "add", {}, { kind: "migrate" }, { kind: "writeGroups", groups: "no" }]) {
      expect(applyTodoOp(SESSION, root, op)).toMatchObject({ ok: false, reason: "invalid-op" });
    }
    expect(applyTodoOp(SESSION, root, { kind: "promote", id: "t-404" })).toMatchObject({ ok: false, reason: "unknown-id" });
    expect(readPlan(SESSION, root)).toEqual(samplePlan()); // 失败的操作没碰它
  });
});

describe("formatPlan", () => {
  test("紧凑文本照映文件：先散件草稿，再带状态的组", () => {
    const text = formatPlan(samplePlan());
    expect(text).toContain("loose drafts:");
    expect(text).toContain("[ ] t-1 Draft the API sketch");
    expect(text).toContain("[~] t-2 Ask about the format");
    expect(text).toContain('group g-1 "Ship the exporter" — pending');
    expect(text).toContain("[x] t-3 Write the module — verified: bun test");
    expect(formatPlan(EMPTY_PLAN)).toBe("the plan is empty");
  });
});
