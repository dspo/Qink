/**
 * zu PTY 中继编排：zu 持 master、终端 IO 透传、unix socket 注入口接口位。
 *
 * spike 裁决硬约束在本文件的落点：
 * 2. winsize 80ms 轮询为权威（内核 SIGWINCH 不进 Bun JS handler，spike G2 实测
 *    FAIL）；SIGWINCH handler 只作自发信号兜底。
 * 5. Bun 崩溃时 exit/uncaughtException 不可靠 → raw 态设立后的一切先 try/catch；
 *    termios 恢复矩阵四场景（正常退 / 子进程死 / SIGINT / SIGTERM）都汇入
 *    restore()，快照逐位还原。
 * 6. 阻塞写会冻结事件循环（spike F1 实测）→ master 与 stdout 都置 O_NONBLOCK +
 *    有界输出缓冲（丢最旧保最新，理由见 MAX_OUTPUT_QUEUE_BYTES）。
 * 10. 读泵：JS poll(fd, POLLIN) 门控 + 非阻塞 read（spike 实测 14MiB/s 底线）。
 *     TODO(后续 issue)：泵下沉 C shim（kqueue/epoll 批量事件），本 issue 不做。
 *
 * 单进程同时只允许一个会话（zu launch --pty 是专用进程形态，信号 handler 与
 * 泵都是进程级的）；并发第二次调用抛 PtyError("already-active")。
 */

import {
  closeFD,
  createOps,
  drain,
  libc,
  openPty,
  openSlaveFD,
  POLLIN,
  POLLOUT,
  pollOnce,
  PtyError,
  reaped,
  SIGINT,
  SIGKILL,
  SIGTERM,
  SIGWINCH,
  writeOnce,
  type ChildStatus,
  type FdFlagOps,
  type PtyEndpoints,
  type TermiosController,
  type TermiosSnapshot,
  type Winsize,
  type WinsizeSource,
} from "./pty-ffi";
import { buildSpawnPlan, posixSpawnChild } from "./spawn";

// ---------------------------------------------------------------------------
// 常量（每个都有依据，改动前先读注释）
// ---------------------------------------------------------------------------

/** winsize 权威轮询间隔。spike 实测：内核 SIGWINCH 不进 Bun JS handler，80ms 轮询可靠。 */
const WINSIZE_POLL_MS = 80;

/**
 * 读泵 tick 自适应（th_FKAX1Q）：有字节流动的窗口内用快档（吞吐见
 * pty-harness D 组断言），空闲回落慢档——1ms 恒频空转实测 ~4.8% 单核
 * （reviewer 实测：/bin/sleep 3.5s，cpu user 75ms + sys 92ms），笔记本上
 * 是实打实的电。人眼对 TUI 响应的阈值远大于 8ms，慢档无损交互。
 */
const PUMP_TICK_FAST_MS = 1;
const PUMP_TICK_IDLE_MS = 8;
/** 距上次字节流动超过这个窗口即视为空闲，回落慢档。 */
const PUMP_ACTIVE_WINDOW_MS = 100;

/** 子进程退出后继续抽尾包输出的时间（TUI 尾帧缓冲）。spike 同值。 */
const TRAILING_DRAIN_MS = 120;

/** 转发 SIGTERM/SIGINT 后等待子进程退出的期限，超时 SIGKILL（spike 同值 5s）。 */
const SIG_FORWARD_DEADLINE_MS = 5000;
/**
 * 逃生窗口的余量：信号转发之后到子进程落定之前，内侧照常抽水（见 tick 里
 * 「逃生窗口」的说明）。SIGKILL 发出后再留这么久。
 */
const ESCAPE_SETTLE_MS = 1000;

/**
 * stdout 方向输出缓冲**硬上限**：8 MiB（纯防御性界）。
 * 正常运行下水位反压（OUTPUT_HIGH_WATERMARK_BYTES）使 pending 按构造停在
 * ~1 MiB 级，永远触不到这里；保留它作为回归防线——若缓冲控制失效，push 的
 * 丢最旧保证内存有界（宁丢不爆）。8 MiB 的原始依据：4K@120 列全屏重绘
 * （SGR + 双宽字符）约 1.5–2 MiB，给 4 帧以上余量。
 */
