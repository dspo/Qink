/**
 * QWebChannel 连接机制（docs/subapp-framework.md §7.3）：qwebchannel.js 按需
 * 注入（qrc:///qtwebchannel/qwebchannel.js，宿主资源）、按 transport 身份键控
 * 的通道连接缓存、取对象包成 typed、信号订阅退订。pi-app 与 codespace-app
 * 曾各持一份完全相同的本代码，统一于此；本包的插件包（@steer/plugin-shell）
 * 与信纸桥客户端经 connectChannel / subscribe / isQtSignal 建在这上面，
 * codespace-app 的专有桥面（CodespaceBridge 适配）留应用侧，经 connectBridge /
 * connectWithDevFallback 的 adapt 接缝接入。
 */

declare global {
  interface Window {
    qt?: { webChannelTransport?: unknown };
    QWebChannel?: (transport: unknown, onReady: (channel: unknown) => void) => void;
  }
}

/** QWebChannel 的信号：connect 挂回调，disconnect 摘掉 */
export interface QtSignal {
  connect(fn: (...args: unknown[]) => void): void;
  disconnect(fn: (...args: unknown[]) => void): void;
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

/**
 * QWebChannel 的信号订阅：connect 挂回调，disconnect 摘掉；包成退订函数。
 * 回调原样收到信号的全部参数——单参信号与双参信号（如
 * attentionRequested(sessionId, title)）同一入口，不再分 subscribe/subscribe2。
 */
export function subscribe(signal: QtSignal, cb: (...args: unknown[]) => void): () => void {
  signal.connect(cb);
  return () => {
    try {
      signal.disconnect(cb);
    } catch {
      // 对象可能已随通道销毁；退订失败等价于已退订
    }
  };
}

/** 是不是一个 QWebChannel 信号（有 connect / disconnect）：桥客户端做形状判据用 */
export function isQtSignal(value: unknown): value is QtSignal {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as QtSignal).connect === "function" &&
    typeof (value as QtSignal).disconnect === "function"
  );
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

/**
 * 连通道取指定 id 的对象包成 T。不带 adapt 时返回裸通道对象（T 是
 * QWebChannel 生成的松散形状）；带 adapt 时由应用把裸对象包成专有桥面
 * （SessionBridge / CodespaceBridge）。不在 Qt 宿主里或通道里没有该对象时
 * reject，调用方自行决定降级展示。
 */
export async function connectBridge<T extends object>(
  channelId: string,
  adapt?: (raw: unknown) => T,
): Promise<T> {
  const objects = await connectChannel();
  const raw = objects[channelId];
  if (!raw) throw new Error(`通道里没有 ${channelId} 对象`);
  return adapt ? adapt(raw) : (raw as T);
}
