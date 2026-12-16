/**
 * runtime 级的计划面板接线：`_zu/todos/list|write` 命令、面板编辑的反向
 * 引导（注释注入、运行中删除先 abort、落定时冲刷），以及扩展开关的两种
 * 形态——启用时工具与技能随会话装载，关掉后工具不在但通道仍可编辑。
 *
 * 前半段用假 session（照 runtime.test.ts 的模式）；最后两条走真实 attach
 * （临时 agent 目录与 cwd，不碰真实 ~/.pi）。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { bundledSkillDir } from "./registry";
import { PiSessionRuntime, planNoteInjector, type TodosSurface } from "./runtime";
import {
  SubagentManager,
  type SubagentCaptain,
  type SubagentHost,
  type SubagentRunner,
} from "./subagents";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";
import { EMPTY_PLAN, applyTodoOp, readPlan, todosRoot } from "./todos/core";
import { PLAN_NOTE_TYPE, PlanSteer } from "./todos/steer";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** 假 session：空闲可切换、abort 记录次数并回到空闲、自定义消息照抄。 */
class FakePlanSession {
  idle = true;
  aborts = 0;
  readonly messages: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];
  private listener: ((event: unknown) => void) | null = null;

  subscribe(listener: (event: unknown) => void): () => void {
    this.listener = listener;
    return () => {
      this.listener = null;
    };
  }

  emit(event: unknown): void {
    this.listener?.(event);
  }

  dispose(): void {}

  get isIdle(): boolean {
    return this.idle;
  }

  async abort(): Promise<void> {
    this.aborts += 1;
    this.idle = true;
  }

  async sendCustomMessage(message: Record<string, unknown>, options?: Record<string, unknown>): Promise<void> {
    this.messages.push({ message, options });
  }
}

function optionsOf(id: string, emitted: string[], agentDir?: string) {
  return {
    id,
    cwd: "/tmp",
    out: (line: string) => emitted.push(line),
    log: () => {},
    ...(agentDir ? { agentDir } : {}),
  };
}

/** 计划面板的会话面：存储根 + 真实引导端口（注入走 planNoteInjector）。 */
function surfaceOf(session: FakePlanSession, stateDir: string, enabled = true): TodosSurface {
  return {
    stateDir,
    enabled,
    steer: new PlanSteer({
      idle: () => session.isIdle,
      abort: () => session.abort(),
      inject: planNoteInjector(session as unknown as Pick<AgentSession, "sendCustomMessage">),
      log: () => {},
    }),
  };
}

function makeRuntime(session: FakePlanSession, id: string, stateDir: string, enabled = true) {
  const emitted: string[] = [];
  const runtime = PiSessionRuntime.fromSession(
    session as unknown as AgentSession,
    optionsOf(id, emitted),
    undefined,
    undefined,
    surfaceOf(session, stateDir, enabled),
  );
  return { runtime, emitted };
}

function replyOf(line: string | undefined): Record<string, unknown> {
  if (!line) throw new Error("no reply line");
  return JSON.parse(line) as Record<string, unknown>;
}

function responseFor(emitted: string[], command: string): Record<string, unknown> {
  const line = emitted.find((candidate) => {
    try {
      const parsed = JSON.parse(candidate) as { type?: string; command?: string };
      return parsed.type === "response" && parsed.command === command;
    } catch {
      return false;
    }
  });
  return replyOf(line);
}

