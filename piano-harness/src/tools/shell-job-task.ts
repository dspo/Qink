/**
 * `piano.shellJob`——一个后台 shell 作业（bash 的 `cmd &`）的 durable Task。
 *
 * 为什么要有它：后台作业随持久 shell 会话活在进程内存里（pi-natives 的 `Shell`
 * 观察、捕获其输出与终态），Piano 的对应物是 durable Task——bash 为每个新作业建一个
 * （conversation-owned + background：不归属调用它的那次工具调用，不拖住 run 与会话
 * idle，见 startShellJobTask），wait 靠 `api.waitForTask` 停靠它等第一个作业收场。
 * 定义注册在 coding-tools 扩展上（durable 按 name 解析）；`registerShellJobTasks`
 * 由扩展装配时把 harness 级 `PianoToolState` 递进来（任务运行时经它找到会话的
 * ConversationTools 与 shell）。
 *
 * 结果是 `ShellJobResult`（state.ts）：终态 + 作业捕获的完整输出行（经
 * `shell.jobStreams(token)` 的 stream 0 读——pi-natives 在 `observeJobs` 下原生捕获
 * 后台作业输出，settle 前排空完毕，读到的就是全量；这里只留尾部若干行，模型要更多
 * 就再跑 `bash` 读文件）。进程重启后内存 shell 已不在：如实回 `lost`。任务跨重启
 * 重跑也只会得到 lost（作业本体随进程消失），这是如实的降级而不是错误。
 */

import type { Context } from "@earendil-works/chord/context";
import { defineTask, type Task, type TaskRuntime, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Shell, ShellJobExit } from "@oh-my-pi/pi-natives";
import type { BackgroundJob, ConversationTools, PianoToolState, ShellJobResult } from "./state";

/** 等一个作业收场的上限（进程内等待；超过按 lost 如实收场）。 */
const SETTLE_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** 作业捕获输出的行数上限（尾部保留）。 */
const MAX_JOB_OUTPUT_LINES = 200;

/** 装配时注册的 harness 级工具状态（registerShellJobTasks 调一次）。 */
let registeredState: PianoToolState | undefined;

/** harness 装配时调（coding-tools 扩展）：把 PianoToolState 递给任务运行时。 */
export function registerShellJobTasks(state: PianoToolState): void {
  registeredState = state;
}

/** bash/wait 建任务用的 key（同一调用内幂等：重复建返回同一任务）。 */
export function shellJobTaskKey(token: number): string {
  return `job-${token}`;
}

/** 任务入参：哪个会话的哪个作业。 */
export interface ShellJobTaskInput {
  readonly conversationId: number;
  readonly token: number;
}

/** 任务 checkpoint：只有「等收场」一相（done 为终态提交前的预留相）。 */
export interface ShellJobTaskState {
  readonly phase: "running" | "done";
}

/** 作业查不到（重启后 shell 已不在、或状态未注册）时的如实结果。 */
export function lostShellJobResult(token: number, command: string): ShellJobResult {
  return { token, command, exit: { kind: "lost", endedAt: Date.now() }, output: "" };
}

/** 一行作业状态（wait 与 bash 的作业通知共用）：`#1 (sleep 3; …): exited with status 0`。 */
export function shellJobStatusLine(job: BackgroundJob): string {
  const exit = job.exit;
  const outcome =
    exit === undefined
      ? "still running"
      : exit.kind === "exited"
        ? `exited with status ${exit.status ?? 0}`
        : exit.kind === "signaled"
          ? `signaled (${exit.signal ?? "SIGTERM"})`
          : exit.kind;
  return `#${job.token} ${job.command}: ${outcome}`;
}

/**
 * 读一个后台作业捕获的输出（pi-natives 的 `jobStreams` stream 0：作业自己的
 * stdout+stderr，原生捕获、settle 前排空）。尾部 `MAX_JOB_OUTPUT_LINES` 行；
 * 头部被裁时带一行省略提示。shell 不在、流已释放或二进制输出 → 空串。
 */
export async function readJobOutput(shell: Shell, token: number): Promise<string> {
  const streams = shell.jobStreams(token);
  if (streams === null) return "";
  const info = streams.list().find((stream) => stream.id === 0);
  if (info === undefined || info.binary || info.lines === 0) return "";
  const page = await streams.readLines(0, { from: 1, max: MAX_JOB_OUTPUT_LINES, newest: true });
  if (page === null || page.binary || page.lines.length === 0) return "";
  const head = page.from > 1 ? `[${page.from - 1} earlier line${page.from > 2 ? "s" : ""} omitted]\n` : "";
  return `${head}${page.lines.join("\n")}`;
}

/**
 * 为一次后台作业建 durable Task（bash 与 wait 共用）：conversation-owned + background
 * ——「子任务不能是 background」（durable 约束），所以所有权给会话而不是发起调用的
 * 工具任务，作业才不拖住那次调用与会话 idle。key 幂等；失败只记诊断（wait 会退回
 * onJobSettled 订阅），不让调用失败。
 */
