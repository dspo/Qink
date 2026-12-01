/**
 * 派发面：主会话（captain）内的子代理运行（搬自  的
 * acp/subagents.ts，去掉 ACP 词汇）。
 *
 * Pi 文档里的子代理示例为每个任务起一个 `pi` 进程；本应用把运行留在进程内：
 * 一个独立的 AgentSession，独立的上下文、会话目录与 `parentSession` 头，
 * 并继承主会话的模型。`dispatch` 工具只注册在主会话上，子会话再加一层
 * `excludeTools`（两级规则），所以子代理不能再次派发。
 *
 * 每个主会话的运行为 FIFO 队列、四个并发槽；每个运行可用 agent 定义里的
 * `max_turns` 限轮。结果恰好交付一次：落定的运行进入主会话的下一个可交付
 * 点，除非模型已经通过 `list_agents` 或 `dispatch(wait:true)` 读过它。
 */

import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Type } from "typebox";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  parseFrontmatter,
  SessionManager,
  type AgentSession,
  type AgentSessionServices,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { zuStateDir } from "./settings";

/** 转录里的一条最小消息视图（页面只需角色、文本与时间）。 */
export interface PlainMessage {
  role: string;
  text: string;
  at?: number;
}

export type SubagentStatus = "queued" | "running" | "settled" | "failed" | "aborted" | "interrupted";

export interface SubagentRun {
  runId: string;
  captainId: string;
  agent: string;
  task: string;
  status: SubagentStatus;
  startedAt: number;
  settledAt?: number;
  verdict?: string;
  output?: string;
  sessionPath?: string;
  /** 结果已经交付给（或被）主会话的模型读过。 */
  collected?: boolean;
}

export interface SubagentTranscriptData {
  run?: SubagentRun;
  messages: PlainMessage[];
}

/** 主会话的运行视图：runner 与宿主都只依赖这几个成员。 */
export interface SubagentCaptain {
  id: string;
  /** 会话文件路径；首条消息前为空串（与 SDK 的 getSessionFile 一致）。 */
  path: string;
  cwd: string;
  session: AgentSession;
  /** 主会话装配出的 services；子会话复用它共享的模型表与设置。 */
  services?: AgentSessionServices;
}

export interface SubagentHost {
  agentDir: string;
  /** 应用的状态根（settings.ts 的 `zuStateDir()`）；缺省按 agentDir 派生。 */
  stateDir?: string;
  log(message: string): void;
  /** 主会话的打开记录；会话未就绪时返回 undefined。 */
  captainFor(id: string): SubagentCaptain | undefined;
  /** 已落盘名册里的运行（重启后仍可读）。 */
  settledRuns(): SubagentRun[];
  saveSettled(run: SubagentRun): void;
  /**
   * 主会话名册的自定义条目存档。经扩展的 `pi.appendEntry` 写才会发原生
   * `entry_appended`，页面据此刷新名册；不另造推送。
   */
  appendCaptainNote(kind: "dispatch" | "delivery", text: string, data: unknown): void;
  projectTrusted(cwd: string): boolean;
}

export interface AgentDefinition {
  name: string;
  description: string;
  systemPrompt: string;
  tools?: string[];
  model?: string;
  thinking?: string;
  /** `max_turns`：工具调用超过这么多轮就收尾/中止。 */
  maxTurns?: number;
  source: "builtin" | "personal" | "project";
}

/** 子会话的一轮之后 runner 要做什么（`max_turns` 节流）。 */
export type SubagentTurnAction = "continue" | "wrap-up" | "abort";

/** 包住真实 SDK 会话的唯一接缝；测试驱动假 runner。 */
export interface SubagentRunnerInput {
  run: SubagentRun;
  captain: SubagentCaptain;
  definition: AgentDefinition;
  task: string;
  resume: boolean;
  /** 子会话每次 `turn_end` 调用；管理器回答这一轮之后怎么办。 */
  onTurn(info?: { continuing?: boolean }): SubagentTurnAction;
  /** 已建出的子会话，管理器据此中止/读取/取转录。 */
  attach(session: AgentSession): void;
}

export interface SubagentRunnerOutput {
  output: string;
  aborted: boolean;
  sessionPath: string;
}

export interface SubagentRunner {
  run(input: SubagentRunnerInput): Promise<SubagentRunnerOutput>;
}

/** 一个主会话在飞的运行；落定后离开这张表。 */
interface LiveRun {
  run: SubagentRun;
  captain: SubagentCaptain;
  definition: AgentDefinition;
  task: string;
  resume: boolean;
  session: AgentSession | null;
  aborted: boolean;
  /** 已经占住并发槽（排队的运行还没有）。 */
  started: boolean;
  abortReason?: "user" | "archive" | "dispose";
  done: Promise<void>;
  release: () => void;
}

