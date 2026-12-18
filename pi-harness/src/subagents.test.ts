/**
 * 子代理面（适配本仓库的宿主形状）：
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
  nextExecutionId,
  readSettledRuns,
  saveSettledRun,
  SubagentManager,
  type SubagentCaptain,
  type SubagentHost,
  type SubagentRun,
  type SubagentRunner,
  type SubagentRunnerInput,
} from "./subagents";
import { bundledSkillDir } from "./registry";
import { DEFAULT_TIMEOUT_MINUTES, DISPATCH_RULE } from "./prompt-section";
import { readPlan, todosRoot, writePlan, type TodoFile } from "./todos/core";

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

/**
 * 立刻落定的 runner；交出会话路径，`resume` 才认这条落定记录（它要求索引里有
 * sessionPath 才肯重开）。
 */
function immediateRunner(output = "the result"): SubagentRunner {
  return {
    async run(input) {
      return { output, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
    },
  };
}

/**
 * 可控 runner（世代用例的地基，Q45）：每次执行 attach 一个假子会话（abort 计数、
 * inject 收信），并把终态交回测试放行。世代场景要造「老一代的 runner 还在途时，
 * 新一代占住同一 runId」这种交错，只有测试掌握释放时机才造得出来。
 */
interface HeldChild {
  input: SubagentRunnerInput;
  /** 子会话被要求中止的次数（世代不匹配时必须是 0）。 */
  aborts: number;
  /** 打进这个子会话的消息（inject 的落点）。 */
  injected: string[];
  session: AgentSession;
  /** 测试可改写中止动作：顺手放行终态、或把中止挂起等测试发落。 */
  onAbort: () => void | Promise<void>;
  finish: (output?: string) => void;
  fail: (error?: unknown) => void;
}

function controlledRunner(): { runner: SubagentRunner; children: HeldChild[] } {
  const children: HeldChild[] = [];
  const runner: SubagentRunner = {
    async run(input) {
      let release: (output: string) => void = () => {};
      let refuse: (error: unknown) => void = () => {};
      const gate = new Promise<string>((resolve, reject) => {
        release = resolve;
        refuse = reject;
      });
      const child: HeldChild = {
        input,
        aborts: 0,
        injected: [],
        onAbort: () => {},
        session: {
          abort: async () => {
            child.aborts += 1;
            await child.onAbort();
          },
          sendUserMessage: async (message: string) => {
            child.injected.push(message);
            return true;
          },
          dispose: () => {},
          state: { messages: [] },
        } as unknown as AgentSession,
        finish: (output = `done ${input.task}`) => release(output),
        fail: (error: unknown = new Error("runner exploded")) => refuse(error),
      };
      input.attach(child.session);
      children.push(child);
      return { output: await gate, aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
    },
  };
  return { runner, children };
}

/** 观察点齐全的宿主：日志、名册条目、索引写入与索引本身都可断言。 */
interface SpyHost {
  host: SubagentHost;
  settled: SubagentRun[];
  logs: string[];
  notes: Array<{ kind: string; text: string; data: Record<string, unknown> }>;
  saves: SubagentRun[];
}

function spyHost(root: string): SpyHost {
  const settled: SubagentRun[] = [];
  const logs: string[] = [];
  const notes: SpyHost["notes"] = [];
  const saves: SubagentRun[] = [];
  const host: SubagentHost = {
    agentDir: join(root, "agent"),
    log: (message) => {
      logs.push(message);
    },
    captainFor: (id) => (id === "cap-1" ? captain(root, id) : undefined),
    settledRuns: () => settled,
    saveSettled: (run) => {
      saves.push({ ...run });
      const index = settled.findIndex((entry) => entry.runId === run.runId);
      if (index >= 0) settled[index] = { ...run };
      else settled.push({ ...run });
    },
    appendCaptainNote: (kind, text, data) => {
      notes.push({ kind, text, data: data as Record<string, unknown> });
    },
    projectTrusted: () => true,
  };
  return { host, settled, logs, notes, saves };
}

/** runner 的续体排在 abort 的 await 之后，断言前先放行若干宏任务。 */
const tick = async (): Promise<void> => {
  for (let index = 0; index < 8; index++) await Bun.sleep(0);
};

/**
 * 造出 Q45 的主场景：spawn 后归档（此时 runner 还在途，于是这一代由 archive 级联
 * 落定），再 resume 用同一个 runId 开新一代。返回两代的世代值、两个在途 child，
 * 供「迟到的控制命令」与「迟到的终态」两类断言共用。
 */
async function supersededRun(root: string): Promise<{
  manager: SubagentManager;
  spies: SpyHost;
  children: HeldChild[];
  runId: string;
  staleExecution: string;
  freshExecution: string;
}> {
  const spies = spyHost(root);
  const { runner, children } = controlledRunner();
  const manager = new SubagentManager(spies.host, runner);
  const first = manager.spawn("cap-1", "scout", "first pass");
  const runId = first.runId;
  const staleExecution = first.execution!;
  // 归档这一代拿不到 sessionPath（runner 还在途），补一个才有会话文件可重开。
  first.sessionPath = join(root, `${runId}.jsonl`);
  await manager.archiveCaptain("cap-1");
  const second = manager.resume("cap-1", runId, "second pass");
  return { manager, spies, children, runId, staleExecution, freshExecution: second.execution! };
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

  test("builtin agents carry default max_turns; timeout_minutes parses, malformed drops to default", () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "slow.md", "name: slow\ntimeout_minutes: 2.5\n", "slow");
    writeAgent(join(agentDir, "agents"), "bad.md", "name: bad\ntimeout_minutes: 0\n", "bad");
    writeAgent(join(agentDir, "agents"), "worse.md", "name: worse\ntimeout_minutes: soon\n", "worse");
    const agents = discoverAgents(root, agentDir, false);
    expect(agents.find((agent) => agent.name === "worker")?.maxTurns).toBe(100);
    for (const name of ["scout", "planner", "reviewer"]) {
      expect(agents.find((agent) => agent.name === name)?.maxTurns).toBe(40);
    }
    expect(agents.find((agent) => agent.name === "slow")?.timeoutMinutes).toBe(2.5);
    expect(agents.find((agent) => agent.name === "bad")?.timeoutMinutes).toBeUndefined();
    expect(agents.find((agent) => agent.name === "worse")?.timeoutMinutes).toBeUndefined();
  });
});

