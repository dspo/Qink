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
    // browsercontext：浏览器上下文回显 Demo（浏览器侧选中文本/页面元素 →
    // 有界、agent 可读的 JSON 快照）。入口是浏览器工具栏「上下文 Demo」按钮
    // （向右拆分，和浏览器并排）；restore never：演示态不跨启动恢复。
    {
      kind: "browsercontext",
      hosting: "qml",
      restore: "never",
      termination: "immediate",
      graceMs: 0,
      title: "浏览器上下文",
      glyph: "file-text",
    },
  ],
  // Chromium 宿主设施（WebEngine profile/页面承载）
  runtime: { type: "webengine" },
  capabilities: [],
  settings: {
    sections: [
      {
        id: "browser",
        title: "浏览器",
        fields: [
          // 主页是验证性消费方（docs/subapp-framework.md §10.2）：Omnibox.homeUrl
          // 原硬编码 "https://google.com" 改声明式——SettingsStore.get("browser").home，
          // 缺省/空回落同一常量；settingsChanged(browser) 触发绑定重算，新建 web
          // sheet 起航地址跟随（存量描述符 params.url 优先现状不变）。
          // 非 topLevel：写 settings.json 分区键 browser.home（无历史顶层读者）。
          {
            key: "home",
            type: "string",
            label: "主页",
            default: "https://google.com",
            description: "新建浏览器页签的落地页地址；留空回落 https://google.com",
          },
          // 搜索引擎基址（docs §10.2 第二消费方，评审 th_S7TX6P）：Omnibox.searchBase
          // 原硬编码改声明式；非 topLevel，写分区键 browser.searchBase。
          {
            key: "searchBase",
            type: "string",
            label: "搜索引擎",
            default: "https://www.google.com/search?q=",
            description: "地址栏普通搜索的基址（查询词接在末尾）；留空回落 Google",
          },
        ],
      },
    ],
  },
} satisfies SubAppManifest;