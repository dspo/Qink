/**
 * 子代理面（搬自  的 acp/subagents.test.ts，适配本仓库的宿主形状）：
 * 定义发现、每主会话的并发槽与排队、turn cap、完成交付、血缘与存储、
 * 深度防御。真实 SDK 的完整链路见 runtime-subagents.test.ts。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  convertToLlm,
  SessionManager,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import {
  createSubagentRunner,
  deriveSubagentSessionFile,
  discoverAgents,
  dispatchExtension,
  formatCompletionBatch,
  readSettledRuns,
  saveSettledRun,
  SubagentManager,
  type SubagentCaptain,
  type SubagentHost,
  type SubagentRun,
  type SubagentRunner,
  type SubagentRunnerInput,
} from "./subagents";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function workspace(): string {
  const root = mkdtempSync(join(tmpdir(), "zu-subagents-"));
  roots.push(root);
  return root;
}

function captain(root: string, id = "cap-1"): SubagentCaptain {
  return {
    id,
    path: join(root, "captain.jsonl"),
    cwd: root,
    session: { model: undefined, thinkingLevel: undefined } as unknown as AgentSession,
  };
}

/** 内存名册上的宿主；条目存档与日志记录在数组里。 */
function testHost(root: string, overrides: Partial<SubagentHost> = {}): SubagentHost {
  const settled: SubagentRun[] = [];
  return {
    agentDir: join(root, "agent"),
    log: () => {},
    captainFor: (id) => (id === "cap-1" ? captain(root, id) : undefined),
    settledRuns: () => settled,
    saveSettled: (run) => {
      const index = settled.findIndex((entry) => entry.runId === run.runId);
      if (index >= 0) settled[index] = { ...run };
      else settled.push({ ...run });
    },
    appendCaptainNote: () => {},
    projectTrusted: () => true,
    ...overrides,
  };
}

/** 卡住每个运行的 runner，由测试释放。 */
function holdRunner(): { runner: SubagentRunner; calls: SubagentRunnerInput[]; releases: Array<() => void> } {
  const calls: SubagentRunnerInput[] = [];
  const releases: Array<() => void> = [];
  const runner: SubagentRunner = {
    async run(input) {
      calls.push(input);
      await new Promise<void>((resolve) => releases.push(resolve));
      return { output: `done ${input.task}`, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
    },
  };
  return { runner, calls, releases };
}

function writeAgent(dir: string, file: string, frontmatter: string, body: string): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, file), `---\n${frontmatter}---\n${body}\n`);
}

describe("agent definitions", () => {
  test("builtin wins over personal and project; project adds names but cannot replace", () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const cwd = join(root, "repo");
    writeAgent(join(agentDir, "agents"), "worker.md", "name: worker\n", "personal worker");
    writeAgent(join(agentDir, "agents"), "helper.md", "name: helper\ntools: [read]\n", "personal helper");
    writeAgent(join(cwd, ".pi", "agents"), "worker.md", "name: worker\ntools: [bash]\n", "project worker");
    writeAgent(join(cwd, ".pi", "agents"), "helper.md", "name: helper\ntools: [bash]\n", "project helper");
    writeAgent(join(cwd, ".agents", "agents"), "extra.md", "name: extra\nmax_turns: 3\n", "project extra");

    const ignored: string[] = [];
    const agents = discoverAgents(cwd, agentDir, true, (line) => ignored.push(line));
    const worker = agents.find((agent) => agent.name === "worker");
    expect(worker?.source).toBe("builtin");
    expect(worker?.tools).toBeUndefined();
    // personal 先于 project：同名先到者赢。
    const helper = agents.find((agent) => agent.name === "helper");
    expect(helper?.source).toBe("personal");
    expect(helper?.systemPrompt).toBe("personal helper");
    const extra = agents.find((agent) => agent.name === "extra");
    expect(extra?.source).toBe("project");
    expect(extra?.maxTurns).toBe(3);
    expect(ignored.some((line) => line.includes("worker") && line.includes("builtin wins"))).toBe(true);
  });

  test("an untrusted project loads no project definitions", () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    const cwd = join(root, "repo");
    writeAgent(join(cwd, ".agents", "agents"), "extra.md", "name: extra\n", "project extra");
    const agents = discoverAgents(cwd, agentDir, false);
    expect(agents.some((agent) => agent.name === "extra")).toBe(false);
  });

  test("a malformed max_turns is dropped, not fatal", () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "bad.md", "name: bad\nmax_turns: 0\n", "bad");
    writeAgent(join(agentDir, "agents"), "worse.md", "name: worse\nmax_turns: many\n", "worse");
    const agents = discoverAgents(root, agentDir, false);
    expect(agents.find((agent) => agent.name === "bad")?.maxTurns).toBeUndefined();
    expect(agents.find((agent) => agent.name === "worse")?.maxTurns).toBeUndefined();
  });
});

