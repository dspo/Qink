# QuickIdea 子应用架构（as-built）

状态：已落地（独立 worktree 交付，验收记录见 [quickidea-acceptance.md](quickidea-acceptance.md)，
性能基线见 [quickidea-perf-baseline.md](quickidea-perf-baseline.md)）。
QuickIdea 是 Steer 的宿主子应用（`subapps/quickidea.ts`：`id: "quickidea"`，surface kind
`quickidea`、QML hosting、`restore: "auto"`、`termination: "graceful"` graceMs 2000），
由 `SheetHost` 承载原生 QML Sheet，与 `codespace` 并存。不再保留独立 `ApplicationWindow`、
QuickIdea 顶栏或 Explorer 标题行，不侵入宿主 TitleBar。

## 分层

```
Steer/quickidea/QuickIdeaSheet.qml         Sheet body：组装 controller/视图/弹层/生命周期
  ├─ QuickIdeaExplorer.qml                 项目头（目录名/分支/worktree 胶囊）+ 懒加载文件树 + 右键菜单
  ├─ QuickIdeaEditorPane.qml               递归 split 工作区、中缝拖拽、tab 拖拽四向落点
  │    └─ QuickIdeaEditorGroup.qml         单 pane：tab 条/面包屑/EditorView/FindBar/弹层
  ├─ QuickIdeaSidePanel.qml                搜索 / Git / 问题 / 导航 / Diff / Markdown 预览
  └─ QuickIdeaStatusBar.qml                左工具入口、右索引/LSP/语言/编码/行列状态
src/backend/quickidea/                     C++ 应用层（namespace quickidea，不走 host 插件协议）
  QuickIdeaController.{h,cpp}              per-Sheet 总控（QML_ELEMENT）
  IdeServerHost.{h,cpp}                    进程级单 sidecar 宿主（QJson/Content-Length/多 window）
  IdeWindowSession.{h,cpp}                 每 Sheet 独立 window id 的会话/请求/事件/通道域
  IdeServerPath.{h,cpp}                    sidecar 路径解析与不可用指引
  QuickIdeaEditorLayout.{h,cpp}            递归二分 split 树/ratio/tab 重排/关闭/序列化
  FileTreeModel / SearchResultsModel / GitChangesModel / GitController / VcsClient
  LspClient / Completion* / Hover* / Insight* / Diagnostics* / Navigation* /
  EditorAssist* / LexicalHighlighter / MarkdownDocument / changeset_json
third_party/openidea-server/               外部 sidecar 说明 + CHECKSUMS + .gitignore（二进制/许可不入仓）
script/quickidea/                          build-sidecar.sh / package-sidecar.sh（构建链/升级校验）
tests/quickidea/fake_server.py             假 sidecar 测试夹具
```

## 后端协议与多 window 路由

- `IdeServerHost` 是进程级单例：`ensureStarted()` 拉起唯一 `openidea-server` 子进程，
  完成 `initialize {version: 2}` 与 `commands` 握手，校验协议版本 2 与约 135 个必需命令
  （doc/fs/search/lsp/vcs/project 白名单）；缺命令/协议不符/可执行缺失/协议解析失败
  进入 `Failed` 并给出明确 `errorString()`，不静默降级。
- 每打开一个 QuickIdea Sheet，`createSession(windowId, parent)` 创建独立
  `IdeWindowSession`，所有 `invoke(cmd, args)` 自动注入 `params.window = windowId`；
  响应按请求 id 回到对应 session，sidecar `event` 信封中的 window 路由到目标 session，
  `channel` 按全局 channel id 归属到 owner session。关闭 Sheet 时销毁 session：
  取消/丢弃 pending 与 channel，最后一个 session 释放时关闭 stdin 并
  terminate/kill sidecar。`IdeServerHost::restart()` 可在崩溃后重新握手，已有 session
  在新进程上继续可用。
- 协议编码：JSON-RPC 2.0 + `Content-Length` 头；取消经所属 window 发
  `invoke(cancel_request, {id})` 命令并向本地回调立即返回 `cancelled`，迟到响应丢弃
  （sidecar 的 stdio 层忽略 `$/cancelRequest` 通知）；JSON-RPC 错误归一化为
  `RpcError { code, kind, message, data }`。
