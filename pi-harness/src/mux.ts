/**
 * 复用器：路由 + 控制面（docs/pi-harness-protocol.md §4）。
 *
 * 归属靠通道身份，不靠解析负载：每个 runtime 拿到一个绑定会话 id 的输出口
 * （回调闭包），信从哪个口出来就是谁寄的，复用器据此把 `/sessions/<id>` 前缀
 * 写上，绝不裸投（§2.3）。入站按第一个空格切出路由：`/process` 走控制面，
 * `/sessions/<id>` 按会话表分发，无前缀落到 `default`（cwd 取进程工作目录）。
 *
 * 休眠与退出由后端执行（docs/pi-harness-process-model.md §3）：会话在
 * turn 结束后满 45 秒没有新命令就释放 runtime（保留 id 与 cwd 供重新附着）；
 * 没有活着的 runtime 满 60 秒就冲刷并退出。两个时长可用环境变量
 * `STEER_PI_IDLE_MS`、`STEER_PI_EXIT_MS` 覆盖。
 *
 * 进程回收（§3.1 的兜底）：私有内存（RSS）超过 `STEER_PI_RECYCLE_MB`
 * （默认 512 MB）且全部会话都在空闲边界时，先休眠全部会话，再读一次
 * 内存，仍超阈值就退出进程；重启由宿主按下一条命令拉起。
 */

import {
  DEFAULT_SESSION_ID,
  PROCESS_ROUTE,
  SESSION_ROUTE_PREFIX,
  bootProgress,
  frameLine,
  helloResponse,
  parseFrame,
  sessionActivity,
  sessionRoute,
  type ControlRequest,
  type ModelsBootData,
  type OpenControlResponse,
  type ResourcesBootData,
  type RpcResponse,
  type SessionActivity,
  type SessionLiveState,
  type StatusControlResponse,
} from "@steer/pi-contracts";
import { deliverAttachUIResponse } from "./ui-channel";
import { disposeAllBackgroundTasks } from "./bgtasks";
import type { SubagentMirrorSource } from "./subagent-mirror";

/** 每会话 runtime 的最小接口（真实实现见 runtime.ts，测试用假实现） */
export interface SessionRuntime {
  /** 会话 id（客户端铸造） */
  readonly id: string;
  /**
   * 只读镜像通道（`subsession:` 地址）的子代理名册入口。**可选成员**：
   * 只有挂了子代理面的真实会话有它，测试假 runtime 与无子代理面的会话没有，
   * 镜像据此显式失败。这是 `import type` 的类型依赖，不是运行期依赖——
   * 复用器仍然不认识 Pi，也不解释任何 Pi 负载。
   */
  readonly subagentMirror?: SubagentMirrorSource;
  /** 信纸进来：纯 Pi RPC 的 JSON 行 */
  handleLetter(letter: string): void;
  /** 释放底层资源（Pi 会话、事件订阅） */
  dispose(): void | Promise<void>;
  /**
   * 休眠前提：没有 turn 在跑、没有未决界面请求、没有前台 bash（SDK 的
   * `bash` 工具）、没有 live 子代理。后台 bash 任务（bgtasks.ts）**不在**
   * 前提里——会话可以带着在跑的后台任务休眠（那是本能力的目的之一），
   * 与 live 子代理（Q36 计入忙）刻意相反。
   */
  readonly sleepable: boolean;
  /** 终止裁决用的活动状态（控制面 status）：各分量与折叠后的 running */
  status(): SessionActivity;
  /**
   * 容器行活态快照（控制面 activity 通知）：running 只折叠物理在跑的分量，
   * 另带最后一轮失败与最近活动时刻
   */
  liveState(): SessionLiveState;
  /** 心跳：刷新 lastActiveAt（后台子代理长跑无主事件时由复用器低频调用） */
  markActive(): void;
  /** 优雅释放：abort 在途 turn + 级联子代理，宽限内等落定再 dispose */
  gracefulDispose(graceMs: number): Promise<void>;
  /** 页面重载后找回未决的界面请求（如待应答的表单） */
  pendingUIRequests(): unknown[];
  /**
   * 在途一轮已发出的线上事件行（按序、原样），页面重载后由幂等 open 重放，
   * 页面以它加 get_entries 快照重建流式中的消息。一轮不在跑
   * （agent_start 前 / agent_settled 后）或缓存超限放弃时为空
   */
  turnReplayLines(): string[];
}

