/**
 * 计划引导（搬自  的 todos/steer.test.ts）：每次面板编辑都以备注
 * 到达模型，运行中的一排在落定时唤醒，删除先打断运行中的一轮，用户自己的
 * 停止永远不被唤醒推翻。
 */

import { describe, expect, test } from "bun:test";
import { EMPTY_PLAN, type TodoFile } from "./core";
import { PlanSteer, formatPlanNotes, noteFor, planEditFacts, type PlanSteerPorts } from "./steer";

/** 一个散件草稿加一个 in_progress 步骤的计划。 */
function planWith(overrides: Partial<TodoFile> = {}): TodoFile {
  return { ...EMPTY_PLAN, ...overrides };
}

function fakePorts(initial = { idle: true }): {
  ports: PlanSteerPorts;
  injected: Array<{ text: string; wake: boolean }>;
  aborts(): number;
} {
  const injected: Array<{ text: string; wake: boolean }> = [];
  let aborts = 0;
  const ports: PlanSteerPorts = {
    idle: () => initial.idle,
    abort: async () => {
      aborts += 1;
      initial.idle = true;
    },
    inject: async (text, options) => {
      injected.push({ text, wake: options.wake });
    },
  };
  return { ports, injected, aborts: () => aborts };
}

const SAMPLE = planWith({
  todos: [{ id: "t-1", title: "Draft the sketch", status: "pending", origin: "agent" }],
  groups: [
    { id: "g-1", title: "Ship it", todos: [{ id: "t-2", title: "Write the module", status: "in_progress", origin: "agent" }] },
  ],
});

describe("noteFor", () => {
  test("每种 kind 各有其行；删除带放下指令", () => {
    expect(noteFor({ kind: "add", title: "A" })).toBe(`added "A"`);
    expect(noteFor({ kind: "update", title: "A", status: "done" })).toBe(`marked "A" done`);
    expect(noteFor({ kind: "update", title: "A", status: "pending" })).toBe(`reopened "A" — it needs work again`);
    expect(noteFor({ kind: "promote", title: "A" })).toBe(`promoted "A" into a task group`);
    expect(noteFor({ kind: "remove", title: "A" })).toContain(`removed "A"`);
    expect(noteFor({ kind: "remove", title: "A" })).toContain("do not re-add it");
    expect(noteFor({ kind: "writeGroups" })).toBe("restructured the task groups");
    expect(noteFor({ kind: "migrate" })).toBeNull();
  });

  test("批量备注列出编辑与常驻指令", () => {
    const text = formatPlanNotes([`added "A"`, `removed "B" — it is gone from the plan`]);
    expect(text).toContain("The user just edited the shared TODO plan:");
    expect(text).toContain(`- added "A"`);
    expect(text).toContain("- removed");
    expect(text).toContain("Re-read the plan (todo_list) before you continue.");
  });
});

describe("planEditFacts", () => {
  test("标题按操作前的计划解析", () => {
    const facts = planEditFacts({ kind: "remove", id: "t-2" }, SAMPLE);
    expect(facts).toEqual({ kind: "remove", title: "Write the module" });
    expect(planEditFacts({ kind: "add", title: "New" }, SAMPLE)).toEqual({ kind: "add", title: "New" });
    expect(planEditFacts({ kind: "update", id: "t-1", status: "done" }, SAMPLE)).toEqual({
      kind: "update",
      title: "Draft the sketch",
      status: "done",
    });
    expect(planEditFacts({ kind: "promote", id: "t-404" }, SAMPLE)).toEqual({ kind: "promote" });
    expect(planEditFacts("garbage", EMPTY_PLAN)).toEqual({ kind: "" });
  });
});

describe("PlanSteer", () => {
  test("空闲会话的编辑立刻注入并唤醒模型", async () => {
    const { ports, injected, aborts } = fakePorts();
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "promote", id: "t-1" }, SAMPLE));
    expect(aborts()).toBe(0);
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ wake: true });
    expect(injected[0]!.text).toContain(`promoted "Draft the sketch" into a task group`);
  });

  test("运行中的编辑排队；落定时冲刷", async () => {
    const state = { idle: false };
    const { ports, injected, aborts } = fakePorts(state);
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "add", title: "New" }, SAMPLE));
    expect(injected).toHaveLength(0); // 回合中什么都不发
    expect(aborts()).toBe(0); // 普通编辑不打断
    // 一轮自己落定：备注唤醒模型去适配。
    state.idle = true;
    await steer.flush(true);
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ wake: true, text: expect.stringContaining(`added "New"`) });
  });

  test("排队的备注批量成一条消息，不是一点击数一轮", async () => {
    const state = { idle: false };
    const { ports, injected } = fakePorts(state);
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "add", title: "A" }, SAMPLE));
    await steer.afterEdit(planEditFacts({ kind: "update", id: "t-2", status: "done" }, SAMPLE));
    state.idle = true;
    await steer.flush(true);
    expect(injected).toHaveLength(1);
    expect(injected[0]!.text).toContain(`- added "A"`);
    expect(injected[0]!.text).toContain(`- marked "Write the module" done`);
  });

  test("模型运行时删除先打断这一轮", async () => {
    const state = { idle: false };
    const { ports, injected, aborts } = fakePorts(state);
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "remove", id: "t-2" }, SAMPLE));
    expect(aborts()).toBe(1); // 被删的条目不能被做完
    expect(injected).toHaveLength(1); // abort 后又空闲：备注现在发出
    expect(injected[0]).toMatchObject({ wake: true });
    expect(injected[0]!.text).toContain(`removed "Write the module"`);
    expect(injected[0]!.text).toContain("do not keep working on it");
  });

  test("空闲时删除不打断", async () => {
    const { ports, injected, aborts } = fakePorts();
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "remove", id: "t-1" }, SAMPLE));
    expect(aborts()).toBe(0);
    expect(injected).toHaveLength(1);
  });

  test("用户主动停止时只冲刷排队备注、不唤醒", async () => {
    const state = { idle: false };
    const { ports, injected } = fakePorts(state);
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "add", title: "A" }, SAMPLE));
    state.idle = true;
    await steer.flush(false); // agent_settled { aborted: true }
    expect(injected).toHaveLength(1);
    expect(injected[0]).toMatchObject({ wake: false });
  });

  test("注入失败记日志、不抛", async () => {
    const logged: string[] = [];
    const steer = new PlanSteer({
      idle: () => true,
      abort: async () => {},
      inject: async () => {
        throw new Error("wire down");
      },
      log: (line) => logged.push(line),
    });
    await steer.afterEdit({ kind: "add", title: "A" });
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain("inject failed");
  });

  test("释放会话时丢弃排队的备注", async () => {
    const state = { idle: false };
    const { ports, injected } = fakePorts(state);
    const steer = new PlanSteer(ports);
    await steer.afterEdit(planEditFacts({ kind: "add", title: "A" }, SAMPLE));
    steer.clear();
    state.idle = true;
    await steer.flush(true);
    expect(injected).toHaveLength(0);
  });
});
