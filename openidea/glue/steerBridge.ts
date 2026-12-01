/**
 * Steer 宿主运行时桥：QWebChannel 版的 `window.__TAURI_INTERNALS__` shim。
 *
 * 形状镜像上游 `src/platform/webBridge.ts`（openidea-server --web 的浏览器桥）：
 * 安装 internals 后，真实的 @tauri-apps/api 模块（core/event/path/window/
 * webviewWindow/plugin-dialog/plugin-opener）原样运行——invoke 的 plugin:* 命令
 * 本地/原生处理，其余经 QWebChannel → OpenIdeaLink 中继 → openidea-server --stdio
 * 的 JSON-RPC 2.0（协议 v4）。Channel/事件簿记（callbacks、channelSeq、
 * eventListeners、pending）与 webBridge 同构；参数编码直接复用上游导出的
 * encodeWebArgs。
 *
 * 与 webBridge 的差异：
 *   - transport 是 QWebChannel（本仓库 transport 教义，docs/pi-harness-transport.md），
 *     不是 WebSocket——无 localhost 网络、无 token、无本地网络权限问题；
 *   - 桌面专属命令（对话框/opener/窗口操作/启动载荷）路由到 OpenIdeaBridge 的
 *     原生实现（QFileDialog/QDesktopServices/QQuickWindow），webBridge 里这些
 *     是 DOM 近似或 no-op；
 *   - 窗口 label 来自 ?window=（工厂铸造），启动载荷经 window_take_launch 原生领取。
 */
import { encodeWebArgs } from "@/platform/webBridge";
import { usePlatform } from "@/platform/platformInfo";
import { setLocale, useI18n } from "@/platform/i18n";
import { executeAction } from "@/platform/actions";

// ---- 最小主菜单模型（menu_model 服务端缺口的原生兜底）----
// 形状镜像上游 crates/ide-host/src/menu.rs 的 spec（MenuNode serde camelCase）；
// 动作 id 均经页面动作注册表验证。完整模型待上游把 menu ops 注册进 ide-host。
const menuAct = (id: string, label: string) => ({ kind: "action", id, label });
const menuSub = (id: string, label: string, children: unknown[]) => ({ kind: "submenu", id, label, children });
const MENU_SEP = { kind: "separator" };
const MINIMAL_MENU_MODEL = [
  menuSub("file", "File", [
    menuAct("file.new", "File…"),
    menuAct("file.openProject", "Open…"),
    menuAct("file.openFile", "Open File…"),
    MENU_SEP,
    menuAct("file.closeProject", "Close Project"),
    MENU_SEP,
    menuAct("file.save", "Save All"),
    menuAct("file.settings", "Settings…"),
  ]),
  menuSub("edit", "Edit", [
    menuAct("edit.undo", "Undo"),
    menuAct("edit.redo", "Redo"),
    MENU_SEP,
    menuAct("edit.cut", "Cut"),
    menuAct("edit.copy", "Copy"),
    menuAct("edit.paste", "Paste"),
    MENU_SEP,
    menuAct("code.commentLine", "Comment with Line Comment"),
    menuAct("code.reformat", "Reformat Code"),
  ]),
  menuSub("find", "Find", [
    menuAct("find.inFile", "Find…"),
    menuAct("find.inPath", "Find in Files…"),
    menuAct("find.replaceInPath", "Replace in Files…"),
  ]),
  menuSub("navigate", "Navigate", [
    menuAct("navigate.searchEverywhere", "Search Everywhere"),
    menuAct("navigate.gotoFile", "File…"),
    menuAct("navigate.gotoClass", "Class…"),
    menuAct("navigate.gotoSymbol", "Symbol…"),
    menuAct("navigate.findAction", "Find Action…"),
    MENU_SEP,
    menuAct("navigate.recentFiles", "Recent Files"),
    menuAct("navigate.back", "Back"),
    menuAct("navigate.forward", "Forward"),
  ]),
  menuSub("run", "Run", [menuAct("run.run", "Run…"), menuAct("run.debug", "Debug…")]),
  menuSub("window", "Window", [menuAct("window.nextTab", "Next Tab"), menuAct("window.closeTab", "Close Tab")]),
];

interface QtSignal {
  connect(fn: (...args: unknown[]) => void): void;
  disconnect(fn: (...args: unknown[]) => void): void;
}

