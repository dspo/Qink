/**
 * `zu launch`：启动器。接线顺序 = 契约：
 *
 * 1. argv 解析（纯函数）：launch 旗标到第一个裸 `--` 为止，`--` 后全是被启
 *    agent 的 argv（首元素是 agent 名，其余原样透传）；
 * 2. 选择三态（`resolveLaunchSelection`，纯函数）：显式旗标 > TUI（真 TTY 且
 *    无任何显式）> settings.json 的 defaultProvider/defaultModel 静默兜底；
 *    非 TTY 且缺省不可用 → 结构化报错 exit 2（提示用 TUI 或显式旗标）；
 * 3. 凭据解析（needs-refresh → refreshCredential 后重解析）→
 *    `resolveInjection` → `preSpawn` → spawn；
 * 4. spawn：直连 = Bun.spawn stdio inherit，exit 透传，SIGINT/SIGTERM 转发
 *    子进程；`--pty` = runPtySession（spec.env=plan.env、envRemove 透传；
 *    code 正常透传，sig 死 → 128+sig），onReady → send socket 服务端绑定。
 *
 * 凭据/注入失败：stderr 结构化错误行 `{type:"error",code,message}` + exit 2。
 */

import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { refreshCredential, resolveProviderCredential, type CredentialState } from "./auth";
import { resolveInjection, type InjectionPlan, type LauncherAgent } from "./inject";
import { AGENT_KEYS, openPickerSession } from "./picker";
import {
  buildAgentItems,
  buildModelItems,
  buildProviderItems,
  credentialBadge,
  modelsForAgent,
  providersForAgent,
  sortProvidersForPicker,
  type PickerItem,
} from "./picker";
import { injectionSocketPath, startInjectionServer, zuSessionId, type InjectionServer } from "./send-server";
import {
  enrichLauncherConfig,
  AUTH_FILE,
  launcherStateDir,
  productionCatalog,
  readLauncherConfig,
  resolveProviderModel,
  type BuiltinCatalog,
  type LauncherConfig,
  type LauncherFailure,
  type LauncherModel,
  type LauncherProvider,
  type PiSettingsView,
  type Result,
  type ThinkingLevel,
} from "./source";
import { PtyError, runPtySession, type PtySessionResult } from "@steer/pty";

// ── argv 解析（纯函数） ──────────────────────────────────────────────

export class LaunchUsageError extends Error {}

export interface LaunchArgs {
  agent?: LauncherAgent;
  provider?: string;
  model?: string;
  cwd?: string;
  pty: boolean;
  /** 仅 --pty 合法：注入 socket 的自定义 bind 点。 */
  socketPath?: string;
  /** `--` 之后的完整 argv（首元素是 agent 名；无 `--` 时为空）。 */
  childArgv: string[];
}

const FLAGS_WITH_VALUE = new Set(["--agent", "--provider", "--model", "--cwd", "--socket", "-S"]);

function parseAgentValue(value: string): LauncherAgent | undefined {
  return (AGENT_KEYS as readonly string[]).includes(value) ? (value as LauncherAgent) : undefined;
}

/**
 * launch 旗标到第一个裸 `--` 为止；`--` 后全是被启 agent 的 argv。位置参数
 * 与未知旗标都是用法错误（exit 2）。
 */
