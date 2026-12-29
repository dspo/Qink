/**
 * `wait` 工具——oh-my-pi wait 工具作业侧语义的移植（MIT；出处 src/prompts/tools/wait.md
 * 与 src/tools/wait.ts 的作业分支，出处注记见 src/tools/README.md）：只在真的被堵住且
 * 无事可做时等自己用 bash（`cmd &`）起的后台作业；一次等待在**第一个**作业收场时即回
 * （近时收场的其余作业留给下一次 wait），带上它的终态与捕获的输出。
 *
 * 等什么：state.ts 作业表里没有终态的作业。停靠优先走 bash 为作业建的 durable 任务
 * （`api.waitForTask`，见 shell-job-task.ts），任务没建过（建任务失败）时退回
 * `onJobSettled` 订阅；`timeout` 秒（缺省 600）无事发生就带着 `Still running:` 返回
 * （isError: false——超时不是错误，是「还在跑」的报告）。没有未完作业时立即返回，
 * 顺带上次 wait 以来收场的作业列一行状态（reported 记账，WeakMap 挂会话状态）。
 *
 * 读什么：终态经作业表（`job.exit`，shell 会话的 onJobEvent 回填）；输出经
 * pi-natives 的 `jobStreams`（bash 已原生捕获，`readJobOutput` 取尾部若干行）。
 * `wait` 不 `sleep; tail`、不轮询——那是模型纪律（wait.md），这里实现的是它的机制。
 *
 * 非 shell 路径（远程 env）：没有作业观察，作业表恒空 → 永远立即返回「无作业」。
 */

import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolExecutionApi, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { arr, num, obj, opt } from "@earendil-works/pi-schema";
import type { Natives } from "../natives";
import { readJobOutput, shellJobStatusLine, startShellJobTask } from "./shell-job-task";
import { ConversationTools, PianoToolState, requireEnv, type BackgroundJob } from "./state";

const DEFAULT_WAIT_TIMEOUT_SECONDS = 600;
const MAX_TIMEOUT_SECONDS = 2_147_483_647 / 1000;

const waitSchema = obj(
  {
    jobs: opt(
      arr(num({ description: "Job token, from bash's `Background job #N started` line." }), {
        description: "Which jobs to wait on; default: every unfinished job of this conversation.",
      }),
    ),
    timeout: opt(num({ description: "Seconds to wait before returning with the jobs still running (default 600)." })),
  },
  { open: true },
);

interface WaitArgs {
  readonly jobs?: number[];
  readonly timeout?: number;
}

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type WaitToolDetails = {
  /** 本次停靠的作业 token。 */
  waited: number[];
  /** 本次收场的作业 token。 */
  settled: number[];
  /** 还在跑的作业 token。 */
  stillRunning: number[];
};

export interface WaitToolOptions {
  readonly toolState: PianoToolState;
  readonly natives?: Natives;
}

/** 已向模型报过状态的作业（按会话状态记账：「上次 wait 以来收场的」只报一次）。 */
const REPORTED_JOBS = new WeakMap<ConversationTools, Set<number>>();

function validateTimeout(timeout: number | undefined): number {
  if (timeout === undefined) return DEFAULT_WAIT_TIMEOUT_SECONDS;
  if (!Number.isFinite(timeout) || timeout <= 0 || timeout > MAX_TIMEOUT_SECONDS) {
    throw new Error("Invalid timeout: must be a finite number of seconds");
  }
  return timeout;
}

export function createWaitTool(options: WaitToolOptions): ToolRegistration<typeof waitSchema, WaitToolDetails> {
  return defineTool({
    name: "wait",
    description:
      "Wait only when blocked with nothing else to do. Blocks on background jobs you started with `bash` (`cmd &`), " +
      "until the FIRST one finishes, and reports its outcome and newly captured output. " +
      "Nothing of yours running? Returns at once. Result in, other jobs still running? Act on it before waiting again. " +
      "Never poll with `sleep`/`pgrep` — `wait` watches the jobs for you.",
    parameters: waitSchema,
    async execute(args, api, context) {
      const env = requireEnv(api);
      const validated = args as WaitArgs;
      const timeoutSeconds = validateTimeout(validated.timeout);
      const state = options.toolState.for(api.conversationId, env.cwd);
      const selected = selectJobs(state, validated.jobs);
      const unfinished = selected.filter((job) => job.exit === undefined);
      if (unfinished.length === 0) return idleResult(state, selected);
      for (const job of unfinished) {
        await startShellJobTask(api, job, context);
      }
      const waited = unfinished.map((job) => job.token);
      const settledToken = await firstSettlement(state, unfinished, timeoutSeconds, api, context);
      if (settledToken === undefined) {
        const text = `Still running: ${waited.map((token) => `#${token}`).join(", ")}`;
        return { output: [{ type: "text", text }], details: { waited, settled: [], stillRunning: waited } };
      }
      const settled = state.jobs.get(settledToken);
      if (settled === undefined) return idleResult(state, selected);
      markReported(state, settledToken);
      const text = `${shellJobStatusLine(settled)}\n${await jobOutputBlock(state, env, settled)}`;
      const stillRunning = unfinished.filter((job) => job.token !== settledToken).map((job) => job.token);
      return { output: [{ type: "text", text }], details: { waited, settled: [settledToken], stillRunning } };
    },
  });
}