/** QWebChannel 生成对象的松散形状：属性是值，方法可带返回值，信号带 connect */
interface SteerBridgeObject {
  label?: unknown;
  dark?: unknown;
  title?: unknown;
  windowSlot?: unknown;
  send(jsonLine: string): void;
  registerChannel(channelId: number): void;
  // 实测 Qt 6 qwebchannel.js：带返回值的 Q_INVOKABLE 返回 Promise（pi-app 只用
  // void 方法+信号/属性，此路径未经历过）——takeLaunch 走 await；
  // 对话框非模态异步：void 发起 + dialogFinished 信号结算（模态嵌套循环在
  // macOS 无父窗时开不可见面板吞事件，整应用假死）
  takeLaunch(): Promise<string>;
  completeLaunch(): void;
  openFolderDialog(req: number, title: string, defaultPath: string): void;
  openFileDialog(req: number, title: string, defaultPath: string, filters: unknown[], multiple: boolean): void;
  saveFileDialog(req: number, title: string, defaultPath: string, filters: unknown[]): void;
  messageBox(req: number, title: string, message: string, kind: string, okLabel: string, cancelLabel: string): void;
  dialogFinished: QtSignal;
  openExternal(url: string): void;
  openFile(path: string): void;
  revealInFolder(path: string): void;
  homeDir(): Promise<string>;
  windowMoveBy(dx: number, dy: number): void;
  windowResizeBy(edges: number, dx: number, dy: number): void;
  windowMinimize(): void;
  windowToggleMaximize(): void;
  windowFocus(): void;
  windowClose(): void;
  windowDestroy(): void;
  openProjectWindow(path: string): void;
  quitApp(): void;
  closeContext(): Record<string, unknown>;
  serverHome?: unknown;
  alignedMarkerTaken(): boolean;
  setAlignedMarker(): void;
  messageReceived: QtSignal;
  backendExited: QtSignal;
  closeRequested: QtSignal;
  actionRequested: QtSignal;
  openProjectRequested: QtSignal;
}

declare global {
  interface Window {
    qt?: { webChannelTransport?: unknown };
    QWebChannel?: (transport: unknown, onReady: (channel: unknown) => void) => void;
    __TAURI_INTERNALS__?: unknown;
    __TAURI_EVENT_PLUGIN_INTERNALS__?: unknown;
  }
}

const WINDOW_LABEL_PARAM = "window";

/** Tauri ResizeDirection（字符串）→ Qt edges（Left=1 Right=2 Top=4 Bottom=8） */
const RESIZE_EDGES: Record<string, number> = {
  West: 1,
  East: 2,
  North: 4,
  South: 8,
  NorthWest: 5,
  NorthEast: 6,
  SouthWest: 9,
  SouthEast: 10,
};

function windowLabel(): string {
  return new URLSearchParams(window.location.search).get(WINDOW_LABEL_PARAM)?.trim() || "main";
}

function loadQWebChannelScript(): Promise<void> {
  if (window.QWebChannel) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = "qrc:///qtwebchannel/qwebchannel.js";
    script.onload = () => resolve();
    script.onerror = () => reject(new Error("qwebchannel.js 加载失败（不在 Qt 宿主里）"));
    document.head.appendChild(script);
  });
}

interface PendingCall {
  cmd: string;
  args?: Record<string, unknown>;
  retried?: boolean;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
}

/** JSON-RPC error 的 message 是 IdeError 的 JSON（rpc.rs error_reply）；解不出按 internal */
function errorFromReply(error: { message?: string } | undefined): unknown {
  const message = error?.message ?? "Command failed";
  try {
    const parsed: unknown = JSON.parse(message);
    if (parsed && typeof parsed === "object" && "kind" in parsed) return parsed;
  } catch {
    /* 纯文本 message（如 METHOD_NOT_FOUND） */
  }
  return { kind: "unavailable", message };
}

let bridge: SteerBridgeObject | null = null;
const label = windowLabel();

let nextCallbackId = 1;
let nextEventId = 1;
let nextInvokeId = 1;

const callbacks = new Map<number, { fn: (payload: unknown) => void; once: boolean }>();
const channelSeq = new Map<number, number>();
const activeChannels = new Set<number>();
const eventListeners = new Map<string, Map<number, number>>();
const pending = new Map<number, PendingCall>();