- sidecar 路径解析：`STEER_QUICKIDEA_SIDECAR` / `QUICKIDEA_SIDECAR` /
  `QUICKIDEA_OPENIDEA_SERVER` → 打包放置位
  `Contents/Resources/quickidea/openidea-server`（不随仓内嵌；`script/bundle-mac` 随包
  放入）→ 仅开发构建回退源码树
  `third_party/openidea-server/<os>-<arch>/` 与当前工作目录开发树；打包构建禁止
  cwd/任意目录回退。sidecar home 默认
  `${STEER_STATE_ROOT:-~/.steer}/quickidea/openidea-server-home`
  （`OPENIDEA_SERVER_HOME` 可覆盖）。

## 文档与即时保存

- 每 Sheet 的 `QuickIdeaController` 持有打开文档表（docId → path/sidecar doc id/version/
  `SharedEditorState`/编辑队列）。同一文档在多个 pane 打开时所有 `EditorView` attach
  到同一个 `QuickMirror::SharedEditorState`，文档/事务双向同步，选区与视口独立。
- 编辑经 `EditorView::changesCommitted` 转 changeset 并 `doc_edit` 同步给 sidecar；
  本地自动保存队列 180ms 防抖合并，写盘走 `doc_save`。保存成功静默（无 dirty `*`、
  无保存按钮/弹窗）；失败保留错误与重试。
- flush 点：关闭 tab/pane/Sheet、切换 worktree、应用退出。Sheet 生命周期
  `termination: graceful` 的 `requestTermination` 路径 flush 在途保存，宽限 2000ms。
- 外部 `docPatched` 到达：与本地编辑无冲突时 applyChanges 到共享编辑器；冲突时进入
  冲突处理（保留本地 / 重新加载，均不静默丢数据）。`DocPatched` 版本失配走
  `doc_snapshot` 重同步。
- 版本冲突/错误、LSP 错误、文件/Git 错误统一进入 controller 的错误/toast 通道。

## 编辑器工作区

- `QuickIdeaEditorLayout` 为递归二分 split 树（`Tabs` 叶 + `Split{h,v,ratio,first,second}`），
  初始为空单 pane；支持 `openDoc`/`dropOnEdge`（左/右/上/下拆分带入被拖 tab）/
  `dropOnPane`（跨 pane 并入/同 pane 重排）/`reorderTab`/`closeTab`/`closeOtherTabs`/
  `closeTabsToRight`/`duplicateOnEdge`（同文档共享到新 pane）/`removeDoc`/`setSplitRatio`
  （clamp 0.08–0.92）/`resetSplit`/`serialize`/`restore`/`clear`。pane 折叠规则：关闭或
  移走唯一 tab 的 pane 自动摘除并折叠父 Split；空工作区保持 Sheet 打开并显示空态。
- 四向落点与 Sheets 一致：`ex = paneW * 0.25`、`ey = contentH * 0.25`，判定顺序
  left → right → top → bottom；中心区并入；源 pane 唯一 tab 拖自身边缘无操作。
- tab 条为裁剪视口 + 横向 WheelHandler（不显示滚动条）；Zed 风格密铺直角 tab；
  关闭前 flush，不显示 dirty `*`。支持中键、`Cmd/Ctrl+W`（编辑器焦点时）、右键菜单。
- `EditorView` 使用树内 `libs/quickmirror`；查找条（FindBar）在编辑器内支持查找/替换/
  高亮。补全/悬浮/签名/CodeAction/Rename/InlineGhost/Conflict/搜索弹层均不抢焦点。
- LSP/语法：优先 sidecar `doc_highlights`，缺省用客户端 `LexicalHighlighter` 兜底；
  补全（macOS `Cmd+Space` / 其它平台 `Ctrl+Space`，`.` 等触发）、悬浮（F1/hover）、签名（`(`/`,`）、跳转定义/声明/
  实现/引用/符号/调用与类型层级、code action、rename（就地联动 + 对话框 + 预览）、
  format、inlay hints、inline completion 均经 `IdeWindowSession` 调用并带取消。
