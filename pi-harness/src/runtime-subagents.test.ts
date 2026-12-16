/**
 * runtime 一级的子代理接线：`_zu/subagents/*` 命令、空闲判定（Q36：主会话
 * 空闲但子代理在跑时不算空闲，mux 的休眠与回收因此不误杀），以及真实 SDK
 * 的子会话实证。
 *
 * 前半段用假 session（照 runtime.test.ts 的模式）；最后的真 SDK 段用本机
 * 假 provider 驱动真实子 AgentSession——不碰网络、不碰真实 ~/.pi。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AgentSession,
  AgentSessionServices,
  CreateAgentSessionFromServicesOptions,
} from "@earendil-works/pi-coding-agent";
import { createAgentSessionFromServices } from "@earendil-works/pi-coding-agent";
import { Mux, type SessionRuntime } from "./mux";
import { PiSessionRuntime, type SubagentsSurface } from "./runtime";
import {
  createSubagentRunner,
  SubagentManager,
  type SubagentCaptain,
  type SubagentHost,
  type SubagentRun,
  type SubagentRunner,
  type SubagentRunnerInput,
} from "./subagents";
import { todosRoot, writePlan, type TodoFile } from "./todos/core";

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

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** 等一行出站内容出现并返回它（页面侧的同一读法）。 */
async function waitForLine(emitted: string[], needle: string, label: string, timeoutMs = 10_000): Promise<string> {
  await waitFor(() => emitted.some((line) => line.includes(needle)), label, timeoutMs);
  return emitted.find((line) => line.includes(needle))!;
}

/** 最小假 session：空闲可切、释放计数、订阅不产出事件。 */
class FakeSession {
  idle = true;
  disposed = 0;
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

  dispose(): void {
    this.disposed += 1;
  }

  get isIdle(): boolean {
    return this.idle;
  }
}

function optionsOf(id: string, emitted: string[]) {
  return { id, cwd: "/tmp", out: (line: string) => emitted.push(line), log: () => {} };
}

