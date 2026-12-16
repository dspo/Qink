/**
 * 有界前台 bash：覆盖 pi 内置的 `bash` 工具（同名注册即替换内置，pi 扩展文档
 * 承诺「extension tool replaces the built-in」，渲染器/输出契约沿用
 * `createBashToolDefinition` 的模板）。
 *
 * 两种模式：
 * - **自动转后台**（主会话，传入 `manager`）：前台等待预算默认 120 秒
 *   （`timeout` 参数可覆盖，封顶 600 秒）。预算内退出按正常 bash 结果返回
 *   （流式 onUpdate、退出码、截断/完整输出文件全部沿用 SDK 行为）；到点仍在
 *   跑**不杀进程**，而是把同一个进程 `promote` 成正式后台任务并返回 bg-N /
 *   输出文件与 task_output/task_stop 指引，本轮继续。首 token 是 `sleep` 的
 *   命令不转后台（防止模型用 sleep 阻塞/轮询），到点硬超时杀掉；前台
 *   `sleep` ≥ 25 秒在启动前直接拒绝。
 * - **硬超时**（子代理 / `zu dispatch`，不传 manager）：同样的默认/最大预算与
 *   sleep 拦截，到点由内置执行路径杀进程并返回超时错误（子代理没有后台任务
 *   面，不能转后台）。
 *
 * 兼容性要点：pi 的 bash 工具会从 settings 读 `shellPath` /
 * `shellCommandPrefix` 并在执行时注入 PI_* 环境；扩展拿不到 settingsManager，
 * 因此调用方在 services 建出后把设置回填进 `BashShellSettings` 持有对象，本模块
 * 在每次 execute 时读取；PI_* 环境与 commandPrefix 仍由内置模板
 * `createBashToolDefinition` 生成，我们只接管进程起跑与等待。
 */

import { constants, unlinkSync } from "node:fs";
import { access } from "node:fs/promises";
import { Type } from "typebox";
import {
  createBashToolDefinition,
  type ExtensionAPI,
  type ExtensionFactory,
} from "@earendil-works/pi-coding-agent";
import type { BackgroundTask, BackgroundTaskManager } from "./bgtasks";

/** 前台 bash 缺省等待预算（毫秒）：与 Claude Code / ZCode 对齐的 120 秒 */
export const DEFAULT_BASH_TIMEOUT_MS = 120_000;
/** 前台 bash 等待预算上限（毫秒）：与 Claude Code / ZCode 对齐的 600 秒 */
export const MAX_BASH_TIMEOUT_MS = 600_000;
/** 前台长 sleep 拦截阈值（秒）：与 ZCode 的 FOREGROUND_SLEEP_MIN_SECONDS 对齐 */
export const MIN_FOREGROUND_SLEEP_SECONDS = 25;

export interface BashTimeoutPolicy {
  defaultTimeoutMs: number;
  maxTimeoutMs: number;
  minForegroundSleepSeconds: number;
}

export const DEFAULT_BASH_TIMEOUT_POLICY: BashTimeoutPolicy = {
  defaultTimeoutMs: DEFAULT_BASH_TIMEOUT_MS,
  maxTimeoutMs: MAX_BASH_TIMEOUT_MS,
  minForegroundSleepSeconds: MIN_FOREGROUND_SLEEP_SECONDS,
};

/** 可变的壳设置持有对象：runtime 在 services 建出后回填 settings 的现值。 */
export interface BashShellSettings {
  shellPath?: string;
  commandPrefix?: string;
}

/** 从 pi 的 SettingsManager 形状回填壳设置；读不到就保留缺省（不失配）。 */
export function syncBashShellSettings(target: BashShellSettings, settings: unknown): void {
  const source = settings as
    | { getShellPath?: () => string | undefined; getShellCommandPrefix?: () => string | undefined }
    | undefined;
  try {
    if (typeof source?.getShellPath === "function") target.shellPath = source.getShellPath();
    if (typeof source?.getShellCommandPrefix === "function") target.commandPrefix = source.getShellCommandPrefix();
  } catch {
    // 设置读取失败按缺省处理：壳仍可起，不把设置问题升级成会话装配失败
  }
}

