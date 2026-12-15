/**
 * 宿主桥：经 @steer/plugin-shell 取频道、经 @steer/web-sdk 取信纸桥，把两者
 * 适配成 SessionBridge。页面不感知 WebChannel——频道对象与信纸桥的 Qt 形状
 * 都封装在两个 SDK 里，本模块只做 Pi 自己的推导（types.ts）：
 * - 会话身份 = 频道地址（channel.address）；页面发的行经 channel.send 上频道，
 *   收的行是 message 事件；
 * - 装载：state 事件里 state === "loading" 且 stateData.data.boot 在场是一次活
 *   阶段（onBootProgress 只收订阅后的，不回放现值）；onBootFacts 订阅即读
 *   data.boot 现值、之后每次 state 事件重读。「正在启动」（starting）不再由
 *   宿主合成：绑定后频道还没开（未 established）且没报过状态（state 为 ""）
 *   就是进程还没起，页面自己合成一次；
 * - 退出 / 失败：exited(code) 与 startFailed()（按 -1）→ onBackendExited；
 *   openFailed(reason) → onOpenFailed；pendingDropped() → onPendingDropped；
 * - 主题与标题归信纸桥（dark / title）；宿主通知 steer.attention /
 *   steer.jumpToPending → onAttentionRequested / onAskJump。
 *
 * 连接次序：attach 先于 establish。attach 让宿主知道有活页面（隐藏即卸载；
 * 页面不在时宿主攒下的通知在 attach 时补投，所以通知的派发在 attach 之前就
 * 挂好，补投的 jumpToPending 不会漏）。establish 让后端重放在途一轮并重发
 * 未决的界面请求——省略参数 = 复用 sheet 开频道时的 cwd（宿主 restore: auto
 * 已 establish({ cwd }) 过一次）。重放的行与装载报告都要等 sidecar 应答，
 * 必然晚于调用方的订阅（connectHostBridge 落定后 bindBridge 即订阅）。
 */
import { connectSidecarChannel, type SidecarChannelClient } from "@steer/plugin-shell";
import { connectSheetBridge, type SheetBridgeClient } from "@steer/web-sdk";
import type { BootProgress, BootState, ChannelStateData, SessionBridge } from "./types";

/** 框架级通知名（宿主 ShellStore 发，经信纸桥投给页面；data 不透明原样交付） */
const NOTICE_ATTENTION = "steer.attention";
const NOTICE_JUMP_TO_PENDING = "steer.jumpToPending";

type LineHandler = (jsonLine: string) => void;
type ExitHandler = (exitCode: number) => void;
type ReasonHandler = (reason: string) => void;
type NotifyHandler = () => void;
type DarkHandler = (dark: boolean) => void;
type BootLiveHandler = (state: BootState) => void;
type BootFactHandler = (state: BootProgress) => void;
type AttentionHandler = (info: { sessionId: string; title: string }) => void;

/** 线上载荷是不可信输入：phase 认识才收（starting 由页面合成，不从线上收） */
function bootOf(raw: unknown): BootProgress | null {
  if (typeof raw !== "object" || raw === null) return null;
  const phase = (raw as { phase?: unknown }).phase;
  return phase === "models" || phase === "resources" ? (raw as BootProgress) : null;
}

/** 频道现值里的装载载荷（stateData.data.boot；不在场为 null） */
function currentBoot(channel: SidecarChannelClient): BootProgress | null {
  return bootOf((channel.stateData as ChannelStateData).boot);
}

function unsubscribe<T>(handlers: T[], handler: T): void {
  const index = handlers.indexOf(handler);
  if (index !== -1) handlers.splice(index, 1);
}

