/**
 * piano 的进程入口：协议 sidecar。进程机制（分帧、hello 握手编排、/host 频道
 * op 编排、shutdown、信号接线）在 @steer/sidecar-sdk；本文件只剩装配：
 *
 *   env STEER_PIANO_STATE_DIR（专用覆盖，开发多实例隔离用）直取
 *   否则 env STEER_STATE_DIR（宿主注入）→ piano 状态根 <STEER_STATE_DIR>/piano
 *   （无该环境变量时回落 ~/.local/share/steer/piano）
 *   → openPianoHarness（onReport 转 {event:"report"} 进推送汇）
 *   → openPianoServer（协议主体在 src/server/，进程内可测）
 *   → createSidecarHost 接线：
 *       /process   → server.handleControl（应答行原样写回；hello 由 SDK 代答）
 *       /host      → SDK 编排（channel.open/close → server.openChannel/closeChannel）
 *       频道地址    → server.handleChannel（应答与 view/settled 推送经 events 汇）
 *
 * stdout 只写协议帧（地址 + 空格 + 负载，换行分帧），日志全走 stderr。
 * stdin EOF：仅关闭当前连接及所属频道。最后一个客户端离开后关闭共享服务。
 *
 * 多实例（同机多个 Steer：安装版 + 开发树等）：pi-durable 会话库是 SQLite 单写者
 * （无跨进程锁），所以同一 stateRoot 只允许一个独立的 daemon 打开库。
 * 所有 Steer 实例均通过 stdio↔socket 代理连接。daemon 对每条接入连接建一个独立
 * SidecarHost（共享同一个 piano/server；频道地址各客户端自铸互不重叠，推送按频道
 * 归属路由，/process 级事件广播）——多个 Steer 实例共用同一后端与会话库。
 *
 * selfcheck op 保留 spike 语义：进程内跑 src/smoke.ts 的完整场景（sqlite +
 * jsonl 各一遍），应答带每步 PASS/FAIL、时长与 RSS 峰值。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync, renameSync } from "node:fs";
import { spawn } from "node:child_process";
import { Database } from "bun:sqlite";
import { connect, createServer, type Socket } from "node:net";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { PROCESS_ROUTE, PROTOCOL_VERSION } from "@steer/protocol";
import {
  createSidecarHost,
  type SidecarHost,
} from "@steer/sidecar-sdk";
import { createEventSink } from "./server/events";
import { openPianoHarness, type PianoHarness } from "./harness";
import { nativesStatus } from "./natives";
import { openPianoServer, reportTo, SERVER_CONTEXT } from "./server";
import { PI_DURABLE_VERSION } from "./server/process";
import { runSmokeAll, type SmokeResult } from "./smoke";

const log = (line: string): void => {
  console.error(`[piano] ${line}`);
};

/**
 * 状态根：宿主向每个 sidecar 注入 STEER_STATE_DIR（steer::host::stateRoot()），
 * piano 的会话库在 <STEER_STATE_DIR>/piano/sessions.sqlite；直跑（无宿主）回落
 * ~/.local/share/steer/piano。docs/piano-protocol.md §8。
 */
export function pianoStateRoot(env: NodeJS.ProcessEnv = process.env): string {
  // 专用覆盖键（开发多实例 / 隔离验收）：直接指定 piano 状态根（会话库所在目录），
  // 不动宿主 ~/.steer 的其余状态（布局/侧栏照常共享）
  const pianoDir = env.STEER_PIANO_STATE_DIR;
  if (pianoDir !== undefined && pianoDir !== "") return pianoDir;
  const stateDir = env.STEER_STATE_DIR;
  if (stateDir !== undefined && stateDir !== "") return join(stateDir, "piano");
  return join(homedir(), ".local", "share", "steer", "piano");
}

// ── 多实例：daemon 选主锁 + socket 地址 ────────────────────────────────────

const HARNESS_LOCK = "harness.lock";
const HARNESS_SOCKET = "harness.sock";

function pidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/**
 * 独立 SQLite 文件上的写事务由 OS 在进程退出时释放。整个服务周期持锁，
 * 包括检查与替换旧版 pid 文件、启动、关闭和清理 socket 的过程。
 */