- 诊断从 sidecar 事件进入 `DiagnosticsModel`，问题面板计数与跳转一致；状态栏显示
  索引与语言服务器状态。

## 搜索

- 编辑器内 `Cmd/Ctrl+F` 打开 FindBar（不打开侧面板），按当前文档匹配/下一处/上一处/
  替换；`Esc` 关闭并清理匹配状态。
- 全局搜索在右侧搜索面板，范围由 Explorer 选中态/编辑器焦点决定：`project` /
  `directory` / `files` 映射为 sidecar `search_start` 的 `query.scope`
  （`file` scope 对应 files 列表；directory 结果 relPath 归一化为项目相对路径），
  支持 include/exclude glob、大小写/正则/全词、流式结果分组、取消/stale/limitHit、
  替换当前文件与项目内全部命中（写盘并同步打开文档）。
- Search Everywhere（macOS `Cmd+N` 文件、`Cmd+Shift+N` 符号、`Cmd+E` 最近文件；
  其它平台 `Ctrl+N` / `Ctrl+Shift+N` / `Ctrl+E`；连按两次 Shift 总入口）经
  `find_files`/`find_symbols`/`recent_files`。
- 搜索入口不侵入宿主 titlebar/页眉。

## Git 与 worktree

- `VcsClient` 按 `vcs_commands.h` 的 76 个 `vcs_*` 白名单封装并校验 server 命令表；
  `GitController`/`GitChangesModel` 提供 status/stage/unstage/discard/commit/log/
  branches/merge/rebase/stash/conflict/diff/compare 等操作与错误映射。
- Git 面板展示变更树、分支与日志、stash、冲突处理入口；DiffViewer 支持并排/统一
  只读 `EditorView`、语法高亮、行装饰与“跳到变更行”；Markdown 预览复用
  `MarkdownDocument` 块解析并支持相对链接/图片/代码块。
- Explorer 顶部 worktree 胶囊枚举 `vcs_worktrees(repo)`（归一化 path/branch/head/
  locked/main/prunable 等字段）：
  - 切换当前 Sheet：先 flush 当前保存 → 关闭旧根文档/取消在途请求/关闭通道 →
    `open_project` 目标根 → 重置文件树/文档/诊断/Git/LSP 状态 → 更新 Sheet 描述符
    `root/repoRoot/worktreeName` 与标题；失败保留原根并报错。
  - 在新 Sheet 打开：canonicalize 目标根，若已有 QuickIdea Sheet 绑定同一 canonical
    root 则聚焦/激活已有 Sheet，否则实例化新 `quickidea` Sheet 并写入 `params` 种子。
  - 不提供 worktree 创建/移除交互（按规格暂缓）。

## 设置、持久化与入口

- 设置迁入 Steer `~/.steer/settings.json` 的 `quickidea` 分区：9 个行为/外观字段
  （`editorFontSize`、`editorLineHeight`、`gutterVisible`、`inlayHintsEnabled`、
  `gitAutoRefresh`、`gitStashIncludeUntracked`、`searchDefaultCaseSensitive`、
  `searchDefaultRegex`、`searchDefaultWholeWord`）与 18 个静态 `binding.*` 快捷键字段；
  全部在 `subapps/quickidea.ts` 声明，经 `SettingsStore` 读写，无独立 QSettings。
  快捷键冲突/保留键校验在控制器内执行，空绑定禁用对应命令。
- `recent.json` 原子写（临时文件 + rename）；Sheet 描述符 `params` 持久化布局树、
  活动文档、Explorer 宽度/收起、侧面板状态与根路径等，恢复时由 controller 导入。
- 入口：新容器默认打开 QuickIdea；侧栏项目「+」、页签「+」、空容器页提供入口；
  打开目录/文件经 `params.root` 或文件夹对话框。

## 构建链、外部 sidecar 与平台

