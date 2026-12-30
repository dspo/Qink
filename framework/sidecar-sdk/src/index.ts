/**
 * `@steer/sidecar-sdk`：Bun sidecar 后端进程的通用入口机制
 * （docs/subapp-framework.md §7.2）。服务对象是 sidecar 进程，不是页面。
 *
 * 进 SDK 的（与具体应用无关）：
 * - 行写序列化 + drain 背压 + flush（LineWriter）；
 * - stdin 分帧 + 超限丢弃 + EOF 尾（readStdinLines）；
 * - 线协议 v3 分帧（@steer/protocol parseFrame）：信封 = 地址 + 空格 + 负载，
 *   地址即频道地址（不再有 /sessions/ 前缀），无空格整帧 = 公共频道（地址 ""）；
 * - hello 握手编排：host 发控制路由 op:hello → SDK 调应用提供的内容字段 →
 *   拼 {op:"hello", ok:true, ...内容, protocolVersion} 写回（hello 是历史例外，
 *   留在应用控制路由 /process，§5.2）；
 * - 频道面编排（/host）：channel.open / channel.close → 调应用的 channels 回调，
 *   resolve → {op, address, ok:true}，抛错 → ok:false + error 原话；
 *   channelState 给应用一个「报告状态」的调用，emitEvent 给应用一个「上报
 *   宿主事件/事实」的调用（/host event）；
 * - shutdown 编排（幂等：应用清理 → flush → exit）与信号接线
 *   （SIGINT/SIGTERM → 0，uncaughtException → 1）。
 *
 * 留应用侧的：频道含义（open/close 对应用意味着什么——建会话？装载清单？）、
 * 控制面 open/close/status/progress/activity 语义、镜像、活动快照、业务计数——
 * SDK 只认信封与框架 op，应用负载永不解释（盲透传宪法）。非 hello 的控制
 * 负载**原样**交应用回调：invalid JSON 与 unknown op 的应答词汇是应用语义，
 * SDK 不代答；数据面负载同样原样交 onChannelMessage。
 *
 * metrics op 的推送（/host metrics）仍不在本 SDK 面：宿主 /host 拦截与
 * MetricsBus 随 PR-M1 落地，API 未经消费验证不先发（docs §11.4，评审
 * th_4RHEHP）——channel.state 走 /host 是频道面，见上。
 */

import {
  HOST_ROUTE,
  MAX_FRAME_BYTES,
  PROCESS_ROUTE,
  eventOp,
  frameLine,
  parseFrame,
  type ChannelState,
  type ChannelStateOp,
} from "@steer/protocol";
import { LineWriter, type LineWriterOutput } from "./line-writer";
import { readStdinLines } from "./stdin";

export { LineWriter, type LineWriterOutput } from "./line-writer";
export { readStdinLines, type StdinFramerOptions } from "./stdin";

/**
 * 应用的频道面：/host 的 channel.open / channel.close 落到这里。
 *
 * SDK 只管编排应答：回调 resolve → {op, address, ok:true}；抛错 → ok:false +
 * error（错误原话）；没有提供 channels → ok:false + "channels not supported"。
 * op 的**含义**归应用（开一个频道 = 建 Pi 会话？装载清单？SDK 不解释），
 * params 原样转交（缺省为空对象）。回调 resolve 之前写到同一频道上的行
 * （重放、loading 状态）先于应答出去（同一 stdout 顺序）：宿主收到 ok:true
 * 时已经看到它们。
 */
export interface SidecarChannels {
  open(address: string, params: Record<string, unknown>): void | Promise<void>;
  close(address: string, params: Record<string, unknown>): void | Promise<void>;
}

/** channelState 的可选字段：只带在场的键（data 空对象视为不在场） */
export interface ChannelStateOptions {
  /** 一句话人话：宿主终止询问对话框直接用 */
  summary?: string;
  /** epoch ms：最近一次活动时刻，宿主 unread / 在不在跑的判定依据 */
  lastActiveAt?: number;
  /** 对宿主不透明，原样转交页面 */
  data?: Record<string, unknown>;
}