export function acquireDaemonLock(lockPath: string): (() => void) | undefined {
  const lease = new Database(`${lockPath}.sqlite`);
  try {
    lease.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
    if (existsSync(lockPath)) {
      const pid = Number(readFileSync(lockPath, "utf8").trim());
      if (!Number.isSafeInteger(pid) || pid <= 0 || pidAlive(pid)) {
        lease.close();
        return undefined;
      }
    }
    const temp = `${lockPath}.${process.pid}`;
    writeFileSync(temp, String(process.pid), { mode: 0o600 });
    renameSync(temp, lockPath);
    return () => {
      try { unlinkSync(lockPath); } finally { lease.close(); }
    };
  } catch (error) {
    lease.close();
    if ((error as NodeJS.ErrnoException).code === "SQLITE_BUSY") return undefined;
    throw error;
  }
}

function connectSocket(socketPath: string): Promise<Socket | null> {
  return new Promise((resolve) => {
    const socket = connect(socketPath);
    const onError = (): void => {
      socket.destroy();
      resolve(null);
    };
    socket.once("error", onError);
    socket.once("connect", () => {
      socket.off("error", onError);
      resolve(socket);
    });
  });
}

/** 等 daemon 的 socket 就绪（另一个实例可能刚抢到锁、正在起库） */
async function waitConnect(socketPath: string, timeoutMs: number): Promise<Socket | null> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const socket = await connectSocket(socketPath);
    if (socket !== null) return socket;
    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** stdio ↔ daemon socket 透明代理：字节原样转发（协议是行分帧，不需理解内容） */
function proxyToDaemon(socket: Socket): void {
  // Both pipes obey stream backpressure. Let pending stdout writes drain.
  socket.pipe(process.stdout, { end: false });
  process.stdin.pipe(socket);
  process.stdout.once("error", () => socket.destroy());
  socket.on("error", () => { process.exitCode = 1; });
  socket.once("close", () => {
    if (!process.stdin.readableEnded) process.exitCode = 1;
    process.stdin.unpipe(socket);
    process.stdin.pause();
  });
}

/** selfcheck：进程内完整场景（sqlite + jsonl），应答带步骤、时长、RSS 峰值与 natives 装载状态。 */
async function selfcheck(): Promise<{
  ok: boolean;
  results: SmokeResult[];
  durationMs: number;
  rssPeakBytes: number;
  rssBytes: number;
  natives: ReturnType<typeof nativesStatus>;
}> {
  const started = Date.now();
  let rssPeakBytes = 0;
  const sampler = setInterval(() => {
    rssPeakBytes = Math.max(rssPeakBytes, process.memoryUsage.rss());
  }, 50);
  try {
    const results = await runSmokeAll((line) => console.error(line));
    return {
      ok: results.every((result) => result.ok),
      results,
      durationMs: Date.now() - started,
      rssPeakBytes,
      rssBytes: process.memoryUsage.rss(),
      natives: nativesStatus(),
    };
  } finally {
    clearInterval(sampler);
  }
}

