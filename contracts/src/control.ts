/**
 * Pi 在 `/host` 频道面上报告的**状态快照形状**（线协议 v3）。见
 * docs/pi-harness-protocol.md §4。
 *
 * 这里不再有 open / close / status / progress / activity 的请求与应答：开关
 * 就是频道的开关（`/host` 的 channel.open / channel.close，sidecar-sdk 编排
 * 应答），握手是框架的 hello，装载与运行态经 `/host` 的 channel.state 报告
 * （`ChannelStateOp`：summary / lastActiveAt 是框架字段、宿主消费，data 对
 * 宿主不透明）。本文件只定义那份 data 与折叠出展示态的活态快照——Pi 的
 * 应用语义，不混进 Pi 信纸，也不混进 @steer/protocol。
 */

import type { ChannelState, ChannelStateOp } from "./frame";

/**
 * 公共频道（信封地址为空串）在复用器表里对应的会话 id。无空格的整帧地址
 * 为空——Pi 自带的 RpcClient 不加修改就能驱动后端；复用器把它视同这个名字
 * 的会话（runtime 的会话 id、会话文件名沿用），出站回到空地址。它是 Pi 的
 * 概念，所以住在这里而不是 @steer/protocol。
 */
export const DEFAULT_SESSION_ID = "default";

/**
 * 会话活态快照（channel.state 的 data.live）：容器行画 running / unread /
 * error 的运行时事实。
 *
 * - `running` 只折叠**物理在跑**的分量（主 turn / 后台 bash / 压缩 / live
 *   子代理），不含 pending 界面请求与待答提问——「在算」与「等人」是两回事，
 *   后者在容器行上走 unread 通道（state waiting）。
 * - `lastTurnFailed` 只看最后一轮主 agent：以最后一条 assistant `message_end`
 *   的 `stopReason === "error"` 为准（error 置位、其余清位），`agent_start` 清位；
 *   aborted / length 与工具报错都不算。
 * - `lastActiveAt` 是事件驱动的最近活动时刻（epoch ms）；后台子代理长跑没有
 *   主事件时，复用器用低频心跳（`markActive()`）续上。
 * - `summary` 是活跃分量拼成的一句话人话，宿主终止询问对话框直接用。
 */
export interface SessionLiveState {
  /** 物理活动折叠：turnRunning || bashRunning || compacting || subagentRunning */
  running: boolean;
  turnRunning: boolean;
  bashRunning: boolean;
  compacting: boolean;
  pendingUICount: number;
  pendingAskCount: number;
  subagentRunning: boolean;
  lastTurnFailed: boolean;
  /** 最后一轮错误的人话（assistant message.errorMessage，无则省略） */
  lastErrorMessage?: string;
  lastActiveAt: number;
  /**
   * 一句话人话：活跃分量拼成（「正在运行 turn · 子代理运行中」「1 个待应答
   * 提问」），随 channel.state 的顶层 summary 下发；空闲 / ready 不带。控制面
   * status 退役后终止裁决读最近一次状态报告（最多晚 1 秒），人话跟着快照走。
   */
  summary?: string;
}

/**
 * 会话展示态（issue_14）：活态快照的优先级折叠，宿主容器行/页签/spinner
 * 直接消费，不再各自拼谓词。优先级 error > waiting > running > ready：
 * - error：最后一轮以 error 结束（lastTurnFailed）；
 * - waiting：阻塞待人（pendingUICount / pendingAskCount 任一非零）——与页面
 *   waitingUser 谓词同语义；「在算」让位于「等人」，物理在跑的分量不掩盖阻塞；
 * - running：物理在跑（turn / 后台 bash / 压缩 / live 子代理）；
 * - ready：以上皆无。
 * 权威在 harness 侧从 RPC 事件流折叠（pending 计数由 runtime 维护），随
 * channel.state 下发；宿主按会话自折叠计数，不新增 app → 宿主上报通道。
 */
export type SessionState = "error" | "waiting" | "running" | "ready";

/** 活态快照 → 展示态的单一折叠出口（优先级见 SessionState 注释） */
export function foldSessionState(state: SessionLiveState): SessionState {
  if (state.lastTurnFailed) return "error";
  if (state.pendingUICount > 0 || state.pendingAskCount > 0) return "waiting";
  if (state.running) return "running";
  return "ready";
}

/** 一条技能诊断：出错技能的 SKILL.md 路径（缺失时缺省）+ 原话 */
export interface SkillWarning {
  path?: string;
  message: string;
}