/** emitEvent 的可选字段：只带在场的键（address 空串 / data 空对象视同不在场） */
export interface SidecarEventOptions {
  /** 来源频道地址（必须是本进程活频道；缺省或空串 = 进程级事件） */
  address?: string;
  /** 可缺省人话（框架级字段：宿主只展示不解释） */
  summary?: string;
  /** 对宿主不透明 */
  data?: Record<string, unknown>;
}

export interface SidecarHostOptions {
  /** 应用标识（缺省日志前缀用；日志走 stderr 是约定不是 op） */
  appId: string;
  /** hello 应答的 protocolVersion 字段（框架字段，SDK 盖戳） */
  protocolVersion: number;
  /**
   * 应用控制路由，缺省 "/process"。驱动**入站识别**（信封地址 === controlRoute
   * 判为控制行）与 hello 应答的出站信封——对齐 C++ SidecarSpec.controlRoute
   * 语义（评审 th_HGYX3K：同名同义，入站不再写死 /process）。
   */
  controlRoute?: string;
  /**
   * hello 应答的应用内容字段（如 pi 的 {piVersion: "1.5.0"}）。字段名与值
   * 是应用语义——线协议字段 piVersion 归 pi，框架不统一改名。SDK 拼
   * {op:"hello", ok:true, ...内容, protocolVersion}，键序即线协议键序。
   * 回调抛错时应答 {op:"hello", ok:false, error}（不带 protocolVersion），
   * 宿主按握手失败 fail-fast（评审 th_48TXF9）。
   */
  hello?: () => Record<string, unknown>;
  /** 频道面（/host channel.open / channel.close 的应用侧；语义见 SidecarChannels） */
  channels?: SidecarChannels;
  /** 日志（缺省 console.error 带 [appId] 前缀；应用可注入自己的前缀） */
  log?: (line: string) => void;
  /** 入站字节流（缺省 Bun.stdin.stream()；测试注入假流） */
  stdin?: AsyncIterable<Uint8Array>;
  /** 出站可写面（缺省 process.stdout；测试注入假流） */
  stdout?: LineWriterOutput;
  /** 退出（缺省 process.exit；测试注入记录器） */
  exit?: (code: number) => void;
  /** shutdown 时的应用清理（释放会话等），在 flush 之前 await */
  onCleanup?: () => void | Promise<void>;
  /** 入站单行上限（缺省 32 MiB） */
  maxFrameBytes?: number;
  /**
   * 是否挂进程级信号 / uncaughtException 收尾（缺省 true）。多客户端 daemon 给
   * socket 客户端 host 传 false：信号只归主 host，不能让每条连接都挂一遍。
   */
  signals?: boolean;
}

export interface SidecarHost {
  /** 启动 stdin 分帧循环 + 信号接线（SIGINT/SIGTERM/uncaughtException） */
  start(): void;
  /** 入站一行：\r 修剪 + 跳空行 + 分帧 + hello / 频道编排 + 应用回调 */
  handleLine(line: string): void;
  /** 应用控制面回调：非 hello 的控制负载原样交付（SDK 不解释应用词汇） */
  onAppControl(cb: (payload: string) => void): void;
  /** 频道数据面回调：信封上的地址（"" = 公共频道）+ 负载，原样交付 */
  onChannelMessage(cb: (address: string, payload: string) => void): void;
  /**
   * 向宿主报告频道状态（/host channel.state）：summary 给宿主的终止询问对话框、
   * lastActiveAt 给宿主的活动判定、data 对宿主不透明（页面自解）。只带在场的键
   * （data 空对象视为不在场）。
   */
  channelState(address: string, state: ChannelState, opts?: ChannelStateOptions): Promise<void>;
  /**
   * 向宿主上报一条宿主事件/事实（/host event）：边沿事实（不是第二份状态），
   * 只带在场的键（op, address, name, summary, data）；address 空串视同缺省。
   */
  emitEvent(name: string, opts?: SidecarEventOptions): Promise<void>;
  /** 向一个地址写一帧：序列化 + drain 背压；Promise 在本行写完时 resolve */
  write(address: string, payload: string): Promise<void>;
  /** 出站已带信封的行（应用复用器的 emit 接缝：归属由应用保证，SDK 只串行写） */
  writeLine(framedLine: string): void;
  /** 幂等收尾：应用清理 → flush → exit */
  shutdown(code: number): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function createSidecarHost(options: SidecarHostOptions): SidecarHost {
  return new SidecarHostImpl(options);
}

class SidecarHostImpl implements SidecarHost {
  private readonly log: (line: string) => void;
  private readonly controlRoute: string;
  private readonly protocolVersion: number;
  private readonly hello?: () => Record<string, unknown>;
  private readonly channels?: SidecarChannels;
  private readonly onCleanup?: () => void | Promise<void>;
  private readonly exit: (code: number) => void;
  private readonly maxFrameBytes: number;
  private readonly signals: boolean;
  private readonly stdin?: AsyncIterable<Uint8Array>;
  private readonly writer: LineWriter;
  private appControlCb?: (payload: string) => void;
  private channelCb?: (address: string, payload: string) => void;
  private shuttingDown = false;