/** 选出本次 wait 面对的作业；给定了 token 而作业表没有 → 如实报错点名。 */
function selectJobs(state: ConversationTools, tokens: number[] | undefined): BackgroundJob[] {
  if (tokens === undefined) return [...state.jobs.values()];
  const selected: BackgroundJob[] = [];
  const unknown: number[] = [];
  for (const token of tokens) {
    const job = state.jobs.get(token);
    if (job === undefined) unknown.push(token);
    else selected.push(job);
  }
  if (unknown.length > 0) {
    const named = `No background job${unknown.length > 1 ? "s" : ""} #${unknown.join(", #")} in this conversation.`;
    throw new Error(`${named} Tokens come from bash's "Background job #N started" lines.`);
  }
  return selected;
}

/** 没有未完作业：立即返回；顺带列出上次 wait 以来收场的（一次）。 */
function idleResult(state: ConversationTools, selected: readonly BackgroundJob[]): {
  output: Array<{ type: "text"; text: string }>;
  details: WaitToolDetails;
} {
  const reported = REPORTED_JOBS.get(state);
  const fresh = selected.filter((job) => job.exit !== undefined && !reported?.has(job.token));
  const lines = fresh.map(shellJobStatusLine);
  for (const job of fresh) markReported(state, job.token);
  const text = `No background jobs running.${lines.length === 0 ? "" : `\n${lines.join("\n")}`}`;
  return { output: [{ type: "text", text }], details: { waited: [], settled: [], stillRunning: [] } };
}

function markReported(state: ConversationTools, token: number): void {
  let reported = REPORTED_JOBS.get(state);
  if (reported === undefined) {
    reported = new Set<number>();
    REPORTED_JOBS.set(state, reported);
  }
  reported.add(token);
}

/** 收场作业给模型的增量：状态行 + 捕获输出块（`Output:`；无捕获/空输出则省）。 */
async function jobOutputBlock(state: ConversationTools, env: ExecutionEnv, job: BackgroundJob): Promise<string> {
  const shell = state.shellFor(env);
  if (shell === undefined) return "";
  const output = await readJobOutput(shell, job.token);
  return output === "" ? "" : `Output:\n${output}`;
}

/**
 * 等第一个作业收场：有任务的走 `waitForTask`（多腿并行赛跑），没任务的退回
 * `onJobSettled` 订阅；timeout 到点回 undefined。context 中止 → 抛出（durable 把中止
 * 的调用记为中断）。任务腿赢时 `job.exit` 已由 shell 会话回填（任务先于提交读到它）。
 * 赛跑落定后其余订阅一律退掉（会话状态是进程级长命对象，不能漏听）。
 */
async function firstSettlement(
  state: ConversationTools,
  jobs: readonly BackgroundJob[],
  timeoutSeconds: number,
  api: ToolExecutionApi,
  context: Context,
): Promise<number | undefined> {
  const unsubscribers: Array<() => void> = [];
  const legs: Array<Promise<number | undefined>> = [];
  try {
    for (const job of jobs) {
      if (job.taskId !== undefined) {
        const taskId = job.taskId;
        legs.push(api.waitForTask(taskId, context).then(() => job.token));
      } else {
        legs.push(
          new Promise<number>((resolve) => {
            const unsubscribe = state.onJobSettled((event) => {
              if (event.token === job.token && event.exit !== undefined) resolve(job.token);
            });
            unsubscribers.push(unsubscribe);
          }),
        );
      }
    }
    const timeout = new Promise<undefined>((resolve) => {
      const timer = setTimeout(() => resolve(undefined), timeoutSeconds * 1000);
      timer.unref?.();
    });
    const abort = new Promise<never>((_resolve, reject) => {
      const signal = context.abortSignal;
      if (signal === undefined) return;
      const onAbort = () => reject(new Error("Wait aborted"));
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      unsubscribers.push(() => signal.removeEventListener("abort", onAbort));
    });
    return await Promise.race([abort, timeout, ...legs]);
  } finally {
    for (const unsubscribe of unsubscribers) unsubscribe();
  }
}