interface RunTurnState {
  turns: number;
  wrapped: boolean;
}

/** 落定结果经这个绑定到达主会话的模型。 */
export interface DeliveryBinding {
  /** pi 是否同步受理了这条消息。 */
  send(batch: SubagentRun[], options: { triggerTurn: boolean }): boolean;
  isIdle(): boolean;
}

/** 每个主会话四个槽：同一轮的第五个 `dispatch` 排队。 */
export const MAX_CONCURRENT_PER_CAPTAIN = 4;
/** 一条自定义消息里最多共享这么多结果。 */
export const MAX_DELIVERY_BATCH = 6;
/** 进入主会话上下文前，单个运行的输出上限。 */
export const MAX_DELIVERY_OUTPUT = 50_000;
/** 到轮数上限时给子代理的唯一一条 steer。 */
export const WRAP_UP = "Stop calling tools now and reply with your final result.";

const BUILTIN_AGENTS: AgentDefinition[] = [
  {
    name: "worker",
    description: "General-purpose subagent with the full coding tool set and an isolated context.",
    systemPrompt:
      "You are a worker subagent with full capabilities. Work autonomously on the delegated task, using the tools you need. Finish with a short report: what changed, which files, and anything the captain must know.",
    source: "builtin",
  },
  {
    name: "scout",
    description: "Fast read-only recon: locate code, trace flows, and return compressed context.",
    systemPrompt:
      "You are a scout subagent. Read only: search, inspect and summarize. Do not modify files. Return the paths, symbols and facts the captain needs, compressed.",
    tools: ["read", "grep", "find", "ls"],
    source: "builtin",
  },
  {
    name: "planner",
    description: "Read-only planning: turn a goal into an ordered implementation plan.",
    systemPrompt:
      "You are a planner subagent. Inspect the code read-only and return a concrete, ordered plan with file paths, risks and verification steps. Do not edit.",
    tools: ["read", "grep", "find", "ls"],
    source: "builtin",
  },
  {
    name: "reviewer",
    description: "Read-only review of a change or design; returns findings and a verdict.",
    systemPrompt:
      "You are a reviewer subagent. Inspect the given change read-only and report correctness, edge cases and missing tests. End with a one-line verdict: pass or concerns.",
    tools: ["read", "grep", "find", "ls"],
    source: "builtin",
  },
];

function readAgents(dir: string, source: AgentDefinition["source"]): AgentDefinition[] {
  let names: string[] = [];
  try {
    names = readdirSync(dir).filter((name) => name.endsWith(".md"));
  } catch {
    return [];
  }
  const agents: AgentDefinition[] = [];
  for (const name of names) {
    try {
      const content = readFileSync(join(dir, name), "utf8");
      const { frontmatter, body } = parseFrontmatter<Record<string, unknown>>(content);
      const defined =
        typeof frontmatter.name === "string" && frontmatter.name.trim()
          ? frontmatter.name.trim()
          : name.replace(/\.md$/, "");
      const tools = Array.isArray(frontmatter.tools)
        ? (frontmatter.tools as unknown[]).map(String).filter(Boolean)
        : undefined;
      const rawMaxTurns = frontmatter.max_turns;
      const maxTurns =
        typeof rawMaxTurns === "number" && Number.isInteger(rawMaxTurns) && rawMaxTurns > 0
          ? rawMaxTurns
          : undefined;
      agents.push({
        name: defined,
        description: String(frontmatter.description ?? ""),
        systemPrompt: body.trim(),
        tools,
        model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
        thinking: typeof frontmatter.thinking === "string" ? frontmatter.thinking : undefined,
        ...(maxTurns === undefined ? {} : { maxTurns }),
        source,
      });
    } catch {
      // 坏定义跳过；同名的 builtin 仍在。
    }
  }
  return agents;
}

/**
 * 定义优先级先到先得：builtin → personal → 仓库自带（仅受信项目）。仓库
 * 只能新增代理，不能改写 `worker`/`scout`/`planner`/`reviewer`——签入的
 * `.pi/agents/worker.md` 不得换掉 builtin 的工具、模型或提示。重名时记录
 * 输给谁。
 */
