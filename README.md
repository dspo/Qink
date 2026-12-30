# Steer

基于 QML / Qt Quick / Qt WebEngine 的跨端桌面应用，目标平台：macOS、Linux、Windows 11。

## 技术栈与许可

- Qt 6（LGPL v3 开源授权，动态链接使用；禁止引入 GPL v3 传染性模块，如 GPL-only 的 Qt Charts / Qt Data Visualization 等）
- Qt WebEngine 内嵌 Chromium（LGPL v3 + Chromium 各自许可），分发时需按 LGPL 要求提供许可文本与重链接说明
- Piano 会话后端（`piano-harness/`）：引擎 [`@earendil-works/pi-durable`](https://github.com/badlogic/pi-mono)（MIT）；
  原生能力与工具语义来自 [oh-my-pi](https://github.com/can1357/oh-my-pi)（MIT）——`@oh-my-pi/pi-natives` 以 npm 依赖引入，
  工具层为其语义移植（出处与许可见 `piano-harness/src/tools/README.md`；第三方声明随 addon 分发）

## 开发环境（macOS）

```sh
brew install cmake ninja pkg-config llvm@22
sh script/setup-qt.sh      # Qt 官方二进制 6.12.0 到 ~/Qt（首次约 2GB 下载）
sh script/setup-vcpkg.sh   # vcpkg 清单依赖（libuv/simdjson/xxhash/curl + openssl；curl 端口用 pkg-config 探测系统库）
sh script/install-hooks.sh # 安装 pre-commit / pre-merge-commit 规约门禁钩子（所有 worktree 共享）
```

随后按两脚本末尾打印的指引设 `QT_ROOT_DIR` 与 `VCPKG_ROOT`（政策与台账见
`docs/dependency-management.md`）。

## 构建

```sh
make dev        # 增量构建并直接运行开发态应用（首次 configure 会触发 vcpkg install）
```

或手动：

```sh
cmake --preset macos
cmake --build build
```

## 自动更新与本地发布源

应用支持从 GitHub Releases 兼容的静态路径检查/下载/校验并自动替换重启（macOS DMG 与
Linux 用户级 tar.zst 安装树；Flatpak 保留为手动沙箱渠道）。本地调试/自用可把包发布到指定
目录并启动 localhost 更新源：

```sh
script/local-release keygen --out ~/.steer-update-signing-key
export STEER_UPDATE_PUBLIC_KEY_B64=$(cat ~/.steer-update-signing-key.pub.b64)
script/bundle-mac --git-tag v0.1.9 /path/to/out
script/local-release publish /path/to/out/Steer.dmg --key ~/.steer-update-signing-key.pem \
  --tag v0.1.9 --platform macos --arch arm64 --kind dmg --root ~/SteerReleases
script/local-release serve --root ~/SteerReleases
open --env STEER_RELEASE_ENDPOINT=http://127.0.0.1:3314/dspo/Qink -a /Applications/Steer.app
```

正式打包必须显式提供独立发布公钥（仓库 dev 夹具公钥会被打包管线拒绝）；默认 endpoint 是
`https://github.com/dspo/Qink`；完整契约、Linux tar.zst 构建/安装、签名密钥与验收步骤见
`docs/local-release-update.md`。

## 构建 Pi 会话后端

「对话」sheet 的后端是仓库里的 Bun 单文件程序 `pi-harness/`，随应用一起构建：

```sh
bun install               # 安装 contracts 与 pi-harness 的依赖（首次）
bun run build             # 产出 pi-harness/dist/zu
```

开发态下应用从仓库内的这个路径启动后端（CMake 注入）；环境变量 `STEER_PI_HARNESS`
可以换成别的程序。没构建时对话页会收到「后端不可用」。

拉起后端之前，应用先解析一次登录 shell 的环境，整份盖到后端继承的环境上（做法同
VS Code），所以写在 shell 配置里的 PATH、代理和模型凭据，从 Dock 启动时也能用。
`STEER_PI_NO_LOGIN_ENV=1` 可以关掉这一步。后端的测试与类型检查：

```sh
bun test && bun run typecheck && bun run smoke:dist
```

## 构建 Piano 会话后端

「Piano」sheet 的后端是 `piano-harness/`（Bun 单文件 sidecar，随应用构建）。在仓库根：

```sh
bun install                    # 安装依赖（首次）
bun run build:piano-harness    # 产出 piano-harness/dist/piano-harness（及 wasm / natives 旁件）
```

开发态应用从 `<源码根>/piano-harness/dist/piano-harness` 启动（CMake 注入）；环境变量
`STEER_PIANO_HARNESS` 可换成别的程序。**没构建时** sidecar 起不来、模型目录
（`models.list`）拿不到数据：模型选择器显示「没有可用模型」、登录卡显示「没有可登录
的 Provider——模型目录尚未就位」，控制台反复出现 `SidecarRuntime: 找不到后端程序`
——不是没登录，是后端没构建。模型凭据与 pi CLI / zu 共用 `~/.pi/agent`（`auth.json`
里已有的 provider 直接复用）。测试：`cd piano-harness && bun test && bun run typecheck`。

### 打开「对话」的入口

能新建页面的地方共三处，每处都和「Web 浏览器」并列：

- **侧栏里项目那一行的右侧**：鼠标移上去出现「+」，点开的菜单里有「对话」。会在这个项目下
  新建一个带对话页的容器，会话的工作目录就是该项目的目录。
- **页签条右端的「+」**：在当前容器里加一个页签，但容器里要先有页签才显示。
- **空容器页面上的「新建对话」按钮**。

这几处菜单在 QML 里的 `objectName` 都以 `newSheetMenu` 开头，自检逐个查有没有漏掉「对话」。

## 运行

```sh
open build/Steer.app        # macOS bundle
# 或
./build/Steer.app/Contents/MacOS/Steer
```

## 终端一致性

集成终端以业界标准行为套件做一致性回归：esctest2（Ghostty 官方同款，567 项 VT
行为断言）与 ucs-detect（宽字符/emoji 宽度测量，record-only）作为普通终端程序
跑在产品同款 Pty + TerminalSession 上——过的每一项就是产品的真实行为。失败按
内核基线（src/backend/terminal/conformance/）切成「内核天花板（随 vendored
版本改善，不用修）」与「ours（我们的接线，必须修）」；P0 类（55 个基础行为类）
作硬门禁，CI macOS 腿执行。

<!-- conformance-badges:start -->
[![esctest2](https://img.shields.io/badge/esctest2-391%2F567-green?style=flat-square)](docs/evidence/conformance.json)
[![P0](https://img.shields.io/badge/P0-55%20classes%20pass-green?style=flat-square)](docs/evidence/conformance.json)
[![ucs-detect](https://img.shields.io/badge/ucs--detect-2.3.13%20%2F%20Unicode%2018.0.0-green?style=flat-square)](docs/evidence/conformance.json)
[![ghostty-vt](https://img.shields.io/badge/ghostty--vt-1.4.0-blue?style=flat-square)](third_party/ghostty-vt/README.md)
<!-- conformance-badges:end -->

```sh
make conformance         # report-only（esctest2 全量约 1 分钟，刷新 evidence）
make conformance-gate    # --gate=p0，CI 同命令
make terminal-tests      # 终端全部测试：ctest 终端组 + render_test 像素双 DPR 腿 + 真窗终端自检
                        # （第 4 段会弹窗约 1 分钟；docs/terminal-architecture.md §12）
```

## 目录结构

```
CMakeLists.txt      构建入口
src/main.cpp        应用入口（QuickStyle Basic + QtWebEngineQuick 初始化）
src/selftest.cpp    STEER_SELFTEST=1 自检驱动（合成鼠标 + 频道管道用例）；
                    STEER_SELFTEST_REAL_HARNESS=1 接真实后端做端到端，
                    STEER_SELFTEST_QUIT_OPEN=1 验证开着会话页正常退出
                    （判据含进程退出码），make selftest-all 一条命令跑全部组合
src/backend/        C++ 后端：Workspaces 读写 ~/.steer 持久化业务数据
                    （registry.json 容器 + projects.json 项目/membership + layouts 布局；
                    新建项目/容器、归档、开合写穿、画布布局 v1 落盘与读回，
                    QSaveFile 原子写）；host/ 是宿主底座（AppRegistry 读 manifest、
                    SidecarRuntime 监管 sidecar 进程、SheetBridge 给 web sheet 主题/标题/通知），
                    plugins/shell/ 是 qink-plugin-shell（SidecarPlugin/SidecarProcess/SidecarChannel：
                    频道表、按地址路由、/host 频道 op；Pi 会话后端经它说话）
Steer/              QML 模块（目录镜像 URI，qt_add_qml_module 规范）
Steer/Main.qml      无边框窗口外壳（红绿灯 / 手动拖动与边缘缩放 / 侧栏开关）
Steer/Theme.qml     语义 token（浅/深两套，来自 Zu 设计系统）
Steer/ShellStore.qml 工作台数据与布局操作（dock 树：tabs/split 递归节点；页签
                    拖拽重排与四向停靠；activeMap 分离保滑动动画）
Steer/SheetRegistry.qml  sheet 内容物注册表：qml 原生 / web / wasm / web-app 承载
                    + restore 恢复策略（kind 注册元数据）
Steer/SheetHost.qml   sheet body 持久层：body 按 sheetId 常驻、画布只是投影
                    （切容器/切页签不销毁 body——Web 页后台保活不重载）；
                    manual 恢复的门控在这里分派（RestoreGateSheet ↔ 真 body）
Steer/WebSheet.qml    WebEngine 承载（web/wasm 通道）
Steer/WebAppProfile.qml  web-app 类 sheet 共用的 WebEngineProfile（按应用一个，off the record，
                    不与浏览器 sheet 共用存储与权限）
Steer/WebAppSheet.qml  web-app 类 sheet 的通用 body（Pi 对话 / 子代理只读页签 / 代码空间共用）：
                    按 manifest 找入口与 runtime，声明频道（SidecarChannel）/ sheet 桥 / shell 桥
                    注册给页面（shell 桥只给声明了 shell.* 的应用）；隐藏即卸载视图，频道常驻，
                    restore auto 的 body 创建即 establish（后台装载）；应用差异全在 subapps/*.ts
Steer/RestoreGateSheet.qml  manual 恢复占位页（重新打开 / 关闭），与未实现
                    kind 的 PlaceholderSheet 是两回事
Steer/TitleBar.qml    40pt 顶栏
Steer/Sidebar.qml     项目/容器侧栏（真实数据、分组、搜索、拖拽调宽）
Steer/Sidebar*.qml    侧栏委托：项目头 / 容器行 / 搜索行
Steer/CanvasView.qml  画布：dock 树扁平化渲染、分隔柄、四向落点、空态
Steer/LayoutNodeSplit.qml  split 节点的子节点与分隔柄渲染（已并入 CanvasView）
Steer/CanvasDragOverlay.qml  页签拖拽覆盖层（幽灵与落点指示）
Steer/TabGroup.qml    页签组：胶囊轨道 + 浮起药丸 + 关闭/加号/缩放/拖拽/右键菜单
Steer/StartPage.qml   起始页（tile 实例化 sheet）
script/stub-pi-harness.mjs  pi-harness 测试桩（纯 Node 内置模块，自检与联调用）
script/scripted-pi-harness.mjs  脚本化 Pi 测试后端（按真实线协议说话，端到端自检与
                    浏览器开发夹具用）
script/lint.sh       qmllint 全量检查；script/lint-cpp.sh clang-format/tidy；script/check-qml-js-hygiene.py QML/JS 卫生门禁（统一入口 make lint）
script/conformance.mjs  终端一致性编排（pin 下载/基线切分/P0 门禁/evidence，
                    make conformance 入口；驱动为 conformance_test）

contracts/           Pi 的线协议类型（状态快照形状等，@steer/pi-contracts；分帧函数已迁 framework/protocol，这里是 re-export 垫片）
framework/           子应用框架的 TS 包：protocol/（@steer/protocol：分帧、/host 频道 op 类型、manifest schema）、
                    sidecar-sdk/（Bun sidecar 入口机制：hello 与频道 op 编排）、web-sdk/（页面侧 QWebChannel 连接、
                    信纸桥与外壳桥客户端、dev 降级）、plugin-shell/（@steer/plugin-shell：频道的页面侧绑定，零运行时依赖）
subapps/             子应用 manifest（pi.ts、codespace.ts…）：surface / runtime / capabilities / settings / metrics 声明，
                    configure 期生成 AppRegistry 产物
pty/                 zu CLI 的 PTY 中继（@steer/pty，Bun 平台能力层：bun:ffi + bun:cc 运行时
                    C shim，产品消费面 pty/src/index.ts；Qt 侧真正的集成终端在
                    src/backend/terminal/）
editor/              CM6 依赖闸门与命名空间收口（@steer/editor：@codemirror/* 全仓唯一声明点，
                    子路径 1:1 透传；不提供编辑器抽象，台账见 editor/README.md）
pi-harness/          Pi 会话后端 sidecar：复用器、runtime、信任判定、入口；产物 dist/ 不入库
pi-app/              会话页前端（React + TypeScript + Vite + Tailwind，界面层 shadcn/ui、
                    正文 Streamdown，设计规格 docs/pi-app-v2-design.md；经 @steer/plugin-shell 的频道
                    与 @steer/web-sdk 的信纸桥说话，不感知 WebChannel；
                    产物 dist/ 由 CMake 接线打进 qrc，不入库）
codespace-app/       代码空间前端（React + Vite，CM6 编辑器经 @steer/editor；产物 dist/ 同上）
package.json         Bun workspaces（contracts、pty、editor、pi-harness、pi-app、
                    codespace-app、framework/protocol、framework/sidecar-sdk、framework/web-sdk、framework/plugin-shell）
                    与脚本，依赖锁定在 bun.lock
docs/                设计文档：pi-harness 集成（入口 docs/README.md）、
                    canvas-persistence.md 画布布局与 sheet 恢复的持久化协议、
                    sheet-handle-protocol.md Sheet 属性上报协议
```

## 架构约定

- 业务逻辑（状态文件读写）在 C++（`src/backend`，QML_ELEMENT/QML_SINGLETON 注册）；
  QML 只负责状态编排与表现。侧栏项目/容器是 ~/.steer 里的业务模型对象
  （projects.json + registry.json + membership），不是「打开过的目录」。
- 画布布局实时持久化与 sheet 恢复策略（restore: never/auto/manual）见
  docs/canvas-persistence.md：每容器一份 v1（投影 dock 树 + sheet 描述符表 +
  激活态/缩放），QSaveFile 原子写；装载按策略裁决（auto 后台重建 body、
  manual 落 RestoreGateSheet、never 保存侧滤除）。
- sheet 内容物经 `SheetRegistry` 抽象：`qml`（原生）、`web`（Qt WebEngine 页面）、
  `wasm`（WebEngine 承载 wasm 宿主，与 web 同通道）——后续接真实面板时只改注册表。
- sheet body 归注册表所有、按 sheetId 常驻于 SheetHost 扁平层（不驱逐：访问过的容器
  body 全部常驻，视图管理永不终止工作）；
  画布只是投影。Web 页 url 命令式管理，`newWindowRequested` 回本视图打开。
- 无边框窗口的拖动/缩放为手动实现（QQuickWindow 未暴露 startSystemMove/Resize，
  且 macOS frameless 下系统拖动不可靠）。
- 环境变量 `STEER_STATE_ROOT` 可指定状态根目录，缺省 `~/.steer`。
- QML 全量通过 `make lint`（qmllint 零告警；委托均用 `pragma ComponentBehavior: Bound`
  + required property，颜色/文案走 Theme token 与 qsTr）。