describe("_zu/todos 命令", () => {
  test("list 回 enabled 与空计划", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const { runtime, emitted } = makeRuntime(new FakePlanSession(), "plan-list", stateDir);
    runtime.handleLetter('{"id":"1","type":"_zu/todos/list"}');
    await settle();
    expect(replyOf(emitted[0])).toEqual({
      id: "1",
      type: "response",
      command: "_zu/todos/list",
      success: true,
      data: { enabled: true, plan: EMPTY_PLAN },
    });
    runtime.dispose();
  });

  test("write 落盘并把用户编辑作为 zu.plan.note 注入、唤醒模型", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const session = new FakePlanSession();
    const { runtime, emitted } = makeRuntime(session, "plan-write", stateDir);

    runtime.handleLetter('{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Fix the parser"}}');
    await settle();

    const reply = replyOf(emitted[0]);
    expect(reply).toMatchObject({ id: "1", command: "_zu/todos/write", success: true });
    const plan = (reply.data as { plan: { todos: Array<{ id: string; title: string; origin: string }> } }).plan;
    expect(plan.todos[0]).toMatchObject({ title: "Fix the parser", origin: "agent" });
    // 面板编辑的 origin 由面板传 user；命令不替它决定。
    const onDisk = readPlan("plan-write", todosRoot(stateDir));
    expect(onDisk.todos).toHaveLength(1);

    expect(session.messages).toHaveLength(1);
    const { message, options } = session.messages[0]!;
    expect(message.customType).toBe(PLAN_NOTE_TYPE);
    expect(message.display).toBe(true);
    const text = (message.content as Array<{ type: string; text: string }>)[0]!.text;
    expect(text).toContain("The user just edited the shared TODO plan:");
    expect(text).toContain(`- added "Fix the parser"`);
    expect(options).toEqual({ triggerTurn: true });

    // 下一次 list 看到同一份计划。
    runtime.handleLetter('{"id":"2","type":"_zu/todos/list"}');
    await settle();
    const listed = responseFor(emitted, "_zu/todos/list").data as { plan: { todos: unknown[] } };
    expect(listed.plan.todos).toHaveLength(1);
    runtime.dispose();
  });

  test("运行中删除先 abort，再把「别加回来别继续做」的备注发出", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const root = todosRoot(stateDir);
    applyTodoOp("plan-remove", root, { kind: "add", title: "Write the module" });
    const id = readPlan("plan-remove", root).todos[0]!.id;

    const session = new FakePlanSession();
    session.idle = false;
    const { runtime, emitted } = makeRuntime(session, "plan-remove", stateDir);

    runtime.handleLetter(`{"id":"1","type":"_zu/todos/write","op":{"kind":"remove","id":"${id}"}}`);
    await settle();

    expect(replyOf(emitted[0])).toMatchObject({ command: "_zu/todos/write", success: true });
    expect(session.aborts).toBe(1); // 被删的条目不能被做完
    // abort 后会话空闲，备注立刻发出并唤醒。
    expect(session.messages).toHaveLength(1);
    const text = (session.messages[0]!.message.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain(`removed "Write the module"`);
    expect(text).toContain("do not re-add it");
    expect(text).toContain("do not keep working on it");
    expect(session.messages[0]!.options).toEqual({ triggerTurn: true });
    runtime.dispose();
  });

  test("运行中的普通编辑排队，agent_settled 时冲刷并唤醒", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const session = new FakePlanSession();
    session.idle = false;
    const { runtime } = makeRuntime(session, "plan-settle", stateDir);

    runtime.handleLetter('{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Queued"}}');
    await settle();
    expect(session.messages).toHaveLength(0); // 回合中不发

    session.idle = true;
    session.emit({ type: "agent_settled", aborted: false });
    await settle();
    expect(session.messages).toHaveLength(1);
    expect(session.messages[0]!.options).toEqual({ triggerTurn: true });
    const text = (session.messages[0]!.message.content as Array<{ text: string }>)[0]!.text;
    expect(text).toContain(`- added "Queued"`);
    runtime.dispose();
  });

  test("用户自己 abort 的落定只冲刷不唤醒", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const session = new FakePlanSession();
    session.idle = false;
    const { runtime } = makeRuntime(session, "plan-aborted", stateDir);

    runtime.handleLetter('{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Stopped"}}');
    await settle();
    session.idle = true;
    session.emit({ type: "agent_settled", aborted: true });
    await settle();
    expect(session.messages).toHaveLength(1);
    expect(session.messages[0]!.options).toEqual({ triggerTurn: false });
    runtime.dispose();
  });

  test("失败的 op 回原因码，不注入任何备注", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const session = new FakePlanSession();
    const { runtime, emitted } = makeRuntime(session, "plan-bad", stateDir);

    runtime.handleLetter('{"id":"1","type":"_zu/todos/write","op":{"kind":"promote","id":"t-404"}}');
    await settle();
    expect(replyOf(emitted[0])).toMatchObject({
      command: "_zu/todos/write",
      success: false,
      error: "unknown-id",
    });

    runtime.handleLetter('{"id":"2","type":"_zu/todos/write"}');
    await settle();
    expect(replyOf(emitted[1])).toMatchObject({ success: false, error: "invalid-op" });
    expect(session.messages).toHaveLength(0);
    expect(readPlan("plan-bad", todosRoot(stateDir))).toEqual(EMPTY_PLAN);
    runtime.dispose();
  });

  test("关掉扩展后写仍落盘但不引导（没有 todo_list 可重读）", async () => {
    const stateDir = tempDir("zu-todos-rt-");
    const session = new FakePlanSession();
    const { runtime, emitted } = makeRuntime(session, "plan-off", stateDir, false);

    runtime.handleLetter('{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Still editable"}}');
    await settle();
    expect(replyOf(emitted[0])).toMatchObject({ success: true });
    expect(session.messages).toHaveLength(0); // 不唤醒、不注入
    expect(readPlan("plan-off", todosRoot(stateDir)).todos).toHaveLength(1);

    runtime.handleLetter('{"id":"2","type":"_zu/todos/list"}');
    await settle();
    expect((responseFor(emitted, "_zu/todos/list").data as { enabled: boolean }).enabled).toBe(false);
    runtime.dispose();
  });
});

