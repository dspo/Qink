/**
 * 框架控制面（宿主路由）最小类型。见 docs/subapp-framework.md §5.2。
 *
 * 框架 op 不再只有 hello + metrics：
 * - hello 是历史例外，留在应用控制路由 `/process`（pi 现行握手词，mux 应答）；
 * - 其余框架 op 都走专用路由 `/host`，应用路由词汇零污染：
 *   - metrics（sidecar → 宿主）：SidecarRuntime 拦截后转 MetricsBus；
 *   - 频道 op（协议 v3）：宿主 → sidecar 的 channel.open / channel.close，
 *     sidecar → 宿主的同名应答与 channel.state 状态通知；
 *   - event（宿主事件/事实面）：sidecar → 宿主的边沿事实（events.ts）。
 *   新 op 走专用路由，不与应用 op 共用命名空间（评审 P2）。
 */

import type { EventOp } from "./events";

/** 框架控制专用路由：框架 op 的信封地址（v1 metrics；v3 起还有频道 op） */
export const HOST_ROUTE = "/host";

/**
 * metrics op 负载（sidecar → 宿主，`/host` 路由）。
 *
 * 业务计数挂 mux 出站路径 + 1s activityTicker 推送（§9.2：谁解释语义，
 * 谁拥有计数器）；进程内存归宿主 SystemMonitor OS 采样（1Hz），sidecar
 * 不自报 rss。标签基数纪律（§9.1）：禁止 sessionId/路径/URL/标题作标签。
 */
export interface HostMetricsOp {
  op: "metrics";
  /** 指标名：须已在 manifest metrics 声明（Prometheus 形命名，§9.1） */
  name: string;
  /** 标签键值：键与值域受 manifest MetricDecl.labels 约束 */
  labels?: Record<string, string>;
  /** gauge 是当前值；counter 是累计值（sidecar 回收重启重置，消费方按 rate 重置检测处理，§9.2） */
  value: number;
}

/**
 * 频道状态（channel.state.state）。宿主按它推 sheet handle：running → busy、
 * waiting → waiting、error → failed；不可见时进入 waiting → unread。
 */
export type ChannelState = "loading" | "ready" | "running" | "waiting" | "error";

/** 宿主 → sidecar：开频道。params 归应用解释（如 Pi 的 cwd），缺省为空对象 */
export interface ChannelOpenOp {
  op: "channel.open";
  address: string;
  params?: Record<string, unknown>;
}

/** 宿主 → sidecar：关频道。params 归应用解释（如 graceMs），缺省为空对象 */
export interface ChannelCloseOp {
  op: "channel.close";
  address: string;
  params?: Record<string, unknown>;
}

/** 宿主 → sidecar 的 /host 请求 */
export type HostRequest = ChannelOpenOp | ChannelCloseOp;

/** sidecar → 宿主：channel.open 的应答（ok:false 时 error 是错误原话或框架给出的原因） */
export interface ChannelOpenReply {
  op: "channel.open";
  address: string;
  ok: boolean;
  error?: string;
}

/** sidecar → 宿主：channel.close 的应答 */
export interface ChannelCloseReply {
  op: "channel.close";
  address: string;
  ok: boolean;
  error?: string;
}

/**
 * sidecar → 宿主：频道状态通知。
 *
 * - `summary`：一句话人话，宿主终止询问对话框直接用（「要终止吗？它正在……」）；
 * - `lastActiveAt`：epoch ms，最近一次活动时刻，宿主 unread / 在不在跑的判定依据；
 * - `data`：对宿主不透明，原样转交页面（装载清单、页脚等由页面自己解释）。
 *
 * summary / lastActiveAt 是框架级字段（宿主消费），data 是应用级（页面消费）。
 */
export interface ChannelStateOp {
  op: "channel.state";
  address: string;
  state: ChannelState;
  summary?: string;
  lastActiveAt?: number;
  data?: Record<string, unknown>;
}

/** sidecar → 宿主的 /host 通知：频道应答 + 状态 + metrics + 事件 */
export type HostNotice = ChannelOpenReply | ChannelCloseReply | ChannelStateOp | HostMetricsOp | EventOp;