export const MAX_OUTPUT_QUEUE_BYTES = 8 * 1024 * 1024;

/**
 * 外侧拥塞高水位：1 MiB。pending 超过它就暂停内侧抽水（读泵不再吃 master），
 * 让子进程被自身 pty 缓冲反压（cat 类写端阻塞在内核 pty 队列上）——停顿成本
 * 转嫁给子进程而不是丢数据；外侧读端恢复后自动续流。低于水位即恢复抽水
 * （无独立低水位：外侧每 tick 至少能流出一个 tty outq 份额，天然滞后回差）。
 * 只有读端彻底死掉（pending 顶到 8 MiB 硬上限）才越过反压强制续抽并丢最旧。
 */
export const OUTPUT_HIGH_WATERMARK_BYTES = 1 * 1024 * 1024;

/**
 * 输入（键盘 → 子进程）缓冲上限：256 KiB。键盘输入与超大 bracketed paste
 * 的量级远小于此；只防子进程完全不读时的无界累积。
 */
export const MAX_INPUT_QUEUE_BYTES = 256 * 1024;

/** 退出时冲刷输出缓冲的期限；超时放弃（不可恢复地丢，终端无 rewind）。 */
const EXIT_FLUSH_DEADLINE_MS = 1000;

/** 降级路径（无 O_NONBLOCK）单次写的最大块：POLLOUT 说可写后，一次大写仍可能阻塞，切小块降险。 */
const DEGRADED_WRITE_CHUNK = 4096;

// ---------------------------------------------------------------------------
// 事件与会话接口
// ---------------------------------------------------------------------------

export type PtyEvent =
  | { type: "raw-entered" }
  | { type: "winsize-forwarded"; rows: number; cols: number; via: "poll" | "signal" }
  | { type: "signal-forwarded"; sig: number }
  | { type: "child-exit"; status: ChildStatus }
  | { type: "termios-restored" }
  | { type: "pump-stats"; bytesIn: number; bytesOut: number; eagain: number; dropped: number; pending: number }
  | { type: "pump-error"; message: string }
  | { type: "uncaught"; message: string };

/**
 * 任务 C（unix socket 注入口）的接线位：onReady 把会话句柄交给注入器。
 * 本模块只留接口位，socket 本体不在本 issue 范围。
 */
export interface PtySessionHandle {
  pid: number;
  masterFd: number;
  slavePath: string;
  /**
   * 键盘同道的注入口：进 masterSink 的非阻塞队列（unix socket 注入器必须走
   * 这里——直写 masterFd 会绕过硬约束 6 的队列，EAGAIN 字节就没了）。
   */
  inject: (data: Uint8Array) => void;
}

export interface PtySessionSpec {
  argv: string[];
  /** 覆盖子进程环境（合并进 zu 自身环境，TERM 见 buildSpawnPlan）。 */
  env?: Record<string, string>;
  /** 继承阶段剔除的键（launch 的 envRemove 防继承语义，透传给 buildSpawnPlan）。 */
  envRemove?: string[];
  /** 子进程工作目录（--cwd；th_Q9E040，直连/PTY 两模式语义一致）。 */
  cwd?: string;
  /** 外侧用户终端的输入 fd，默认 0（zu 进程形态）。pty-harness 以自建 PTY 注入。 */
  inFd?: number;
  /** 外侧用户终端的输出 fd，默认 1。 */
  outFd?: number;
  /** 手动验收强制 stty 降级路径；生产代码不得传。 */
  opsForce?: "cc" | "stty";
  onEvent?: (e: PtyEvent) => void;
  /** 任务 C 接线点：spawn 完成后回调一次。 */
  onReady?: (h: PtySessionHandle) => void;
  /**
   * uncaughtException 策略：默认 "exit-111"（spike 语义：恢复后立即退出）；
   * "swallow" 仅供 pty-harness 在进程内驱动多会话时使用。
   */
  crashPolicy?: "exit-111" | "swallow";
}

