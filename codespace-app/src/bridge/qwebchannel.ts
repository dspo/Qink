/**
 * QWebChannel 桥适配：连上通道里 id 为 codespace 的对象，包成 CodespaceBridge。
 * qwebchannel.js 由宿主资源提供（qrc:///qtwebchannel/qwebchannel.js），
 * 页面与产物都由宿主打进 qrc。镜像 pi-app/src/bridge/qwebchannel.ts。
 */
import type { CodespaceBridge, FsMethod } from "./types";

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

interface QtSignal {
  connect(fn: (...args: unknown[]) => void): void;
  disconnect(fn: (...args: unknown[]) => void): void;
}

/** QWebChannel 的信号：connect 挂回调，disconnect 摘掉；包成退订函数 */
function subscribe(signal: QtSignal, handler: (...args: unknown[]) => void): () => void {
  signal.connect(handler);
  return () => {
    try {
      signal.disconnect(handler);
    } catch {
      // 对象可能已随通道销毁；退订失败等价于已退订
    }
  };
}

/** QWebChannel 生成对象的松散形状：属性是值，信号带 connect/disconnect */
interface QtCodespaceObject {
  root?: unknown;
  dark?: unknown;
  title?: unknown;
  uiState?: unknown;
  request(id: number, method: string, paramsJson: string): void;
  watch(pathsJson: string): void;
  unwatch(pathsJson: string): void;
  response: QtSignal;
  fsChanged: QtSignal;
  darkChanged: QtSignal;
  rootChanged: QtSignal;
}

/** JSON 数组字符串 → string[]；解析失败/形状不对当空数组（宿主只发合法 JSON） */
function parsePaths(raw: unknown): string[] {
  try {
    const parsed: unknown = JSON.parse(String(raw));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((one): one is string => typeof one === "string");
  } catch {
    return [];
  }
}

function adaptQtBridge(raw: QtCodespaceObject): CodespaceBridge {
  return {
    get root() {
      return String(raw.root ?? "");
    },
    get dark() {
      return raw.dark === true;
    },
    get uiState() {
      return String(raw.uiState ?? "");
    },
    // 带 WRITE 的属性：QWebChannel 客户端赋值即写回宿主
    reportTitle: (title) => {
      raw.title = title;
    },
    reportUiState: (json) => {
      raw.uiState = json;
    },
    request: (id, method: FsMethod, paramsJson) => raw.request(id, method, paramsJson),
    watch: (paths) => raw.watch(JSON.stringify(paths)),
    unwatch: (paths) => raw.unwatch(JSON.stringify(paths)),
    onResponse: (handler) =>
      subscribe(raw.response, (id, resultJson) => handler(Number(id), String(resultJson))),
    onFsChanged: (handler) => subscribe(raw.fsChanged, (pathsJson) => handler(parsePaths(pathsJson))),
    // NOTIFY 信号不带值：变更时读属性现值（QWebChannel 已同步）
    onDarkChanged: (handler) => subscribe(raw.darkChanged, () => handler(raw.dark === true)),
    onRootChanged: (handler) => subscribe(raw.rootChanged, () => handler(String(raw.root ?? ""))),
  };
}

let channel: { transport: unknown; promise: Promise<Record<string, unknown>> } | null = null;

/**
 * 连上宿主注入的 QWebChannel，返回通道里的对象表。同一 transport 只能建一个
 * QWebChannel；缓存按 transport 身份键控——transport 换了（测试夹具逐用例
 * 新铸）就重连，不复用旧对象表。连接失败清空缓存，调用方可重试。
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
export async function connectCodespaceBridge(): Promise<CodespaceBridge> {
  const objects = await connectChannel();
  const raw = objects.codespace;
  if (!raw) throw new Error("通道里没有 codespace 对象");
  return adaptQtBridge(raw as QtCodespaceObject);
}
