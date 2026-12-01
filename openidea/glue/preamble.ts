/**
 * 构建时注入的启动前导（vite overlay 的 transformIndexHtml 把它排在 main.tsx
 * 之前）：先装好 Steer 运行时桥，上游 main.tsx 的 initWebRuntime() 看到
 * __TAURI_INTERNALS__ 已存在即跳过，整个应用在 shim 上原样启动。
 */
import { initSteerRuntime } from "./steerBridge";

await initSteerRuntime();