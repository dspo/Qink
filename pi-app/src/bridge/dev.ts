/**
 * 开发桥：不在 Qt 宿主里时（普通浏览器的 Vite dev server），经本地开发夹具
 * 与脚本化 Pi 后端对话——接口与真桥、测试假桥同形（SessionBridge）。
 * 夹具（pi-app/dev/harness-server.mjs）扮演宿主：懒启动后端、hello/open
 * 握手、路由信封、排队与重放；本模块只管 WS 与 URL 参数。
 *
 * 只允许在开发构建里进包：store 的 bindBridgeFromHost 在 import.meta.env.DEV
 * 分支动态 import 本模块，生产构建整棵摇掉（验证：dist 里 grep 不到
 * dev-harness / 5179 特征串）。
 *
 * URL 参数：
 *   ?session=  Pi 会话 id（缺省 dev-session）
 *   ?cwd=      会话工作目录（缺省 /tmp）
 *   ?dark=1    强制深色；?dark=0 强制浅色；都没有则跟随浏览器的
 *              prefers-color-scheme，变化时经 onDarkChanged 通知
 *              （仅开发夹具如此；生产页面只读桥的 dark，纪律不变）
 *   ?reset=1   连上夹具先发 {"op":"reset"}，换一个干净的后端
 *   ?harness=<port>  夹具的端口（缺省 5179）：并行开发时每个 worktree 各起
 *              一个夹具（STEER_DEV_HARNESS_PORT），页面指到自己的那一个
 */
import type { BootState, SessionBridge } from "./types";

/** 夹具的缺省 WS 地址（bun run dev:harness 的监听处） */
const DEFAULT_DEV_HARNESS_URL = "ws://127.0.0.1:5179";

/** 夹具的 WS 地址：`?harness=<port>` 指到别的夹具，其余（缺省、非纯数字）走缺省端口 */
function devHarnessUrl(): string {
  const port = new URLSearchParams(window.location.search).get("harness");
  return port && /^\d{1,5}$/.test(port) ? `ws://127.0.0.1:${port}` : DEFAULT_DEV_HARNESS_URL;
}

type LineHandler = (jsonLine: string) => void;
type ExitHandler = (exitCode: number) => void;
type ReasonHandler = (reason: string) => void;
type DarkHandler = (dark: boolean) => void;
type BootHandler = (state: BootState | null) => void;

type DevServerMessage =
  | { op: "ready" }
  | { op: "line"; line: string }
  | { op: "openFailed"; reason: string }
  | { op: "backendExited"; exitCode: number }
  | { op: "bootProgress"; state: BootState };

/** 连上开发夹具并绑定会话。连不上（没起 dev:harness）时 reject，错误信息写明怎么起。 */
export function connectDevBridge(): Promise<SessionBridge> {
  const params = new URLSearchParams(window.location.search);
  const sessionId = params.get("session") ?? "dev-session";
  const cwd = params.get("cwd") ?? "/tmp";
  const darkOverride = params.get("dark");
  const forceDark = darkOverride === "1" ? true : darkOverride === "0" ? false : null;

  return new Promise<SessionBridge>((resolve, reject) => {
    let socket: WebSocket;
    try {
      socket = new WebSocket(devHarnessUrl());
    } catch (failure) {
      reject(failureOf(failure));
      return;
    }
    let settled = false;
    // 连不上夹具：error/close 时 reject（resolved 之后再断开是另一回事，见 onclose）
    socket.onerror = () => {
      if (settled) return;
      settled = true;
      reject(failureOf(undefined, devHarnessUrl()));
    };
    socket.onopen = () => {
      if (settled) return;
      settled = true;
      resolve(wireBridge(socket, { sessionId, cwd, forceDark, reset: params.get("reset") === "1" }));
    };
  });
}

function failureOf(failure: unknown, url: string = DEFAULT_DEV_HARNESS_URL): Error {
  return new Error(`开发夹具没连上（${url}）：先运行 bun run dev:harness（或 bun run dev:all）。${failure instanceof Error ? failure.message : ""}`);
}