export function discoverAgents(
  cwd: string,
  agentDir: string,
  projectTrusted: boolean,
  log?: (message: string) => void,
): AgentDefinition[] {
  const found = new Map<string, AgentDefinition>();
  const add = (agent: AgentDefinition) => {
    const existing = found.get(agent.name);
    if (existing) {
      log?.(`agent definition ${agent.name} from ${agent.source} ignored: ${existing.source} wins`);
      return;
    }
    found.set(agent.name, agent);
  };
  for (const agent of BUILTIN_AGENTS) add(agent);
  for (const agent of readAgents(join(agentDir, "agents"), "personal")) add(agent);
  if (projectTrusted) {
    for (const agent of readAgents(join(cwd, ".pi", "agents"), "project")) add(agent);
    for (const agent of readAgents(join(cwd, ".agents", "agents"), "project")) add(agent);
  }
  return [...found.values()];
}

/** 子代理存储根：`zuStateDir()/subagents`。 */
export function subagentsRoot(stateDir: string): string {
  return join(stateDir, "subagents");
}

/** 已落盘名册（全局索引，按 runId 覆盖写）。坏文件读成空表。 */
export function readSettledRuns(stateDir: string): SubagentRun[] {
  try {
    const parsed = JSON.parse(readFileSync(join(subagentsRoot(stateDir), "index.json"), "utf8")) as {
      runs?: SubagentRun[];
    };
    return Array.isArray(parsed.runs) ? parsed.runs : [];
  } catch {
    return [];
  }
}

/** 落一条运行进索引：temp + rename，读一半的文件不会成为事实。 */
export function saveSettledRun(stateDir: string, run: SubagentRun): void {
  const root = subagentsRoot(stateDir);
  mkdirSync(root, { recursive: true });
  const index = join(root, "index.json");
  const runs = readSettledRuns(stateDir).filter((entry) => entry.runId !== run.runId).concat(run);
  const temp = `${index}.tmp`;
  writeFileSync(temp, JSON.stringify({ v: 1, runs }, null, 2));
  renameSync(temp, index);
}

/**
 * 一个运行的转录落在 `zu/subagents/{captainId}/` 下，文件名
 * `{timestamp}_{runId}.jsonl`。索引是首选来源；索引丢了路径（或条目）时，
 * 用会话 id 后缀仍能找到它。
 */
export function deriveSubagentSessionFile(
  captainId: string,
  runId: string,
  options: { sessionPath?: string; root?: string; stateDir?: string } = {},
): string | undefined {
  if (options.sessionPath) return options.sessionPath;
  const root = options.root ?? join(subagentsRoot(options.stateDir ?? zuStateDir(getAgentDir())), captainId);
  let names: string[] = [];
  try {
    names = readdirSync(root);
  } catch {
    return undefined;
  }
  const suffix = `_${runId}.jsonl`;
  const match = names.find((name) => name.endsWith(suffix));
  return match ? join(root, match) : undefined;
}

function plain(message: unknown): PlainMessage {
  const source = message as { role?: unknown; content?: unknown; timestamp?: unknown };
  const content = source.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content
            .filter((block): block is { type?: unknown; text?: unknown } => Boolean(block && typeof block === "object"))
            .filter((block) => block.type === "text")
            .map((block) => String(block.text ?? ""))
            .join("")
        : "";
  return {
    role: String(source.role ?? ""),
    text,
    ...(typeof source.timestamp === "number" ? { at: source.timestamp } : {}),
  };
}

function finalOutput(messages: unknown[]): string {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index] as { role?: unknown };
    if (message?.role !== "assistant") continue;
    const text = plain(message).text;
    if (text) return text;
  }
  return "";
}

/** 一批运行落定时，主会话的模型读到的消息。 */
export function formatCompletionBatch(batch: SubagentRun[]): string {
  const sections = batch.map((run) => {
    const raw = run.output ?? "";
    const output =
      raw.length > MAX_DELIVERY_OUTPUT
        ? `${raw.slice(0, MAX_DELIVERY_OUTPUT)}\n[output truncated at ${MAX_DELIVERY_OUTPUT} characters]`
        : raw;
    return `## ${run.runId} · ${run.agent} · ${run.status}\nTask: ${run.task}\nOutput:\n${output || "(no output)"}`;
  });
  return `Subagent results:\n\n${sections.join("\n\n")}`;
}

/** 真实 runner 的 SDK 接缝；生产不注入。 */
export interface SubagentRunnerDeps {
  createServices?: (options: Parameters<typeof createAgentSessionServices>[0]) => Promise<AgentSessionServices>;
  createSession?: (
    options: Parameters<typeof createAgentSessionFromServices>[0],
  ) => Promise<{ session: AgentSession }>;
}

/**
 * 真实 runner：每个运行一个进程内的 AgentSession——继承主会话的模型与信任，
 * 带 `parentSession` 头，`noExtensions` 让子会话的工具面保持干净（官方内置
 * 扩展也不装），再以 `excludeTools` 兜住两级规则。
 */
