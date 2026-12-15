/**
 * 复用器：频道表 + 状态报告（docs/pi-harness-protocol.md §4）。
 *
 * 归属靠通道身份，不靠解析负载：每个 runtime 拿到一个绑定频道地址的输出口
 * （回调闭包），信从哪个口出来就是谁寄的，复用器据此加上信封（地址 + 空格 +
 * 负载），绝不裸投（§2.3）。入站按第一个空格切帧（@steer/protocol parseFrame）：
 * `/host` 是框架 op（channel.open / channel.close：sidecar-sdk 编排应答，复用器
 * 只提供语义）、控制路由只剩 hello、其余 `<address> <负载>` 按频道表分发；
 * 地址为空的整帧是公共频道（Pi 自带的 RpcClient 不加修改就能驱动后端，cwd
 * 取进程工作目录）。
 *
 * 开关就是频道的开关：`handleHostOp` 由 run.ts 接到 sidecar-sdk 的 channels 回调
 * 上——resolve 即 ok:true，抛错即 ok:false + 错误原话（应答 SDK 写，复用器不
 * 写；resolve 之前写到同一频道上的行先于应答出去）。装载与运行态经 `/host` 的
 * channel.state 报告：attach 各阶段 state loading 带 data.boot；之后每 1s 取活态
 * 快照折叠成 ready / running / waiting / error 带 data.live，变化才发。summary /
 * lastActiveAt 是框架字段（宿主消费），data 对宿主不透明。
 *
 * 休眠与退出由后端执行（docs/pi-harness-process-model.md §3）：会话在
 * turn 结束后满 45 秒没有新命令就释放 runtime（保留地址与 cwd 供重新附着）；
 * 没有活着的 runtime 满 60 秒就冲刷并退出。两个时长可用环境变量
 * `STEER_PI_IDLE_MS`、`STEER_PI_EXIT_MS` 覆盖。
 *
 * 进程回收（§3.1 的兜底）：私有内存（RSS）超过 `STEER_PI_RECYCLE_MB`
 * （默认 512 MB）且全部会话都在空闲边界时，先休眠全部会话，再读一次
 * 内存，仍超阈值就退出进程；重启由宿主按下一条命令拉起。
 */

import {
  DEFAULT_SESSION_ID,
  HOST_ROUTE,
  PROCESS_ROUTE,
  PROTOCOL_VERSION,
  channelStateOp,
  eventOp,
  frameLine,
  parseFrame,
  foldSessionState,
  type BootProgress,
  type ChannelState,
  type ChannelStateOptions,
  type FrameworkEventName,
  type ModelsBootData,
  type ResourcesBootData,
  type RpcResponse,
  type SessionLiveState,
  type SessionState,
} from "@steer/pi-contracts";
import { deliverAttachUIResponse } from "./ui-channel";
import { disposeAllBackgroundTasks } from "./bgtasks";
import { chatCwd as defaultChatCwd } from "./settings";
import type { SubagentMirrorSource } from "./subagent-mirror";

/**
 * 领域事实（设计 §7.2）：一轮 turn 在真实领域跃迁点记录的一次性发生事实
 * （work* 事件来源，不依赖 1s 采样）。镜像/假 runtime 不实现 = 无事实。
 */
export interface RuntimeFact {
  kind: "turnSettled";
  outcome: "completed" | "failed";
  /** failed 时的失败人话（Pi: lastErrorMessage） */
  summary?: string;
}

/** 每会话 runtime 的最小接口（真实实现见 runtime.ts，测试用假实现） */
export interface SessionRuntime {
  /** 会话 id = 频道地址（客户端铸造，也写进会话文件名；公共频道为 DEFAULT_SESSION_ID） */
  readonly id: string;
  /**
   * 只读镜像通道（`<captainId>/<runId>` 地址）的子代理名册入口。**可选成员**：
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
  /**
   * 容器行活态快照（channel.state 的 data.live）：running 只折叠物理在跑的分量，
   * 另带最后一轮失败、最近活动时刻与一句话人话（summary）
   */
  liveState(): SessionLiveState;
  /** 心跳：刷新 lastActiveAt（后台子代理长跑无主事件时由复用器低频调用） */
  markActive(): void;
  /** 优雅释放：abort 在途 turn + 级联子代理，宽限内等落定再 dispose */
  gracefulDispose(graceMs: number): Promise<void>;
  /** 页面重载后找回未决的界面请求（如待应答的表单） */
  pendingUIRequests(): unknown[];
  /**
   * 领域事实队列（work* 事件来源）：取走并清空。**可选成员**——测试假 runtime
   * 与只读镜像不实现 = 无事实。
   */
  drainFacts?(): RuntimeFact[];
  /**
   * 在途一轮已发出的线上事件行（按序、原样），页面重载后由幂等 open 重放，
   * 页面以它加 get_entries 快照重建流式中的消息。一轮不在跑
   * （agent_start 前 / agent_settled 后）或缓存超限放弃时为空
   */
  turnReplayLines(): string[];
}

