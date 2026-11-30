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

/** 后端 → 宿主的控制应答 */
export type ControlResponse =
  | HelloControlResponse
  | OpenControlResponse
  | CloseControlResponse
  | StatusControlResponse;