function removeEventListener(event: string, eventId: number): void {
  const map = eventListeners.get(event);
  if (!map) return;
  const callbackId = map.get(eventId);
  map.delete(eventId);
  if (map.size === 0) eventListeners.delete(event);
  if (callbackId !== undefined) {
    callbacks.delete(callbackId);
    channelSeq.delete(callbackId);
  }
}

function dispatchLocalEvent(eventName: string, payload: unknown): void {
  const listeners = eventListeners.get(eventName);
  if (!listeners) return;
  for (const [id, callbackId] of [...listeners.entries()]) {
    const cb = callbacks.get(callbackId);
    if (!cb) continue;
    if (cb.once) removeEventListener(eventName, id);
    try {
      cb.fn({ event: eventName, id, payload });
    } catch (e) {
      console.error(`Error in event listener for ${eventName}`, e);
    }
  }
}

function deliverChannel(id: number, data: unknown): void {
  const cb = callbacks.get(id);
  if (!cb) return;
  const index = channelSeq.get(id) ?? 0;
  channelSeq.set(id, index + 1);
  cb.fn({ index, message: data });
}

function endChannel(id: number): void {
  activeChannels.delete(id);
  const cb = callbacks.get(id);
  const index = channelSeq.get(id) ?? 0;
  if (cb) {
    try {
      cb.fn({ index, end: true });
    } catch {
      /* ignore cleanup errors from listener */
    }
  }
  callbacks.delete(id);
  channelSeq.delete(id);
}

function rejectAllPending(message: string): void {
  for (const [id, call] of pending.entries()) {
    pending.delete(id);
    call.reject({ kind: "io", message });
  }
}

// ---- 合成拖拽/缩放会话 ----
// startSystemMove/startSystemResize 在 macOS 要求原生鼠标事件上下文，经
// QWebChannel IPC 到达时必失效（本仓库 TitleBar.qml 同款结论）。页面的
// start_drag/start_resize_dragging 之后自行跟踪 mousemove，把屏幕坐标增量
// 递给宿主应用几何。结束：mouseup / 鼠标离开文档 / 窗口失焦。
// edges=0 表示移动；其余为 Qt 位掩码 Left=1 Right=2 Top=4 Bottom=8
let session: { edges: number } | null = null;
let lastScreenX = NaN;
let lastScreenY = NaN;

function sessionMove(e: MouseEvent): void {
  if (!session || !bridge) return;
  if (Number.isNaN(lastScreenX)) {
    lastScreenX = e.screenX;
    lastScreenY = e.screenY;
    return;
  }
  const dx = e.screenX - lastScreenX;
  const dy = e.screenY - lastScreenY;
  lastScreenX = e.screenX;
  lastScreenY = e.screenY;
  if (dx === 0 && dy === 0) return;
  if (session.edges === 0) bridge.windowMoveBy(dx, dy);
  else bridge.windowResizeBy(session.edges, dx, dy);
}

function sessionEnd(): void {
  session = null;
  lastScreenX = NaN;
  lastScreenY = NaN;
  document.removeEventListener("mousemove", sessionMove, true);
  document.removeEventListener("mouseup", sessionEnd, true);
  document.removeEventListener("mouseleave", sessionEnd);
  window.removeEventListener("blur", sessionEnd);
}

function sessionBegin(edges: number): void {
  sessionEnd();
  session = { edges };
  document.addEventListener("mousemove", sessionMove, true);
  document.addEventListener("mouseup", sessionEnd, true);
  document.addEventListener("mouseleave", sessionEnd);
  window.addEventListener("blur", sessionEnd);
}

