/**
 * `@steer/plugin-shell`：qink-plugin-shell 的页面侧绑定。页面（pi-app 等 web
 * 子应用）以 npm 包的形式消费宿主的频道对象，**不感知 WebChannel**——Tauri
 * `@tauri-apps/plugin-*` 的分法：宿主能力封装成插件包，页面只认有类型的客户端
 * （讨论稿 pi-migrate-plugin-shell-discussion.md §1–§3、§5）。
 *
 * 宿主侧每个 web sheet（Steer/WebAppSheet.qml）声明一个 SidecarChannel
 * （src/backend/plugins/shell/SidecarChannel.h）并以 WebChannel.id "channel" 注册进
 * 本 sheet 的 QWebChannel；本包经 @steer/web-sdk 连通道、取对象、把 Qt 对象包成
 * SidecarChannelClient：
 * - 属性（address / established / state / stateData / lastActiveAt / stateSummary）
 *   用 getter 读裸对象的现值——QWebChannel 连接后属性已同步，页面晚连（如重载
 *   后 attach 回原频道）也读到现值；类型兜底（String / Number / !!，stateData 非
 *   对象则 {}），页面拿到的永远是声明类型；
 * - 信号经 on(event, cb) 订阅，返回退订函数；state 事件（宿主的 stateChanged）
 *   无参，回调里读属性现值——QWebChannel 先更新属性缓存再派发 NOTIFY；
 * - 方法 send / establish / close 原样调宿主；establish / close 显式传参 {}，
 *   不给 QWebChannel 少参的调用形态留隐患（省略参数 = 复用上次 open 的参数，
 *   是宿主侧语义：宿主收到空对象同样复用，页面不必自己记上次的参数）。
 *
 * 状态词汇（loading / ready / running / waiting / error，未报过为 ""）与
 * lastActiveAt / stateSummary 的含义见 framework/protocol/src/host.ts 的
 * ChannelStateOp。本包不从 @steer/protocol 导入——页面侧包零运行时依赖，与
 * web-sdk 同款纪律（页面 SDK 不含 sidecar 协议；将来真要共享词汇再 type-only
 * import 并同步依赖）。
 */
import { connectChannel, isQtSignal, subscribe } from "@steer/web-sdk";

/**
 * 频道事件（宿主信号名的页面侧词汇）：message = messageReceived(text)，
 * state = stateChanged()（无参，读属性现值）；其余与宿主信号同名。
 */
export type ChannelEvent =
  | "message"
  | "opened"
  | "openFailed"
  | "closed"
  | "exited"
  | "startFailed"
  | "pendingDropped"
  | "state";

export interface SidecarChannelClient {
  /** 频道地址（不透明字符串）：页面从这知道自己是谁，不再靠路由 */
  readonly address: string;
  /** channel.open 应答 ok 之后为 true；openFailed / close / 进程退出转 false */
  readonly established: boolean;
  /** sidecar 最近报告的状态（loading / ready / running / waiting / error），未报过为 "" */
  readonly state: string;
  /** 最近一份状态随附数据（对宿主不透明，页面自解；装载清单、页脚从这里派生） */
  readonly stateData: Record<string, unknown>;
  /** 最近一次活动时刻（epoch ms），未报过为 0 */
  readonly lastActiveAt: number;
  /** 随状态报告的一句话人话（宿主终止询问对话框用），未报过为 "" */
  readonly stateSummary: string;
  /** 向频道写一帧文本（宿主加地址前缀）；空串直接返回不发 */
  send(text: string): void;
  /** 开（或重发 open）频道：页面每次加载后调一次；params 省略 = 复用上次 open 的参数 */
  establish(params?: Record<string, unknown>): void;
  /** 关频道：宿主等 sidecar ack 才发 closed()；params 归应用解释（如 graceMs） */
  close(params?: Record<string, unknown>): void;
  /** 订阅频道事件，返回退订函数；state 事件回调无参，读属性现值 */
  on(event: ChannelEvent, cb: (...args: any[]) => void): () => void;
}

/** 事件 → 宿主信号名 */
const EVENT_SIGNALS = {
  message: "messageReceived",
  opened: "opened",
  openFailed: "openFailed",
  closed: "closed",
  exited: "exited",
  startFailed: "startFailed",
  pendingDropped: "pendingDropped",
  state: "stateChanged",
} as const satisfies Record<ChannelEvent, string>;

/**
 * 宿主 SidecarChannel 的 QWebChannel 形状：方法名与 Q_INVOKABLE 一一对应，信号
 * 名与 Qt 信号一一对应；属性带 NOTIFY，QWebChannel 连接后已同步。process /
 * filter / attach / sendBytes / bytesReceived / stateReceived 是宿主侧（QML）或
 * 字节面的成员，页面不用，不在形状里。
 */
interface RawChannel extends Record<(typeof EVENT_SIGNALS)[ChannelEvent], unknown> {
  address: unknown;
  established: unknown;
  state: unknown;
  stateData: unknown;
  lastActiveAt: unknown;
  stateSummary: unknown;
  send(this: unknown, text: string): void;
  establish(this: unknown, params: Record<string, unknown>): void;
  close(this: unknown, params: Record<string, unknown>): void;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

/** 形状判据：三个方法与数据面信号 messageReceived 都要在（缺一就是别的对象或半截宿主） */
function isRawChannel(raw: unknown): raw is RawChannel {
  if (!isRecord(raw)) return false;
  return (
    typeof raw.send === "function" &&
    typeof raw.establish === "function" &&
    typeof raw.close === "function" &&
    isQtSignal(raw.messageReceived)
  );
}

/**
 * 取频道：连接失败或通道里没有形状完整的频道对象（缺 send / establish /
 * close 方法或缺 messageReceived 信号）都 reject，调用方自行 catch 降级。
 */
export async function connectSidecarChannel(channelId = "channel"): Promise<SidecarChannelClient> {
  const objects = await connectChannel();
  const raw = objects[channelId];
  if (!isRawChannel(raw)) {
    throw new Error(`通道里没有形状完整的 ${channelId} 对象`);
  }
  return {
    get address() {
      return String(raw.address ?? "");
    },
    get established() {
      return !!raw.established;
    },
    get state() {
      return String(raw.state ?? "");
    },
    get stateData() {
      return isRecord(raw.stateData) ? raw.stateData : {};
    },
    get lastActiveAt() {
      return Number(raw.lastActiveAt) || 0;
    },
    get stateSummary() {
      return String(raw.stateSummary ?? "");
    },
    send(text) {
      if (text === "") return;
      raw.send(text);
    },
    establish(params) {
      raw.establish(params ?? {});
    },
    close(params) {
      raw.close(params ?? {});
    },
    on(event, cb) {
      const name = EVENT_SIGNALS[event];
      const signal = raw[name];
      if (!isQtSignal(signal)) {
        throw new Error(`频道对象没有 ${name} 信号（${event}）`);
      }
      return subscribe(signal, cb);
    },
  };
}