export function parseLaunchArgv(argv: string[]): LaunchArgs {
  const flags: LaunchArgs = { pty: false, childArgv: [] };
  let literal = false;
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index]!;
    if (literal) {
      flags.childArgv.push(arg);
      continue;
    }
    if (arg === "--") {
      literal = true;
      flags.childArgv.push(...argv.slice(index + 1));
      break;
    }
    if (arg === "--pty") {
      flags.pty = true;
      continue;
    }
    if (arg.startsWith("-")) {
      const eq = arg.indexOf("=");
      const name = eq > 0 ? arg.slice(0, eq) : arg;
      if (!FLAGS_WITH_VALUE.has(name)) throw new LaunchUsageError(`unknown option: ${name}`);
      const inline = eq > 0 ? arg.slice(eq + 1) : undefined;
      const value = inline ?? argv[index + 1];
      if (value === undefined || value === "") throw new LaunchUsageError(`option ${name} needs a value`);
      if (inline === undefined) index += 1;
      switch (name) {
        case "--agent": {
          const agent = parseAgentValue(value);
          if (agent === undefined) {
            throw new LaunchUsageError(`未知 agent「${value}」；合法值：${AGENT_KEYS.join(", ")}`);
          }
          flags.agent = agent;
          break;
        }
        case "--provider":
          flags.provider = value;
          break;
        case "--model":
          flags.model = value;
          break;
        case "--cwd":
          flags.cwd = value;
          break;
        case "--socket":
        case "-S":
          flags.socketPath = value;
          break;
      }
      continue;
    }
    throw new LaunchUsageError(`多余的位置参数「${arg}」；agent 写法：--agent <a> 或 -- <agent> [args…]`);
  }
  if (flags.socketPath !== undefined && !flags.pty) {
    throw new LaunchUsageError("--socket 只在 --pty 下有意义（注入 socket 的自定义 bind 点）");
  }
  // `-- <agent> …`：首元素必须是合法 agent 名（契约：非法则 exit 2 列合法值）。
  if (flags.childArgv.length > 0) {
    const head = flags.childArgv[0]!;
    const agent = parseAgentValue(head);
    if (agent === undefined) {
      throw new LaunchUsageError(`-- 后首元素要是 agent 名（${AGENT_KEYS.join(", ")}），收到：${head}`);
    }
    if (flags.agent !== undefined && flags.agent !== agent) {
      throw new LaunchUsageError(`--agent ${flags.agent} 与 -- ${head} 冲突`);
    }
    flags.agent = agent;
  }
  return flags;
}

// ── 选择三态（纯函数） ──────────────────────────────────────────────

export interface LaunchSelectionInput {
  agent?: LauncherAgent;
  provider?: string;
  model?: string;
  /** stdin+stdout 都是 TTY。 */
  interactive: boolean;
  settings: PiSettingsView;
}

export type LaunchSelection =
  | { mode: "tui" }
  | { mode: "direct"; agent: LauncherAgent; provider?: string; model?: string }
  | { mode: "error"; code: "agent-unspecified" | "no-default-provider"; message: string };

/**
 * 显式旗标 > TUI > settings 兜底：无任何显式且双端 TTY → TUI；否则 agent
 * 必须显式（settings 没有 agent 缺省键），provider/model 缺省沿 settings。
 */
export function resolveLaunchSelection(input: LaunchSelectionInput): LaunchSelection {
  const explicit = input.agent !== undefined || input.provider !== undefined || input.model !== undefined;
  if (!explicit && input.interactive) return { mode: "tui" };
  if (input.agent === undefined) {
    return {
      mode: "error",
      code: "agent-unspecified",
      message:
        "非交互模式必须指定要启动的 CLI：--agent <claude|codex|copilot> 或 -- <agent> [args…]（真终端下省略可进 picker）",
    };
  }
  if (input.provider === undefined && input.settings.defaultProvider === undefined) {
    return {
      mode: "error",
      code: "no-default-provider",
      message: "没有指定 provider，settings.json 里也没有 defaultProvider（用 TUI 或显式旗标 --provider/--model）",
    };
  }
  return {
    mode: "direct",
    agent: input.agent,
    provider: input.provider ?? input.settings.defaultProvider,
    model: input.model ?? input.settings.defaultModel,
  };
}

// ── 凭据流（needs-refresh → refresh → 重解析） ──────────────────────

export interface CredentialFlowDeps {
  resolveCredential?: (provider: LauncherProvider) => Result<CredentialState>;
  refresh?: (providerId: string) => Promise<Result<CredentialState>>;
}

/**
 * launch 的凭据解析：needs-refresh 先 refreshCredential 再用刷新后的状态。
 * 刷新后仍 needs-refresh 视为失败（同样的调用再跑不会变好）。
 */
export async function resolveLaunchCredential(
  provider: LauncherProvider,
  options: { authPath: string; agentDir?: string },
  deps: CredentialFlowDeps = {},
): Promise<Result<CredentialState>> {
  const resolve =
    deps.resolveCredential ?? ((p: LauncherProvider) => resolveProviderCredential(p, { authPath: options.authPath }));
  const first = resolve(provider);
  if (!first.ok) return first;
  if (first.value.kind !== "oauth" || first.value.status !== "needs-refresh") return first;
  const doRefresh =
    deps.refresh ??
    ((providerId: string) => refreshCredential(providerId, { agentDir: options.agentDir, authPath: options.authPath }));
  const refreshed = await doRefresh(provider.id);
  if (!refreshed.ok) return refreshed;
  if (refreshed.value.kind === "oauth" && refreshed.value.status === "needs-refresh") {
    return {
      ok: false,
      failure: {
        code: "oauth-needs-refresh",
        message: `provider「${provider.id}」的 OAuth 刷新后仍待刷新，凭据不可注入`,
      },
    };
  }
  return refreshed;
}