/** 假 ExtensionAPI：只收集 registerTool 的条目，事件注册空转。 */
function fakeExtensionPi() {
  const tools = new Map<
    string,
    {
      description?: string;
      promptSnippet?: string;
      promptGuidelines?: string[];
      execute: (
        toolCallId: string,
        params: Record<string, unknown>,
      ) => Promise<{ content: Array<{ text: string }>; details?: unknown; isError?: boolean }>;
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

  test("等待纪律：全局规则是意图级，工具指南各自点名工具且同源", () => {
    const root = workspace();
    const manager = new SubagentManager(testHost(root), holdRunner().runner);
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);

    // 全局等待规则只住在 zu-dispatch 节：意图判据而非命令黑名单（sleep、
    // watch、轮询只是例子——枚举不完，明天还有 gh watch 等 CI）。
    expect(DISPATCH_RULE).toContain("not a shell command");
    expect(DISPATCH_RULE).toContain("intent, not the command name");
    expect(DISPATCH_RULE).toContain(`${DEFAULT_TIMEOUT_MINUTES} minutes`);
    expect(DISPATCH_RULE).toContain("timeout_minutes");
    expect(DISPATCH_RULE).toContain("frontmatter");
    expect(DISPATCH_RULE).toContain("worktree");
    expect(DISPATCH_RULE).toContain("turn cap exceeded");
    expect(DISPATCH_RULE).toContain("does not wake you");
    // 工具指南扁平进 <rules>，每条自己点名工具（pi docs/extensions.md）；
    // 全局纪律已住 DISPATCH_RULE，这里只留工具自身的参数事实，不逐句复述。
    const dispatchGuidelines = tools.get("dispatch")!.promptGuidelines ?? [];
    expect(dispatchGuidelines.length).toBeGreaterThanOrEqual(2);
    for (const line of dispatchGuidelines) expect(line).toContain("dispatch");
    expect(dispatchGuidelines.join(" ")).toContain("wait=true");
    expect(dispatchGuidelines.join(" ")).toContain("transcript");
    expect(dispatchGuidelines.join(" ")).not.toContain("not a shell command");
    expect(dispatchGuidelines.join(" ")).not.toContain("worktree");
    const listGuidelines = tools.get("list_agents")!.promptGuidelines ?? [];
    for (const line of listGuidelines) expect(line).toContain("list_agents");
    expect(listGuidelines.join(" ")).toContain("stopped by the user");
    // AGENTS.md 与本仓库文案同源：缺省数字与常量绑定，并同步用户中止/转录指针事实。
    const agentsMd = readFileSync(join(import.meta.dir, "..", "..", "AGENTS.md"), "utf8");
    expect(agentsMd).toContain(`${DEFAULT_TIMEOUT_MINUTES}min`);
    expect(agentsMd).toContain("只入册、不唤醒");
    expect(agentsMd).toContain("Transcript");
  });

  test("dispatch(wait:true) surfaces a non-settled run's status and verdict", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "capped.md", "name: capped\nmax_turns: 2\n", "capped");
    const runner: SubagentRunner = {
      async run(input) {
        input.onTurn({ continuing: true });
        input.onTurn({ continuing: true });
        input.onTurn({ continuing: true });
        return { output: "half done", aborted: true, sessionPath: join(root, "run.jsonl") };
      },
    };
    const manager = new SubagentManager(testHost(root), runner);
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);
    const result = await tools.get("dispatch")!.execute("tc-1", { agent: "capped", task: "loop", wait: true });
    expect(result.isError).toBeUndefined();
    expect(result.content[0]!.text).toContain("aborted (turn cap exceeded)");
    expect(result.content[0]!.text).toContain("half done");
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

/**
 * 执行世代（Q45）：`runId` 在 resume 时沿用，所以它答不出「哪一代执行」。
 * 这一组钉住三件事：控制面按世代严格比对、终态面的迟到闸门、投影面的
 * `stopControl` 能力位。交错场景由 `supersededRun` / `controlledRunner` 搭。
 */