/**
 * 附着进度上报回调：runtime 在模型目录与资源装载两个阶段各调一次（每个
 * 会话独立装载，新建与 resume 一样），复用器盖 elapsedMs 时间戳后以
 * channel.state（state loading，data.boot）报告。
 */
export type BootProgressReporter = (
  phase: "models" | "resources",
  data: ModelsBootData | ResourcesBootData,
) => void;

/** runtime 的创建工厂：复用器不知道 Pi，只认这个接口 */
export type RuntimeFactory = (
  address: string,
  cwd: string,
  out: (line: string) => void,
  /** 附着进度上报：复用器盖时间戳后以 channel.state 报告 */
  onProgress: BootProgressReporter,
) => Promise<SessionRuntime>;

/**
 * 只读镜像通道的工厂（`subagent-mirror.ts`）：地址含 `/` 的频道不走 runtime
 * 工厂，先问它。返回 `undefined` = 这不是一个镜像地址（复用器按非法地址拒
 * 掉）；抛错 = 地址对但子会话不可证（open 失败带该原因）。镜像不产生装载进度：
 * 它不装配任何东西，没有 models/resources 阶段可播。
 */
export type MirrorFactory = (
  address: string,
  out: (line: string) => void,
  /** 镜像侧的接缝：只能**查询**已活着的会话 runtime，不得创建/附着 */
  ctx: { peek: (address: string) => SessionRuntime | undefined; log: (line: string) => void },
) => SessionRuntime | undefined;

export interface MuxOptions {
  factory: RuntimeFactory;
  /**
   * 只读镜像通道工厂（`<captainId>/<runId>` 一类含 `/` 的地址）。缺省时任何含
   * `/` 的地址一律按非法地址拒掉——绝不允许它们落到 runtime 工厂去
   * `SessionManager.create`，那会在默认会话根下造出一条不存在的空会话。
   */
  mirror?: MirrorFactory;
  /** 带信封的出站口：run.ts 里经 sidecar-sdk 接 stdout（一次一行，带背压） */
  emit: (framedLine: string) => void;
  log: (line: string) => void;
  /** hello 应答里的 SDK 版本（直驱 handleLine 用；生产路径的 hello 由 sidecar-sdk 编排） */
  piVersion: string;
  /**
   * channel.open 不带 cwd（缺省或空串）时的工作目录，缺省 `chatCwd()`
   * （`<状态根>/__chat__`，settings.ts）。宿主对没有容器的会话开频道时不必
   * 自己回退目录。
   */
  chatCwd?: () => string;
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
  /** 活态快照的 reconcile 周期（默认 1 秒） */
  activityIntervalMs?: number;
  /** running 时心跳刷新 lastActiveAt 的间隔（默认 30 秒） */
  activityHeartbeatMs?: number;
}

interface SessionEntry {
  /** 频道地址（表键）。公共频道以 DEFAULT_SESSION_ID 为键，出站回到空地址（envelopeOf） */
  address: string;
  cwd: string;
  /** null = 已休眠，只留地址与 cwd */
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
   * 最近一次推给宿主的活态快照：跨 runtime 休眠保留（失败红点与最近活动不因
   * 释放 runtime 丢失），也是「等值不重发」的比较基准
   */
  lastLive?: SessionLiveState;
  /** 那次推送随行的 boot 载荷（去重比较的另一半） */
  lastLiveBoot?: BootProgress;
  /** 最近一次活态推送的时刻（running 心跳节流的基准） */
  lastLiveSentAt?: number;
  /**
   * 最近一次附着的装载载荷（channel.state 的 data.boot）：跨休眠保留（与
   * lastLive 同款），页面重载 / 后端休眠后装载清单仍在；重新附着时整体换新
   */
  lastBoot?: BootProgress;
  /**
   * 只读镜像表项（含 `/` 的地址）：它是查看器，**不进休眠与回收候选**——
   * 休眠只会让只读页签在子代理长跑时莫名断流，而它本身没有内存代价（事件订阅
   * 加一个惰性的文件读）。释放只由宿主的 `close` 驱动。
   */
  mirror?: boolean;
}