// ── spawn 接线 ──────────────────────────────────────────────────────

/** 子进程环境：先按 envRemove 清继承，再覆盖 plan.env。纯函数。 */
export function buildChildEnv(
  plan: Pick<InjectionPlan, "env" | "envRemove">,
  processEnv: Record<string, string | undefined>,
): Record<string, string> {
  const removed = new Set(plan.envRemove);
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(processEnv)) {
    if (value !== undefined && !removed.has(key)) out[key] = value;
  }
  for (const [key, value] of Object.entries(plan.env)) out[key] = value;
  return out;
}

const SIGNAL_NUMBERS: Record<string, number> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGABRT: 6,
  SIGKILL: 9,
  SIGSEGV: 11,
  SIGTERM: 15,
};

/** settings.defaultThinkingLevel 的合法档位（models.json thinkingLevelMap 同键集）。 */
const THINKING_LEVELS: ReadonlySet<string> = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function effectiveThinkingLevel(value: string | undefined): ThinkingLevel | undefined {
  return value !== undefined && THINKING_LEVELS.has(value) ? (value as ThinkingLevel) : undefined;
}

/** 直连 spawn：stdio inherit，信号转发，退出码透传（sig 死 → 128+sig）。 */
async function spawnDirect(argv: string[], env: Record<string, string>, cwd: string | undefined): Promise<number> {
  const child = Bun.spawn(argv, {
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
    env,
    ...(cwd !== undefined ? { cwd } : {}),
  });
  const forward = (signal: NodeJS.Signals): void => {
    try {
      child.kill(signal);
    } catch {
      // 子进程已死：转发丢弃
    }
  };
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  try {
    await child.exited;
  } finally {
    process.removeListener("SIGINT", forward);
    process.removeListener("SIGTERM", forward);
  }
  if (child.exitCode !== null && child.exitCode !== undefined) return child.exitCode;
  const sig = child.signalCode;
  if (sig !== null && sig !== undefined) return 128 + (SIGNAL_NUMBERS[sig] ?? 1);
  return 1;
}

// ── TUI 三步（agent → provider → model） ────────────────────────────

export interface PickerDeps {
  /** 一步 picker（测试注入以绕开 TUI）。resolve undefined = 用户取消。 */
  step?: (title: string, items: PickerItem[], preferred?: string) => Promise<PickerItem | undefined>;
}

interface LaunchTriple {
  agent: LauncherAgent;
  provider: LauncherProvider;
  model: LauncherModel;
}

async function pickTriple(
  config: LauncherConfig,
  initialAgent: LauncherAgent | undefined,
  picker: PickerDeps,
  credentialOf: (provider: LauncherProvider) => Result<CredentialState>,
  inform: (line: string) => void,
): Promise<LaunchTriple | undefined> {
  // 生产默认：一个 TuiMainScreen 贯穿三步（th_2723RS：每步各装一套 TUI 会在
  // 步骤之间闪屏），finally 兜底停 TUI——render/handleInput 抛错终端不停在
  // raw/备用屏态。测试注入 step 时 TUI 完全不构造。
  const ownedSession = picker.step === undefined ? openPickerSession() : undefined;
  try {
    return await pickTripleInner(config, initialAgent, picker, credentialOf, inform, ownedSession);
  } finally {
    ownedSession?.close();
  }
}

async function pickTripleInner(
  config: LauncherConfig,
  initialAgent: LauncherAgent | undefined,
  picker: PickerDeps,
  credentialOf: (provider: LauncherProvider) => Result<CredentialState>,
  inform: (line: string) => void,
  ownedSession: ReturnType<typeof openPickerSession> | undefined,
): Promise<LaunchTriple | undefined> {
  const step = picker.step ?? ((title: string, items: PickerItem[], preferred?: string) =>
    ownedSession!.step(title, items, { preferred }));
  let agent = initialAgent;
  if (agent === undefined) {
    const picked = await step("选择要启动的 agent", buildAgentItems());
    if (picked === undefined) return undefined;
    agent = picked.value as LauncherAgent;
  }
  const eligibleProviders = providersForAgent(config.providers, agent);
  if (eligibleProviders.length === 0) {
    inform(`没有 provider 能注入 ${agent}（协议过滤后无模型匹配；zu models --agent ${agent} 可查）`);
    return undefined;
  }
  const providerItems = sortProvidersForPicker(
    buildProviderItems(eligibleProviders, (p) => {
      const result = credentialOf(p);
      return result.ok ? credentialBadge(result.value) : "not-logged-in";
    }),
  );
  const pickedProvider = await step("选择 provider", providerItems, config.settings.defaultProvider);
  if (pickedProvider === undefined) return undefined;
  const provider = eligibleProviders.find((p) => p.id === pickedProvider.value)!;

  const models = modelsForAgent(provider, agent);
  if (models.length === 0) {
    inform(`provider「${provider.id}」没有能注入 ${agent} 的模型`);
    return undefined;
  }
  if (models.length === 1) {
    // 单个可注入模型无歧义，跳过 model 步。
    return { agent, provider, model: models[0]! };
  }
  const modelItems = buildModelItems(models);
  const preferredModel =
    config.settings.defaultModel ?? (provider.models.length === 1 ? provider.models[0]!.id : undefined);
  const pickedModel = await step(`选择模型（${provider.id}）`, modelItems, preferredModel);
  if (pickedModel === undefined) return undefined;
  const model = models.find((m) => m.id === pickedModel.value)!;
  return { agent, provider, model };
}