describe("execution generation", () => {
  test("spawn and resume each mint a fresh execution under the same runId", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const manager = new SubagentManager(spies.host, immediateRunner());

    const first = manager.spawn("cap-1", "scout", "first pass");
    await manager.wait(first.runId);
    const second = manager.resume("cap-1", first.runId, "second pass");
    await manager.wait(second.runId);

    expect(first.execution).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(second.runId).toBe(first.runId);
    expect(second.execution).toBeTruthy();
    expect(second.execution).not.toBe(first.execution);
    // begin 的两条入口都铸得到：spawn 与 resume 各写一条 dispatch 条目，带自己的世代。
    const dispatches = spies.notes.filter((note) => note.kind === "dispatch");
    expect(dispatches.map((note) => note.text)).toEqual([
      `Dispatched scout · ${first.runId}`,
      `Resumed scout · ${first.runId}`,
    ]);
    expect(dispatches.map((note) => note.data.execution)).toEqual([first.execution, second.execution]);
    // 落定记录承载「产生这条终态的那一代」：同 runId 覆盖写，索引里不会留着老世代。
    expect(spies.settled).toHaveLength(1);
    expect(spies.settled[0]!.execution).toBe(second.execution);
  });

  test("the execution id is freshly minted, not derived from the run id", () => {
    // 钉住「每次执行一个新值」这个契约本身：runId 派生的值看着也能区分两代，
    // 但同一条 runId 的两次 resume 就会撞车。
    const ids = new Set([nextExecutionId(), nextExecutionId(), nextExecutionId()]);
    expect(ids.size).toBe(3);
  });

  test("abort with a stale execution is refused and never touches the live generation", async () => {
    const root = workspace();
    const { manager, spies, children, runId, staleExecution, freshExecution } = await supersededRun(root);
    // 老一代的子会话已被归档级联停过（那是它落定的原因），所以只能看「有没有再被碰」。
    const staleAborts = children[0]!.aborts;

    const refused = await manager.abort(runId, staleExecution);
    expect(refused.reason).toBe(`stale execution for run ${runId}: expected ${staleExecution}, live ${freshExecution}`);
    expect(refused.status).toBe("running");
    expect(manager.hasLiveRuns()).toBe(true);
    expect(manager.run(runId)?.execution).toBe(freshExecution);
    // 迟到的老命令谁也没停掉：老一代不再被碰，新一代一次也没被中止。
    expect(children[0]!.aborts).toBe(staleAborts);
    expect(children[1]!.aborts).toBe(0);
    // 能力位仍然指向新一代（拒受理不改投影）。
    expect(manager.list({ captainId: "cap-1" })[0]!.stopControl).toEqual({ runId, execution: freshExecution });

    // 带对世代就受理：同一个钮的第二次点击按得动。
    const accepted = await manager.abort(runId, freshExecution);
    expect(accepted.reason).toBeUndefined();
    expect(children[1]!.aborts).toBe(1);
    children[1]!.finish("resumed result");
    expect((await manager.wait(runId))?.status).toBe("aborted");

    // 老一代的终态此刻才到，落在闸门上被丢掉。
    children[0]!.finish("late result");
    await tick();
    expect(spies.logs).toContain(
      `subagent terminal dropped: runner result for run ${runId} execution ${staleExecution} is superseded`,
    );
  });

  test("abort with an execution but no live entry is refused", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const manager = new SubagentManager(spies.host, immediateRunner());
    const run = manager.spawn("cap-1", "scout", "already settled");
    await manager.wait(run.runId);

    // 要停的那一代已经不在：不能顺手停掉后来者，也不改已有终态。
    const refused = await manager.abort(run.runId, "execution-that-is-gone");
    expect(refused.reason).toBe(
      `stale execution for run ${run.runId}: expected execution-that-is-gone, live (none)`,
    );
    expect(refused.status).toBe("settled");
    // 不带世代的旧调用面对已落定的运行仍是静默无操作（兼容面）。
    const legacy = await manager.abort(run.runId);
    expect(legacy.reason).toBeUndefined();
    expect(legacy.status).toBe("settled");
    expect(spies.saves).toHaveLength(1);
  });

  test("abort with no execution stops whichever generation holds the runId", async () => {
    const root = workspace();
    const { manager, children, runId } = await supersededRun(root);
    const staleAborts = children[0]!.aborts;

    const accepted = await manager.abort(runId);
    expect(accepted.reason).toBeUndefined();
    expect(accepted.runId).toBe(runId);
    // 不带世代照旧行：中止记在当前占着 runId 的那一代身上，老一代不再被碰。
    expect(children[0]!.aborts).toBe(staleAborts);
    expect(children[1]!.aborts).toBe(1);
    children[1]!.finish("resumed result");
    expect((await manager.wait(runId))?.status).toBe("aborted");
    children[0]!.finish("late result");
    await tick();
  });

  test("a late runner result is dropped instead of overwriting the new execution", async () => {
    const root = workspace();
    const { manager, spies, children, runId, staleExecution, freshExecution } = await supersededRun(root);
    const sent: SubagentRun[][] = [];
    manager.setDelivery({ send: (batch) => (sent.push(batch), true), isIdle: () => false });
    const savesBefore = spies.saves.length;
    const deliveriesBefore = spies.notes.filter((note) => note.kind === "delivery").length;

    children[0]!.finish("late result from the old generation");
    await tick();

    expect(spies.logs).toContain(
      `subagent terminal dropped: runner result for run ${runId} execution ${staleExecution} is superseded`,
    );
    const live = manager.run(runId)!;
    expect(live.status).toBe("running");
    expect(live.execution).toBe(freshExecution);
    expect(live.output).not.toBe("late result from the old generation");
    expect(live.settledAt).toBeUndefined();
    // 迟到终态不入册、不发交付条目、不进 pending。
    expect(spies.saves).toHaveLength(savesBefore);
    expect(spies.notes.filter((note) => note.kind === "delivery")).toHaveLength(deliveriesBefore);
    manager.flushCompletions({ triggerTurn: false });
    expect(sent).toHaveLength(0);

    // 新一代自己落定时照常写自己的世代（闸门不是把门焊死）。
    children[1]!.finish("fresh result");
    const settled = await manager.wait(runId);
    expect(settled?.status).toBe("settled");
    expect(settled?.output).toBe("fresh result");
    expect(spies.settled[0]!.execution).toBe(freshExecution);
  });

  test("a late runner failure is dropped instead of failing the new execution", async () => {
    const root = workspace();
    const { manager, spies, children, runId, staleExecution, freshExecution } = await supersededRun(root);

    children[0]!.fail(new Error("boom in the old generation"));
    await tick();

    expect(spies.logs).toContain(
      `subagent terminal dropped: runner failure for run ${runId} execution ${staleExecution} is superseded`,
    );
    expect(manager.run(runId)?.status).toBe("running");
    expect(manager.run(runId)?.execution).toBe(freshExecution);
    // 老世代的错误既没写状态也没入册：索引里仍是归档那一次落的 interrupted。
    expect(spies.saves).toHaveLength(1);
    expect(spies.settled.every((run) => run.status !== "failed")).toBe(true);

    children[1]!.finish("fresh result");
    await manager.wait(runId);
  });

  test("the gate compares entry identity, so a same-value re-mint is still superseded", async () => {
    const root = workspace();
    const { manager, spies, children, runId, staleExecution } = await supersededRun(root);
    // 把新一代条目的世代值改回老值（同值重铸）。只有条目引用能认出这是换代：
    // 按世代值比的话，老一代的终态会写在新执行身上。这是引用比对与值比对
    // 的唯一可观察差异，所以直接摸 live 表（照 runtime 用例的同类白盒写法）。
    const fresh = (manager as unknown as { live: Map<string, { execution: string }> }).live.get(runId)!;
    fresh.execution = staleExecution;

    children[0]!.finish("late result");
    await tick();

    expect(spies.logs).toContain(
      `subagent terminal dropped: runner result for run ${runId} execution ${staleExecution} is superseded`,
    );
    expect(manager.run(runId)?.status).toBe("running");
    expect(spies.saves).toHaveLength(1);

    children[1]!.finish("fresh result");
    await manager.wait(runId);
  });

  test("archive re-checks the generation after awaiting the child abort", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const { runner, children } = controlledRunner();
    const manager = new SubagentManager(spies.host, runner);
    const first = manager.spawn("cap-1", "scout", "archived while in flight");
    first.sessionPath = join(root, `${first.runId}.jsonl`);
    const child = children[0]!;
    let openGate: () => void = () => {};
    const held = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    // 子会话中止时这一代自己落定了（runner 返回），归档的级联因此必须重新认世代。
    child.onAbort = async () => {
      child.finish("stopped by session");
      await held;
    };

    const archiving = manager.archiveCaptain("cap-1");
    await tick();
    expect(manager.hasLiveRuns()).toBe(false);
    const resumed = manager.resume("cap-1", first.runId, "second pass");
    openGate();
    await archiving;

    // 级联没有再补一次 settle：一次落定 = 一次入册 + 一条交付条目。
    expect(spies.saves.filter((run) => run.status === "interrupted")).toHaveLength(1);
    expect(spies.notes.filter((note) => note.kind === "delivery")).toHaveLength(1);
    // 也没走到 settle 的闸门（复查在进门前就短路了）。
    expect(spies.logs.some((line) => line.includes("terminal dropped"))).toBe(false);
    // 新一代完全不受影响：不被标 interrupted，也不被停掉。
    expect(resumed.status).toBe("running");
    expect(manager.run(first.runId)?.status).toBe("running");
    expect(children[1]!.aborts).toBe(0);
    expect(manager.list({ captainId: "cap-1" })[0]!.stopControl?.execution).toBe(resumed.execution);

    children[1]!.finish("fresh result");
    const settled = await manager.wait(first.runId);
    expect(settled?.status).toBe("settled");
    expect(spies.settled[0]!.execution).toBe(resumed.execution);
  });

  test("dispose drops the terminal of an in-flight run it already cleared", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const { runner, children } = controlledRunner();
    const manager = new SubagentManager(spies.host, runner);
    const first = manager.spawn("cap-1", "scout", "in flight at dispose");
    const second = manager.spawn("cap-1", "scout", "also in flight");
    const executions = [first.execution!, second.execution!];

    manager.dispose();
    // dispose 先清空 live：随后到达的终态（成功与抛错两条路）必然被丢掉。
    children[0]!.finish("too late");
    children[1]!.fail(new Error("too late too"));
    await tick();

    expect(spies.logs).toContain(
      `subagent terminal dropped: runner result for run ${first.runId} execution ${executions[0]} is superseded`,
    );
    expect(spies.logs).toContain(
      `subagent terminal dropped: runner failure for run ${second.runId} execution ${executions[1]} is superseded`,
    );
    expect(spies.saves).toHaveLength(0);
    expect(spies.notes.filter((note) => note.kind === "delivery")).toHaveLength(0);
    expect(manager.list({ captainId: "cap-1" })).toHaveLength(0);
  });

  test("list gives stopControl only to a live run that can still be stopped", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const { runner, children } = controlledRunner();
    const manager = new SubagentManager(spies.host, runner);
    const run = manager.spawn("cap-1", "scout", "live");
    const execution = run.execution!;

    // live 且还能停：给能力位，指向这一代。
    const projection = manager.list({ captainId: "cap-1" })[0]!;
    expect(projection.stopControl).toEqual({ runId: run.runId, execution });
    // 投影是拷贝，不是管理器的内部对象：改它不会动在飞的事实。
    projection.status = "failed";
    expect(manager.run(run.runId)?.status).toBe("running");

    // aborted 旗标已置上（会话中止在途）就不再给第二个 Stop。
    await manager.abort(run.runId);
    const stopping = manager.list({ captainId: "cap-1" })[0]!;
    expect(stopping.stopControl).toBeUndefined();
    expect(stopping.execution).toBe(execution);

    // 落定行永远不带。
    children[0]!.finish("done");
    const settled = await manager.wait(run.runId);
    expect(settled?.stopControl).toBeUndefined();
    expect(manager.list({ captainId: "cap-1" })[0]!.stopControl).toBeUndefined();
  });

  test("list strips a stopControl that leaked into the settled index", () => {
    const root = workspace();
    const spies = spyHost(root);
    // 别的写入方或旧版本在索引里塞了能力位：投影必须剥掉，不能画出一个
    // 语义不确定的钮（这条记录的 status 还是 running 形状）。
    spies.host.saveSettled({
      runId: "run-dirty",
      captainId: "cap-1",
      agent: "scout",
      task: "stale index row",
      status: "running",
      startedAt: 1,
      stopControl: { runId: "run-dirty", execution: "execution-from-the-index" },
    });
    const manager = new SubagentManager(spies.host, {
      async run() {
        throw new Error("unused");
      },
    });

    const row = manager.list({ captainId: "cap-1" }).find((run) => run.runId === "run-dirty")!;
    expect(row.stopControl).toBeUndefined();
    expect(row.status).toBe("running");
    // 能力位不属于记录：投影也不反写入索引。
    expect(spies.settled[0]!.stopControl).toEqual({ runId: "run-dirty", execution: "execution-from-the-index" });
  });

  test("run()/wait() strip projection fields leaked into the settled index", async () => {
    const root = workspace();
    const spies = spyHost(root);
    // dispatch 工具应答与 wait() 走 run() 单条读口：与 list() 同一威胁模型，
    // 索引混进的旧投影不得从这里递出（评审修复的回归网）。
    spies.host.saveSettled({
      runId: "run-dirty-read",
      captainId: "cap-1",
      agent: "scout",
      task: "stale index row",
      status: "settled",
      startedAt: 1,
      settledAt: 2,
      verdict: "ok",
      output: "done",
      stopControl: { runId: "run-dirty-read", execution: "execution-from-the-index" },
      plan: { v: 1, todos: [{ id: "t-z", title: "stale", status: "done", origin: "agent" }], groups: [] },
    });
    const manager = new SubagentManager(spies.host, {
      async run() {
        throw new Error("unused");
      },
    });

    expect(manager.run("run-dirty-read")?.stopControl).toBeUndefined();
    expect(manager.run("run-dirty-read")?.plan).toBeUndefined();
    const waited = await manager.wait("run-dirty-read");
    expect(waited?.stopControl).toBeUndefined();
    expect(waited?.plan).toBeUndefined();
    expect(manager.run("run-missing")).toBeUndefined();
  });

  test("resume() rebuilds the record from a projection-stripped settled copy", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const { runner } = controlledRunner();
    // 落定索引里的旧字段不得随 resume 重进新记录（否则随新执行落定回索引）。
    spies.host.saveSettled({
      runId: "run-dirty-resume",
      captainId: "cap-1",
      agent: "scout",
      task: "first pass",
      status: "settled",
      startedAt: 1,
      settledAt: 2,
      sessionPath: join(root, "run-dirty-resume.jsonl"),
      stopControl: { runId: "run-dirty-resume", execution: "execution-from-the-index" },
      plan: { v: 1, todos: [{ id: "t-y", title: "stale", status: "done", origin: "agent" }], groups: [] },
    });
    const manager = new SubagentManager(spies.host, runner);
    const resumed = manager.resume("cap-1", "run-dirty-resume", "second pass");
    expect(resumed.stopControl).toBeUndefined();
    expect(resumed.plan).toBeUndefined();
    await manager.abort(resumed.runId);
  });

  describe("per-run plan projection (issue_19 阶段 A)", () => {
    /** 宿主带上显式状态根：子会话计划落在 `<stateDir>/todos/<runId>.json`。 */
    function planHost(root: string): SpyHost {
      const spies = spyHost(root);
      spies.host.stateDir = join(root, "state");
      return spies;
    }

    /** 子会话的一份计划：散件草稿 + 一个组，done 项带完成记录（投影应裁掉）。 */
    const childPlan: TodoFile = {
      v: 1,
      todos: [{ id: "t-1", title: "loose draft", status: "pending", origin: "user" }],
      groups: [
        {
          id: "g-1",
          title: "research pricing",
          todos: [
            {
              id: "t-2",
              title: "fetch pages",
              status: "done",
              origin: "agent",
              note: "details",
              summary: "fetched three",
              verification: "checked links",
              commitSubject: "feat: pricing",
            },
            { id: "t-3", title: "build table", status: "in_progress", origin: "agent", note: "working" },
            { id: "t-4", title: "summarize", status: "pending", origin: "agent" },
          ],
        },
      ],
    };

    /** 投影期望：与 TodoFile 同构，条目裁到 id/标题/状态/来源（完成记录不进名册）。 */
    const trimmed: TodoFile = {
      v: 1,
      todos: [{ id: "t-1", title: "loose draft", status: "pending", origin: "user" }],
      groups: [
        {
          id: "g-1",
          title: "research pricing",
          todos: [
            { id: "t-2", title: "fetch pages", status: "done", origin: "agent" },
            { id: "t-3", title: "build table", status: "in_progress", origin: "agent" },
            { id: "t-4", title: "summarize", status: "pending", origin: "agent" },
          ],
        },
      ],
    };

    test("list projects the child's plan read-only, trimmed to state+title", () => {
      const root = workspace();
      const spies = planHost(root);
      const manager = new SubagentManager(spies.host, holdRunner().runner);
      const run = manager.spawn("cap-1", "scout", "research");
      writePlan(run.runId, childPlan, todosRoot(spies.host.stateDir!));

      const row = manager.list({ captainId: "cap-1" }).find((entry) => entry.runId === run.runId)!;
      expect(row.plan).toEqual(trimmed);
      // 当前项 = 唯一 in_progress（单车道规则），ticker 据此取帧。
      const items = [...row.plan!.todos, ...row.plan!.groups.flatMap((group) => group.todos)];
      expect(items.filter((todo) => todo.status === "in_progress").map((todo) => todo.title)).toEqual(["build table"]);
      // 进度可推导：done 1 / 共 4。
      expect(items.filter((todo) => todo.status === "done")).toHaveLength(1);
      expect(items).toHaveLength(4);
    });

    test("plan projection is absent when the child has no plan (missing or empty file)", () => {
      const root = workspace();
      const spies = planHost(root);
      const manager = new SubagentManager(spies.host, holdRunner().runner);
      const run = manager.spawn("cap-1", "scout", "no plan");
      // 未建计划文件：缺席。
      expect(manager.list({ captainId: "cap-1" })[0]!.plan).toBeUndefined();
      // 空计划（无任何条目与组）：同样缺席，不画 0/0 空计划。
      writePlan(run.runId, { v: 1, todos: [], groups: [] }, todosRoot(spies.host.stateDir!));
      expect(manager.list({ captainId: "cap-1" })[0]!.plan).toBeUndefined();
    });

    test("plan projection is read-only: list never writes the child's plan store", () => {
      const root = workspace();
      const spies = planHost(root);
      const manager = new SubagentManager(spies.host, holdRunner().runner);
      const run = manager.spawn("cap-1", "scout", "read only");
      const rootDir = todosRoot(spies.host.stateDir!);
      writePlan(run.runId, childPlan, rootDir);
      const before = readFileSync(join(rootDir, `${run.runId}.json`), "utf8");
      manager.list({ captainId: "cap-1" });
      manager.list({ captainId: "cap-1" });
      // 文件逐字节不变；完成记录仍在存储里（投影只是裁剪，不改源）。
      expect(readFileSync(join(rootDir, `${run.runId}.json`), "utf8")).toBe(before);
      expect(readPlan(run.runId, rootDir).groups[0]!.todos[0]!.summary).toBe("fetched three");
    });

    test("plan projection follows current facts on each list (no stale cache)", () => {
      const root = workspace();
      const spies = planHost(root);
      const manager = new SubagentManager(spies.host, holdRunner().runner);
      const run = manager.spawn("cap-1", "scout", "fresh");
      const rootDir = todosRoot(spies.host.stateDir!);
      writePlan(run.runId, childPlan, rootDir);
      expect(manager.list({ captainId: "cap-1" })[0]!.plan).toEqual(trimmed);
      // 子会话把当前项做完：下一次 list 立刻反映，不吃陈旧投影。
      const advanced: TodoFile = {
        ...childPlan,
        groups: [
          {
            ...childPlan.groups[0]!,
            todos: childPlan.groups[0]!.todos.map((todo) =>
              todo.id === "t-3" ? { ...todo, status: "done" as const } : todo,
            ),
          },
        ],
      };
      writePlan(run.runId, advanced, rootDir);
      const row = manager.list({ captainId: "cap-1" })[0]!;
      const items = [...row.plan!.todos, ...row.plan!.groups.flatMap((group) => group.todos)];
      expect(items.find((todo) => todo.id === "t-3")!.status).toBe("done");
      expect(items.some((todo) => todo.status === "in_progress")).toBe(false);
    });

    test("plan projection is not persisted; settled run still projects from the persisting file", async () => {
      const root = workspace();
      const spies = planHost(root);
      const { runner, releases } = holdRunner();
      const manager = new SubagentManager(spies.host, runner);
      const run = manager.spawn("cap-1", "scout", "settle");
      writePlan(run.runId, childPlan, todosRoot(spies.host.stateDir!));
      releases[0]!();
      await manager.wait(run.runId);
      await tick();
      // 索引记录不带投影字段（投影不属于记录）。
      expect(spies.settled[0]!.plan).toBeUndefined();
      expect(spies.saves.every((saved) => saved.plan === undefined)).toBe(true);
      // 子会话已 dispose，但计划文件仍在盘上：落定行仍现读投影（终态进度可呈现）。
      expect(manager.list({ captainId: "cap-1" })[0]!.plan).toEqual(trimmed);
    });

    test("list strips a stale plan leaked into the settled index and re-projects fresh", () => {
      const root = workspace();
      const spies = planHost(root);
      const stale: TodoFile = { v: 1, todos: [{ id: "t-x", title: "stale", status: "done", origin: "agent" }], groups: [] };
      spies.host.saveSettled({
        runId: "run-dirty-plan",
        captainId: "cap-1",
        agent: "scout",
        task: "stale plan row",
        status: "settled",
        startedAt: 1,
        plan: stale,
      });
      const manager = new SubagentManager(spies.host, { async run() { throw new Error("unused"); } });
      // 无计划文件：陈旧投影被剥掉，现读成缺席（不是索引里那份）。
      const row = manager.list({ captainId: "cap-1" }).find((entry) => entry.runId === "run-dirty-plan")!;
      expect(row.plan).toBeUndefined();
      // 投影不反写索引：索引里那份陈旧值原样还在（不被投影改写）。
      expect(spies.settled[0]!.plan).toEqual(stale);
    });

    test("a hostile runId degrades to an absent plan (readPlan contained)", () => {
      const root = workspace();
      const spies = planHost(root);
      // 非法 runId（路径穿越形状）不得让 list() 抛错：planPath 在 try 内，
      // 读不到/越界一律缺席（评审补的降级断言，钉住 readPlan 全函数性）。
      spies.host.saveSettled({
        runId: "../../escape",
        captainId: "cap-1",
        agent: "scout",
        task: "bad id row",
        status: "settled",
        startedAt: 1,
      });
      const manager = new SubagentManager(spies.host, {
        async run() {
          throw new Error("unused");
        },
      });
      const row = manager.list({ captainId: "cap-1" }).find((entry) => entry.runId === "../../escape")!;
      expect(row.plan).toBeUndefined();
    });

    test("version compat: an old settled record without plan still lists (absent projection)", () => {
      const root = workspace();
      const spies = planHost(root);
      spies.host.saveSettled({
        runId: "run-old",
        captainId: "cap-1",
        agent: "scout",
        task: "old record",
        status: "settled",
        startedAt: 1,
      });
      const manager = new SubagentManager(spies.host, { async run() { throw new Error("unused"); } });
      const row = manager.list({ captainId: "cap-1" }).find((entry) => entry.runId === "run-old")!;
      expect(row.runId).toBe("run-old");
      expect(row.plan).toBeUndefined();
    });
  });

  test("inject refuses a stale execution and reaches the current one", async () => {
    const root = workspace();
    const { manager, children, runId, staleExecution, freshExecution } = await supersededRun(root);

    await expect(manager.inject(runId, "message for the old run", staleExecution)).rejects.toThrow(
      /stale execution/,
    );
    expect(children[1]!.injected).toEqual([]);

    await manager.inject(runId, "message for the current run", freshExecution);
    expect(children[1]!.injected).toEqual(["message for the current run"]);

    // 不带世代的旧调用面照旧打进当前会话。
    await manager.inject(runId, "legacy steer");
    expect(children[1]!.injected).toEqual(["message for the current run", "legacy steer"]);

    children[1]!.finish("fresh result");
    children[0]!.finish("late result");
    await tick();
  });

  test("the delivery note carries the execution that produced the terminal", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const manager = new SubagentManager(spies.host, immediateRunner("the result"));
    const first = manager.spawn("cap-1", "scout", "find it");
    await manager.wait(first.runId);

    const deliveries = () => spies.notes.filter((note) => note.kind === "delivery");
    expect(deliveries()[0]!.data).toMatchObject({
      runId: first.runId,
      status: "settled",
      summary: "the result",
      execution: first.execution,
    });

    const second = manager.resume("cap-1", first.runId, "again");
    await manager.wait(second.runId);
    expect(deliveries()).toHaveLength(2);
    // 页面据此不会把新一代当成已落定：终态条目说的是哪一代就写哪一代。
    expect(deliveries()[1]!.data.execution).toBe(second.execution);
    expect(deliveries()[1]!.data.execution).not.toBe(first.execution);
  });

  test("dispatch action=abort refuses a stale execution and says why", async () => {
    const root = workspace();
    const { manager, children, runId, staleExecution, freshExecution } = await supersededRun(root);
    const staleAborts = children[0]!.aborts;
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);

    const refused = await tools.get("dispatch")!.execute("tc-1", {
      action: "abort",
      runId,
      execution: staleExecution,
    });
    // 拒受理的原因必须让模型看见（isError + 正文就是那句理由）。
    expect(refused.isError).toBe(true);
    expect(refused.content[0]!.text).toBe(
      `stale execution for run ${runId}: expected ${staleExecution}, live ${freshExecution}`,
    );
    expect(refused.details).toMatchObject({
      runId,
      status: "running",
      reason: expect.stringContaining("stale execution"),
    });
    expect(children[0]!.aborts).toBe(staleAborts);
    expect(children[1]!.aborts).toBe(0);

    const accepted = await tools.get("dispatch")!.execute("tc-2", {
      action: "abort",
      runId,
      execution: freshExecution,
    });
    expect(accepted.isError).toBeUndefined();
    expect(accepted.content[0]!.text).toBe(`aborted ${runId}`);
    expect(children[1]!.aborts).toBe(1);

    // inject 同一道校验：世代不对就是错，不会打进重开的新一代话。
    const injected = await tools.get("dispatch")!.execute("tc-3", {
      action: "inject",
      runId,
      message: "old steer",
      execution: staleExecution,
    });
    expect(injected.isError).toBe(true);
    expect(injected.content[0]!.text).toContain("stale execution");
    expect(children[1]!.injected).toEqual([]);

    children[1]!.finish("fresh result");
    children[0]!.finish("late result");
    await tick();
  });

  test("list_agents prints each execution and marks only stoppable rows", async () => {
    const root = workspace();
    const spies = spyHost(root);
    const { runner, children } = controlledRunner();
    const manager = new SubagentManager(spies.host, runner);
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);
    const list = async (): Promise<string> => (await tools.get("list_agents")!.execute("tc", {})).content[0]!.text;
    const lineFor = (text: string, runId: string): string =>
      text.split("\n").find((line) => line.startsWith(runId)) ?? "";

    // 索引里一条没有世代的旧记录（重启前的落定行）。
    spies.host.saveSettled({
      runId: "run-legacy",
      captainId: "cap-1",
      agent: "scout",
      task: "legacy row",
      status: "settled",
      startedAt: 1,
    });
    const run = manager.spawn("cap-1", "scout", "find it");

    const liveText = await list();
    const liveLine = lineFor(liveText, run.runId);
    expect(liveLine).toContain(`execution=${run.execution}`);
    expect(liveLine).toContain(" [stoppable]");
    expect(liveText).toContain("run-legacy scout settled execution=unknown");
    expect(lineFor(liveText, "run-legacy")).not.toContain("[stoppable]");

    // 落定行：还报世代，但不再可停。
    children[0]!.finish("done");
    await manager.wait(run.runId);
    const settledLine = lineFor(await list(), run.runId);
    expect(settledLine).toContain(`execution=${run.execution}`);
    expect(settledLine).not.toContain("[stoppable]");
  });

  test("the dispatch tool description teaches the model about the generation", () => {
    const root = workspace();
    const manager = new SubagentManager(spyHost(root).host, immediateRunner());
    const { pi, tools } = fakeExtensionPi();
    dispatchExtension(manager, "cap-1")(pi);
    expect(tools.get("dispatch")!.description).toContain("execution");
    expect(tools.get("list_agents")!.description).toContain("execution");
    expect(tools.get("list_agents")!.description).toContain("[stoppable]");
  });
});