export interface PtySessionResult {
  /** 子进程退出码；被信号杀死时为 null。 */
  code: number | null;
  /** 致死信号号；正常退出为 null。 */
  sig: number | null;
}

// ---------------------------------------------------------------------------
// 非阻塞输出缓冲
// ---------------------------------------------------------------------------

/** 有界 FIFO，超限丢最旧（理由见 MAX_OUTPUT_QUEUE_BYTES）。 */
export class OutQueue {
  private chunks: Uint8Array[] = [];
  private queued = 0;
  dropped = 0;

  constructor(readonly cap: number) {}

  get pending(): number {
    return this.queued;
  }

  get isEmpty(): boolean {
    return this.chunks.length === 0;
  }

  peek(): Uint8Array | undefined {
    return this.chunks[0];
  }

  shift(): Uint8Array | undefined {
    const c = this.chunks.shift();
    if (c) this.queued -= c.length;
    return c;
  }

  /** 部分写后收缩队头（原位替换）。 */
  replaceFront(head: Uint8Array, consumed: number): void {
    this.chunks[0] = head.subarray(consumed);
    this.queued -= consumed;
  }

  push(data: Uint8Array): void {
    let d = data;
    if (d.length > this.cap) {
      // 单块超限：只留最新 cap 字节，全量如实计丢
      this.dropped += d.length - this.cap;
      d = d.subarray(d.length - this.cap);
    }
    // 字节级丢最旧：精确保留最新 cap 字节（终端读者恢复后要完整尾帧）
    let overflow = this.queued + d.length - this.cap;
    while (overflow > 0 && this.chunks.length > 0) {
      const oldest = this.chunks[0]!;
      if (oldest.length > overflow) {
        this.chunks[0] = oldest.subarray(overflow);
        this.queued -= overflow;
        this.dropped += overflow;
        overflow = 0;
      } else {
        this.chunks.shift();
        this.queued -= oldest.length;
        this.dropped += oldest.length;
        overflow -= oldest.length;
      }
    }
    this.chunks.push(d);
    this.queued += d.length;
  }
}

/**
 * 非阻塞写缓冲（master 与 stdout 各一个）。
 * - cc 路径：fd 已置 O_NONBLOCK，立即写尝试安全，余量入队，泵里 POLLOUT 门控续写。
 * - stty 降级路径：fd 仍是阻塞态，所有写都经 POLLOUT(timeout=0) 门控 + 小块切分；
 *   功能等价、吞吐下降（如实标注，不经 bun test 覆盖）。
 */
export class NonblockingSink {
  readonly queue: OutQueue;
  private readonly nonblocking: boolean;

  constructor(
    readonly fd: number,
    cap: number,
    nonblocking: boolean,
    private readonly writeFn: (fd: number, buf: Uint8Array) => number = writeOnce,
    private readonly pollFn: (fd: number, events: number, timeoutMs: number) => number = pollOnce,
  ) {
    this.queue = new OutQueue(cap);
    this.nonblocking = nonblocking;
  }

  /** 尽力立即发；发不完的入队等泵。 */
  write(data: Uint8Array): void {
    if (this.queue.isEmpty) {
      const n = this.attempt(data);
      if (n >= data.length) return; // 全量发出
      if (n > 0) {
        this.queue.push(data.subarray(n));
        return;
      }
    }
    this.queue.push(data);
  }

  /** 泵 tick：POLLOUT 门控地清队列。 */
  pump(): void {
    while (!this.queue.isEmpty) {
      const head = this.queue.peek()!;
      const n = this.attempt(head);
      if (n <= 0) return;
      if (n >= head.length) this.queue.shift();
      else this.queue.replaceFront(head, n);
    }
  }

