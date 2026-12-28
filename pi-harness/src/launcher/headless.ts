/**
 * `zu dispatch`：headless 一次性派遣 Pi agent/subagent——不进 GUI、不进交互
 * TUI，一跑即退，会话落盘共享 sessions 目录（Steer GUI 可见可续聊）。
 *
 * 机器契约第一（headless 消费方经 child_process 驱动）：stdout 只放协议、日志全走
 * stderr、永不交互、结构化报错。exit：完成 0 / 失败 1 / 顶 max_turns 3 /
 * 用法错误 2。
 *
 * **去 captain 化语义**（对照 subagents.ts 的进程内派遣）：没有主会话，就没
 * 有交付/名册/FIFO/并发槽——结果直出 stdout；`dispatch` 工具的「不能再派发」
 * 规则天然成立（本会话根本不装它，见下）。
 *
 * 与 Pi CLI 自带 `pi --print`（主 agent headless）的增量：
 * - `--subagent <name>` 子代理形态：agent 定义 frontmatter（tools/model/
 *   thinking/max_turns）作为会话 override，定义发现与 subagents.ts 同源；
 * - zu 的双层定义发现（agentDir + 项目层，项目层过 trust.ts 信任门）；
 * - 会话落盘共享 + 末帧 sessionId 作为 GUI 续聊钩子。
 *
 * **headless 不装交互扩展**：ask/queue/title/todos 等 _zu 面需要宿主页面，
 * 一次性进程没有页面可交互。`noExtensions` 挡用户包与官方内置扩展；inline
 * 工厂只装 bounded bash（覆盖内置 bash、加默认超时；不依赖宿主页面，与
 * subagents.ts 的子会话同款）——对照 subagents.ts：那边还装 quote-projection/
 * todos 是页面名册与投影要读的，这里没有任何读者。纯 Pi
 * 会话 + 定义 override；`excludeTools` 只是纵深防御（noExtensions 之后本无
 * dispatch 可言，防的是未来有人给 headless 加扩展面时忘了这条红线）。
 */

import { existsSync, statSync } from "node:fs";
import { resolve } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  getAgentDir,
  SessionManager,
  SettingsManager,
  type AgentSession,
  type AgentSessionEvent,
  type AgentSessionServices,
  type CreateAgentSessionFromServicesOptions,
  type CreateAgentSessionServicesOptions,
} from "@earendil-works/pi-coding-agent";
import { findPiSessionFile } from "../runtime";
import { discoverAgents, finalOutput, WRAP_UP, type AgentDefinition } from "../subagents";
import { boundedBashExtension, syncBashShellSettings, type BashShellSettings } from "../bounded-bash";
import { packageOutputOptions } from "../package-output";
import { resolveProjectTrust } from "../trust";

/** `--model`/frontmatter `model` 解析出的会话模型（不引 pi-ai 的类型面）。 */
type SessionModel = CreateAgentSessionFromServicesOptions["model"];
/** 与 subagents.ts 同款：thinking 档位取 AgentSession.setThinkingLevel 的参数面。 */
type ThinkingLevel = Parameters<AgentSession["setThinkingLevel"]>[0];

// ── 结果词汇 ────────────────────────────────────────────────────────

/** done 帧 exitReason 与进程 exit code 的取值（exitCodeFor 是唯一映射）。 */
export type DispatchExitReason = "completed" | "error" | "aborted" | "max-turns";

/** --json 的末帧：GUI 续聊钩子 sessionId 必带（会话已落盘，可被 mux 打开）。 */
export interface HeadlessDoneFrame {
  type: "done";
  sessionId: string;
  exitReason: DispatchExitReason;
}

/** --json 的失败末帧（会话已建时也带 sessionId；与 done 二选一收尾）。 */
export interface HeadlessErrorFrame {
  type: "error";
  message: string;
  sessionId?: string;
}