/** 卡住每个运行的 runner，由测试释放。 */
function holdRunner(): { runner: SubagentRunner; releases: Array<() => void> } {
  const releases: Array<() => void> = [];
  const runner: SubagentRunner = {
    async run(input) {
      await new Promise<void>((resolve) => releases.push(resolve));
      return { output: `done ${input.task}`, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
    },
  };
  return { runner, releases };
}

/** 立刻落定的 runner（`_zu/subagents/dispatch` 的 wait:true 用）。 */
function immediateRunner(output = "the result"): SubagentRunner {
  return {
    async run(input) {
      return { output, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
    },
  };
}

/** 用内存名册建一个 per-captain 管理器；captain 指向给定假 session。 */
function managerFor(
  root: string,
  session: FakeSession,
  runner: SubagentRunner,
  notes: Array<{ kind: string; text: string }> = [],
): SubagentManager {
  const settled: SubagentRun[] = [];
  const host: SubagentHost = {
    agentDir: join(root, "agent"),
    log: () => {},
    captainFor: (id): SubagentCaptain => ({
      id,
      path: join(root, "captain.jsonl"),
      cwd: root,
      session: session as unknown as AgentSession,
    }),
    settledRuns: () => settled,
    saveSettled: (run) => {
      const index = settled.findIndex((entry) => entry.runId === run.runId);
      if (index >= 0) settled[index] = { ...run };
      else settled.push({ ...run });
    },
    appendCaptainNote: (kind, text) => notes.push({ kind, text }),
    projectTrusted: () => true,
  };
  return new SubagentManager(host, runner);
}

/** 只带模型目录的 services：dispatch 覆写的模型要在这里认得才算数 */
function catalogServices(...fullIds: string[]): AgentSessionServices {
  const known = new Set(fullIds);
  return {
    agentDir: "/tmp",
    modelRuntime: {
      getModel: (provider: string, modelId: string) =>
        known.has(`${provider}/${modelId}`) ? { provider, id: modelId } : undefined,
    },
  } as unknown as AgentSessionServices;
}

function makeRuntime(
  session: FakeSession,
  id: string,
  emitted: string[],
  manager?: SubagentManager,
  services?: AgentSessionServices,
): PiSessionRuntime {
  const surface: SubagentsSurface | undefined = manager ? { manager } : undefined;
  return PiSessionRuntime.fromSession(
    session as unknown as AgentSession,
    optionsOf(id, emitted),
    services,
    undefined,
    undefined,
    surface,
  );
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

/** 按请求 id 取应答：同一命令有多条应答时（abort 先拒后受）responseFor 只回第一条。 */
function replyById(emitted: string[], id: string): Record<string, unknown> {
  const line = emitted.find((candidate) => {
    try {
      const parsed = JSON.parse(candidate) as { type?: string; command?: string; id?: string };
      return parsed.type === "response" && parsed.id === id;
    } catch {
      return false;
    }
  });
  return replyOf(line);
}

/**
 * 镜像面的消息文本（压扁的 `_zu/subagents/transcript` 已退役，转录的唯一来源是
 * `SubagentManager.mirrorSource()` 给的原样会话面）。这里只取断言用得到的两件事：
 * 角色与拼平的 text 块。
 */
async function mirrorMessages(
  manager: SubagentManager,
  captainId: string,
  runId: string,
): Promise<{ role: string; text: string }[]> {
  const resolved = await manager.mirrorSource().resolve(captainId, runId);
  if (!resolved.ok) throw new Error(resolved.error);
  return (resolved.face.messages() as { role?: unknown; content?: unknown }[]).map((message) => ({
    role: String(message.role ?? ""),
    text:
      typeof message.content === "string"
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .map((block) =>
                block && typeof block === "object" && (block as { type?: unknown }).type === "text"
                  ? String((block as { text?: unknown }).text ?? "")
                  : "",
              )
              .join("")
          : "",
  }));
}

describe("_zu/subagents 命令", () => {
  test("没有管理器时三条命令都回失败（fromSession 的普通形状）", async () => {
    const emitted: string[] = [];
    const runtime = makeRuntime(new FakeSession(), "subs-off", emitted);
    runtime.handleLetter('{"id":"1","type":"_zu/subagents/list"}');
    runtime.handleLetter('{"id":"3","type":"_zu/subagents/dispatch","agent":"scout","task":"t"}');
    runtime.handleLetter('{"id":"4","type":"_zu/subagents/abort","runId":"run-x"}');
    await settle();
    expect(replyOf(emitted[0])).toMatchObject({ success: false, error: "subagents unavailable" });
    expect(replyOf(emitted[1])).toMatchObject({ success: false, error: "subagents unavailable" });
    expect(replyOf(emitted[2])).toMatchObject({ success: false, error: "subagents unavailable" });
    runtime.dispose();
  });

  test("dispatch 起运行、list 报名册；转录不在这里（已走镜像会话面）", async () => {
    const root = tempDir("zu-subs-wire-");
    const emitted: string[] = [];
    const { runner, releases } = holdRunner();
    const manager = managerFor(root, new FakeSession(), runner);
    const runtime = makeRuntime(new FakeSession(), "subs-wire", emitted, manager);

    runtime.handleLetter('{"id":"1","type":"_zu/subagents/dispatch","agent":"scout","task":"find it"}');
    await settle();
    const dispatched = replyOf(emitted[0]);
    expect(dispatched).toMatchObject({ id: "1", command: "_zu/subagents/dispatch", success: true });
    const run = (dispatched.data as { run: SubagentRun }).run;
    expect(run.status).toBe("running");

    runtime.handleLetter('{"id":"2","type":"_zu/subagents/list"}');
    await settle();
    const listed = (replyOf(emitted[1]).data as { runs: SubagentRun[] }).runs;
    expect(listed.map((entry) => entry.runId)).toEqual([run.runId]);

    // 压扁的 `_zu/subagents/transcript` 已整条退役：runtime 不再认这条命令，
    // 落到「未知命令」的失败应答（转录的唯一来源是只读镜像面的 get_entries）
    runtime.handleLetter('{"id":"3","type":"_zu/subagents/transcript","runId":"no-such-run"}');
    await settle();
    expect(replyOf(emitted[2]).success).toBe(false);

    // 缺参数回失败，未知代理也回失败。
    runtime.handleLetter('{"id":"4","type":"_zu/subagents/dispatch","agent":"scout"}');
    runtime.handleLetter('{"id":"5","type":"_zu/subagents/dispatch","agent":"nobody","task":"t"}');
    await settle();
    expect(String(replyOf(emitted[3]).error)).toContain("agent and task");
    expect(String(replyOf(emitted[4]).error)).toContain("unknown agent");

    for (const release of releases) release();
    await manager.wait(run.runId);
    runtime.dispose();
  });

  test("dispatch 的 wait:true 等到落定并认领，不再推完成消息", async () => {
    const root = tempDir("zu-subs-wait-");
    const emitted: string[] = [];
    const manager = managerFor(root, new FakeSession(), immediateRunner("waited output"));
    const sent: SubagentRun[][] = [];
    manager.setDelivery({ send: (batch) => (sent.push(batch), true), isIdle: () => false });
    const runtime = makeRuntime(new FakeSession(), "subs-wait", emitted, manager);

    runtime.handleLetter('{"id":"1","type":"_zu/subagents/dispatch","agent":"scout","task":"t","wait":true}');
    await settle();
    const data = replyOf(emitted[0]).data as { run: SubagentRun };
    expect(data.run.status).toBe("settled");
    expect(data.run.collected).toBe(true);
    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(0);
    runtime.dispose();
  });

  test("dispatch 的 model/thinking 本次覆写：坏值回 loadout 同款原话且不起运行；好值只作用于这一次", async () => {
    const root = tempDir("zu-subs-override-");
    const emitted: string[] = [];
    const calls: SubagentRunnerInput[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        calls.push(input);
        return { output: "done", aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
      },
    };
    const manager = managerFor(root, new FakeSession(), runner);
    const runtime = makeRuntime(new FakeSession(), "subs-override", emitted, manager, catalogServices("per/per-model"));
    manager.applyAgentOverrides({ scout: { model: "conv/conv-model", thinking: "low" } });

    // 坏 model / 坏 thinking：原话与 loadout override 校验同款，不受理、不起运行
    runtime.handleLetter('{"id":"1","type":"_zu/subagents/dispatch","agent":"scout","task":"t","model":"no-slash"}');
    await settle();
    expect(replyById(emitted, "1")).toMatchObject({
      command: "_zu/subagents/dispatch",
      success: false,
      error: `override 模型必须是 "provider/model-id" 形式，收到 "no-slash"`,
    });
    runtime.handleLetter('{"id":"2","type":"_zu/subagents/dispatch","agent":"scout","task":"t","thinking":"turbo"}');
    await settle();
    expect(replyById(emitted, "2")).toMatchObject({
      success: false,
      error: `override thinking 档位 "turbo" 无效（可选 off/minimal/low/medium/high/xhigh/max）`,
    });
    // 格式对但不在模型目录里：runner 对认不出的名字静默回落主会话模型，
    // 用户点的却是另一个模型——照 set_model 的口径拒收
    runtime.handleLetter('{"id":"5","type":"_zu/subagents/dispatch","agent":"scout","task":"t","model":"gone/gone-model"}');
    await settle();
    expect(replyById(emitted, "5")).toMatchObject({
      success: false,
      error: 'override 模型 "gone/gone-model" 不在模型目录里',
    });
    expect(manager.hasLiveRuns()).toBe(false);
    expect(calls).toHaveLength(0);

    // 好值照常受理，且本次覆写只作用于这一次：下一条不带字段回到会话级 override
    runtime.handleLetter(
      '{"id":"3","type":"_zu/subagents/dispatch","agent":"scout","task":"t","model":"per/per-model","thinking":"high"}',
    );
    await settle();
    expect(replyById(emitted, "3").success).toBe(true);
    expect(calls[0]!.definition.model).toBe("per/per-model");
    expect(calls[0]!.definition.thinking).toBe("high");
    runtime.handleLetter('{"id":"4","type":"_zu/subagents/dispatch","agent":"scout","task":"t"}');
    await settle();
    expect(replyById(emitted, "4").success).toBe(true);
    expect(calls[1]!.definition.model).toBe("conv/conv-model");
    expect(calls[1]!.definition.thinking).toBe("low");
  });

  test("dispatch 的模型目录核对只认 modelRuntime：没有它的装配（fromSession 不带 services）不核对", async () => {
    const root = tempDir("zu-subs-catalog-");
    const emitted: string[] = [];
    const calls: SubagentRunnerInput[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        calls.push(input);
        return { output: "done", aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
      },
    };
    const manager = managerFor(root, new FakeSession(), runner);
    const runtime = makeRuntime(new FakeSession(), "subs-catalog", emitted, manager);

    runtime.handleLetter('{"id":"1","type":"_zu/subagents/dispatch","agent":"scout","task":"t","model":"any/thing"}');
    await settle();
    expect(replyById(emitted, "1").success).toBe(true);
    expect(calls[0]!.definition.model).toBe("any/thing");
  });

  test("abort 停排队运行；dispose 级联把活运行标 interrupted", async () => {
    const root = tempDir("zu-subs-abort-");
    const emitted: string[] = [];
    const { runner, releases } = holdRunner();
    const session = new FakeSession();
    const manager = managerFor(root, session, runner);
    const runtime = makeRuntime(session, "subs-abort", emitted, manager);

    // 五个：四个占槽，第五个排队；abort 排队那个。
    for (let index = 0; index < 5; index++) {
      runtime.handleLetter(
        `{"id":"d${index}","type":"_zu/subagents/dispatch","agent":"scout","task":"task ${index}"}`,
      );
    }
    await settle();
    const runs = manager.list({ captainId: "subs-abort" });
    const queued = runs.find((run) => run.status === "queued");
    expect(queued).toBeDefined();

    runtime.handleLetter(`{"id":"a","type":"_zu/subagents/abort","runId":"${queued!.runId}"}`);
    await settle();
    expect(replyOf(emitted.find((line) => line.includes('"_zu/subagents/abort"')))!.data).toMatchObject({
      runId: queued!.runId,
      status: "aborted",
    });

    runtime.dispose();
    expect(session.disposed).toBe(1);
    expect(manager.hasLiveRuns()).toBe(false);
    for (const release of releases) release();
  });
  test("abort 透传 execution：不匹配的世代拒受理（success:false + 原因），匹配的世代照旧受理", async () => {
    const root = tempDir("zu-subs-stale-");
    const emitted: string[] = [];
    const releases: Array<() => void> = [];
    let calls = 0;
    // 第一代立刻落定（才谈得上 resume），第二代卡在途里，abort 才有活条目可校。
    const runner: SubagentRunner = {
      async run(input) {
        calls += 1;
        if (calls > 1) await new Promise<void>((resolve) => releases.push(resolve));
        return { output: `done ${input.task}`, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
      },
    };
    const manager = managerFor(root, new FakeSession(), runner);
    const runtime = makeRuntime(new FakeSession(), "subs-stale", emitted, manager);

    runtime.handleLetter('{"id":"1","type":"_zu/subagents/dispatch","agent":"scout","task":"first"}');
    await settle();
    const firstRun = (replyById(emitted, "1").data as { run: SubagentRun }).run;
    const staleExecution = firstRun.execution!;
    expect(staleExecution).toBeTruthy();

    // 同一 runId 开新一代（命令面的 dispatch 只能 spawn，世代交错由测试直推管理器）。
    const resumed = manager.resume("subs-stale", firstRun.runId, "second");
    await settle();
    const freshExecution = resumed.execution!;
    expect(freshExecution).toBeTruthy();
    expect(freshExecution).not.toBe(staleExecution);

    // 页面拿到的就是能力位里的世代（D 节的 Stop 钮带着它发命令）。
    runtime.handleLetter('{"id":"2","type":"_zu/subagents/list"}');
    await settle();
    const rows = (replyById(emitted, "2").data as { runs: SubagentRun[] }).runs;
    const row = rows.find((entry) => entry.runId === firstRun.runId)!;
    expect(row.status).toBe("running");
    expect(row.stopControl).toEqual({ runId: firstRun.runId, execution: freshExecution });

    // 迟到的老世代：不中止、不改状态，照本仓库错误应答风格回 success:false + 原因原话。
    runtime.handleLetter(
      `{"id":"3","type":"_zu/subagents/abort","runId":"${firstRun.runId}","execution":"${staleExecution}"}`,
    );
    await settle();
    const refused = replyById(emitted, "3");
    expect(refused).toMatchObject({ id: "3", command: "_zu/subagents/abort", success: false });
    expect(String(refused.error)).toBe(
      `stale execution for run ${firstRun.runId}: expected ${staleExecution}, live ${freshExecution}`,
    );
    expect(manager.run(firstRun.runId)?.status).toBe("running");

    // 带对世代：受理。应答形状与不带世代的旧用例一致（data 只有 runId/status）。
    runtime.handleLetter(
      `{"id":"4","type":"_zu/subagents/abort","runId":"${firstRun.runId}","execution":"${freshExecution}"}`,
    );
    await settle();
    const accepted = replyById(emitted, "4");
    expect(accepted).toMatchObject({ id: "4", command: "_zu/subagents/abort", success: true });
    expect(accepted.data).toMatchObject({ runId: firstRun.runId, status: "running" });
    expect(Object.keys(accepted.data as Record<string, unknown>).sort()).toEqual(["runId", "status"]);

    // Stop 已受理，能力位收回：页面不会再留下一按就坏的钮。
    runtime.handleLetter('{"id":"5","type":"_zu/subagents/list"}');
    await settle();
    const after = (replyById(emitted, "5").data as { runs: SubagentRun[] }).runs.find(
      (entry) => entry.runId === firstRun.runId,
    )!;
    expect(after.stopControl).toBeUndefined();

    for (const release of releases) release();
    runtime.dispose();
  });
});

describe("空闲判定计入 live 子代理（Q36）", () => {
  test("主会话空闲但子代理在跑时 sleepable 为假；全部落定后恢复", async () => {
    const root = tempDir("zu-subs-sleep-");
    const emitted: string[] = [];
    const { runner, releases } = holdRunner();
    const session = new FakeSession();
    const manager = managerFor(root, session, runner);
    const runtime = makeRuntime(session, "subs-sleep", emitted, manager);

    expect(runtime.sleepable).toBe(true);
    const run = manager.spawn("subs-sleep", "scout", "run");
    expect(session.idle).toBe(true);
    expect(runtime.sleepable).toBe(false);

    releases[0]!();
    await manager.wait(run.runId);
    await settle();
    expect(runtime.sleepable).toBe(true);
    runtime.dispose();
  });

  test("mux tick：有 live 子代理时既不休眠也不回收；落定后才休眠", async () => {
    const root = tempDir("zu-subs-mux-");
    const session = new FakeSession();
    const { runner, releases } = holdRunner();
    const manager = managerFor(root, session, runner);
    const emitted: string[] = [];
    const runtime = makeRuntime(session, "subs-mux", emitted, manager);

    const clock = { value: 1_000_000 };
    const mux = new Mux({
      factory: async () => runtime as unknown as SessionRuntime,
      emit: () => {},
      log: () => {},
      piVersion: "test",
      idleSleepMs: 45_000,
      exitIdleMs: 600_000,
      // 内存远高于阈值：若谓词漏了子代理，回收会立即休眠/退出。
      recycleMemoryMB: 1,
      readMemoryMB: () => 1_000,
      now: () => clock.value,
      onQuit: () => {},
    });
    try {
      await mux.handleHostOp("channel.open", "subs-mux", { cwd: root });
      await waitFor(() => mux.liveRuntimeCount === 1, "runtime attached");

      const run = manager.spawn("subs-mux", "scout", "long task");
      clock.value += 120_000;
      mux.tick();
      await settle();
      expect(session.disposed).toBe(0);
      expect(mux.liveRuntimeCount).toBe(1);

      releases[0]!();
      await manager.wait(run.runId);
      await settle();
      expect(runtime.sleepable).toBe(true);

      clock.value += 120_000;
      mux.tick();
      await settle();
      expect(session.disposed).toBe(1);
      expect(mux.liveRuntimeCount).toBe(0);
    } finally {
      mux.stopTimer();
    }
    for (const release of releases) release();
  });
});

// ── 真 SDK：本机假 provider ──────────────────────────────────────────
//
// 假 provider 只连 127.0.0.1。脚本按请求里的工具结果数量决定回落：
// 子会话按 agent 定义走（未命名调用工具就回文本），主会话回文本。

interface FakeProvider {
  port: number;
  close: () => void;
  requests: Array<{ messages: Array<{ role?: string; content?: unknown }> }>;
}

function startFakeProvider(script: "text" | "tool-loop" | "todos"): FakeProvider {
  const requests: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as { messages?: Array<{ role?: string; content?: unknown }> };
      requests.push({ messages: body.messages ?? [] });
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-subs", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const toolCall = (name: string, args: unknown) => ({
        role: "assistant",
        tool_calls: [
          {
            index: 0,
            id: `call_${requests.length}`,
            type: "function",
            function: { name, arguments: JSON.stringify(args) },
          },
        ],
      });
      // todos 剧本按已完成的工具结果数推进：先 todo_write 建组（步骤 id 显式
      // 给定，writeGroups 对未知条目 id 照单收下），再 todo_update 置 in_progress，
      // 最后回文本收口——驱动子会话真实产出计划文件（阶段 A2 端到端）。
      const toolResults = (body.messages ?? []).filter((message) => message.role === "tool").length;
      const delta =
        script === "tool-loop"
          ? toolCall("ls", { path: "/tmp" })
          : script === "todos" && toolResults === 0
            ? toolCall("todo_write", {
                groups: [{ title: "research", todos: [{ id: "t-fetch", title: "fetch" }, { id: "t-table", title: "table" }] }],
              })
            : script === "todos" && toolResults === 1
              ? toolCall("todo_update", { id: "t-fetch", status: "in_progress" })
              : { role: "assistant", content: "child-ok" };
      const finish = "tool_calls" in delta ? "tool_calls" : "stop";
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: finish }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true), requests };
}