/** 频道 op（/host 的宿主 → sidecar 请求），sidecar-sdk 编排应答，复用器只提供语义 */
export type HostOp = "channel.open" | "channel.close";

function envNumber(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : fallback;
}

/**
 * 公共频道的表键：信封地址为空串的帧落到达 DEFAULT_SESSION_ID 名下的会话
 * （runtime 的会话 id、会话文件名沿用），其余地址原样。
 */
function normalizeAddress(address: string): string {
  return address === "" ? DEFAULT_SESSION_ID : address;
}

/** 出站信封地址：公共频道在线上是空地址（frameLine 给出前导空格），其余原样 */
function envelopeOf(address: string): string {
  return address === DEFAULT_SESSION_ID ? "" : address;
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export class Mux {
  private readonly entries = new Map<string, SessionEntry>();
  private readonly factory: RuntimeFactory;
  private readonly mirror?: MirrorFactory;
  private readonly emit: (framedLine: string) => void;
  private readonly log: (line: string) => void;
  private readonly piVersion: string;
  private readonly chatCwd: () => string;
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
    this.chatCwd = options.chatCwd ?? defaultChatCwd;
    this.idleSleepMs = options.idleSleepMs ?? envNumber(process.env.STEER_PI_IDLE_MS, 45_000);
    this.exitIdleMs = options.exitIdleMs ?? envNumber(process.env.STEER_PI_EXIT_MS, 60_000);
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

  /**
   * 入站一行：切帧后薄分发。生产路径不走这里（sidecar-sdk 自己分帧：hello
   * 编排、/host 编排、数据面交 onChannelMessage → dispatchSession），留作测试
   * 与旧路径直驱。
   */
  handleLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    if (line.length === 0) return;
    const frame = parseFrame(line);
    switch (frame.kind) {
      case "control":
        this.handleControl(frame.payload);
        return;
      case "host": {
        // /host 的应答归 SDK（unknown op / 地址不是字符串 / 回调抛错都是它回）；
        // 直驱路径只认得出 op 的行，认不出的记日志丢弃，不代答
        const request = parseHostOp(frame.payload);
        if (!request) {
          this.log(`[mux] /host 行不是频道 op：${frame.payload.slice(0, 200)}`);
          return;
        }
        void this.handleHostOp(request.op, request.address, request.params).catch((error) => {
          this.log(`[mux] ${request.op}（${request.address}）失败：${error instanceof Error ? error.message : String(error)}`);
        });
        return;
      }
      case "data":
        this.dispatchSession(frame.address, frame.payload);
        return;
    }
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

  /** 某频道的未决界面请求（测试断言用） */
  pendingUIRequests(address: string): unknown[] {
    return this.entries.get(normalizeAddress(address))?.runtime?.pendingUIRequests() ?? [];
  }

  // ── 频道面 /host：channel.open / channel.close ──────────────────────

  /**
   * 频道 op 的应用语义（sidecar-sdk 的 channels 回调，run.ts 接线）。SDK 编排
   * 应答：resolve → ok:true，抛错 → ok:false + 错误原话；resolve 之前写到同一
   * 频道上的行先于应答出去。公共频道（空地址）视同 DEFAULT_SESSION_ID。
   */
  async handleHostOp(op: HostOp, address: string, params: Record<string, unknown> = {}): Promise<void> {
    const target = normalizeAddress(address);
    if (op === "channel.close") return this.close(target, params);
    return this.open(target, params);
  }

  /**
   * open：建立或附着。幂等——已活着就不重建，重放在途一轮事件行再重发未决
   * 界面请求；已休眠的条目以 params.cwd 更新后重新附着；从未 open 过则建。
   * cwd 缺省或空串回退 `chatCwd()`。
   *
   * 附着期间排队的信纸在 resolve **之前**放行（FIFO 不破：同 tick 内新到的
   * 信纸不得插到旧信纸前面），所以它们的应答先于 SDK 的 ok:true 出去——宿主
   * 本就在 ok:true 之前收该频道的行（重放与 loading 同理）。附着失败则给每条
   * 排队信纸回 Pi 形状的失败应答、清掉从未成功过的全新条目，再把原话抛给 SDK。
   */
  private async open(address: string, params: Record<string, unknown>): Promise<void> {
    const cwd = typeof params.cwd === "string" && params.cwd.length > 0 ? params.cwd : this.chatCwd();
    const envelope = envelopeOf(address);
    const existing = this.entries.get(address);
    if (existing?.runtime) {
      // 幂等：先按序重放在途一轮的事件行（页面重载后重建流式中的消息，
      // 与 get_entries 快照按 id 去重），再重发未决请求，最后 resolve 让 SDK
      // 应答 open——宿主以那条应答为「会话就绪」，重放必须赶在它前面
      for (const line of existing.runtime.turnReplayLines()) {
        this.emit(frameLine(envelope, line));
      }
      for (const request of existing.runtime.pendingUIRequests()) {
        this.emit(frameLine(envelope, JSON.stringify(request)));
      }
      existing.lastActivityAt = this.now();
      return;
    }
    if (existing) {
      // 已休眠的会话再次 open：以调用方带来的 cwd 更新表项，
      // 之后的命令驱动重新附着才不会用错目录
      existing.cwd = cwd;
    }
    try {
      await this.ensureRuntime(address, cwd);
      const entry = this.entries.get(address);
      if (entry) this.flushQueued(entry);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`[mux] open ${address} 失败：${message}`);
      const entry = this.entries.get(address);
      if (entry) {
        // 每条排队的信纸各回一条失败应答，别让页面的 Promise 挂死
        const queued = entry.queuedLetters.splice(0);
        for (const queuedLetter of queued) {
          this.replySessionFailure(envelope, queuedLetter, "session attach failed");
        }
        // 从未成功附着过的全新条目不留残行（ensureRuntime 只在没排队信纸时
        // 清，带信纸的留给这里：应答完再清）。休眠过的是另一回事：id 与 cwd
        // 留在表里，下次 open / 命令到达照常重新附着。
        if (!entry.runtime && !entry.attaching && entry.queuedLetters.length === 0 && entry.lastLive === undefined) {
          this.entries.delete(address);
        }
      }
      throw error;
    }
  }

  /**
   * close：释放 runtime，会话文件保留（= 休眠，地址与 cwd 留在表里）。未知
   * 地址也 resolve（幂等）。
   *
   * graceMs>0 且会话 busy 时走优雅路径：先置 closing 拒新命令（防 abort 诱导的
   * 唤醒复活工作），abort+级联子代理、宽限内等落定再释放，完成后才 resolve——
   * 宿主以 SDK 随后的应答为「后事办完」。空闲或 graceMs 缺省/0 即立即释放
   * （沿用旧语义）。
   */
  private async close(address: string, params: Record<string, unknown>): Promise<void> {
    const graceMs = typeof params.graceMs === "number" ? params.graceMs : 0;
    const entry = this.entries.get(address);
    if (entry?.runtime) {
      if (graceMs > 0 && !atIdleBoundary(entry.runtime)) {
        entry.closing = true;
        try {
          await this.disposeRuntime(entry, graceMs);
        } finally {
          entry.closing = false;
        }
      } else {
        void this.disposeRuntime(entry);
      }
    }
  }

  // ── 控制路由 /process：只剩 hello ──────────────────────────────────

  /**
   * 控制信纸入口（直驱 handleLine 用）。hello 在生产路径由 sidecar-sdk 拦截
   * 编排（内容经回调供 piVersion）；这里保留 hello 分支让 handleLine 直调方
   * （测试）拿到同一形状的应答。开/关/状态不再是控制 op：收到只记日志，
   * 不代答（/host 的应答归 SDK）。
   */
  handleControl(letter: string): void {
    let request: unknown;
    try {
      request = JSON.parse(letter);
    } catch {
      request = undefined;
    }
    if (isRecord(request) && request.op === "hello") {
      this.emit(
        frameLine(
          PROCESS_ROUTE,
          JSON.stringify({ op: "hello", ok: true, piVersion: this.piVersion, protocolVersion: PROTOCOL_VERSION }),
        ),
      );
      return;
    }
    this.log(`[mux] 控制路由只剩 hello（开/关/状态走 /host），收到：${letter.slice(0, 200)}`);
  }

  // ── 状态报告 /host channel.state ────────────────────────────────────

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
        now - (entry.lastLiveSentAt ?? 0) >= this.activityHeartbeatMs
      ) {
        runtime.markActive();
      }
      this.pushActivity(entry, runtime.liveState(), now);
      this.drainFacts(entry, runtime);
    }
  }

  /**
   * 快照变化才发（等值不重发）：展示态、人话、最近活动时刻、全部分量与随行的
   * boot 载荷都比。state 是快照的优先级折叠（error > waiting > running > ready，
   * contracts 单一出口）：在复用器一处盖戳，真实 runtime、只读镜像与收口快照
   * 同盖，宿主四面直接消费，不各自拼谓词。
   */
  private pushActivity(entry: SessionEntry, live: SessionLiveState, now: number): void {
    const boot = entry.lastBoot;
    const state = foldSessionState(live);
    const prevState = entry.lastLive ? foldSessionState(entry.lastLive) : undefined;
    if (
      entry.lastLive &&
      prevState === state &&
      sameLiveState(entry.lastLive, live) &&
      sameBoot(entry.lastLiveBoot, boot)
    ) {
      return;
    }
    entry.lastLive = live;
    entry.lastLiveBoot = boot;
    entry.lastLiveSentAt = now;
    this.reportState(envelopeOf(entry.address), state, {
      summary: live.summary,
      lastActiveAt: live.lastActiveAt,
      data: { ...(boot !== undefined ? { boot } : {}), live },
    });
    this.emitAttentionEdges(entry, prevState, state, live.summary);
  }

  /**
   * attention 边沿（设计 §4/§7.1）：可对账边沿，对应电平 waiting 的进入/离开。
   * 镜像表项跳过（只读查看器不产生注意力）。规则：
   * - 首份快照（prev undefined）且 next = waiting → attention（B1：恢复出来
   *   的 parked ask 首份快照即 waiting）；
   * - 非 waiting → waiting → attention；
   * - waiting → 非 waiting → attentionCleared；
   * - 其它（含同 state 重拍）无事件。
   */
  private emitAttentionEdges(
    entry: SessionEntry,
    prevState: SessionState | undefined,
    state: SessionState,
    summary: string | undefined,
  ): void {
    if (entry.mirror) return;
    if (prevState === undefined) {
      if (state === "waiting") this.emitEvent(entry, "steer.attention", summary);
      return;
    }
    if (prevState === state) return;
    if (state === "waiting") {
      this.emitEvent(entry, "steer.attention", summary);
    } else if (prevState === "waiting") {
      this.emitEvent(entry, "steer.attentionCleared");
    }
  }

  /**
   * 领域事实 drain（设计 §7.2）：从 runtime 取走事实队列并依序发 work*。
   * 镜像表项跳过；runtime 为空跳过。调用方必须传入保存的局部 runtime 引用
   * ——disposeRuntime 开头已把 entry.runtime 置空。
   */
  private drainFacts(entry: SessionEntry, runtime: SessionRuntime | null): void {
    if (entry.mirror || !runtime) return;
    const facts = runtime.drainFacts?.() ?? [];
    for (const fact of facts) {
      if (fact.outcome === "failed") {
        this.emitEvent(entry, "steer.workFailed", fact.summary);
      } else {
        this.emitEvent(entry, "steer.workCompleted");
      }
    }
  }

  /** 向宿主发一条事件（/host event）：公共频道地址为空串 → eventOp 不带 address */
  private emitEvent(entry: SessionEntry, name: FrameworkEventName, summary?: string): void {
    const address = envelopeOf(entry.address);
    const op = eventOp(name, {
      address,
      ...(summary !== undefined ? { summary } : {}),
    });
    this.emit(frameLine(HOST_ROUTE, JSON.stringify(op)));
  }

  /** runtime 释放后的收口快照：物理活动全灭（人话随之退场），失败与最后活动保留 */
  private finalActivity(entry: SessionEntry, snapshot: SessionLiveState | null): SessionLiveState {
    const base = snapshot ?? entry.lastLive;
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

  private reportState(address: string, state: ChannelState, opts: ChannelStateOptions): void {
    this.emit(frameLine(HOST_ROUTE, JSON.stringify(channelStateOp(address, state, opts))));
  }

  // ── 数据面：<address> <负载> ────────────────────────────────────────

  /** 频道行分发（sidecar-sdk 的 onChannelMessage 接缝，run.ts 接线） */
  dispatchSession(address: string, letter: string): void {
    const key = normalizeAddress(address);
    const envelope = envelopeOf(key);
    const entry = this.entries.get(key);
    if (entry?.closing) {
      // 优雅关闭进行中：拒新命令，不重新附着（防复活正准备取消的工作）
      this.replySessionFailure(envelope, letter, "session closing");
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
      if (deliverAttachUIResponse(key, letter)) return;
      // 正在重新附着：信纸排队，附着完成后按序处理
      entry.queuedLetters.push(letter);
      return;
    }
    if (entry) {
      // 已休眠：按同一个地址、同一个 cwd 重新附着；信纸先排队，附着完成后按序处理
      const { cwd } = entry;
      entry.queuedLetters.push(letter);
      entry.lastActivityAt = this.now();
      void this.ensureRuntime(key, cwd)
        .then(() => this.flushQueued(entry))
        .catch((error) => {
          this.log(`[mux] 重新附着 ${key} 失败：${String(error)}`);
          const queued = entry.queuedLetters.splice(0);
          for (const queuedLetter of queued) {
            this.replySessionFailure(envelope, queuedLetter, "session reattach failed");
          }
        });
      return;
    }
    if (key === DEFAULT_SESSION_ID) {
      // 公共频道的 cwd 已知（进程工作目录），允许自动附着：
      // Pi 自带的 RpcClient 不改就能驱动后端
      const created: SessionEntry = {
        address: key,
        cwd: process.cwd(),
        runtime: null,
        lastActivityAt: this.now(),
        attaching: null,
        queuedLetters: [letter],
      };
      this.entries.set(key, created);
      void this.ensureRuntime(key, created.cwd)
        .then(() => this.flushQueued(created))
        .catch((error) => {
          this.log(`[mux] 默认会话附着失败：${String(error)}`);
          this.entries.delete(key);
          const queued = created.queuedLetters.splice(0);
          for (const queuedLetter of queued) {
            this.replySessionFailure(envelope, queuedLetter, "session attach failed");
          }
        });
      return;
    }
    // 从未 open 过：复用器不知道 cwd，不自动新建
    this.replySessionFailure(address, letter, "session not opened");
  }

  /** 按 Pi 的应答形状回一条失败（信纸里的 id 原样带回，没有则省略） */
  private replySessionFailure(envelope: string, letter: string, error: string): void {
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
    this.emit(frameLine(envelope, JSON.stringify(response)));
  }

  private flushQueued(entry: SessionEntry): void {
    const queued = entry.queuedLetters.splice(0);
    for (const letter of queued) {
      if (entry.runtime) entry.runtime.handleLetter(letter);
    }
  }

  // ── runtime 生命周期 ───────────────────────────────────────────────

  private ensureRuntime(address: string, cwd: string): Promise<SessionRuntime> {
    const existing = this.entries.get(address);
    if (existing?.runtime) return Promise.resolve(existing.runtime);
    if (existing?.attaching) return existing.attaching;

    const isNew = !existing;
    const entry: SessionEntry = existing ?? {
      address,
      cwd,
      runtime: null,
      lastActivityAt: this.now(),
      attaching: null,
      queuedLetters: [],
    };
    if (!existing) this.entries.set(address, entry);

    const envelope = envelopeOf(address);
    const out = (line: string) => {
      // 归属靠输出口身份：这个闭包绑定地址，出站行在这里加上信封
      entry.lastActivityAt = this.now();
      this.emit(frameLine(envelope, line));
    };
    // 附着进度：只发生在真实 attach（活 runtime 命中在上面就短路了），各阶段的
    // channel.state（loading）先于 SDK 的 open 应答出去（同一条 emit，顺序天然成立）
    const attachStartedAt = this.now();
    const onProgress: BootProgressReporter = (phase, data) => {
      const boot: BootProgress = { phase, elapsedMs: this.now() - attachStartedAt, ...data };
      entry.lastBoot = boot;
      this.reportState(envelope, "loading", { data: { boot } });
    };
    // 含 `/` 的地址走只读镜像通道，其余走 runtime 工厂。`/` 是镜像地址的判别
    // （`<captainId>/<runId>`，uuid 不含 `/`），也是普通附着路的硬闸：这种地址
    // 绝不递到 factory 去撞 `SessionManager.create`。
    const mirrored = address.includes("/");
    const attaching = (mirrored ? this.attachMirror(address, out) : this.factory(address, cwd, out, onProgress))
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
          this.entries.delete(address);
        }
        throw error;
      });
    entry.attaching = attaching;
    return attaching;
  }

  /**
   * 只读镜像的附着：把含 `/` 的地址交给注入的镜像工厂。
   *
   * - 工厂返回 `undefined`（不是镜像地址、或根本没接线）或本复用器没接镜像：
   *   按非法地址拒。这条闸门保证 `<captainId>/<runId>` 与其他含 `/` 的地址都
   *   碰不到 `SessionManager.create`。
   * - 工厂抛错：原话上抢，由 handleHostOp 抛给 SDK 回 `ok:false` 带原因。
   * - 只查询已活着的 captain（`peek`），绝不为其拉起 runtime：查看一个子代理
   *   不该产生「把主会话连同它的模型/技能/扩展全装一遍」这种代价。
   */
  private attachMirror(address: string, out: (line: string) => void): Promise<SessionRuntime> {
    if (!this.mirror) return Promise.reject(new Error("invalid session id"));
    // 只递「活着」的 runtime：已休眠的 captain 的 entry.runtime 就是 null，这里
    // 顺手把它归一成 undefined——镜像因此只会**查询**captain，绝不会为看一眼
    // 子代理而把 captain 重新唤起（按需启动纪律）。
    const peek = (captainAddress: string): SessionRuntime | undefined =>
      this.entries.get(captainAddress)?.runtime ?? undefined;
    try {
      const runtime = this.mirror(address, out, { peek, log: (line: string) => this.log(line) });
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
      this.log(`[mux] 释放 ${entry.address} 出错：${String(error)}`);
    }
    this.pushActivity(entry, this.finalActivity(entry, snapshot), this.now());
    // 关闭/退出前不丢刚落定的事实：收口快照后 drain，之后再无该 runtime
    this.drainFacts(entry, runtime);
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
        this.log(`[mux] 会话 ${entry.address} 空闲 ${Math.round((now - entry.lastActivityAt) / 1000)}s，休眠`);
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
              this.log(`[mux] 回收：休眠会话 ${entry.address}`);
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
        this.log("[mux] 频道表已空，冲刷后退出");
        this.onQuit?.();
      }
    } else {
      this.lastLiveRuntimeAt = now;
    }
  }
}