/** exit 映射表：完成 0 / 失败 1 / 顶 max_turns 3 / 用法错误 2。 */
export function exitCodeFor(reason: DispatchExitReason): number {
  switch (reason) {
    case "completed":
      return 0;
    case "max-turns":
      return 3;
    case "aborted":
    case "error":
      return 1;
  }
}

// ── 参数解析 ────────────────────────────────────────────────────────

/** 用法错误（exit 2）：参数本身的问题，重试同样的调用不会变好。 */
export class DispatchUsageError extends Error {}

export interface DispatchArgs {
  cwd: string;
  subagent?: string;
  model?: string;
  maxTurns?: number;
  json: boolean;
  continueSessionId?: string;
  prompt?: string;
}

const FLAGS_WITH_VALUE = new Set(["--cwd", "--subagent", "--model", "--max-turns", "--continue"]);

/**
 * 只认契约里的 flag 集；`--flag value` 与 `--flag=value` 同效，`--` 之后全是
 * 位置参数。多个位置参数按空格拼回一句（对 shell 引号习惯宽容），零个位置
 * 参数时 prompt 缺省——由调用方读 stdin。
 */
export function parseDispatchArgv(argv: string[], defaults: { cwd?: string } = {}): DispatchArgs {
  const positional: string[] = [];
  let cwd: string | undefined;
  let subagent: string | undefined;
  let model: string | undefined;
  let maxTurns: number | undefined;
  let json = false;
  let continueSessionId: string | undefined;
  let literal = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (literal) {
      positional.push(arg);
      continue;
    }
    if (arg === "--") {
      literal = true;
      continue;
    }
    if (arg.startsWith("--")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
      if (name === "--json") {
        json = true;
        continue;
      }
      if (!FLAGS_WITH_VALUE.has(name)) throw new DispatchUsageError(`unknown option: ${name}`);
      const value = inline ?? argv[index + 1];
      if (value === undefined || value === "") throw new DispatchUsageError(`option ${name} needs a value`);
      if (inline === undefined) index += 1;
      switch (name) {
        case "--cwd":
          cwd = value;
          break;
        case "--subagent":
          subagent = value;
          break;
        case "--model":
          model = value;
          break;
        case "--continue":
          continueSessionId = value;
          break;
        case "--max-turns": {
          const parsed = Number(value);
          if (!Number.isInteger(parsed) || parsed <= 0) {
            throw new DispatchUsageError(`--max-turns expects a positive integer, got: ${value}`);
          }
          maxTurns = parsed;
          break;
        }
      }
      continue;
    }
    positional.push(arg);
  }
  return {
    cwd: resolve(cwd ?? defaults.cwd ?? process.cwd()),
    ...(subagent !== undefined ? { subagent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    json,
    ...(continueSessionId !== undefined ? { continueSessionId } : {}),
    ...(positional.length > 0 ? { prompt: positional.join(" ") } : {}),
  };
}

/** prompt 省略时读 stdin 全文（管道同款）；TTY 不读——headless 永不交互。 */
function readStdinAll(): Promise<string> {
  if (process.stdin.isTTY) return Promise.resolve("");
  return new Promise((resolve, reject) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk: string) => {
      data += chunk;
    });
    process.stdin.once("end", () => resolve(data));
    process.stdin.once("error", reject);
  });
}

// ── --json 的事件帧（Pi --mode json 词汇） ──────────────────────────

/**
 * AgentSessionEvent → Pi `--mode json` 的线上事件。SDK 的实现
 * （dist/modes/json-event.js）不在包 exports 面上，按其公开输出协议本地实现
 * （docs/json.md；runtime.ts 的 toWireEvent 是同源先例）：
 * 非 message_update 原样；message_update 只留 usage 与 assistantMessageEvent
 * （剥掉累积快照 partial；toolcall_start 从 partial 里取工具调用的 id 与
 * toolName 补上）。partial 缺内容时 SDK 对齐版会抛错——单帧坏数据不能崩掉
 * 输出管道，这里降级为剥 partial 的普通 delta（调用方可在 emit 处记日志）。
 */