/**
 * runId 定向的计划写入（`_zu/todos/write` 带 runId）：面板往一个在飞子代理
 * 的计划里追加。runtime 只解析线形状；活检/世代比对/只收 add/写文件/steer
 * 子会话都在管理器（appendToRunPlan）。runtime 要同时挂 todos 与 subagents
 * 两个面——captain 路径的 steer 走会话自己的面，runId 路径的 steer 走子会话。
 */
describe("runId 定向的计划写入", () => {
  /** 收信的假子会话：inject 的落点（真后端是 sendUserMessage({deliverAs:"steer"})）。 */
  class FakeChildSession {
    injected: Array<{ message: string; options?: Record<string, unknown> }> = [];

    async sendUserMessage(message: string, options?: Record<string, unknown>) {
      this.injected.push({ message, options });
      return true;
    }

    async abort(): Promise<void> {}

    dispose(): void {}

    state = { messages: [] };
  }

  /**
   * 建一个挂在给定状态根上的管理器：runner 给每个运行 attach 一个假子会话并
   * 卡住，由测试放行。host.stateDir 显式给 stateDir——run 的计划文件与
   * captain 同一根，按 runId 键控。
   */
  function planRunManager(stateDir: string) {
    const releases: Array<() => void> = [];
    const children: FakeChildSession[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        const child = new FakeChildSession();
        children.push(child);
        input.attach(child as unknown as AgentSession);
        await new Promise<void>((resolve) => releases.push(resolve));
        return { output: `done ${input.task}`, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
      },
    };
    const host: SubagentHost = {
      agentDir: join(stateDir, "agent"),
      stateDir,
      log: () => {},
      captainFor: (id): SubagentCaptain => ({
        id,
        path: join(stateDir, "captain.jsonl"),
        cwd: stateDir,
        session: new FakePlanSession() as unknown as AgentSession,
      }),
      settledRuns: () => [],
      saveSettled: () => {},
      appendCaptainNote: () => {},
      projectTrusted: () => true,
    };
    return { manager: new SubagentManager(host, runner), releases, children };
  }

  /** runtime 同时挂计划面与子代理面：captain 的 steer 与 run 的写共用这套夹具。 */
  function makeRuntimeWithSubagents(
    session: FakePlanSession,
    id: string,
    stateDir: string,
    manager: SubagentManager,
  ) {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      session as unknown as AgentSession,
      optionsOf(id, emitted),
      undefined,
      undefined,
      surfaceOf(session, stateDir, true),
      { manager },
    );
    return { runtime, emitted };
  }

  test("running 的运行：计划落盘、子会话收到 steer、应答计划现状；带对世代受理", async () => {
    const stateDir = tempDir("zu-todos-run-");
    const session = new FakePlanSession();
    const { manager, releases, children } = planRunManager(stateDir);
    const { runtime, emitted } = makeRuntimeWithSubagents(session, "cap-run", stateDir, manager);
    const run = manager.spawn("cap-run", "scout", "research");
    await settle(); // pump 同步置 running，runner 已 attach 子会话

    runtime.handleLetter(
      `{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Child step","origin":"user"},"runId":"${run.runId}","execution":"${run.execution}"}`,
    );
    await settle();

    const reply = replyOf(emitted[0]);
    expect(reply).toMatchObject({ id: "1", command: "_zu/todos/write", success: true });
    const plan = (reply.data as { plan: { todos: Array<{ title: string; origin: string }> } }).plan;
    expect(plan.todos[0]).toMatchObject({ title: "Child step", origin: "user" });
    // 计划文件与 captain 同一根、按 runId 键控（子会话 id 即 runId）。
    expect(readPlan(run.runId, todosRoot(stateDir)).todos[0]!.title).toBe("Child step");
    // steer 进子会话（照 captain 面板编辑同款备注），deliverAs steer。
    expect(children[0]!.injected).toHaveLength(1);
    expect(children[0]!.injected[0]!.options).toEqual({ deliverAs: "steer" });
    const text = children[0]!.injected[0]!.message;
    expect(text).toContain("The user just edited the shared TODO plan:");
    expect(text).toContain(`- added "Child step"`);
    expect(text).toContain("Re-read the plan (todo_list) before you continue.");
    // captain 自己的会话没被碰：这条编辑是给子代理的。
    expect(session.messages).toHaveLength(0);
    runtime.dispose();
    for (const release of releases) release();
  });

  test("queued 的运行：计划落盘、不 steer（子会话未建，条目已在它将读的文件里）", async () => {
    const stateDir = tempDir("zu-todos-queued-");
    const session = new FakePlanSession();
    const { manager, releases, children } = planRunManager(stateDir);
    const { runtime, emitted } = makeRuntimeWithSubagents(session, "cap-queued", stateDir, manager);
    // 五个：四个占槽，第五个排队。
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-queued", "scout", `task ${index}`));
    await settle();
    const queued = manager.run(runs[4]!.runId)!;
    expect(queued.status).toBe("queued");

    runtime.handleLetter(
      `{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Queued step"},"runId":"${runs[4]!.runId}"}`,
    );
    await settle();

    expect(replyOf(emitted[0])).toMatchObject({ success: true });
    expect(readPlan(runs[4]!.runId, todosRoot(stateDir)).todos[0]!.title).toBe("Queued step");
    // 没有任何子会话被 steer（排队的运行一个会话都还没建）。
    expect(children.every((child) => child.injected.length === 0)).toBe(true);
    runtime.dispose();
    for (const release of releases) release();
  });

  test("非在飞的运行（落定/未知）回 run is not live", async () => {
    const stateDir = tempDir("zu-todos-notlive-");
    const session = new FakePlanSession();
    const { manager, releases, children } = planRunManager(stateDir);
    const { runtime, emitted } = makeRuntimeWithSubagents(session, "cap-notlive", stateDir, manager);
    const run = manager.spawn("cap-notlive", "scout", "will settle");
    releases[0]!();
    await manager.wait(run.runId);

    runtime.handleLetter(
      `{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Late"},"runId":"${run.runId}"}`,
    );
    await settle();
    expect(replyOf(emitted[0])).toMatchObject({ command: "_zu/todos/write", success: false, error: "run is not live" });

    runtime.handleLetter('{"id":"2","type":"_zu/todos/write","op":{"kind":"add","title":"Nobody"},"runId":"run-nope"}');
    await settle();
    expect(replyOf(emitted[1])).toMatchObject({ success: false, error: "run is not live" });
    // 没有子会话被 steer，captain 计划也没被写。
    expect(children.every((child) => child.injected.length === 0)).toBe(true);
    expect(readPlan("cap-notlive", todosRoot(stateDir))).toEqual(EMPTY_PLAN);
    runtime.dispose();
  });

  test("非 add op 回明确错误；stale execution 拒受理且什么都不改", async () => {
    const stateDir = tempDir("zu-todos-refuse-");
    const session = new FakePlanSession();
    const { manager, releases, children } = planRunManager(stateDir);
    const { runtime, emitted } = makeRuntimeWithSubagents(session, "cap-refuse", stateDir, manager);
    const run = manager.spawn("cap-refuse", "scout", "research");
    await settle();
    const planPath = join(todosRoot(stateDir), `${run.runId}.json`);
    // 初始没有计划文件：两次拒受理后也不得有（什么都不改）。
    expect(existsSync(planPath)).toBe(false);

    // 只收 add：其余 op 是 captain 面板的词汇。
    runtime.handleLetter(
      `{"id":"1","type":"_zu/todos/write","op":{"kind":"remove","id":"t-1"},"runId":"${run.runId}"}`,
    );
    await settle();
    expect(replyOf(emitted[0])).toMatchObject({
      success: false,
      error: 'only "add" ops are supported for a run\'s plan',
    });

    // 世代不对：与 abort/inject 同一句原话，文件与子会话都不动。
    runtime.handleLetter(
      `{"id":"2","type":"_zu/todos/write","op":{"kind":"add","title":"Stale step"},"runId":"${run.runId}","execution":"exec-stale"}`,
    );
    await settle();
    expect(replyOf(emitted[1])).toMatchObject({
      success: false,
      error: `stale execution for run ${run.runId}: expected exec-stale, live ${run.execution}`,
    });
    expect(existsSync(planPath)).toBe(false);
    expect(children[0]!.injected).toHaveLength(0);
    runtime.dispose();
    for (const release of releases) release();
  });

  test("runId 缺省照旧走 captain 自己的计划（旧行为逐字节不变）", async () => {
    const stateDir = tempDir("zu-todos-captain-");
    const session = new FakePlanSession();
    const { manager, releases, children } = planRunManager(stateDir);
    const { runtime, emitted } = makeRuntimeWithSubagents(session, "cap-default", stateDir, manager);
    const run = manager.spawn("cap-default", "scout", "running elsewhere");
    await settle();

    runtime.handleLetter('{"id":"1","type":"_zu/todos/write","op":{"kind":"add","title":"Captain step"}}');
    await settle();
    const reply = replyOf(emitted[0]);
    expect(reply).toMatchObject({ success: true });
    expect((reply.data as { plan: { todos: Array<{ title: string }> } }).plan.todos[0]!.title).toBe("Captain step");
    // captain 的会话收到 steer；子会话没有。
    expect(session.messages).toHaveLength(1);
    expect(children[0]!.injected).toHaveLength(0);
    expect(readPlan(run.runId, todosRoot(stateDir))).toEqual(EMPTY_PLAN);
    runtime.dispose();
    for (const release of releases) release();
  });
});