async function bootstrap(): Promise<void> {
  // OAuth 流（anthropic / codex / copilot … 的登录与刷新）静态打进单文件产物：
  // pi-ai 缺省经变量 specifier 动态 import 包内文件，编译产物里落到 $bunfs
  // 虚拟路径解析不到（实跑：github-copilot 刷新报 Cannot find module
  // github-copilot.ts）。须在任何登录/刷新之前注册。
  registerBunOAuthFlows();
  const stateRoot = pianoStateRoot();
  const lockPath = join(stateRoot, HARNESS_LOCK);
  const socketPath = process.platform === "win32"
    ? `\\\\.\\pipe\\steer-piano-${Bun.hash(stateRoot)}` : join(stateRoot, HARNESS_SOCKET);

  // 锁在 <stateRoot>/piano/ 下：目录可能还没建（openPianoHarness 才 mkdir）
  mkdirSync(stateRoot, { recursive: true });
  // 宿主超时会杀整个进程组。连首个窗口也只持有代理，daemon 在独立进程组。
  if (!process.argv.includes("--piano-daemon")) {
    let socket = await connectSocket(socketPath);
    if (!socket) {
      const args = Bun.main === process.execPath || Bun.main.includes("$bunfs") ? [] : [Bun.main];
      const child = spawn(process.execPath, [...args, "--piano-daemon"], {
        detached: true, stdio: "ignore", windowsHide: true,
      });
      child.on("error", error => log(`daemon 启动失败：${error.message}`));
      child.unref();
      socket = await waitConnect(socketPath, 15_000);
    }
    if (socket === null) {
      log(`已有 piano harness 占用会话库（${lockPath}），但 ${socketPath} 未就绪`);
      process.exit(1);
    }
    log(`接入已有 piano harness daemon（${socketPath}）`);
    proxyToDaemon(socket);
    return;
  }

  const release = acquireDaemonLock(lockPath);
  if (!release) return;
  // 本进程 = daemon：独占会话库，监听 socket 服务其它 Steer 实例
  const cleanupFiles = (): void => {
    try {
      unlinkSync(socketPath);
    } catch {
      // 无文件
    }
    release();
  };
  process.once("exit", cleanupFiles);
  if (existsSync(socketPath)) {
    try {
      unlinkSync(socketPath);
    } catch {
      // 无文件
    }
  }

  log(`打开 piano：stateRoot=${stateRoot}（daemon ${socketPath}）`);
  // 推送汇先行：open 期间的 onReport 也进汇（订阅前的消息被丢弃，stderr 留痕）
  const events = createEventSink();
  let piano: PianoHarness | undefined;
  try {
    // economizer 配置由 openPianoHarness 统一解析：<agentDir>/economizer.json <
    // STEER_ECONOMIZER_* 环境变量 < 显式 options（默认 microskills=off / toolprune=on /
    // loopguard=on，对齐 TokenEconomizer plugin 默认）。
    piano = await openPianoHarness({
      stateRoot,
      onReport: (report) => {
        log(`report：${JSON.stringify(report).slice(0, 300)}`);
        reportTo(events)(report);
      },
    });
    const server = openPianoServer(piano, { events, selfcheck, log });

    // 一个客户端 = 一个 SidecarHost，共享同一个 piano/server。频道地址由各客户端
    // 宿主各自铸（uuid），互不重叠；推送按频道归属路由，/process 级事件广播。
    const clients = new Set<SidecarHost>();
    let idle: ReturnType<typeof setTimeout> | undefined;
    let stopping = false;
    const stop = async (): Promise<void> => {
      if (stopping) return;
      stopping = true;
      clearTimeout(idle);
      netServer.close();
      await Promise.allSettled([...clients].map(client => client.shutdown(0)));
      await server.close();
      await piano?.close(SERVER_CONTEXT);
      process.exit(0);
    };
    const createClientHost = (socket: Socket): SidecarHost => {
      const owned = new Set<string>();
      let unsubscribe: () => void = () => undefined;
      const host = createSidecarHost({
        appId: "piano",
        protocolVersion: PROTOCOL_VERSION,
        hello: () => ({ pianoDurableVersion: PI_DURABLE_VERSION, pianoProtocol: PROTOCOL_VERSION }),
        channels: {
          open: (address) => {
            owned.add(address);
            server.openChannel(address);
          },
          close: (address) => {
            owned.delete(address);
            void server.closeChannel(address);
          },
        },
        log,
        signals: false,
        stdin: socket,
        stdout: socket,
        exit: () => {
          socket.end();
          clients.delete(host);
          if (!stopping && !clients.size) idle = setTimeout(stop, 500);
        },
        onCleanup: async () => {
          unsubscribe();
          for (const address of [...owned]) await server.closeChannel(address).catch(() => undefined);
          owned.clear();
        },
      });
      // /process：应答行原样写回；hello 不归本服务（SDK 已代答）
      host.onAppControl((payload) => {
        void server
          .handleControl(payload)
          .then((reply) => {
            if (reply !== undefined) return host.write(PROCESS_ROUTE, reply);
            return undefined;
          })
          .catch((error: unknown) => log(`/process 处理失败：${String(error)}`));
      });
      // 频道数据面：应答与 view/settled 推送都经 events 汇（FIFO，写序 = 推送序）
      host.onChannelMessage((address, payload) => {
        server.handleChannel(address, payload).catch((error: unknown) => log(`频道 ${address} 处理失败：${String(error)}`));
      });
      // 推送汇 → 本客户端：频道推送只投给开了该频道的客户端；/process 级事件广播
      unsubscribe = server.events.subscribe((message) => {
        const broadcast = message.address === PROCESS_ROUTE;
        if (!broadcast && !owned.has(message.address)) return;
        host.write(message.address, message.payload).catch((error: unknown) => log(`推送写失败：${String(error)}`));
      });
      return host;
    };

    const netServer = createServer((socket: Socket) => {
      clearTimeout(idle);
      const host = createClientHost(socket);
      clients.add(host);
      host.start();
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve, reject) => {
      netServer.once("error", reject);
      netServer.listen(socketPath, () => {
        netServer.off("error", reject);
        idle = setTimeout(stop, 15_000);
        resolve();
      });
    });
    process.once("SIGTERM", stop);
    process.once("SIGINT", stop);
    log(`harness daemon 监听：${socketPath}`);
  } catch (error) {
    log(`启动失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    if (piano !== undefined) await piano.close(SERVER_CONTEXT).catch(() => undefined);
    process.exit(1);
  }
}

if (import.meta.main) {
  void bootstrap();
}