export function zuJsonEvent(event: AgentSessionEvent): unknown {
  if (event.type !== "message_update") return event;
  const { partial, ...rest } = event.assistantMessageEvent as Record<string, unknown> & { type: string };
  if (rest.type === "toolcall_start" && partial && typeof partial === "object") {
    const contentIndex = (event.assistantMessageEvent as { contentIndex?: number }).contentIndex ?? -1;
    const content = (partial as { content?: Array<{ type?: string; id?: string; name?: string }> }).content;
    const toolCall = contentIndex >= 0 ? content?.[contentIndex] : undefined;
    if (toolCall && toolCall.type === "toolCall" && typeof toolCall.id === "string") {
      return {
        type: "message_update",
        usage: (event.message as { usage?: unknown }).usage ?? {},
        assistantMessageEvent: { ...rest, id: toolCall.id, toolName: toolCall.name },
      };
    }
  }
  return {
    type: "message_update",
    usage: (event.message as { usage?: unknown }).usage ?? {},
    assistantMessageEvent: rest,
  };
}

// ── 依赖注入（测试不真实调模型；生产全缺省） ────────────────────────

export interface HeadlessDeps {
  /** 生产 createAgentSessionServices；测试换假工厂捕获装配选项。 */
  createServices?: (options: CreateAgentSessionServicesOptions) => Promise<AgentSessionServices>;
  /** 生产 createAgentSessionFromServices；测试换假工厂捕获会话选项。 */
  createSession?: (options: CreateAgentSessionFromServicesOptions) => Promise<{ session: AgentSession }>;
  /** 生产 findPiSessionFile；--continue 的 sessionId → 会话文件。 */
  findSession?: (sessionId: string, agentDir: string) => string | undefined;
  /** 默认读 stdin 全文（TTY 返回空）。 */
  readStdin?: () => Promise<string>;
  /** Pi agent 目录；测试指到临时目录。 */
  agentDir?: string;
  /** stdout 的一行（默认 process.stdout.write）。 */
  out?: (line: string) => void;
  /** 结构化错误行（stderr 上无前缀的一行 JSON；日志另走 log）。 */
  err?: (line: string) => void;
  /** stderr 日志（自动带 [zu dispatch] 前缀）。 */
  log?: (line: string) => void;
  /** 信号总线（生产 process；测试注入假总线，不向进程发真信号）。 */
  signalBus?: SignalBus;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** 有 abort 的会话子集（信号处理只关心这一件事；测试给假会话）。 */
export interface AbortableSession {
  abort(): Promise<void>;
}

/** 信号挂载面：生产是 process，测试注入假总线（不碰真信号）。 */
export interface SignalBus {
  on(signal: "SIGINT" | "SIGTERM", handler: () => void): unknown;
  removeListener(signal: "SIGINT" | "SIGTERM", handler: () => void): unknown;
}

/**
 * SIGINT/SIGTERM → 当前会话 abort，折入 runDispatch 既有的退出语义
 * （消息流里出现 aborted 停因 → exit 1）。返回卸载函数（测试与 runDispatch
 * 的收尾都用它）；abort 自身的拒绝只吞掉——退出码由既有判据决定。
 */
export function installDispatchSignalHandlers(
  getSession: () => AbortableSession | undefined,
  bus: SignalBus = process,
): () => void {
  const handler = (): void => {
    const session = getSession();
    if (!session) return;
    void session.abort().catch(() => {});
  };
  bus.on("SIGINT", handler);
  bus.on("SIGTERM", handler);
  return () => {
    bus.removeListener("SIGINT", handler);
    bus.removeListener("SIGTERM", handler);
  };
}

// ── 主流程 ──────────────────────────────────────────────────────────

/**
 * 返回进程 exit code（调用方 process.exit；`import.meta.main` 直跑时自付）。
 * 抛错视为实现缺陷——所有可预期失败都应折成 exit code + 结构化错误行。
 */
export async function runDispatch(argv: string[], deps: HeadlessDeps = {}): Promise<number> {
  const out = deps.out ?? ((line: string) => process.stdout.write(`${line}\n`));
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const log = deps.log ?? ((line: string) => process.stderr.write(`[zu dispatch] ${line}\n`));
  // CLI 门户接线的两种形态都吃：`zu dispatch ...`（argv[0] 是子命令字样）与
  // 直跑 `bun src/launcher/headless.ts dispatch ...`。
  let args: DispatchArgs;
  try {
    args = parseDispatchArgv(argv[0] === "dispatch" ? argv.slice(1) : argv, { cwd: process.cwd() });
  } catch (error) {
    // 解析失败时协议未建立（连 --json 都未知）：只走 stderr 结构化行。
    const message = messageOf(error);
    log(`usage: ${message}`);
    err(JSON.stringify({ type: "error", message, exit: 2 }));
    return 2;
  }
  /** 结构化错误行（机器 parse 面）+ --json 时的 stdout 终帧；返回 exit code。 */
  const fail = (message: string, code: number): number => {
    err(JSON.stringify({ type: "error", message, exit: code }));
    if (args.json && sessionId !== undefined) out(JSON.stringify({ type: "error", message, sessionId }));
    return code;
  };
  const failUsage = (message: string): number => {
    log(`usage: ${message}`);
    return fail(message, 2);
  };
  // --json 时先占位：会话建出后补上（错误帧才能带续聊钩子）。
  let sessionId: string | undefined;

  if (!existsSync(args.cwd) || !statSync(args.cwd).isDirectory()) {
    return failUsage(`--cwd is not a directory: ${args.cwd}`);
  }

  // prompt：位置参数优先，省略读 stdin；两者都空 → 用法错误。
  let prompt = args.prompt ?? (await (deps.readStdin ?? readStdinAll)());
  if (!prompt.trim()) {
    return failUsage("no prompt: pass it as the trailing argument or pipe it on stdin");
  }

  const agentDir = deps.agentDir ?? getAgentDir();

  // 信任门（trust.ts 判定顺序复用）：headless 无确认通道，走到「需要询问」
  // 时按未信任。判定结果同时管两件事——项目层 agent 定义发现与会话的本地
  // 资源装载（SettingsManager 的 projectTrusted）。
  const decision = await resolveProjectTrust({ cwd: args.cwd, agentDir, log });
  if (decision.required && !decision.trusted) {
    log(`project ${args.cwd} is not trusted: project-level agent definitions and local resources are not loaded`);
  }

  // --subagent：定义发现与 subagents.ts 同源（builtin → personal → 项目层，
  // 项目层只在受信时读）。未信任导致的名字未命中与真未知同形（unknown agent）。
  let definition: AgentDefinition | undefined;
  if (args.subagent !== undefined) {
    const agents = discoverAgents(args.cwd, agentDir, decision.trusted, (line) => log(line));
    const wanted = args.subagent.trim().toLowerCase();
    definition = agents.find((agent) => agent.name.toLowerCase() === wanted);
    if (!definition) {
      const available = agents.map((agent) => agent.name).join(", ");
      return failUsage(`unknown agent: ${args.subagent}; available: ${available || "(none)"}`);
    }
  }

  const makeServices = deps.createServices ?? createAgentSessionServices;
  const settingsManager = SettingsManager.create(args.cwd, agentDir, { projectTrusted: decision.trusted });
  const bashShell: BashShellSettings = {};
  syncBashShellSettings(bashShell, settingsManager);
  let services: AgentSessionServices;
  try {
    services = await makeServices({
      cwd: args.cwd,
      agentDir,
      settingsManager,
      resourceLoaderOptions: {
        ...packageOutputOptions(log),
        noExtensions: true,
        // inline 工厂照常装载：bounded bash 覆盖内置 bash，加默认超时保护
        extensionFactories: [boundedBashExtension({ cwd: args.cwd, shell: bashShell })],
        ...(definition ? { appendSystemPrompt: [definition.systemPrompt] } : {}),
      },
    });
  } catch (error) {
    return fail(`cannot assemble the session: ${messageOf(error)}`, 1);
  }
  syncBashShellSettings(bashShell, services.settingsManager);

  // services 建出后任何出口都要等在途凭据写入完成（SDK create 可能已触发
  // 后台 OAuth 刷新；进程退出会丢轮换后的 refresh token）。
  const settleCredentialWrites = async (): Promise<void> => {
    try {
      await services.modelRuntime?.settleCredentialWrites?.();
    } catch (error) {
      log(`settle credential writes failed: ${messageOf(error)}`);
    }
  };

  // --continue：重开既有会话续跑（prompt 为新一轮）；解析不出就用法错误。
  let manager: SessionManager;
  if (args.continueSessionId !== undefined) {
    const file = (deps.findSession ?? findPiSessionFile)(args.continueSessionId, agentDir);
    if (!file) {
      await settleCredentialWrites();
      return failUsage(`session not found: ${args.continueSessionId}`);
    }
    try {
      manager = SessionManager.open(file, undefined, args.cwd);
    } catch (error) {
      await settleCredentialWrites();
      return failUsage(`cannot open session ${args.continueSessionId}: ${messageOf(error)}`);
    }
  } else {
    manager = SessionManager.create(args.cwd);
  }

  // 模型：CLI --model > 定义 frontmatter > SDK 默认。--model 是显式输入，
  // 解析不出行不通（usage error）；frontmatter 与 subagents.ts 同口径，
  // 解析不出回落默认并告警（子代理那边回落 captain 默认，这里无 captain）。
  let model: SessionModel;
  if (args.model !== undefined) {
    const slash = args.model.indexOf("/");
    if (slash <= 0) {
      await settleCredentialWrites();
      return failUsage(`--model expects provider/modelId, got: ${args.model}`);
    }
    const found = services.modelRuntime?.getModel(args.model.slice(0, slash), args.model.slice(slash + 1));
    if (!found) {
      await settleCredentialWrites();
      return failUsage(`model not found: ${args.model}`);
    }
    model = found;
  } else if (definition?.model?.includes("/")) {
    const [provider, ...rest] = definition.model.split("/");
    const found = services.modelRuntime?.getModel(provider, rest.join("/"));
    if (!found) log(`definition model ${definition.model} not found; falling back to the default model`);
    else model = found;
  } else if (definition?.model) {
    log(`definition model ${definition.model} lacks a provider prefix; ignoring`);
  }

  const makeSession = deps.createSession ?? createAgentSessionFromServices;
  let created: { session: AgentSession; modelFallbackMessage?: string };
  try {
    created = await makeSession({
      services,
      sessionManager: manager,
      ...(model !== undefined ? { model } : {}),
      ...(definition?.thinking ? { thinkingLevel: definition.thinking as ThinkingLevel } : {}),
      ...(definition?.tools ? { tools: definition.tools } : {}),
      excludeTools: ["dispatch", "list_agents"],
    });
  } catch (error) {
    await settleCredentialWrites();
    return fail(`cannot create the session: ${messageOf(error)}`, 1);
  }
  if (created.modelFallbackMessage) log(`model fallback: ${created.modelFallbackMessage}`);
  const session = created.session;
  sessionId = session.sessionId;

  // SIGINT/SIGTERM → abort，折入下方既有的 aborted → 1 退出判据。
  const uninstallSignals = installDispatchSignalHandlers(() => session, deps.signalBus);

  // max_turns：CLI flag > 定义 frontmatter（与 loadout override > frontmatter
  // 同序）。轮数语义照 subagents.ts：到顶且还在调工具 → steer 一次收尾；下一
  // 轮仍不收 → abort，exit 3。这里没有 captain 的名册——状态就是几个本地旗标。
  const cap = args.maxTurns ?? definition?.maxTurns;
  let turns = 0;
  let wrapped = false;
  let hitMaxTurns = false;
  const handleTurnEnd = (event: Extract<AgentSessionEvent, { type: "turn_end" }>): void => {
    if (!cap) return;
    const content = (event.message as { content?: unknown }).content;
    const continuing =
      Array.isArray(content) && content.some((block) => (block as { type?: string })?.type === "toolCall");
    turns += 1;
    if (turns > cap) {
      // 已经不再调用工具：这一轮就是收尾，让它正常落定。
      if (!continuing) return;
      hitMaxTurns = true;
      void session.abort().catch(() => {});
      return;
    }
    if (turns >= cap && continuing && !wrapped) {
      wrapped = true;
      void session.sendUserMessage(WRAP_UP, { deliverAs: "steer" }).catch(() => {});
    }
  };

  const unsubscribe = session.subscribe((event) => {
    if (event.type === "turn_end") handleTurnEnd(event);
    if (args.json) {
      try {
        out(JSON.stringify(zuJsonEvent(event)));
      } catch (error) {
        log(`event frame dropped: ${messageOf(error)}`);
      }
    }
  });

  // json 首帧是会话头（Pi --mode json 同序：header 先行，事件随后）。
  if (args.json) {
    const header = session.sessionManager.getHeader();
    if (header) out(JSON.stringify(header));
  }

  // 本轮判据只看 prompt 之后新增的消息：--continue 时 state.messages 里有
  // 历史轮，历史里的 aborted/error 停因不能算到本次头上（text 模式的
  // finalOutput 同理——历史最后一句不是本次输出）。
  const baseline = (session.state.messages as unknown[]).length;
  let failure: unknown;
  try {
    await session.prompt(prompt);
  } catch (error) {
    failure = error;
  } finally {
    uninstallSignals();
    unsubscribe();
  }

  const messages = (session.state.messages as unknown[]).slice(baseline);
  const stoppedByUs = hitMaxTurns;
  // 与 subagents.ts 的 runner 同判据：消息流里出现 aborted 停因就是中止
  // （abort 在部分 pi 版本会拒掉 prompt；会话状态仍是事实）。
  const sawAbort = messages.some((message) => (message as { stopReason?: unknown }).stopReason === "aborted");
  const lastAssistant = [...messages].reverse().find((message) => (message as { role?: unknown }).role === "assistant");
  const lastStop = (lastAssistant as { stopReason?: string } | undefined)?.stopReason;

  session.dispose();
  await settleCredentialWrites();

  let reason: DispatchExitReason;
  if (stoppedByUs) reason = "max-turns";
  else if (failure !== undefined) reason = "error";
  else if (sawAbort || lastStop === "aborted") reason = "aborted";
  else if (lastStop === "error" || lastStop === "length") reason = "error";
  else reason = "completed";
  const code = exitCodeFor(reason);

  // json 的终帧二选一：失败 error，其余 done（aborted/max-turns 也是「完成」
  // 态——结果可能仍可用，exitReason 区分；error 的细节见 stderr 日志行）。
  if (reason === "error") {
    const detail =
      failure !== undefined
        ? messageOf(failure)
        : lastStop === "length"
          ? "response was truncated: the model reached its output token limit"
          : (lastAssistant as { errorMessage?: string } | undefined)?.errorMessage ?? `request ${lastStop ?? "error"}`;
    if (args.json) out(JSON.stringify({ type: "error", message: detail, sessionId: session.sessionId }));
    else err(JSON.stringify({ type: "error", message: detail, exit: code }));
    log(`dispatch failed: ${detail}`);
  } else if (args.json) {
    const done: HeadlessDoneFrame = { type: "done", sessionId: session.sessionId, exitReason: reason };
    out(JSON.stringify(done));
  } else {
    const output = finalOutput(messages);
    if (output) out(output);
  }
  return code;
}

// 直跑入口：`bun src/launcher/headless.ts dispatch [--json] "prompt"`。dist/zu
// 的 CLI 门户接线归 main.ts（另行评审），这里保证模块自身可手动验收。
if (import.meta.main) {
  process.exitCode = await runDispatch(process.argv.slice(2));
}
