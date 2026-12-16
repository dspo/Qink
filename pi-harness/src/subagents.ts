/**
 * 派发面：主会话（captain）内的子代理运行。
 *
 * Pi 文档里的子代理示例为每个任务起一个 `pi` 进程；本应用把运行留在进程内：
 * 一个独立的 AgentSession，独立的上下文、会话目录与 `parentSession` 头，
 * 并继承主会话的模型。`dispatch` 工具只注册在主会话上，子会话再加一层
 * `excludeTools`（两级规则），所以子代理不能再次派发。
 *
 * 每个主会话的运行为 FIFO 队列、四个并发槽；每个运行可用 agent 定义里的
 * `max_turns` 限轮，且有一道 run 级 wall-clock 看门狗（`timeout_minutes`，
 * 缺省 60 分钟）：到点中止会话、以 `failed (timeout)` 落定并照常投递唤醒，
 * 跑飞/挂死的运行不沉默。结果恰好交付一次：落定的运行进入主会话的下一个
 * 可交付点，除非模型已经通过 `list_agents` 或 `dispatch(wait:true)` 读过它。
 *
 * **执行世代（Q45）**：`runId` 在 `resume` 时沿用（同一个子代理会话文件的重
 * 开），所以它不能回答「哪一代执行」。每次执行另铸一个 `execution`，绑在
 * 该执行的 live 条目上不可变：控制面（`abort`/`inject`）带它做严格比对、不
 * 匹配就拒受理，终态面（`settle`）拿它做迟到闸门，投影面（`list`）只对当前
 * 真可停的执行给 `stopControl` 能力位。stopControl / expectedExecutionId
 * 的交互设计按 Clean Room 红线自行实现（只借设计，不抄代码）。
 */

import { randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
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
import { abortClassificationExtension } from "./extensions/abort-classification";
import { quoteProjectionExtension } from "./extensions/quote-projection";
import { todosExtensionEntry } from "./extensions/todos";
import { boundedBashExtension, syncBashShellSettings, type BashShellSettings } from "./bounded-bash";
import { composeExtensions } from "./registry";
import { DEFAULT_TIMEOUT_MINUTES } from "./prompt-section";
import { readZuSettings, zuStateDir } from "./settings";
import { applyTodoOp, readPlan, todosRoot, type Todo, type TodoFile } from "./todos/core";
import { formatPlanNotes, noteFor, planEditFacts } from "./todos/steer";
import type { SubagentLoadoutOverride } from "@steer/pi-contracts";
import type {
  SubagentMirrorFace,
  SubagentMirrorRecord,
  SubagentMirrorResolution,
  SubagentMirrorSource,
} from "./subagent-mirror";

/**
 * 一条消息的最小文本视图（角色 + 拼平的 text 块 + 时刻）。
 *
 * 来历：它原本是压扁转录通道 `_zu/subagents/transcript` 的应答面（contracts 的同名
 * 类型），那条通道已整条退役（转录走 `<captainId>/<runId>` 地址的只读镜像会话面）。类型留下是
 * 因为它还有另一个消费者：`finalOutput()` 靠它从一轮的消息里挑最后一句助手话作为
 * 运行结果。**它不再是任何给页面的面**——给页面的一律是原样 Pi 条目。
 */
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
  /**
   * 本次执行的世代身份（Q45），由 `begin()` 铸造：spawn 与 resume 各一个新
   * 值。落定后随 run 一起持久化进 `subagents/index.json`，承载「产生这条终
   * 态的那一代」。控制命令与终态闸门都以它为准，`runId` 不再单独够用。
   */
  execution?: string;
  /**
   * 停止能力位：只由 `list()` 在 live 且当前可停的行上现算现给，**不落索
   * 引**（`settle()` 只写 run 对象，能力位另存投影副本）。
   */
  stopControl?: SubagentStopControl;
  /**
   * 计划投影（只读；镜像 contracts 的同名字段，issue_19 阶段 A）：子会话自己的
   * TODO 计划，与 `TodoFile` 同构但裁到状态+标题。只由 `list()` 现读子会话的
   * 计划存储现算现给，**不落索引**；子会话无计划时缺省（页面降级「无 plan」）。
   */
  plan?: TodoFile;
}

/** `SubagentRun.stopControl` 的形状（镜像 contracts 的同名类型）。 */
export interface SubagentStopControl {
  runId: string;
  execution: string;
}

/**
 * `abort` 的受理结果（镜像 contracts 的 `SubagentsAbortData`：`status` 上线
 * 上是宽类型 `string`，这里收紧到实际取值）。
 */