/** 直驱路径读 /host 负载：只认得出 op、地址是字符串的频道 op；params 非对象归一为空对象 */
function parseHostOp(payload: string): { op: HostOp; address: string; params: Record<string, unknown> } | null {
  let request: unknown;
  try {
    request = JSON.parse(payload);
  } catch {
    return null;
  }
  if (!isRecord(request)) return null;
  const op = request.op;
  if (op !== "channel.open" && op !== "channel.close") return null;
  if (typeof request.address !== "string") return null;
  return { op, address: request.address, params: isRecord(request.params) ? request.params : {} };
}

/**
 * 空闲边界：没有 turn 在跑（sleepable）且没有待应答的界面请求。
 * 两个条件都要满足，回收与休眠都不会打断 busy 的会话。子代理运行也
 * 经 runtime 的 sleepable 计入 busy（Q36），这里不必单列。
 */
function atIdleBoundary(runtime: SessionRuntime): boolean {
  return runtime.sleepable && runtime.pendingUIRequests().length === 0;
}

/**
 * 活态快照等值比较（推送去重；字段少，逐项比，不赌 JSON 键序）。展示态由
 * 分量决定，这里不单列；summary 与 lastActiveAt 是框架字段，逐项比。
 */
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
    a.lastActiveAt === b.lastActiveAt &&
    a.summary === b.summary
  );
}

/**
 * boot 载荷等值：引用比较。载荷只在 attach 时由 onProgress 整体构造换新，同一次
 * 装载期间 entry.lastBoot 的引用不变——引用相等即同一份装载；重新装载必然是
 * 新对象，宿主该重收一次清单。不深比：ResourcesBootData 有四个数组，同一构造器
 * 产出的对象要么是同一个，要么就是新的一次装载。
 */
function sameBoot(a: BootProgress | undefined, b: BootProgress | undefined): boolean {
  return a === b;
}

/** 信封构造再出口，mux 的测试与 run.ts 不必再从 contracts 拿 */
export { DEFAULT_SESSION_ID, frameLine };
