/**
 * `piano.shellSession` —— 会话级持久 bash 会话的 durable 所有者任务。
 *
 * 为什么要有它：持久 `Shell` 与它的后台作业活在进程内存里，但 `/quit` 需要
 * 「停止本对话启动的所有子进程」并能被 durable 的 ownership 级联覆盖（含 subagent
 * 子会话）。把会话 shell 的生命周期挂在一个 conversation-owned + background 的
 * durable task 上：正常 Stop（abort 默认不跨 background）不杀它；`/quit` 的
 * `abort({background: true})` 会标记它并运行 abort handler → `ConversationTools.close()`
 * （cancelJob + shell.abort + 清状态）。子代理子会话的 shell task 随父会话 ownership
 * 树被同一 abort 级联；fork 会话的 parent 只是历史来源边，不在此树里。
 *
 * 创建：首次真正使用持久 shell 时（bash 工具 execute），用单次 `api.commit(tx)` 原子
 * 读 per-conversation `PianoShellDoc` → `tx.task(id)` 判 live → 无 live 则
 * `tx.createTask` 并回写 doc。注意不能用 `api.createTask` 的 key 跨调用去重：
 * ToolExecutionApi 的 key 落在调用方 ToolTask 自己的 NestedCallDoc 里，每次 bash
 * ToolTask 不同，同 key 不会命中旧任务。
 *
 * 睡眠 phase 用 `runtime.commit({status:"sleeping", checkpoint, signals})`（不是工具
 * park 的 `{kind:"sleep"}` 形状）；无 `until` 不产生 host wake 定时器。abort mark 不
 * 等待 sleep，直接进入 abort handler。进程重启后 sleeping task 仍在存储里，旧内存
 * shell 已不存在，后续 bash 复用 live task 并按需新建 shell；`/quit` 后 task 变
 * terminal，重开再 bash 时 generation+1 建新 task。
 */

import type { Context } from "@earendil-works/chord/context";
import {
  defineDoc,
  defineSignal,
  defineTask,
  type ConversationDocToken,
  type ConversationId,
  type JsonObject,
  type SignalToken,
  type Task,
  type TaskId,
  type ToolExecutionApi,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { ConversationTools, PianoToolState } from "./state";

export type PianoShellState = {
  generation: number;
  sessionTaskId?: number;
};

/** per-conversation shell session 任务指针；fork 的 `initial` 让子分叉不继承父壳。 */
export const PianoShellDoc = defineDoc<JsonObject>({
  kind: "piano.shell",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: (): JsonObject => ({ generation: 0 }),
  checkpointWhen: () => false,
}) as unknown as ConversationDocToken<PianoShellState>;

interface ShellSessionRelease {
  release?: string;
}

const releaseSchema = obj({ release: opt(str()) });

/** 无外部投递者的释放信号（仅满足 durable sleep 须带非空 signals 的约束）。 */
export const ShellSessionReleaseSignal: SignalToken<ShellSessionRelease> = defineSignal({
  name: "piano.shellSession.release",
  version: 1,
  schema: releaseSchema,
}) as unknown as SignalToken<ShellSessionRelease>;

export interface ShellSessionTaskInput {
  readonly conversationId: number;
  readonly generation: number;
}

export type ShellSessionTaskState = {
  readonly phase: "holding";
};

export type ShellSessionTaskDefinition = Task<ShellSessionTaskInput, ShellSessionTaskState, null, object>;

/**
 * 由 `coding-tools` 扩展装配（闭包捕获 harness 级 PianoToolState，避免新增模块全局态）。
 * task name/version 稳定，durable 按 name 解析；重开 Harness 时重新安装同一 name 即可。
 */
export function createShellSessionTask(toolState: PianoToolState): ShellSessionTaskDefinition {
  return defineTask({
    name: "piano.shellSession",
    version: 1,
    initial: (_input: ShellSessionTaskInput): ShellSessionTaskState => ({ phase: "holding" }),
    phases: {
      holding: async (_task, runtime, context) => {
        await runtime.commit(
          () => ({
            status: "sleeping",
            checkpoint: { phase: "holding" },
            signals: [ShellSessionReleaseSignal.key("hold")],
          }),
          context,
        );
      },
    },
    abort: async (task, runtime, context) => {
      await toolState.closeConversation(task.input.conversationId);
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "aborted", result: null } }),
        context,
      );
    },
  });
}

/**
 * 确保当前会话有一个 live 的 `piano.shellSession` task（首次 bash 前调；同状态只做一次）。
 * 单次 commit 原子读 doc / 查 task / 建 task / 回写 doc，崩溃重跑或并发首调不会留下两个
 * 同代 owner；已 terminal 的旧 task 不会被复用（generation+1 建新 task）。
 * 原子性前提：同一 Harness 实例内 durable 的提交按 `#onLine` 串行；跨 sidecar 实例
 *（两个进程共写一个 sessions.sqlite）不在此保证内——协议本就单进程单写者。
 */
export async function ensureShellSessionTask(
  shellSessionTask: ShellSessionTaskDefinition,
  api: Pick<ToolExecutionApi, "commit" | "conversationId">,
  state: ConversationTools,
  context: Context,
): Promise<void> {
  if (state.sessionTaskEnsured || state.isClosed) return;
  const conversationId = api.conversationId as unknown as ConversationId;
  await api.commit(async (tx) => {
    const doc = await tx.doc(PianoShellDoc, conversationId);
    const existingId = typeof doc.sessionTaskId === "number" ? doc.sessionTaskId : undefined;
    if (existingId !== undefined) {
      const existing = await tx.task(existingId as unknown as TaskId);
      if (existing !== undefined && existing.state.status !== "terminal") {
        return;
      }
    }
    const generation = (typeof doc.generation === "number" ? doc.generation : 0) + 1;
    const id = await tx.createTask(
      shellSessionTask,
      { conversationId: api.conversationId, generation },
      { ownership: { kind: "conversation" }, conversationId, background: true },
    );
    doc.generation = generation;
    doc.sessionTaskId = id as unknown as number;
  }, context);
  state.sessionTaskEnsured = true;
}