/** WS 已开：发 bind（?reset=1 先 reset），把服务端消息接到 SessionBridge 的信号上 */
function wireBridge(
  socket: WebSocket,
  options: { sessionId: string; cwd: string; forceDark: boolean | null; reset: boolean },
): SessionBridge {
  const lineHandlers: LineHandler[] = [];
  const exitHandlers: ExitHandler[] = [];
  const openFailedHandlers: ReasonHandler[] = [];
  const darkHandlers: DarkHandler[] = [];
  const bootLiveHandlers: BootHandler[] = [];
  const bootFactHandlers: BootHandler[] = [];
  // 附着进度现值：夹具转发控制面 progress；**open ok（ready）不清空**——与
  // 宿主同语义（PiSessionLink：open 成功时保留现值，横幅明细靠它跨页重连回放，
  // 清了 dev 就看不到本仓「事实跨重连保留」的行为）；后端没了才清
  let bootState: BootState | null = null;

  if (options.reset) socket.send(JSON.stringify({ op: "reset" }));
  socket.send(JSON.stringify({ op: "bind", sessionId: options.sessionId, cwd: options.cwd }));

  socket.onmessage = (event) => {
    let message: DevServerMessage;
    try {
      message = JSON.parse(String(event.data));
    } catch {
      return; // 夹具只发 JSON；不是就当没有
    }
    switch (message?.op) {
      case "line":
        for (const handler of [...lineHandlers]) handler(message.line);
        return;
      case "openFailed":
        for (const handler of [...openFailedHandlers]) handler(String(message.reason));
        return;
      case "backendExited":
        for (const handler of [...exitHandlers]) handler(Number(message.exitCode));
        return;
      case "bootProgress":
        bootState = message.state;
        for (const handler of [...bootLiveHandlers]) handler(bootState);
        for (const handler of [...bootFactHandlers]) handler(bootState);
        return;
      default:
        // ready = open ok：会话就绪，宿主的 bootState 保留现值不动（见上），
        // 这里同样不消费——页面的播报只收活阶段、本就不靠 ready 撤下
        return;
    }
  };
  // 建立后 WS 断开＝夹具进程没了：按宿主语义报启动失败（-1），页面转「中断」态；
  // 后端没了也清现值（Host 侧 backendExited 同样 clearBootState）
  socket.onclose = () => {
    const cleared = bootState !== null;
    bootState = null;
    if (cleared)
      for (const handler of [...bootLiveHandlers]) handler(null);
    for (const handler of [...exitHandlers]) handler(-1);
  };

  // 主题：?dark= 强制；否则跟随系统的 prefers-color-scheme（仅开发夹具）
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const dark = () => (options.forceDark ?? media.matches);
  let offMedia: (() => void) | null = null;
  if (options.forceDark === null) {
    const onMedia = () => {
      for (const handler of [...darkHandlers]) handler(media.matches);
    };
    media.addEventListener("change", onMedia);
    offMedia = () => media.removeEventListener("change", onMedia);
  }

  const unsubscribe = (handlers: unknown[], handler: unknown) => {
    const index = handlers.indexOf(handler);
    if (index !== -1) handlers.splice(index, 1);
  };

  return {
    get sessionId() {
      return options.sessionId;
    },
    get cwd() {
      return options.cwd;
    },
    get dark() {
      return dark();
    },
    // 只读形态：开发夹具连的是普通会话（镜像面只有宿主能开），恒 false。
    // 与生产纪律一致——页面只读桥的属性，不自创判据
    get readOnly() {
      return false;
    },
    get bootState() {
      return bootState;
    },
    send: (jsonLine) => {
      // 断开后（已报 backendExited）静默丢弃；排队是夹具侧的事
      if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ op: "send", line: jsonLine }));
    },
    onLine: (handler) => {
      lineHandlers.push(handler);
      return () => unsubscribe(lineHandlers, handler);
    },
    onDarkChanged: (handler) => {
      darkHandlers.push(handler);
      return () => {
        unsubscribe(darkHandlers, handler);
        if (darkHandlers.length === 0) offMedia?.();
      };
    },
    // 播报活流：只收增量；bootState 现值留给 onBootFacts（语义与真桥一致，
    // 见 types.ts 两方法的注释）
    onBootProgress: (handler) => {
      bootLiveHandlers.push(handler);
      return () => unsubscribe(bootLiveHandlers, handler);
    },
    // 事实流：订阅即得现值，晚连不丢
    onBootFacts: (handler) => {
      bootFactHandlers.push(handler);
      handler(bootState);
      return () => unsubscribe(bootFactHandlers, handler);
    },
    onBackendExited: (handler) => {
      exitHandlers.push(handler);
      return () => unsubscribe(exitHandlers, handler);
    },
    onOpenFailed: (handler) => {
      openFailedHandlers.push(handler);
      return () => unsubscribe(openFailedHandlers, handler);
    },
    // 夹具的协议里没有这条（作废走 backendExited），给空实现
    onPendingDropped: () => () => {},
    // 浏览器夹具里没有宿主（issue_14 的 ask 跳转/跨 sheet 注意力都来自
    // 宿主），给空实现；页面自己的「去回答」按钮仍可用
    askJumpSeq: 0,
    onAskJumpSeq: () => () => {},
    onAttentionRequested: () => () => {},
    // 浏览器里没有页签可上报：标题只留在 Store 的视图里
    reportTitle: () => {},
  };
}