// ---- save 错误的两类正确处置 ----
// 1) 无项目可存（启动瞬间 blur 自动 save / 关窗后 pagehide）：notFound
//    「no project」静默结算——无物可存，不是错误。
// 2) 文件已不在磁盘（本机清理进程误删等）：doc_save 报 notFound 文件缺失。
//    静默吞掉会丢缓冲区（数据损失），照旧 surface 则关窗被永久挡住。正确做法：
//    用协议自带 fs_create_file 重建文件再重试 doc_save——数据落盘、关窗继续。
//    重建失败则 surface 原错误（用户仍可用询问框的 Don't Save 退出）。
// 其余错误（permissionDenied 等）照旧 surface：上游 ask 提供 Don't Save 出口。
// 曾用的「关窗/启动窗口期一律静默」会掩真错误且静默丢数据，已撤。
function saveErrorPath(error: unknown): string | null {
  const e = error as { kind?: string; message?: string } | null;
  if (e?.kind !== "notFound") return null;
  const m = /^(.*?)(?: \(os error 2\)|: No such file or directory.*)$/.exec(e?.message ?? "");
  return m && m[1]!.startsWith("/") ? m[1]! : null;
}

function isNoProjectSaveMiss(cmd: string, error: unknown): boolean {
  if (cmd !== "doc_save" && cmd !== "doc_save_all") return false;
  const e = error as { kind?: string; message?: string } | null;
  return e?.kind === "notFound" && /no project/i.test(e?.message ?? "");
}

// ---- 对话框请求结算（非模态异步）----
let nextDialogReq = 1;
const pendingDialogs = new Map<number, (value: unknown) => void>();

function dialogRequest<T>(start: (req: number) => void): Promise<T> {
  return new Promise<T>((resolve) => {
    const req = nextDialogReq++;
    pendingDialogs.set(req, resolve as (value: unknown) => void);
    start(req);
  });
}

/** 桌面专属业务命令：原生处理，返回 bindings 期望的信封（typedError 命令）或裸值 */
function handleDesktopCommand(cmd: string, args: Record<string, unknown>): unknown | undefined {
  const b = bridge;
  if (!b) return undefined;
  switch (cmd) {
    case "window_take_launch":
      return b.takeLaunch().then((raw) => {
        console.log("[steer-bridge] takeLaunch raw", raw);
        const launch = raw ? (JSON.parse(raw) as Record<string, unknown>) : null;
        return launch && Object.keys(launch).length > 0 ? launch : null;
      });
    case "window_complete_launch":
      b.completeLaunch();
      return { status: "ok", data: null };
    case "window_start_drag":
      sessionBegin(0);
      return { status: "ok", data: true };
    case "window_toggle_zoom":
      b.windowToggleMaximize();
      return { status: "ok", data: true };
    case "window_open_project":
      b.openProjectWindow(String(args.path ?? ""));
      return { status: "ok", data: null };
    case "window_new":
      b.openProjectWindow("");
      return { status: "ok", data: null };
    case "window_ready_to_close":
      return true;
    // close 流命令（用户日志实锤的关窗阻塞点）：host 真值/安全 no-op
    case "window_close_context":
      return b.closeContext();
    case "window_group_cancel_close":
    case "app_cancel_quit":
      return null;
    case "show_system_notification":
    case "window_group_restore":
    case "window_group_close":
    case "window_group_close_tabs":
      return { status: "ok", data: null };
    case "window_set_titlebar_height":
      // 原生标题栏形态无需宿主定位：no-op 收掉服务端缺口
      return { status: "ok", data: null };
    case "menu_model":
      return MINIMAL_MENU_MODEL;
    case "menu_configure":
    case "menu_refresh":
    case "menu_set_disabled":
    case "menu_set_remote_recent":
      return null;
    case "fs_open_with_system":
      b.openFile(String(args.path ?? ""));
      return { status: "ok", data: null };
    case "app_quit":
      b.quitApp();
      return null;
    case "window_open_files": {
      // 本窗口开文件：逐个 doc_open（服务端认识）；无项目时上游走 LightEdit，
      // 服务端缺口（light_edit_open 未注册），P0 由工厂以父目录项目兜底
      const files = Array.isArray(args.files) ? args.files.map(String) : [];
      return (async () => {
        for (const path of files) await invoke("doc_open", { path });
        return { status: "ok", data: files };
      })();
    }
    default:
      return undefined;
  }
}

