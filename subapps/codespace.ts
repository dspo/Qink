// codespace 子应用 manifest。surface 元数据逐字转录 Steer/SheetRegistry.qml
// spec("codespace") 与 Steer/ShellStore.qml kindSpecs；决策理由注释随迁。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "codespace",
  version: "0.1.2",
  // web-app 入口：与 Pi 共用通用 WebAppSheet，codespace 的差异只剩「经扩展槽挂
  // 自己的 fs 桥」（SheetHost 的 extraBridges）
  webApp: { entry: "qrc:///steer/codespace-app/index.html" },
  surfaces: [
    // 代码空间：web-app 承载（codespace-app 页面 + 进程内桥），无子进程
    // 故终止 immediate；跨启动恢复 auto（root 在描述符 params）
    {
      kind: "codespace",
      hosting: "web-app",
      restore: "auto",
      termination: "immediate",
      graceMs: 0,
      title: "代码空间",
      glyph: "file",
    },
  ],
  // C++ 进程内服务（CodespaceBridge request/watch，root 沙箱执法点不变）
  runtime: { type: "native" },
  capabilities: ["fs.read"],
} satisfies SubAppManifest;