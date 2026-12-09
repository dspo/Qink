/**
 * `zu launch`：启动器。接线顺序 = 契约：
 *
 * 1. argv 解析（纯函数）：launch 旗标到第一个裸 `--` 为止，`--` 后全是被启
 *    agent 的 argv（首元素是 agent 名，其余原样透传）；
 * 2. 选择三态（`resolveLaunchSelection`，纯函数）：`--provider`+`--model`
 *    全显式 = 直通；交互双 TTY 且未全显式 = 引导 TUI（显式旗标跳对应步，
 *    settings 缺省只作预选）；非 TTY 沿 settings.json 的
 *    defaultProvider/defaultModel 静默兜底；缺省不可用 → 结构化报错
 *    exit 2（提示用 TUI 或显式旗标）；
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
import { AGENT_KEYS, openPickerSession, STEP_KEYS, type PickerSession } from "./picker";
import {
  buildAgentItems,
  buildModelItemsForAgent,
  buildProviderItems,
  credentialBadge,
  modelsForAgent,
  providersForAgent,
  sortProvidersForPicker,
  type PickerItem,
  type PickerStepOptions,
  type PickerStepResult,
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
  | {
      mode: "tui";
      /** 显式 agent：引导 TUI 跳过 agent 步。 */
      agent?: LauncherAgent;
      /** 显式 provider：跳过 provider 步（不存在或不合格 → 结构化错误）。 */
      provider?: string;
      /** 显式 model：跳过 model 步（选中 provider 下不存在 → 结构化错误）。 */
      model?: string;
    }
  | { mode: "direct"; agent: LauncherAgent; provider?: string; model?: string }
  | { mode: "error"; code: "agent-unspecified" | "no-default-provider"; message: string };

const AGENT_UNSPECIFIED_MESSAGE =
  "非交互模式必须指定要启动的 CLI：--agent <claude|codex|copilot> 或 -- <agent> [args…]（真终端下省略可进 picker）";
// 交互态的同一错误：文案不能再断言「非交互模式」（th_D6Y9Y7）。
const AGENT_UNSPECIFIED_INTERACTIVE_MESSAGE =
  "真终端下 --provider+--model 全显式也要显式指定 CLI：--agent <claude|codex|copilot> 或 -- <agent> [args…]（全显式即直通不进 picker，被启的 CLI 无法省略）";
const NO_DEFAULT_PROVIDER_MESSAGE =
  "没有指定 provider，settings.json 里也没有 defaultProvider（用 TUI 或显式旗标 --provider/--model）";

/**
 * 选择三态：`--provider`+`--model` 全显式 = 直通（无需任何选择，agent 仍须
 * 显式）；交互双 TTY 且未全显式 = 引导 TUI——显式旗标作为步提示（跳对应步
 * 并校验），settings 缺省只作预选不再静默直通（`zu launch -- claude` 仍出
 * provider/model 两步）；非 TTY 沿 settings 兜底，agent 必须显式（settings
 * 没有 agent 缺省键）。
 */
