// 批次调度器（M3-b2，移植自本团队自有仓库的 DAG 调度 + FileMutationQueue 设计）。
// 一个 turn 的 tool_calls 不再逐个串行：runBatch 按调度 hints 建 DAG（Kahn 式依赖跟踪），
// 无冲突的调用并发（有界滚动池），冲突的按发射序串行，结果恒按模型调用序返回。
//
// 冲突规则：
//   1. Sequential 工具（execution_mode:"sequential"，如 Bash）与批内一切调用冲突（屏障）；
//   2. 双 read-only：无冲突（读-读可交换）；
//   3. 其余（至少一方变异）：共享 extractPaths 路径才冲突；路径未声明 = wildcard
//      （与一切变异调用冲突，保守）。边只沿发射序 i<j 建立 → 天然无环，不 degenerate。
//
// 依赖解除即就绪，就绪且池有空位即开跑（滚动池 maxParallel，非分层 barrier——
// 后者等整层跑完才进下一层，本实现事件驱动更紧）。每次调用经 tools.dispatch 执行
// （hook 拦截面不变）；dispatch 错误面自收敛，runBatch 永不向 agent loop 泄漏异常。
//
// per-file mutation lock（FileMutationQueue）：按路径的异步互斥（promise 链 FIFO），
// 使同路径 Write/Edit 跨批次也原子串行——变异工具在 dispatch 的 execute 段取锁
//（tools.ts executeLocked），是 DAG（仅批内）之外的跨批次正确性兜底。
//
// M13-b 取消：opts.signal 原样转发到每次 dispatch → tool.execute；abort 后不再启动新调用
//（未启动者以 {output:"aborted",isError:true} 结算），在途调用等待其响应 signal 后自然
// 收敛——批次恒 resolve，结果与 calls 同序，agent loop 仍能落完整的 tool_result 消息。
import { getTool, dispatch } from "./tools.js";
import type { ToolResult } from "./tools.js";
import { absolute_path } from "engine:fs";
import type { AbortSignal } from "engine:runtime";

// ---- 调度元数据 ----

/** 一批中的一个工具调用（agent loop 的 tool_call 投影）。 */
export interface BatchCall {
  id: string;
  name: string;
  args: unknown;
}

/** 提取路径的 hint 异常时按 wildcard 处理（DAG 保守冲突 + 全局伪路径锁）。 */
const WILDCARD_LOCK_KEY = "*";

/** 单个调度的冲突元数据。 */
interface CallMeta {
  /** hint isReadOnly（缺省 false：未声明的按变异保守处理）。 */
  isReadOnly: boolean;
  /** execution_mode:"sequential"（如 Bash）——与批内一切调用冲突。 */
  conflictsWithAll: boolean;
  /** extractPaths 归一后的绝对路径；空 = 未知（wildcard）。 */
  paths: string[];
}

/** 从注册表 hints 投影单调用元数据（未注册工具全保守默认）。 */
function callMeta(call: BatchCall): CallMeta {
  const tool = getTool(call.name);
  const isReadOnly = tool !== null && tool.isReadOnly === true;
  const conflictsWithAll = tool !== null && tool.executionMode === "sequential";
  const paths: string[] = [];
  if (tool !== null && typeof tool.extractPaths === "function") {
    try {
      const raw = tool.extractPaths(call.args === undefined ? {} : call.args);
      if (Array.isArray(raw)) {
        for (const p of raw) {
          if (typeof p === "string" && p !== "") paths.push(absolute_path(p));
        }
      }
    } catch {
      return { isReadOnly, conflictsWithAll, paths: [] }; // hint 异常 → wildcard 保守
    }
  }
  return { isReadOnly, conflictsWithAll, paths };
}

/** 路径集合相交（exact match， 同款保守：无归一前缀/包含匹配；空 = wildcard）。 */
function pathsOverlap(a: string[], b: string[]): boolean {
  if (a.length === 0 || b.length === 0) return true; // wildcard
  return a.some((pa) => b.some((pb) => pa === pb));
}

/** 发射序 i 是否必须先于 j 完成（规则见文件头；边只沿 i<j 建 → DAG 无环由构造保证）。 */
function shouldDepend(a: CallMeta, b: CallMeta): boolean {
  if (a.conflictsWithAll || b.conflictsWithAll) return true;
  if (a.isReadOnly && b.isReadOnly) return false;
  return pathsOverlap(a.paths, b.paths);
}

// ---- per-file mutation lock（FileMutationQueue 的异步移植）----

/**
 * 按路径的异步互斥队列：同一文件的变异跨批次原子串行，不同文件互不阻塞。
 * 每路径一个 promise 尾链（gate 注册即占位，await 前尾 → FIFO 公平）；
 * release 幂等清尾（Map 不留死条目——无泄漏）。
 */
export class FileMutationQueue {
  private tails = new Map<string, Promise<void>>();

  /** 取 path 的排他锁；返回一次性 release（resolve 自己的 gate + 摘尾）。 */
  async acquire(path: string): Promise<() => void> {
    const prev = this.tails.get(path);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = () => resolve();
    });
    this.tails.set(path, gate); // 先占位后等待 → 后来者排在本 gate 之后（FIFO）
    if (prev !== undefined) await prev;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (this.tails.get(path) === gate) this.tails.delete(path);
      release();
    };
  }
}

