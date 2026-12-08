/**
 * QWebChannel 桥适配：把通道里 id 为 piSession 的裸对象包成 SessionBridge。
 * 连接机制（qwebchannel.js 按需注入、通道缓存、信号订阅）统一在
 * @steer/web-sdk（framework/web-sdk，docs/subapp-framework.md §7.3）；本模块
 * 只留 SessionBridge 专有面（send/lineReceived/bootState/activity/失败信号）
 * 的适配。页面与产物都由宿主打进 qrc（pi-app/dist，前缀 /steer/pi-app）。
 */
import { subscribe, type QtSignal } from "@steer/web-sdk";
import type { BootState, SessionBridge } from "./types";

/** QWebChannel 生成对象的松散形状：属性是值，信号带 connect/disconnect */
interface QtBridgeObject {
  sessionId?: unknown;
  cwd?: unknown;
  dark?: unknown;
  readOnly?: unknown;
  title?: unknown;
  bootState?: unknown;
  askJumpSeq?: unknown;
  send(jsonLine: string): void;
  lineReceived: QtSignal;
  darkChanged: QtSignal;
  backendExited: QtSignal;
  openFailed: QtSignal;
  pendingDropped: QtSignal;
  bootStateChanged: QtSignal;
  askJumpSeqChanged?: QtSignal;
  attentionRequested?: QtSignal;
}

/** bootState 属性是 QVariantMap → JS 对象（QWebChannel 已转换），轻验形状后交给 Store */
function readBootState(raw: unknown): BootState | null {
  if (!raw || typeof raw !== "object") return null;
  const state = raw as Record<string, unknown>;
  if (typeof state.phase !== "string") return null;
  return state as BootState;
}

function adaptQtBridge(raw: QtBridgeObject): SessionBridge {
  return {
    get sessionId() {
      return String(raw.sessionId ?? "");
    },
    get cwd() {
      return String(raw.cwd ?? "");
    },
    get dark() {
      return raw.dark === true;
    },
    // 只读形态：宿主按页签 kind 写死（subsession 才是 true），一座桥一个结论，
    // 不需要订阅 NOTIFY；旧宿主没有这个属性时按非只读（false）处理
    get readOnly() {
      return raw.readOnly === true;
    },
    get bootState() {
      return readBootState(raw.bootState);
    },
    send: (jsonLine) => raw.send(jsonLine),
    // 带 WRITE 的属性：QWebChannel 客户端赋值即写回宿主
    reportTitle: (title) => {
      raw.title = title;
    },
    onLine: (handler) => subscribe(raw.lineReceived, (first) => handler(String(first))),
    onDarkChanged: (handler) => subscribe(raw.darkChanged, (first) => handler(first === true)),
    // 播报活流：只收 NOTIFY 增量，不回放订阅现值——bootState 是保留值，热重开
    // 时读到的是上一轮装载的清单，回放进加载屏就是把「恢复历史」画成「重新
    // 装载」（事实错误）。横幅事实（onBootFacts）才要现值
    onBootProgress: (handler) => subscribe(raw.bootStateChanged, () => handler(readBootState(raw.bootState))),
    // 事实流：订阅即得现值（bootState 是带 NOTIFY 的属性，晚连的页面读属性
    // 就有）；之后 NOTIFY 驱动增量。null 不消费——事实跨后端退出保留
    onBootFacts: (handler) => {
      const off = subscribe(raw.bootStateChanged, () => handler(readBootState(raw.bootState)));
      handler(readBootState(raw.bootState));
      return off;
    },
    onBackendExited: (handler) => subscribe(raw.backendExited, (first) => handler(Number(first))),
    onOpenFailed: (handler) => subscribe(raw.openFailed, (first) => handler(String(first))),
    onPendingDropped: (handler) => subscribe(raw.pendingDropped, () => handler()),
    // ask 跳转（issue_14）：序号是带 NOTIFY 的属性，信号到达时读现值；
    // 旧宿主没有这两个成员时降级为无操作（页面自己的跳转按钮仍可用）
    get askJumpSeq() {
      return Number(raw.askJumpSeq) || 0;
    },
    onAskJumpSeq: (handler) =>
      raw.askJumpSeqChanged
        ? subscribe(raw.askJumpSeqChanged, () => handler(Number(raw.askJumpSeq) || 0))
        : () => {},
    // 双参信号（attentionRequested(sessionId, title)）：web-sdk 的 subscribe
    // 原样派发全部参数，直接收两段
    onAttentionRequested: (handler) =>
      raw.attentionRequested
        ? subscribe(raw.attentionRequested, (sessionId, title) =>
            handler({ sessionId: String(sessionId ?? ""), title: String(title ?? "") }))
        : () => {},
  };
}

/**
 * 通道裸对象（unknown）→ SessionBridge 的适配接缝：真桥连接
 * （connectWithDevFallback / connectBridge）经它把裸对象包成专有面。
 */
export function adaptSessionBridge(raw: unknown): SessionBridge {
  return adaptQtBridge(raw as QtBridgeObject);
}