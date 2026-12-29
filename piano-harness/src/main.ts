/**
 * piano 的进程入口：协议 sidecar。进程机制（分帧、hello 握手编排、/host 频道
 * op 编排、shutdown、信号接线）在 @steer/sidecar-sdk；本文件只剩装配：
 *
 *   env STEER_STATE_DIR（宿主注入）→ piano 状态根 <STEER_STATE_DIR>/piano
 *   （无该环境变量时回落 ~/.local/share/steer/piano）
 *   → openPianoHarness（onReport 转 {event:"report"} 进推送汇）
 *   → openPianoServer（协议主体在 src/server/，进程内可测）
 *   → createSidecarHost 接线：
 *       /process   → server.handleControl（应答行原样写回；hello 由 SDK 代答）
 *       /host      → SDK 编排（channel.open/close → server.openChannel/closeChannel）
 *       频道地址    → server.handleChannel（应答与 view/settled 推送经 events 汇）
 *
 * stdout 只写协议帧（地址 + 空格 + 负载，换行分帧），日志全走 stderr。
 * stdin EOF：SDK shutdown → onCleanup 关 harness（harness.close）→ 退出码 0。
 *
 * selfcheck op 保留 spike 语义：进程内跑 src/smoke.ts 的完整场景（sqlite +
 * jsonl 各一遍），应答带每步 PASS/FAIL、时长与 RSS 峰值。
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { registerBunOAuthFlows } from "@earendil-works/pi-ai/bun-oauth";
import { PROCESS_ROUTE, PROTOCOL_VERSION } from "@steer/protocol";
import { createSidecarHost } from "@steer/sidecar-sdk";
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
  const stateDir = env.STEER_STATE_DIR;
  if (stateDir !== undefined && stateDir !== "") return join(stateDir, "piano");
  return join(homedir(), ".local", "share", "steer", "piano");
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
  log(`打开 piano：stateRoot=${stateRoot}`);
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

    const host = createSidecarHost({
      appId: "piano",
      protocolVersion: PROTOCOL_VERSION,
      hello: () => ({ pianoDurableVersion: PI_DURABLE_VERSION, pianoProtocol: PROTOCOL_VERSION }),
      channels: {
        open: (address) => {
          server.openChannel(address);
        },
        close: (address) => server.closeChannel(address),
      },
      log,
      onCleanup: async () => {
        await server.close();
        if (piano !== undefined) {
          await piano.close(SERVER_CONTEXT).catch((error: unknown) => log(`harness.close 失败：${String(error)}`));
        }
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
    // 推送汇 → stdout：汇序即写序（LineWriter FIFO）
    server.events.subscribe((message) => {
      host.write(message.address, message.payload).catch((error: unknown) => log(`推送写失败：${String(error)}`));
    });

    host.start();
  } catch (error) {
    log(`启动失败：${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    if (piano !== undefined) await piano.close(SERVER_CONTEXT).catch(() => undefined);
    process.exit(1);
  }
}

if (import.meta.main) {
  void bootstrap();
}