// harness 级单例：变异工具的 execute 段经它取锁（tools.dispatch → executeLocked）。
export const mutationQueue = new FileMutationQueue();

// ---- 有界滚动池 DAG 执行 ----

/** 默认并发上限（滚动池容量）。 */
export const DEFAULT_MAX_PARALLEL = 8;

export interface BatchCallbacks {
  /** 某调用实际开跑时（依赖全解除、已占池位）同步回调——agent loop 借此发 per-call 事件。 */
  onCallStart?: (call: BatchCall) => void;
  /** 某调用跑完（dispatch 终态）时同步回调。 */
  onCallEnd?: (call: BatchCall, result: ToolResult) => void;
}

export interface BatchOptions extends BatchCallbacks {
  /** 滚动池并发上限（默认 DEFAULT_MAX_PARALLEL）。 */
  maxParallel?: number;
  /** observability：批内全部 tool.execute span 的显式父 span（agent turn）；
   *  缺省由 dispatch 取当前活动 span（隐式嵌套）。 */
  spanParentId?: string;
  /**
   * run 取消信号（M13-b）：转发给每个 dispatch → tool.execute（支持取消的工具如 Bash
   * 据此中断在途执行）。abort 后**不再启动**尚未开始的调用：它们以
   * {output:"aborted",isError:true} 结算（批次恒收敛、结果与 calls 同序，agent loop 仍能
   * 落一条完整 tool_result 消息保证 tool_use ↔ tool_result 配对）。在途调用等其自然
   * 收敛（工具应自行响应 signal；不响应的工具会让批次晚收尾，但绝不悬挂未结算结果）。
   */
  signal?: AbortSignal;
}

/**
 * 执行一批工具调用，结果数组与 calls 同序（模型序），与完成序无关。
 * 每个调用经 tools.dispatch（校验/hook 拦截/错误收敛全部在框架内）；
 * 回调异常被包含（观察面不得破坏调度）；单调用批次即一次 dispatch（行为逐位不变）。
 */
export async function runBatch(
  calls: BatchCall[],
  opts?: BatchOptions,
): Promise<ToolResult[]> {
  const n = calls.length;
  if (n === 0) return [];
  const maxParallel = opts?.maxParallel === undefined || opts.maxParallel < 1
    ? DEFAULT_MAX_PARALLEL
    : opts.maxParallel;

  const metas = calls.map(callMeta);

  // 依赖边（仅 i<j 方向）：dependents[i] = i 的后继；remaining[j] = j 的未满足前驱数。
  const dependents: number[][] = calls.map(() => []);
  const remaining = new Array<number>(n).fill(0);
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      if (shouldDepend(metas[i], metas[j])) {
        dependents[i].push(j);
        remaining[j]++;
      }
    }
  }

  const results: ToolResult[] = new Array<ToolResult>(n);
  const started = new Array<boolean>(n).fill(false);
  const signal = opts?.signal;
  let running = 0;
  let settled = 0;
  let finish!: () => void;
  const allDone = new Promise<ToolResult[]>((resolve) => {
    finish = () => resolve(results);
  });

  // 开跑调用 i：dispatch 全程收敛（永不 reject）；观察回调异常包含。
  const start = (i: number): void => {
    started[i] = true;
    running++;
    const call = calls[i];
    void (async (): Promise<ToolResult> => {
      try {
        if (opts?.onCallStart) opts.onCallStart(call);
        // callId 下传（P3a）：审批待决请求 id 与工具行同源（UI 审批卡按 rowId 配对）。
        const result = await dispatch(call.name, call.args, opts?.spanParentId, signal, call.id);
        if (opts?.onCallEnd) opts.onCallEnd(call, result);
        return result;
      } catch (e) {
        // 回调观察面异常不得影响批次（dispatch 本身不抛；此处纯兜底）。
        return { output: "scheduler: call observation failed: " + e, isError: true };
      }
    })().then((result) => {
      results[i] = result;
      running--;
      settled++;
      for (const j of dependents[i]) remaining[j]--;
      pump();
    });
  };

  // 取消后：未启动的调用全部立即以 aborted 结算（不再触发任何工具副作用）。
  // 仍发 per-call 观察事件（start/end 成对），调用方的事件面不因取消缺环。
  const abortUnstarted = (): void => {
    for (let i = 0; i < n; i++) {
      if (started[i]) continue;
      started[i] = true;
      settled++;
      results[i] = { output: "aborted", isError: true };
      try {
        if (opts?.onCallStart) opts.onCallStart(calls[i]);
        if (opts?.onCallEnd) opts.onCallEnd(calls[i], results[i]);
      } catch {
        // 观察回调异常包含（与正常路径同语义）。
      }
    }
  };

  // 滚动池泵：按发射序补位所有就绪调用；全部结算即解决。
  const pump = (): void => {
    if (signal !== undefined && signal.aborted) abortUnstarted();
    while (running < maxParallel) {
      let next = -1;
      for (let i = 0; i < n; i++) {
        if (!started[i] && remaining[i] === 0) {
          next = i;
          break;
        }
      }
      if (next === -1) break;
      start(next);
    }
    if (settled === n) finish();
  };

  pump();
  return allDone;
}