  /** 退出时限期冲刷；返回剩余未发字节数。EAGAIN 用 POLLOUT 门控重试而非放弃——
   *  tail 常有 ~1MiB 滞留（水位线级别），活读端会在毫秒级腾出空间。 */
  flushBounded(deadlineMs: number): number {
    const deadline = Date.now() + deadlineMs;
    while (!this.queue.isEmpty && Date.now() < deadline) {
      const head = this.queue.peek()!;
      const n = this.attempt(head);
      if (n > 0) {
        if (n >= head.length) this.queue.shift();
        else this.queue.replaceFront(head, n);
        continue;
      }
      // EAGAIN：等外侧读端腾出 tty outq（活读端毫秒级）；死读端则耗到期限放弃
      if (this.pollFn(this.fd, POLLOUT, 5) <= 0 && Date.now() >= deadline) break;
    }
    return this.queue.pending;
  }

  /** 一次写尝试：非阻塞直写；降级路径 POLLOUT 门控 + 小块。返回写出字节数（<0 = 不可写）。 */
  private attempt(data: Uint8Array): number {
    if (!this.nonblocking && this.pollFn(this.fd, POLLOUT, 0) <= 0) return -1;
    const slice = this.nonblocking ? data : data.subarray(0, Math.min(data.length, DEGRADED_WRITE_CHUNK));
    const n = this.writeFn(this.fd, slice);
    return n <= 0 ? -1 : n;
  }
}

// ---------------------------------------------------------------------------
// 会话单例守卫
// ---------------------------------------------------------------------------

let active = false;

// ---------------------------------------------------------------------------
// 中继主体
// ---------------------------------------------------------------------------

/**
 * 跑一场 PTY 中继会话：外侧用户终端（inFd/outFd）←→ zu（master）←→ 子进程（slave）。
 * resolve 时子进程已收割、termios 已恢复、fd 已关闭；zu 的最终退出码由调用方映射。
 */
export async function runPtySession(spec: PtySessionSpec): Promise<PtySessionResult> {
  if (active) throw new PtyError("already-active", "已有 PTY 会话在跑（单进程单会话）");
  const inFd = spec.inFd ?? 0;
  const outFd = spec.outFd ?? 1;
  const onEvent = spec.onEvent ?? (() => undefined);
  active = true;

  // ---- raw 态设立前：装配与快照（此段可安全抛错，终端态未动）----
  const { ws, tc, ff } = createOps(spec.opsForce);
  if (libc().isatty(inFd) !== 1) {
    active = false;
    throw new PtyError("not-a-tty", `输入 fd=${inFd} 不是终端`, "zu launch --pty 需要真实终端");
  }
  const snap: TermiosSnapshot | null = tc.snapshot(inFd);
  if (!snap) {
    active = false;
    throw new PtyError("not-a-tty", `fd=${inFd} 的 termios 快照失败`);
  }
  const flagsIn = ff.get(inFd);
  const flagsOut = outFd === inFd ? flagsIn : ff.get(outFd);

  let master = -1;
  let innerSlave = -1;
  // ---- 以下任何失败都必须走到恢复路径（硬约束 5）----
  try {
    const endpoints: PtyEndpoints = openPty();
    master = endpoints.master;
    innerSlave = openSlaveFD(endpoints.slavePath); // darwin：master 自持 slave fd 撑会话（硬约束 4）
    const masterNonblock = ff.setNonblock(master, true);
    ff.setNonblock(outFd, true); // 阻塞写冻结事件循环的解法（硬约束 6）

    // sink 先于 spawn 建：onReady 的 inject 通道要接 masterSink（子进程起来
    // 的第一时间注入器就可能写）。
    const outSink = new NonblockingSink(outFd, MAX_OUTPUT_QUEUE_BYTES, flagsOut !== null);
    const masterSink = new NonblockingSink(endpoints.master, MAX_INPUT_QUEUE_BYTES, masterNonblock);

    const outerSize: Winsize | null = ws.get(inFd);
    if (outerSize) ws.set(master, outerSize.rows, outerSize.cols);

    if (!tc.applyRaw(inFd, snap)) throw new PtyError("spawn-failed", `fd=${inFd} 进入 raw 态失败`);
    onEvent({ type: "raw-entered" });

    const plan = buildSpawnPlan(
      { argv: spec.argv, env: spec.env, envRemove: spec.envRemove, cwd: spec.cwd },
      process.env as Record<string, string>,
    );
    const pid = posixSpawnChild(plan, endpoints);
    spec.onReady?.({
      pid,
      masterFd: master,
      slavePath: endpoints.slavePath,
      inject: (data) => masterSink.write(data),
    });

    const result = await pumpSession({
      pid,
      endpoints,
      inFd,
      outFd,
      ws,
      tc,
      ff,
      snap,
      flagsIn,
      flagsOut,
      outSink,
      masterSink,
      onEvent,
      crashPolicy: spec.crashPolicy ?? "exit-111",
    });
    closeFD(innerSlave); // 会话收尾：master 持有者的辅助 slave fd（进程内多会话不漏 fd）
    active = false;
    return result;
  } catch (e) {
    // spawn/组装失败：恢复终端态再外抛（恢复矩阵对「任何出口」生效）
    restoreTermios(tc, ff, snap, { inFd, outFd, flagsIn, flagsOut }, onEvent);
    if (master >= 0) closeFD(master);
    if (innerSlave >= 0) closeFD(innerSlave);
    active = false;
    throw e;
  }
}

