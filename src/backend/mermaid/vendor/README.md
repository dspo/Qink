# mermaid 宿主 vendor 资产（均为 MIT，与仓库 License 红线无冲突）

- `mermaid.min.js` — mermaid v11（官方 dist UMD 产物），MIT。
  来源：lab/mermaid-upstream 实验已验收的同一份产物（QuickJS-ng v0.18 +
  happy-dom 全链实证）。
- `happy.sandbox.js` — happy-dom 单文件打包（esbuild IIFE），MIT。
  由 pi-app/node_modules happy-dom 构建，暴露 `__hostCreateWindow(url)`；
  打包器 stub 的 `createRequire` 指向宿主注入的 `__hostRequire`。

升级方式：跟随 pi-app 前端 mermaid / happy-dom 依赖版本，重新打包并同步
host.js 的 mermaid.initialize 配置面。本地改动（除此之外与上游逐字节一致）：
打包器注入的 require 转发；happy.sandbox.js 剔除 public-suffix 表中
平台域名条目（随包内容痕迹红线，整族剔除；sandbox 离线环境不触网、无行为影响）。