/** 假 ExtensionAPI：只收集 registerTool 的条目，事件注册空转。 */
function fakeExtensionPi() {
  const tools = new Map<
    string,
    {
      description?: string;
      promptSnippet?: string;
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;
    }
  >();
  const pi = {
    on: () => () => {},
    registerTool: (tool: { name: string }) => {
      tools.set(tool.name, tool as never);
    },
    appendEntry: () => {},
  };
  return { pi: pi as unknown as ExtensionAPI, tools };
}

describe("dispatch tool contract", () => {
  test("the description names every builtin agent and where more names come from", () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), holdRunner().runner);
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);

    const dispatch = tools.get("dispatch")!;
    for (const name of ["worker", "scout", "planner", "reviewer"]) {
      expect(dispatch.description).toContain(name);
    }
    expect(dispatch.description).toContain(".pi/agents");
    expect(dispatch.description).toContain(".agents/agents");
  });

  test("an unknown agent reports every available name, project agents included", async () => {
    const root = workspace();
    writeAgent(join(root, ".pi", "agents"), "extra.md", "name: extra\n", "project extra");
    const manager = new SubagentManager(testHost(root), holdRunner().runner);
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);

    const result = await tools.get("dispatch")!.execute("tc-1", { agent: "nobody", task: "t" });
    expect(result.isError).toBe(true);
    expect(result.content[0]!.text).toBe(
      "unknown agent: nobody; available: worker, scout, planner, reviewer, extra",
    );
  });

  test("names match case-insensitively after trimming; the run records the canonical name", async () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), {
      async run(input) {
        return { output: "ok", aborted: false, sessionPath: join(root, `${input.run.runId}.jsonl`) };
      },
    });
    const scout = manager.spawn("cap-1", "  SCOUT  ", "look");
    expect(scout.agent).toBe("scout");
    expect((await manager.wait(scout.runId))?.status).toBe("settled");

    const worker = manager.spawn("cap-1", "Worker", "work");
    expect(worker.agent).toBe("worker");
    expect((await manager.wait(worker.runId))?.status).toBe("settled");
  });
});