export function createSubagentRunner(
  host: Pick<SubagentHost, "agentDir" | "stateDir">,
  deps: SubagentRunnerDeps = {},
): SubagentRunner {
  const makeServices = deps.createServices ?? createAgentSessionServices;
  const makeSession = deps.createSession ?? createAgentSessionFromServices;
  return {
    async run(input: SubagentRunnerInput): Promise<SubagentRunnerOutput> {
      const { run, captain, definition, task, resume } = input;
      const stateDir = host.stateDir ?? zuStateDir(host.agentDir);
      const dir = join(subagentsRoot(stateDir), captain.id);
      mkdirSync(dir, { recursive: true });
      const parent = captain.session.sessionFile ?? captain.path;
      const manager =
        resume && run.sessionPath
          ? SessionManager.open(run.sessionPath)
          : SessionManager.create(captain.cwd, dir, {
              id: run.runId,
              parentSession: parent || undefined,
            });
      const shared = captain.services;
      const built = await makeServices({
        cwd: captain.cwd,
        agentDir: host.agentDir,
        ...(shared ? { modelRuntime: shared.modelRuntime, settingsManager: shared.settingsManager } : {}),
        resourceLoaderOptions: {
          noExtensions: true,
          appendSystemPrompt: [definition.systemPrompt],
        },
      });
      let model = captain.session.model;
      if (definition.model?.includes("/")) {
        const [provider, ...rest] = definition.model.split("/");
        model = captain.session.modelRuntime?.getModel(provider, rest.join("/")) ?? model;
      }
      const created = await makeSession({
        services: built,
        sessionManager: manager,
        ...(model ? { model } : {}),
        thinkingLevel: (definition.thinking as Parameters<AgentSession["setThinkingLevel"]>[0]) ?? captain.session.thinkingLevel,
        ...(definition.tools ? { tools: definition.tools } : {}),
        // 纵深防御：即使子会话将来装了扩展，也不能派发或列出（两级规则）。
        excludeTools: ["dispatch", "list_agents"],
      });
      const session = created.session;
      input.attach(session);
      const unsubscribe = definition.maxTurns
        ? session.subscribe((event) => {
            if (event.type !== "turn_end") return;
            const content = (event.message as { content?: unknown }).content;
            const continuing =
              Array.isArray(content) && content.some((block) => (block as { type?: string })?.type === "toolCall");
            const action = input.onTurn({ continuing });
            if (action === "wrap-up") {
              void session.sendUserMessage(WRAP_UP, { deliverAs: "steer" }).catch(() => {});
            } else if (action === "abort") {
              void session.abort().catch(() => {});
            }
          })
        : () => {};
      let failure: unknown;
      try {
        await session.prompt(task);
      } catch (error) {
        failure = error;
      } finally {
        unsubscribe();
      }
      const messages = session.state.messages as unknown[];
      const aborted = messages.some((message) => (message as { stopReason?: unknown }).stopReason === "aborted");
      const output = finalOutput(messages);
      const sessionPath = manager.getSessionFile() ?? "";
      session.dispose();
      // abort 在部分 pi 版本会拒掉 prompt；会话状态仍是事实。非 abort 的
      // 失败才是运行的失败。
      if (failure !== undefined && !aborted) throw failure;
      return { output, aborted, sessionPath };
    },
  };
}

/**
 * 管理在飞的运行，把落定的运行投影进名册。运行只在内存里（重启不能续上）；
 * 落定的运行保留会话文件在 `zu/subagents/{captainId}/` 下。
 */
export class SubagentManager {
  private live = new Map<string, LiveRun>();
  /** 每个主会话：按派发顺序等槽的 runId。 */
  private queues = new Map<string, string[]>();
  private turns = new Map<string, RunTurnState>();
  /** 已落定但还没交付给（或被）主会话模型读过的运行。 */
  private pending: SubagentRun[] = [];
  private delivery: DeliveryBinding | null = null;
  private disposed = false;
  private seq = 0;
  private readonly runner: SubagentRunner;

  constructor(
    private host: SubagentHost,
    runner?: SubagentRunner,
  ) {
    this.runner = runner ?? createSubagentRunner(host);
  }

  /** 是否有在飞的运行（含排队）；mux 的空闲判定据此把主会话算作 busy。 */
  hasLiveRuns(): boolean {
    return this.live.size > 0;
  }

  private nextRunId(): string {
    return `run-${Date.now().toString(36)}-${++this.seq}`;
  }

  private agentsFor(captain: SubagentCaptain): AgentDefinition[] {
    return discoverAgents(captain.cwd, this.host.agentDir, this.host.projectTrusted(captain.cwd), (line) =>
      this.host.log(line),
    );
  }