/** plugin:* 命令：事件/路径本地处理，窗口/对话框/opener 走原生桥（镜像 webBridge） */
function handlePluginCommand(cmd: string, args: Record<string, unknown>): unknown {
  const b = bridge;
  switch (cmd) {
    case "plugin:event|listen": {
      const event = String(args.event ?? "");
      const handler = Number(args.handler ?? 0);
      const id = nextEventId++;
      let map = eventListeners.get(event);
      if (!map) {
        map = new Map();
        eventListeners.set(event, map);
      }
      map.set(id, handler);
      return id;
    }
    case "plugin:event|unlisten": {
      removeEventListener(String(args.event ?? ""), Number(args.eventId ?? 0));
      return null;
    }
    case "plugin:event|emit":
    case "plugin:event|emit_to":
      dispatchLocalEvent(String(args.event ?? ""), args.payload);
      return null;
    case "plugin:window|set_title":
      if (typeof args.title === "string") {
        document.title = args.title;
        if (b) b.title = args.title;
      }
      return null;
    case "plugin:window|get_all_windows":
      return [label];
    case "plugin:webview|get_all_webviews":
      return [{ windowLabel: label, label }];
    case "plugin:window|is_fullscreen":
      return Boolean(document.fullscreenElement);
    case "plugin:window|is_maximized":
      return false;
    case "plugin:window|is_minimized":
      return false;
    case "plugin:window|is_focused":
      return document.hasFocus();
    case "plugin:window|is_visible":
      return !document.hidden;
    case "plugin:window|scale_factor":
      return window.devicePixelRatio || 1;
    case "plugin:window|inner_size":
    case "plugin:window|outer_size":
      return { width: window.innerWidth, height: window.innerHeight };
    case "plugin:window|inner_position":
    case "plugin:window|outer_position":
      return { x: 0, y: 0 };
    case "plugin:window|theme":
      return b?.dark === true ? "dark" : "light";
    case "plugin:window|set_focus":
      b?.windowFocus();
      return null;
    case "plugin:window|start_dragging":
      sessionBegin(0);
      return null;
    case "plugin:window|start_resize_dragging":
      sessionBegin(RESIZE_EDGES[String(args.direction ?? "")] ?? 0);
      return null;
    case "plugin:window|internal_toggle_maximize":
      b?.windowToggleMaximize();
      return null;
    case "plugin:window|minimize":
      b?.windowMinimize();
      return null;
    case "plugin:window|close":
      b?.windowClose();
      return null;
    case "plugin:window|destroy":
      b?.windowDestroy();
      return null;
    case "plugin:path|resolve_directory":
      // BaseDirectory.Home = 21；sidecar 与宿主同机，家目录即本地家目录
      return b ? b.homeDir() : "/";
    case "plugin:path|join": {
      const paths = Array.isArray(args.paths) ? args.paths.map(String) : [];
      return paths.join("/").replace(/\/+/g, "/");
    }
    case "plugin:dialog|open": {
      if (!b) return null;
      const options = (args.options ?? {}) as Record<string, unknown>;
      const title = String(options.title ?? "");
      const defaultPath = String(options.defaultPath ?? "");
      const filters = Array.isArray(options.filters) ? options.filters : [];
      if (options.directory === true) {
        return dialogRequest<string>((req) => b.openFolderDialog(req, title, defaultPath)).then((p) => p || null);
      }
      const multiple = options.multiple === true;
      return dialogRequest<unknown[]>((req) => b.openFileDialog(req, title, defaultPath, filters, multiple)).then((picked) => {
        if (multiple) return picked.length > 0 ? picked : null;
        return picked.length > 0 ? picked[0] : null;
      });
    }
    case "plugin:dialog|save": {
      if (!b) return null;
      const options = (args.options ?? {}) as Record<string, unknown>;
      const filters = Array.isArray(options.filters) ? options.filters : [];
      return dialogRequest<string>((req) =>
        b.saveFileDialog(req, String(options.title ?? ""), String(options.defaultPath ?? ""), filters),
      ).then((p) => p || null);
    }
    case "plugin:dialog|message": {
      if (!b) return false;
      const buttons = (args.buttons ?? {}) as Record<string, unknown>;
      return dialogRequest<boolean>((req) =>
        b.messageBox(
          req,
          String(args.title ?? ""),
          String(args.message ?? ""),
          String(args.kind ?? "info"),
          String(buttons.ok ?? ""),
          String(buttons.cancel ?? ""),
        ),
      );
    }
    case "plugin:opener|open_url":
      b?.openExternal(String(args.url ?? ""));
      return null;
    case "plugin:opener|open_path":
      b?.openFile(String(args.path ?? ""));
      return null;
    case "plugin:opener|reveal_item_in_dir": {
      const paths = Array.isArray(args.paths) ? args.paths : [];
      if (paths.length > 0) b?.revealInFolder(String(paths[0]));
      return null;
    }
    default:
      if (cmd.startsWith("plugin:window|") || cmd.startsWith("plugin:webview|")) return null;
      return undefined;
  }
}