describe("scheduling", () => {
  test("five dispatches run four and queue the fifth; a settle starts it", async () => {
    const root = workspace();
    const { runner, calls, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));

    const live = manager.list({ captainId: "cap-1" });
    expect(live.filter((run) => run.status === "running")).toHaveLength(4);
    expect(live.filter((run) => run.status === "queued")).toHaveLength(1);
    expect(calls).toHaveLength(4);
    expect(manager.hasLiveRuns()).toBe(true);

    releases[0]();
    await manager.wait(runs[0].runId);
    await Bun.sleep(1);
    expect(manager.run(runs[4].runId)?.status).toBe("running");
    expect(calls).toHaveLength(5);
    for (const release of releases.slice(1)) release();
    await Promise.all(runs.map((run) => manager.wait(run.runId)));
    expect(manager.hasLiveRuns()).toBe(false);
  });

  test("aborting a queued run settles it without ever calling the runner", async () => {
    const root = workspace();
    const { runner, calls, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));

    await manager.abort(runs[4].runId);
    const queued = await manager.wait(runs[4].runId);
    expect(queued?.status).toBe("aborted");
    expect(queued?.output).toBe("cancelled before start");
    expect(calls).toHaveLength(4);

    for (const release of releases) release();
    await Promise.all(runs.slice(0, 4).map((run) => manager.wait(run.runId)));
  });

  test("aborting a running run reaches the child session it attached", async () => {
    const root = workspace();
    let release: () => void = () => {};
    const runner: SubagentRunner = {
      async run(input) {
        input.attach({
          abort: async () => {
            release();
          },
        } as unknown as AgentSession);
        await new Promise<void>((resolve) => {
          release = resolve;
        });
        return { output: "stopped", aborted: true, sessionPath: join(root, "run.jsonl") };
      },
    };
    const manager = new SubagentManager(testHost(root), runner);
    const run = manager.spawn("cap-1", "scout", "stop me");
    await manager.abort(run.runId);
    const settled = await manager.wait(run.runId);
    expect(settled?.status).toBe("aborted");
  });

  test("archiving cancels queued runs without starting another", async () => {
    const root = workspace();
    const { runner, calls, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));

    await manager.archiveCaptain("cap-1");
    expect(calls).toHaveLength(4);
    expect(manager.run(runs[4].runId)?.status).toBe("interrupted");
    expect(manager.run(runs[0].runId)?.status).toBe("interrupted");
    for (const release of releases) release();
    await Promise.all(runs.map((run) => manager.wait(run.runId)));
  });

  test("dispose interrupts every live run and drops the queue", async () => {
    const root = workspace();
    const { runner, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));

    manager.dispose();
    expect(manager.hasLiveRuns()).toBe(false);
    for (const release of releases) release();
    await Promise.all(runs.map((run) => manager.wait(run.runId)));
    // 释放不落名册：活运行原地标 interrupted，内存表随会话清空。
    expect(runs[4]!.status).toBe("interrupted");
    expect(runs[0]!.status).toBe("interrupted");
  });
});

describe("turn cap", () => {
  test("a max_turns run is steered once at the cap and aborted on the next turn", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "capped.md", "name: capped\nmax_turns: 3\n", "capped");
    const actions: string[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        for (let turn = 0; turn < 4; turn++) actions.push(input.onTurn({ continuing: true }));
        return { output: "final", aborted: true, sessionPath: join(root, "run.jsonl") };
      },
    };
    const manager = new SubagentManager(testHost(root), runner);
    const run = manager.spawn("cap-1", "capped", "keep going");
    const settled = await manager.wait(run.runId);
    expect(actions).toEqual(["continue", "continue", "wrap-up", "abort"]);
    expect(settled?.status).toBe("aborted");
  });

  test("a capped run that stops calling tools on the next turn keeps its result", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "capped.md", "name: capped\nmax_turns: 2\n", "capped");
    const actions: string[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        actions.push(input.onTurn({ continuing: true }));
        actions.push(input.onTurn({ continuing: true }));
        actions.push(input.onTurn({ continuing: false }));
        return { output: "verdict: pass", aborted: false, sessionPath: join(root, "run.jsonl") };
      },
    };
    const manager = new SubagentManager(testHost(root), runner);
    const run = manager.spawn("cap-1", "capped", "wrap up");
    const settled = await manager.wait(run.runId);
    expect(actions).toEqual(["continue", "wrap-up", "continue"]);
    expect(settled?.status).toBe("settled");
    expect(settled?.verdict).toBe("pass");
  });

  test("a run that finishes within the cap keeps its result", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "capped.md", "name: capped\nmax_turns: 3\n", "capped");
    const actions: string[] = [];
    const runner: SubagentRunner = {
      async run(input) {
        actions.push(input.onTurn({ continuing: false }));
        actions.push(input.onTurn({ continuing: false }));
        return { output: "verdict: pass", aborted: false, sessionPath: join(root, "run.jsonl") };
      },
    };
    const manager = new SubagentManager(testHost(root), runner);
    const run = manager.spawn("cap-1", "capped", "finish early");
    const settled = await manager.wait(run.runId);
    expect(actions).toEqual(["continue", "continue"]);
    expect(settled?.status).toBe("settled");
    expect(settled?.verdict).toBe("pass");
  });
});