describe("真 SDK：工具、技能与 _zu/todos", () => {
  // 单独跑本文件（不经预载）也不能读/写开发机的 ~/.steer：不依赖宿主导出的
  // STEER_STATE_DIR，zuStateDir(agentDir) 一律按临时 agent 目录派生
  // （issues-1209 issue_6；与 settings / model-switch 等测试同一保存/恢复模式）。
  const previousStateDir = process.env.STEER_STATE_DIR;
  beforeEach(() => { delete process.env.STEER_STATE_DIR; });
  afterEach(() => {
    if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
    else process.env.STEER_STATE_DIR = previousStateDir;
  });

  test("启用时六工具与随包技能随会话装载，工具写通道读", async () => {
    const root = tempDir("zu-todos-sdk-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const emitted: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "todos-sdk-1",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: () => {},
      trusted: true,
    });
    const session = (runtime as unknown as { session: AgentSession }).session;
    for (const name of ["todo_list", "todo_add", "todo_update", "todo_promote", "todo_remove", "todo_write"]) {
      expect(session.getToolDefinition(name)).toBeDefined();
    }
    // 随包技能经真实装载器发现，目录来自本 checkout。
    const skill = session.resourceLoader
      .getSkills()
      .skills.find((candidate) => candidate.name === "todos");
    expect(skill?.baseDir).toBe(bundledSkillDir("todos"));

    const add = session.getToolDefinition("todo_add") as
      | { execute: (id: string, params: unknown) => Promise<Record<string, unknown>> }
      | undefined;
    const added = (await add!.execute("tc-1", { title: "From the tool" })) as {
      details: { plan: { todos: Array<{ id: string; title: string }> } };
    };
    expect(added.details.plan.todos[0]).toMatchObject({ title: "From the tool" });
    // 工具与通道共用 zuStateDir(agentDir)/todos。
    expect(readPlan("todos-sdk-1", todosRoot(zuStateDir(agentDir))).todos).toHaveLength(1);

    runtime.handleLetter('{"id":"1","type":"_zu/todos/list"}');
    await waitFor(() => emitted.some((line) => line.includes('"_zu/todos/list"') && line.includes('"response"')), "list reply");
    const listed = replyOf(
      emitted.find((line) => line.includes('"_zu/todos/list"') && line.includes('"response"')),
    ).data as { enabled: boolean; plan: { todos: Array<{ title: string }> } };
    expect(listed.enabled).toBe(true);
    expect(listed.plan.todos[0]!.title).toBe("From the tool");
    runtime.dispose();
  });

  test("关掉扩展后工具不在，但 _zu/todos 通道仍可编辑", async () => {
    const root = tempDir("zu-todos-sdk-off-");
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    const stateDir = zuStateDir(agentDir);
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, ZU_SETTINGS_FILE), JSON.stringify({ disabledExtensions: ["todos"] }));

    const emitted: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "todos-sdk-off",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: () => {},
      trusted: true,
    });
    const session = (runtime as unknown as { session: AgentSession }).session;
    expect(session.getToolDefinition("todo_list")).toBeUndefined();
    expect(session.getToolDefinition("ask_user_question")).toBeDefined(); // 别的扩展不受影响

    runtime.handleLetter('{"id":"1","type":"_zu/todos/list"}');
    await waitFor(() => emitted.some((line) => line.includes('"_zu/todos/list"') && line.includes('"response"')), "list reply");
    expect(
      (replyOf(emitted.find((line) => line.includes('"_zu/todos/list"') && line.includes('"response"'))).data as {
        enabled: boolean;
      }).enabled,
    ).toBe(false);

    // 面板仍能写：通道与扩展无关。会话空闲时也不引导（enabled=false）。
    runtime.handleLetter('{"id":"2","type":"_zu/todos/write","op":{"kind":"add","title":"Panel only"}}');
    await waitFor(() => emitted.some((line) => line.includes('"_zu/todos/write"') && line.includes('"response"')), "write reply");
    expect(readPlan("todos-sdk-off", todosRoot(stateDir)).todos[0]!.title).toBe("Panel only");
    runtime.dispose();
  });
});
