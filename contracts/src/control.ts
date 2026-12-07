/**
 * 控制面 `/process` 的类型：会话的建立/释放与进程握手。
 * 见 docs/pi-harness-protocol.md §4.2。负载是复用器自己的少量控制消息，
 * 不混进 Pi 信纸。
 */

import { PROTOCOL_VERSION } from "./frame";

/** 握手 */
export interface HelloControlRequest {
  op: "hello";
}

/** 建立或附着会话 runtime；id 由客户端铸造，cwd 是会话工作目录 */
export interface OpenControlRequest {
  op: "open";
  id: string;
  cwd: string;
}

/**
 * 释放会话 runtime（会话文件保留）。graceMs 省略或 0 即立即释放；
 * 大于 0 时先 abort 在途 turn 与级联子代理、宽限内等落定再释放
 * （docs/sheet-termination-protocol.md）。
 */
export interface CloseControlRequest {
  op: "close";
  id: string;
  graceMs?: number;
}

/** 查询会话活动状态（终止裁决用）：复用器自己的生命周期元数据，不是 Pi 信纸 */
export interface StatusControlRequest {
  op: "status";
  id: string;
}

/** 宿主 → 后端的控制请求 */
export type ControlRequest =
  | HelloControlRequest
  | OpenControlRequest
  | CloseControlRequest
  | StatusControlRequest;

/** hello 应答，同时是「进程就绪」信号 */
export interface HelloControlResponse {
  op: "hello";
  ok: true;
  piVersion: string;
  protocolVersion: number;
}

export function helloResponse(piVersion: string): HelloControlResponse {
  return { op: "hello", ok: true, piVersion, protocolVersion: PROTOCOL_VERSION };
}

/** open 成功 */
export interface OpenOkControlResponse {
  op: "open";
  id: string;
  ok: true;
}

/** open 失败（例如 cwd 不存在） */
export interface OpenErrorControlResponse {
  op: "open";
  id: string;
  ok: false;
  error: string;
}

export type OpenControlResponse = OpenOkControlResponse | OpenErrorControlResponse;

/** close 应答：runtime 已释放 */
export interface CloseControlResponse {
  op: "close";
  id: string;
  ok: true;
}

/**
 * 会话活动状态：终止谓词的分量。running 是「有任何在跑/未决」的折叠
 * （turn / 后台 bash / 压缩 / 未决界面请求 / 未决 ask / live 子代理），
 * 供 sheet 实现者裁决「立即退出 / 处理后事 / 问用户」。休眠或未知会话
 * 不在跑。summary 是活跃分量拼成的人话，询问对话框直接用。
 */
export interface SessionActivity {
  running: boolean;
  turnRunning: boolean;
  bashRunning: boolean;
  compacting: boolean;
  pendingUICount: number;
  pendingAskCount: number;
  subagentRunning: boolean;
  summary?: string;
}

/**
 * 会话活态快照（控制面 activity 通知）：容器行画 running / unread / error
 * 的运行时事实，不是终止谓词。
 *
 * 与 SessionActivity 的区别是刻意的：
 * - `running` 只折叠**物理在跑**的分量（主 turn / 后台 bash / 压缩 / live
 *   子代理），不含 pending 界面请求与待答提问——「在算」与「等人」是两回事，
 *   后者在容器行上走 unread 通道；终止谓词仍然保守地把 pending 算进在跑。
 * - `lastTurnFailed` 只看最后一轮主 agent：以最后一条 assistant `message_end`
 *   的 `stopReason === "error"` 为准（error 置位、其余清位），`agent_start` 清位；
 *   aborted / length 与工具报错都不算。
 * - `lastActiveAt` 是事件驱动的最近活动时刻（epoch ms）；后台子代理长跑没有
 *   主事件时，复用器用低频心跳（`markActive()`）续上。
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
}

/**
 * 会话展示态（issue_14）：activity 快照的优先级折叠，宿主容器行/页签/spinner
 * 直接消费，不再各自拼谓词。优先级 error > waiting > running > ready：
 * - error：最后一轮以 error 结束（lastTurnFailed）；
 * - waiting：阻塞待人（pendingUICount / pendingAskCount 任一非零）——与页面
 *   waitingUser 谓词同语义；「在算」让位于「等人」，物理在跑的分量不掩盖阻塞；
 * - running：物理在跑（turn / 后台 bash / 压缩 / live 子代理）；
 * - ready：以上皆无。
 * 权威在 harness 侧从 RPC 事件流折叠（pending 计数由 runtime 维护），随
 * activity 通知下发；宿主按会话自折叠计数，不新增 app → 宿主上报通道。
 */