  /**
   * 大小写不敏感、忽略首尾空白；不做模糊或别名匹配，避免误派。命中时返回
   * 定义本身，运行记录的 `agent` 因此总是规范名。
   */
  private definitionFor(agents: AgentDefinition[], name: string): AgentDefinition | null {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return null;
    return agents.find((agent) => agent.name.toLowerCase() === wanted) ?? null;
  }

  /** 未命中时把当前可用的名字（含项目 agent）一并告诉模型。 */
  private unknownAgent(name: string, agents: AgentDefinition[]): Error {
    const available = agents.map((agent) => agent.name).join(", ");
    return new Error(`unknown agent: ${name}; available: ${available || "(none)"}`);
  }

  list(filter: { captainId?: string } = {}): SubagentRun[] {
    const live = [...this.live.values()].map((entry) => entry.run);
    const settled = this.host.settledRuns();
    const byId = new Map<string, SubagentRun>();
    for (const run of settled) byId.set(run.runId, run);
    // 活运行比它的落定副本新（resume 沿用了 runId）。
    for (const run of live) byId.set(run.runId, run);
    return [...byId.values()]
      .filter((run) => !filter.captainId || run.captainId === filter.captainId)
      .sort((a, b) => b.startedAt - a.startedAt);
  }

  run(runId: string): SubagentRun | undefined {
    return this.live.get(runId)?.run ?? this.host.settledRuns().find((run) => run.runId === runId);
  }

  /**
   * 读一个终态运行就是认领它的结果：模型已经看过，完成消息不再重复推。
   */
  claim(runIds: string[]): void {
    for (const runId of runIds) {
      const run = this.run(runId);
      if (!run || run.collected || run.status === "running" || run.status === "queued") continue;
      run.collected = true;
      this.pending = this.pending.filter((entry) => entry.runId !== runId);
      if (!this.live.has(runId)) this.host.saveSettled(run);
    }
  }

  setDelivery(binding: DeliveryBinding | null): void {
    this.delivery = binding;
  }

  /**
   * 在主会话的下一个可交付点推落定结果。一次冲刷一条自定义消息（最多六个
   * 运行）；发送被拒就把运行放回 pending，什么也不丢。`triggerTurn` 只在
   * 主会话空闲时为真——那是唤醒，不是排队。
   */
  flushCompletions(options: { triggerTurn?: boolean } = {}): void {
    const binding = this.delivery;
    if (!binding || this.pending.length === 0) return;
    const batch = this.pending.splice(0, MAX_DELIVERY_BATCH);
    for (const run of batch) {
      run.collected = true;
      if (!this.live.has(run.runId)) this.host.saveSettled(run);
    }
    try {
      const accepted = binding.send(batch, { triggerTurn: options.triggerTurn ?? false });
      if (!accepted) throw new Error("delivery was not accepted");
    } catch (error) {
      this.host.log(`subagent delivery failed: ${String(error)}`);
      for (const run of batch) {
        run.collected = false;
        if (!this.live.has(run.runId)) this.host.saveSettled(run);
      }
      this.pending.unshift(...batch);
    }
  }

  /** 用户喊停时不能为了它没要的结果去唤醒主会话。 */
  markNonWaking(): void {
    this.flushCompletions({ triggerTurn: false });
  }

  /** 起一个新运行，并在模型这一轮结束前返回受理。 */
  spawn(captainId: string, agentName: string, task: string): SubagentRun {
    const captain = this.host.captainFor(captainId);
    if (!captain) throw new Error("captain session is not open");
    const agents = this.agentsFor(captain);
    const definition = this.definitionFor(agents, agentName);
    if (!definition) throw this.unknownAgent(agentName, agents);
    const run: SubagentRun = {
      runId: this.nextRunId(),
      captainId,
      agent: definition.name,
      task,
      status: "queued",
      startedAt: Date.now(),
      collected: false,
    };
    this.begin(captain, definition, run, task, false);
    return run;
  }

  /** 重开一个落定的子代理会话文件，续跑。 */
  resume(captainId: string, runId: string, task: string): SubagentRun {
    const captain = this.host.captainFor(captainId);
    if (!captain) throw new Error("captain session is not open");
    if (this.live.has(runId)) throw new Error("run is still live");
    const previous = this.host.settledRuns().find((run) => run.runId === runId);
    if (!previous?.sessionPath) throw new Error("settled run has no session file");
    const agents = this.agentsFor(captain);
    const definition = this.definitionFor(agents, previous.agent);
    if (!definition) throw this.unknownAgent(previous.agent, agents);
    const run: SubagentRun = {
      ...previous,
      task,
      status: "queued",
      startedAt: Date.now(),
      settledAt: undefined,
      verdict: undefined,
      output: undefined,
      collected: false,
    };
    this.begin(captain, definition, run, task, true);
    return run;
  }

