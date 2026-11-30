/**
 * `todos` 扩展条目（搬自  的 extensions/todos.test.ts）：随包技能经
 * 真实资源装载器加载，六个工具注册并对着条目上下文命名的存储运行，
 * 提示节随每次 `before_agent_start` 上行且字节稳定。不需要活的会话——工具
 * 按 pi 驱动它们的方式直接驱动。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { bundledSkillDir, composeExtensions } from "../registry";
import { assembleServices } from "../runtime";
import { TODO_TOOL_NAMES, TODOS_RULE } from "../todos/tools";
import { readPlan } from "../todos/core";
import { todosExtensionEntry } from "./todos";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

interface FakePi {
  events: Map<string, Array<(...args: unknown[]) => unknown>>;
  tools: Map<string, { name: string; execute: (...args: unknown[]) => Promise<unknown> }>;
}

/** 按 pi 绑定的方式记录 `on` 处理器与 `registerTool` 条目。 */
function fakePi(): FakePi & ExtensionAPI {
  const pi: FakePi = { events: new Map(), tools: new Map() };
  const api = {
    on(event: string, handler: (...args: unknown[]) => unknown) {
      const list = pi.events.get(event) ?? [];
      list.push(handler);
      pi.events.set(event, list);
      return () => {};
    },
    registerTool(tool: { name: string; execute: (...args: unknown[]) => Promise<unknown> }) {
      pi.tools.set(tool.name, tool);
    },
  };
  return Object.assign(api, { events: pi.events, tools: pi.tools }) as FakePi & ExtensionAPI;
}

/** 沙箱状态根：计划落在 `<sandbox>/todos`。 */
function sandboxStateDir(): string {
  const root = mkdtempSync(join(tmpdir(), "zu-todos-ext-"));
  roots.push(root);
  return root;
}

function build(entryStateDir: string, sessionId = "sess-1") {
  const pi = fakePi();
  todosExtensionEntry(sessionId, entryStateDir).factory({ disabled: new Set(), raw: {} })(pi);
  return pi;
}

