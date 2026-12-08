/**
 * 桥的连接入口：先试真桥（Qt 宿主）；开发构建里失败则降级到浏览器假桥
 * （dev.ts，内存文件系统）。生产构建的 DEV 分支整棵摇掉，dev.ts 不进包。
 * 降级策略 dev-connect-failure（web-sdk，§7.3）：DEV 下任何连接失败都降——
 * 与 pi-app 的 transport-missing（仅 transport 缺失降，真实连接失败不吞）
 * 各保现状。
 */
import { connectWithDevFallback } from "@steer/web-sdk";
import { adaptCodespaceBridge } from "./qwebchannel";
import type { CodespaceBridge } from "./types";

export async function connectBridge(): Promise<CodespaceBridge> {
  return connectWithDevFallback<CodespaceBridge>(
    "codespace",
    // DEV 才有夹具（动态 import 整棵在生产构建摇掉）；null = 生产无降级，
    // 连接失败原样重抛
    import.meta.env.DEV
      ? async () => (await import("./dev")).connectDevBridge()
      : null,
    "dev-connect-failure",
    adaptCodespaceBridge,
  );
}