  private begin(
    captain: SubagentCaptain,
    definition: AgentDefinition,
    run: SubagentRun,
    task: string,
    resume: boolean,
  ): void {
    this.host.appendCaptainNote("dispatch", `${resume ? "Resumed" : "Dispatched"} ${run.agent} · ${run.runId}`, {
      runId: run.runId,
      agent: run.agent,
      task,
    });
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    const entry: LiveRun = {
      run,
      captain,
      definition,
      task,
      resume,
      session: null,
      aborted: false,
      started: false,
      done,
      release,
    };
    this.live.set(run.runId, entry);
    const queue = this.queues.get(captain.id) ?? [];
    queue.push(run.runId);
    this.queues.set(captain.id, queue);
    this.pump(captain.id);
  }

  /** 按 FIFO 起排队的运行，直到该主会话没有空槽。 */
  private pump(captainId: string): void {
    if (this.disposed) return;
    const queue = this.queues.get(captainId);
    if (!queue) return;
    let slots =
      MAX_CONCURRENT_PER_CAPTAIN -
      [...this.live.values()].filter(
        (entry) => entry.run.captainId === captainId && entry.started && !entry.run.settledAt,
      ).length;
    while (slots > 0 && queue.length > 0) {
      const runId = queue.shift()!;
      const entry = this.live.get(runId);
      if (!entry || entry.started || entry.run.status !== "queued") continue;
      entry.started = true;
      entry.run.status = "running";
      slots -= 1;
      void this.execute(entry);
    }
  }

  private async execute(entry: LiveRun): Promise<void> {
    const { run, captain, definition, task, resume } = entry;
    try {
      const result = await this.runner.run({
        run,
        captain,
        definition,
        task,
        resume,
        onTurn: (info) => this.onTurn(entry, info),
        attach: (session) => {
          entry.session = session;
          // 与建会话赛跑的 abort：一旦有东西可中止就补上。
          if (entry.aborted) void session.abort().catch(() => {});
        },
      });
      run.sessionPath = result.sessionPath || run.sessionPath;
      const status: SubagentStatus =
        run.status === "interrupted" ? "interrupted" : entry.aborted || result.aborted ? "aborted" : "settled";
      this.settle(
        run,
        status,
        result.output,
        status === "settled" ? (result.output.match(/verdict:\s*(.+)/i)?.[1] ?? "completed") : status,
      );
    } catch (error) {
      this.settle(run, "failed", error instanceof Error ? error.message : String(error));
    }
  }

  /**
   * 轮数上限：到顶而子代理还要继续时 steer 一次收尾；下一轮仍不收尾就
   * abort。在上限内自然结束的运行保留结果。
   */
  private onTurn(entry: LiveRun, info?: { continuing?: boolean }): SubagentTurnAction {
    const cap = entry.definition.maxTurns;
    if (!cap) return "continue";
    const state = this.turns.get(entry.run.runId) ?? { turns: 0, wrapped: false };
    state.turns += 1;
    this.turns.set(entry.run.runId, state);
    if (state.turns > cap) {
      // 已经不再调用工具：这一轮就是收尾，让它正常落定。
      if (info?.continuing === false) return "continue";
      entry.aborted = true;
      return "abort";
    }
    if (state.turns >= cap && info?.continuing && !state.wrapped) {
      state.wrapped = true;
      return "wrap-up";
    }
    return "continue";
  }

  private settle(run: SubagentRun, status: SubagentStatus, output: string, verdict: string = status): void {
    const entry = this.live.get(run.runId);
    if (!entry) return;
    this.live.delete(run.runId);
    this.turns.delete(run.runId);
    run.status = status;
    run.output = output;
    run.verdict = verdict;
    run.settledAt = Date.now();
    this.host.saveSettled(run);
    this.host.appendCaptainNote("delivery", `${run.agent} ${status} · ${run.runId}`, {
      runId: run.runId,
      status,
      verdict,
      summary: output.slice(0, 2000),
    });
    // 用户停掉的运行照常入册，但不能唤醒主会话；dispose/archive 时已经没有
    // 主会话可交付。
    const deliverable =
      this.delivery &&
      !run.collected &&
      entry.abortReason !== "user" &&
      entry.abortReason !== "archive" &&
      entry.abortReason !== "dispose";
    if (deliverable) {
      this.pending.push(run);
      if (this.delivery!.isIdle()) {
        // 排到定时器而不是微任务：`dispatch(wait:true)` / `_zu/subagents/
        // dispatch(wait:true)` 的调用方在 wait 落定的同一微任务链里 claim，
        // 结果由它在工具应答里读走；抢在它之前推一条完成消息就是重复交付。
        setTimeout(() => this.flushCompletions({ triggerTurn: true }), 0);
      }
    }
    entry.release();
    this.pump(run.captainId);
  }