describe("the todos entry", () => {
  test("随包技能在 bundled skills 基座下", () => {
    const dir = bundledSkillDir("todos");
    expect(existsSync(join(dir, "SKILL.md"))).toBe(true);
    const body = readFileSync(join(dir, "SKILL.md"), "utf8");
    expect(body).toContain("name: todos");
    expect(body.startsWith("---\n")).toBe(true);
  });

  test("条目拥有技能目录，且每次组合都构建工厂", () => {
    const entry = todosExtensionEntry("sess-1", "/home/u/.steer");
    expect(entry.name).toBe("todos");
    expect(entry.skillDirs).toEqual([bundledSkillDir("todos")]);
    expect(typeof entry.factory).toBe("function");
    expect(entry.factory({ disabled: new Set(), raw: {} })).toBeTypeOf("function");
  });

  test("关掉扩展后条目既不贡献工厂也不贡献技能", () => {
    const composed = composeExtensions([todosExtensionEntry("sess-1", "/home/u/.steer")], {
      disabled: new Set(["todos"]),
      raw: {},
    });
    expect(composed.factories).toEqual([]);
    expect(composed.skillDirs).toEqual([]);
  });

  test("工厂注册六个工具与 zu-todos 节", () => {
    const pi = build(sandboxStateDir());
    for (const name of TODO_TOOL_NAMES) {
      expect(pi.tools.has(name)).toBe(true);
    }
    const sections = pi.events.get("before_agent_start") ?? [];
    expect(sections).toHaveLength(1);
    const event = { systemPromptOptions: { sections: {} } };
    (sections[0] as (event: unknown) => void)(event);
    expect((event as { systemPromptOptions: { sections: Record<string, string> } }).systemPromptOptions.sections).toEqual({
      "zu-todos": TODOS_RULE,
    });
  });

  test("节字节稳定：两次调用写出一模一样的文本", () => {
    const pi = build(sandboxStateDir());
    const handler = (pi.events.get("before_agent_start") ?? [])[0] as (event: unknown) => void;
    const first: Record<string, string> = {};
    const second: Record<string, string> = {};
    handler({ systemPromptOptions: { sections: first } });
    handler({ systemPromptOptions: { sections: second } });
    expect(first["zu-todos"]).toBe(second["zu-todos"]);
    expect(TODOS_RULE).not.toMatch(/\$\{/); // 永不插值
  });

  test("工具写的就是宿主通道读的存储", async () => {
    const stateDir = sandboxStateDir();
    const sessionId = "sess-todos";
    const pi = build(stateDir, sessionId);

    const add = pi.tools.get("todo_add")!;
    const added = (await add.execute("tc-1", { title: "  run   the tests " })) as {
      details: { plan: { todos: Array<{ id: string; title: string; status: string }> } };
    };
    expect(added.details.plan.todos[0]).toMatchObject({ title: "run the tests", status: "pending" });
    const id = added.details.plan.todos[0]!.id;

    // 写入在工具再次运行之前就落到派生根下。
    const onDisk = readPlan(sessionId, join(stateDir, "todos"));
    expect(onDisk.todos).toHaveLength(1);

    const update = pi.tools.get("todo_update")!;
    const updated = (await update.execute("tc-2", {
      id,
      status: "done",
      summary: "ran",
      verification: "bun test",
      commitSubject: "test: todos",
    })) as { details: { plan: { todos: Array<{ status: string; summary?: string }> } } };
    expect(updated.details.plan.todos[0]).toMatchObject({ status: "done", summary: "ran" });

    // promote 与 writeGroups 都落到同一个文件。
    const promote = pi.tools.get("todo_promote")!;
    const promoted = (await promote.execute("tc-3", { id })) as {
      details: { plan: { groups: Array<{ title: string; todos: Array<{ id: string }> }> } };
    };
    expect(promoted.details.plan.groups).toHaveLength(1);
    expect(promoted.details.plan.groups[0]!.todos[0]!.id).toBe(id);

    const remove = pi.tools.get("todo_remove")!;
    const removed = (await remove.execute("tc-4", { id })) as {
      details: { plan: { groups: unknown[]; todos: unknown[] } };
    };
    expect(removed.details.plan.groups).toHaveLength(0); // 组随条目一起清空
    expect(removed.details.plan.todos).toHaveLength(0);

    const write = pi.tools.get("todo_write")!;
    const structured = (await write.execute("tc-5", {
      groups: [{ title: "Ship it", todos: [{ title: "Step one" }] }],
    })) as { details: { plan: { groups: Array<{ title: string }> } } };
    expect(structured.details.plan.groups[0]!.title).toBe("Ship it");

    const list = pi.tools.get("todo_list")!;
    const listed = (await list.execute("tc-6", {})) as { details: { plan: { groups: Array<{ title: string }> } } };
    expect(listed.details.plan.groups[0]!.title).toBe("Ship it");
  });

  test("拒绝回原因文案，且不动文件", async () => {
    const stateDir = sandboxStateDir();
    const pi = build(stateDir, "sess-bad");
    const add = pi.tools.get("todo_add")!;
    const result = (await add.execute("tc-1", { title: "Step", group: "g-404" })) as {
      isError?: boolean;
      details: { reason: string };
    };
    expect(result.isError).toBe(true);
    expect(result.details.reason).toBe("unknown-group");
    expect(readPlan("sess-bad", join(stateDir, "todos")).todos).toHaveLength(0);
  });

  test("真实装载器从条目 skillDirs 发现随包技能", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-todos-load-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    const stateDir = join(root, "state");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const entry = todosExtensionEntry("any-session", stateDir);
    const services = await assembleServices({
      id: "any-session",
      cwd,
      agentDir,
      out: () => {},
      log: () => {},
      trusted: true,
      additionalSkillPaths: entry.skillDirs ?? [],
    });
    const skills = services.resourceLoader.getSkills().skills;
    const skill = skills.find((candidate) => candidate.name === "todos");
    expect(skill).toBeDefined();
    // 技能目录来自本 checkout，不是别处捡来的。
    expect(skill!.baseDir).toBe(bundledSkillDir("todos"));
  });
});