// ── 主流程 ──────────────────────────────────────────────────────────

export interface LaunchDeps {
  /** TTY 判定覆盖（测试注入；缺省 stdin+stdout 双 TTY）。 */
  interactive?: boolean;
  /**
   * 内置模型目录（th 彩蛋：空 models 的 provider 由此补全）。缺省生产
   * `productionCatalog`；显式 `false` 关闭（测试）或注入假目录。
   */
  catalog?: BuiltinCatalog | false;
  /** 配置读取覆盖。 */
  readConfig?: () => LauncherConfig;
  /** picker 注入。 */
  picker?: PickerDeps;
  /** 凭据流注入（mock refreshCredential）。 */
  credential?: CredentialFlowDeps;
  /** 注入计划覆盖（默认 resolveInjection）。 */
  resolvePlan?: typeof resolveInjection;
  /** 直连 spawn 覆盖（测试断言 argv/env，也拦住真 spawn）。 */
  spawnDirect?: (argv: string[], env: Record<string, string>, cwd: string | undefined) => Promise<number>;
  /** pty 会话覆盖。 */
  runPty?: (spec: Parameters<typeof runPtySession>[0]) => Promise<PtySessionResult>;
  /** send socket 服务端覆盖。 */
  startServer?: (options: { socketPath: string; inject: (data: Uint8Array) => void }) => InjectionServer | undefined;
  err?: (line: string) => void;
  log?: (line: string) => void;
  /** which 覆盖（直连 spawn 的 PATH 预检）。 */
  which?: (name: string) => string | null;
}

function failLaunch(err: (line: string) => void, code: string, message: string, detail?: string): number {
  err(JSON.stringify({ type: "error", code, message, ...(detail !== undefined ? { detail } : {}) }));
  return 2;
}

function failFromFailure(err: (line: string) => void, failure: LauncherFailure): number {
  return failLaunch(err, failure.code, failure.message, failure.detail);
}

/** 入口：`zu launch [旗标] [-- <agent> [args…]]`。 */
export async function runLaunch(argv: string[], deps: LaunchDeps = {}): Promise<number> {
  const err = deps.err ?? ((line: string) => process.stderr.write(`${line}\n`));
  const inform = deps.log ?? ((line: string) => process.stderr.write(`[zu launch] ${line}\n`));
  const failUsage = (message: string): number => failLaunch(err, "usage", message);

  let args: LaunchArgs;
  try {
    args = parseLaunchArgv(argv);
  } catch (error) {
    return failUsage(error instanceof Error ? error.message : String(error));
  }
  if (args.cwd !== undefined && (!existsSync(args.cwd) || !statSync(args.cwd).isDirectory())) {
    return failUsage(`--cwd 不是目录：${args.cwd}`);
  }

  const baseConfig = deps.readConfig?.() ?? readLauncherConfig();
  const config = await enrichLauncherConfig(baseConfig, {
    catalog:
      deps.catalog !== undefined
        ? deps.catalog
        : await productionCatalog(baseConfig.agentDir).catch(() => false),
  });
  const authPath = join(config.agentDir, AUTH_FILE);
  const credentialOf = (provider: LauncherProvider): Result<CredentialState> =>
    deps.credential?.resolveCredential !== undefined
      ? deps.credential.resolveCredential(provider)
      : resolveProviderCredential(provider, { authPath });

  const interactive = deps.interactive ?? (process.stdin.isTTY === true && process.stdout.isTTY === true);
  const selection = resolveLaunchSelection({
    agent: args.agent,
    provider: args.provider,
    model: args.model,
    interactive,
    settings: config.settings,
  });
  if (selection.mode === "error") return failLaunch(err, selection.code, selection.message);

  // 三元组：TUI 路径由 picker 给；直接路径由配置解析给。
  let triple: LaunchTriple | undefined;
  if (selection.mode === "tui") {
    // Esc / 取消：不启动，exit 0 静默（契约）。
    triple = await pickTriple(config, undefined, deps.picker ?? {}, credentialOf, inform);
    if (triple === undefined) return 0;
  } else {
    const resolved = resolveProviderModel(config, selection.provider, selection.model);
    if (!resolved.ok) return failFromFailure(err, resolved.failure);
    triple = { agent: selection.agent, provider: resolved.value.provider, model: resolved.value.model };
  }

  // 选择齐 → 凭据解析（needs-refresh → refresh 后重解析）。
  const credential = await resolveLaunchCredential(triple.provider, { authPath, agentDir: config.agentDir }, deps.credential);
  if (!credential.ok) return failFromFailure(err, credential.failure);
  return await launchWith(config, { ...triple, credential: credential.value }, args, deps, { err, inform, failUsage });
}

