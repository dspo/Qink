// Agent 控制流原语（M13-b）：每 run 取消作用域 / steering + follow-up 待发队列 /
// doom-loop 重复调用守卫。纯 TS 子strate（只依赖 engine:runtime 的 AbortController 与
// ./session 的消息类型），可独立单测。
//
// 缓存不变量（architecture.md §20.3）：steering / follow-up 消息只**追加到消息流尾部**，
// 且 steering 只在「完整工具批的结果已落盘之后」的模型请求边界 drain —— 绝不插在
// assistant tool_calls 与其 tool_result 之间。无 steering 的正常 turn 请求体逐字节不变。
import { createAbortController } from "engine:runtime";
import type { AbortController, AbortSignal } from "engine:runtime";
import type { ChatMessage, ContentBlock } from "./session.js";

// ---- steering / follow-up 待发队列 ----

// content → 观测文本（待发消息恒为 string；块数组兜底单行 JSON，观测面绝不抛）。
function contentText(content: string | ContentBlock[]): string {
  if (typeof content === "string") return content;
  try {
    return JSON.stringify(content) ?? "";
  } catch {
    return "";
  }
}

/** 发送三模式（sendWithMode 契约）：interrupt 打断 / steer 引导 / queue 排队。 */
export type SendMode = "interrupt" | "steer" | "queue";

/** 待发条目可携的发送模式（interrupt 不入队——abort 即清，队列里只有 steer/queue）。 */
export type QueuedSendMode = "steer" | "queue";

