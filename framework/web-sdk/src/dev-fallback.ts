/**
 * dev 假桥降级：策略参数化，不统一行为（docs/subapp-framework.md §7.3，
 * 评审 P2）。降级语义是行为决策，两应用各保现状：
 * - transport-missing（pi-app 现状）：仅 window.qt.webChannelTransport 缺失
 *   时降级；transport 在时真实连接失败原样上报，绝不被假桥吞掉。
 * - dev-connect-failure（codespace-app 现状）：先试真桥，有 dev 夹具时
 *   任何连接失败都降级。
 *
 * dev 夹具的有无由应用构建决定：DEV 分支传动态 import dev.ts 的闭包
 * （import.meta.env.DEV 门控，生产构建整棵摇掉），生产传 null——无降级，
 * 失败原样上报。SDK 不认识打包器的 DEV 标志。
 */
import { connectBridge } from "./qwebchannel";

export type DevFallbackPolicy = "transport-missing" | "dev-connect-failure";

/**
 * 连桥（可选降级）。adapt 只作用于真桥的裸通道对象；dev 夹具的产物原样
 * 返回（夹具本就实现应用的桥接口）。
 */
export async function connectWithDevFallback<T extends object>(
  channelId: string,
  dev: (() => Promise<T>) | null,
  policy: DevFallbackPolicy,
  adapt?: (raw: unknown) => T,
): Promise<T> {
  if (policy === "transport-missing") {
    if (window.qt?.webChannelTransport) return connectBridge<T>(channelId, adapt);
    if (dev) return dev();
    // 无夹具（生产）维持原路径：connectBridge 在 qwebchannel.js 加载失败后
    // 异步 reject——同步检查会把错误报早（调用方的错误面时序依赖异步失败）
    return connectBridge<T>(channelId, adapt);
  }
  try {
    return await connectBridge<T>(channelId, adapt);
  } catch (failure) {
    if (dev) return dev();
    throw failure;
  }
}