function invoke(cmd: string, rawArgs?: Record<string, unknown>): Promise<unknown> {
  const args = rawArgs ?? {};
  // 本窗口打开项目：桌面命令 window_open_project(inNew=false) 转成服务端
  // 认识的 open_project（同 label）；inNew 走 handleDesktopCommand 的原生新窗口
  if (cmd === "window_open_project" && args.inNew === false) cmd = "open_project";
  if (cmd.startsWith("plugin:")) {
    const local = handlePluginCommand(cmd, args);
    if (local !== undefined) return Promise.resolve(local);
  }
  const desktop = handleDesktopCommand(cmd, args);
  if (desktop !== undefined) return Promise.resolve(desktop);

  const callChannels: number[] = [];
  const encoded = encodeWebArgs(args, callChannels);
  if (!bridge) {
    for (const cid of callChannels) endChannel(cid);
    return Promise.reject({ kind: "io", message: "Steer 桥未连接" });
  }
  const id = nextInvokeId++;
  for (const cid of callChannels) {
    activeChannels.add(cid);
    bridge.registerChannel(cid);
  }
  return new Promise((resolve, reject) => {
    pending.set(id, { cmd, args: encoded as Record<string, unknown>, resolve, reject });
    try {
      bridge!.send(
        JSON.stringify({ jsonrpc: "2.0", id, method: "invoke", params: { window: label, cmd, args: encoded } }),
      );
    } catch (e) {
      pending.delete(id);
      for (const cid of callChannels) endChannel(cid);
      reject({ kind: "io", message: e instanceof Error ? e.message : String(e) });
    }
  });
}

function onServerMessage(raw: string): void {
  let msg: Record<string, unknown>;
  try {
    msg = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return;
  }
  // 应答：结算 pending
  if ("result" in msg || "error" in msg) {
    const id = Number(msg.id ?? 0);
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    if ("result" in msg) {
      const r = msg.result as { status?: string; error?: unknown } | null;
      if (r && typeof r === "object" && r.status === "error") {
        console.warn("[steer-bridge] 命令信封错误", call.cmd, JSON.stringify(r.error));
        if (isNoProjectSaveMiss(call.cmd, r.error)) {
          call.resolve({ status: "ok", data: null });
          return;
        }
        const path = call.cmd === "doc_save" ? saveErrorPath(r.error) : null;
        if (path && !call.retried) {
          call.retried = true;
          // 重建被删文件再重试保存：数据落盘，关窗不被永久挡住
          void invoke("fs_create_file", { path }).then(
            () => {
              const retryId = nextInvokeId++;
              pending.set(retryId, call);
              bridge?.send(JSON.stringify({
                jsonrpc: "2.0", id: retryId, method: "invoke",
                params: { window: label, cmd: call.cmd, args: call.args },
              }));
            },
            () => call.resolve(msg.result ?? null),
          );
          return;
        }
      }
      call.resolve(msg.result ?? null);
    }
    else {
      const error = errorFromReply(msg.error as { message?: string } | undefined);
      console.warn("[steer-bridge] invoke 失败", call.cmd, JSON.stringify(error));
      if (isNoProjectSaveMiss(call.cmd, error)) {
        call.resolve(null);
        return;
      }
      call.reject(error);
    }
    return;
  }
  const method = String(msg.method ?? "");
  const params = (msg.params ?? {}) as Record<string, unknown>;
  switch (method) {
    case "event":
      dispatchLocalEvent("ide://event", params.event);
      return;
    case "plugin":
      dispatchLocalEvent("ide://plugin", params.event);
      return;
    case "channel":
      deliverChannel(Number(params.id ?? 0), params.data);
      return;
    case "channelEnd":
      endChannel(Number(params.id ?? 0));
      return;
    default:
      // 服务端主动请求（plugin_secret 等）：P0 一律回 null（无密钥 UI）
      if ("id" in msg && bridge) {
        bridge.send(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: null }));
      }
      return;
  }
}

