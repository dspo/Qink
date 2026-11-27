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

/** 释放会话 runtime（会话文件保留） */
export interface CloseControlRequest {
  op: "close";
  id: string;
}

/** 宿主 → 后端的控制请求 */
export type ControlRequest = HelloControlRequest | OpenControlRequest | CloseControlRequest;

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

/** 后端 → 宿主的控制应答 */
export type ControlResponse = HelloControlResponse | OpenControlResponse | CloseControlResponse;