/**
 * per-dispatch 覆写（`_zu/subagents/dispatch` 的 model/thinking）：只作用于这一
 * 次 spawn 的优先级链——本次覆写 > 本对话 override > frontmatter > captain
 * 默认。链上前三级的断言照 runtime-loadout.test.ts 的同类写法（捕获传给
 * runner 的有效定义），最后一级走真 runner 的接缝实证。
 */
describe("per-dispatch override", () => {
  function capturingRunner(): { runner: SubagentRunner; inputs: SubagentRunnerInput[] } {
    const inputs: SubagentRunnerInput[] = [];
    return {
      inputs,
      runner: {
        async run(input) {
          inputs.push(input);
          return { output: "done", aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
        },
      },
    };
  }

  test("per-dispatch beats conversation override beats frontmatter; fields merge per name", async () => {
    const root = workspace();
    const agentsDir = join(root, "agent", "agents");
    writeAgent(agentsDir, "loader.md", "name: loader\nmodel: def/def-model\nthinking: low\n", "load things");
    const { runner, inputs } = capturingRunner();
    const manager = new SubagentManager(spyHost(root).host, runner);

    // 会话级 override 与本次覆写同时在场：本次赢，且按字段合并——只给 model
    // 时 thinking 仍从会话级沿用，反之亦然。
    manager.applyAgentOverrides({ loader: { model: "conv/conv-model", thinking: "medium" } });
    const first = manager.spawn("cap-1", "loader", "one", { model: "per/per-model" });
    await manager.wait(first.runId);
    expect(inputs[0]!.definition.model).toBe("per/per-model");
    expect(inputs[0]!.definition.thinking).toBe("medium");
    const second = manager.spawn("cap-1", "loader", "two", { thinking: "high" });
    await manager.wait(second.runId);
    expect(inputs[1]!.definition.model).toBe("conv/conv-model");
    expect(inputs[1]!.definition.thinking).toBe("high");

    // 不带本次覆写：旧链原样（会话级 override > frontmatter）
    const third = manager.spawn("cap-1", "loader", "three");
    await manager.wait(third.runId);
    expect(inputs[2]!.definition.model).toBe("conv/conv-model");
    expect(inputs[2]!.definition.thinking).toBe("medium");

    // 清掉会话级再不带本次覆写：frontmatter
    manager.applyAgentOverrides({ loader: null });
    const fourth = manager.spawn("cap-1", "loader", "four");
    await manager.wait(fourth.runId);
    expect(inputs[3]!.definition.model).toBe("def/def-model");
    expect(inputs[3]!.definition.thinking).toBe("low");

    // 本次覆写不进会话级 override map：下一次同名派发不带字段就照旧
    const fifth = manager.spawn("cap-1", "loader", "five", { model: "per/per-model", thinking: "max" });
    await manager.wait(fifth.runId);
    const sixth = manager.spawn("cap-1", "loader", "six");
    await manager.wait(sixth.runId);
    expect(inputs[5]!.definition.model).toBe("def/def-model");
    expect(inputs[5]!.definition.thinking).toBe("low");
  });

  test("captain default still applies below the chain (real runner seam)", async () => {
    const root = workspace();
    const captainModel = { provider: "cap-provider", id: "cap-model" };
    const captainSession = {
      sessionFile: "",
      model: captainModel,
      thinkingLevel: "medium",
      modelRuntime: undefined,
    };
    const host = testHost(root, {
      captainFor: (id) => ({
        id,
        path: join(root, "captain.jsonl"),
        cwd: root,
        session: captainSession as unknown as AgentSession,
      }),
    });
    const captured: Array<Record<string, unknown>> = [];
    const runner = createSubagentRunner({ agentDir: join(root, "agent") }, {
      createServices: async () => ({ agentDir: join(root, "agent") }) as never,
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
    });
    const manager = new SubagentManager(host, runner);

    // 本次覆写只给 thinking：模型仍走 captain 默认（定义与两级 override 都无 model）
    const first = manager.spawn("cap-1", "worker", "one", { thinking: "high" });
    await manager.wait(first.runId);
    expect(captured[0]!.thinkingLevel).toBe("high");
    expect(captured[0]!.model).toBe(captainModel);

    // 什么都不覆写：captain 默认原样（省略字段 = 旧行为）
    const second = manager.spawn("cap-1", "worker", "two");
    await manager.wait(second.runId);
    expect(captured[1]!.thinkingLevel).toBe("medium");
    expect(captured[1]!.model).toBe(captainModel);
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
    // 轮数到顶与用户手动 abort 区分：verdict 记 "turn cap exceeded"。
    expect(settled?.verdict).toBe("turn cap exceeded");
    expect(formatCompletionBatch([settled!])).toContain("aborted (turn cap exceeded)");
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
    // 正常落定不印 "(completed)" 尾巴（缺省 verdict 与 settled 同义）；reviewer 的 verdict 仍可见。
    const completion = formatCompletionBatch([settled!]);
    expect(completion).toContain("· settled (pass)");
    expect(completion).not.toContain("(completed)");
  });
});

describe("run watchdog", () => {
  /** 收完成消息的 promise：比轮询稳，不靠猜定时器什么时候跑完。 */
  function deliveryProbe() {
    const sent: Array<{ batch: SubagentRun[]; triggerTurn: boolean }> = [];
    let resolveSent: () => void = () => {};
    const sentOnce = new Promise<void>((resolve) => {
      resolveSent = resolve;
    });
    const binding = {
      send: (batch: SubagentRun[], options: { triggerTurn: boolean }) => {
        sent.push({ batch, triggerTurn: options.triggerTurn });
        resolveSent();
        return true;
      },
      isIdle: () => true,
    };
    return { sent, sentOnce, binding };
  }

  test("a run past timeout_minutes settles failed (timeout), wakes the captain with a transcript pointer, and drops the late runner result", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    // 0.005 分钟 = 300ms：看门狗是 wall-clock 定时器，测试不等一分钟。
    writeAgent(join(agentDir, "agents"), "slow.md", "name: slow\ntimeout_minutes: 0.005\n", "slow");
    const stateDir = join(root, "state");
    const spies = spyHost(root);
    spies.host.stateDir = stateDir;
    const held = holdRunner();
    const manager = new SubagentManager(spies.host, held.runner);
    const probe = deliveryProbe();
    manager.setDelivery(probe.binding);
    const run = manager.spawn("cap-1", "slow", "hang forever");
    // 会话文件按 runId 后缀落盘（真实 runner 的落点）：超时落定应把它找回来。
    const transcript = join(stateDir, "subagents", "cap-1", `1_${run.runId}.jsonl`);
    mkdirSync(join(stateDir, "subagents", "cap-1"), { recursive: true });
    writeFileSync(transcript, "");
    const settled = await manager.wait(run.runId);
    expect(settled?.status).toBe("failed");
    expect(settled?.verdict).toBe("timeout");
    expect(settled?.output).toContain("timed out after 0.005 min");
    expect(settled?.output).toContain(`Transcript: ${transcript}`);
    expect(settled?.sessionPath).toBe(transcript);
    const completion = formatCompletionBatch([settled!]);
    expect(completion).toContain("failed (timeout)");
    expect(completion).not.toContain("(completed)");
    // 空闲的 captain 被完成消息唤醒：超时也是回音，不是沉默。
    await probe.sentOnce;
    expect(probe.sent).toHaveLength(1);
    expect(probe.sent[0]!.triggerTurn).toBe(true);
    expect(probe.sent[0]!.batch[0]!.status).toBe("failed");
    // 迟到的 runner 落定被世代闸门丢掉，不能翻案。
    held.releases[0]!();
    await Bun.sleep(10);
    expect(manager.run(run.runId)?.status).toBe("failed");
    expect(manager.run(run.runId)?.verdict).toBe("timeout");
  });

  test("a timed-out run keeps its transcript path and can be resumed; the new generation re-arms the watchdog", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "slow.md", "name: slow\ntimeout_minutes: 0.005\n", "slow");
    const stateDir = join(root, "state");
    const spies = spyHost(root);
    spies.host.stateDir = stateDir;
    const held = holdRunner();
    const manager = new SubagentManager(spies.host, held.runner);
    const first = manager.spawn("cap-1", "slow", "hang forever");
    const transcript = join(stateDir, "subagents", "cap-1", `1_${first.runId}.jsonl`);
    mkdirSync(join(stateDir, "subagents", "cap-1"), { recursive: true });
    writeFileSync(transcript, "");
    const timedOut = await manager.wait(first.runId);
    expect(timedOut?.status).toBe("failed");
    expect(timedOut?.sessionPath).toBe(transcript);
    // 落定记录带转录路径，dispatch 契约的 resume 才不是空话。
    const resumed = manager.resume("cap-1", first.runId, "try again");
    expect(resumed.execution).not.toBe(first.execution);
    const second = await manager.wait(resumed.runId);
    expect(second?.status).toBe("failed");
    expect(second?.verdict).toBe("timeout");
    expect(second?.execution).toBe(resumed.execution);
    held.releases[0]!();
    held.releases[1]!();
    await Bun.sleep(10);
  });

  test("resume falls back to the transcript suffix when a settled record lost its path", async () => {
    const root = workspace();
    const stateDir = join(root, "state");
    const host = testHost(root, { stateDir });
    const runId = "run-legacy";
    const transcript = join(stateDir, "subagents", "cap-1", `1_${runId}.jsonl`);
    mkdirSync(join(stateDir, "subagents", "cap-1"), { recursive: true });
    writeFileSync(transcript, "");
    host.saveSettled({
      runId,
      captainId: "cap-1",
      agent: "scout",
      task: "old run",
      status: "failed",
      startedAt: 1,
      verdict: "timeout",
      output: "timed out",
      collected: true,
    });
    let capturedPath: string | undefined;
    const runner: SubagentRunner = {
      async run(input) {
        capturedPath = input.run.sessionPath;
        return { output: "ok", aborted: false, sessionPath: input.run.sessionPath ?? "" };
      },
    };
    const manager = new SubagentManager(host, runner);
    const resumed = manager.resume("cap-1", runId, "continue");
    expect(resumed.sessionPath).toBe(transcript);
    const settled = await manager.wait(resumed.runId);
    expect(settled?.status).toBe("settled");
    expect(capturedPath).toBe(transcript);
  });

  test("a queued run is not armed until it actually starts", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "slow.md", "name: slow\ntimeout_minutes: 0.005\n", "slow");
    const held = holdRunner();
    const manager = new SubagentManager(testHost(root), held.runner);
    const filling = [0, 1, 2, 3].map((i) => manager.spawn("cap-1", "scout", `fill ${i}`));
    const queued = manager.spawn("cap-1", "slow", "wait for a slot");
    await Bun.sleep(400);
    // 排队 400ms > 0.005min(300ms)：若在 begin 就上膛，这里已经被幽灵超时落定。
    expect(manager.run(queued.runId)?.status).toBe("queued");
    const aborted = await manager.abort(queued.runId);
    expect(aborted.status).toBe("aborted");
    for (const release of held.releases) release();
    await Promise.all(filling.map((run) => manager.wait(run.runId)));
  });

  test("archive and dispose disarm the watchdog (no ghost settlement after teardown)", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "slow.md", "name: slow\ntimeout_minutes: 0.005\n", "slow");

    const archivedSpies = spyHost(root);
    const archivedHeld = holdRunner();
    const archivedManager = new SubagentManager(archivedSpies.host, archivedHeld.runner);
    const archived = archivedManager.spawn("cap-1", "slow", "archive me");
    await Bun.sleep(0);
    await archivedManager.archiveCaptain("cap-1");
    archivedHeld.releases[0]!();

    const disposedSpies = spyHost(root);
    const disposedHeld = holdRunner();
    const disposedManager = new SubagentManager(disposedSpies.host, disposedHeld.runner);
    disposedManager.spawn("cap-1", "slow", "dispose me");
    await Bun.sleep(0);
    disposedManager.dispose();
    disposedHeld.releases[0]!();

    // 等过 300ms 的看门狗点：撤膛后不应留下幽灵定时器去跑 onWatchdog。
    await Bun.sleep(400);
    expect(archivedManager.run(archived.runId)?.status).toBe("interrupted");
    const ghost = [...archivedSpies.logs, ...disposedSpies.logs].filter((line) => line.includes("watchdog"));
    expect(ghost).toEqual([]);
  });

  test("an aborted-by-user run is settled as aborted, not timeout", async () => {
    const root = workspace();
    const agentDir = join(root, "agent");
    writeAgent(join(agentDir, "agents"), "slow.md", "name: slow\ntimeout_minutes: 5\n", "slow");
    const held = holdRunner();
    const manager = new SubagentManager(testHost(root), held.runner);
    const run = manager.spawn("cap-1", "slow", "stop me");
    await Bun.sleep(0);
    const result = await manager.abort(run.runId);
    expect(result.status).toBe("running");
    held.releases[0]!();
    const settled = await manager.wait(run.runId);
    expect(settled?.status).toBe("aborted");
    expect(settled?.verdict).not.toBe("timeout");
  });
});