export interface BoundedBashOptions {
  /** 会话工作目录（ctx.cwd 缺省时的回落，同内置模板的 cwd） */
  cwd: string;
  /**
   * 有值 = 主会话模式：到预算自动转后台（复用该管理器的未公告前台任务生命
   * 周期）；缺省 = 硬超时模式（子代理 / headless）。
   */
  manager?: BackgroundTaskManager;
  /** 可变壳设置持有对象（调用方回填 settings 的 shellPath/commandPrefix） */
  shell?: BashShellSettings;
  /** 测试注入的超时策略；生产用缺省值 */
  policy?: Partial<BashTimeoutPolicy>;
}

/** 命令首个空白分隔 token 是否是 sleep（与 ZCode / Claude Code 的例外同口径）。 */
export function startsWithSleep(command: string): boolean {
  return command.trim().split(/\s+/u)[0] === "sleep";
}

/** `sleep N[smhd]` 的秒数（仅当命令以 sleep 开头且首个参数是数字）；解析不出返回 undefined。 */
export function foregroundSleepSeconds(command: string): number | undefined {
  const match = /^sleep\s+([0-9]+(?:\.[0-9]+)?)([smhd]?)(?:\s|$)/u.exec(command.trim());
  if (!match) return undefined;
  const value = Number(match[1]);
  if (!Number.isFinite(value)) return undefined;
  const unit = match[2];
  return value * (unit === "m" ? 60 : unit === "h" ? 3600 : unit === "d" ? 86400 : 1);
}

function formatSeconds(seconds: number): string {
  if (Number.isInteger(seconds)) return `${seconds}s`;
  return `${Math.round(seconds * 1000) / 1000}s`;
}

/** timeout 参数（秒）→ 生效预算（秒，已封顶）。非法值按键抛错（由调用方转工具错误）。 */
function resolveTimeoutSeconds(requested: unknown, policy: BashTimeoutPolicy): number {
  if (requested === undefined) return Math.min(policy.defaultTimeoutMs, policy.maxTimeoutMs) / 1000;
  if (typeof requested !== "number" || !Number.isFinite(requested) || requested <= 0) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  return Math.min(requested * 1000, policy.maxTimeoutMs) / 1000;
}

function toolError(text: string) {
  return { content: [{ type: "text" as const, text }], details: {}, isError: true };
}

function backgroundResult(task: BackgroundTask, timeoutSeconds: number) {
  const text = [
    `Command did not complete within its ${formatSeconds(timeoutSeconds)} timeout and was moved to the background (ID: ${task.taskId}).`,
    `output file: ${task.outputFile}`,
    "It is still running — the session can continue. Read new output with task_output (bounded wait) when you need it, or stop it with task_stop.",
  ].join("\n");
  return { content: [{ type: "text" as const, text }], details: { task } };
}

function bashDescription(auto: boolean, policy: BashTimeoutPolicy): string {
  const defaultSeconds = policy.defaultTimeoutMs / 1000;
  const maxSeconds = policy.maxTimeoutMs / 1000;
  const sleep = policy.minForegroundSleepSeconds;
  const head =
    "Execute a bash command in the current working directory. Returns stdout and stderr. Output is truncated to last 2000 lines or 50KB (whichever is hit first). If truncated, full output is saved to a temp file.";
  if (auto) {
    return (
      `${head} Foreground wait is bounded: default ${formatSeconds(defaultSeconds)} (timeout parameter in seconds, max ${formatSeconds(maxSeconds)}). ` +
      "If the command is still running when the budget expires, it is moved to the background (not killed): you receive its background task id and output file, then read it with task_output or stop it with task_stop. " +
      `Commands whose first token is sleep are not moved to the background: they are killed at the deadline, and a foreground sleep of ${sleep} seconds or more is rejected.`
    );
  }
  return (
    `${head} Foreground wait is bounded: default ${formatSeconds(defaultSeconds)} (timeout parameter in seconds, max ${formatSeconds(maxSeconds)}); ` +
    `if still running at the deadline the command is killed and the result carries its partial output. A foreground sleep of ${sleep} seconds or more is rejected.`
  );
}