describe("completion delivery", () => {
  function immediateRunner(output = "the result"): SubagentRunner {
    return {
      async run(input) {
        return { output, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
      },
    };
  }

  test("a settle is pushed once at the next turn boundary and then claimed", async () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), immediateRunner());
    const sent: Array<{ batch: SubagentRun[]; triggerTurn: boolean }> = [];
    manager.setDelivery({
      send: (batch, options) => {
        sent.push({ batch, triggerTurn: options.triggerTurn });
        return true;
      },
      isIdle: () => false,
    });

    const run = manager.spawn("cap-1", "scout", "find it");
    await manager.wait(run.runId);
    expect(sent).toHaveLength(0);

    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.batch.map((entry) => entry.runId)).toEqual([run.runId]);
    expect(sent[0]!.batch[0]!.collected).toBe(true);
    expect(manager.run(run.runId)?.collected).toBe(true);

    // 第二次冲刷没有东西：完成消息只交付一次。
    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(1);
  });

  test("list_agents claims before the push, so the result is not repeated", async () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), immediateRunner());
    const sent: SubagentRun[][] = [];
    manager.setDelivery({
      send: (batch) => {
        sent.push(batch);
        return true;
      },
      isIdle: () => false,
    });
    const run = manager.spawn("cap-1", "scout", "find it");
    await manager.wait(run.runId);
    manager.claim([run.runId]);
    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(0);
  });

  test("a rejected send restores the run to pending", async () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), immediateRunner());
    let accept = false;
    const sent: SubagentRun[][] = [];
    manager.setDelivery({
      send: (batch) => {
        if (!accept) return false;
        sent.push(batch);
        return true;
      },
      isIdle: () => false,
    });
    const run = manager.spawn("cap-1", "scout", "find it");
    await manager.wait(run.runId);
    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(0);
    expect(manager.run(run.runId)?.collected).toBe(false);

    accept = true;
    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(1);
    expect(sent[0]![0]!.runId).toBe(run.runId);
  });

  test("an idle captain is woken once, with triggerTurn", async () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), immediateRunner());
    const sent: Array<{ triggerTurn: boolean }> = [];
    manager.setDelivery({
      send: (_batch, options) => {
        sent.push({ triggerTurn: options.triggerTurn });
        return true;
      },
      isIdle: () => true,
    });
    const run = manager.spawn("cap-1", "scout", "find it");
    await manager.wait(run.runId);
    await Bun.sleep(1);
    expect(sent).toEqual([{ triggerTurn: true }]);
  });

  test("a waiter claims before the deferred wake, so the result is not repeated", async () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), immediateRunner());
    const sent: SubagentRun[][] = [];
    manager.setDelivery({ send: (batch) => (sent.push(batch), true), isIdle: () => true });

    const run = manager.spawn("cap-1", "scout", "wait for me");
    const settled = await manager.wait(run.runId);
    // 调用方在 wait 落定的同一微任务链里读结果并认领；空闲唤醒排在定时器
    // 上，落在其后，所以不会再推同一条。
    manager.claim([run.runId]);
    await Bun.sleep(1);
    expect(sent).toHaveLength(0);
    expect(settled?.status).toBe("settled");
    expect(manager.run(run.runId)?.collected).toBe(true);
  });

  test("a user-stopped run is recorded but not pushed", async () => {
    const root = workspace();
    const { runner, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const sent: SubagentRun[][] = [];
    manager.setDelivery({ send: (batch) => (sent.push(batch), true), isIdle: () => false });
    const run = manager.spawn("cap-1", "scout", "stop me");
    await manager.abort(run.runId);
    releases[0]!();
    await manager.wait(run.runId);
    manager.flushCompletions({ triggerTurn: false });
    expect(manager.run(run.runId)?.status).toBe("aborted");
    expect(sent).toHaveLength(0);
  });

  test("dispatch and delivery arrive as captain notes", async () => {
    const root = workspace();
    const notes: Array<{ kind: string; text: string; data: unknown }> = [];
    const manager = new SubagentManager(
      testHost(root, {
        appendCaptainNote: (kind, text, data) => notes.push({ kind, text, data }),
      }),
      immediateRunner("output"),
    );
    manager.setDelivery({ send: () => true, isIdle: () => false });
    const run = manager.spawn("cap-1", "scout", "find it");
    await manager.wait(run.runId);
    expect(notes.map((note) => note.kind)).toEqual(["dispatch", "delivery"]);
    expect(notes[0]!.text).toContain(run.runId);
    expect(notes[1]!.data).toMatchObject({ runId: run.runId, status: "settled", summary: "output" });
  });

  test("the completion message becomes user content in the provider context", () => {
    // pi 1.5.0 语义，钉住：`convertToLlm` 把 custom message 映射成 user 消息。
    // 这就是交付能用 sendMessage 而不是只给 UI 看的队列的原因；升级若改了
    // 这条语义，这里会失败。
    const batch: SubagentRun[] = [
      {
        runId: "run-1",
        captainId: "cap-1",
        agent: "scout",
        task: "find the flag",
        status: "settled",
        startedAt: 1,
        output: "the flag is here",
      },
    ];
    const text = formatCompletionBatch(batch);
    const message = {
      role: "custom",
      customType: "zu.subagent.completion",
      content: [{ type: "text", text }],
      display: true,
      details: { runs: ["run-1"] },
      timestamp: new Date().toISOString(),
    };
    const context = convertToLlm([message as never]);
    expect(context).toHaveLength(1);
    expect((context[0] as { role?: string }).role).toBe("user");
    expect(JSON.stringify(context[0])).toContain("the flag is here");
  });
});

