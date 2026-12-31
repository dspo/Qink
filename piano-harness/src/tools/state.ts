/**
 * 会话级工具状态：oh-my-pi 把 edit 快照库（EditStore）与持久 shell 会话按「agent 会话」
 * 各持一份，Piano 对应 durable 的 conversation——每个 conversationId 一份，fork 出的
 * 子会话是新 id、全新状态（与 omp 一致：分叉不继承 shell 变量与编辑快照）。
 *
 *   - `editStore`：read/write 记录文件快照与「模型看到过哪些行」，edit 用它做
 *     来源校验（`enforceSeenLines`：只改模型看过的行；`stale_tag`：快照之后文件被
 *     外部改过时按 tag 锚定的编辑拒绝）。
 *   - `shell`：持久 `Shell`（cwd / export / 函数 / 别名跨调用保持；`cmd &` 作业随会话
 *     存活）。只对本地 env 建（进程执行是本机的，见 fs-bridge.ts）。
 *   - `jobs`：本会话的后台作业表（token → 记录），bash 的 `cmd &` 入表，wait 查表，
 *     `onJobEvent` 回填终态。
 *
 * PianoToolState 是 harness 级单例，`close()` 时终止全部 shell（连带后台作业）。
 */

import { homedir } from "node:os";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { TaskId } from "@earendil-works/pi-durable";
import type { EditPolicy, EditStore, Shell, ShellJobEvent, ShellJobExit, ShellJobInfo } from "@oh-my-pi/pi-natives";
import type { Natives } from "../natives";
import { isLocalEnv } from "./fs-bridge";

/** 后台作业终态（durable Task 的结果形状）。 */
export interface ShellJobResult {
  readonly token: number;
  readonly command: string;
  readonly exit: ShellJobExit;
  /** 作业结束后新产生的完整输出行（wait 返回给模型的增量）。 */
  readonly output: string;
}

/** 一个后台作业（`cmd &` / `nohup … &`）的会话内记录。 */
export interface BackgroundJob {
  readonly token: number;
  readonly command: string;
  readonly startedAt: number;
  readonly pid?: number;
  readonly number?: number;
  readonly detached: boolean;
  /** 终态；活着时缺省。 */
  exit?: ShellJobExit;
  /** 为它建过的 durable Task（wait 可停靠）。 */
  taskId?: TaskId<ShellJobResult>;
}

/** replace 模式的模糊匹配阈值：缩进/空白级差异（实测 ~82% 相似）可过，弱匹配拒绝。 */
export const EDIT_FUZZY_THRESHOLD = 0.7;
/** read 对每行的显示上限（UTF-8 字节）；edit 据此知道超宽行被截断过。 */
export const READ_MAX_COLUMNS = 500;
/** 与 durable coding-tools 相同的输出上限（模型看到的结果有界）。 */
export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_BYTES = 50 * 1024;

/** 一个 conversation 的工具状态。 */
export class ConversationTools {
  readonly editStore: EditStore;
  readonly jobs = new Map<number, BackgroundJob>();
  private shellValue: Shell | undefined;
  private readonly jobListeners = new Set<(event: ShellJobEvent) => void>();
  private closed = false;
  private closePromise: Promise<void> | undefined;
  /** 首次 bash 已确保 durable shell session task（`PianoShellDoc`）。 */
  sessionTaskEnsured = false;

  get isClosed(): boolean {
    return this.closed;
  }

  constructor(
    private readonly natives: Natives,
    readonly conversationId: number,
    /** 会话的 cwd（会话创建时的 agent cwd）。 */
    readonly cwd: string,
  ) {
    this.editStore = new natives.EditStore();
  }

  /**
   * 会话的持久 shell；首次调用时建。非本地 env 返回 `undefined`——调用方据此回落
   * 到 env.exec 路径或如实报错。
   */
  shellFor(env: ExecutionEnv): Shell | undefined {
    if (this.closed || !isLocalEnv(env)) return undefined;
    if (this.shellValue === undefined) {
      this.shellValue = new this.natives.Shell();
      this.shellValue.onJobEvent((_error, event) => {
        if (event.kind !== "settled" || event.exit === undefined) return;
        const job = this.jobs.get(event.token);
        if (job !== undefined) job.exit = event.exit;
        for (const listener of this.jobListeners) listener(event);
      });
    }
    return this.shellValue;
  }

  /** 作业终态通知；返回退订函数。 */
  onJobSettled(listener: (event: ShellJobEvent) => void): () => void {
    this.jobListeners.add(listener);
    return () => {
      this.jobListeners.delete(listener);
    };
  }

  /** 终止单个后台作业（TERM→1s→KILL 整棵作业树）；shell 已关闭/不存在时 no-op。 */
  cancelJob(token: number): boolean {
    const shell = this.shellValue;
    if (shell === undefined) return false;
    try {
      return shell.cancelJob(token);
    } catch {
      return false;
    }
  }