describe("completion delivery", () => {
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

  test("a settled run with no session file is an explicit error, not an empty list", async () => {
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
    // 三源裁决现在住在镜像面（mirrorSource）：压扁的 transcript 命令已退役，
    // 「不可证就显式失败、不拿空快照冒充成功」这条不变量照旧由它钉住
    const lost = await manager.mirrorSource().resolve("cap-1", "run-lost");
    expect(lost.ok).toBe(false);
    if (!lost.ok) expect(lost.error).toContain("not recoverable");
  });

  test("a queued run has an empty transcript, not a missing file", async () => {
    const root = workspace();
    const { runner, releases } = holdRunner();
    const manager = new SubagentManager(testHost(root), runner);
    const runs = Array.from({ length: 5 }, (_, index) => manager.spawn("cap-1", "scout", `task ${index}`));
    // 排队中的行：记录可证、子会话还没建，那是空读而不是文件丢了
    const pending = await manager.mirrorSource().resolve("cap-1", runs[4]!.runId);
    expect(pending.ok).toBe(true);
    if (pending.ok) expect(pending.face.entries().entries).toEqual([]);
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
    // 索引丢了 sessionPath：按 `_{runId}.jsonl` 后缀兜底解析。压扁的 transcript 命令
    // 已退役，而镜像面的文件裁决用的就是这个导出件，所以断言落在解析本身 +
    // 从解出的会话面读到那一条消息
    const derived = deriveSubagentSessionFile("cap-1", "run-abc", { root: dir });
    expect(derived).toBeDefined();
    const messages = SessionManager.open(derived!).buildSessionContext().messages ?? [];
    expect(messages.length).toBe(1);
    expect(textOf(messages[0] ?? {})).toBe("hello");
  });

  /** 一条消息的纯文本（拼平面已退役，不再共享类型；这里只服务这条解析断言） */
  function textOf(message: unknown): string {
    const content = (message as { content?: unknown }).content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((block) =>
          block && typeof block === "object" && (block as { type?: unknown }).type === "text"
            ? String((block as { text?: unknown }).text ?? "")
            : "",
        )
        .join("");
    }
    return "";
  }
});