/**
 * 附着进度上报回调（contracts 的 BootProgressControlMessage 词汇）：runtime 在
 * 模型目录与资源装载两个阶段各调一次（每个会话独立装载，新建与 resume 一样），
 * 复用器盖 elapsedMs 时间戳后以 op:"progress" 发到 /process。
 */
export type BootProgressReporter = (
  phase: "models" | "resources",
  data: ModelsBootData | ResourcesBootData,
) => void;

/** runtime 的创建工厂：复用器不知道 Pi，只认这个接口 */
export type RuntimeFactory = (
  id: string,
  cwd: string,
  out: (line: string) => void,
  /** 附着进度上报：复用器盖时间戳后以 op:"progress" 发到 /process */
  onProgress: BootProgressReporter,
) => Promise<SessionRuntime>;

/**
 * 只读镜像通道的工厂（`subagent-mirror.ts`）：id 带 `:` 的会话不走 runtime
 * 工厂，先问它。返回 `undefined` = 这不是一个镜像地址（复用器按非法会话 id
 * 拒掉）；抛错 = 地址对但子会话不可证（open 回该原因）。镜像不产生装载进度：
 * 它不装配任何东西，没有 models/resources 阶段可播。
 */
export type MirrorFactory = (
  id: string,
  out: (line: string) => void,
  /** 镜像侧的接缝：只能**查询**已活着的会话 runtime，不得创建/附着 */
  ctx: { peek: (id: string) => SessionRuntime | undefined; log: (line: string) => void },
) => SessionRuntime | undefined;

export interface MuxOptions {
  factory: RuntimeFactory;
  /**
   * 只读镜像通道工厂（`subsession:` 一类的带 `:` 地址）。缺省时任何含 `:` 的
   * id 一律按非法会话 id 拒掉——绝不允许它们落到 runtime 工厂去
   * `SessionManager.create`，那会在默认会话根下造出一条不存在的空会话。
   */
  mirror?: MirrorFactory;
  /** 带信封的出站口：run.ts 里经 sidecar-sdk 接 stdout（一次一行，带背压） */
  emit: (framedLine: string) => void;
  log: (line: string) => void;
  /** hello 应答里的 SDK 版本 */
  piVersion: string;
  /** 会话空闲多久后休眠（默认 45 秒） */
  idleSleepMs?: number;
  /** 没有活 runtime 多久后退出（默认 60 秒） */
  exitIdleMs?: number;
  /**
   * 进程回收的内存阈值（MB，默认 512；`<= 0` 视为禁用）。
   * 进程内存超过它、且全部会话都空闲（sleepable 且无未决界面请求）时，
   * 先休眠可休眠的会话，再读一次内存，仍超阈值就退出进程。
   * 重启由宿主负责：下一条命令到达时它会拉起进程。
   */
  recycleMemoryMB?: number;
  /** 内存读数（MB），默认读 RSS；测试与时钟一样可注入 */
  readMemoryMB?: () => number;
  /** 触发进程退出（冲刷由 sidecar-sdk 的 shutdown 做） */
  onQuit?: () => void;
  /** 测试可注入时钟 */
  now?: () => number;
  /** activity 通知的 reconcile 周期（默认 1 秒） */
  activityIntervalMs?: number;
  /** running 时 activity 心跳刷新 lastActiveAt 的间隔（默认 30 秒） */
  activityHeartbeatMs?: number;
}

interface SessionEntry {
  id: string;
  cwd: string;
  /** null = 已休眠，只留 id 与 cwd */
  runtime: SessionRuntime | null;
  /** 最近一次活动（入站命令或出站行）的时刻 */
  lastActivityAt: number;
  /** 正在进行的附着，避免并发重复建 runtime */
  attaching: Promise<SessionRuntime> | null;
  /** 附着完成前到达的信纸 */
  queuedLetters: string[];
  /** 优雅关闭进行中：拒新命令，防 abort 诱导的唤醒在已关闭的会话下复活工作 */
  closing?: boolean;
  /**
   * 最近一次推给宿主的 activity 快照：跨 runtime 休眠保留（失败红点与最近
   * 活动不因释放 runtime 丢失），也是「等值不重发」的比较基准
   */
  lastActivity?: SessionLiveState;
  /** 最近一次 activity 推送的时刻（running 心跳节流的基准） */
  lastActivitySentAt?: number;
  /**
   * 只读镜像表项（`subsession:` 地址）：它是查看器，**不进休眠与回收候选**——
   * 休眠只会让只读页签在子代理长跑时莫名断流，而它本身没有内存代价（事件订阅
   * 加一个惰性的文件读）。释放只由宿主的 `close` 驱动。
   */
  mirror?: boolean;
}

function envNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

function envMs(value: string | undefined, fallback: number): number {
  return envNumber(value, fallback);
}

/**
 * 默认内存读数：RSS 换算成 MB。Bun 提供 `process.memoryUsage.rss()` 快捷
 * 路径（免建完整对象），非 Bun 运行环境退回 `process.memoryUsage().rss`。
 */
function defaultReadMemoryMB(): number {
  const rss =
    typeof process.memoryUsage?.rss === "function"
      ? (process.memoryUsage.rss as () => number)()
      : process.memoryUsage().rss;
  return rss / (1024 * 1024);
}

export class Mux {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly factory: RuntimeFactory;
  private readonly mirror?: MirrorFactory;
  private readonly emit: (framedLine: string) => void;
  private readonly log: (line: string) => void;
  private readonly piVersion: string;
  private readonly idleSleepMs: number;
  private readonly exitIdleMs: number;
  private readonly recycleMemoryMB: number;
  private readonly readMemoryMB: () => number;
  private readonly onQuit?: () => void;
  private readonly now: () => number;
  private readonly activityIntervalMs: number;
  private readonly activityHeartbeatMs: number;
  private lastLiveRuntimeAt: number;
  private quitRequested = false;
  private ticker: ReturnType<typeof setInterval> | null = null;
  private activityTicker: ReturnType<typeof setInterval> | null = null;

  constructor(options: MuxOptions) {
    this.factory = options.factory;
    this.mirror = options.mirror;
    this.emit = options.emit;
    this.log = options.log;
    this.piVersion = options.piVersion;
    this.idleSleepMs = options.idleSleepMs ?? envMs(process.env.STEER_PI_IDLE_MS, 45_000);
    this.exitIdleMs = options.exitIdleMs ?? envMs(process.env.STEER_PI_EXIT_MS, 60_000);
    this.recycleMemoryMB = options.recycleMemoryMB ?? envNumber(process.env.STEER_PI_RECYCLE_MB, 512);
    this.readMemoryMB = options.readMemoryMB ?? defaultReadMemoryMB;
    this.onQuit = options.onQuit;
    this.now = options.now ?? (() => Date.now());
    this.activityIntervalMs = options.activityIntervalMs ?? 1_000;
    this.activityHeartbeatMs = options.activityHeartbeatMs ?? 30_000;
    this.lastLiveRuntimeAt = this.now();
    // 空转计时：一个低频定时器同时盯休眠、回收与退出
    const step = Math.max(50, Math.min(this.idleSleepMs, this.exitIdleMs) / 4);
    this.ticker = setInterval(() => this.tick(), step);
    this.ticker.unref?.();
    // 容器行活态：1s reconcile（事件流很密，推送按快照变化合并），
    // running 时每 30s 心跳一次 lastActiveAt 兼顾后台子代理长跑
    this.activityTicker = setInterval(() => this.tickActivity(), this.activityIntervalMs);
    this.activityTicker.unref?.();
  }

  /** 停掉定时器（测试收尾用） */
  stopTimer(): void {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
    if (this.activityTicker) {
      clearInterval(this.activityTicker);
      this.activityTicker = null;
    }
  }

