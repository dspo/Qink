/**
 * `bash` 工具——oh-my-pi 持久 bash 工具的移植（MIT；语义出处 src/prompts/tools/bash.md，
 * 出处注记见 src/tools/README.md），引擎是 pi-natives 的持久 `Shell`（bash-5.3 兼容 +
 * uutils 内建）。替换 durable 自带的 `bash`（每次调用新起一个 `sh -c`）：
 *
 *   - **持久会话**：cwd、export 的变量、函数、别名跨调用保持；每次调用 `set -e` 关。
 *   - **后台作业**：`cmd &` 立即把前台还给模型，作业被原生观察（`observeJobs`）——
 *     输出由 pi-natives 捕获（`jobStreams`），终态经 `onJobSettled` 回填 state.ts 的
 *     作业表；每个新作业建一个 durable 任务（shell-job-task.ts，conversation-owned +
 *     background：不拖住本次调用），模型用 `wait` 等收场，而不是 `sleep`/轮询。
 *   - **输出**：流式过 `api.output()`，Harness 按 outputLimits 留尾；越过
 *     DEFAULT_MAX_BYTES/DEFAULT_MAX_LINES 时完整输出落到 env 临时文件（诊断给出路径，
 *     结构化输出带 `fullOutputPath`）。结构化输出契约与 durable 的 bash 相同
 *     （output/truncated/fullOutputPath/exitCode），程序调用方（caller !== "model"）
 *     且有落盘文件时读最多 1 MiB 原文（durable 的 programOutput 语义）。
 *
 * cwd 语义：会话 cwd 起于首次调用的 env.cwd；只在**首次调用**或模型显式给 `cwd` 时
 * 传给 shell.run（传了就会重置会话 cwd）。首次标记存在 bash.ts 内的 WeakSet。
 *
 * 非 shell 路径回落：非本地 env（远程/注入）没有持久 shell，回落 durable bash 的
 * env.exec 逻辑（runFallbackCommand，durable tools/bash.js 的 MIT 移植），同一结果
 * 契约；env.exec 没有作业观察，也就没有作业通知。
 *
 * deadline：`timeout` 秒（0 = 无 deadline；缺省 defaultTimeoutSeconds，默认 600）。
 * 与 omp 相同：deadline 只限前台命令，不限它留下的后台作业（原型已验证）。
 * replay 默认 "unsafe"（进程副作用不可重放：重跑会二次执行命令）。
 */

