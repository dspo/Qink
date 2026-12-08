/**
 * 框架控制面（宿主路由）最小类型。见 docs/subapp-framework.md §5.2。
 *
 * 框架 op v1 只有 hello + metrics：hello 是历史例外，留在应用控制路由
 * `/process`（pi 现行握手词，mux 应答）；metrics 走专用路由 `/host`——
 * SidecarRuntime 拦截后转 MetricsBus，应用路由词汇零污染。新 op 走专用
 * 路由，不与应用 op 共用命名空间（评审 P2）。
 */

/** 框架控制专用路由：sidecar → 宿主的框架 op（v1 只有 metrics） */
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