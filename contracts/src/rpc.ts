/**
 * Pi 信纸的线上类型：从 `@earendil-works/pi-coding-agent` 根入口转出。
 * 一个字段不改（docs/pi-harness-protocol.md §1）。前端只看这些类型，
 * 不看 SDK 的其余接口。
 */

export type {
  RpcCommand,
  RpcResponse,
  RpcSessionState,
  RpcExtensionUIRequest,
  RpcExtensionUIResponse,
  JsonAgentSessionEvent,
} from "@earendil-works/pi-coding-agent";

import type { RpcCommand as PiRpcCommand } from "@earendil-works/pi-coding-agent";

// Pi 1.5.0 的根入口没有导出图片内容块的名字（它在 pi-ai 里叫 ImageContent），
// 但 RpcCommand 的 images 字段就是同一类型：{ type: "image", data, mimeType }。
// 这里按线上字段推导，不另立一份结构——字段仍一个不改。
export type RpcImageContent = NonNullable<Extract<PiRpcCommand, { type: "prompt" }>["images"]>[number];

// Pi 1.5.0 的根入口没有导出 `RpcSlashCommand` 这个名字，但导出了结构相同的
// `SlashCommandInfo`（{ name, description?, source, sourceInfo }）。这里以线协议
// 的名字转出，宿主与页面只看本包。
export type {
  SlashCommandInfo as RpcSlashCommand,
} from "@earendil-works/pi-coding-agent";
