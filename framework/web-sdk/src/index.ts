/**
 * `@steer/web-sdk`：页面侧（DOM 运行时）子应用 SDK
 * （docs/subapp-framework.md §7.1/§7.3）。统一 pi-app / codespace-app 曾重复
 * 的 QWebChannel 连接机制：脚本按需注入、按 transport 身份键控的通道缓存、
 * 取对象包成 typed、信号订阅退订、外壳宿主 API 客户端、dev 假桥降级
 * （策略参数化，两应用语义各保现状）。
 *
 * 页面 SDK 不含 sidecar 协议——桥即地址的纪律不变：各应用专有桥面
 * （pi 的 send/lineReceived/bootState/activity/失败信号，codespace 的
 * request/response/rpc）留应用侧，经 connectBridge / connectWithDevFallback
 * 的 adapt 接缝接入。本包只吃 DOM，零运行时依赖（评审 th_ENC4M0：不声明
 * 无人 import 的 @steer/protocol）；将来页面侧真要共享帧词汇时再 import 并同步依赖。
 */
export {
  connectBridge,
  connectChannel,
  subscribe,
  type QtSignal,
  type SheetBridgeClient,
} from "./qwebchannel";
export { connectShellApi, type ShellApiClient } from "./shell";
export { connectWithDevFallback, type DevFallbackPolicy } from "./dev-fallback";