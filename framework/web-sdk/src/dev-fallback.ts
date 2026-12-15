/**
 * dev 假桥降级：策略参数化，不统一行为（docs/subapp-framework.md §7.3，
 * 评审 P2）。降级语义是行为决策，两应用各保现状：
 * - transport-missing（pi-app 现状）：仅 window.qt.webChannelTransport 缺失
 *   时降级；transport 在时真实连接失败原样上报，绝不被假桥吞掉。
 * - dev-connect-failure（codespace-app 现状）：先试真桥，有 dev 夹具时
 *   任何连接失败都降级。
 *
 * 真桥由「连接器函数」给出：页面不感知 WebChannel 之后，连接不再只是「取
 * 通道里某个 id 的对象」，而是经插件包 / 信纸桥客户端取对象再适配成应用
 * 专有面（pi-app 的 connectHostBridge 并取频道与信纸桥）——连接器自己包好
 * 一切，产物与 dev 夹具同形。旧形态（channelId + adapt 取裸对象）仍可用：
 * codespace-app 的 CodespaceBridge 适配还走它。
 *
 * dev 夹具的有无由应用构建决定：DEV 分支传动态 import dev.ts 的闭包
 * （import.meta.env.DEV 门控，生产构建整棵摇掉），生产传 null——无降级，
 * 失败原样上报。SDK 不认识打包器的 DEV 标志。
 */
import { connectBridge } from "./qwebchannel";

export type DevFallbackPolicy = "transport-missing" | "dev-connect-failure";

/**
 * 真桥的来源：连接器函数（整条连接与适配都包在里面），或通道对象 id
 * （取裸对象，可选 adapt 包成专有面）。
 */
export type BridgeConnector<T extends object> = string | (() => Promise<T>);

/**
 * 连桥（可选降级）。connect 是连接器函数时产物原样返回；是 channelId 时经
 * connectBridge 取对象，adapt 只作用于真桥的裸通道对象；dev 夹具的产物
 * 原样返回（夹具本就实现应用的桥接口）。
 */
export async function connectWithDevFallback<T extends object>(
  connect: BridgeConnector<T>,
  dev: (() => Promise<T>) | null,
  policy: DevFallbackPolicy,
  adapt?: (raw: unknown) => T,
): Promise<T> {
  const real = () => (typeof connect === "string" ? connectBridge<T>(connect, adapt) : connect());
  if (policy === "transport-missing") {
    if (window.qt?.webChannelTransport) return real();
    if (dev) return dev();
    // 无夹具（生产）维持原路径：连接器在 qwebchannel.js 加载失败后异步
    // reject——同步检查会把错误报早（调用方的错误面时序依赖异步失败）
    return real();
  }
  try {
    return await real();
  } catch (failure) {
    if (dev) return dev();
    throw failure;
  }
}