export type SessionState = "error" | "waiting" | "running" | "ready";

/** 活态快照 → 展示态的单一折叠出口（优先级见 SessionState 注释） */
export function foldSessionState(state: SessionLiveState): SessionState {
  if (state.lastTurnFailed) return "error";
  if (state.pendingUICount > 0 || state.pendingAskCount > 0) return "waiting";
  if (state.running) return "running";
  return "ready";
}

/** 会话活动通知（后端 → 宿主 → 页面）：通知而非应答，不配对请求（仿 progress）。
 * state 是快照的优先级折叠（foldSessionState），随每条通知下发——单一事实源 */
export interface ActivityControlMessage extends SessionLiveState {
  op: "activity";
  id: string;
  state: SessionState;
}

export function sessionActivity(id: string, state: SessionLiveState): ActivityControlMessage {
  return { op: "activity", id, ...state, state: foldSessionState(state) };
}

/** status 成功：带回活动状态 */
export interface StatusOkControlResponse extends SessionActivity {
  op: "status";
  id: string;
  ok: true;
}

/** status 失败（未知 id） */
export interface StatusErrorControlResponse {
  op: "status";
  id: string;
  ok: false;
  error: string;
}

export type StatusControlResponse = StatusOkControlResponse | StatusErrorControlResponse;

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
 * 会话装载进度通知（后端 → 宿主 → 页面）：attach 各阶段完成即发，先于同会话
 * 的 open 应答（同一条 stdout，顺序天然成立）。仅真实 attach 发——命中活
 * runtime 的幂等 open 不发（那种 open 只重放与重发，没有装载发生）。
 *
 * **每个会话独立装载**（User 定案）：新建与历史会话一律发 models + resources，
 * 页面一律画播报清单 + 横幅明细——用户视角里每个对话都独立装载自己的资源，
 * 后端的进程复用与模型目录缓存是实现细节，不泄漏到协议（没有 kind 字段）。
 *
 * 宿主既消费也转发：经对应桥的 bootState 属性/信号投给页面。
 * 载荷字段平铺在消息顶层（不套 data 信封）：字段少，宿主的 QJsonDocument 直读。
 */
export type BootProgressControlMessage =
  | ({ op: "progress"; id: string; phase: "models"; elapsedMs: number } & ModelsBootData)
  | ({ op: "progress"; id: string; phase: "resources"; elapsedMs: number } & ResourcesBootData);

/** 后端 → 宿主的控制应答。progress / activity 是通知不是应答：不配对请求，宿主消费后转发页面 */
export type ControlResponse =
  | HelloControlResponse
  | OpenControlResponse
  | CloseControlResponse
  | StatusControlResponse
  | BootProgressControlMessage
  | ActivityControlMessage;

/** 附着进度消息的构造：phase 与它的载荷字段平铺在同一层，宿主按 phase 取字段 */
export function bootProgress(
  id: string,
  phase: "models" | "resources",
  elapsedMs: number,
  data: ModelsBootData | ResourcesBootData,
): BootProgressControlMessage {
  return { op: "progress", id, phase, elapsedMs, ...data } as BootProgressControlMessage;
}