/**
 * 安装 internals shim 并连上 QWebChannel。不在 Qt 宿主里（qwebchannel.js 加载
 * 失败/无 transport）时不安装 internals，页面退回纯浏览器模式（devSamples）。
 */
export async function initSteerRuntime(): Promise<boolean> {
  if ("__TAURI_INTERNALS__" in window) return false;

  const internals = {
    invoke,
    transformCallback: (callback?: (payload: unknown) => void, once = false) => {
      const id = nextCallbackId++;
      if (callback) callbacks.set(id, { fn: callback, once });
      return id;
    },
    unregisterCallback: (id: number) => {
      activeChannels.delete(id);
      callbacks.delete(id);
      channelSeq.delete(id);
    },
    convertFileSrc: (filePath: string) => filePath,
    metadata: {
      currentWindow: { label },
      currentWebview: { windowLabel: label, label },
      windows: [{ label }],
      webviews: [{ windowLabel: label, label }],
    },
  };
  const eventInternals = {
    unregisterListener: (event: string, eventId: number) => {
      removeEventListener(event, eventId);
    },
  };
  Object.assign(window, {
    __TAURI_INTERNALS__: internals,
    __TAURI_EVENT_PLUGIN_INTERNALS__: eventInternals,
  });

  try {
    await loadQWebChannelScript();
    const transport = window.qt?.webChannelTransport;
    if (!transport) throw new Error("qt.webChannelTransport 不存在");
    const connected = await new Promise<{ objects?: Record<string, unknown> }>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("QWebChannel 连接超时")), 15000);
      try {
        window.QWebChannel!(transport, (channel: unknown) => {
          window.clearTimeout(timer);
          resolve(channel as { objects?: Record<string, unknown> });
        });
      } catch (failure) {
        window.clearTimeout(timer);
        reject(failure instanceof Error ? failure : new Error(String(failure)));
      }
    });
    const raw = connected.objects?.openidea;
    if (!raw) throw new Error("通道里没有 openidea 对象");
    bridge = raw as SteerBridgeObject;
  } catch (failure) {
    // 连不上宿主：撤掉 internals，退回纯浏览器模式
    delete window.__TAURI_INTERNALS__;
    delete window.__TAURI_EVENT_PLUGIN_INTERNALS__;
    console.warn("Steer 运行时桥不可用，退回纯浏览器模式", failure);
    return false;
  }

  // chrome 形态对齐独立安装版：macOS overlay（页面标题栏留 82px 红绿灯位，
  // 宿主补画红绿灯与缩放边）；Win/Linux frameless（页面自画 caption 与把手）。
  // 早期「overlay 压字」结论是被 platformInfo 早求值 bug 污染的（overlay 从未
  // 生效）；修复后 .overlay padding 对 workbench 与 welcome 栏都生效。
  // os 字段不动——macOS keymap 与 Cmd 语义保持。subscribe 保证 loadPlatformInfo
  // 异步覆盖后仍收敛。
  // 同值不 setState：zustand 的 setState 传对象字面量时即使值相同也换新 state
  // 并通知订阅者，无条件 set 会在 subscribe 里无限递归爆栈
  const mac = /Mac|darwin/i.test(navigator.userAgent);
  const applyChrome = () => {
    const s = usePlatform.getState();
    if (s.overlayTitleBar !== mac || s.framelessTitleBar !== !mac)
      usePlatform.setState({ overlayTitleBar: mac, framelessTitleBar: !mac });
  };
  applyChrome();
  usePlatform.subscribe(applyChrome);

  // B2：invoke/channel id 每窗口各自从 1 起会跨窗串台（回程帧只有 id）。
  // 宿主 attach 时分配窗口 slot，shim 以 slot*1e9 为基址铸 id——唯一性由构造
  // 保证，宿主路由表无需重写 payload（盲透传纪律不破）。transformCallback
  // 是 Channel id 的唯一来源（上游 encodeWebArgs 读 Channel.id），一并覆盖。
  // 复审 M2：必须先于任何 invoke（含下方 locale 对齐 IIFE）设基址
  const idBase = Math.max(0, Number(bridge.windowSlot) || 0) * 1_000_000_000;
  nextInvokeId = idBase + 1;
  nextCallbackId = idBase + 1;

  // 诊断把手（?steerDebug=1 门控）：probe/联调取页面内部状态
  if (new URLSearchParams(window.location.search).has("steerDebug")) {
    (window as unknown as Record<string, unknown>).__steerDebug = {
      useI18n,
      usePlatform,
      invoke,
      // 联调铸 Channel（encodeWebArgs 认 __TAURI_TO_IPC_KEY__）：双窗串台回归用
      makeChannel: (fn: (message: unknown) => void) => {
        const id = nextCallbackId++;
        callbacks.set(id, { fn: (p) => fn((p as { message?: unknown }).message), once: false });
        return { __TAURI_TO_IPC_KEY__: () => `__CHANNEL__:${id}` };
      },
    };
  }

  // 首启 locale 对齐：上游默认 locale=en（settings.rs），独立安装版常已设成
  // system/zh；新集成窗首启若全局仍 en 且 OS 非 en，写一次 system（localStorage
  // 标记，之后手动选择不再干预）。SettingsChanged 事件驱动 i18n live 切换。
  void (async () => {
    try {
      // 标记存 sidecar 状态目录（bridge 文件标记），随 state 重置；localStorage
      // 在 WebEngine profile 跨 state 共享，重复运行同路径 state 会误跳过对齐
      if (await bridge.alignedMarkerTaken()) return;
      const sys = (navigator.language || "en").toLowerCase().split(/[-_]/)[0];
      if (sys === "en") return;
      const r = (await invoke("settings_get_global", {})) as { appearance?: { locale?: string } } | null;
      if ((r?.appearance?.locale ?? "en") !== "en") return;
      await invoke("settings_set", { scope: "global", key: "appearance.locale", value: JSON.stringify("system") });
      // 上游关最后一扇项目窗回 Welcome（returnsToWelcome）；本集成里关窗即关窗，
      // 首启对齐 closeWithoutWelcome=true（与 locale 同批，手动改回不再干预）。
      // settings_set 的 value 是「JSON 文本」：string settings 用 JSON 字符串
      // （如 locale 的 "system"），bool settings 必须用 JSON bool——写成字符串
      // 会被 sidecar 以 invalid type 拒绝，整批对齐失败、关窗又退回 Welcome。
      await invoke("settings_set", { scope: "global", key: "general.closeWithoutWelcome", value: JSON.stringify(true) });
      // locale 只在 workbenchBoot 与设置 UI 变更时应用：运行时写完主动生效
      await setLocale("system");
      bridge.setAlignedMarker();
    } catch (e) {
      console.warn("[steer-bridge] locale 对齐失败", e);
    }
  })();

  // Tauri macOS 会把 document.title 自动同步到 NSWindow.title；WebEngine 无此
  // 机制，宿主补：title 变化 → bridge.title → QML 窗口标题（dock/任务栏对齐）
  const syncTitle = () => {
    if (bridge) bridge.title = document.title;
  };
  const titleEl = document.querySelector("title");
  if (titleEl) {
    new MutationObserver(syncTitle).observe(titleEl, { childList: true, subtree: true, characterData: true });
  }
  syncTitle();

  // 原生菜单栏条目 → 页面动作注册表
  bridge.actionRequested.connect((id: unknown) => {
    void executeAction(String(id));
  });
  bridge.dialogFinished.connect((req: unknown, result: unknown) => {
    const resolve = pendingDialogs.get(Number(req));
    if (resolve) {
      pendingDialogs.delete(Number(req));
      resolve(result);
    }
  });
  bridge.messageReceived.connect((first: unknown) => onServerMessage(String(first)));
  bridge.backendExited.connect((code: unknown) => {
    console.warn("OpenIDEA 后端退出，exitCode =", code);
    rejectAllPending("OpenIDEA 后端连接已断开");
    for (const id of [...activeChannels]) endChannel(id);
  });
  // 原生关窗（OS 关窗/应用退出路径）：给页面守卫机会；无监听者直接销毁
  bridge.closeRequested.connect(() => {
    const listeners = eventListeners.get("tauri://close-requested");
    if (!listeners || listeners.size === 0) {
      bridge?.windowDestroy();
      return;
    }
    dispatchLocalEvent("tauri://close-requested", {});
  });
  return true;
}