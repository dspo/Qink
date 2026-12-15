/**
 * 线上分帧（协议 v3）：一行 = 地址 + 一个空格 + 负载（信封 address + " " +
 * payload）。地址就是频道地址（Pi 的会话 id），不再有 /sessions/ 前缀；无空格
 * 的整帧地址为空（公共频道）。见 docs/pi-harness-protocol.md §2、§5。
 */

import { HOST_ROUTE } from "./host";

/** 应用控制路由的缺省值（SidecarHostOptions.controlRoute / SidecarSpec.controlRoute 可改）；v3 起只剩 hello */
export const PROCESS_ROUTE = "/process";

/** 单行上限：32 MiB */
export const MAX_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * 控制协议版本（hello 应答里的 protocolVersion）。
 * - 2 = 新增附着进度通知 op:"progress"；
 * - 3 = 频道化：信封地址即频道地址（不再有 /sessions/ 前缀）、控制路由只剩
 *   hello、频道 op（channel.open / channel.close / channel.state）走 /host。
 */
export const PROTOCOL_VERSION = 3;

/** 帧种类：host = 框架路由 /host；control = 应用控制路由（缺省 /process）；data = 频道数据面 */
export type FrameKind = "host" | "control" | "data";

/** 一帧的解析结果 */
export interface ParsedFrame {
  kind: FrameKind;
  /** 信封上的地址：data 帧是频道地址（无空格整帧为 ""，公共频道）；host / control 帧是对应路由本身 */
  address: string;
  /** 负载：地址之后的整段（含空格原样保留）；无空格整帧时就是整行 */
  payload: string;
}

/** 向一个地址拼一帧（出站方向：复用器给频道行加地址，控制应答加 /process；地址为空产出前导空格） */
export function frameLine(address: string, payload: string): string {
  return `${address} ${payload}`;
}

/**
 * 按第一个空格切出一行里的地址与负载。
 *
 * - `/host …` → host 行（框架 op：频道 open/close、metrics）。
 * - `<controlRoute> …` → control 行（hello）。
 * - 其余 `<address> …` → data 行：address 就是频道地址，原样交付，不认任何前缀。
 * - 无空格：整行是负载，address 为 ""（公共频道）——Pi 自带的 RpcClient 不加
 *   修改就能驱动后端。注意无空格的整行即使形如 `/process` 也不是控制行
 *   （没有负载的控制帧没有意义）。
 */
export function parseFrame(line: string, controlRoute: string = PROCESS_ROUTE): ParsedFrame {
  const spaceIndex = line.indexOf(" ");
  if (spaceIndex === -1) {
    return { kind: "data", address: "", payload: line };
  }
  const address = line.slice(0, spaceIndex);
  const payload = line.slice(spaceIndex + 1);
  if (address === HOST_ROUTE) {
    return { kind: "host", address, payload };
  }
  if (address === controlRoute) {
    return { kind: "control", address, payload };
  }
  return { kind: "data", address, payload };
}