  async wait(runId: string): Promise<SubagentRun | undefined> {
    const entry = this.live.get(runId);
    if (entry) await entry.done;
    return this.run(runId);
  }

  async inject(runId: string, message: string): Promise<void> {
    const entry = this.live.get(runId);
    if (!entry?.session) throw new Error("run is not live");
    await entry.session.sendUserMessage(message, { deliverAs: "steer" });
  }

  async abort(runId: string): Promise<void> {
    const entry = this.live.get(runId);
    if (!entry) return;
    entry.abortReason = "user";
    entry.aborted = true;
    if (!entry.started) {
      // 排队的运行还没建会话；取消它就是落定。
      this.settle(entry.run, "aborted", "cancelled before start", "aborted");
      return;
    }
    await entry.session?.abort();
  }

  /** 级联：主会话归档时打断它的每个活运行。 */
  async archiveCaptain(captainId: string): Promise<void> {
    // 先丢掉队列：落定排队运行会 pump 它的主会话，在这里 pump 会起一个我们
    // 正准备取消的运行。
    this.queues.delete(captainId);
    const affected = [...this.live.values()].filter((entry) => entry.run.captainId === captainId);
    for (const entry of affected) {
      entry.abortReason = "archive";
      entry.run.status = "interrupted";
      entry.aborted = true;
      if (!entry.started) {
        this.settle(entry.run, "interrupted", entry.run.output ?? "", "interrupted");
        continue;
      }
      try {
        await entry.session?.abort();
      } catch {
        // 还没建出会话的运行在下面照常落定。
      }
      if (this.live.has(entry.run.runId)) {
        this.settle(entry.run, "interrupted", entry.run.output ?? "", "interrupted");
      }
    }
  }

