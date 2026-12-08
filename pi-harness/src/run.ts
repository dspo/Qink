/**
 * `zu run`：协议 sidecar。进程接线：stdin 上一行一帧 → 复用器；复用器出站 →
 * stdout 一次一行。
 *
 * stdout 只写协议，日志全走 stderr（docs/pi-harness-protocol.md §5）。
 * 单行上限 32 MiB，超长行记日志丢弃。stdin EOF：释放全部会话、冲刷
 * stdout、以退出码 0 退出。
 *
 * 从 main.ts 原样迁入（main.ts 瘦身为 zu 的子命令分发表）；`bun run dev`、
 * smoke-dist 与宿主拉起路径（裸 `zu`，无参数）零行为变化是硬验收。
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { MAX_FRAME_BYTES } from "@steer/pi-contracts";
import { Mux, type SessionRuntime } from "./mux";
import { PiSessionRuntime, toWireEvent } from "./runtime";
import { parseSubagentMirrorAddress, SubagentMirror } from "./subagent-mirror";
import { createSubagentMirrorResolver } from "./subagents";
import { zuStateDir } from "./settings";
import { PI_SDK_VERSION } from "./version";

const log = (line: string): void => {
  console.error(`[pi-harness] ${line}`);
};

/** 同一时刻只写完整的一行，写不完要等（drain 背压），不丢行 */
class LineWriter {
  private tail: Promise<void> = Promise.resolve();

  write(line: string): void {
    this.tail = this.tail.then(
      () =>
        new Promise<void>((resolve, reject) => {
          const chunk = line + "\n";
          if (process.stdout.write(chunk)) {
            resolve();
          } else {
            process.stdout.once("drain", resolve);
          }
        }),
      // 写失败不该让进程崩在这里，记日志继续
    ).catch((error) => {
      log(`stdout 写入失败：${error instanceof Error ? error.message : String(error)}`);
    });
  }

  /** 等排队中的行全部写完 */
  flush(): Promise<void> {
    return this.tail;
  }
}

// ── 入口 ────────────────────────────────────────────────────────────

/**
 * 进入 run 协议模式。协议路径在 shutdown() 里 process.exit 收尾，本函数的
 * 返回 Promise 不会 resolve；多余的参数按用法错误拒绝（exit 2）。
 */
export function runRunProtocol(argv: string[]): Promise<number> {
  if (argv.length > 0) {
    process.stderr.write(
      `${JSON.stringify({
        type: "error",
        code: "usage",
        message: `zu run 不接受参数，收到：${argv.join(" ")}`,
        detail: "子命令：run, launch, models, send, dispatch, help, version",
      })}\n`,
    );
    return Promise.resolve(2);
  }
  startProtocolLoop();
  // shutdown() 以 process.exit 收尾；挂住调用方，不让它继续走分发表。
  return new Promise<number>(() => {});
}

function startProtocolLoop(): void {
  const writer = new LineWriter();

  const mux = new Mux({
    factory: (id, cwd, out, onProgress): Promise<SessionRuntime> =>
      // 生产路径有宿主页面：需要判定项目信任时经 confirm 问用户（在装配期间
      // 发出，复用器会在 open 应答之前把它送到页面）。
      PiSessionRuntime.attach({ id, cwd, out, log, askProjectTrust: true, onProgress }),
    // 只读镜像通道：`subsession:<captainId>/<runId>` 一类的带 `:` 地址（docs/
    // pi-harness-protocol.md §4.2）。地址不合法就交回复用器的硬闸（invalid
    // session id），绝不把这种 id 递进 factory——那会在默认会话根下 create 出一条
    // 不存在的空会话。镜像只查已活着的 captain，不为查看拉起 runtime。
    mirror: (id, out, ctx) => {
      if (!parseSubagentMirrorAddress(id)) return undefined;
      return SubagentMirror.create({
        id,
        out,
        log,
        toWireEvent,
        resolve: createSubagentMirrorResolver({
          // 状态根按次读环境变量，与 runtime.attach 同一口径（STEER_STATE_DIR）
          stateDir: () => zuStateDir(getAgentDir()),
          captain: (captainId) => ctx.peek(captainId)?.subagentMirror,
        }),
      });
    },
    emit: (framedLine: string) => writer.write(framedLine),
    log,
    piVersion: PI_SDK_VERSION,
    onQuit: () => {
      void shutdown(0);
    },
  });

  let shuttingDown = false;

  /** 收尾：释放全部会话、冲刷 stdout、退出 */
  async function shutdown(code: number): Promise<void> {
    if (shuttingDown) return;
    shuttingDown = true;
    log("shutting down");
    mux.stopTimer();
    await mux.disposeAll();
    await writer.flush();
    process.exit(code);
  }

  // ── stdin：一行一帧，32 MiB 上限 ──────────────────────────────

  async function readStdin(): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    let dropping = false; // 超长行的余部：丢弃直到下一个换行
    for await (const chunk of Bun.stdin.stream()) {
      buffer += decoder.decode(chunk, { stream: true });
      for (;;) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (dropping) {
          dropping = false;
          continue;
        }
        try {
          mux.handleLine(line);
        } catch (error) {
          log(`处理入站行出错：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (buffer.length > MAX_FRAME_BYTES) {
        log(`入站行超过 ${MAX_FRAME_BYTES} 字节上限，丢弃该行`);
        buffer = "";
        dropping = true;
      }
    }
    const tail = buffer + decoder.decode();
    if (tail.length > 0 && !dropping) {
      if (tail.length > MAX_FRAME_BYTES) {
        log("入站行超过上限（EOF 前无换行），丢弃");
      } else {
        mux.handleLine(tail);
      }
    }
    log("stdin EOF");
    await shutdown(0);
  }

  void readStdin().catch((error) => {
    log(`stdin 读取失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    void shutdown(1);
  });

  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.on(signal, () => {
      void shutdown(0);
    });
  }

  process.on("uncaughtException", (error) => {
    log(`uncaught exception: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    void shutdown(1);
  });
}

// 直跑入口：`bun src/run.ts`（等价于裸 `zu` / `zu run`）。
if (import.meta.main) {
  void runRunProtocol(process.argv.slice(2));
}
