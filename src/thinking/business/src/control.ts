// Agent 控制流原语（M13-b）：每 run 取消作用域 / steering + follow-up 待发队列 /
// doom-loop 重复调用守卫。纯 TS 子strate（只依赖 engine:runtime 的 AbortController 与
// ./session 的消息类型），可独立单测。
//
// 缓存不变量（architecture.md §20.3）：steering / follow-up 消息只**追加到消息流尾部**，
// 且 steering 只在「完整工具批的结果已落盘之后」的模型请求边界 drain —— 绝不插在
// assistant tool_calls 与其 tool_result 之间。无 steering 的正常 turn 请求体逐字节不变。
import { createAbortController } from "engine:runtime";
import type { AbortController, AbortSignal } from "engine:runtime";
import type { ChatMessage } from "./session.js";

// ---- steering / follow-up 待发队列 ----

/**
 * 双 FIFO 待发队列（每个 run 一个；run 结束即丢弃——不落盘、不跨 run 残留）。
 *
 * drain 语义（与 loop 的安全边界一一对应）：
 * - steering：在下一次**模型请求边界** drain，条件是历史以「完整工具批结果」结尾
 *   （assistant tool_calls 的全部 tool_result 已作为一条 user 消息落盘）。此后追加的 user
 *   消息是纯尾部内容，前缀缓存逐字节不变（§20.3）。另有一个安全边界：loop 走到自然停止点
 *   （本 turn 无 tool_calls，不存在待配对调用）时也 drain 剩余 steering —— 此时尾部追加同样
 *   安全，且保证「队列为空」才能真正停止（不丢中途改道指令）。
 * - follow-up：只在自然停止点（本 turn 无 tool_calls）drain；非空则 loop 不结束、继续下一
 *   turn（等价于用户看到最终回复后又发了一条新消息）。
 *
 * 两个队列互不影响：drainSteering 不触碰 follow-up，反之亦然。steering 绝不在 assistant
 * tool_calls 与其 tool_result 之间 drain（缓存不变量）。
 */
export class PendingMessageQueue {
  private steeringQueue: ChatMessage[] = [];
  private followUpQueue: ChatMessage[] = [];

  /** 入队一条中途 steering 消息（下一次安全模型请求边界 drain）。 */
  steer(message: ChatMessage): void {
    this.steeringQueue.push(message);
  }

  /** 入队一条 follow-up 消息（自然停止点 drain；非空则继续跑）。 */
  followUp(message: ChatMessage): void {
    this.followUpQueue.push(message);
  }

  /** 取走全部待发 steering（FIFO；队列清空）。 */
  drainSteering(): ChatMessage[] {
    return this.steeringQueue.splice(0);
  }

  /** 取走全部待发 follow-up（FIFO；队列清空）。 */
  drainFollowUp(): ChatMessage[] {
    return this.followUpQueue.splice(0);
  }

  /** 两个队列都为空（run 可真正结束的判据之一）。 */
  get isEmpty(): boolean {
    return this.steeringQueue.length === 0 && this.followUpQueue.length === 0;
  }

  /** 待发 steering 条数（观测用）。 */
  get steeringCount(): number {
    return this.steeringQueue.length;
  }

  /** 待发 follow-up 条数（观测用）。 */
  get followUpCount(): number {
    return this.followUpQueue.length;
  }
}

// ---- doom-loop 守卫 ----

/** 默认阈值：同一批工具调用连续出现 ≥4 个 turn 判定为 doom-loop。 */
export const DEFAULT_DOOM_THRESHOLD = 4;

/** 签名输入：一批工具调用（agent loop 的 tool_call 投影；name + args）。 */
export interface SignatureCall {
  name: string;
  args: unknown;
}

/** 一次观测结果。 */
export interface DoomLoopObservation {
  /** 本批是否触发 doom-loop（同一签名连续次数达到阈值）。 */
  doom: boolean;
  /** 当前连续相同批次数（不同批次重置为 1；空批次重置为 0）。 */
  streak: number;
  /** 本批签名（空批次缺省）。 */
  signature?: string;
}

// 稳定序列化：对象键排序、数组保序、undefined/null 归一为 null —— 同一语义入参
// （键序不同）恒得同一签名，避免误判「不同批次」而漏掉真 doom。
function stableJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (Array.isArray(value)) return "[" + value.map(stableJson).join(",") + "]";
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    return (
      "{" +
      Object.keys(record)
        .sort()
        .map((key) => JSON.stringify(key) + ":" + stableJson(record[key]))
        .join(",") +
      "}"
    );
  }
  return JSON.stringify(value) ?? "null";
}

// 批次签名：逐调用 "name:stable(args)"，以 "|" 连接（批内调用序即模型序，保序）。
function batchSignature(calls: readonly SignatureCall[]): string {
  return calls.map((call) => call.name + ":" + stableJson(call.args)).join("|");
}