  /** bash 调用结束时登记本次仍存活的作业（已终态的不登记）；关闭后晚到的作业立即取消不登记。 */
  recordJobs(infos: readonly ShellJobInfo[], shell?: Shell): BackgroundJob[] {
    if (this.closed) {
      const target = shell ?? this.shellValue;
      if (target !== undefined) {
        for (const info of infos) {
          try {
            target.cancelJob(info.token);
            target.releaseJob(info.token);
          } catch {
            // 已关闭/已释放：忽略
          }
        }
      }
      return [];
    }
    const recorded: BackgroundJob[] = [];
    for (const info of infos) {
      const existing = this.jobs.get(info.token);
      if (existing !== undefined) {
        recorded.push(existing);
        continue;
      }
      const job: BackgroundJob = {
        token: info.token,
        command: info.command,
        startedAt: info.startedAt,
        ...(info.pid === undefined ? {} : { pid: info.pid }),
        ...(info.number === undefined ? {} : { number: info.number }),
        detached: info.detached,
      };
      this.jobs.set(info.token, job);
      recorded.push(job);
    }
    return recorded;
  }

  /**
   * 终止会话 shell 及其全部后台作业并释放快照。幂等、可重入：并发调用共享同一个 promise。
   * cancelJob 是 TERM→1s→KILL（同步返回），这里做有界等待让 abort ack 后的 pid 断言稳定；
   * 超时仍继续收尾，不挂死会话中止。
   */
  close(): Promise<void> {
    if (this.closePromise !== undefined) return this.closePromise;
    this.closed = true;
    this.sessionTaskEnsured = false;
    const shell = this.shellValue;
    this.shellValue = undefined;
    const tokens = [...this.jobs.keys()];
    const promise = (async () => {
      if (shell !== undefined) {
        for (const token of tokens) {
          try {
            shell.cancelJob(token);
          } catch {
            // 已终态/未知 token：忽略
          }
        }
        await shell.abort().catch(() => undefined);
        if (tokens.length > 0) {
          const deadline = Date.now() + 1600;
          while (Date.now() < deadline) {
            const live = await shell.liveBackgroundJobCount().catch(() => 0);
            if (live === 0) break;
            await new Promise<void>((resolve) => {
              setTimeout(resolve, 50);
            });
          }
          for (const token of tokens) {
            try {
              shell.releaseJob(token);
            } catch {
              // 释放失败无碍收尾
            }
          }
        }
      }
      this.jobs.clear();
      this.jobListeners.clear();
      this.editStore.clear();
    })();
    this.closePromise = promise;
    return promise;
  }
}

export interface PianoToolStateOptions {
  /** 覆盖 edit 策略构造（测试注入 cwd/homeDir 等）。 */
  readonly editPolicy?: (cwd: string) => EditPolicy;
}

/** harness 级：按 conversationId 分发 ConversationTools。 */
export class PianoToolState {
  private readonly conversations = new Map<number, ConversationTools>();

  constructor(
    private readonly natives: Natives,
    private readonly options: PianoToolStateOptions = {},
  ) {}

  /** 会话的工具状态，没有就建（关闭后的旧状态视作不存在，重建新壳）。 */
  for(conversationId: number, cwd: string): ConversationTools {
    let state = this.conversations.get(conversationId);
    if (state === undefined || state.isClosed) {
      state = new ConversationTools(this.natives, conversationId, cwd);
      this.conversations.set(conversationId, state);
    }
    return state;
  }

  /** 只查不建（abort handler / 诊断用）。 */
  lookup(conversationId: number): ConversationTools | undefined {
    const state = this.conversations.get(conversationId);
    return state !== undefined && !state.isClosed ? state : undefined;
  }

  /** 释放单个会话的工具状态（`/quit` 的 ShellSessionTask abort handler 用）；幂等。 */
  async closeConversation(conversationId: number): Promise<void> {
    const state = this.conversations.get(conversationId);
    this.conversations.delete(conversationId);
    if (state !== undefined) await state.close();
  }

  /** replace 模式的 EditPolicy（omp `edit.mode: replace` + 本仓校准的阈值）。 */
  editPolicyFor(cwd: string): EditPolicy {
    return (
      this.options.editPolicy?.(cwd) ?? {
        cwd,
        mode: "replace",
        allowFuzzy: true,
        fuzzyThreshold: EDIT_FUZZY_THRESHOLD,
        enforceSeenLines: true,
        maxColumns: READ_MAX_COLUMNS,
        blockAutoGenerated: false,
        planActive: false,
        urlSchemes: [],
        urlAliasSchemes: [],
        planWritableRoots: [],
        homeDir: homedir(),
        rawInput: false,
      }
    );
  }

  /** 全部会话收尾（harness.close 调）。 */
  async close(): Promise<void> {
    const all = [...this.conversations.values()];
    this.conversations.clear();
    await Promise.all(all.map((state) => state.close()));
  }
}

/** 工具 execute 里取会话状态：没有 env 时与 durable 工具同口径报错。 */
export function requireEnv(api: { readonly env: ExecutionEnv | undefined }): ExecutionEnv {
  if (api.env === undefined) throw new Error("No execution environment is configured");
  return api.env;
}

/** Context 透传辅助（桥接 API 需要 Context 的地方统一从这里取）。 */
export type ToolContext = Context;