describe("depth defence", () => {
  /** 真 runner + 假 services/session 接缝：捕获装配选项供断言。 */
  function capturingRunner(host: { agentDir: string; stateDir?: string }) {
    const captured: Array<Record<string, unknown>> = [];
    const serviceOptions: Array<Record<string, unknown>> = [];
    const runner = createSubagentRunner(host, {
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
    });
    return { runner, captured, serviceOptions };
  }

  function runInput(root: string): SubagentRunnerInput {
    return {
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
    };
  }

  function loaderOptionsOf(serviceOptions: Array<Record<string, unknown>>) {
    return serviceOptions[0]!.resourceLoaderOptions as {
      noExtensions?: boolean;
      appendSystemPrompt?: string[];
      extensionFactories?: unknown[];
      additionalSkillPaths?: string[];
      packageCommandOutput?: string;
      onPackageProgress?: unknown;
    };
  }

  test("the real runner excludes dispatch and list_agents and loads todos plus the enabled guards", async () => {
    const root = workspace();
    const { runner, captured, serviceOptions } = capturingRunner({ agentDir: join(root, "agent") });
    await runner.run(runInput(root));
    // 后台 bash 三工具同样排除：后台任务的归属是主会话（两级规则）。
    expect(captured[0]!.excludeTools).toEqual([
      "dispatch",
      "list_agents",
      "background_bash",
      "task_output",
      "task_stop",
    ]);
    // 用户包仍全挡（noExtensions）；inline 带常开的批注投影守卫与 bounded bash
    // 守卫（硬超时） + 选择性装载的 todos（issue_3 阶段 A2），其余 zu 扩展不进子会话。
    const loaderOptions = loaderOptionsOf(serviceOptions);
    expect(loaderOptions.noExtensions).toBe(true);
    expect(loaderOptions.packageCommandOutput).toBe("capture");
    expect(typeof loaderOptions.onPackageProgress).toBe("function");
    expect(loaderOptions.appendSystemPrompt).toEqual(["you are a worker"]);
    expect(loaderOptions.extensionFactories).toHaveLength(3);
    expect(typeof loaderOptions.extensionFactories![0]).toBe("function");
    expect(typeof loaderOptions.extensionFactories![1]).toBe("function");
    const todosFactory = loaderOptions.extensionFactories![2] as { name?: string; factory?: unknown };
    expect(todosFactory.name).toBe("zu:todos");
    expect(typeof todosFactory.factory).toBe("function");
    // 技能随扩展进子会话：TODOS_RULE 让模型先读 todos 技能，技能必须可读。
    expect(loaderOptions.additionalSkillPaths).toEqual([bundledSkillDir("todos")]);
    // 真实工具面（todos 在、dispatch/list_agents/ask/visualize 不在）由
    // runtime-subagents.test.ts 的真 SDK 用例实证。
    expect(captured[0]!.services).toEqual({});
  });

  test("disabledExtensions 关掉 todos：子会话只剩批注投影与 bounded bash 两个常开守卫，技能与提示节一起缺席", async () => {
    const root = workspace();
    const stateDir = join(root, "state");
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(stateDir, "settings.json"), JSON.stringify({ disabledExtensions: ["todos"] }));
    const { runner, captured, serviceOptions } = capturingRunner({ agentDir: join(root, "agent"), stateDir });
    await runner.run(runInput(root));
    // 后台 bash 三工具同样排除（任务归属主会话）
    expect(captured[0]!.excludeTools).toEqual(["dispatch", "list_agents", "background_bash", "task_output", "task_stop"]);
    const loaderOptions = loaderOptionsOf(serviceOptions);
    expect(loaderOptions.noExtensions).toBe(true);
    expect(loaderOptions.extensionFactories).toHaveLength(2);
    expect(typeof loaderOptions.extensionFactories![0]).toBe("function");
    expect(typeof loaderOptions.extensionFactories![1]).toBe("function");
    expect(loaderOptions.additionalSkillPaths).toBeUndefined();
  });
});