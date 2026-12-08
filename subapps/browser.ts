// browser 子应用 manifest。surface 元数据逐字转录 Steer/SheetRegistry.qml
// spec("web") / spec("wasm") 与 Steer/ShellStore.qml kindSpecs；决策理由注释随迁。
import type { SubAppManifest } from "@steer/protocol";

export default {
  schemaVersion: 1,
  id: "browser",
  version: "0.1.2",
  surfaces: [
    // web：Qt WebEngine 承载的 web 前端页（浏览器）。
    // restore manual：恢复为占位（RestoreGateSheet），用户手动重新打开或关闭。
    {
      kind: "web",
      hosting: "web",
      restore: "manual",
      termination: "immediate",
      graceMs: 0,
      title: "Web 浏览器",
      glyph: "globe",
    },
    // wasm：WebEngine 承载的 wasm 宿主页（与 web 同通道，url 指向 wasm loader）。
    // wasm 是 kind 不是 hosting——hosting 仍是 web（SheetRegistry.qml:25-27）。
    // 无 title/glyph：现状 kindSpecs 无 wasm 条目，标题走 id 前缀兜底、
    // glyph 走 "file" 兜底（ShellStore.qml:389/421 语义保持），不新增表示。
    {
      kind: "wasm",
      hosting: "web",
      restore: "manual",
      termination: "immediate",
      graceMs: 0,
    },
  ],
  // Chromium 宿主设施（WebEngine profile/页面承载）
  runtime: { type: "webengine" },
  capabilities: [],
} satisfies SubAppManifest;