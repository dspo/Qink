# OpenIDEA 集成（P0 spike）

把 [OpenIDEA](https://github.com/l0ng-ai/openidea)（Apache-2.0，IntelliJ 风格的
Rust 核心 IDE）集成进 Steer：界面提供「在 OpenIDEA 中打开」，用 Qt WebEngine 在
**独立顶层窗口**承载其前端，后端以上游 `openidea-server --stdio` sidecar 运行，
宿主只做薄中继。**不 fork、不 vendor 上游源码**：按 `OPENIDEA_TAG` 指定的 git tag
fetch 到构建目录，与本仓库的胶水一起构建。

## 版本与来源

| 项 | 值 |
|---|---|
| 上游 | https://github.com/l0ng-ai/openidea |
| pin | `OPENIDEA_TAG`（当前 v0.1.55） |
| 许可 | Apache-2.0（上游 LICENSE/NOTICE 随产物保留；NOTICE 含 JetBrains IntelliJ Platform 资产署名，非 JetBrains 关联） |
| 构建工具链 | Rust ≥1.96（edition 2024）、**pnpm 11**（上游 CI 版本，`allowBuilds` 语法；脚本经 `npm exec --package=pnpm@11` 取，不动全局）、Node ≥22 |
| checkout 位置 | `build/openidea-src`（gitignore；`OPENIDEA_SRC` 可覆盖） |
| cargo 输出 | `build/openidea-src/.cargo-out`（**不叫 target**：本机清理进程按目录名误删 target/node_modules，曾连上游源码 `crates/ide-ssh/src/target/` 一起删；该源码目录由 fetch 脚本加 `chflags uchg` 保护，解除用 `chflags nouchg`） |

## 构建

```sh
make openidea-fetch    # git clone --depth 1 --branch <tag>（或已有 checkout 则 fetch+checkout）
make openidea-build    # 前端 vite overlay 构建 + cargo build -p ide-host --bin openidea-server
make                   # Steer 本体（CMake 自动嵌入 dist、注入 sidecar 开发路径）
make openidea-smoke    # 协议级冒烟 + commands 覆盖 diff + 终端吞吐
```

dist 未构建时 Steer 照常构建，「在 OpenIDEA 中打开」入口隐藏
（`OpenIdeaLink.pageAvailable && serverAvailable`）。`make clean` 会连 checkout
与 cargo 输出一起删。

**打包/安装**：`script/bundle-mac [-i] [-o]` 已接 OpenIDEA：configure 前自动
fetch+build（首建 cargo 约 10 分钟），sidecar 进 `Contents/Helpers/openidea-server`
并单独 ad-hoc 签名（整包签名前）。入口在**项目头右键**菜单（「+」菜单语义是
新建 sheet，开独立顶层窗不属于它，复审 S5）。`-i` 安装到 /Applications。

## 架构

```
Steer GUI 进程
  OpenIdeaWindows（QML 单例工厂：label→窗口，pending Launch）
    OpenIdeaWindow.qml（无边框顶层窗口 + WebEngineView + 每窗口 WebChannel）
      OpenIdeaBridge（QML_ELEMENT：send/messageReceived 盲透传 + 桌面专属服务）
  OpenIdeaLink（QML 单例：QProcess + Content-Length 帧 + initialize 握手(协议 v4)
                + id/window/channel 浅路由；关 stdin 优雅退出，超时杀进程组）
        │ stdio JSON-RPC 2.0（上游远程开发协议，原样）
  openidea-server --stdio（上游二进制，零修改；OPENIDEA_SERVER_HOME=~/.steer/openidea）
```

- **前端胶水**（`glue/`，构建时拷入 checkout 的 `steer-glue/`，经 `.git/info/exclude`
  排除，上游 tracked 文件零修改）：`steerBridge.ts` 安装 QWebChannel 版
  `window.__TAURI_INTERNALS__` shim，形状镜像上游 `src/platform/webBridge.ts`
  （--web 模式的浏览器桥）——真实 @tauri-apps/api 模块原样运行；`plugin:*` 命令
  本地/原生处理（对话框→QFileDialog、opener→QDesktopServices、窗口操作→
  QQuickWindow），其余经中继到 sidecar。参数编码复用上游导出的 `encodeWebArgs`。
  `vite.config.ts` 继承上游配置 + transform 钩子给 main.tsx 前置 `preamble.ts`
  import（先于应用代码执行；rolldown 不处理 transformIndexHtml 注入，见坑记录）。
- **路由纪律**：宿主只解析路由信封（请求 id、通知的 window/channel id），不解释
  IDE 负载（同 PiSessionLink 的盲透传，docs/pi-harness-architecture.md）。
  单 sidecar 多窗口复用（协议 `{window, cmd, args}` 天生多路复用，同桌面版
  单 Host 多 project 模型）。
- **窗口流程**：工厂存 Launch → 页面 shim 的 `window_take_launch` 原生领取 →
  上游 `consumeLaunch` 原样打开项目/文件（目录→open_project，单文件→LightEdit）。
  侧栏入口注意：项目头行的 `path` role 是**项目 id**（现有菜单喂 ShellStore 的
  语义），OpenIDEA 入口经 `ShellStore.projectIndexOf` 解析成 primary root 路径。
- **窗口 chrome（对齐独立安装版）**：macOS 用 Qt 原生 Overlay 等价 flags
  （`ExpandedClientAreaHint` + `NoTitleBarBackgroundHint`，Qt 6.9+）——原生
  红绿灯/缩放边/透明标题栏，客户区扩进标题栏（ApplicationWindow 的 safe-area
  padding 清零，否则双层栏）；页面 overlay 形态自留 82px 灯位。原生标题文字
  会压页面项目徽标且 Qt 无法单独隐藏 titleVisibility → macOS 原生标题置空。
  去掉 `WindowTitleHint` 会连红绿灯一起没（titled styleMask 绑在它上面）。
  Win/Linux 无此原生形态：frameless，页面自画 caption 与缩放把手。
  页面拖拽区不走 `startSystemMove`（macOS 要求原生鼠标事件上下文，IPC 路径
  必失效）——shim 合成拖拽会话，屏幕坐标增量经桥递 QML 应用几何。
- **原生菜单栏（macOS）**：Qt.labs.platform MenuBar（Loader 门控，MenuBar 无
  visible 属性），条目镜像最小菜单模型，经 `bridge.runAction` → shim
  `executeAction` 进页面动作注册表；不设快捷键（键位归页面 keymap）。
- **locale 对齐**：上游默认 locale=en；首启若全局仍 en 且 OS 非 en，写一次
  `appearance.locale="system"`（**value 须 JSON 编码字符串**）+ 主动 setLocale
  （locale 只在 workbenchBoot/设置 UI 变更时应用）；localStorage 标记成功后才写。
  WebEngine profile `httpAcceptLanguage` 跟系统 locale（navigator.language）。
- **主菜单**：`menu_model` 是服务端缺口（menu ops 未注册进 ide-host）→ shim
  合成最小菜单模型（形状镜像 crates/ide-host/src/menu.rs spec，动作 id 经页面
  注册表验证），汉堡可用；完整模型待上游注册或后续 PR。
- **对话框非模态异步**：QFileDialog/QMessageBox 静态模态函数在 macOS 无父窗时
  开不可见模态面板吞掉全部事件（整应用假死）。改 `open()` 非模态 + `finished`
  经 `dialogFinished(req, result)` 信号结算页面 Promise。
- **transport 教义**：QWebChannel 走命令/事件（docs/pi-harness-transport.md），
  无 localhost HTTP/WS——规避 Qt 6.10+ WebEngine 本地网络权限与 token 管理。
  上游 v0.1.55 另有 `--web`（HTTP+WS）模式可作备选路线，未采用。

## 升级 tag

1. 改 `OPENIDEA_TAG`；
2. `make openidea-fetch && make openidea-build`；
3. `make openidea-smoke` 看覆盖 diff 与冒烟；
4. 重新 configure Steer（dist 文件集合 CONFIGURE_DEPENDS 自动触发）并目视验收。

胶水刻意只做 transport 层（internals shim 形状），不做 feature 层，把上游快速
迭代（v0.1.x 密集 tag）的升级摩擦压到最小。shim 形状若随上游 webBridge 变化，
vite 构建/冒烟会 loudly 失败，按 `src/platform/webBridge.ts` 新形状对齐即可。

## P0 验证结果（v0.1.55，macOS 27 / Qt 6.12 / Rust 1.99）

- `make openidea-smoke`：initialize 握手（协议 4）、open_project、project_roots、
  search_start 命中、doc_open、doc_edit→doc_save→磁盘断言、term_spawn/write/kill、
  关 stdin 优雅退出 全 PASS；
  终端吞吐 **~78 MiB/s**（8 MiB cat，stdio JSON-RPC 层，非瓶颈）。
- 命令覆盖：桌面 bindings 911 / server 721 / 缺口 192（明细
  `build/openidea-coverage.json`）。缺口主体是桌面专属（window×39、plugin×36、
  remote×13、app×15、menu×5…），关键项已原生兜底（take_launch/complete_launch/
  start_drag/toggle_zoom/open_files/open_with_system/app_quit）；
  `light_edit_open` 未注册 → 工厂以父目录项目兜底；db×10/gh×11/clipboard×8
  等功能域缺口留待上游补齐或后续 PR。
- GUI 目视（截图验证）：独立顶层窗口、项目树、Git 分支、CodeMirror 高亮 +
  Markdown 分栏预览、面包屑、状态栏、LSP 安装通知（marksman）均正常渲染。
  交互式编辑/保存/终端/搜索见文末目视验收。
- 回归：`make selftest` 及 scripted/restore/terminate/real/quit-open 组合 offscreen 全绿。

### 集成坑记录（实测）

- **Qt 6 qwebchannel.js 带返回值的 Q_INVOKABLE 返回 Promise**（pi-app 只用 void
  方法+信号/属性，此路径未经历过）——shim 原生调用一律 await；QVariantMap 返回值
  改 JSON 字符串更稳。
- **Vite 8/rolldown 不处理 transformIndexHtml 注入的脚本**（inline 与 src 都原样
  留在产物）——preamble 改走模块图：transform 钩子给 main.tsx 前置 import。
- QML `QtObject` 无默认属性：单例工厂里的 Connections 必须挂命名属性。
- 上游 CI 用 **pnpm 11**（`allowBuilds` 语法），pnpm 9 读不了其 workspace 配置。
- **zustand setState 传对象字面量即使同值也换新 state 并通知订阅者**：subscribe
  里无条件 setState 会无限递归爆栈——先比较再 set。
- macOS 无父窗模态对话框 = 不可见面板 + 模态循环吞事件 = 整应用假死（采样主线程
  可见卡在模态 run loop）；对话框一律非模态异步。
- **QML 动态 Window 的 close() 只隐藏不销毁**：Component.onDestruction 不跑、
  工厂 forget 不清 → 隐藏僵尸窗被去重命中「关了再开打不开」。页面放行后须
  root.destroy()（onDestroyRequested）。
- **首启对齐标记存 sidecar 状态目录文件**（`.steer-aligned`）：localStorage 在
  WebEngine profile 跨 state 共享，重复运行同路径 state 会误判「已对齐」跳过。
  且 QWebChannel 带返回值 Q_INVOKABLE 返回 **Promise**，标记查询须 await。
- **offscreen QPA 不读 -AppleLocale**（仅 cocoa 生效）：QLocale::system() 走 LANG
  env；契约套件 darwin 也须设 LANG/LC_ALL，否则系统 locale 恒 en、对齐契约跳过。
- **伪 save 错误静默**：blur/pagehide 自动 saveAll 在「项目未开完」（启动瞬间）
  或「项目已关」（关窗先 closeProject）时失败弹「Could not save all files」。
  启动 8s 窗口期/关窗期的 save 类错误与任何时间的 no-project notFound 静默结算；
  其余错误照旧 surface。
- `settings_set` 的 value 是 **JSON 编码值**：string settings 用 JSON 字符串
  （`JSON.stringify("system")`），**bool settings 用 JSON bool**（`JSON.stringify(true)`）；
  裸字符串报 invalidInput，bool 传 JSON 字符串报 invalid type（曾致
  closeWithoutWelcome 对齐静默失败 → 关窗回 Welcome）。

## P0 已知边界（后续 PR）

- 原生菜单栏为最小模型（完整 action 菜单待上游 menu ops 注册进 ide-host 或后续 PR）。
- 窗口位置/尺寸持久化、settings 辅助窗口、窗口组、插件 webview 自定义 scheme 未接。
- `plugin:window|is_maximized` 恒回 false（最大化图标状态可能不准）。
- 服务端 `plugin_secret` 请求一律回 null（无密钥 UI）。
- macOS dock/任务切换里窗口名为应用名（原生标题置空的代价，见架构节）。