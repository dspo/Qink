# Steer 文档

本目录收录 pi-harness 集成的讨论结论。每份文档只写结论和依据，不写过程。

| 文档 | 回答的问题 |
|---|---|
| [pi-harness-decisions.md](pi-harness-decisions.md) | 定了什么、为什么、否掉了什么 |
| [pi-harness-architecture.md](pi-harness-architecture.md) | 分几层，每层放什么，仓库怎么布局 |
| [pi-harness-process-model.md](pi-harness-process-model.md) | 后端起几个进程，何时起，何时退 |
| [pi-harness-transport.md](pi-harness-transport.md) | 页面与 Qt 宿主之间走什么通道 |
| [pi-harness-protocol.md](pi-harness-protocol.md) | 页面与后端之间的线上约定 |
| [pi-harness-cli.md](pi-harness-cli.md) | `zu` CLI 的子命令、退出码、注入词汇与机器契约 |
| [pi-harness-frontend.md](pi-harness-frontend.md) | 会话 sheet 的前端怎么做 |
| [pi-app-v2-design.md](pi-app-v2-design.md) | 会话页 v2 的设计规格：选型、令牌与排版、组件层契约、Markdown 管线、界面方向、目录与产物契约、交互式样板页 |
| [composer-dock.md](composer-dock.md) | 会话页底部停靠区的结构、开合语法与高度预算（v2 的规格出处是 pi-app-v2-design.md §9.4） |
| [pi-harness-pitfalls.md](pi-harness-pitfalls.md) | 已确认的坑、已排除的担心、还没验证的事 |
| [sheet-handle-protocol.md](sheet-handle-protocol.md) | 页签标题等表现元数据从哪来，body 怎么上报（属性上报协议） |
| [sheet-termination-protocol.md](sheet-termination-protocol.md) | sheet 关闭/归档/退出时怎么体面收尾（终止契约与两相 drain） |
| [canvas-persistence.md](canvas-persistence.md) | 画布布局怎么落盘、重开怎么按 restore 策略还原（持久化协议） |
| [terminal-architecture.md](terminal-architecture.md) | 集成终端分几层、PTY/VT 仿真/渲染各怎么做、sheet 怎么接（已落地） |
| [openidea-removal.md](openidea-removal.md) | OpenIDEA 集成全量移除的决策记录：为什么删、实测事实归档、用户自配 IDE MCP 配方 |
| [subapp-framework.md](subapp-framework.md) | sub-app 框架详设（提案 v3，两轮评审修订待复审）：Surface/Runtime/Capability/Manifest 四概念、宿主 C++ 底座、SDK 边界、设置写者（topLevel 规则）、指标面随消费方交付、迁移序列；评审证据见 [reviews/](reviews/) |
| [design-language.md](design-language.md) | 全端视觉统一规范：Zu 设计性格、token 三层与单源生成、图标正典裁决、spinner taxonomy、阅读语域与可达性裁决、护栏门禁 |
| [linux-dev-env.md](linux-dev-env.md) | Linux 开发环境怎么搭：工具链清单与来源、Qt 6.12 WebEngine 的坑、glibc 断层为什么决定打包必须在沙箱内、宿主 dev 构建的 cmake 形态 |

## 落地位置

下表只列已经落地的部分，文档里其余的设计是目标状态。

| 内容 | 位置 |
|---|---|
| 后端：复用器、runtime、信任判定、入口 | `pi-harness/src/` |
| 线协议的类型与分帧函数 | `contracts/src/` |
| 宿主：进程级链路，每 sheet 一个的桥 | `src/backend/PiSessionLink.{h,cpp}`、`src/backend/PiSessionBridge.{h,cpp}` |
| 会话 sheet 与它的 profile | `Steer/PiSessionSheet.qml`、`Steer/PiSessionProfile.qml` |
| 会话页前端（React 应用）与它的构建接线 | `pi-app/`、`CMakeLists.txt`（前端产物打进 qrc） |
| 测试桩、脚本化测试后端与自检 | `script/stub-pi-harness.mjs`、`script/scripted-pi-harness.mjs`、`src/selftest.cpp` |
| SheetHandle 与首个上报方（web 浏览器） | `Steer/SheetHandle.qml`、`Steer/ShellStore.qml`、`Steer/WebSheet.qml` |
| 终止契约与编排（SheetLifecycle、drain、确认对话框） | `Steer/SheetLifecycle.qml`、`Steer/ContainerDrain.qml`、`Steer/TerminationDialog.qml`、`Steer/SheetRegistry.qml` |
| 自检标题夹具（W 组的离线页面） | `src/web/selftest-title/` |
| 画布布局持久化与恢复（v1 格式、restore 策略） | `src/backend/Workspaces.{h,cpp}`、`Steer/ShellStore.qml`、`Steer/RestoreGateSheet.qml` |
| 集成终端（PTY / VT 仿真 / GPU 渲染 / sheet 集成） | `src/backend/terminal/`、`Steer/TerminalSheet.qml`、`Steer/SheetHost.qml`、`Steer/SheetRegistry.qml` |
| 设计语言单源（token / 图标 / 共享组件）与生成产物 | `theme/`、`icons/`、`ui/`；`Steer/Theme.qml`、`Steer/Glyph.qml`、`theme/theme.css`（生成，`bun run gen:design`） |
| pi-app v2 的设计样板页（仅开发可见；可交互的会话页跑在页面进程内的脚本化后端上） | `pi-app/dev/gallery.html`、`pi-app/dev/live.html`、`pi-app/src/dev/` |
| 外观设置与视觉门禁 | `Steer/AppearanceController.qml`、`src/backend/host/AppRegistry.cpp`（host 分区）、`script/design-lint.sh`、`script/theme-token-sync.test.mjs` |