- QuickIdea 子应用（C++ 后端/QML）以 `openidea-server` 为外部后端依赖
  （OpenIDEA 0.1.36，commit `2760c91b…`，sha256 见
  `third_party/openidea-server/CHECKSUMS`），仓库不提交二进制/许可；macOS 打包随包携带。
- CMake 登记 opt-in 的 `quickidea-sidecar` 目标（`option(STEER_BUILD_QUICKIDEA_SIDECAR
  ... OFF)`，默认不挂 ALL、Steer 不依赖，脚本失败不阻断 Steer）；显式构建用
  `make quickidea-sidecar` / `cmake --build --target quickidea-sidecar`，CI 在 macOS
  腿单独安装 Rust 1.100.1 并执行 `script/quickidea/build-sidecar.sh`。本地已有
  `third_party/openidea-server/<os>-<arch>/openidea-server` 时按 `CHECKSUMS` 校验后
  跳过 cargo；CI（`CI` 非空）或 `--force` 强制 `cargo build --release --locked -p ide-host
  --bin openidea-server`，源码只来自 `OPENIDEA_SOURCE_DIR` 或 ignored `.source/`
  （`.source/.pin` 跟踪 repo+commit，默认无本机旧仓路径）。
- 构建校验：新构建前校验源码 pin（`git rev-parse HEAD == OPENIDEA_COMMIT` + 干净
  `Cargo.lock`），输出先写 `.tmp` 再原子替换；新构建产物不比对 `CHECKSUMS` sha256
  （工具链/路径会改变哈希），`CHECKSUMS` 只用于已有缓存跳过与分发包校验。
- 分发目录：`build-sidecar.sh` 构建/校验通过即 `<os>-<arch>/` = 二进制 + `licenses/`
  （上游 `OPENIDEA_SOURCE_DIR` 或 `.source` 的 Apache-2.0 `LICENSE`/`NOTICE` 等存在者）+
  `.source-pin` + `.licenses-pin`（登记许可来源 pin 与实际落盘清单，完整性判据的事实源；
  无标记的旧目录按三份齐全的最严口径）。缓存命中而许可不完整（缺失或只落一部分）时
  按同一源码 pin 补齐——显式检出的 `HEAD` 必须等于 pin，错 pin、源码不在、缺许可文本
  都失败——不带许可文本的二进制不放行。
- 随包分发：`script/bundle-mac` 在 Build 阶段调用 `build-sidecar.sh` 确保就位（缓存
  命中跳过，否则 cargo；旧 tag 无该脚本按组件不在场跳过），Deploy 阶段把二进制 +
  `licenses/` 整体放进 `Contents/Resources/quickidea/`（放置前清空目标目录）并登记进
  bundle 自包含审计与 ad-hoc 签名；缺 cargo / pin 不符 / 缺主许可文本即打包失败。
  升级 pin：`package-sidecar.sh --verify` 校验分发包，默认拒绝不一致输入，用
  `--update-checksums` 更新。
- 平台：macOS arm64 为验收目标；Linux/Windows 代码盲写编译，不带二进制；
  缺失/协议/命令表不匹配时 Sheet 显示明确不可用提示与指引，不崩溃。
- 许可台账见 `docs/dependency-management.md`。

## 自动化门禁

- `src/backend/quickidea/quickidea_editor_layout_test.cpp`：layout 全语义与序列化往返。
- `src/backend/quickidea/quickidea_server_test.cpp` + `tests/quickidea/fake_server.py`：
  多 window 请求/事件/通道/取消/错误映射/握手失败/崩溃恢复/析构清理。
- `src/selftest_quickidea.cpp`（`STEER_SELFTEST_QUICKIDEA=1`）：真 sidecar 端到端
  selftest（manifest/入口/Sheet/文件树/打开编辑自动保存/分屏共享文档/FindBar/
  搜索 scope/Search Everywhere/Git/Diff/worktree 切换/新 Sheet 去重/设置/最近项目/
  Markdown/关闭清理/graceful flush）。
- `app_registry_test` / `settings_store_test`：manifest 与 quickidea 设置默认值。
- `make lint`（C++ 边界、qmllint、QML 卫生、clang-format/tidy、design-lint）。