export interface SubagentAbortResult {
  runId: string;
  status: SubagentStatus | "unknown";
  /** 拒绝受理的原因（世代不匹配等）；受理时缺省 */
  reason?: string;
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
  /** `timeout_minutes`：run 级 wall-clock 上限（分钟）；缺省 DEFAULT_TIMEOUT_MINUTES。 */
  timeoutMinutes?: number;
  source: "builtin" | "personal" | "project";
  /**
   * 定义文件全路径（issue_24 loadout 树的来源分组用）；builtin 无文件，缺省。
   */
  path?: string;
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
  /**
   * 本次派发的覆写（页面 `_zu/subagents/dispatch` 的 model/thinking，可缺省）：
   * 只作用于这一代执行，不进本对话的 override map——下次同名派发不带字段就
   * 照旧。消费点在 `execute()` 的定义解析：本次覆写 > 会话级 override >
   * frontmatter > captain 默认。
   */
  dispatchOverride?: SubagentLoadoutOverride;
  session: AgentSession | null;
  aborted: boolean;
  /** 已经占住并发槽（排队的运行还没有）。 */
  started: boolean;
  /**
   * 本条目的世代，建条目时铸定、此后不可变（Q45）。不靠 `run.execution`：
   * run 对象会被 `list()`/`claim()`/runner 共享改动，世代身份必须钉在条目上
   * 才能作为迟到终态与控制命令的比对基准。
   */
  readonly execution: string;
  abortReason?: "user" | "archive" | "dispose";
  /** run 级 wall-clock 看门狗（execute 起跑时上膛，落定/清理时撤）。 */
  watchdog?: ReturnType<typeof setTimeout>;
  /** 上膛时实际用的分钟数：报时与定时器用同一个值，不各自重算。 */
  watchdogMinutes?: number;
  /** max_turns 到顶触发的 abort：落定 verdict 记 "turn cap exceeded" 与用户中止区分。 */
  turnCapped?: boolean;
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
/** setTimeout 能接受的最大延时（2^31-1 ms）；超出的 timeout_minutes 夹到顶。 */
const MAX_TIMER_MS = 2_147_483_647;

// builtin 的默认预算：worker 100 轮、只读三件套（scout/planner/reviewer）
// 40 轮，与 60min wall-clock 看门狗（DEFAULT_TIMEOUT_MINUTES）配套——任务
// 预期在 10–60 分钟内完成，几十轮内收尾。到顶先 steer 一次收尾，再 abort，
// 落定 verdict 记 "turn cap exceeded"，与用户手动中止（verdict aborted）区分；
// 个人/项目定义可用 frontmatter max_turns / timeout_minutes 覆写。
const BUILTIN_AGENTS: AgentDefinition[] = [
  {
    name: "worker",
    description: "General-purpose subagent with the full coding tool set and an isolated context.",
    systemPrompt:
      "You are a worker subagent with full capabilities. Work autonomously on the delegated task, using the tools you need. Finish with a short report: what changed, which files, and anything the captain must know.",
    maxTurns: 100,
    source: "builtin",
  },
  {
    name: "scout",
    description: "Fast read-only recon: locate code, trace flows, and return compressed context.",
    systemPrompt:
      "You are a scout subagent. Read only: search, inspect and summarize. Do not modify files. Return the paths, symbols and facts the captain needs, compressed.",
    tools: ["read", "grep", "find", "ls"],
    maxTurns: 40,
    source: "builtin",
  },
  {
    name: "planner",
    description: "Read-only planning: turn a goal into an ordered implementation plan.",
    systemPrompt:
      "You are a planner subagent. Inspect the code read-only and return a concrete, ordered plan with file paths, risks and verification steps. Do not edit.",
    tools: ["read", "grep", "find", "ls"],
    maxTurns: 40,
    source: "builtin",
  },
  {
    name: "reviewer",
    description: "Read-only review of a change or design; returns findings and a verdict.",
    systemPrompt:
      "You are a reviewer subagent. Inspect the given change read-only and report correctness, edge cases and missing tests. End with a one-line verdict: pass or concerns.",
    tools: ["read", "grep", "find", "ls"],
    maxTurns: 40,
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
      const rawTimeout = frontmatter.timeout_minutes;
      const timeoutMinutes =
        typeof rawTimeout === "number" && Number.isFinite(rawTimeout) && rawTimeout > 0
          ? rawTimeout
          : undefined;
      agents.push({
        name: defined,
        description: String(frontmatter.description ?? ""),
        systemPrompt: body.trim(),
        tools,
        model: typeof frontmatter.model === "string" ? frontmatter.model : undefined,
        thinking: typeof frontmatter.thinking === "string" ? frontmatter.thinking : undefined,
        ...(maxTurns === undefined ? {} : { maxTurns }),
        ...(timeoutMinutes === undefined ? {} : { timeoutMinutes }),
        source,
        path: join(dir, name),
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

/**
 * 从一轮的消息里挑最后一句助手话（`launcher/headless.ts` 的 text 模式同用）。
 */
export function finalOutput(messages: unknown[]): string {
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
    const verdict = run.verdict && run.verdict !== run.status && run.verdict !== "completed" ? ` (${run.verdict})` : "";
    return `## ${run.runId} · ${run.agent} · ${run.status}${verdict}\nTask: ${run.task}\nOutput:\n${output || "(no output)"}`;
  });
  return `Subagent results:\n\n${sections.join("\n\n")}`;
}

/** `dispatch(wait:true)` 的应答文本：非正常落定时先上一行 status (verdict) 状态头。 */
function waitResultText(run: SubagentRun | undefined): string {
  if (!run) return "(no output)";
  const verdict = run.verdict && run.verdict !== run.status && run.verdict !== "completed" ? ` (${run.verdict})` : "";
  const header = run.status === "settled" ? "" : `${run.status}${verdict}\n`;
  return `${header}${run.output || "(no output)"}`;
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
 * 带 `parentSession` 头，`noExtensions` 挡住发现的用户包与官方内置扩展，
 * 再以 `excludeTools` 兜住两级规则。
 *
 * 选择性装载（issue_3 阶段 A2）：inline 工厂里只加 todos——纯文件型扩展，
 * 子会话自己写自己的计划（`<状态根>/todos/<runId>.json`，子会话 id 即 runId，
 * 与名册 `list()` 的只读投影读取落点一致），批准稿的分组计划视图/ticker 因此
 * 有真实产出。ask/visualize 等需宿主页面的 zu 扩展仍排除；开关与主会话同一
 * 机制（`composeExtensions` 读 `disabledExtensions`），技能随扩展一起进子会话。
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
      // 有界 bash（硬超时模式）：子代理没有后台任务面，到预算直接杀进程并返回
      // 超时错误；壳设置先取 captain 共享的 settingsManager，装配后再按子会话
      // services 回填一次（测试注入的假 services 可能没有）。
      const bashShell: BashShellSettings = {};
      syncBashShellSettings(bashShell, shared?.settingsManager);
      // 分类守卫的会话引用：工厂在装配期执行，handler 在 message_end 才读
      const childRef: { session: AgentSession | null } = { session: null };
      // todos 按子会话 id（即 runId）建键：计划落点与名册投影的读取落点同源
      // （同一个 host.stateDir 推导）。组合机制与主会话一致——用户关掉 todos
      // 时工具、技能与提示节一起缺席，投影如实降级「无 plan」。
      // 定义带 `tools` 白名单时（scout/planner/reviewer 只读四件），白名单仍是
      // 工具面的唯一权威：todo_* 注册了也被它滤掉，只读代理不产出计划。
      const todosComposed = composeExtensions(
        [todosExtensionEntry(run.runId, stateDir)],
        await readZuSettings(host.agentDir, stateDir),
      );
      const built = await makeServices({
        cwd: captain.cwd,
        agentDir: host.agentDir,
        ...(shared ? { modelRuntime: shared.modelRuntime, settingsManager: shared.settingsManager } : {}),
        resourceLoaderOptions: {
          noExtensions: true,
          appendSystemPrompt: [definition.systemPrompt],
          // noExtensions 只挡发现的用户包，inline 工厂照常装载
          extensionFactories: [
            abortClassificationExtension(() => childRef.session),
            // 批注投影与主会话同一守卫：任务文本可能原样转发用户消息，
            // 尾块在子会话的模型边界同样要换成引用材料块
            quoteProjectionExtension(),
            // 覆盖内置 bash：子代理的硬超时守卫（默认 120s / 上限 600s）
            boundedBashExtension({ cwd: captain.cwd, shell: bashShell }),
            ...todosComposed.factories,
          ],
          ...(todosComposed.skillDirs.length > 0 ? { additionalSkillPaths: todosComposed.skillDirs } : {}),
        },
      });
      syncBashShellSettings(bashShell, built.settingsManager);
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
        // 纵深防御：子会话装了 todos，也绝不能派发或列出（两级规则）；
        // 后台 bash 三工具同样排除——后台任务的归属是主会话（任务按会话 id
        // 记账、完成通知发给主会话的模型），子代理没有它们的生产者/消费者面；
        // 子代理自己的 bash 走 bounded bash 的硬超时模式（boundedBashExtension）。
        excludeTools: ["dispatch", "list_agents", "background_bash", "task_output", "task_stop"],
      });
      const session = created.session;
      childRef.session = session;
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
 * 一次执行的世代身份（Q45）：spawn 与 resume 都算新执行，各铸一个新值。
 * 用 `node:crypto` 的 UUID（不依赖 SDK，也不多一个包）。
 */
export function nextExecutionId(): string {
  return randomUUID();
}

/** 世代不匹配的拒受理原因。措辞进应答 error 与模型可见的工具结果，保持稳定可断言。 */
function staleExecutionMessage(runId: string, expected: string, live: string | undefined): string {
  return `stale execution for run ${runId}: expected ${expected}, live ${live ?? "(none)"}`;
}

/** 该 live 条目此刻是否真可停：与 `abort()` 的受理面一致，不猜 status。 */
function isStoppable(entry: LiveRun): boolean {
  // 已经请求过停止的（aborted 旗标置上、会话中止在途）不再给能力位：同一个
  // 世代不需要第二个 Stop。
  return !entry.aborted;
}

/** 落定副本去投影字段（stopControl 与 plan 都是投影，不属于记录）。 */
function stripProjectionFields(run: SubagentRun): SubagentRun {
  if (!run.stopControl && !run.plan) return run;
  const { stopControl: _stop, plan: _plan, ...rest } = run;
  return rest;
}

/**
 * live 行的投影副本：总拷贝，不把管理器的内部对象递出（否则调用方改一行
 * 就是改在飞的事实）；可停时附 `stopControl{runId, execution}`。
 */
function projectLiveRun(entry: LiveRun): SubagentRun {
  const { stopControl: _stop, plan: _plan, ...run } = entry.run;
  if (!isStoppable(entry)) return run;
  return { ...run, stopControl: { runId: entry.run.runId, execution: entry.execution } };
}

/**
 * 子会话计划 → 只读投影（issue_19 阶段 A）：与 `TodoFile` 同构（散件道 + 组），
 * 条目裁到 id/标题/状态/来源——完成记录不进名册。空计划（无任何条目与组）读成
 * 缺席：页面据此降级「无 plan」状态行，而不是画一个 0/0 的空计划。
 */
function planProjectionOf(file: TodoFile): TodoFile | undefined {
  if (file.todos.length === 0 && file.groups.length === 0) return undefined;
  const trim = (todo: Todo): Todo => ({ id: todo.id, title: todo.title, status: todo.status, origin: todo.origin });
  return {
    v: 1,
    todos: file.todos.map(trim),
    groups: file.groups.map((group) => ({ id: group.id, title: group.title, todos: group.todos.map(trim) })),
  };
}

/**
 * 名册的 per-run plan 投影：跨会话**只读**现读子会话的计划存储
 * （`<状态根>/todos/<runId>.json`，子会话 id 即 runId）。每次 `list()` 现读，
 * 不缓存陈旧计划；子会话 dispose/终态后计划文件仍在盘上，投影随文件当前内容，
 * 文件缺失/空/不可读则缺席（`readPlan` 已把坏文件读成空计划）。绝不写子会话。
 * 投影附在拷贝上，不反写 live 的 run 对象，也不落索引。
 */
function withPlanProjection(run: SubagentRun, planRoot: string): SubagentRun {
  const plan = planProjectionOf(readPlan(run.runId, planRoot));
  return plan ? { ...run, plan } : run;
}

/** 运行记录 → 镜像的活态字段（`status`/`liveState` 现算用，不读会话文件）。 */
function mirrorRecordOf(run: SubagentRun): SubagentMirrorRecord {
  return {
    status: run.status,
    startedAt: run.startedAt,
    ...(run.settledAt !== undefined ? { settledAt: run.settledAt } : {}),
    ...(run.execution !== undefined ? { execution: run.execution } : {}),
  };
}

/**
 * live 行的镜像会话面：原样子会话的条目、消息与事件订阅。
 *
 * 子会话还在建（`entry.session` 为空）时给空快照——那是空读，不是文件丢了
 * （`mirrorFileResolution` 的空读裁决同此）；`open` 因此仍然成功。调用方会在有
 * 上一代转录（排队中的 `resume` 行）时先读文件，不会拿空快照去盖掉已有的内容。
 */
function liveMirrorFace(entry: LiveRun, session: AgentSession): SubagentMirrorFace {
  return {
    execution: entry.execution,
    entries: () => ({
      entries: session.sessionManager.getEntries(),
      leafId: session.sessionManager.getLeafId(),
    }),
    messages: () => session.messages as unknown[],
    facts: () => ({
      sessionId: session.sessionId,
      ...(session.sessionFile ? { sessionFile: session.sessionFile } : {}),
      messageCount: session.messages.length,
      // 事实字段：live 会话有现值才带，页面据此降级（无事实就不画）
      ...(session.model ? { model: session.model } : {}),
      ...(session.thinkingLevel ? { thinkingLevel: session.thinkingLevel } : {}),
      isStreaming: session.isStreaming,
      // 子会话的工作目录从会话管理器证实（= captain 的 cwd，建子会话时写进头）
      ...(session.sessionManager.getCwd() ? { cwd: session.sessionManager.getCwd() } : {}),
    }),
    subscribe: (listener) => session.subscribe(listener),
  };
}

/** 排队中的子会话面：什么都没有，但记录可证（与 `mirrorFileResolution` 的空读同语义）。工作目录证不了，不带 */
function pendingMirrorFace(entry: LiveRun): SubagentMirrorFace {
  return {
    execution: entry.execution,
    entries: () => ({ entries: [], leafId: null }),
    messages: () => [],
    facts: () => ({ sessionId: entry.run.runId, messageCount: 0 }),
  };
}

/**
 * 文件源的镜像会话面：只读打开既有转录。
 *
 * 每次读都重新 `open`：镜像是查看器，读到文件的当前内容比省一次打开更要紧
 * （captain 不在而转录仍在增长时，快照要跟着长）。这里绝不 `create`——解析
 * 不出既有的会话就显式失败。
 */
function fileMirrorFace(path: string, run: SubagentRun | undefined): SubagentMirrorFace {
  return {
    ...(run?.execution !== undefined ? { execution: run.execution } : {}),
    entries: () => {
      const manager = SessionManager.open(path);
      return { entries: manager.getEntries(), leafId: manager.getLeafId() };
    },
    messages: () => SessionManager.open(path).buildSessionContext().messages ?? [],
    facts: () => {
      const manager = SessionManager.open(path);
      return {
        sessionId: manager.getSessionId(),
        ...(manager.getSessionFile() ? { sessionFile: manager.getSessionFile() } : {}),
        messageCount: (manager.buildSessionContext().messages ?? []).length,
        // 工作目录从转录文件头证实（会话建立时写下的 cwd）
        ...(manager.getCwd() ? { cwd: manager.getCwd() } : {}),
      };
    },
  };
}

/**
 * captain runtime 不在了（休眠/从未开/进程重启）时的镜像数据源：直接查状态根
 * 下的名册与转录文件。只读，且与 `SubagentManager.mirrorSource()` 同一条裁决
 * 纪律——记录丢了就退回 `_{runId}.jsonl` 后缀，仍不可证则显式失败。
 */
function detachedMirrorSource(stateDir: string): SubagentMirrorSource {
  const record = (captainId: string, runId: string): SubagentRun | undefined => {
    const run = readSettledRuns(stateDir).find((entry) => entry.runId === runId);
    // 名册是全局的：地址里的 captain 与记录不符就当没有这条 run，
    // 不能让一个 captain 的镜像读到别人的子会话。
    return run && run.captainId === captainId ? run : undefined;
  };
  return {
    resolve: (captainId, runId) =>
      mirrorFileResolution(stateDir, captainId, runId, record(captainId, runId)),
    record: (captainId, runId) => {
      const run = record(captainId, runId);
      return run ? mirrorRecordOf(run) : undefined;
    },
  };
}

/**
 * 「读文件」这一态的裁决：记录里的 `sessionPath` 优先，索引丢了路径就退回
 * `_{runId}.jsonl` 后缀（`deriveSubagentSessionFile`）。两条都不成立就是不可证，
 * 带上原因失败——空快照会被当成一次成功读取。
 *
 * 解析出来的路径还要过一道物理闸（`subagentTranscriptInRoot`）：必须在
 * `subagentsRoot(stateDir)/<captainId>/` 之下。它与「记录里的 captainId 与地址相符」
 * 是两道独立的闸——一道管磁盘事实，一道管名册事实，不合并。
 */
function mirrorFileResolution(
  stateDir: string,
  captainId: string,
  runId: string,
  run: SubagentRun | undefined,
): SubagentMirrorResolution {
  const root = join(subagentsRoot(stateDir), captainId);
  const path = deriveSubagentSessionFile(captainId, runId, { sessionPath: run?.sessionPath, root });
  if (!path) {
    return {
      ok: false,
      error: run
        ? `run ${runId}: its transcript is not recoverable after a restart`
        : `run ${runId} is not in the roster of captain ${captainId}`,
    };
  }
  const inside = subagentTranscriptInRoot(root, path);
  if (!inside) {
    return {
      ok: false,
      error: `run ${runId}: its transcript cannot be resolved inside the subagent root of captain ${captainId}`,
    };
  }
  return { ok: true, face: fileMirrorFace(inside, run) };
}

/**
 * 物理路径闸：转录文件必须在 `<stateDir>/subagents/<captainId>/` 之下，按
 * **canonical 路径**判（两侧都 realpath，符号链接算越界），不做字符串前缀比碰运气。
 *
 * 为什么要这道闸：`run.sessionPath` 是磁盘上的索引事实，可能陈旧也可能被人手工
 * 改过；本仓库对不可信的磁盘事实一贯先验形状再信（`readSettledRuns` 的坏文件读成
 * 空表、`title/core.ts` 的 `titleStateOf` 宁缺毋滥，同一个味）。只读查看一个子代理
 * 不该变成读任意会话文件的口子。
 * 解不出（任一侧不存在、无权限）也算越界：不可证就是失败。
 *
 * 只有「读文件」这一态需要它：live 态读的是进程内已存在的会话对象，不开任何路径。
 */
function subagentTranscriptInRoot(root: string, path: string): string | undefined {
  let canonicalRoot: string;
  let canonicalFile: string;
  try {
    canonicalRoot = realpathSync(root);
    canonicalFile = realpathSync(path);
  } catch {
    return undefined;
  }
  const rel = relative(canonicalRoot, canonicalFile);
  // 空串 = 同一个路径（这里要的是文件，不算在内）；绝对 = 不同根盘；以 `..` 起头
  // = 往上跳出了根。三种都是越界。
  if (rel.length === 0 || isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) {
    return undefined;
  }
  return canonicalFile;
}

/**
 * 生产用的镜像数据源解析（`subagent-mirror.ts` 的地址 → 数据源）。
 *
 * captain runtime 活着就用它的管理器（live 会话面 + 事件流），否则退回状态根
 * 下的名册与转录（只读快照，无事件流）。**按需启动纪律在调用方**：这里只查询
 * 已存在的 captain，绝不为「看一眼子代理」拉起它的 runtime。
 */
export function createSubagentMirrorResolver(options: {
  stateDir: () => string;
  captain: (captainId: string) => SubagentMirrorSource | undefined;
}): (captainId: string, runId: string) => SubagentMirrorSource | undefined {
  return (captainId) => options.captain(captainId) ?? detachedMirrorSource(options.stateDir());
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
  /**
   * 本对话的 spawn override（issue_21 loadout）：定义名 → 模型/档位。优先级
   * 本对话 override > 定义 frontmatter > captain 默认——后两级本来就是
   * runner 的解析链，这里只在定义上覆写第一级。
   */
  private readonly agentOverrides = new Map<string, SubagentLoadoutOverride>();
  /**
   * 本对话的移除集（issue_24 loadout subagents 面）：runtime 定稿时传入。
   * 命中者在定义解析处按未知名字拒绝（复用 unknownAgent 形状）——移除是
   * dispatch 期生效，不重跑发现。
   */
  private readonly agentRemovals = new Set<string>();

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

  /**
   * 载入本对话的 spawn override（loadout 定稿时由 runtime 调）：null 值清除
   * 该名的 override，其余按名覆盖（部分字段与既有 override 合并）。
   */
  applyAgentOverrides(overrides: Record<string, SubagentLoadoutOverride | null>): void {
    for (const [name, value] of Object.entries(overrides)) {
      if (value === null) {
        this.agentOverrides.delete(name);
        continue;
      }
      const merged = { ...this.agentOverrides.get(name), ...value };
      if (merged.model === undefined && merged.thinking === undefined) this.agentOverrides.delete(name);
      else this.agentOverrides.set(name, merged);
    }
  }

  /**
   * 载入本对话的移除集（issue_24 loadout 定稿时由 runtime 调，review 修复）：
   * 整体替换为定稿投影的 subagents 移除集。命中者 spawn/resume 一律按未知
   * 名字拒绝——名单口径与 definitionFor 一致（trim + 小写）。
   */
  applyAgentRemovals(removals: ReadonlySet<string>): void {
    this.agentRemovals.clear();
    for (const name of removals) this.agentRemovals.add(name.trim().toLowerCase());
  }

  /**
   * 定义 + 两级覆写的有效定义：会话级 override 盖 frontmatter，本次派发的
   * 覆写再盖会话级（优先级 本次覆写 > 本对话 override > frontmatter > captain
   * 默认——最后一级由 runner 兜底）。两级都缺（或都无此名字的 override）时
   * 原样返回，不拷贝。字段按名字独立覆写：本次只给 model 时，thinking 仍从
   * 下一级沿用。
   */
  private definitionWithOverrides(definition: AgentDefinition, dispatchOverride?: SubagentLoadoutOverride): AgentDefinition {
    const override = this.agentOverrides.get(definition.name);
    if (!override && !dispatchOverride) return definition;
    const conversation = override
      ? {
          ...definition,
          ...(override.model !== undefined ? { model: override.model } : {}),
          ...(override.thinking !== undefined ? { thinking: override.thinking } : {}),
        }
      : definition;
    if (!dispatchOverride) return conversation;
    return {
      ...conversation,
      ...(dispatchOverride.model !== undefined ? { model: dispatchOverride.model } : {}),
      ...(dispatchOverride.thinking !== undefined ? { thinking: dispatchOverride.thinking } : {}),
    };
  }

  private nextRunId(): string {
    // 时间戳+序号管可读与排序，随机尾巴管全局唯一：本切片把 runId 从索引键
    // 升格为跨会话共享的计划文件路径（<todos>/<runId>.json），per-manager
    // 序号在「同进程双 captain 同毫秒同序」时撞路径互相覆写计划（评审修复）。
    return `run-${Date.now().toString(36)}-${++this.seq}-${randomUUID().slice(0, 8)}`;
  }

  /**
   * 世代闸门的判据：这次执行是否仍是当前占着该 runId 的那一代（Q45）。
   *
   * 为什么需要：`resume` 沿用 runId，于是同一 runId 的两代执行能并存于一条
   * 异步链上——老一代的 runner promise 还在途时，`archiveCaptain` 已把它落定
   * 并从 live 表摘掉，resume 又拿同一个 runId 开了新一代。此时老一代的终态
   * 必须整体丢弃：写状态会覆盖新执行的 status，`saveSettled` 会覆盖新执行的
   * 索引记录，`zu.delivery` 与 pending 会让主会话的模型读到一份过期结果。
   * 条目身份（引用）比世代值更严——同值重铸也算换代。
   */
  private isCurrent(entry: LiveRun): boolean {
    return this.live.get(entry.run.runId) === entry;
  }

  /**
   * 终态写入的唯一闸门：非当前世代就丢弃并记日志，返回 true 表示调用方
   * 必须就此为止（不写状态、不入册、不发交付条目、不入 pending）。
   */
  private dropStale(entry: LiveRun, from: string): boolean {
    if (this.isCurrent(entry)) return false;
    this.host.log(
      `subagent terminal dropped: ${from} for run ${entry.run.runId} execution ${entry.execution} is superseded`,
    );
    return true;
  }

  private agentsFor(captain: SubagentCaptain): AgentDefinition[] {
    return discoverAgents(captain.cwd, this.host.agentDir, this.host.projectTrusted(captain.cwd), (line) =>
      this.host.log(line),
    );
  }

  /**
   * 大小写不敏感、忽略首尾空白；不做模糊或别名匹配，避免误派。命中时返回
   * 定义本身，运行记录的 `agent` 因此总是规范名。本对话移除集命中 = 未命中
   * （issue_24）：调用方抛 unknownAgent，形状与真未知一致。
   */
  private definitionFor(agents: AgentDefinition[], name: string): AgentDefinition | null {
    const wanted = name.trim().toLowerCase();
    if (!wanted) return null;
    if (this.agentRemovals.has(wanted)) return null;
    return agents.find((agent) => agent.name.toLowerCase() === wanted) ?? null;
  }

  /** 未命中时把当前可用的名字（含项目 agent，剔除已移除者）一并告诉模型。 */
  private unknownAgent(name: string, agents: AgentDefinition[]): Error {
    const available = agents
      .filter((agent) => !this.agentRemovals.has(agent.name.toLowerCase()))
      .map((agent) => agent.name)
      .join(", ");
    return new Error(`unknown agent: ${name}; available: ${available || "(none)"}`);
  }

  /**
   * 名册投影：能力位在投影上现算，不写回 live 的 run 对象（写了就会随终态
   * 落进索引，重启后遗留行便带着一个按不动也按得坏的钮）。
   */
  list(filter: { captainId?: string } = {}): SubagentRun[] {
    const planRoot = todosRoot(this.host.stateDir ?? zuStateDir(this.host.agentDir));
    const settled = this.host.settledRuns();
    const byId = new Map<string, SubagentRun>();
    // 落定副本一律不带投影字段：索引里若混进旧字段（别的写入方或旧版本），
    // 也不能让它画出一个语义不确定的 Stop 或一份陈旧的 plan。
    for (const run of settled) byId.set(run.runId, stripProjectionFields(run));
    // 活运行比它的落定副本新（resume 沿用了 runId）。
    for (const entry of this.live.values()) byId.set(entry.run.runId, projectLiveRun(entry));
    // per-run plan 投影：现读子会话计划存储，随当前事实（不缓存陈旧 plan）。
    // 过滤先于现读：带 captainId 的调用不为其它 captain 的行白读文件
    //（名册随落定增长，每次 list 是「1 次索引 + N 次计划文件」同步读）。
    return [...byId.values()]
      .filter((run) => !filter.captainId || run.captainId === filter.captainId)
      .sort((a, b) => b.startedAt - a.startedAt)
      .map((run) => withPlanProjection(run, planRoot));
  }

  run(runId: string): SubagentRun | undefined {
    // 与 list() 同款防御：索引里若混进旧投影字段（别的写入方或旧版本），不让
    // 它经单条读口递出陈旧 plan/stopControl——dispatch 工具应答与 wait() 走
    // 这条路。clean 记录原样返回（引用不变），claim→saveSettled 顺带自愈索引。
    const run = this.live.get(runId)?.run ?? this.host.settledRuns().find((entry) => entry.runId === runId);
    return run ? stripProjectionFields(run) : undefined;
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

  /**
   * 起一个新运行，并在模型这一轮结束前返回受理。`override` 是页面手动派发的
   * 本次覆写（model/thinking，可缺省）：只作用于这一个运行，不进本对话的
   * override map；缺省时与旧调用面逐字节同行为。
   */
  spawn(captainId: string, agentName: string, task: string, override?: SubagentLoadoutOverride): SubagentRun {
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
    this.begin(captain, definition, run, task, false, override);
    return run;
  }

  /** 重开一个落定的子代理会话文件，续跑。runId 沿用、世代新开（`begin` 铸）。 */
  resume(captainId: string, runId: string, task: string): SubagentRun {
    const captain = this.host.captainFor(captainId);
    if (!captain) throw new Error("captain session is not open");
    if (this.live.has(runId)) throw new Error("run is still live");
    const previous = this.host.settledRuns().find((run) => run.runId === runId);
    // 落定记录的 sessionPath 可能缺失（旧版本索引或被中断的终态）：与只读
    // 镜像同源，退回按 runId 后缀在盘上找回转录（settle 已兜一次，这里给
    // 旧索引再兜一层）。
    const sessionPath =
      previous?.sessionPath ??
      (previous
        ? deriveSubagentSessionFile(previous.captainId, previous.runId, {
            stateDir: this.host.stateDir ?? zuStateDir(this.host.agentDir),
          })
        : undefined);
    if (!previous || !sessionPath) throw new Error("settled run has no session file");
    const agents = this.agentsFor(captain);
    const definition = this.definitionFor(agents, previous.agent);
    if (!definition) throw this.unknownAgent(previous.agent, agents);
    const run: SubagentRun = {
      // 落定副本先剥投影再续：索引混进的旧字段不得随 resume 重进新记录
      //（与 list()/run() 同一威胁模型，评审修复）。
      ...stripProjectionFields(previous),
      sessionPath,
      task,
      status: "queued",
      startedAt: Date.now(),
      settledAt: undefined,
      verdict: undefined,
      output: undefined,
      collected: false,
      // 能力位属于投影不属于记录；execution 由 begin 换成新一代。
      stopControl: undefined,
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
    dispatchOverride?: SubagentLoadoutOverride,
  ): void {
    // 每次执行铸一个新世代（spawn 与 resume 都从这里进，两条路天然分开）。
    const execution = nextExecutionId();
    run.execution = execution;
    this.host.appendCaptainNote("dispatch", `${resume ? "Resumed" : "Dispatched"} ${run.agent} · ${run.runId}`, {
      runId: run.runId,
      agent: run.agent,
      task,
      execution,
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
      ...(dispatchOverride ? { dispatchOverride } : {}),
      session: null,
      aborted: false,
      started: false,
      execution,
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
    const { run, captain, task, resume } = entry;
    // 看门狗从真正起跑算起（排队不算），保证每个已开始的运行都有回音。
    this.armWatchdog(entry);
    // spawn 期解析（issue_21 + 本次派发覆写）：优先级 本次覆写 > 本对话
    // override > 定义 frontmatter，captain 默认仍由 runner 兜底（definition.
    // model/thinking 缺省时的回落链不动；模型解析逻辑本身不变，只变优先级）。
    const definition = this.definitionWithOverrides(entry.definition, entry.dispatchOverride);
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
      // 迟到终态闸门（Q45）：runner 在途期间这一代可能已被 archive/abort 落定
      // 并被 resume 重开。那时本次结果属于过期的一代，写下去会覆盖新执行的
      // 状态/索引记录，所以先于任何字段改动丢掉。
      if (this.dropStale(entry, "runner result")) return;
      run.sessionPath = result.sessionPath || run.sessionPath;
      const status: SubagentStatus =
        run.status === "interrupted" ? "interrupted" : entry.aborted || result.aborted ? "aborted" : "settled";
      const verdict =
        status === "settled"
          ? (result.output.match(/verdict:\s*(.+)/i)?.[1] ?? "completed")
          : entry.turnCapped && !entry.abortReason
            ? "turn cap exceeded"
            : status;
      this.settle(entry, status, result.output, verdict);
    } catch (error) {
      // 失败路径同样走闸门：过期一代撞上的错不能盖在新执行身上。
      if (this.dropStale(entry, "runner failure")) return;
      this.settle(entry, "failed", error instanceof Error ? error.message : String(error));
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
      entry.turnCapped = true;
      return "abort";
    }
    if (state.turns >= cap && info?.continuing && !state.wrapped) {
      state.wrapped = true;
      return "wrap-up";
    }
    return "continue";
  }

  /**
   * 唯一的终态写入点（Q45）：入口就是世代闸门，所以 archive/dispose/abort
   * 的级联与 runner 的正常落定走同一道门，不会绕过。
   */
  private settle(entry: LiveRun, status: SubagentStatus, output: string, verdict: string = status): void {
    this.disarmWatchdog(entry);
    if (this.dropStale(entry, "settle")) return;
    const run = entry.run;
    // 转录路径的统一兜底：看门狗/archive/dispose 的终态没走 runner 正常返回，
    // 但会话文件按 runId 后缀就在盘上——resume() 与只读镜像都读这条路径。
    const transcript = this.transcriptPath(entry);
    if (transcript) run.sessionPath = transcript;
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
      // 终态属于那一代：页面据此不会把新一代当成已落定。
      execution: entry.execution,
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

  /** 给一个刚开始执行的运行上膛 run 级 wall-clock 看门狗。 */
  private armWatchdog(entry: LiveRun): void {
    const minutes = entry.definition.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    const timer = setTimeout(() => this.onWatchdog(entry), Math.min(minutes * 60_000, MAX_TIMER_MS));
    // 不扣住事件循环：挂着的运行不该让进程/测试退出时等 60 分钟。
    timer.unref?.();
    entry.watchdog = timer;
    entry.watchdogMinutes = minutes;
  }

  private disarmWatchdog(entry: LiveRun): void {
    if (!entry.watchdog) return;
    clearTimeout(entry.watchdog);
    entry.watchdog = undefined;
  }

  /** 这次执行的转录路径：记录 > 活会话 > 按 runId 后缀从盘上找回。 */
  private transcriptPath(entry: LiveRun): string | undefined {
    const run = entry.run;
    if (run.sessionPath) return run.sessionPath;
    if (entry.session?.sessionFile) return entry.session.sessionFile;
    const stateDir = this.host.stateDir ?? zuStateDir(this.host.agentDir);
    return deriveSubagentSessionFile(run.captainId, run.runId, { stateDir });
  }

  /**
   * 看门狗到点：跑飞/挂死的运行不能沉默。在世代闸门内以 `failed (timeout)`
   * 落定（不动 abortReason，照常进 pending 投递唤醒），再叫停还在跑的子会话；
   * runner 的迟到终态由世代闸门丢掉。回音带上转录指针，便于继续/续跑。
   */
  private onWatchdog(entry: LiveRun): void {
    entry.watchdog = undefined;
    if (this.dropStale(entry, "watchdog")) return;
    const minutes = entry.watchdogMinutes ?? DEFAULT_TIMEOUT_MINUTES;
    entry.aborted = true;
    void Promise.resolve()
      .then(() => entry.session?.abort())
      .catch((error) => {
        this.host.log(
          `subagent abort after timeout failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    const transcript = this.transcriptPath(entry);
    const pointer = transcript ? `\nTranscript: ${transcript}` : "";
    this.settle(entry, "failed", `timed out after ${minutes} min and was aborted${pointer}`, "timeout");
  }

  async inject(runId: string, message: string, execution?: string): Promise<void> {
    const entry = this.live.get(runId);
    // 世代校验（Q45）：带了期望世代就必须是当前执行，否则消息会打进一次
    // 重开的新一代话（调用方看到的还是老名册行）。不带则保持旧行为。
    if (execution && entry?.execution !== execution) {
      throw new Error(staleExecutionMessage(runId, execution, entry?.execution));
    }
    if (!entry?.session) throw new Error("run is not live");
    await entry.session.sendUserMessage(message, { deliverAs: "steer" });
  }

  /**
   * 往一个在飞运行的计划里追加一条（`_zu/todos/write` 的 runId 定向路径）：
   * 活检（queued/running 都算 live）→ 世代比对（与 abort/inject 同纪律，带了
   * 期望世代就必须是当前执行）→ 只收 add（页面只往运行计划里追加）→ 写该
   * 运行的计划文件（与 captain 同一根，按 runId 键控，子会话 id 即 runId）→
   * 子会话已建（running）时照 captain 面板编辑同款发一条 plan note steer，
   * 还在排队时不发（条目已在它将读的计划文件里）。
   *
   * runtime 只做线形状解析，这条路径的事实与拒受理都归管理器：失败回
   * `{ ok:false, error }`，error 就是应答 error 的原话（applyTodoOp 的原因码
   * 或上面的拒受理原话），成功带写入后的计划。绝不改 run 记录与名册。
   */
  async appendToRunPlan(
    runId: string,
    op: unknown,
    execution?: string,
  ): Promise<{ ok: true; plan: TodoFile } | { ok: false; error: string }> {
    const entry = this.live.get(runId);
    if (!entry) return { ok: false, error: "run is not live" };
    if (execution && entry.execution !== execution) {
      return { ok: false, error: staleExecutionMessage(runId, execution, entry.execution) };
    }
    if (typeof op !== "object" || op === null || (op as { kind?: unknown }).kind !== "add") {
      return { ok: false, error: 'only "add" ops are supported for a run\'s plan' };
    }
    const root = todosRoot(this.host.stateDir ?? zuStateDir(this.host.agentDir));
    const before = readPlan(runId, root);
    const result = applyTodoOp(runId, root, op);
    if (!result.ok) return { ok: false, error: result.reason };
    if (entry.session) {
      const note = noteFor(planEditFacts(op, before));
      if (note) {
        try {
          await entry.session.sendUserMessage(formatPlanNotes([note]), { deliverAs: "steer" });
        } catch (error) {
          // 文件已写成；steer 失败不打回这次编辑（照 PlanSteer 的容忍口径）。
          this.host.log(`subagent plan steer failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    }
    return { ok: true, plan: result.file };
  }

  /**
   * 用户/模型的中止。带了 `execution` 就与 live 条目的世代严格比对（Q45）：
   * 不匹配则不中止、不改状态，只回原因——迟到的老命令不能停掉新一代。
   * 不带则保持旧行为（兼容旧页面/旧模型），这次中止自然记在本条目的世代上。
   */
  async abort(runId: string, execution?: string): Promise<SubagentAbortResult> {
    const entry = this.live.get(runId);
    if (!entry) {
      // 没有活条目：旧调用面静默无操作（现状）；带世代的调用按不匹配拒受理——
      // 要停的那一代已经不在，不能顺手停掉后来者。
      return this.abortResult(
        runId,
        execution ? staleExecutionMessage(runId, execution, undefined) : undefined,
      );
    }
    if (execution && execution !== entry.execution) {
      return this.abortResult(runId, staleExecutionMessage(runId, execution, entry.execution));
    }
    entry.abortReason = "user";
    entry.aborted = true;
    if (!entry.started) {
      // 排队的运行还没建会话；取消它就是落定。
      this.settle(entry, "aborted", "cancelled before start", "aborted");
      return this.abortResult(runId);
    }
    await entry.session?.abort();
    return this.abortResult(runId);
  }

  /** abort 的应答体：状态取中止动作之后的事实（无 live 条目则读落定副本）。 */
  private abortResult(runId: string, reason?: string): SubagentAbortResult {
    return {
      runId,
      status: this.run(runId)?.status ?? "unknown",
      ...(reason ? { reason } : {}),
    };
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
        this.settle(entry, "interrupted", entry.run.output ?? "", "interrupted");
        continue;
      }
      try {
        await entry.session?.abort();
      } catch {
        // 还没建出会话的运行在下面照常落定。
      }
      // 世代闸门（Q45）：await 期间这一代可能已被 runner 自己落定，或被 resume
      // 换成新一代——引用比对比 `live.has(runId)` 严格，不会替新执行写终态。
      if (this.isCurrent(entry)) {
        this.settle(entry, "interrupted", entry.run.output ?? "", "interrupted");
      }
    }
  }

  /**
   * 只读镜像通道（`<captainId>/<runId>` 地址）的数据源：把一个运行给成**原样的 Pi 会话面**。
   * 三源裁决（live 会话 / 排队空读 / 落定读文件）就是镜像自己的一条路（见
   * `mirrorFileResolution`），与退役前的压扁通道 `_zu/subagents/transcript` 同源，
   * 区别只在于给的是会话条目 + 事件订阅而不是拼平后的纯文本。
   *
   * 另一处值得记着的不同：这里不认领结果（不 `claim`）、不写名册、不碰
   * `collected`——查看一个子代理不该改变它的交付语义。
   */
  mirrorSource(): SubagentMirrorSource {
    const stateDir = this.host.stateDir ?? zuStateDir(this.host.agentDir);
    const record = (captainId: string, runId: string): SubagentRun | undefined => {
      const live = this.live.get(runId);
      if (live) return live.run.captainId === captainId ? live.run : undefined;
      const run = this.host.settledRuns().find((entry) => entry.runId === runId);
      return run && run.captainId === captainId ? run : undefined;
    };
    return {
      resolve: (captainId, runId) => {
        const live = this.live.get(runId);
        if (live) {
          if (live.run.captainId !== captainId) {
            return {
              ok: false,
              error: `run ${runId} does not belong to captain ${captainId}`,
            };
          }
          if (live.session) return { ok: true, face: liveMirrorFace(live, live.session) };
          // 排队中：子会话还没建。上一代有转录（被排队重开的 `resume` 行）就读它，
          // 别让空快照盖掉已有的内容；真没文件才是空读。
          const file = mirrorFileResolution(stateDir, captainId, runId, live.run);
          return file.ok ? file : { ok: true, face: pendingMirrorFace(live) };
        }
        return mirrorFileResolution(stateDir, captainId, runId, record(captainId, runId));
      },
      record: (captainId, runId) => {
        const run = record(captainId, runId);
        return run ? mirrorRecordOf(run) : undefined;
      },
    };
  }

  dispose(): void {
    this.disposed = true;
    for (const entry of this.live.values()) {
      this.disarmWatchdog(entry);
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
    // 清空 live 就是换代：下面进度的 runner promise（成功或报错）在 `settle`
    // 的闸门上会被丢掉（Q45），不会把已释放会话的终态写进索引。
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
        "Dispatch a subagent run in an isolated context. Without a runId, spawn `agent` with `task`. Builtin agents: worker, scout, planner, reviewer. Projects can add names in .pi/agents or .agents/agents; personal definitions live in the agent directory's agents/ folder. With a settled runId and a task, resume it. action=inject sends a message to a live run; action=abort stops it. Every execution carries its own `execution` id (list_agents prints it; a resume mints a new one under the same runId): pass it to abort/inject so a stale command cannot stop or message a newer run — a mismatch is refused. Returns the run id immediately unless wait=true. At most four runs execute per captain; the rest queue. Read a result with wait=true or list_agents — both claim it so it is delivered only once.",
      promptSnippet: "dispatch a subagent run (worker, scout, planner, reviewer) / resume / inject / abort",
      promptGuidelines: [
        "dispatch returns the run id immediately unless wait=true; wait=true blocks until that run settles and returns its output with a status/verdict header when the run did not settle normally.",
        "dispatch action=resume reopens a settled run by runId; the transcript path in a timeout reply names the file you can inspect or resume.",
      ],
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
        /** 期望世代（abort/inject）：取自 list_agents 的 `execution=`；缺省则照旧行处理。 */
        execution: Type.Optional(Type.String()),
        message: Type.Optional(Type.String()),
        wait: Type.Optional(Type.Boolean()),
      }),
      async execute(_toolCallId: string, params: Record<string, unknown>) {
        try {
          const action =
            typeof params.action === "string" ? params.action : params.runId ? "resume" : "spawn";
          const expected = typeof params.execution === "string" && params.execution ? params.execution : undefined;
          if (action === "abort") {
            if (typeof params.runId !== "string") return textResult("runId is required to abort", {}, true);
            const result = await manager.abort(params.runId, expected);
            // 世代不匹配：拒绝受理的原因必须让模型看见，不能它以为停成了。
            if (result.reason) {
              return textResult(result.reason, { runId: result.runId, status: result.status, reason: result.reason }, true);
            }
            return textResult(`aborted ${result.runId}`, { runId: result.runId, status: result.status });
          }
          if (action === "inject") {
            if (typeof params.runId !== "string" || typeof params.message !== "string") {
              return textResult("runId and message are required", {}, true);
            }
            await manager.inject(params.runId, params.message, expected);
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
              return textResult(waitResultText(settled), { run: settled });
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
            return textResult(waitResultText(settled), { run: settled });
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
        "List the captain's subagent runs: live and settled, with status, output, and each run's `execution` generation (abort/inject take it as `execution`; a stale one is refused). Live runs that can still be stopped are marked [stoppable]. Reading a settled run claims its result.",
      promptGuidelines: [
        "list_agents lists the captain's runs (live and settled) and claims settled results; use it between steps — runs stopped by the user are visible here even though they are not pushed to you.",
      ],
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
                    `${run.runId} ${run.agent} ${run.status}${run.verdict ? ` (${run.verdict})` : ""} execution=${run.execution ?? "unknown"}${run.stopControl ? " [stoppable]" : ""}: ${run.task.slice(0, 120)}${run.output ? `\n  ${run.output.slice(0, 400).replace(/\n/g, "\n  ")}` : ""}`,
                )
                .join("\n"),
          { runs },
        );
      },
    });
  };
}