/** models 阶段：LLM 目录就绪（provider 目录与鉴权表建好，全部来自本地缓存，不走网络） */
export interface ModelsBootData {
  /** provider id 列表 */
  providers: string[];
  /** 模型总数 */
  models: number;
}

/**
 * resources 阶段：上下文 + 技能 + 扩展装载完成。SDK 一次 reload 装完三者，
 * 无法更细；tools/mcps/subagents 三面（issue_21）是同一装载期的发现结果：
 * 工具清单在会话创建后读（内建 + 扩展已注册者，`mcp__*` 另见 mcps），
 * MCP server 与子代理定义从各自目录读。这些面是初始化 loadout 编辑的
 * 全量目录底稿（`_zu/loadout/get` 的 available 同源）。
 */
export interface ResourcesBootData {
  /** 上下文文件路径（AGENTS.md 一类，含全局与祖先链） */
  contextFiles: string[];
  /** 技能名 */
  skills: string[];
  /** 技能诊断（加载失败、名字非法等，对应 Pi TUI 的 Skill warnings），带出处 */
  skillWarnings: SkillWarning[];
  /** 扩展路径（hidden 除外） */
  extensions: string[];
  /** 扩展装载错误 */
  extensionErrors: string[];
  /** 项目信任判定结果；false = 未信任，项目本地设置/扩展/技能未装载 */
  trusted: boolean;
  /** 工具名全量（会话注册的内建与扩展工具；`mcp__*` 工具不在本面） */
  tools: string[];
  /** MCP server 名（全局 mcp.json + 受信项目 .pi/mcp.json，项目同名覆盖） */
  mcps: string[];
  /** 子代理定义名（builtin + personal + 受信项目） */
  subagents: string[];
}

/**
 * 附着装载进度（channel.state 的 data.boot）：attach 各阶段完成即报（state
 * 为 loading），先于同频道的 channel.open 应答（同一 stdout，顺序天然成立）。
 * 仅真实 attach 发——命中活 runtime 的幂等 open 不发（那种 open 只重放与
 * 重发，没有装载发生）。
 *
 * **每个会话独立装载**（User 定案）：新建与历史会话一律报 models + resources，
 * 页面一律画播报清单 + 横幅明细——用户视角里每个对话都独立装载自己的资源，
 * 后端的进程复用与模型目录缓存是实现细节，不泄漏到协议（没有 kind 字段）。
 * phase 与它的载荷字段平铺在同一层，页面按 phase 取字段。
 */
export type BootProgress = { phase: "models" | "resources"; elapsedMs: number } & (
  | ModelsBootData
  | ResourcesBootData
);

/**
 * channel.state 的 data（对宿主不透明，原样转交页面，由页面自解）：
 * - `boot`：最近一次附着的装载载荷，在场才带——复用器跨休眠保留（与活态
 *   快照同款），页面重载 / 后端休眠后清单仍在；装载中（state loading）只有它；
 * - `live`：活态快照，runtime 活着或刚释放（收口快照）时在场。
 *
 * 写成 type alias 而不是 interface：它要能赋给 @steer/protocol 的
 * `ChannelStateOp.data?: Record<string, unknown>`，interface 没有隐式索引签名。
 */
export type ChannelStateData = {
  boot?: BootProgress;
  live?: SessionLiveState;
};

/** channelStateOp 的可选字段：只带在场的键 */
export interface ChannelStateOptions {
  /** 一句话人话：宿主终止询问对话框直接用（活态快照的 summary） */
  summary?: string;
  /** epoch ms：最近一次活动时刻，宿主 unread / 在不在跑的判定依据 */
  lastActiveAt?: number;
  /** Pi 的状态数据（ChannelStateData）；空对象视为不在场 */
  data?: ChannelStateData;
}

/**
 * channel.state 通知的构造：键序即线协议键序（op, address, state, summary,
 * lastActiveAt, data），只带在场的键。复用器是唯一出口——装载中（只有
 * boot）、活态推送、收口快照都从这里出，宿主只认一种形状。
 */
export function channelStateOp(address: string, state: ChannelState, opts: ChannelStateOptions = {}): ChannelStateOp {
  const notice: ChannelStateOp = { op: "channel.state", address, state };
  if (opts.summary !== undefined) notice.summary = opts.summary;
  if (opts.lastActiveAt !== undefined) notice.lastActiveAt = opts.lastActiveAt;
  if (opts.data !== undefined && Object.keys(opts.data).length > 0) notice.data = opts.data;
  return notice;
}
