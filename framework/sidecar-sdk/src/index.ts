/**
 * `@steer/sidecar-sdk`：Bun sidecar 后端进程的通用入口机制
 * （docs/subapp-framework.md §7.2）。服务对象是 sidecar 进程，不是页面。
 *
 * 进 SDK 的（与具体应用无关）：
 * - 行写序列化 + drain 背压 + flush（LineWriter）；
 * - stdin 分帧 + 超限丢弃 + EOF 尾（readStdinLines）；
 * - hello 握手编排：host 发控制路由 op:hello → SDK 调应用提供的内容字段 →
 *   拼 {op:"hello", ok:true, ...内容, protocolVersion} 写回（hello 是历史例外，
 *   留在应用控制路由 /process，§5.2）；
 * - shutdown 编排（幂等：应用清理 → flush → exit）与信号接线
 *   （SIGINT/SIGTERM → 0，uncaughtException → 1）。
 *
 * 留应用侧的：会话路由、控制面 open/close/status/progress/activity 语义、
 * 镜像、活动快照、业务计数——SDK 只认信封与框架 op，应用负载永不解释
 * （盲透传宪法）。非 hello 的控制信纸**原样**交应用回调：invalid JSON 与
 * unknown op 的应答词汇是应用语义，SDK 不代答。
 *
 * 指标推送（pushMetric / /host metrics）不在本 SDK 面：宿主 /host 拦截与
 * MetricsBus 随 PR-M1 落地，API 未经消费验证不先发（docs §11.4，评审 th_4RHEHP）。
 */

import {
  MAX_FRAME_BYTES,
  PROCESS_ROUTE,
  frameLine,
  parseFrame,
} from "@steer/protocol";
import { LineWriter, type LineWriterOutput } from "./line-writer";
import { readStdinLines } from "./stdin";

export { LineWriter, type LineWriterOutput } from "./line-writer";
export { readStdinLines, type StdinFramerOptions } from "./stdin";

export interface SidecarHostOptions {
  /** 应用标识（缺省日志前缀用；日志走 stderr 是约定不是 op） */
  appId: string;
  /** hello 应答的 protocolVersion 字段（框架字段，SDK 盖戳） */
  protocolVersion: number;
  /**
   * 应用控制路由，缺省 "/process"。驱动**入站识别**（信封头 === controlRoute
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
}

export interface SidecarHost {
  /** 启动 stdin 分帧循环 + 信号接线（SIGINT/SIGTERM/uncaughtException） */
  start(): void;
  /** 入站一行：\r 修剪 + 跳空行 + 分帧 + hello 编排 + 应用回调 */
  handleLine(line: string): void;
  /** 应用控制面回调：非 hello 的控制信纸原样交付（SDK 不解释应用词汇） */
  onAppControl(cb: (letter: string) => void): void;
  /** 会话行回调：信封上的会话 id + 信纸 */
  onSessionLine(cb: (sessionId: string, letter: string) => void): void;
  /** 出站一帧：序列化 + drain 背压；Promise 在本行写完时 resolve */
  write(route: string, letter: string): Promise<void>;
  /** 出站已带信封的行（应用复用器的 emit 接缝：归属由应用保证，SDK 只串行写） */
  writeLine(framedLine: string): void;
  /** 幂等收尾：应用清理 → flush → exit */
  shutdown(code: number): Promise<void>;
}

export function createSidecarHost(options: SidecarHostOptions): SidecarHost {
  return new SidecarHostImpl(options);
}

class SidecarHostImpl implements SidecarHost {
  private readonly log: (line: string) => void;
  private readonly controlRoute: string;
  private readonly protocolVersion: number;
  private readonly hello?: () => Record<string, unknown>;
  private readonly onCleanup?: () => void | Promise<void>;
  private readonly exit: (code: number) => void;
  private readonly maxFrameBytes: number;
  private readonly stdin?: AsyncIterable<Uint8Array>;
  private readonly writer: LineWriter;
  private appControlCb?: (letter: string) => void;
  private sessionCb?: (sessionId: string, letter: string) => void;
  private shuttingDown = false;

  constructor(options: SidecarHostOptions) {
    this.log = options.log ?? ((line) => console.error(`[${options.appId}] ${line}`));
    this.controlRoute = options.controlRoute ?? PROCESS_ROUTE;
    this.protocolVersion = options.protocolVersion;
    this.hello = options.hello;
    this.onCleanup = options.onCleanup;
    this.exit = options.exit ?? ((code) => process.exit(code));
    this.maxFrameBytes = options.maxFrameBytes ?? MAX_FRAME_BYTES;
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
    // 入站控制路由识别按 controlRoute（对齐 C++ SidecarRuntime::dispatchLine），
    // 不写死 parseFrame 的 /process 词汇——自定义 controlRoute 握手才配得上对。
    const sp = line.indexOf(" ");
    const head = sp < 0 ? line : line.slice(0, sp);
    if (head === this.controlRoute) {
      const letter = sp < 0 ? "" : line.slice(sp + 1);
      // hello 是框架 op（历史例外留在应用控制路由）：SDK 编排应答，内容字段
      // 由应用提供。其余一律原样交应用——invalid JSON / unknown op 的日志与
      // 应答词汇归应用（复用器），SDK 不代答、不重复解释。
      let request: unknown;
      try {
        request = JSON.parse(letter);
      } catch {
        // 不是合法 JSON：交应用按它的词汇应答
      }
      if (typeof request === "object" && request !== null && (request as { op?: unknown }).op === "hello") {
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
      this.appControlCb?.(letter);
      return;
    }
    const parsed = parseFrame(line);
    this.sessionCb?.(parsed.sessionId as string, parsed.letter);
  }

  onAppControl(cb: (letter: string) => void): void {
    this.appControlCb = cb;
  }

  onSessionLine(cb: (sessionId: string, letter: string) => void): void {
    this.sessionCb = cb;
  }

  write(route: string, letter: string): Promise<void> {
    this.writer.write(frameLine(route, letter));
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