  constructor(options: SidecarHostOptions) {
    this.log = options.log ?? ((line) => console.error(`[${options.appId}] ${line}`));
    this.controlRoute = options.controlRoute ?? PROCESS_ROUTE;
    this.protocolVersion = options.protocolVersion;
    this.hello = options.hello;
    this.channels = options.channels;
    this.onCleanup = options.onCleanup;
    this.exit = options.exit ?? ((code) => process.exit(code));
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
    this.signals = options.signals !== false;
    this.stdin = options.stdin;
    this.writer = new LineWriter(options.stdout ?? process.stdout, this.log);
  }

  start(): void {
    void readStdinLines({
      input: this.stdin ?? Bun.stdin.stream(),
      maxFrameBytes: this.maxFrameBytes,
      log: this.log,
      onLine: (line) => this.handleLine(line),
    })
      .then(() => this.shutdown(0))
      .catch((error) => {
        this.log(`stdin 读取失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        void this.shutdown(1);
      });

    if (!this.signals) return;
    for (const signal of ["SIGINT", "SIGTERM"] as const) {
      process.on(signal, () => {
        void this.shutdown(0);
      });
    }

    process.on("uncaughtException", (error) => {
      this.log(`uncaught exception: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
      void this.shutdown(1);
    });
  }

  handleLine(rawLine: string): void {
    const line = rawLine.replace(/\r$/, "");
    if (line.length === 0) return;
    // 分帧按 controlRoute（对齐 C++ SidecarRuntime::dispatchLine），不写死
    // parseFrame 的 /process 词汇——自定义 controlRoute 握手才配得上对。
    const frame = parseFrame(line, this.controlRoute);
    switch (frame.kind) {
      case "control":
        this.handleControl(frame.payload);
        return;
      case "host":
        // open/close 回调可异步：handleLine 保持同步，应答在回调 settle 后写出；
        // 兜住 reject 是为了不让未处理拒绝触发 uncaughtException → shutdown(1)
        void this.handleHost(frame.payload).catch((error) => {
          this.log(`/host 处理失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
        });
        return;
      case "data":
        // 地址原样（空串 = 公共频道也是原样），负载永不解释
        this.channelCb?.(frame.address, frame.payload);
        return;
    }
  }

  /** 控制路由：hello 是框架 op（历史例外留在应用控制路由），SDK 编排应答 */
  private handleControl(payload: string): void {
    // hello 的内容字段由应用提供。其余一律原样交应用——invalid JSON / unknown
    // op 的日志与应答词汇归应用（复用器），SDK 不代答、不重复解释。
    let request: unknown;
    try {
      request = JSON.parse(payload);
    } catch {
      // 不是合法 JSON：交应用按它的词汇应答
    }
    if (isRecord(request) && request.op === "hello") {
      // hello 回调抛错不能吞掉应答（评审 th_48TXF9）：宿主握手无超时，
      // 不应答会永远停在「running 但未 ready」。应答 ok:false 且不带
      // protocolVersion——宿主按版本不匹配走现成的握手失败路径
      //（kill + 拉黑 + exited(-1)），fail-fast 且日志落在宿主侧。
      let content: Record<string, unknown>;
      try {
        content = this.hello?.() ?? {};
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        this.log(`hello 内容回调抛错：${message}`);
        this.writeLine(frameLine(this.controlRoute, JSON.stringify({ op: "hello", ok: false, error: message })));
        return;
      }
      this.writeLine(
        frameLine(this.controlRoute, JSON.stringify({ op: "hello", ok: true, ...content, protocolVersion: this.protocolVersion })),
      );
      return;
    }
    this.appControlCb?.(payload);
  }

  /**
   * /host 编排：channel.open / channel.close 调应用的 channels 回调并应答
   * {op, address, ok, error?}；其余（含不是合法 JSON 的行、地址不是字符串）
   * 应答 ok:false——宿主对 /host 请求等的是应答，沉默会让它挂在「等 sidecar
   * 确认」上（hello 的教训，评审 th_48TXF9）。unknown op 的应答里 op 原样回显，
   * 读不出 op 时为 null。
   */
  private async handleHost(payload: string): Promise<void> {
    let request: unknown;
    try {
      request = JSON.parse(payload);
    } catch {
      // 不是合法 JSON：下面按 unknown op 应答
    }
    const record = isRecord(request) ? request : {};
    const op = typeof record.op === "string" ? record.op : null;
    if (op !== "channel.open" && op !== "channel.close") {
      await this.write(HOST_ROUTE, JSON.stringify({ op, ok: false, error: "unknown host op" }));
      return;
    }
    const address = record.address;
    if (typeof address !== "string") {
      await this.write(HOST_ROUTE, JSON.stringify({ op, address, ok: false, error: "address must be a string" }));
      return;
    }
    const channels = this.channels;
    const handler = channels?.[op === "channel.open" ? "open" : "close"];
    if (!channels || !handler) {
      await this.write(HOST_ROUTE, JSON.stringify({ op, address, ok: false, error: "channels not supported" }));
      return;
    }
    const params = isRecord(record.params) ? record.params : {};
    try {
      // this 绑回 channels 对象：应用用方法语法写字段时 this 不丢
      await handler.call(channels, address, params);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`${op}（${address}）回调抛错：${message}`);
      await this.write(HOST_ROUTE, JSON.stringify({ op, address, ok: false, error: message }));
      return;
    }
    await this.write(HOST_ROUTE, JSON.stringify({ op, address, ok: true }));
  }

  onAppControl(cb: (payload: string) => void): void {
    this.appControlCb = cb;
  }

  onChannelMessage(cb: (address: string, payload: string) => void): void {
    this.channelCb = cb;
  }

  async channelState(address: string, state: ChannelState, opts: ChannelStateOptions = {}): Promise<void> {
    // 键序即线协议键序（op, address, state, summary, lastActiveAt, data）；只带在场的键
    const notice: ChannelStateOp = { op: "channel.state", address, state };
    if (opts.summary !== undefined) notice.summary = opts.summary;
    if (opts.lastActiveAt !== undefined) notice.lastActiveAt = opts.lastActiveAt;
    if (opts.data !== undefined && Object.keys(opts.data).length > 0) notice.data = opts.data;
    await this.write(HOST_ROUTE, JSON.stringify(notice));
  }

  async emitEvent(name: string, opts: SidecarEventOptions = {}): Promise<void> {
    // 键序与在场键口径由 eventOp 单一出口（op, address, name, summary, data）
    await this.write(HOST_ROUTE, JSON.stringify(eventOp(name, opts)));
  }

  write(address: string, payload: string): Promise<void> {
    this.writer.write(frameLine(address, payload));
    return this.writer.flush();
  }

  writeLine(framedLine: string): void {
    this.writer.write(framedLine);
  }

  async shutdown(code: number): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.log("shutting down");
    await this.onCleanup?.();
    await this.writer.flush();
    this.exit(code);
  }
}