describe("lineage", () => {
  test("the state root follows STEER_STATE_DIR when the app injects it", () => {
    const root = workspace();
    const previousStateDir = process.env.STEER_STATE_DIR;
    const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
    const captainDir = join(root, "steer", "subagents", "cap-1");
    mkdirSync(captainDir, { recursive: true });
    const sessionFile = join(captainDir, "123_run-abc.jsonl");
    writeFileSync(sessionFile, "");
    process.env.STEER_STATE_DIR = join(root, "steer");
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    try {
      expect(deriveSubagentSessionFile("cap-1", "run-abc")).toBe(sessionFile);
    } finally {
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
      if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
      else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    }
  });

  test("a lost index path is recovered from the run id suffix", () => {
    const root = workspace();
    const captainDir = join(root, "zu", "subagents", "cap-1");
    mkdirSync(captainDir, { recursive: true });
    writeFileSync(join(captainDir, "20260101T000000_run-abc.jsonl"), "");
    expect(deriveSubagentSessionFile("cap-1", "run-abc", { root: captainDir })).toBe(
      join(captainDir, "20260101T000000_run-abc.jsonl"),
    );
    expect(deriveSubagentSessionFile("cap-1", "run-missing", { root: captainDir })).toBeUndefined();
    expect(deriveSubagentSessionFile("cap-1", "run-abc", { sessionPath: "/index/path.jsonl", root: captainDir })).toBe(
      "/index/path.jsonl",
    );
  });

  test("settled runs land in the state directory index and survive a re-read", () => {
    const root = workspace();
    const stateDir = join(root, "state");
    const run: SubagentRun = {
      runId: "run-abc",
      captainId: "cap-1",
      agent: "scout",
      task: "found",
      status: "settled",
      startedAt: 1,
      output: "done",
      sessionPath: join(root, "123_run-abc.jsonl"),
    };
    saveSettledRun(stateDir, run);
    expect(readSettledRuns(stateDir)).toEqual([run]);
    // 同 runId 覆盖写，不是再追加一条。
    saveSettledRun(stateDir, { ...run, status: "aborted", output: "stopped" });
    expect(readSettledRuns(stateDir)).toHaveLength(1);
    expect(readSettledRuns(stateDir)[0]!.status).toBe("aborted");
    const raw = JSON.parse(readFileSync(join(stateDir, "subagents", "index.json"), "utf8")) as { v?: number };
    expect(raw.v).toBe(1);
  });

  test("a settled run with no session file is an explicit error, not an empty list", () => {
    const root = workspace();
    const host = testHost(root);
    const manager = new SubagentManager(host, {
      async run() {
        return { output: "", aborted: false, sessionPath: "" };
      },
    });
    host.saveSettled({
      runId: "run-lost",
      captainId: "cap-1",
      agent: "scout",
      task: "gone",
      status: "settled",
      startedAt: 1,
    });
    expect(() => manager.transcript("run-lost")).toThrow(/not recoverable/);
  });

  test("a queued run has an empty transcript, not a missing file", async () => {
    const root = workspace();
    const { runner, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));
    expect(manager.transcript(runs[4]!.runId).messages).toEqual([]);
    for (const release of releases) release();
  });

  test("a settled run whose index lost its path reads from the run id suffix", () => {
    const root = workspace();
    const host = testHost(root);
    const dir = join(root, "agent", "..", "zu", "subagents", "cap-1");
    mkdirSync(dir, { recursive: true });
    SessionManager.create(root, dir, { id: "run-abc" }).appendMessage({
      role: "user",
      content: [{ type: "text", text: "hello" }],
      timestamp: Date.now(),
    } as never);
    host.saveSettled({
      runId: "run-abc",
      captainId: "cap-1",
      agent: "scout",
      task: "found",
      status: "settled",
      startedAt: 1,
    });
    const manager = new SubagentManager(host);
    const data = manager.transcript("run-abc");
    expect(data.messages.map((message) => message.text)).toEqual(["hello"]);
  });
});