  /**
   * 运行的转录：活的从子会话读，落定的按索引路径读，再退回 `_{runId}.jsonl`
   * 后缀。找不到就是显式错误——空转录会被误当成一次成功读取。
   */
  transcript(runId: string): SubagentTranscriptData {
    const run = this.run(runId);
    if (!run) throw new Error("run not found");
    const entry = this.live.get(runId);
    if (entry?.session) {
      return { run, messages: (entry.session.state.messages as unknown[]).map(plain) };
    }
    // 排队中或子会话还在建的运行没有转录；那是空读，不是文件丢了。
    if (entry) return { run, messages: [] };
    const root = join(
      subagentsRoot(this.host.stateDir ?? zuStateDir(this.host.agentDir)),
      run.captainId,
    );
    const path = deriveSubagentSessionFile(run.captainId, runId, { sessionPath: run.sessionPath, root });
    if (!path) {
      throw new Error(`run ${runId}: its transcript is not recoverable after a restart`);
    }
    try {
      const manager = SessionManager.open(path);
      return { run, messages: (manager.buildSessionContext().messages ?? []).map(plain) };
    } catch (error) {
      throw new Error(
        `run ${runId}: its transcript cannot be read (${error instanceof Error ? error.message : String(error)})`,
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.live.values()) {
      entry.abortReason = "dispose";
      entry.run.status = "interrupted";
      entry.aborted = true;
      try {
        entry.session?.dispose();
      } catch {
        // 已经没了。
      }
      entry.release();
    }
    this.live.clear();
    this.queues.clear();
    this.turns.clear();
    this.pending = [];
    this.delivery = null;
  }
}

function textResult(text: string, details: unknown = {}, isError = false) {
  return { content: [{ type: "text" as const, text }], details, ...(isError ? { isError: true } : {}) };
}

/** 扩展工厂在装载时填入 `pi.appendEntry`：名册条目靠它发原生推送。 */
export interface SubagentNoteSink {
  appendEntry: ((customType: string, data?: unknown) => void) | null;
}

/** 派发工具，只注册在主会话上。 */
export function dispatchExtension(
  manager: SubagentManager,
  captainId: string,
  isIdle: () => boolean = () => true,
  notes: SubagentNoteSink = { appendEntry: null },
) {
  return (pi: ExtensionAPI): void => {
    // 名册刷新信号：条目经 pi.appendEntry 写才有原生 entry_appended。
    notes.appendEntry = (customType, data) => pi.appendEntry(customType, data);
    // 完成交付是一条自定义消息：它参与 LLM 上下文（不同于
    // appendCustomEntry），一批就是一条消息。
    pi.on("session_start", () => {
      manager.setDelivery({
        send: (batch, options) => {
          try {
            pi.sendMessage(
              {
                customType: "zu.subagent.completion",
                content: [{ type: "text", text: formatCompletionBatch(batch) }],
                display: true,
                details: { runs: batch.map((run) => run.runId) },
              },
              { triggerTurn: options.triggerTurn },
            );
            return true;
          } catch {
            return false;
          }
        },
        isIdle,
      });
    });
    // 回合边界：消息加入下一次请求，但不唤醒主会话；用户自己停下的
    // agent_settled 也不能唤醒。
    pi.on("turn_end", (event) => {
      if (event.outcome !== "aborted") manager.flushCompletions({ triggerTurn: false });
    });
    pi.on("agent_settled", (event) => {
      if (event.aborted) manager.markNonWaking();
    });

    pi.registerTool({
      name: "dispatch",
      label: "Dispatch subagent",
      description:
        "Dispatch a subagent run in an isolated context. Without a runId, spawn `agent` with `task`. Builtin agents: worker, scout, planner, reviewer. Projects can add names in .pi/agents or .agents/agents; personal definitions live in the agent directory's agents/ folder. With a settled runId and a task, resume it. action=inject sends a message to a live run; action=abort stops it. Returns the run id immediately unless wait=true. At most four runs execute per captain; the rest queue. Read a result with wait=true or list_agents — both claim it so it is delivered only once.",
      promptSnippet: "dispatch a subagent run (worker, scout, planner, reviewer) / resume / inject / abort",
      parameters: Type.Object({
        action: Type.Optional(
          Type.Union([
            Type.Literal("spawn"),
            Type.Literal("resume"),
            Type.Literal("inject"),
            Type.Literal("abort"),
          ]),
        ),
        agent: Type.Optional(Type.String()),
        task: Type.Optional(Type.String()),
        runId: Type.Optional(Type.String()),
        message: Type.Optional(Type.String()),
        wait: Type.Optional(Type.Boolean()),
      }),
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        try {
          const action =
            typeof params.action === "string" ? params.action : params.runId ? "resume" : "spawn";
          if (action === "abort") {
            if (typeof params.runId !== "string") return textResult("runId is required to abort", {}, true);
            await manager.abort(params.runId);
            return textResult(`aborted ${params.runId}`, { runId: params.runId });
          }
          if (action === "inject") {
            if (typeof params.runId !== "string" || typeof params.message !== "string") {
              return textResult("runId and message are required", {}, true);
            }
            await manager.inject(params.runId, params.message);
            return textResult(`injected into ${params.runId}`, { runId: params.runId });
          }
          if (action === "resume") {
            if (typeof params.runId !== "string" || typeof params.task !== "string") {
              return textResult("runId and task are required to resume", {}, true);
            }
            const run = manager.resume(captainId, params.runId, params.task);
            if (params.wait === true) {
              const settled = await manager.wait(run.runId);
              manager.claim([run.runId]);
              return textResult(settled?.output ?? "(no output)", { run: settled });
            }
            return textResult(`resumed ${run.runId} (${run.agent})`, { run });
          }
          if (typeof params.agent !== "string" || typeof params.task !== "string") {
            return textResult("agent and task are required", {}, true);
          }
          const run = manager.spawn(captainId, params.agent, params.task);
          if (params.wait === true) {
            const settled = await manager.wait(run.runId);
            manager.claim([run.runId]);
            return textResult(settled?.output ?? "(no output)", { run: settled });
          }
          return textResult(`dispatched ${run.agent} as ${run.runId}`, { run });
        } catch (error) {
          return textResult(error instanceof Error ? error.message : String(error), {}, true);
        }
      },
    });

    pi.registerTool({
      name: "list_agents",
      label: "List subagents",
      description:
        "List the captain's subagent runs: live and settled, with status and output. Reading a settled run claims its result.",
      parameters: Type.Object({}),
      async execute() {
        const runs = manager.list({ captainId });
        manager.claim(runs.map((run) => run.runId));
        return textResult(
          runs.length === 0
            ? "no subagent runs"
            : runs
                .map(
                  (run) =>
                    `${run.runId} ${run.agent} ${run.status}${run.verdict ? ` (${run.verdict})` : ""}: ${run.task.slice(0, 120)}${run.output ? `\n  ${run.output.slice(0, 400).replace(/\n/g, "\n  ")}` : ""}`,
                )
                .join("\n"),
          { runs },
        );
      },
    });
  };
}