interface LaunchReady extends LaunchTriple {
  credential: CredentialState;
}

async function launchWith(
  config: LauncherConfig,
  ready: LaunchReady,
  args: LaunchArgs,
  deps: LaunchDeps,
  io: { err: (line: string) => void; inform: (line: string) => void; failUsage: (message: string) => number },
): Promise<number> {
  const stateDir = launcherStateDir(config.agentDir);
  // settings 的 defaultThinkingLevel 接线（th_WG74KD：此前读了不传，像是支持
  // 实际静默忽略）；不认识的档位按没有处理。
  const thinkingLevel = effectiveThinkingLevel(config.settings.defaultThinkingLevel);
  const options = {
    stateDir,
    cwd: args.cwd,
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
  };
  const planResult = deps.resolvePlan
    ? deps.resolvePlan(ready.agent, ready.provider, ready.model, ready.credential, options)
    : resolveInjection(ready.agent, ready.provider, ready.model, ready.credential, options);
  if (!planResult.ok) return failFromFailure(io.err, planResult.failure);
  const plan = planResult.value;

  const preSpawn = plan.preSpawn;
  if (preSpawn !== undefined) {
    const done = preSpawn();
    if (!done.ok) return failFromFailure(io.err, done.failure);
  }

  io.inform(plan.summary);
  // `-- <agent> [args…]` 的余部原样接在注入 argv 之后。
  const childArgv = [plan.program, ...plan.args, ...args.childArgv.slice(1)];

  if (!args.pty) {
    // 直连：Bun.spawn 自带 PATH 解析，预检只为给出更好的错误。
    const which = deps.which ?? ((name: string) => Bun.which(name));
    if (!plan.program.includes("/") && which(plan.program) === null) {
      return io.failUsage(`在 PATH 中找不到可执行文件：${plan.program}`);
    }
    const spawn = deps.spawnDirect ?? spawnDirect;
    const env = buildChildEnv(plan, process.env as Record<string, string | undefined>);
    return await spawn(childArgv, env, args.cwd);
  }

  // --pty：runPtySession；onReady 后 bind send socket 服务端（bind 失败降级
  // 为无注入，会话照跑）；会话结束（resolve 后）close → unlink socket。
  const sessionId = zuSessionId();
  const socketPath =
    args.socketPath ??
    injectionSocketPath(join(launcherStateDir(config.agentDir), "sessions"), ready.agent, sessionId);
  let server: InjectionServer | undefined;
  const run = deps.runPty ?? runPtySession;
  let result: PtySessionResult;
  try {
    result = await run({
      argv: childArgv,
      env: plan.env,
      envRemove: plan.envRemove,
      cwd: args.cwd,
      onReady: (handle) => {
        server = deps.startServer
          ? deps.startServer({ socketPath, inject: handle.inject })
          : startInjectionServer({ socketPath, inject: handle.inject, warn: io.inform });
      },
    });
  } catch (error) {
    if (error instanceof PtyError) {
      return failLaunch(io.err, `pty-${error.kind}`, error.message, error.detail);
    }
    throw error;
  } finally {
    server?.close();
  }
  // 退出映射：code 正常透传；sig 死 → 128+sig。
  if (result.code !== null) return result.code;
  return 128 + (result.sig ?? 0);
}