describe("depth defence", () => {
  test("the real runner excludes dispatch and list_agents and loads no extensions", async () => {
    const root = workspace();
    const captured: Array<Record<string, unknown>> = [];
    const serviceOptions: Array<Record<string, unknown>> = [];
    const runner = createSubagentRunner(
      { agentDir: join(root, "agent") },
      {
        createServices: async (options) => {
          serviceOptions.push(options as unknown as Record<string, unknown>);
          return {} as never;
        },
        createSession: async (options) => {
          captured.push(options as unknown as Record<string, unknown>);
          return {
            session: {
              state: { messages: [] },
              prompt: async () => {},
              subscribe: () => () => {},
              dispose: () => {},
            } as unknown as AgentSession,
          };
        },
      },
    );
    await runner.run({
      run: {
        runId: "run-1",
        captainId: "cap-1",
        agent: "worker",
        task: "t",
        status: "running",
        startedAt: 1,
      },
      captain: captain(root),
      definition: {
        name: "worker",
        description: "",
        systemPrompt: "you are a worker",
        source: "builtin",
      },
      task: "t",
      resume: false,
      onTurn: () => "continue",
      attach: () => {},
    });
    expect(captured[0]!.excludeTools).toEqual(["dispatch", "list_agents"]);
    expect(serviceOptions[0]!.resourceLoaderOptions).toEqual({
      noExtensions: true,
      appendSystemPrompt: ["you are a worker"],
    });
    // 真实工具面（无 dispatch/list_agents/todo_* 等宿主扩展工具）由
    // runtime-subagents.test.ts 的真 SDK 用例实证。
    expect(captured[0]!.services).toEqual({});
  });
});