function writeModels(agentDir: string, port: number): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [
            {
              id: "subs-test",
              name: "Subs Test",
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
}

/** 真管理器 + 真 runner；主会话是假 session，只有子会话走 SDK。 */
function realManager(root: string, session: FakeSession, capture?: { child?: AgentSession }) {
  const settled: SubagentRun[] = [];
  const host: SubagentHost = {
    agentDir: join(root, "agent"),
    // 显式临时状态根：不读开发机的 STEER_STATE_DIR（issues-1209 issue_6）
    stateDir: join(root, "state"),
    log: () => {},
    captainFor: (id): SubagentCaptain => ({
      id,
      path: join(root, "captain.jsonl"),
      cwd: root,
      session: session as unknown as AgentSession,
    }),
    settledRuns: () => settled,
    saveSettled: (run) => {
      const index = settled.findIndex((entry) => entry.runId === run.runId);
      if (index >= 0) settled[index] = { ...run };
      else settled.push({ ...run });
    },
    appendCaptainNote: () => {},
    projectTrusted: () => true,
  };
  const runner: SubagentRunner = {
    async run(input) {
      const real = createSubagentRunner(
        { agentDir: join(root, "agent"), stateDir: join(root, "state") },
        {
          createSession: async (options: CreateAgentSessionFromServicesOptions) => {
            // 显式钉到假 provider（与 abort 分类 / quote 投影测试同一纪律）：
            // 不依赖默认模型解析——宿主环境带真实 provider 凭据时 SDK 会把
            // 内置默认模型顶到假 provider 前面（issues-1209 issue_8）。本夹具的
            // FakeSession 没有 model 字段，不测 captain 模型继承（透传由
            // subagents.test.ts 单测覆盖）；这里显式给 model 只为把默认模型
            // 解析与宿主 env 隔离。
            const pinned = options.model ?? options.services.modelRuntime.getModel("subs", "subs-test");
            const created = await createAgentSessionFromServices(pinned ? { ...options, model: pinned } : options);
            if (capture) capture.child = created.session;
            return created;
          },
        },
      );
      return real.run(input);
    },
  };
  return new SubagentManager(host, runner);
}

describe("真 SDK 子会话", () => {
  test("子会话工具面选择性干净（todos 在，无 dispatch/list_agents/其余宿主扩展工具），spawn 跑通并只交付一次", async () => {
    const root = tempDir("zu-subs-real-");
    const provider = startFakeProvider("text");
    try {
      writeModels(join(root, "agent"), provider.port);
      const capture: { child?: AgentSession } = {};
      const manager = realManager(root, new FakeSession(), capture);
      const sent: SubagentRun[][] = [];
      manager.setDelivery({ send: (batch) => (sent.push(batch), true), isIdle: () => false });

      const run = manager.spawn("cap-real", "worker", "say hi");
      const settled = await manager.wait(run.runId);
      await settle();

      expect(settled?.status).toBe("settled");
      expect(settled?.output).toBe("child-ok");
      expect(provider.requests.length).toBeGreaterThan(0);
      expect(capture.child).toBeDefined();
      // 工具面（issue_3 阶段 A2 守卫）：todos 选择性装载——子会话自己写自己的
      // 计划，名册投影因此有真实产出；其余需宿主页面的 zu 扩展仍排除。
      expect(capture.child!.getToolDefinition("todo_list")).toBeDefined();
      expect(capture.child!.getToolDefinition("todo_add")).toBeDefined();
      expect(capture.child!.getToolDefinition("ask_user_question")).toBeUndefined();
      expect(capture.child!.getToolDefinition("visualize")).toBeUndefined();
      // dispatch / list_agents 不在：excludeTools 两级规则兜底（装了扩展也
      // 不能派发或列出）。后台 bash 三工具同样不在（任务归属主会话）。
      expect(capture.child!.getToolDefinition("dispatch")).toBeUndefined();
      expect(capture.child!.getToolDefinition("list_agents")).toBeUndefined();
      expect(capture.child!.getToolDefinition("background_bash")).toBeUndefined();
      expect(capture.child!.getToolDefinition("task_output")).toBeUndefined();
      expect(capture.child!.getToolDefinition("task_stop")).toBeUndefined();
      // 官方内置扩展（tool_search）也不随子会话装载：这是 `noExtensions`
      // 路径的直接证据（主会话的官方装载见 extensions-smoke）。codemode
      // 本来就不注册，这里顺带确认它没有被别处装进来。
      expect(capture.child!.getToolDefinition("codemode")).toBeUndefined();
      expect(capture.child!.getToolDefinition("tool_search")).toBeUndefined();
      expect(capture.child!.getToolDefinition("read")).toBeDefined();
      // 子代理的 bash 被 bounded bash 覆盖：硬超时模式（默认 120s / 上限 600s，超时杀进程）
      const childBash = capture.child!.getToolDefinition("bash") as { description?: string } | undefined;
      expect(childBash?.description ?? "").toContain("Foreground wait is bounded");
      expect(childBash?.description ?? "").toContain("killed");
      // agent 系统提示挂上了子会话。
      expect(capture.child!.systemPrompt).toContain("You are a worker subagent");

      // 交付恰好一次：冲刷一次后 pending 空；再冲刷不重复。
      manager.flushCompletions({ triggerTurn: false });
      expect(sent).toHaveLength(1);
      expect(sent[0]![0]!.runId).toBe(run.runId);
      manager.flushCompletions({ triggerTurn: false });
      expect(sent).toHaveLength(1);

      // 转录从落定会话读回（压扁的 transcript 命令已退役：走镜像面的原样消息）。
      const messages = await mirrorMessages(manager, "cap-real", run.runId);
      expect(messages.some((message) => message.role === "user")).toBe(true);
      expect(messages.some((message) => message.text.includes("child-ok"))).toBe(true);
    } finally {
      provider.close();
    }
  }, 30_000);

  test("名册带 per-run plan 投影：真子会话的计划只读现读，无计划缺席（issue_19 阶段 A）", async () => {
    const root = tempDir("zu-subs-plan-");
    const provider = startFakeProvider("text");
    const previousStateDir = process.env.STEER_STATE_DIR;
    const stateDir = join(root, "state");
    process.env.STEER_STATE_DIR = stateDir;
    try {
      writeModels(join(root, "agent"), provider.port);
      const manager = realManager(root, new FakeSession());
      // 子会话 id 即 runId，计划落在 `<stateDir>/todos/<runId>.json`。这里直接写
      // 计划存储模拟「子会话有一份计划」：投影的职责是只读现读它（真实产出链
      // ——子会话 todos 工具写盘→投影可见——见下一例的阶段 A2 端到端）。
      const plan: TodoFile = {
        v: 1,
        todos: [],
        groups: [
          {
            id: "g-1",
            title: "research",
            todos: [
              { id: "t-1", title: "fetch", status: "done", origin: "agent", summary: "done it", verification: "checked" },
              { id: "t-2", title: "table", status: "in_progress", origin: "agent" },
            ],
          },
        ],
      };
      const trimmed: TodoFile = {
        v: 1,
        todos: [],
        groups: [
          {
            id: "g-1",
            title: "research",
            todos: [
              { id: "t-1", title: "fetch", status: "done", origin: "agent" },
              { id: "t-2", title: "table", status: "in_progress", origin: "agent" },
            ],
          },
        ],
      };
      const run = manager.spawn("cap-real", "worker", "plan it");
      writePlan(run.runId, plan, todosRoot(stateDir));
      const settled = await manager.wait(run.runId);
      await settle();
      expect(settled?.status).toBe("settled");
      // 真子会话已 dispose，计划文件仍在盘上：落定行仍只读现读投影（完成记录被裁）。
      const row = manager.list({ captainId: "cap-real" }).find((entry) => entry.runId === run.runId)!;
      expect(row.plan).toEqual(trimmed);
      // 只读：名册查询绝不写子会话的计划存储。
      const planFile = join(todosRoot(stateDir), `${run.runId}.json`);
      const before = readFileSync(planFile, "utf8");
      manager.list({ captainId: "cap-real" });
      expect(readFileSync(planFile, "utf8")).toBe(before);
      // 投影不属于记录：落定记录对象不带 plan（realManager 用内存名册，落盘索引
      // 的「投影不落索引」断言见 subagents.test.ts 的单元用例）。
      expect(settled?.plan).toBeUndefined();
      // 无计划的子会话：如实缺席（UI 降级「无 plan」状态行）。
      const bare = manager.spawn("cap-real", "worker", "no plan");
      await manager.wait(bare.runId);
      await settle();
      expect(manager.list({ captainId: "cap-real" }).find((entry) => entry.runId === bare.runId)!.plan).toBeUndefined();
    } finally {
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
      provider.close();
    }
  }, 30_000);

  test("子会话真实产出计划：todos 工具写盘 → 名册投影可见（issue_3 阶段 A2 端到端）", async () => {
    const root = tempDir("zu-subs-todos-");
    const provider = startFakeProvider("todos");
    const previousStateDir = process.env.STEER_STATE_DIR;
    const stateDir = join(root, "state");
    process.env.STEER_STATE_DIR = stateDir;
    try {
      writeModels(join(root, "agent"), provider.port);
      const capture: { child?: AgentSession } = {};
      const manager = realManager(root, new FakeSession(), capture);
      const run = manager.spawn("cap-real", "worker", "research then table");

      // 计划文件由真子会话的 todo_* 工具写下（不是测试模拟）：落点即阶段 A
      // 投影的读取落点 `<stateDir>/todos/<runId>.json`（子会话 id 即 runId）。
      const planFile = join(todosRoot(stateDir), `${run.runId}.json`);
      await waitFor(() => existsSync(planFile), "child wrote its plan");
      // 现读投影：文件一出现名册就能看见（运行中或落定后同一条只读现读路）。
      const early = manager.list({ captainId: "cap-real" }).find((entry) => entry.runId === run.runId)!;
      expect(early.plan).toBeDefined();

      const settled = await manager.wait(run.runId);
      await settle();
      expect(settled?.status).toBe("settled");
      expect(settled?.output).toBe("child-ok");
      // 工具面：todos 真的装进了子会话（fake provider 的两次调用都成功了）。
      expect(capture.child!.getToolDefinition("todo_write")).toBeDefined();
      expect(capture.child!.getToolDefinition("todo_update")).toBeDefined();

      // 盘上事实：todo_write 建组（显式步骤 id 照单收下）+ todo_update 置当前项。
      const stored = JSON.parse(readFileSync(planFile, "utf8")) as TodoFile;
      expect(stored.groups).toHaveLength(1);
      expect(stored.groups[0]!.title).toBe("research");
      expect(stored.groups[0]!.todos.map((todo) => [todo.id, todo.status])).toEqual([
        ["t-fetch", "in_progress"],
        ["t-table", "pending"],
      ]);

      // 名册投影：与 TodoFile 同构、裁到 id/标题/状态/来源（完成记录不进名册）。
      const row = manager.list({ captainId: "cap-real" }).find((entry) => entry.runId === run.runId)!;
      expect(row.plan).toEqual({
        v: 1,
        todos: [],
        groups: [
          {
            id: "g-1",
            title: "research",
            todos: [
              { id: "t-fetch", title: "fetch", status: "in_progress", origin: "agent" },
              { id: "t-table", title: "table", status: "pending", origin: "agent" },
            ],
          },
        ],
      });
      // 投影不属于记录：落定对象不带 plan（不落索引的单元断言见 subagents.test.ts）。
      expect(settled?.plan).toBeUndefined();
      // 只读纪律：名册查询绝不写子会话的计划存储。
      const before = readFileSync(planFile, "utf8");
      manager.list({ captainId: "cap-real" });
      expect(readFileSync(planFile, "utf8")).toBe(before);
    } finally {
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
      provider.close();
    }
  }, 30_000);

  test("只读代理（scout 白名单）不产出计划：todo_* 被定义的 tools 白名单滤掉，投影缺席", async () => {
    const root = tempDir("zu-subs-readonly-");
    const provider = startFakeProvider("text");
    const previousStateDir = process.env.STEER_STATE_DIR;
    const stateDir = join(root, "state");
    process.env.STEER_STATE_DIR = stateDir;
    try {
      writeModels(join(root, "agent"), provider.port);
      const capture: { child?: AgentSession } = {};
      const manager = realManager(root, new FakeSession(), capture);
      const run = manager.spawn("cap-real", "scout", "look around");
      const settled = await manager.wait(run.runId);
      await settle();
      expect(settled?.status).toBe("settled");
      // 扩展装了（todos 随子会话装配），但 scout 的只读白名单是工具面的唯一
      // 权威：todo_* 注册了也被滤掉，read 仍在。
      expect(capture.child!.getToolDefinition("todo_list")).toBeUndefined();
      expect(capture.child!.getToolDefinition("read")).toBeDefined();
      // 无计划文件 → 投影如实缺席（页面降级「无 plan」状态行）。
      expect(existsSync(join(todosRoot(stateDir), `${run.runId}.json`))).toBe(false);
      expect(manager.list({ captainId: "cap-real" }).find((entry) => entry.runId === run.runId)!.plan).toBeUndefined();
    } finally {
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
      provider.close();
    }
  }, 30_000);

  test("max_turns 真收尾：到顶 steer 一次，下一轮仍调用工具就 abort", async () => {
    const root = tempDir("zu-subs-cap-");
    const provider = startFakeProvider("tool-loop");
    try {
      const agentDir = join(root, "agent");
      writeModels(agentDir, provider.port);
      mkdirSync(join(agentDir, "agents"), { recursive: true });
      writeFileSync(join(agentDir, "agents", "capped.md"), "---\nname: capped\nmax_turns: 2\n---\nYou are capped.\n");

      const manager = realManager(root, new FakeSession());
      const run = manager.spawn("cap-real", "capped", "keep going");
      const settled = await manager.wait(run.runId);
      expect(settled?.status).toBe("aborted");
      // 转录里能看到那一条 steer：收尾指令确实进了子会话。
      const messages = await mirrorMessages(manager, "cap-real", run.runId);
      expect(messages.some((message) => message.text.includes("Stop calling tools now"))).toBe(true);
    } finally {
      provider.close();
    }
  }, 30_000);

  test("attach 后手动派发：名册条目经 entry_appended、完成消息经 message_end 到页面，且只交付一次", async () => {
    const root = tempDir("zu-subs-live-");
    const provider = startFakeProvider("text");
    const previousStateDir = process.env.STEER_STATE_DIR;
    const stateDir = join(root, "state");
    process.env.STEER_STATE_DIR = stateDir;
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      writeModels(agentDir, provider.port);

      const emitted: string[] = [];
      const runtime = await PiSessionRuntime.attach({
        id: "subs-live-1",
        cwd,
        agentDir,
        out: (line) => emitted.push(line),
        log: () => {},
        trusted: true,
      });
      runtime.handleLetter('{"id":"1","type":"_zu/subagents/dispatch","agent":"worker","task":"say hi"}');
      const dispatched = await waitForLine(emitted, '"_zu/subagents/dispatch"', "dispatch reply");
      const run = (replyOf(dispatched).data as { run: SubagentRun }).run;

      // 运行落定后，主会话空闲 → 自动唤醒并推一条完成消息（自定义
      // message 条目），名册的 dispatch/delivery 条目也经 appendEntry 推出。
      await waitFor(
        () => emitted.some((line) => line.includes('"customType":"zu.subagent.completion"')),
        "completion message entry",
      );
      await waitFor(
        () => emitted.some((line) => line.includes('"customType":"zu.delivery"')),
        "delivery note entry",
      );
      expect(emitted.some((line) => line.includes('"customType":"zu.dispatch"'))).toBe(true);
      // 完成消息是一条进入对话的 custom message：原生事件是
      // message_start/message_end 一对（不是 appendEntry 的 entry_appended）。
      // 恰好一条 message_end 就是恰好一次的交付事实。
      const completionLines = emitted.filter(
        (line) =>
          line.includes('"customType":"zu.subagent.completion"') && line.includes('"type":"message_end"'),
      );
      expect(completionLines).toHaveLength(1);
      const completion = JSON.parse(completionLines[0]!) as {
        type: string;
        message: { customType: string; display: boolean; content: Array<{ text: string }>; details: { runs: string[] } };
      };
      expect(completion.type).toBe("message_end");
      expect(completion.message.display).toBe(true);
      expect(completion.message.details.runs).toEqual([run.runId]);
      expect(completion.message.content[0]!.text).toContain("child-ok");

      // 名册已认领这条运行；再冲刷也不会重复。
      runtime.handleLetter('{"id":"2","type":"_zu/subagents/list"}');
      const listed = await waitForLine(emitted, '"_zu/subagents/list"', "list reply");
      const runs = (replyOf(listed).data as { runs: SubagentRun[] }).runs;
      expect(runs.find((entry) => entry.runId === run.runId)?.collected).toBe(true);
      const manager = (runtime as unknown as { subagents: SubagentsSurface }).subagents.manager;
      manager.flushCompletions({ triggerTurn: false });
      await settle();
      expect(
        emitted.filter(
          (line) =>
            line.includes('"customType":"zu.subagent.completion"') && line.includes('"type":"message_end"'),
        ),
      ).toHaveLength(1);

      // 存储隔离生效：index.json 与转录都落在注入的状态目录下。
      const index = JSON.parse(readFileSync(join(stateDir, "subagents", "index.json"), "utf8")) as {
        runs: SubagentRun[];
      };
      const record = index.runs.find((entry) => entry.runId === run.runId);
      expect(record?.status).toBe("settled");
      expect(record?.sessionPath).toContain(join(stateDir, "subagents", "subs-live-1"));
      expect(existsSync(record!.sessionPath!)).toBe(true);

      // 释放级联：管理器不再有 live 运行。
      runtime.dispose();
      expect(manager.hasLiveRuns()).toBe(false);
    } finally {
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
      provider.close();
    }
  }, 30_000);

  test("真 SDK 的 dispatch 工具在会话里注册；子会话拿不到它", async () => {
    const root = tempDir("zu-subs-tool-");
    const provider = startFakeProvider("text");
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      writeModels(agentDir, provider.port);
      const runtime = await PiSessionRuntime.attach({
        id: "subs-tool-1",
        cwd,
        agentDir,
        out: () => {},
        log: () => {},
        trusted: true,
      });
      const session = (runtime as unknown as { session: AgentSession }).session;
      expect(session.getToolDefinition("dispatch")).toBeDefined();
      expect(session.getToolDefinition("list_agents")).toBeDefined();
      runtime.dispose();
    } finally {
      provider.close();
    }
  }, 30_000);

  test("dispatch(wait:true) 读结果并认领；list_agents 读同一份名册，不再推完成消息", async () => {
    const root = tempDir("zu-subs-toolwait-");
    const provider = startFakeProvider("text");
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      writeModels(agentDir, provider.port);
      const emitted: string[] = [];
      const runtime = await PiSessionRuntime.attach({
        id: "subs-toolwait-1",
        cwd,
        agentDir,
        out: (line) => emitted.push(line),
        log: () => {},
        trusted: true,
      });
      const session = (runtime as unknown as { session: AgentSession }).session;
      type ToolLike = {
        execute: (
          toolCallId: string,
          params: Record<string, unknown>,
          signal?: unknown,
          onUpdate?: unknown,
          ctx?: unknown,
        ) => Promise<{ content: Array<{ text: string }>; details?: unknown }>;
      };

      const dispatch = session.getToolDefinition("dispatch") as unknown as ToolLike;
      const result = await dispatch.execute("tc-1", { agent: "worker", task: "say hi", wait: true });
      const run = (result.details as { run: SubagentRun }).run;
      expect(run.status).toBe("settled");
      expect(result.content[0]!.text).toContain("child-ok");

      // wait 的调用方会读结果：即使主会话空闲，也不自动推一条完成消息。
      await settle();
      expect(emitted.filter((line) => line.includes('"customType":"zu.subagent.completion"'))).toHaveLength(0);

      const list = session.getToolDefinition("list_agents") as unknown as ToolLike;
      const listed = await list.execute("tc-2", {});
      const runs = (listed.details as { runs: SubagentRun[] }).runs;
      expect(runs.map((entry) => entry.runId)).toEqual([run.runId]);
      expect(runs[0]!.collected).toBe(true);
      runtime.dispose();
    } finally {
      provider.close();
    }
  }, 30_000);
});