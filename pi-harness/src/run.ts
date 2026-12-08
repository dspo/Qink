/**
 * `zu run`：协议 sidecar。通用进程机制（行写序列化 + drain 背压、stdin 分帧 +
 * 超限丢弃 + EOF 尾、hello 握手编排、shutdown、信号接线）在 @steer/sidecar-sdk
 * （docs/subapp-framework.md §7.2）；本文件只剩「createSidecarHost + Mux 装配」。
 * 会话路由 / 控制面语义 / 镜像 / 活动快照整体留应用侧（mux.ts）。
 *
 * stdout 只写协议，日志全走 stderr（docs/pi-harness-protocol.md §5）。
 * 单行上限 32 MiB，超长行记日志丢弃。stdin EOF：释放全部会话、冲刷
 * stdout、以退出码 0 退出。
 *
 * `bun run dev`、smoke-dist 与宿主拉起路径（裸 `zu`，无参数）零行为变化是
 * 硬验收；线协议逐字保持，stub/scripted 桩零改动。
 */

import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { PROTOCOL_VERSION } from "@steer/pi-contracts";
import { createSidecarHost } from "@steer/sidecar-sdk";
import { Mux, type SessionRuntime } from "./mux";
import { PiSessionRuntime, toWireEvent } from "./runtime";
import { parseSubagentMirrorAddress, SubagentMirror } from "./subagent-mirror";
import { createSubagentMirrorResolver } from "./subagents";
import { zuStateDir } from "./settings";
import { PI_SDK_VERSION } from "./version";

const log = (line: string): void => {
  console.error(`[pi-harness] ${line}`);
};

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
  // SDK 拥有进程机制；应用经回调供语义：hello 内容字段、控制面信纸
  // （mux.handleControl）、会话分发（mux.dispatchSession）、收尾清理。
  const host = createSidecarHost({
    appId: "pi",
    protocolVersion: PROTOCOL_VERSION,
    // hello 应答的应用内容：线协议字段 piVersion 归 pi 语义，SDK 只盖 protocolVersion
    hello: () => ({ piVersion: PI_SDK_VERSION }),
    log,
    onCleanup: async () => {
      mux.stopTimer();
      await mux.disposeAll();
    },
  });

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
    emit: (framedLine: string) => host.writeLine(framedLine),
    log,
    piVersion: PI_SDK_VERSION,
    onQuit: () => {
      void host.shutdown(0);
    },
  });

  host.onAppControl((letter) => mux.handleControl(letter));
  host.onSessionLine((id, letter) => mux.dispatchSession(id, letter));
  host.start();
}

// 直跑入口：`bun src/run.ts`（等价于裸 `zu` / `zu run`）。
if (import.meta.main) {
  void runRunProtocol(process.argv.slice(2));
}
