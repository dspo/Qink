/**
 * `zu run`：协议 sidecar。通用进程机制（行写序列化 + drain 背压、stdin 分帧 +
 * 超限丢弃 + EOF 尾、hello 握手编排、/host 频道 op 编排（channel.open /
 * channel.close 的应答）、shutdown、信号接线）在 @steer/sidecar-sdk
 * （docs/subapp-framework.md §7.2）；本文件只剩「createSidecarHost + Mux 装配」。
 * 频道表 / 开关与状态报告的语义 / 镜像 / 活动快照整体留应用侧（mux.ts）。
 *
 * 线协议 v3：帧 = 频道地址 + 空格 + 负载，地址即频道地址（Pi 的会话 id，没有
 * /sessions/ 前缀）；open/close 是 /host 的频道 op，装载与运行态经 /host 的
 * channel.state 报告；控制路由 /process 只剩 hello。
 *
 * stdout 只写协议，日志全走 stderr（docs/pi-harness-protocol.md §5）。
 * 单行上限 32 MiB，超长行记日志丢弃。stdin EOF：释放全部会话、冲刷
 * stdout、以退出码 0 退出。
 *
 * `bun run dev`、smoke-dist 与宿主拉起路径（裸 `zu`，无参数）零行为变化是
 * 硬验收；线协议是 v3（见上），script/ 的 stub/scripted 桩与宿主夹具随协议同改。
 */

import "./pi-env";
import { enterRunCwd } from "./pi-env";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { PROTOCOL_VERSION } from "@steer/pi-contracts";
import { createSidecarHost } from "@steer/sidecar-sdk";
import { Mux, type SessionRuntime } from "./mux";
import { PiSessionRuntime, settleSharedModelRuntimeCredentials, toWireEvent } from "./runtime";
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
  // SDK 拥有进程机制；应用经回调供语义：hello 内容字段、频道 op（复用器的
  // handleHostOp：resolve 即 ok、抛错即 ok:false）、数据面分发
  // （mux.dispatchSession）、收尾清理。mux 在下面建，回调只在 start() 之后被
  // 调到，闭包里引用它是安全的。
  const host = createSidecarHost({
    appId: "pi",
    protocolVersion: PROTOCOL_VERSION,
    // hello 应答的应用内容：线协议字段 piVersion 归 pi 语义，SDK 只盖 protocolVersion
    hello: () => ({ piVersion: PI_SDK_VERSION }),
    channels: {
      open: (address, params) => mux.handleHostOp("channel.open", address, params),
      close: (address, params) => mux.handleHostOp("channel.close", address, params),
    },
    log,
    onCleanup: async () => {
      mux.stopTimer();
      try {
        await mux.disposeAll();
      } finally {
        await settleSharedModelRuntimeCredentials();
      }
    },
  });

  const mux = new Mux({
    factory: (address, cwd, out, onProgress): Promise<SessionRuntime> =>
      // 生产路径有宿主页面：需要判定项目信任时经 confirm 问用户（在装配期间
      // 发出，复用器会在 open 应答之前把它送到页面）。
      PiSessionRuntime.attach({ id: address, cwd, out, log, askProjectTrust: true, onProgress }),
    // 只读镜像通道：`<captainId>/<runId>` 一类含 `/` 的地址（docs/
    // pi-harness-protocol.md §4.2）。地址不合法就交回复用器的硬闸（invalid
    // session id），绝不把这种地址递进 factory——那会在默认会话根下 create 出一条
    // 不存在的空会话。镜像只查已活着的 captain，不为查看拉起 runtime。
    mirror: (address, out, ctx) => {
      if (!parseSubagentMirrorAddress(address)) return undefined;
      return SubagentMirror.create({
        id: address,
        out,
        log,
        toWireEvent,
        resolve: createSubagentMirrorResolver({
          // 状态根按次读环境变量，与 runtime.attach 同一口径（STEER_STATE_DIR）
          stateDir: () => zuStateDir(getAgentDir()),
          captain: (captainAddress) => ctx.peek(captainAddress)?.subagentMirror,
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

  // 数据面：信封地址（"" = 公共频道）+ 负载原样交复用器
  host.onChannelMessage((address, payload) => mux.dispatchSession(address, payload));
  // 控制路由只剩 hello（SDK 已编排）；旧词的 open/close/status 若再来只记日志——
  // 它们的应答面已随频道化退役，沉默之外至少留一条线索
  host.onAppControl((payload) => log(`/process 只剩 hello，忽略：${payload.slice(0, 200)}`));
  host.start();
}

// 直跑入口：`bun src/run.ts`（等价于裸 `zu` / `zu run`）。
if (import.meta.main) {
  // 直跑入口与裸 `zu` / `zu run` 等价：import 顺序保住 pi-env 先求值，
  // run 的工作目录（default 会话的 cwd）进家目录
  if (process.argv.length <= 2) enterRunCwd();
  void runRunProtocol(process.argv.slice(2));
}