export function resolveLaunchSelection(input: LaunchSelectionInput): LaunchSelection {
  const fullyExplicit = input.provider !== undefined && input.model !== undefined;
  if (fullyExplicit) {
    if (input.agent === undefined) {
      return {
        mode: "error",
        code: "agent-unspecified",
        message: input.interactive ? AGENT_UNSPECIFIED_INTERACTIVE_MESSAGE : AGENT_UNSPECIFIED_MESSAGE,
      };
    }
    return { mode: "direct", agent: input.agent, provider: input.provider, model: input.model };
  }
  if (input.interactive) {
    return { mode: "tui", agent: input.agent, provider: input.provider, model: input.model };
  }
  if (input.agent === undefined) {
    return { mode: "error", code: "agent-unspecified", message: AGENT_UNSPECIFIED_MESSAGE };
  }
  if (input.provider === undefined && input.settings.defaultProvider === undefined) {
    return { mode: "error", code: "no-default-provider", message: NO_DEFAULT_PROVIDER_MESSAGE };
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
  /** 一步 picker（测试注入以绕开 TUI）。quit = 用户整体取消。 */
  step?: (title: string, items: PickerItem[], options?: PickerStepOptions) => Promise<PickerStepResult>;
  /**
   * 整会话注入（测试驱动 TUI 分支而不构造真 TTY）：提供且未提供 step 时，
   * pickTriple 用它当 ownedSession——ownedTui 成立，finishTui 走注入 exit。
   */
  session?: PickerSession;
}

interface LaunchTriple {
  agent: LauncherAgent;
  provider: LauncherProvider;
  model: LauncherModel;
}

/**
 * 引导 TUI 的步提示（只收显式旗标；settings 缺省由各步 preferred 承担，
 * 只预选不跳步）。agent 缺 → 出 agent 步；provider 缺 → 出 provider 步；
 * model 缺 → 出 model 步。显式值不合法 → 结构化错误（exit 2），不静默。
 */
interface TuiHints {
  agent?: LauncherAgent;
  provider?: string;
  model?: string;
}

/** pickTriple 的三态：picked / cancelled（Esc，exit 0 静默）/ error（exit 2）。 */
type PickOutcome =
  | { kind: "picked"; triple: LaunchTriple }
  | { kind: "cancelled" }
  | { kind: "error"; failure: LauncherFailure };

async function pickTriple(
  config: LauncherConfig,
  hints: TuiHints,
  picker: PickerDeps,
  credentialOf: (provider: LauncherProvider) => Result<CredentialState>,
): Promise<PickOutcome> {
  // 生产默认：一个 TuiMainScreen 贯穿三步（th_2723RS：每步各装一套 TUI 会在
  // 步骤之间闪屏），finally 兜底停 TUI——render/handleInput 抛错终端不停在
  // raw/备用屏态。测试注入 step 时 TUI 完全不构造。
  const ownedSession = picker.step === undefined ? (picker.session ?? openPickerSession()) : undefined;
  try {
    return await pickTripleInner(config, hints, picker, credentialOf, ownedSession);
  } finally {
    ownedSession?.close();
  }
}

async function pickTripleInner(
  config: LauncherConfig,
  hints: TuiHints,
  picker: PickerDeps,
  credentialOf: (provider: LauncherProvider) => Result<CredentialState>,
  ownedSession: ReturnType<typeof openPickerSession> | undefined,
): Promise<PickOutcome> {
  const step = picker.step ?? ((title: string, items: PickerItem[], options?: PickerStepOptions) =>
    ownedSession!.step(title, items, options));

  // 步进状态机：cursor ∈ {0,1,2} = Agents/Providers/Models。→/Enter 前进、
  // ← 回退（back）、Esc 退出（quit）。显式旗标钉死的步前进直接跳过、回退
  // 不可越过（改不了用户钉死的决定；钉死 provider 的资格校验依赖 agent，
  // 每次路过都重验——回退改选 agent 后可能变不合格）。trail = 已定步骤的
  // 值，随步增长供面包屑显示。
  const pinnedAgent = hints.agent;
  const pinnedProvider = hints.provider;
  const pinned = [pinnedAgent !== undefined, pinnedProvider !== undefined, hints.model !== undefined];

  // 钉死 provider 对任何 agent 都不合格 → 立即结构化错误，不让用户先走完
  // agent 步才拿到报错（设计点 1，rv_B1NG9M）。部分合格（只匹配部分
  // agent）仍由循环内逐次校验——用户可能恰好选了合格的 agent。
  if (pinnedProvider !== undefined) {
    const eligibleForAny = AGENT_KEYS.some((candidate) =>
      providersForAgent(config.providers, candidate).some((provider) => provider.id === pinnedProvider),
    );
    if (!eligibleForAny) {
      return {
        kind: "error",
        failure: {
          code: "provider-unknown",
          message: `provider「${pinnedProvider}」不能注入任何 CLI（协议过滤后无模型匹配；zu models 可查）`,
          detail: `已配置：${config.providers.map((p) => p.id).join(", ") || "（无）"}`,
        },
      };
    }
  }

  let cursor = 0;
  let agent: LauncherAgent | undefined;
  let provider: LauncherProvider | undefined;
  let model: LauncherModel | undefined;
  // 回退重入时的预选（本会话上次交互选中值；settings 缺省让位于它）。
  let rememberedAgent: string | undefined;
  let rememberedProvider: string | undefined;

  while (true) {
    // ── 前进：跳过钉死步 ──
    while (cursor < 3 && pinned[cursor]) {
      if (cursor === 0) {
        agent = pinnedAgent;
      } else if (cursor === 1) {
        const eligible = providersForAgent(config.providers, agent!);
        if (eligible.length === 0) {
          return {
            kind: "error",
            failure: {
              code: "provider-unknown",
              message: `provider「${pinnedProvider}」不在 ${agent} 的可注入清单里（协议过滤后无模型匹配；zu models --agent ${agent} 可查）`,
              detail: `已配置：${config.providers.map((p) => p.id).join(", ") || "（无）"}`,
            },
          };
        }
        const found = eligible.find((p) => p.id === pinnedProvider);
        if (found === undefined) {
          return {
            kind: "error",
            failure: {
              code: "provider-unknown",
              message: `provider「${pinnedProvider}」不在 ${agent} 的可注入清单里`,
              detail: `可注入：${eligible.map((p) => p.id).join(", ") || "（无）"}`,
            },
          };
        }
        provider = found;
      } else if (cursor === 2) {
        // 钉死 model：校验后直取，本步不显示（选中 provider 下不存在 = 结构化错误）。
        const candidates = modelsForAgent(provider!, agent!);
        if (candidates.length === 0) {
          return {
            kind: "error",
            failure: { code: "api-unsupported", message: `provider「${provider!.id}」没有能注入 ${agent} 的模型` },
          };
        }
        const found = candidates.find((m) => m.id === hints.model);
        if (found === undefined) {
          return {
            kind: "error",
            failure: {
              code: "model-unknown",
              message: `provider「${provider!.id}」下没有模型「${hints.model}」（或不能注入 ${agent}）`,
              detail: `可注入：${candidates.map((m) => m.id).join(", ") || "（无）"}`,
            },
          };
        }
        model = found;
      }
      cursor += 1;
    }
    if (cursor === 3) {
      return { kind: "picked", triple: { agent: agent!, provider: provider!, model: model! } };
    }

    if (cursor === 0) {
      // Agents 步（无上一步：back 重出本步 = 什么也不做）。
      const result = await step(STEP_KEYS[0]!, buildAgentItems(), { preferred: rememberedAgent, trail: [] });
      if (result.kind === "quit") return { kind: "cancelled" };
      if (result.kind === "back") continue;
      agent = result.item.value as LauncherAgent;
      rememberedAgent = agent;
      provider = undefined; // agent 变了，下游作废
      cursor = 1;
      continue;
    }

    if (cursor === 1) {
      const eligibleProviders = providersForAgent(config.providers, agent!);
      if (eligibleProviders.length === 0) {
        // 无合格 provider 不是用户取消——按契约走结构化错误（th_1CMFVQ）。
        return {
          kind: "error",
          failure: {
            code: "api-unsupported",
            message: `没有 provider 能注入 ${agent}（协议过滤后无模型匹配；zu models --agent ${agent} 可查）`,
            detail: `已配置：${config.providers.map((p) => p.id).join(", ") || "（无）"}`,
          },
        };
      }
      // 钉死 model：provider 步只出「含该模型（可注入口径）」的 provider，
      // 两步后的报错前移成一步内的清单收窄（设计点 2，rv_B1NG9M）。
      const candidates = pinned[2]
        ? eligibleProviders.filter((p) => modelsForAgent(p, agent!).some((m) => m.id === hints.model))
        : eligibleProviders;
      if (candidates.length === 0) {
        return {
          kind: "error",
          failure: {
            code: "model-unknown",
            message: `没有 provider 能以可注入协议提供模型「${hints.model}」（${agent}）`,
            detail: `已配置：${eligibleProviders.map((p) => p.id).join(", ") || "（无）"}`,
          },
        };
      }
      const providerItems = sortProvidersForPicker(
        buildProviderItems(candidates, (p) => {
          const result = credentialOf(p);
          return result.ok ? credentialBadge(result.value) : "not-logged-in";
        }),
      );
      const result = await step(STEP_KEYS[1]!, providerItems, {
        preferred: rememberedProvider ?? config.settings.defaultProvider,
        trail: [agent!],
      });
      if (result.kind === "quit") return { kind: "cancelled" };
      if (result.kind === "back") {
        if (pinned[0]) continue; // agent 钉死：无上一步，重出本步
        agent = undefined;
        provider = undefined;
        cursor = 0;
        continue;
      }
      provider = candidates.find((p) => p.id === result.item.value)!;
      rememberedProvider = provider.id;
      cursor = 2;
      continue;
    }

    // cursor === 2：Models 步（能走到这里 = 本步未钉死；钉死步已在跳过循环
    // 里校验并直取。provider 来自 cursor 1 的可注入清单，可注入集非空恒成
    // 立，空集分支仅防御）。
    const eligible = modelsForAgent(provider!, agent!);
    if (eligible.length === 0) {
      return {
        kind: "error",
        failure: { code: "api-unsupported", message: `provider「${provider!.id}」没有能注入 ${agent} 的模型` },
      };
    }
    // 展示 provider 全部模型（与 pi /model 的完整清单对齐），协议不匹配的
    // 置灰禁用——看得到「有哪些」，选不了「注不了」。
    if (provider!.models.length === 1) {
      // provider 总共一个模型，无歧义，跳过 model 步。
      model = provider!.models[0]!;
      cursor = 3;
      continue;
    }
    const modelItems = buildModelItemsForAgent(provider!, agent!);
    const defaultModel = config.settings.defaultModel;
    const preferredModel = defaultModel !== undefined && eligible.some((m) => m.id === defaultModel)
      ? defaultModel
      : eligible.length === 1
        ? eligible[0]!.id
        : undefined;
    const result = await step(STEP_KEYS[2]!, modelItems, { preferred: preferredModel, trail: [agent!, provider!.id] });
    if (result.kind === "quit") return { kind: "cancelled" };
    if (result.kind === "back") {
      if (pinned[1]) {
        // provider 钉死：上一可交互步是 Agents（agent 也钉死则重出本步）。
        if (pinned[0]) continue;
        agent = undefined;
        provider = undefined;
        cursor = 0;
        continue;
      }
      provider = undefined;
      cursor = 1;
      continue;
    }
    // 禁用项选不中（壳层挡），落到这里的一定是可注入模型；防御性兜底结构化。
    const picked = eligible.find((m) => m.id === result.item.value);
    if (picked === undefined) {
      return {
        kind: "error",
        failure: {
          code: "model-unknown",
          message: `模型「${result.item.value}」不能注入 ${agent}`,
        },
      };
    }
    model = picked;
    cursor = 3;
    continue;
  }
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
  /**
   * 进程出口注入（th_EE84D4）：ownedTui 时 finishTui 调它而非 process.exit，
   * 测试据此断言取消/错误/正常三条路径的退出来源。生产实现是
   * process.exit——Bun 下 stderr.write 到管道相对 process.exit 同步落盘
   * （write→exit 无截断，实测 4KiB payload 三次全量）；不能用
   * process.exitCode 自然退出，因为 picker 会话 resume 过 stdin，Bun 的
   * 事件循环在 resume→pause 后仍持 stdin 引用，真终端下永不排空。
   */
  exit?: (code: number) => void;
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

  // TUI 路径的终点必须显式 exit：picker 会话 resume 过 stdin，Bun 里
  // resume→pause 之后事件循环仍持 stdin 引用，靠 exitCode 自然退出会挂住
  // （真终端下 stdin 永不关闭）。测试注入 picker.step 时不构造 TUI、不触碰
  // stdin，finishTui 退化为普通 return，不会杀测试进程。
  const ownedTui = selection.mode === "tui" && deps.picker?.step === undefined;
  const exitProcess = deps.exit ?? ((code: number) => process.exit(code));
  const finishTui = (code: number): number => {
    if (ownedTui) exitProcess(code);
    return code;
  };

  // 三元组：TUI 路径由 picker 给；直接路径由配置解析给。
  let triple: LaunchTriple | undefined;
  if (selection.mode === "tui") {
    // Esc / 取消：不启动，exit 0 静默（契约）；显式旗标校验失败：结构化 exit 2。
    const outcome = await pickTriple(config, selection, deps.picker ?? {}, credentialOf);
    if (outcome.kind === "cancelled") return finishTui(0);
    if (outcome.kind === "error") return finishTui(failFromFailure(err, outcome.failure));
    triple = outcome.triple;
  } else {
    const resolved = resolveProviderModel(config, selection.provider, selection.model);
    if (!resolved.ok) return failFromFailure(err, resolved.failure);
    triple = { agent: selection.agent, provider: resolved.value.provider, model: resolved.value.model };
  }

  // 选择齐 → 凭据解析（needs-refresh → refresh 后重解析）。
  const credential = await resolveLaunchCredential(triple.provider, { authPath, agentDir: config.agentDir }, deps.credential);
  if (!credential.ok) return finishTui(failFromFailure(err, credential.failure));
  const code = await launchWith(config, { ...triple, credential: credential.value }, args, deps, { err, inform, failUsage });
  return finishTui(code);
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