/** 取频道与信纸桥（共用同一次 QWebChannel 连接），按上面的次序接上宿主 */
export async function connectHostBridge(): Promise<SessionBridge> {
  const [channel, sheet] = await Promise.all([connectSidecarChannel(), connectSheetBridge()]);

  // 通知的派发先于 attach 挂好：attach 会让宿主补投页面不在时攒下的通知
  //（WebAppSheet 的 onAttachedChanged → flushNotices），晚挂就漏掉补投的跳转
  const attentionHandlers: AttentionHandler[] = [];
  const jumpHandlers: NotifyHandler[] = [];
  sheet.onNotice((name, data) => {
    if (name === NOTICE_ATTENTION) {
      // 通知带 sheetId（session:<uuid>）与 address（去 kind 前缀 = 频道地址）：
      // 页面聚焦待答会话时原样回传 shell.focusSession，不自己剥前缀
      const info = { sessionId: String(data.address ?? ""), title: String(data.title ?? "") };
      for (const handler of [...attentionHandlers]) handler(info);
    } else if (name === NOTICE_JUMP_TO_PENDING) {
      for (const handler of [...jumpHandlers]) handler();
    }
  });
  sheet.attach();
  channel.establish();

  // 「已发过 open」（同旧宿主桥的 m_openSent）：后端退出 / 启动失败 / open 失败后
  // 复位——下一条发送先重新 establish（复用频道上次 open 的参数 = cwd，后端重新
  // 拉起并 open），不然进程空闲退出后的第一条命令会被后端回「session not opened」
  //（旧宿主桥的 send 就是这么补的）。等 ack 期间不复位：幂等 open 会重放在途一轮、
  // 重发未决界面请求，重复发没有意义
  let openSent = true;
  channel.on("opened", () => {
    openSent = true;
  });
  channel.on("exited", () => {
    openSent = false;
  });
  channel.on("startFailed", () => {
    openSent = false;
  });
  channel.on("openFailed", () => {
    openSent = false;
  });

  let startingAnnounced = false;
  return {
    get sessionId() {
      return channel.address;
    },
    get dark() {
      return sheet.dark;
    },
    send: (jsonLine) => {
      if (!openSent) {
        openSent = true;
        channel.establish();
      }
      channel.send(jsonLine);
    },
    onLine: (handler: LineHandler) => channel.on("message", (text) => handler(String(text))),
    onDarkChanged: (handler: DarkHandler) => sheet.onDarkChanged(handler),
    onBootProgress: (handler: BootLiveHandler) => {
      const off = channel.on("state", () => {
        if (channel.state !== "loading") return;
        const boot = currentBoot(channel);
        if (boot) handler(boot);
      });
      // 正在启动：进程未起（频道还没开、也没报过状态）——旧宿主在第一条
      // 命令发出时合成这一行，现在归页面。每座桥只合成一次；频道已开（热
      // 重开命中活 runtime，幂等 open 没有装载）或报过状态的不合成
      if (!startingAnnounced && !channel.established && channel.state === "") {
        startingAnnounced = true;
        handler({ phase: "starting" });
      }
      return off;
    },
    onBootFacts: (handler: BootFactHandler) => {
      // 每次 state 事件重读现值（含运行态报告：data.boot 跨休眠保留）；订阅
      // 即得现值，晚连不丢；boot 不在场不调（null 不清事实，由调用方裁决）
      const off = channel.on("state", () => {
        const boot = currentBoot(channel);
        if (boot) handler(boot);
      });
      const boot = currentBoot(channel);
      if (boot) handler(boot);
      return off;
    },
    reportTitle: (title) => {
      sheet.title = title;
    },
    // 页面状态备忘就是信纸桥的 pageState 属性（宿主 SheetBridge 的那只槽）：读
    // 现值（QWebChannel 初始化应答已同步）／赋值写回
    loadPageState: () => sheet.pageState,
    savePageState: (state) => {
      sheet.pageState = state;
    },
    // 启动失败（startFailed）按 -1：与旧宿主 backendExited(-1) 同口径
    onBackendExited: (handler: ExitHandler) => {
      const offExited = channel.on("exited", (code) => handler(Number(code)));
      const offStartFailed = channel.on("startFailed", () => handler(-1));
      return () => {
        offExited();
        offStartFailed();
      };
    },
    onOpenFailed: (handler: ReasonHandler) => channel.on("openFailed", (reason) => handler(String(reason))),
    onPendingDropped: (handler: NotifyHandler) => channel.on("pendingDropped", () => handler()),
    onAskJump: (handler: NotifyHandler) => {
      jumpHandlers.push(handler);
      return () => unsubscribe(jumpHandlers, handler);
    },
    onAttentionRequested: (handler: AttentionHandler) => {
      attentionHandlers.push(handler);
      return () => unsubscribe(attentionHandlers, handler);
    },
  };
}
