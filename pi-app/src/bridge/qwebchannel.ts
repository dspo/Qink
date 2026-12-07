/**
 * QWebChannel 桥适配：连上通道里 id 为 piSession 的对象，包成 SessionBridge。
 * qwebchannel.js 由宿主资源提供（qrc:///qtwebchannel/qwebchannel.js），
 * 页面与产物都由宿主打进 qrc（pi-app/dist，前缀 /steer/pi-app）。
 */
import type { BootState, SessionBridge } from "./types";

declare global {
  interface Window {
    qt?: { webChannelTransport?: unknown };
    QWebChannel?: (transport: unknown, onReady: (channel: unknown) => void) => void;
  }
}

let loading: Promise<void> | null = null;

/** 按需注入 qwebchannel.js；浏览器（非 Qt 宿主）里加载失败，连接以报错收场 */
function loadQWebChannelScript(): Promise<void> {
  if (window.QWebChannel) return Promise.resolve();
  loading ??= new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "qrc:///qtwebchannel/qwebchannel.js";
    script.onload = () => resolve();
    script.onerror = () => {
      loading = null;
      reject(new Error("qwebchannel.js 加载失败（不在 Qt 宿主里）"));
    };
    document.head.appendChild(script);
  });
  return loading;
}

/** QWebChannel 的信号：connect 挂回调，disconnect 摘掉；包成退订函数 */
function subscribe(signal: QtSignal, handler: (first: unknown) => void): () => void {
  const wrapped = (...args: unknown[]) => handler(args[0]);
  signal.connect(wrapped);
  return () => {
    try {
      signal.disconnect(wrapped);
    } catch {
      // 对象可能已随通道销毁；退订失败等价于已退订
    }
  };
}

/** 双参信号的订阅（attentionRequested(sessionId, title)，issue_14） */
function subscribe2(signal: QtSignal, handler: (first: unknown, second: unknown) => void): () => void {
  const wrapped = (...args: unknown[]) => handler(args[0], args[1]);
  signal.connect(wrapped);
  return () => {
    try {
      signal.disconnect(wrapped);
    } catch {
      // 同 subscribe：对象已销毁时退订失败等价于已退订
    }
  };
}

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

interface QtSignal {
  connect(fn: (...args: unknown[]) => void): void;
  disconnect(fn: (...args: unknown[]) => void): void;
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
    onAttentionRequested: (handler) =>
      raw.attentionRequested
        ? subscribe2(raw.attentionRequested, (sessionId, title) =>
            handler({ sessionId: String(sessionId ?? ""), title: String(title ?? "") }))
        : () => {},
  };
}

let channel: { transport: unknown; promise: Promise<Record<string, unknown>> } | null = null;

/**
 * 连上宿主注入的 QWebChannel，返回通道里的对象表。同一 transport 只能建一个
 * QWebChannel，会话桥与外壳桥共用这次连接；缓存按 transport 身份键控——
 * transport 换了（测试夹具逐用例新铸）就重连，不复用旧对象表。连接失败
 * （不在 Qt 宿主里、脚本加载失败）清空缓存，调用方可重试。
 */
export function connectChannel(): Promise<Record<string, unknown>> {
  const transport = window.qt?.webChannelTransport;
  if (channel && channel.transport === transport) return channel.promise;
  const promise = (async () => {
    await loadQWebChannelScript();
    if (!transport) throw new Error("qt.webChannelTransport 不存在（不在 Qt 宿主里）");
    const connected = await new Promise<unknown>((resolve, reject) => {
      try {
        window.QWebChannel!(transport, resolve);
      } catch (failure) {
        reject(failure instanceof Error ? failure : new Error(String(failure)));
      }
    });
    return (connected as { objects?: Record<string, unknown> }).objects ?? {};
  })().catch((failure) => {
    // 只清自己这一份：失败落地时缓存可能已被更新的 transport 取代
    if (channel?.promise === promise) channel = null;
    throw failure;
  });
  channel = { transport, promise };
  return promise;
}

/** 连接宿主注入的桥。不在 Qt 宿主里时 reject，调用方自行决定降级展示。 */
export async function connectSessionBridge(): Promise<SessionBridge> {
  const objects = await connectChannel();
  const raw = objects.piSession;
  if (!raw) throw new Error("通道里没有 piSession 对象");
  return adaptQtBridge(raw as QtBridgeObject);
}