import { sanitizeOutput } from "@earendil-works/chord/output";
import type { Context } from "@earendil-works/chord/context";
import {
  defineTool,
  type ToolDiagnostic,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { rangeDecoder, StreamDecoder, type BinaryReader, type ExecutionEnv } from "@earendil-works/pi-durable/env";
import { bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Shell, ShellAccess, ShellRunResult } from "@oh-my-pi/pi-natives";
import { requireNatives, type Natives } from "../natives";
import { isLocalEnv, shellFilesystemFor } from "./fs-bridge";
import { startShellJobTask } from "./shell-job-task";
import { ensureShellSessionTask, type ShellSessionTaskDefinition } from "./shell-session-task";
import { ConversationTools, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, PianoToolState, requireEnv, type BackgroundJob } from "./state";

const DEFAULT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;
/** 程序调用方从落盘文件读到的上限；模型上限更高时取更高（durable 同款）。 */
const PROGRAM_OUTPUT_BYTES = 1024 * 1024;
/** 单个会话可同时存活的后台作业上限（传给 shell.run 的 jobLimit）。 */
const JOB_LIMIT = 16;

const bashSchema = obj(
  {
    command: str({ description: "Bash command to execute in the persistent shell session." }),
    timeout: opt(num({ description: "Deadline in seconds for this command (0 removes the deadline; background jobs it leaves are never limited by it)." })),
    cwd: opt(str({ description: "Start this call in this directory; it becomes the session's working directory." })),
  },
  { open: true },
);

/** 结构化输出（durable bash 同形）：程序调用方读。 */
const bashStructuredOutputSchema = obj(
  {
    output: str({
      description:
        "Combined stdout and stderr, whole up to 1 MiB. Longer output keeps its start and end around an omission marker; " +
        "when the full output's file cannot be read, only its end.",
    }),
    truncated: bool({ description: "Whether `output` omits part of the command's output" }),
    fullOutputPath: opt(str({ description: "File with the complete output, when it was spilled" })),
    exitCode: num(),
  },
  { open: true },
);

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type BashToolDetails = {
  /** 本次运行的工作升级（read → write → execute，只升不降）。 */
  access?: "read" | "write" | "execute";
  /** 本次调用留下的（或仍存活的）后台作业。 */
  jobs?: Array<{ token: number; command: string; pid?: number }>;
  timedOut?: boolean;
  /** 命令结束了会话 cwd（有 `cd`）；`cwd` 是新值。 */
  movedCwd?: boolean;
  cwd?: string;
};

export interface BashToolOptions {
  readonly toolState: PianoToolState;
  readonly natives?: Natives;
  /** 缺省 deadline（秒）；缺省 600。 */
  readonly defaultTimeoutSeconds?: number;
  /** 会话 shell 的 durable 所有者任务（coding-tools 扩展注入；单测可省）。 */
  readonly shellSessionTask?: ShellSessionTaskDefinition;
}

/** 参数（schema 校验后仍按运行时形状校验一次：open schema 放行任意额外键）。 */
interface BashArgs {
  readonly command: string;
  readonly timeout?: number;
  readonly cwd?: string;
}

/** 会话的首调用标记：首次调用把会话 cwd 交给 shell（WeakSet 挂在 ConversationTools 上）。 */
const FIRST_CALLS = new WeakSet<ConversationTools>();

/** 校验 `timeout`（秒）：缺省回 undefined；0 = 无 deadline；负数/非有限数拒绝。 */
function validateTimeout(timeout: number | undefined): number | undefined {
  if (timeout === undefined) return undefined;
  if (!Number.isFinite(timeout) || timeout < 0) throw new Error("Invalid timeout: must be a finite number of seconds (0 removes the deadline)");
  if (timeout > MAX_TIMEOUT_SECONDS) throw new Error(`Invalid timeout: maximum is ${MAX_TIMEOUT_SECONDS} seconds`);
  return timeout;
}

export function createBashTool(options: BashToolOptions): ToolRegistration<typeof bashSchema, BashToolDetails> {
  const defaultTimeoutSeconds = options.defaultTimeoutSeconds ?? DEFAULT_TIMEOUT_SECONDS;
  const limitLine =
    `The output you see is truncated to last ${DEFAULT_MAX_LINES} lines or ${Math.round(DEFAULT_MAX_BYTES / 1024)} KiB ` +
    `(whichever is hit first). If truncated, the full output is saved to a temp file (path in the result).`;
  return defineTool({
    name: "bash",
    description:
      `Persistent bash 5.3 session: the working directory, exported variables, functions and aliases persist between calls. ` +
      `Each call starts with \`set -e\` off; common coreutils (ls, cat, grep, sed, ...) run in-process. ` +
      `Run finite commands directly (default deadline ${defaultTimeoutSeconds}s; \`timeout: 0\` removes the deadline — it limits the foreground command, never the background jobs it leaves). ` +
      `Need the foreground back immediately? Use \`cmd &\`: it returns at once and leaves a tracked background job whose output is captured; ` +
      `use \`wait\` for its outcome — never \`sleep\`/polling. ${limitLine}`,
    parameters: bashSchema,
    structuredOutputSchema: bashStructuredOutputSchema,
    outputLimits: { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "tail" },
    async execute(args, api, context) {
      const env = requireEnv(api);
      const validated = args as BashArgs;
      const timeoutSeconds = validateTimeout(validated.timeout);
      if (!isLocalEnv(env)) {
        // 非本地 env：不建会话工具状态，直接走 env.exec 回落。
        return runFallbackCommand(validated, timeoutSeconds, defaultTimeoutSeconds, env, api, context);
      }
      const state = options.toolState.for(api.conversationId, env.cwd);
      if (options.shellSessionTask !== undefined) {
        await ensureShellSessionTask(options.shellSessionTask, api, state, context);
      }
      const shell = state.shellFor(env);
      if (shell === undefined) throw new Error("The persistent shell is unavailable in this environment");
      return runInShell({
        state,
        shell,
        command: validated.command,
        explicitCwd: validated.cwd,
        timeoutSeconds,
        defaultTimeoutSeconds,
        env,
        api,
        context,
      });
    },
  });
}

/** 本地路径：一次持久 shell 运行 + 作业登记 + 结果组装。 */
async function runInShell(args: {
  readonly state: ConversationTools;
  readonly shell: Shell;
  readonly command: string;
  readonly explicitCwd: string | undefined;
  readonly timeoutSeconds: number | undefined;
  readonly defaultTimeoutSeconds: number;
  readonly env: ExecutionEnv;
  readonly api: ToolExecutionApi;
  readonly context: Context;
}): Promise<ToolExecutionResultOf> {
  const { state, shell, command, explicitCwd, timeoutSeconds, defaultTimeoutSeconds, env, api, context } = args;
  const firstCall = !FIRST_CALLS.has(state);
  FIRST_CALLS.add(state);
  const effective = timeoutSeconds === undefined ? defaultTimeoutSeconds : timeoutSeconds;
  const timeoutMs = effective > 0 ? effective * 1000 : undefined;
  let access: ShellAccess | undefined;
  const filesystem = shellFilesystemFor(env, { context, onAccess: (level) => (access = level) });
  // 传 cwd 会重置会话 cwd：只在首调用或模型显式给 cwd 时传。
  const cwd = explicitCwd !== undefined || firstCall ? (explicitCwd ?? env.cwd) : undefined;
  const chunks: string[] = [];
  let bytes = 0;
  let newlines = 0;
  const result = await shell.run(
    {
      command,
      ...(cwd === undefined ? {} : { cwd }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
      observeJobs: true,
      jobLimit: JOB_LIMIT,
      filesystem,
      ...(context.abortSignal === undefined ? {} : { signal: context.abortSignal }),
    },
    (_error, chunk) => {
      chunks.push(chunk);
      bytes += Buffer.byteLength(chunk);
      newlines += countNewlines(chunk);
      api.output(chunk);
    },
  );
  const jobs = await recordShellJobs(state, api, result, context, shell);
  return toShellResult({ result, jobs, chunks, bytes, newlines, env, api, context, access, timeoutSeconds: effective });
}

/** 登记本次运行留下的后台作业并逐个建 durable 任务（失败只记诊断）。 */
async function recordShellJobs(state: ConversationTools, api: ToolExecutionApi, result: ShellRunResult, context: Context, shell?: Shell): Promise<BackgroundJob[]> {
  const jobs = state.recordJobs(result.jobs, shell);
  for (const job of jobs) {
    await startShellJobTask(api, job, context);
  }
  return jobs;
}

/** 运行结果 → durable 结果：超时/中止抛错（错误结果仍带已产出的输出），非零 exit 是错误结果。 */
async function toShellResult(args: {
  readonly result: ShellRunResult;
  readonly jobs: readonly BackgroundJob[];
  readonly chunks: readonly string[];
  readonly bytes: number;
  readonly newlines: number;
  readonly env: ExecutionEnv;
  readonly api: ToolExecutionApi;
  readonly context: Context;
  readonly access: ShellAccess | undefined;
  readonly timeoutSeconds: number;
}): Promise<ToolExecutionResultOf> {
  const { result, jobs, chunks, bytes, newlines, env, api, context, access, timeoutSeconds } = args;
  const spillPath = await spillIfLarge(env, chunks, bytes, newlines, api, context);
  if (result.timedOut) throw new Error(`Command timed out after ${timeoutSeconds} seconds`);
  if (result.cancelled) throw new Error(context.abortSignal?.aborted === true ? "Command aborted" : "Command cancelled");
  const retained = api.retainedOutput();
  const programText = await programOutput(env, retained, spillPath, api, context);
  const exitCode = result.exitCode ?? 1;
  const structuredOutput = {
    output: programText.text,
    truncated: programText.truncated,
    ...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
    exitCode,
  };
  const diagnostics: ToolDiagnostic[] =
    exitCode === 0 ? [] : [{ severity: "error", code: "exit_code", message: `Command exited with code ${exitCode}` }];
  return {
    ...(jobs.length === 0 ? {} : { output: withJobLines(retained.text, jobs) }),
    structuredOutput,
    ...(exitCode === 0 ? {} : { isError: true }),
    ...(diagnostics.length === 0 ? {} : { diagnostics }),
    details: shellDetails(result, jobs, access),
  };
}

/** details：access、作业表、timedOut、movedCwd（cwd = 运行结束时的会话 cwd）。 */
function shellDetails(result: ShellRunResult, jobs: readonly BackgroundJob[], access: ShellAccess | undefined): BashToolDetails {
  const moved = result.movedCwd && result.workingDir !== undefined;
  const jobEntries = jobs.map((job) => ({ token: job.token, command: job.command, ...(job.pid === undefined ? {} : { pid: job.pid }) }));
  return {
    ...(access === undefined ? {} : { access }),
    ...(jobs.length === 0 ? {} : { jobs: jobEntries }),
    ...(result.timedOut ? { timedOut: true } : {}),
    ...(moved ? { movedCwd: true, cwd: result.workingDir! } : {}),
  };
}

/** 作业通知文本（模型的输出文本之后的一条 text 项）。 */
function withJobLines(retainedText: string, jobs: readonly BackgroundJob[]): Array<{ type: "text"; text: string }> {
  const lines = jobs.map((job) => {
    const pid = job.pid === undefined ? "" : ` (pid ${job.pid})`;
    return `Background job #${job.token} started: ${job.command}${pid}. Use wait to get its outcome; its output is captured.`;
  });
  const text = lines.join("\n");
  return retainedText === "" ? [{ type: "text", text }] : [{ type: "text", text: retainedText }, { type: "text", text }];
}

/** 计 chunk 的换行数。 */
function countNewlines(chunk: string): number {
  let count = 0;
  for (let index = chunk.indexOf("\n"); index !== -1; index = chunk.indexOf("\n", index + 1)) count++;
  return count;
}

/** 越过任一输出上限就把完整输出落到 env 临时文件（写不了就放弃落盘，诊断也不发）。 */
async function spillIfLarge(
  env: ExecutionEnv,
  chunks: readonly string[],
  bytes: number,
  newlines: number,
  api: ToolExecutionApi,
  context: Context,
): Promise<string | undefined> {
  if (chunks.length === 0 || (bytes <= DEFAULT_MAX_BYTES && newlines <= DEFAULT_MAX_LINES)) return undefined;
  const created = await env.createTempFile({ prefix: "piano-bash-", suffix: ".log" }, context);
  if (!created.ok) return undefined;
  const written = await env.writeFile(created.value, chunks.join(""), context);
  if (!written.ok) return undefined;
  api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${created.value}` });
  return created.value;
}

/**
 * 结构化输出的 output：模型调用取留尾文本；程序调用且留尾截断、有落盘文件时读文件
 * 里最多 1 MiB（durable 的 programOutput 语义——模型从不为读文件付代价，程序则拿到
 * 比留尾窗口更完整的原文）。文件读不了就用留尾：命令跑过了，结果不能丢。
 */
async function programOutput(
  env: ExecutionEnv,
  retained: { readonly text: string; readonly truncated: boolean },
  spillPath: string | undefined,
  api: ToolExecutionApi,
  context: Context,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  const window = api.outputWindow;
  if (!retained.truncated || spillPath === undefined || api.caller === "model" || window === undefined) return retained;
  const spilled = await readSpill(env, spillPath, Math.max(PROGRAM_OUTPUT_BYTES, window.maxBytes), context);
  context.abortSignal?.throwIfAborted();
  return spilled ?? retained;
}

/** 落盘文件读取：`maxBytes` 内全读，否则首尾两半夹省略标记（durable readSpill 的移植）。 */
async function readSpill(env: ExecutionEnv, path: string, maxBytes: number, context: Context): Promise<{ readonly text: string; readonly truncated: boolean } | undefined> {
  const opened = await env.openBinaryReader(path, undefined, context);
  if (!opened.ok) return undefined;
  const reader = opened.value;
  try {
    const info = await reader.info(context);
    if (!info.ok) return undefined;
    const { size } = info.value;
    if (size <= maxBytes) {
      const whole = await readAll(reader, 0, size, context);
      return whole && { text: sanitizeOutput(new TextDecoder().decode(whole)), truncated: false };
    }
    const half = Math.floor(maxBytes / 2);
    const head = await readAll(reader, 0, half, context);
    const tail = head && (await readAll(reader, size - half, half, context));
    if (tail === undefined) return undefined;
    // 尾半开头可能切在 UTF-8 续字节上：至多跳过三个（非 UTF-8 输出可能更多，尽力而为）。
    let start = 0;
    while (start < 3 && ((tail[start] ?? 0) & 0xc0) === 0x80) start++;
    const first = sanitizeOutput(new StreamDecoder().decode(head));
    const last = sanitizeOutput(rangeDecoder().decode(tail.subarray(start)));
    const omitted = size - 2 * half + start;
    return { text: `${first}\n\n[... ${omitted} bytes omitted ...]\n\n${last}`, truncated: true };
  } finally {
    await reader.close(context);
  }
}

/** 恰好 `length` 字节；文件在读之前被截短/读失败 → undefined（durable 同款）。 */
async function readAll(reader: BinaryReader, offset: number, length: number, context: Context): Promise<Uint8Array | undefined> {
  const read = await reader.read(offset, length, context);
  return read.ok && read.value.length === length ? read.value : undefined;
}

/**
 * 非本地 env 的回落路径（durable tools/bash.js 的 MIT 移植，去掉多命令形态）：
 * env.exec 跑命令，输出流式过 `api.output()`（带 skipped 计数），spill 交给 env，
 * 结果契约与本地路径一致。
 */
async function runFallbackCommand(
  args: BashArgs,
  timeoutSeconds: number | undefined,
  defaultTimeoutSeconds: number,
  env: ExecutionEnv,
  api: ToolExecutionApi,
  context: Context,
): Promise<ToolExecutionResultOf> {
  const effective = timeoutSeconds === undefined ? defaultTimeoutSeconds : timeoutSeconds;
  const result = await env.exec(
    args.command,
    {
      cwd: env.cwd,
      env: {},
      inheritEnv: true,
      ...(effective > 0 ? { timeout: effective } : {}),
      onOutput: (text, _context, info) => api.output(text, info.skipped),
      spill: { afterBytes: DEFAULT_MAX_BYTES, afterLines: DEFAULT_MAX_LINES },
      // env 可能因此省略窗口外输出并报告省略量，留尾计数保持精确。
      ...(api.outputWindow === undefined ? {} : { window: api.outputWindow }),
    },
    context,
  );
  if (!result.ok) {
    if (result.error.code === "aborted" && context.abortSignal?.aborted) throw result.error;
    if (result.error.code === "timeout") throw new Error(fallbackTimeoutMessage(effective, result.error.exited));
    if (result.error.code === "aborted") throw new Error("Command aborted");
    throw result.error;
  }
  const spillPath = result.value.spillPath;
  if (spillPath !== undefined) api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${spillPath}` });
  const exitCode = result.value.exitCode;
  const programText = await programOutput(env, api.retainedOutput(), spillPath, api, context);
  const structuredOutput = {
    output: programText.text,
    truncated: programText.truncated,
    ...(spillPath === undefined ? {} : { fullOutputPath: spillPath }),
    exitCode,
  };
  return {
    structuredOutput,
    ...(exitCode === 0 ? {} : { isError: true, diagnostics: [{ severity: "error", code: "exit_code", message: `Command exited with code ${exitCode}` }] }),
  };
}

/** 回落路径的超时消息：shell 本体已先退出的，给出它的退出码（pi #11613 同款）。 */
function fallbackTimeoutMessage(timeoutSeconds: number, exited: { readonly exitCode: number; readonly afterMs: number } | undefined): string {
  const timedOut = `Command timed out after ${timeoutSeconds} seconds`;
  if (exited === undefined) return timedOut;
  const afterSeconds = Math.round(exited.afterMs / 100) / 10;
  const reason =
    `The shell exited with code ${exited.exitCode} after ${afterSeconds} seconds, ` +
    `but background processes it started kept writing output until the timeout.`;
  return `${timedOut}. ${reason}`;
}

/** bash 结果类型（durable 的工具结果，details 固定为 BashToolDetails）。 */
type ToolExecutionResultOf = ToolExecutionResult<BashToolDetails>;