  /** 入站一行：切信封，按路由分发 */
  handleLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    if (line.length === 0) return;
    const parsed = parseFrame(line);
    if (parsed.kind === "process") {
      this.handleControl(parsed.letter);
      return;
    }
    this.dispatchSession(parsed.sessionId as string, parsed.letter);
  }

  /** EOF / 退出：杀后台任务、等在途的附着落定，再释放全部 runtime */
  async disposeAll(): Promise<void> {
    this.stopTimer();
    // 后台 bash 全杀（SIGTERM → 宽限 1s → SIGKILL，终态同步写索引）与下面的
    // 会话释放**并行**跑：串行加上 1 秒宽限就会顶破宿主关 stdin 后的 2 秒等待
    // 窗口（会话释放的宽限 1500ms 已按窗口定死）。任务不跨进程存活是定案
    // 语义（bgtasks.ts 文件头）；没有任务的进程上这是一次空转。
    const taskKills = disposeAllBackgroundTasks();
    // 在途的附着先等完（否则 runtime 会在释放之后才建出来，漏掉资源）
    for (;;) {
      const attaching = [...this.entries.values()]
        .map((entry) => entry.attaching)
        .filter((job): job is Promise<SessionRuntime> => job !== null);
      if (attaching.length === 0) break;
      await Promise.allSettled(attaching);
    }
    // 优雅释放：abort 在途 turn + 级联子代理、宽限内等落定，会话文件正常收尾
    // （unarchive/重启可续聊）。宽限须落在宿主关 stdin 后的等待窗口内（kQuitWaitMs=2s）
    const jobs: Promise<void>[] = [];
    for (const entry of this.entries.values()) {
      if (entry.runtime) {
        jobs.push(this.disposeRuntime(entry, 1500));
      }
    }
    await Promise.all(jobs);
    await taskKills;
  }

  /** 活着的 runtime 数（休眠条目不算） */
  get liveRuntimeCount(): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.runtime) count += 1;
    }
    return count;
  }

  get entryCount(): number {
    return this.entries.size;
  }

  /** 某会话的未决界面请求（测试断言用） */
  pendingUIRequests(id: string): unknown[] {
    return this.entries.get(id)?.runtime?.pendingUIRequests() ?? [];
  }

  // ── 控制面 /process ────────────────────────────────────────────────

  /**
   * 控制信纸入口（sidecar-sdk 的 onAppControl 接缝，run.ts 接线）。
   * hello 在生产路径由 SDK 拦截编排（内容经回调供自 piVersion）；这里保留
   * hello 分支供 handleLine 直调方（测试）使用，应答词汇单一出口不变。
   */
  handleControl(letter: string): void {
    let request: ControlRequest;
    try {
      request = JSON.parse(letter) as ControlRequest;
    } catch {
      this.log(`[mux] 控制行不是合法 JSON：${letter.slice(0, 200)}`);
      this.emit(frameLine(PROCESS_ROUTE, JSON.stringify({ op: "unknown", ok: false, error: "invalid control json" })));
      return;
    }
    switch (request.op) {
      case "hello":
        this.emit(frameLine(PROCESS_ROUTE, JSON.stringify(helloResponse(this.piVersion))));
        return;
      case "open":
        void this.handleOpen(request.id, request.cwd);
        return;
      case "close":
        void this.handleClose(request.id, request.graceMs ?? 0);
        return;
      case "status":
        this.handleStatus(request.id);
        return;
      default:
        this.log(`[mux] 未知控制操作：${letter.slice(0, 200)}`);
        this.emit(
          frameLine(
            PROCESS_ROUTE,
            JSON.stringify({ op: (request as { op?: string }).op ?? "unknown", ok: false, error: "unknown op" }),
          ),
        );
    }
  }

  /** open：建立或附着。幂等——已活着就不重建，重放在途一轮事件行再重发未决界面请求 */
  private async handleOpen(id: string, cwd: string): Promise<void> {
    const reply = (response: OpenControlResponse) =>
      this.emit(frameLine(PROCESS_ROUTE, JSON.stringify(response)));
    if (!id || !cwd) {
      this.log("[mux] open 缺少 id 或 cwd");
      reply({ op: "open", id, ok: false, error: "open requires id and cwd" });
      return;
    }
    const existing = this.entries.get(id);
    if (existing?.runtime) {
      // 幂等：先按序重放在途一轮的事件行（页面重载后重建流式中的消息，
      // 与 get_entries 快照按 id 去重），再重发未决请求，最后应答 open——
      // 宿主以这条应答为「会话就绪」，重放必须赶在它前面
      for (const line of existing.runtime.turnReplayLines()) {
        this.emit(frameLine(sessionRoute(id), line));
      }
      for (const request of existing.runtime.pendingUIRequests()) {
        this.emit(frameLine(sessionRoute(id), JSON.stringify(request)));
      }
      existing.lastActivityAt = this.now();
      reply({ op: "open", id, ok: true });
      return;
    }
    if (existing) {
      // 已休眠的会话再次 open：以调用方带来的 cwd 更新表项，
      // 之后的命令驱动重新附着才不会用错目录
      existing.cwd = cwd;
    }
    try {
      await this.ensureRuntime(id, cwd);
      // 先应答 open，再放行附着期间排队的信纸：宿主以 open 应答为「会话就绪」
      reply({ op: "open", id, ok: true });
      const entry = this.entries.get(id);
      if (entry) this.flushQueued(entry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[mux] open ${id} 失败：${message}`);
      const entry = this.entries.get(id);
      if (entry) {
        // 每条排队的信纸各回一条失败应答，别让页面的 Promise 挂死
        const queued = entry.queuedLetters.splice(0);
        for (const queuedLetter of queued) {
          this.replySessionFailure(id, queuedLetter, "session attach failed");
        }
      }
      reply({ op: "open", id, ok: false, error: message });
    }
  }

  /**
   * close：释放 runtime，会话文件保留（= 休眠，id 与 cwd 留在表里）。
   * graceMs>0 且会话 busy 时走优雅路径：先置 closing 拒新命令（防 abort 诱导的
   * 唤醒复活工作），abort+级联子代理、宽限内等落定再释放，完成后才应答——
   * 宿主以这条应答为「后事办完」。空闲或 graceMs=0 即立即释放（沿用旧语义）。
   */
  private async handleClose(id: string, graceMs: number): Promise<void> {
    const entry = this.entries.get(id);
    if (entry?.runtime) {
      if (graceMs > 0 && !atIdleBoundary(entry.runtime)) {
        entry.closing = true;
        await this.disposeRuntime(entry, graceMs);
        entry.closing = false;
      } else {
        void this.disposeRuntime(entry);
      }
    }
    this.emit(frameLine(PROCESS_ROUTE, JSON.stringify({ op: "close", id, ok: true })));
  }

  /** status：终止裁决用的活动状态。休眠会话不在跑；未知 id 回失败 */
  private handleStatus(id: string): void {
    const entry = this.entries.get(id);
    let response: StatusControlResponse;
    if (!entry) {
      response = { op: "status", id, ok: false, error: "session not opened" };
    } else if (entry.runtime) {
      response = { op: "status", id, ok: true, ...entry.runtime.status() };
    } else {
      // 已休眠（或正在附着）：没有活着的 runtime，不在跑
      response = {
        op: "status", id, ok: true,
        running: false, turnRunning: false, bashRunning: false, compacting: false,
        pendingUICount: 0, pendingAskCount: 0, subagentRunning: false,
      };
    }
    this.emit(frameLine(PROCESS_ROUTE, JSON.stringify(response)));
  }

  // ── 容器行活态：activity 通知（/process，通知而非应答）────────────

  /**
   * 定时器的一跳：对每个活 runtime 取活态快照，与上次推给宿主的比较，变化即发。
   * running 时每 activityHeartbeatMs 调一次 markActive()，让 lastActiveAt 在
   * 后台子代理长跑（没有主事件）时也保持新鲜；快照因此变化，自然落到下面的推送。
   * 测试用注入时钟直接调它，不等真实定时器。
   */
  tickActivity(): void {
    const now = this.now();
    for (const entry of this.entries.values()) {
      const runtime = entry.runtime;
      if (!runtime) continue;
      if (
        runtime.liveState().running &&
        now - (entry.lastActivitySentAt ?? 0) >= this.activityHeartbeatMs
      ) {
        runtime.markActive();
      }
      this.pushActivity(entry, runtime.liveState(), now);
    }
  }

  /** 快照变化才发（等值不重发）；最后活动时刻/失败状态也随快照走 */
  private pushActivity(entry: SessionEntry, state: SessionLiveState, now: number): void {
    if (entry.lastActivity && sameLiveState(entry.lastActivity, state)) return;
    entry.lastActivity = state;
    entry.lastActivitySentAt = now;
    // state 是快照的优先级折叠（error > waiting > running > ready，contracts
    // 单一出口）：在复用器一处盖戳，真实 runtime、只读镜像与收口快照同盖，
    // 宿主四面直接消费，不各自拼谓词
    this.emit(frameLine(PROCESS_ROUTE, JSON.stringify(sessionActivity(entry.id, state))));
  }

  /** runtime 释放后的收口快照：物理活动全灭，失败与最后活动保留 */
  private finalActivity(entry: SessionEntry, snapshot: SessionLiveState | null): SessionLiveState {
    const base = snapshot ?? entry.lastActivity;
    return {
      running: false,
      turnRunning: false,
      bashRunning: false,
      compacting: false,
      pendingUICount: 0,
      pendingAskCount: 0,
      subagentRunning: false,
      lastTurnFailed: base?.lastTurnFailed ?? false,
      ...(base?.lastErrorMessage !== undefined ? { lastErrorMessage: base.lastErrorMessage } : {}),
      lastActiveAt: base?.lastActiveAt ?? this.now(),
    };
  }

  // ── 会话路由 /sessions/<id> ────────────────────────────────────────

  /** 会话行分发（sidecar-sdk 的 onSessionLine 接缝，run.ts 接线） */
  dispatchSession(id: string, letter: string): void {
    const entry = this.entries.get(id);
    if (entry?.closing) {
      // 优雅关闭进行中：拒新命令，不重新附着（防复活正准备取消的工作）
      this.replySessionFailure(id, letter, "session closing");
      return;
    }
    if (entry?.runtime) {
      entry.lastActivityAt = this.now();
      entry.runtime.handleLetter(letter);
      return;
    }
    if (entry?.attaching) {
      // 附着期间发出的界面请求（项目信任的 confirm）等应答才能继续；应答
      // 必须先直投给登记中的通道，否则 attach 等应答、应答在队列里等
      // attach，互锁。其余信纸照旧排队。
      if (deliverAttachUIResponse(id, letter)) return;
      // 正在重新附着：信纸排队，附着完成后按序处理
      entry.queuedLetters.push(letter);
      return;
    }
    if (entry) {
      // 已休眠：按同一个 id、同一个 cwd 重新附着；信纸先排队，附着完成后按序处理
      const { cwd } = entry;
      entry.queuedLetters.push(letter);
      entry.lastActivityAt = this.now();
      void this.ensureRuntime(id, cwd)
        .then(() => this.flushQueued(entry))
        .catch((error) => {
          this.log(`[mux] 重新附着 ${id} 失败：${String(error)}`);
          const queued = entry.queuedLetters.splice(0);
          for (const queuedLetter of queued) {
            this.replySessionFailure(id, queuedLetter, "session reattach failed");
          }
        });
      return;
    }
    if (id === DEFAULT_SESSION_ID) {
      // 默认会话的 cwd 已知（进程工作目录），允许自动附着：
      // Pi 自带的 RpcClient 不改就能驱动后端
      const created: SessionEntry = {
        id,
        cwd: process.cwd(),
        runtime: null,
        lastActivityAt: this.now(),
        attaching: null,
        queuedLetters: [letter],
      };
      this.entries.set(id, created);
      void this.ensureRuntime(id, created.cwd)
        .then(() => this.flushQueued(created))
        .catch((error) => {
          this.log(`[mux] 默认会话附着失败：${String(error)}`);
          this.entries.delete(id);
          const queued = created.queuedLetters.splice(0);
          for (const queuedLetter of queued) {
            this.replySessionFailure(id, queuedLetter, "session attach failed");
          }
        });
      return;
    }
    // 从未 open 过：复用器不知道 cwd，不自动新建
    this.replySessionFailure(id, letter, "session not opened");
  }

  /** 按 Pi 的应答形状回一条失败（信纸里的 id 原样带回，没有则省略） */
  private replySessionFailure(id: string, letter: string, error: string): void {
    let command = "unknown";
    let commandId: string | undefined;
    try {
      const parsed = JSON.parse(letter) as { type?: string; id?: string };
      if (typeof parsed.type === "string") command = parsed.type;
      if (typeof parsed.id === "string") commandId = parsed.id;
    } catch {
      command = "parse";
    }
    const response: RpcResponse = {
      ...(commandId !== undefined ? { id: commandId } : {}),
      type: "response",
      command,
      success: false,
      error,
    };
    this.emit(frameLine(sessionRoute(id), JSON.stringify(response)));
  }

  private flushQueued(entry: SessionEntry): void {
    const queued = entry.queuedLetters.splice(0);
    for (const letter of queued) {
      if (entry.runtime) entry.runtime.handleLetter(letter);
    }
  }

  // ── runtime 生命周期 ───────────────────────────────────────────────

  private ensureRuntime(id: string, cwd: string): Promise<SessionRuntime> {
    const existing = this.entries.get(id);
    if (existing?.runtime) return Promise.resolve(existing.runtime);
    if (existing?.attaching) return existing.attaching;

    const isNew = !existing;
    const entry: SessionEntry = existing ?? {
      id,
      cwd,
      runtime: null,
      lastActivityAt: this.now(),
      attaching: null,
      queuedLetters: [],
    };
    if (!existing) this.entries.set(id, entry);

    const out = (line: string) => {
      // 归属靠输出口身份：这个闭包绑定 id，出站行在这里加上信封
      entry.lastActivityAt = this.now();
      this.emit(frameLine(sessionRoute(id), line));
    };
    // 附着进度：只发生在真实 attach（活 runtime 命中在上面就短路了），
    // 各阶段行先于本会话的 open 应答出去（同一条 emit，顺序天然成立）
    const attachStartedAt = this.now();
    const onProgress: BootProgressReporter = (phase, data) => {
      this.emit(frameLine(PROCESS_ROUTE, JSON.stringify(bootProgress(id, phase, this.now() - attachStartedAt, data))));
    };
    // 带 `:` 的 id 走只读镜像通道，其余走 runtime 工厂。`:` 是镜像地址的判别前缀
    // (`subsession:<captainId>/<runId>`)，也是普通附着路的硬闸：这种 id 绝不递到
    // factory 去撞 `SessionManager.create`。
    const mirrored = id.includes(":");
    const attaching = (mirrored ? this.attachMirror(id, out) : this.factory(id, cwd, out, onProgress))
      .then((runtime) => {
        entry.runtime = runtime;
        entry.attaching = null;
        // 镜像表项的标记：只在镜像真得建立成功时置位，后面的休眠/回收遍历据此跳过它。
        // 失败路径不置位：全新条目会被当残行清掉，带了排队信纸的条目留在表里等下次
        // open 重走镜像路——两种情形下都不会退回去碰 runtime 工厂。
        if (mirrored) entry.mirror = true;
        entry.lastActivityAt = this.now();
        return runtime;
      })
      .catch((error) => {
        entry.attaching = null;
        if (isNew && !entry.runtime && entry.queuedLetters.length === 0) {
          // 全新条目附着失败：不留残行
          this.entries.delete(id);
        }
        throw error;
      });
    entry.attaching = attaching;
    return attaching;
  }

  /**
   * 只读镜像的附着：把带 `:` 的会话 id 交给注入的镜像工厂。
   *
   * - 工厂返回 `undefined`（不是镜像地址、或根本没接线）或本复用器没接镜像：
   *   按非法会话 id 拒。这条闸门保证 `subsession:` 与其他带 `:` 的 id 都碰不到
   *   `SessionManager.create`。
   * - 工厂抛错：原话上抢，由 `handleOpen` 回 `ok:false` 带原因。
   * - 只查询已活着的 captain（`peek`），绝不为其拉起 runtime：查看一个子代理
   *   不该产生「把主会话连同它的模型/技能/扩展全装一遍」这种代价。
   */
  private attachMirror(id: string, out: (line: string) => void): Promise<SessionRuntime> {
    if (!this.mirror) return Promise.reject(new Error("invalid session id"));
    // 只递「活着」的 runtime：已休眠的 captain 的 entry.runtime 就是 null，这里
    // 顺手把它归一成 undefined——镜像因此只会**查询**captain，绝不会为看一眼
    // 子代理而把 captain 重新唤起（按需启动纪律）。
    const peek = (captainId: string): SessionRuntime | undefined =>
      this.entries.get(captainId)?.runtime ?? undefined;
    try {
      const runtime = this.mirror(id, out, { peek, log: (line: string) => this.log(line) });
      if (!runtime) return Promise.reject(new Error("invalid session id"));
      return Promise.resolve(runtime);
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(String(error)));
    }
  }

  private async disposeRuntime(entry: SessionEntry, graceMs = 0): Promise<void> {
    const runtime = entry.runtime;
    entry.runtime = null;
    if (!runtime) return;
    // 空闲计时的锚点：表变空的时刻（休眠/关闭都经这里）
    if (this.liveRuntimeCount === 0) this.lastLiveRuntimeAt = this.now();
    // 释放前取一次收口快照：活动全灭，最后一轮的失败红点保留给容器行
    const snapshot = runtime.liveState();
    try {
      if (graceMs > 0) await runtime.gracefulDispose(graceMs);
      else await runtime.dispose();
    } catch (error) {
      this.log(`[mux] 释放 ${entry.id} 出错：${String(error)}`);
    }
    this.pushActivity(entry, this.finalActivity(entry, snapshot), this.now());
  }

  // ── 休眠、回收与退出计时 ───────────────────────────────────────────

  /** 定时器的一跳：测试用注入时钟手动调它，避免真实等待 */
  tick(): void {
    const now = this.now();
    for (const entry of this.entries.values()) {
      if (!entry.runtime) continue;
      if (entry.attaching) continue;
      // 镜像表项不进休眠候选（SessionEntry.mirror 的说明）：它是查看器，没有
      // 内存代价，45s 空闲休眠只会把只读页签在子代理长跑时掉断；释放只由宿主
      // 的 `close` 驱动。下面的回收遍历同样跳过它。
      if (entry.mirror) continue;
      if (atIdleBoundary(entry.runtime) && now - entry.lastActivityAt >= this.idleSleepMs) {
        this.log(`[mux] 会话 ${entry.id} 空闲 ${Math.round((now - entry.lastActivityAt) / 1000)}s，休眠`);
        void this.disposeRuntime(entry);
      }
    }
    // ── 进程回收（docs/pi-harness-process-model.md §3.1 的兜底）──
    // 触发条件同时满足：进程内存超过阈值；全部会话都处在空闲边界
    // （sleepable 且无未决界面请求）。任何情况下都不打断在跑的 turn
    // 或待应答的请求——busy 的会话直接跳过整轮回收。
    if (this.recycleMemoryMB > 0 && this.liveRuntimeCount > 0 && !this.quitRequested) {
      const entries = [...this.entries.values()];
      const busy = entries.some(
        (entry) => entry.runtime !== null && !entry.mirror && !atIdleBoundary(entry.runtime),
      );
      if (!busy) {
        const used = this.readMemoryMB();
        if (used > this.recycleMemoryMB) {
          this.log(`[mux] 内存 ${used.toFixed(0)}MB 超过阈值 ${this.recycleMemoryMB}MB 且全部会话空闲，先休眠全部会话`);
          for (const entry of entries) {
            if (entry.runtime && !entry.mirror && atIdleBoundary(entry.runtime)) {
              this.log(`[mux] 回收：休眠会话 ${entry.id}`);
              void this.disposeRuntime(entry);
            }
          }
          // dispose 已发起；同步全量 GC 一次再读，避免把还没回收的堆误判成泄漏
          Bun.gc(true);
          const after = this.readMemoryMB();
          if (after > this.recycleMemoryMB) {
            this.quitRequested = true;
            this.stopTimer();
            this.log(`[mux] 休眠后内存 ${after.toFixed(0)}MB 仍超过 ${this.recycleMemoryMB}MB，退出进程（宿主在下一条命令到达时拉起）`);
            this.onQuit?.();
            return;
          }
        }
      }
    }
    if (this.quitRequested) return;
    if (this.liveRuntimeCount === 0) {
      if (now - this.lastLiveRuntimeAt >= this.exitIdleMs) {
        this.quitRequested = true;
        this.stopTimer();
        this.log("[mux] 会话表已空，冲刷后退出");
        this.onQuit?.();
      }
    } else {
      this.lastLiveRuntimeAt = now;
    }
  }
}

/**
 * 空闲边界：没有 turn 在跑（sleepable）且没有待应答的界面请求。
 * 两个条件都要满足，回收与休眠都不会打断 busy 的会话。子代理运行也
 * 经 runtime 的 sleepable 计入 busy（Q36），这里不必单列。
 */
function atIdleBoundary(runtime: SessionRuntime): boolean {
  return runtime.sleepable && runtime.pendingUIRequests().length === 0;
}

/** 活态快照等值比较（推送去重；字段少，逐项比，不赌 JSON 键序） */
function sameLiveState(a: SessionLiveState, b: SessionLiveState): boolean {
  return (
    a.running === b.running &&
    a.turnRunning === b.turnRunning &&
    a.bashRunning === b.bashRunning &&
    a.compacting === b.compacting &&
    a.pendingUICount === b.pendingUICount &&
    a.pendingAskCount === b.pendingAskCount &&
    a.subagentRunning === b.subagentRunning &&
    a.lastTurnFailed === b.lastTurnFailed &&
    a.lastErrorMessage === b.lastErrorMessage &&
    a.lastActiveAt === b.lastActiveAt
  );
}

/** 路由前缀常量再出口，mux 的测试不必再从 contracts 拿 */
export { SESSION_ROUTE_PREFIX, DEFAULT_SESSION_ID, sessionRoute, frameLine };
