/**
 * QWebChannel 桥适配：把通道里 id 为 codespace 的裸对象包成 CodespaceBridge。
 * 连接机制（qwebchannel.js 按需注入、通道缓存、信号订阅）统一在
 * @steer/web-sdk（framework/web-sdk，docs/subapp-framework.md §7.3）；本模块
 * 只留 codespace 专有面（request/response/watch/fsChanged）的适配。
 * 页面与产物都由宿主打进 qrc。
 */
import { subscribe, type QtSignal } from "@steer/web-sdk";
import type { CodespaceBridge, FsMethod } from "./types";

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

/**
 * 通道裸对象（unknown）→ CodespaceBridge 的适配接缝：真桥连接
 * （connectWithDevFallback / connectBridge）经它把裸对象包成专有面。
 */
export function adaptCodespaceBridge(raw: unknown): CodespaceBridge {
  return adaptQtBridge(raw as QtCodespaceObject);
}