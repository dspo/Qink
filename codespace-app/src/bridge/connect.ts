/**
 * 桥的连接入口：先试真桥（Qt 宿主）；开发构建里失败则降级到浏览器假桥
 * （dev.ts，内存文件系统）。生产构建的 DEV 分支整棵摇掉，dev.ts 不进包。
 * 镜像 pi-app store 的 bindBridgeFromHost 纪律。
 */
import type { CodespaceBridge } from "./types";
import { connectCodespaceBridge } from "./qwebchannel";

export async function connectBridge(): Promise<CodespaceBridge> {
  try {
    return await connectCodespaceBridge();
  } catch (failure) {
    if (import.meta.env.DEV) {
      const { connectDevBridge } = await import("./dev");
      return connectDevBridge();
    }
    throw failure;
  }
}
