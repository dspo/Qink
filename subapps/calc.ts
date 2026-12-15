// calc 子应用 manifest：算式解释器 sidecar 演示（issues-1210 issue_2 §3）。
// 证明「原生前端 × sidecar 后端」经 qink-plugin-shell 的通路：QML 前端
// （Steer/CalcSheet.qml）SidecarPlugin.spawn("calc") 多实例拉起 Bun sidecar，
// 公共频道一行算式换一行结果。后端源码在 demos/shell-calc/。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "calc",
  version: "0.0.1",
  surfaces: [
    {
      kind: "calc",
      hosting: "qml",
      // restore never：无状态——每行算式独立求值，没有可恢复的会话身份，
      // 历史区只是前端自己的内存。
      // termination immediate / graceMs 0：进程随 sheet 生命周期——sidecar 是
      // 前端 spawn 的私有实例，sheet 关掉即 stop；它不持有什么需要排空的
      // 东西（与 Pi 的宿主监管单实例 + graceful 不同，那边的会话要收尾）。
      restore: "never",
      termination: "immediate",
      graceMs: 0,
      title: "算式演示",
      glyph: "hash",
    },
  ],
  runtime: {
    type: "sidecar",
    binary: "calc",
    // 开发树产物目录（相对仓库根）：demos/shell-calc/scripts/build.mjs 的
    // bun build --compile 落点，编译进程序的 devPath = <源码根>/distDir/binary
    distDir: "demos/shell-calc/dist",
    envOverride: "STEER_CALC_SIDECAR",
    // 与 demos/shell-calc/src/main.ts 的 createSidecarHost protocolVersion 同值
    protocolVersion: 1,
    // 多实例：前端每次 spawn 一个新进程，不走宿主监管的 instance()——
    // 这是本演示要验证的模式（Pi 是单实例）
    singleton: false,
    // 仅开发态构建：script/bundle 按此跳过，不进 Contents/Helpers——
    // 即使有人手动构建了演示也不会进 release 包（issue_2 §5）
    devOnly: true,
  },
  // 演示不碰宿主能力：纯前后端通信，capabilities 空（声明 == 接线断言零项）
  capabilities: [],
} satisfies SubAppManifest;