export async function startShellJobTask(
  api: Pick<ToolExecutionApi, "conversationId" | "createTask" | "diagnostic">,
  job: BackgroundJob,
  context: Context,
): Promise<void> {
  if (job.taskId !== undefined) return;
  try {
    job.taskId = await api.createTask(
      ShellJobTask,
      { conversationId: api.conversationId, token: job.token },
      { ownership: { kind: "conversation" }, background: true, key: shellJobTaskKey(job.token) },
      context,
    );
  } catch (error) {
    api.diagnostic({
      severity: "warn",
      code: "job_task",
      message: `Background job #${job.token} will not be waitable by task: ${error instanceof Error ? error.message : String(error)}`,
    });
  }
}

/**
 * 等作业收场并给出结果：已有终态即刻回；否则订阅 `onJobSettled`（按 token 过滤），
 * 与 24h 上限赛跑。runtime.signal 中止（会话 abort / Harness 关闭）→ 抛出，由任务的
 * abort 相收场——durable 惯例：abort 标记后的拒绝是预期路径。
 */
async function settleShellJob(
  input: ShellJobTaskInput,
  runtime: TaskRuntime<ShellJobTaskInput, ShellJobTaskState, ShellJobResult, object>,
  context: Context,
): Promise<ShellJobResult> {
  const state = registeredState;
  if (state === undefined) return lostShellJobResult(input.token, "");
  // cwd 仅在会话状态不存在时用于新建；已存在时 for() 原样返回，cwd 无关紧要。
  let cwd = "";
  try {
    const agent = await runtime.agent(context);
    cwd = agent.cwd ?? "";
  } catch {
    // agent 解析失败不阻塞收场：大不了新建一个空会话状态（作业照样查不到 → lost）。
  }
  const tools = state.for(input.conversationId, cwd);
  const job = tools.jobs.get(input.token);
  if (job === undefined) return lostShellJobResult(input.token, "");
  const exit = job.exit ?? (await waitForSettle(tools, input.token, runtime));
  if (exit === undefined) return lostShellJobResult(input.token, job.command); // 24h 到点
  const output = await capturedJobOutput(tools, input.token, context, runtime);
  return { token: input.token, command: job.command, exit, output };
}

/** 订阅结算事件等该 token 收场；abort 即抛；24h 无事发生回 undefined。 */
function waitForSettle(
  tools: ConversationTools,
  token: number,
  runtime: TaskRuntime<ShellJobTaskInput, ShellJobTaskState, ShellJobResult, object>,
): Promise<ShellJobExit | undefined> {
  const existing = tools.jobs.get(token)?.exit;
  if (existing !== undefined) return Promise.resolve(existing);
  return new Promise((resolve, reject) => {
    let unsubscribe: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (value: ShellJobExit): void => {
      if (timer !== undefined) clearTimeout(timer);
      unsubscribe?.();
      resolve(value);
    };
    unsubscribe = tools.onJobSettled((event) => {
      if (event.token === token && event.exit !== undefined) finish(event.exit);
    });
    timer = setTimeout(() => {
      unsubscribe?.();
      resolve(undefined);
    }, SETTLE_TIMEOUT_MS);
    timer.unref?.();
    runtime.signal.addEventListener(
      "abort",
      () => {
        if (timer !== undefined) clearTimeout(timer);
        unsubscribe?.();
        reject(runtime.signal.reason instanceof Error ? runtime.signal.reason : new Error("Shell job task aborted"));
      },
      { once: true },
    );
  });
}

/** 作业捕获输出（经会话 shell 的 jobStreams；env/shell 不在 → 空串）。 */
async function capturedJobOutput(
  tools: ConversationTools,
  token: number,
  context: Context,
  runtime: TaskRuntime<ShellJobTaskInput, ShellJobTaskState, ShellJobResult, object>,
): Promise<string> {
  try {
    const env = await runtime.env(context);
    const shell = env === undefined ? undefined : tools.shellFor(env);
    if (shell === undefined) return "";
    return await readJobOutput(shell, token);
  } catch {
    return "";
  }
}

/**
 * 任务本体：等收场 → 提交终态结果。abort 相由 durable 在 abort 标记后调：提交
 * aborted 终态，挂一个如实（lost）的结果让等待方有东西可读。
 */
export const ShellJobTask: Task<ShellJobTaskInput, ShellJobTaskState, ShellJobResult, object> = defineTask({
  name: "piano.shellJob",
  version: 1,
  initial: (_input: ShellJobTaskInput): ShellJobTaskState => ({ phase: "running" }),
  phases: {
    running: async (task, runtime, context) => {
      const result = await settleShellJob(task.input, runtime, context);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result } }), context);
    },
    // 正常路径到不了这里（running 相直接提交终态）；被迁移/改写进此相时按 lost 收场。
    done: async (task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: lostShellJobResult(task.input.token, "") } }), context);
    },
  },
  abort: async (task, runtime, context) => {
    // 该任务自己的副作用自己收尾：cancelJob 发 TERM→1s→KILL 整棵作业树，
    // 幂等；shell 已关闭/不存在（重启后）时 no-op，仍按 lost 提交终态。
    registeredState?.lookup(task.input.conversationId)?.cancelJob(task.input.token);
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted", result: lostShellJobResult(task.input.token, "") } }), context);
  },
});