function bashGuidelines(auto: boolean, policy: BashTimeoutPolicy): string[] {
  const defaultSeconds = formatSeconds(policy.defaultTimeoutMs / 1000);
  const maxSeconds = formatSeconds(policy.maxTimeoutMs / 1000);
  const base = ["You can inspect PI_* environment variables for current model and session details."];
  if (auto) {
    return [
      ...base,
      `Foreground bash waits at most ${defaultSeconds} by default (timeout seconds, max ${maxSeconds}); if still running at the deadline it is moved to the background and returns a background task id — continue with task_output/task_stop instead of re-running it.`,
      "Use background_bash directly for dev servers, watchers and other long-running processes whose result you do not need right now.",
    ];
  }
  return [
    ...base,
    `Foreground bash waits at most ${defaultSeconds} by default (timeout seconds, max ${maxSeconds}); at the deadline the command is killed with a timeout error.`,
  ];
}

async function ensureCwd(cwd: string): Promise<void> {
  try {
    await access(cwd, constants.F_OK);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}\nCannot execute bash commands.`);
  }
}

interface AutoExecContext {
  manager: BackgroundTaskManager;
  shell: BashShellSettings;
  budgetMs: number;
  timeoutSeconds: number;
  hardTimeoutOnExpiry: boolean;
  onPromote: (task: BackgroundTask) => void;
}

/**
 * 主会话的操作缝：把内置 bash 模板的 spawn 落到管理器的「未公告前台任务」
 * 上，流式 onData 照常喂给模板的 OutputAccumulator；预算内退出返回退出码让
 * 模板产出原样结果；到点仍在跑则 promote 成后台任务并返回假退出码（调用方
 * 丢弃模板结果，换成 backgroundResult）。
 */
async function execAutoManaged(
  command: string,
  cwd: string,
  options: {
    onData: (data: Buffer) => void;
    signal?: AbortSignal;
    env?: NodeJS.ProcessEnv;
  },
  context: AutoExecContext,
): Promise<{ exitCode: number | null }> {
  if (options.signal?.aborted) throw new Error("aborted");
  await ensureCwd(cwd);
  const { manager } = context;
  let forwarding = true;
  const task = manager.startForeground(command, {
    cwd,
    env: options.env,
    shellPath: context.shell.shellPath,
    onOutput: (chunk) => {
      if (forwarding) options.onData(chunk);
    },
  });
  let promoted = false;
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    manager.killForeground(task.taskId);
  };
  if (options.signal?.aborted) onAbort();
  else options.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const outcome = await manager.waitForeground(task.taskId, context.budgetMs);
    if (aborted) {
      forwarding = false;
      if (outcome.status === "timeout") await manager.waitForegroundTerminal(task.taskId);
      throw new Error("aborted");
    }
    if (outcome.status === "timeout") {
      if (context.hardTimeoutOnExpiry) {
        forwarding = false;
        manager.killForeground(task.taskId);
        await manager.waitForegroundTerminal(task.taskId);
        throw new Error(`timeout:${context.timeoutSeconds}`);
      }
      forwarding = false;
      const promotedTask = manager.promote(task.taskId);
      if (promotedTask && promotedTask.status === "running") {
        promoted = true;
        context.onPromote(promotedTask);
        return { exitCode: 0 };
      }
      // 竞态兜底：恰在到点瞬间退出、promote 未来得及公告——按前台正常退出处理
      return { exitCode: promotedTask?.exitCode ?? null };
    }
    forwarding = false;
    return { exitCode: outcome.task.exitCode ?? null };
  } finally {
    options.signal?.removeEventListener("abort", onAbort);
    if (!promoted) {
      // 保证未转后台的进程已死，再清掉未公告的临时记录与输出文件
      const current = await manager.waitForeground(task.taskId, 0).catch(() => undefined);
      if (current?.status === "timeout") {
        manager.killForeground(task.taskId);
        await manager.waitForegroundTerminal(task.taskId);
      }
      manager.releaseForeground(task.taskId);
    }
  }
}

/**
 * 注册覆盖内置 `bash` 的扩展工厂。每次装载（attach / loadout 重建 / 子代理
 * 每次运行）都重新注册；壳设置经 `options.shell` 的持有对象在 execute 时读取。
 */
export function boundedBashExtension(options: BoundedBashOptions): ExtensionFactory {
  const policy: BashTimeoutPolicy = { ...DEFAULT_BASH_TIMEOUT_POLICY, ...(options.policy ?? {}) };
  const auto = options.manager !== undefined;
  const paramsSchema = Type.Object({
    command: Type.String({ description: "Shell command to execute" }),
    timeout: Type.Optional(
      Type.Number({
        description: `Timeout in seconds (default ${policy.defaultTimeoutMs / 1000}, max ${policy.maxTimeoutMs / 1000})`,
      }),
    ),
  });
  const description = bashDescription(auto, policy);
  const guidelines = bashGuidelines(auto, policy);
  const shellSettings = options.shell ?? {};

  return (pi: ExtensionAPI): void => {
    const template = createBashToolDefinition(options.cwd);
    pi.registerTool({
      name: "bash",
      label: template.label,
      description,
      promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
      promptGuidelines: guidelines,
      parameters: paramsSchema,
      ...(template.constrainedSampling !== undefined ? { constrainedSampling: template.constrainedSampling } : {}),
      async execute(toolCallId, params, signal, onUpdate, ctx) {
        const command = typeof params.command === "string" ? params.command : "";
        let timeoutSeconds: number;
        try {
          timeoutSeconds = resolveTimeoutSeconds(params.timeout, policy);
        } catch (error) {
          return toolError(error instanceof Error ? error.message : String(error));
        }
        const sleepSeconds = foregroundSleepSeconds(command);
        if (sleepSeconds !== undefined && sleepSeconds >= policy.minForegroundSleepSeconds) {
          return toolError(
            `Foreground sleep of ${formatSeconds(sleepSeconds)} or more is blocked. ` +
              "Run a condition-checking loop instead (or use background_bash for a long wait), rather than sleeping in the foreground.",
          );
        }
        const cwd = ctx?.cwd ?? options.cwd;
        const timeoutParam = { ...params, timeout: timeoutSeconds };
        if (!options.manager) {
          const definition = createBashToolDefinition(cwd, {
            shellPath: shellSettings.shellPath,
            commandPrefix: shellSettings.commandPrefix,
          });
          return definition.execute(toolCallId, timeoutParam, signal, onUpdate, ctx);
        }
        const manager = options.manager;
        let backgrounded: BackgroundTask | undefined;
        const operations = {
          exec: (
            resolvedCommand: string,
            execCwd: string,
            execOptions: {
              onData: (data: Buffer) => void;
              signal?: AbortSignal;
              timeout?: number;
              env?: NodeJS.ProcessEnv;
            },
          ) =>
            execAutoManaged(
              resolvedCommand,
              execCwd,
              {
                onData: execOptions.onData,
                signal: execOptions.signal,
                env: execOptions.env,
              },
              {
                manager,
                shell: shellSettings,
                budgetMs: timeoutSeconds * 1000,
                timeoutSeconds,
                hardTimeoutOnExpiry: startsWithSleep(command),
                onPromote: (task) => {
                  backgrounded = task;
                },
              },
            ),
        };
        const definition = createBashToolDefinition(cwd, {
          operations,
          shellPath: shellSettings.shellPath,
          commandPrefix: shellSettings.commandPrefix,
        });
        const result = await definition.execute(toolCallId, timeoutParam, signal, onUpdate, ctx);
        if (backgrounded) {
          // 转后台后以任务输出文件为准；内置模板为截断输出落过临时文件时清掉它
          const fullOutputPath = (result.details as { fullOutputPath?: unknown } | undefined)?.fullOutputPath;
          if (typeof fullOutputPath === "string") {
            try {
              unlinkSync(fullOutputPath);
            } catch {
              // 尽力而为
            }
          }
          return backgroundResult(backgrounded, timeoutSeconds);
        }
        return result;
      },
    });
  };
}
