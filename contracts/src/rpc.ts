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

import type { RpcCommand as PiRpcCommand, RpcSessionState } from "@earendil-works/pi-coding-agent";

/**
 * harness 的 `get_state` 应答 data：Pi 的 `RpcSessionState` 之上加两个可选
 * 字段（Pi SDK 没有，harness 自己加；Pi 的字段一个不改）：
 * - `cwd`：本会话的工作目录。真实会话恒带；只读镜像只在能从 live 会话对象或
 *   转录文件头证实时带（排队中证不了就不带）——「get_state 诚实」口径不变；
 * - `readOnly: true`：只读镜像通道恒带，真实会话不带（页面据此走只读形态，
 *   不再由宿主喂属性）。
 */
export type ZuSessionState = RpcSessionState & { cwd?: string; readOnly?: true };

// Pi 1.10.0 的根入口没有导出图片内容块的名字（它在 pi-ai 里叫 ImageContent），
// 但 RpcCommand 的 images 字段就是同一类型：{ type: "image", data, mimeType }。
// 这里按线上字段推导，不另立一份结构——字段仍一个不改。
export type RpcImageContent = NonNullable<Extract<PiRpcCommand, { type: "prompt" }>["images"]>[number];

// Pi 1.10.0 的根入口没有导出 `RpcSlashCommand` 这个名字，但导出了结构相同的
// `SlashCommandInfo`（{ name, description?, source, sourceInfo }）。这里以线协议
// 的名字转出，宿主与页面只看本包。
export type {
  SlashCommandInfo as RpcSlashCommand,
} from "@earendil-works/pi-coding-agent";