/**
 * 连续相同工具批守卫（纯函数式状态机，可单测）。
 *
 * observe(calls) 比较「本批签名」与上一次签名：相同 → 连续计数 +1；不同（或 reset 后）
 * → 计数重置为 1。计数达到阈值即 doom=true（agent loop 据此优雅停止，不再发下一次请求）。
 * 空批次（本 turn 无 tool_calls，模型已自然收束）→ reset，返回 streak=0。
 */
export class DoomLoopGuard {
  private readonly threshold: number;
  private lastSignature: string | null = null;
  private streakCount = 0;

  constructor(threshold: number = DEFAULT_DOOM_THRESHOLD) {
    this.threshold =
      Number.isInteger(threshold) && threshold >= 1 ? threshold : DEFAULT_DOOM_THRESHOLD;
  }

  /** 当前连续相同批次数。 */
  get streak(): number {
    return this.streakCount;
  }

  /** 观测一批工具调用（agent loop 在每个完成工具批后调用）。 */
  observe(calls: readonly SignatureCall[]): DoomLoopObservation {
    if (calls.length === 0) {
      this.reset();
      return { doom: false, streak: 0 };
    }
    const signature = batchSignature(calls);
    if (signature === this.lastSignature) {
      this.streakCount++;
    } else {
      this.lastSignature = signature;
      this.streakCount = 1;
    }
    return { doom: this.streakCount >= this.threshold, streak: this.streakCount, signature };
  }

  /** 重置连续计数（不同批次 / 无工具 turn / doom 处理后）。 */
  reset(): void {
    this.lastSignature = null;
    this.streakCount = 0;
  }
}

// ---- 每 run 取消作用域 ----

/**
 * 每 run 一个的取消作用域：包住引擎 AbortController，并挂两份业务状态——
 * 待发消息队列（steering / follow-up）与内部 abort 回调（可解绑）。
 *
 * 引擎 AbortSignal 的 addEventListener 只能注册、不可解绑（C ABI 契约），故内部回调
 * 不直接注册到 signal：signal 上只挂**一个**作用域级监听器，把事件转发到可增删的
 * handler 集合（流取消句柄随 retry 反复注册/解绑也不累积）。
 */
export class RunScope {
  readonly controller: AbortController;
  readonly pending = new PendingMessageQueue();
  private readonly handlers = new Set<() => void>();
  private abortedFlag = false;

  constructor(controller?: AbortController) {
    this.controller = controller ?? createAbortController();
    // 先置位再派发（引擎 side 已保证）；回调异常互不影响。
    this.controller.signal.addEventListener("abort", () => {
      this.abortedFlag = true;
      const pending = [...this.handlers];
      this.handlers.clear();
      for (const handler of pending) {
        try {
          handler();
        } catch {
          // 取消回调属于清理面：单回调失败不得阻断其余回调。
        }
      }
    });
  }

  /** 本 run 的取消信号（交给 stream / tools / hooks）。 */
  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** 是否已取消（signal 置位或作用域已派发）。 */
  get aborted(): boolean {
    return this.abortedFlag || this.controller.signal.aborted;
  }

  /** 取消本 run（幂等；监听器只派发一次）。 */
  abort(): void {
    this.controller.abort();
  }

  /**
   * 注册 abort 回调（返回解绑函数；已取消时立即同步调用一次）。
   * 用于把「取消」映射到本 run 的在途操作（如取消 LLM 流传输）。
   */
  onAbort(handler: () => void): () => void {
    if (this.aborted) {
      try {
        handler();
      } catch {
        // 同上：清理面异常不外溢。
      }
      return () => {};
    }
    let active = true;
    const wrapped = (): void => {
      if (!active) return;
      active = false;
      this.handlers.delete(wrapped);
      handler();
    };
    this.handlers.add(wrapped);
    return () => {
      active = false;
      this.handlers.delete(wrapped);
    };
  }
}

/** 创建新的 run 取消作用域（每 run 一个；可注入现成 controller 供测试）。 */
export function createRunScope(controller?: AbortController): RunScope {
  return new RunScope(controller);
}

// 当前 run 的作用域（模块级单例；agent main 进入时设置、退出时清空）。
// 扩展/探针经 currentRunScope() 拿到队列与信号（取消可达）。
let activeScope: RunScope | undefined;

/** 设置当前 run 作用域（agent loop 生命周期内；undefined = 清空）。 */
export function setCurrentRunScope(scope: RunScope | undefined): void {
  activeScope = scope;
}

/** 当前 run 作用域（run 外 → undefined）。 */
export function currentRunScope(): RunScope | undefined {
  return activeScope;
}

/** 当前 run 的 AbortController（扩展注册的 hook 里可 abort() 取消本 run）。 */
export function currentRunController(): AbortController | undefined {
  return activeScope?.controller;
}

/** 当前 run 的 AbortSignal（转发给自建可取消操作）。 */
export function currentRunSignal(): AbortSignal | undefined {
  return activeScope?.signal;
}