/** 待发条目观测面（P3-H queue 面板：id/泳道/文本/发送模式；drain 序 = 展示序）。 */
export interface QueuedEntry {
  /** 队列内稳定 id（queue_edit / queue_remove / queue_set_mode 的定位键；"q"+单调序号）。 */
  id: string;
  /** 泳道：steering（模型请求边界 drain）在前，follow_up（自然停止点 drain）在后。 */
  lane: "steering" | "follow_up";
  /** 消息文本（ChatMessage.content 投影；待发消息恒为文本，块数组兜底序列化）。 */
  text: string;
  /** 发送模式（queue_set_mode 可改；与 lane 联动迁移——steer→steering 队列、queue→follow_up 队列）。 */
  mode: QueuedSendMode;
}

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
  // 队列内稳定 id（P3-H queue 面板定位键）：入队时分配、随条目同生命周期；
  // drain 即随消息一起丢弃（id 不跨 drain 存活，队列面板据此清空）。
  private readonly steeringIds: string[] = [];
  private readonly followUpIds: string[] = [];
  // 发送模式（sendWithMode 三模式面）：与消息/id 同位对齐；queue_set_mode 改写，
  // steering↔follow_up 迁移复用双队列实例（同位三数组整体搬移，不新造结构）。
  private readonly steeringModes: QueuedSendMode[] = [];
  private readonly followUpModes: QueuedSendMode[] = [];
  private seq = 0;

  /** 入队一条中途 steering 消息（下一次安全模型请求边界 drain；mode 缺省 steer——既有调用零变化）。 */
  steer(message: ChatMessage, mode: QueuedSendMode = "steer"): void {
    this.steeringQueue.push(message);
    this.steeringIds.push("q" + ++this.seq);
    this.steeringModes.push(mode);
  }

  /** 入队一条 follow-up 消息（自然停止点 drain；非空则继续跑；mode 缺省 queue——既有调用零变化）。 */
  followUp(message: ChatMessage, mode: QueuedSendMode = "queue"): void {
    this.followUpQueue.push(message);
    this.followUpIds.push("q" + ++this.seq);
    this.followUpModes.push(mode);
  }

  /** 取走全部待发 steering（FIFO；队列清空）。 */
  drainSteering(): ChatMessage[] {
    this.steeringIds.length = 0;
    this.steeringModes.length = 0;
    return this.steeringQueue.splice(0);
  }

  /** 取走全部待发 follow-up（FIFO；队列清空）。 */
  drainFollowUp(): ChatMessage[] {
    this.followUpIds.length = 0;
    this.followUpModes.length = 0;
    return this.followUpQueue.splice(0);
  }

  /**
   * 待发快照（P3-H queue 面板）：steering 在前、follow-up 在后，各自 FIFO——
   * 与 drain 次序同构（steering 在下一次模型请求边界先走，follow-up 在自然停止点）。
   */
  listQueued(): QueuedEntry[] {
    const out: QueuedEntry[] = [];
    for (let i = 0; i < this.steeringQueue.length; i++) {
      out.push({
        id: this.steeringIds[i],
        lane: "steering",
        text: contentText(this.steeringQueue[i].content),
        mode: this.steeringModes[i],
      });
    }
    for (let i = 0; i < this.followUpQueue.length; i++) {
      out.push({
        id: this.followUpIds[i],
        lane: "follow_up",
        text: contentText(this.followUpQueue[i].content),
        mode: this.followUpModes[i],
      });
    }
    return out;
  }

  /** 按 id 改写待发文本（P3-H queue_edit；命中改写返回 true，未命中 false）。 */
  editQueued(id: string, text: string): boolean {
    const si = this.steeringIds.indexOf(id);
    if (si >= 0) {
      this.steeringQueue[si] = { role: this.steeringQueue[si].role, content: text };
      return true;
    }
    const fi = this.followUpIds.indexOf(id);
    if (fi >= 0) {
      this.followUpQueue[fi] = { role: this.followUpQueue[fi].role, content: text };
      return true;
    }
    return false;
  }

  /** 按 id 摘除一条待发消息（P3-H queue_remove；命中摘除返回 true，未命中 false）。 */
  removeQueued(id: string): boolean {
    const si = this.steeringIds.indexOf(id);
    if (si >= 0) {
      this.steeringIds.splice(si, 1);
      this.steeringModes.splice(si, 1);
      this.steeringQueue.splice(si, 1);
      return true;
    }
    const fi = this.followUpIds.indexOf(id);
    if (fi >= 0) {
      this.followUpIds.splice(fi, 1);
      this.followUpModes.splice(fi, 1);
      this.followUpQueue.splice(fi, 1);
      return true;
    }
    return false;
  }

  /**
   * 按 id 改写发送模式（sendWithMode 面 queue_set_mode；命中返回 true，未命中 false）。
   * steering↔follow_up 迁移复用双队列实例：消息/id/mode 三数组整体搬移到目标队列尾
   *（FIFO 语义不变——迁移条目按操作时刻重新排队，不插队）；同泳道仅改写 mode。
   */
  setQueuedMode(id: string, mode: QueuedSendMode): boolean {
    const move = (
      fromQ: ChatMessage[],
      fromIds: string[],
      fromModes: QueuedSendMode[],
      toQ: ChatMessage[],
      toIds: string[],
      toModes: QueuedSendMode[],
      at: number,
    ): void => {
      toQ.push(fromQ[at]);
      toIds.push(fromIds[at]);
      toModes.push(mode);
      fromQ.splice(at, 1);
      fromIds.splice(at, 1);
      fromModes.splice(at, 1);
    };
    const si = this.steeringIds.indexOf(id);
    if (si >= 0) {
      if (mode === "steer") {
        this.steeringModes[si] = "steer"; // 同泳道：仅归一 mode
      } else {
        move(
          this.steeringQueue,
          this.steeringIds,
          this.steeringModes,
          this.followUpQueue,
          this.followUpIds,
          this.followUpModes,
          si,
        );
      }
      return true;
    }
    const fi = this.followUpIds.indexOf(id);
    if (fi >= 0) {
      if (mode === "queue") {
        this.followUpModes[fi] = "queue"; // 同泳道：仅归一 mode
      } else {
        move(
          this.followUpQueue,
          this.followUpIds,
          this.followUpModes,
          this.steeringQueue,
          this.steeringIds,
          this.steeringModes,
          fi,
        );
      }
      return true;
    }
    return false;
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

// ---- 审批 gate（P3a，方案 §3.3 G6）----

/**
 * 工具执行的交互式审批通道。默认 `sandbox` 模式（围栏内自动放行）零行为变化；
 * `ask` 模式下每次（未被会话记忆放行的）工具执行前发
 * `control_request{kind:"permission", id, tool, summary}` 经 emit/sink → UI 审批卡，
 * 并 await 宿主 `PostCommand{cmd:"approve", id, decision}` 的决策 promise：
 *   - allow：放行本次（一次性，不记忆）；
 *   - allow_session：放行并加入会话级记忆（同工具后续调用免问）；
 *   - deny：拒绝（工具结果按 error 分类收敛）。
 *
 * 生命周期：一个交互式会话 = 一个入口实例 = 一个 worker 模块 realm，实例字段
 * 即会话级状态（allow_session 记忆跨 run/turn 存活）；pending promise 只挂本实例，
 * run abort 时由 signal 立即结算（aborted 错误面），不留悬挂。
 */
export type ApprovalMode = "sandbox" | "ask";

/** 宿主审批决策（approve 命令 decision 字段；未知值按 deny 收敛）。 */
export type ApprovalDecision = "allow" | "deny" | "allow_session";

/** request() 的结算面：deny = 用户拒绝；aborted = 等待期间 run 被取消。 */
export type ApprovalOutcome = "allow" | "deny" | "aborted";

/** 控制请求事件面（emit 载荷；kind 固定 "permission"，冻结契约 event 面不改签名）。 */
export interface PermissionRequest {
  kind: "permission";
  id: string;
  tool: string;
  /** 输入摘要（单行有界 JSON，审批卡展示用）。 */
  summary: string;
}

/** 摘要上限（字符）：审批卡单行可读，超长截断。 */
const APPROVAL_SUMMARY_MAX = 160;

// 输入摘要：JSON 单行化 + 有界截断（undefined → "{}"；异常 → 占位，绝不抛）。
function summarizeArgs(args: unknown): string {
  let text: string;
  try {
    text = JSON.stringify(args ?? {}) ?? "{}";
  } catch {
    text = "{}";
  }
  if (text.length > APPROVAL_SUMMARY_MAX) text = text.slice(0, APPROVAL_SUMMARY_MAX) + "…";
  return text;
}

export class ApprovalGate {
  private mode: ApprovalMode = "sandbox";
  // 访问模式二档（full=围栏关）：full 时审批自动放行——宿主已把工作区围栏全开，
  // 逐次审批卡与「围栏内才放行」的前提不再成立，gate 侧同步免打扰（approvalMode
  // 单独保留：切回 sandbox 时恢复原审批节奏，allow_session 记忆跨切换存活）。
  private accessFull = false;
  private readonly sessionAllowed = new Set<string>();
  private readonly pending = new Map<string, (decision: ApprovalDecision) => void>();
  private seq = 0;

  /** emit 注入（engine:runtime 的 emit；测试可注入收集器）。 */
  constructor(private readonly emitFn: (type: string, payload?: unknown) => void) {}

  /** 当前审批模式（sandbox 自动放行 / ask 交互审批）。 */
  get approvalMode(): ApprovalMode {
    return this.mode;
  }

  /** 切换审批模式（入口启动时定版；运行期可再设，测试用）。 */
  setMode(mode: ApprovalMode): void {
    this.mode = mode === "ask" ? "ask" : "sandbox";
  }

  /** 当前是否访问模式 full（true = 审批自动放行）。 */
  get accessIsFull(): boolean {
    return this.accessFull;
  }

  /** 访问模式切换（set_access 命令接线；入口启动时按 cfg.access 定初值）。 */
  setAccessFull(full: boolean): void {
    this.accessFull = full;
  }

  /** 该工具是否已被会话级记忆放行（allow_session 二次免问）。 */
  isSessionAllowed(tool: string): boolean {
    return this.sessionAllowed.has(tool);
  }

  /** 待决策请求数（测试/观测用）。 */
  get pendingCount(): number {
    return this.pending.size;
  }

  /**
   * 工具执行前询问（dispatch 在 execute 段前调用；sandbox/会话记忆直放行）。
   * signal 已取消或等待期间取消 → "aborted"（调用方收敛 aborted 错误面）。
   */
  async request(
    tool: string,
    args: unknown,
    opts?: { id?: string; signal?: AbortSignal },
  ): Promise<ApprovalOutcome> {
    if (this.accessFull) return "allow"; // 访问模式 full：围栏已关，审批自动放行
    if (this.mode !== "ask") return "allow"; // 默认模式：围栏内自动放行（零行为变化）
    if (this.sessionAllowed.has(tool)) return "allow"; // 本会话始终允许：二次免问
    if (opts?.signal?.aborted === true) return "aborted";

    const id = opts?.id !== undefined && opts.id !== "" ? opts.id : "approval:" + ++this.seq;
    const payload: PermissionRequest = {
      kind: "permission",
      id,
      tool,
      summary: summarizeArgs(args),
    };
    // 事件面冻结契约（不改签名，payload 带 kind）：sink → UI 审批卡。
    this.emitFn("control_request", payload);

    const result = await new Promise<{ decision: ApprovalDecision; aborted: boolean }>(
      (resolve) => {
        // 决策与取消的竞态：先到者结算并置 active=false，后到者 no-op
        //（引擎 AbortSignal 监听不可解绑——C ABI 契约，同 RunScope.onAbort 模式）。
        let active = true;
        const settle = (decision: ApprovalDecision, aborted = false): void => {
          if (!active) return;
          active = false;
          this.pending.delete(id);
          resolve({ decision, aborted });
        };
        this.pending.set(id, (decision) => settle(decision));
        if (opts?.signal !== undefined) {
          opts.signal.addEventListener("abort", () => settle("deny", true));
        }
      },
    );
    // 等待期间取消 → aborted（调用方收敛 aborted 错误面，与取消语义同形，不冒充用户拒绝）。
    if (result.aborted) return "aborted";
    if (result.decision === "allow_session") {
      this.sessionAllowed.add(tool);
      return "allow";
    }
    return result.decision === "allow" ? "allow" : "deny";
  }

  /**
   * 宿主 approve 命令入口（dispatch.ts routes 接线；worker 线程串行到达）。
   * 命中待决请求 → 结算并返回 true；未命中（id 不存在/已结算/未知 decision）→ false，
   * 不静默吞没宿主误投（dispatcher 以 unknown_request 应答）。
   */
  resolve(id: string, decision: string): boolean {
    const settle = this.pending.get(id);
    if (settle === undefined) return false;
    if (decision !== "allow" && decision !== "deny" && decision !== "allow_session") return false;
    settle(decision);
    return true;
  }
}

/** 创建审批 gate（每交互会话一个；emit 注入便于测试收集）。 */
export function createApprovalGate(
  emitFn: (type: string, payload?: unknown) => void,
): ApprovalGate {
  return new ApprovalGate(emitFn);
}

// 活动审批 gate（模块级，同 currentRunScope 惯例）：agent 入口启动时设置；
// tools.dispatch 的 execute 段前经 requestToolApproval 询问（无 gate → 放行，
// 保证未接线的调用方/单测零行为变化）。
let activeGate: ApprovalGate | undefined;

/** 设置活动审批 gate（入口生命周期内；undefined = 清空）。 */
export function setCurrentApprovalGate(gate: ApprovalGate | undefined): void {
  activeGate = gate;
}

/** 活动审批 gate（入口外 → undefined）。 */
export function currentApprovalGate(): ApprovalGate | undefined {
  return activeGate;
}

/** 工具执行前审批询问（便捷面：无活动 gate 或 sandbox 模式恒 "allow"）。 */
export async function requestToolApproval(
  tool: string,
  args: unknown,
  opts?: { id?: string; signal?: AbortSignal },
): Promise<ApprovalOutcome> {
  const gate = activeGate;
  if (gate === undefined) return "allow";
  return gate.request(tool, args, opts);
}