interface SessionCtx {
  pid: number;
  endpoints: PtyEndpoints;
  inFd: number;
  outFd: number;
  ws: WinsizeSource;
  tc: TermiosController;
  ff: FdFlagOps;
  snap: TermiosSnapshot;
  flagsIn: number | null;
  flagsOut: number | null;
  outSink: NonblockingSink;
  masterSink: NonblockingSink;
  onEvent: (e: PtyEvent) => void;
  crashPolicy: "exit-111" | "swallow";
}

/** 泵主体：从 spawn 成功到子进程收割、恢复完成。所有异常先 try/catch（硬约束 5）。 */
function pumpSession(ctx: SessionCtx): Promise<PtySessionResult> {
  return new Promise((resolve) => {
    const { pid, endpoints, inFd, outFd, ws, ff, snap, onEvent, outSink, masterSink } = ctx;
    const tc = ctx.tc;

    const stats = { bytesIn: 0, bytesOut: 0, eagain: 0 };

    const copyWinsize = (via: "poll" | "signal"): void => {
      const w = ws.get(inFd);
      if (w && ws.set(endpoints.master, w.rows, w.cols)) {
        onEvent({ type: "winsize-forwarded", rows: w.rows, cols: w.cols, via });
      }
    };

    // ---- 信号 handler（进程级，会话结束即卸载）----
    let forwardDeadline = 0;
    let escapeUntil = 0;
    const onSigForward = (sig: number): void => {
      try {
        libc().kill(pid, sig);
        const now = Date.now();
        forwardDeadline = now + SIG_FORWARD_DEADLINE_MS;
        escapeUntil = forwardDeadline + ESCAPE_SETTLE_MS;
        onEvent({ type: "signal-forwarded", sig });
      } catch {
        // 转发失败不中断泵
      }
    };
    const onSigint = (): void => onSigForward(SIGINT);
    const onSigterm = (): void => onSigForward(SIGTERM);
    const onSigwinch = (): void => {
      // 兜底路径：内核对 Bun 进程的 SIGWINCH 不可靠（spike G2 FAIL），
      // 权威路径是泵里的 80ms 轮询；这里只响应自发信号等确定来源。
      try {
        copyWinsize("signal");
      } catch {
        // 兜底失败可忽略
      }
    };

    let restored = false;
    const restore = (): void => {
      if (restored) return;
      restored = true;
      restoreTermios(tc, ff, snap, ctx, onEvent);
    };

    const removeHandlers = (): void => {
      process.removeListener("SIGINT", onSigint);
      process.removeListener("SIGTERM", onSigterm);
      process.removeListener("SIGWINCH", onSigwinch);
      process.removeListener("exit", onProcessExit);
      process.removeListener("uncaughtException", onUncaught);
    };

    // ---- 恢复矩阵（硬约束 5）：四场景 + exit/uncaught 兜底，全部汇入 restore ----
    const onProcessExit = (): void => {
      // process "exit" 里只能同步做事；raw 态设立后的一切先 try/catch
      restore();
    };
    const onUncaught = (e: unknown): void => {
      const message = e instanceof Error ? e.message : String(e);
      try {
        onEvent({ type: "uncaught", message });
      } catch {
        // 事件回调异常不外抛
      }
      restore();
      removeHandlers();
      if (ctx.crashPolicy === "swallow") return; // 仅供 pty-harness 进程内驱动
      process.exit(111); // Bun 崩溃路径不可靠，能走到就尽快退
    };
    process.on("SIGINT", onSigint);
    process.on("SIGTERM", onSigterm);
    process.on("SIGWINCH", onSigwinch);
    process.on("exit", onProcessExit);
    process.on("uncaughtException", onUncaught);

    let status: ChildStatus | null = null;
    let lastWs = JSON.stringify(ws.get(inFd));
    let lastWsPoll = 0;
    let finished = false;
    let lastActivityAt = Date.now();

    const finish = (): void => {
      if (finished) return;
      finished = true;
      // 尾包：子进程死后 master 里可能还有缓冲输出，抽到 EOF 或无数据为止
      for (let i = 0; i < 32; i++) {
        const d = drain(endpoints.master, (u8) => outSink.write(u8));
        stats.bytesOut += d.bytes;
        stats.eagain += d.eagain;
        if (d.eof || d.bytes === 0) break;
      }
      const pendingAfterFlush = outSink.flushBounded(EXIT_FLUSH_DEADLINE_MS);
      restore();
      removeHandlers();
      closeFD(endpoints.master);
      onEvent({
        type: "pump-stats",
        bytesIn: stats.bytesIn,
        bytesOut: stats.bytesOut,
        eagain: stats.eagain,
        dropped: outSink.queue.dropped,
        pending: pendingAfterFlush,
      });
      onEvent({ type: "child-exit", status: status ?? { code: null, sig: null } });
      const st = status ?? { code: null, sig: null };
      resolve({ code: st.code, sig: st.sig });
    };

    // 自适应节拍：setTimeout 链式调度，字节流动走快档、空闲落慢档。
    let timer: ReturnType<typeof setTimeout> | null = null;
    const scheduleTick = (): void => {
      if (finished) return;
      // 忙档判据：近期有字节流动，**或有 pending**（th_FKAX1Q 修正——外侧
      // tty 钳制写入期间每 tick 可能零字节流动，若只看字节就会在拥塞满载
      // 时误降 8ms 慣档，吞吐被 tick 频率钳死；有 pending 说明管里有活，
      // 一旦读端腾位要立刻续流）。真正空闲（无 pending 无流动）才慢档。
      const busy =
        Date.now() - lastActivityAt < PUMP_ACTIVE_WINDOW_MS ||
        outSink.queue.pending > 0 ||
        masterSink.queue.pending > 0;
      timer = setTimeout(tick, busy ? PUMP_TICK_FAST_MS : PUMP_TICK_IDLE_MS);
    };
    const tick = (): void => {
      try {
        const now = Date.now();

        // winsize 权威路径：80ms 轮询（硬约束 2；SIGWINCH handler 只是兜底）
        if (now - lastWsPoll >= WINSIZE_POLL_MS) {
          lastWsPoll = now;
          const w = JSON.stringify(ws.get(inFd));
          if (w !== lastWs) {
            lastWs = w;
            copyWinsize("poll");
          }
        }

        outSink.pump();
        masterSink.pump();

        // 反压（硬约束 6 的完整语义）：外侧拥塞时暂停内侧抽水，把停顿转嫁给
        // 子进程（cat 类写端阻塞在内核 pty 队列上），数据零丢失。读端死透时
        // pending 停在水位附近、无限期等待——内存有界（~水位级），事件循环与
        // 信号处理保持存活（SIGTERM 逃生 / 终端死亡内核 SIGHUP 兜底），优于
        // spike 的阻塞写（冻结事件循环）与无界缓冲两种坏结局。
        //
        // 逃生窗口例外：信号转发之后、子进程落定之前不设反压，照常抽内侧。
        // 来由（观察与推断分开说）：
        // - 观察到（macOS 27.2 / arm64，bash 3.2.57，机器有负载时约一半的运行）：
        //   读端死透、子进程正阻塞在写上时收到 SIGTERM，子进程随后停在退出态
        //   （ps 里是 E 态），waitpid 一直不返回；5s 后补发的 SIGKILL 在接下来的
        //   10s 内也没等到落定。加上本窗口之后，同样的复现不再出现。
        // - 推断（没有做内核一级的验证）：子进程的退出要等 pty 输出队列排空，而
        //   死读端下的反压让队列一直是满的，退出因此走不完；已经在退出途中的
        //   进程也不再被后来的信号推动。别的环境里同样的超时也可能另有原因
        //   （例如慢载下等待、尾抽与退出冲刷的累计耗时先到测试上限）——本窗口
        //   针对的是前一种，对后一种无害。
        // 窗口内输出进有界缓冲（硬上限仍兜底，超出丢最旧）；正常情况下子进程
        // 只在退出前再吐出 pty 缓冲里那一点，到不了上限。
        const escaping = now < escapeUntil;
        const congested = !escaping && outSink.queue.pending >= OUTPUT_HIGH_WATERMARK_BYTES;
        const atHardCap = outSink.queue.pending >= MAX_OUTPUT_QUEUE_BYTES;
        // atHardCap 在水位反压下按构造不可达（纯防御：若未来回归导致缓冲
        // 失控，丢最旧保内存有界，宁丢不爆）。
        if (!congested || atHardCap) {
          drain(endpoints.master, (u8) => {
            stats.bytesOut += u8.length;
            lastActivityAt = now;
            outSink.write(u8);
          });
        }

        drain(inFd, (u8) => {
          stats.bytesIn += u8.length;
          lastActivityAt = now;
          masterSink.write(u8);
        });

        // 转发信号超时 → 升级 SIGKILL（spike 同语义）
        if (forwardDeadline !== 0 && status === null && now > forwardDeadline) {
          forwardDeadline = 0;
          libc().kill(pid, SIGKILL);
          escapeUntil = now + ESCAPE_SETTLE_MS;
        }

        const st = reaped(pid);
        if (st) {
          status = st;
          if (timer !== null) clearTimeout(timer);
          timer = null;
          setTimeout(finish, TRAILING_DRAIN_MS);
          return;
        }
        scheduleTick();
      } catch (e) {
        try {
          onEvent({ type: "pump-error", message: e instanceof Error ? e.message : String(e) });
        } catch {
          // 事件回调异常不外抛
        }
        scheduleTick();
      }
    };
    scheduleTick();
  });
}

/** 恢复 termios + fd 标志：逐位还原、逐项 try/catch（幂等性由调用方的 restored 守卫保证）。 */
function restoreTermios(
  tc: TermiosController,
  ff: FdFlagOps,
  snap: TermiosSnapshot,
  fds: { inFd: number; outFd: number; flagsIn: number | null; flagsOut: number | null },
  onEvent: (e: PtyEvent) => void,
): void {
  try {
    tc.restore(snap, fds.inFd);
  } catch {
    // termios 恢复失败不外抛（恢复路径禁外抛，硬约束 5）
  }
  if (fds.flagsIn !== null) {
    try {
      ff.set(fds.inFd, fds.flagsIn);
    } catch {
      // fd 标志恢复失败不外抛
    }
  }
  if (fds.outFd !== fds.inFd && fds.flagsOut !== null) {
    try {
      ff.set(fds.outFd, fds.flagsOut);
    } catch {
      // 同上
    }
  }
  try {
    onEvent({ type: "termios-restored" });
  } catch {
    // 事件回调异常不外抛
  }
}