```sh
bun test && bun run typecheck && bun run smoke:dist   # 后端
make lint && make selftest-all                        # 宿主，自检的分层见[传输](pi-harness-transport.md) §7
```

## 约定

- **依据标签**：【实测】是在本机跑出来的；【文档】是官方文档的说法；【源码】是读源码确认的；【先例】是上游问题记录；【推断】是尚未验证的判断。
- **实测环境**（2026-11-26）：macOS arm64，Qt 6.12.0，Qt WebEngine 模块 6.140.0（Homebrew），Bun 1.3.14，Node 26.0.0。被测后端是 `pi-harness/dist/pi-acp`（2026-11-23 构建，内嵌 `@earendil-works/pi-coding-agent` 1.5.0）。它用的是 ACP 入口，数字适用于同一个 SDK 和运行时。后端的测量使用隔离 HOME，没有模型和扩展，所以是真实环境的下界。2026-11-27 在同一台机器上补测了登录 shell 的探测耗时和 QProcess 对被信号终止的子进程上报的退出码。
- **进度**不写在这些文档里。

## 术语

| 术语 | 含义 |
|---|---|
| sheet | 画布上的内容物，按 sheetId 常驻，归 SheetHost 所有 |
| SheetHandle | sheet 的运行时表现句柄：body 按属性上报协议写入（标题先行），读侧只读。见 [sheet-handle-protocol.md](sheet-handle-protocol.md) |
| SheetLifecycle | sheet 的终止契约对象：宿主与 sheet 间的控制信号通道（requested/proceed/aborted ⇄ ready/needsTime/askUser/done）。见 [sheet-termination-protocol.md](sheet-termination-protocol.md) |
| drain | 容器/sheet 终止的两相编排：先收齐表态（含至多一次批量询问），再按宽限预算等后事办完 |
| 页签 | 页签组里指向某个 sheet 的标签，与 sheet 是两个对象 |
| 会话 | Pi 的一个 session。持久权威是 `~/.pi` 下的会话文件 |
| turn | 从用户发出一条消息，到 agent 停下为止的一轮 |
| 活跃会话 | 有 turn 在跑、有待应答的请求，或刚结束不久的会话。它决定内存占用 |
| 事件流 | Pi 的 `AgentSessionEvent`，实时推送，不落盘 |
| 会话记录 | Pi 落进会话文件的条目，页面经 `get_entries` 读取；`entry_appended` 只对特殊条目发出 |
| 后端 | 仓库里 `pi-harness/` 构建出的 Bun 单文件进程，也就是 sidecar。根目录的 `src/backend/` 是 Qt 的 C++ 类，不是这里说的后端 |
| 宿主 | Steer 的 Qt 进程，包括 QML 外壳和 C++ 桥 |
| 页面 | 跑在 `WebEngineView` 里的 React 应用 |
| 桥 | 宿主里每个 sheet 一个的 QObject，经 QWebChannel 连到页面。桥本身就是该 sheet 的地址 |
| 复用器 | 后端入口里把一条 stdin/stdout 管道分给多个会话 runtime 的部分，并管控制面 |
| 信封 / 路由层 | 行首的路由前缀（`/sessions/<id>` 或 `/process`），只在共享管道上出现；负载是纯 Pi JSON |
| 控制面 | 复用器自己的会话开/关与握手消息，走 `/process`，不混进 Pi 负载 |
| Pi RPC | Pi 自带的 RPC 模式，stdin 与 stdout 上的 JSON 行协议。线协议以它为准 |
| ACP | Agent Client Protocol。不采用 |
| AG-UI | Agent-User Interaction Protocol，事件流协议。不采用 |
| A2UI | Agent-to-User Interface，声明式界面协议。它与 AG-UI 是两个协议 |
| 终端 sheet | kind `terminal` 的 sheet：qml 承载、restore never、termination graceful。见 [terminal-architecture.md](terminal-architecture.md) |
| PTY | 操作系统伪终端设施。Unix 是 POSIX PTY，Windows 11 是 ConPTY（pseudoconsole），两套 API；本项目自持薄封装层 |
| VT 仿真 | 字节流 → 屏幕状态的状态机（libghostty-vt），不含渲染也不含 PTY。不叫「终端内核」 |
| render snapshot | libghostty-vt render-state API 产出的一帧渲染所需全部状态的快照，渲染与仿真解耦的交换物 |
| glyph atlas | 字形光栅化缓存纹理：shaping 产物按 glyph 入 atlas，渲染器实例化采样 |
