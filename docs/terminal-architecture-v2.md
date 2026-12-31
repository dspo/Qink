# 集成终端 C++ 重构：对齐 OpenCode (Rune) 终端架构（主设计）

> 状态：**已采纳**（2026-12-17）。实现语言：C++（Qt 现有栈）；单进程；无 Rust、无 FFI shim、无 sidecar 守护进程。
> 目标：除 UI 框架层（QtQuick/QML + QSG 渲染，保留）外，终端架构与语义对齐 `anomalyco/opencode` 的 Rune 桌面端终端（`packages/desktop/crates/terminal` + `features/terminal-surface` + `packages/process-daemon` + `packages/server` persistent-pty 语义）。
> 现有实现与文档：`docs/terminal-architecture.md`（v1 历史参考）、`src/backend/terminal/`、`Steer/TerminalSheet.qml`。

## 0. 决策记录

| # | 决策 | 说明 |
|---|---|---|
| D1 | **纯 C++ 单进程**：进程内复刻「服务端权威 + 客户端视图」两层（`TerminalAuthority` + `TerminalSession`），不引入 Rust、不带 daemon、不带本地 HTTP/WS | 代码自持；唯一「FFI」是现有的 libghostty-vt C API |
| D2 | **保留双 VT**：权威 VT（headless，管 checkpoint/text/查询应答/canonical size）+ 每视图一个 VT（渲染、选区、find、marks、输入编码） | 进程内两套 `GhosttyTerminal`；视图侧 `write_pty` 应答丢弃（与 opencode 一致） |
| D3 | **一 Sheet 一终端**：不做 Sheet 内多 tab；不搬 opencode 的 tabs/workspaces(active tab)/窄屏 tab 栏/inline rename/touch keys/窄屏布局 | 持久化/归属按 sheet 记录；`TerminalService` 以 sheet id 作为 owner key |
| D4 | **不要求跨重启保活**：应用退出即结束 shell 与 authority；**不做磁盘画面持久化**（`restore: never`：重启不恢复 terminal sheet，只保留 titleCache）→ 不引入 opencode 的 `plugin.terminal` 存储行 | 跨重启的会话延续交给用户的 tmux（见 §3.4） |
| D5 | **Steer 超集本期保留**，与新架构冲突的按冲突处置表精简（见 §6） | 例如查询应答统一归权威 VT、剪贴板读应答走显式 reply 通道 |
| D6 | **observer 只读能力保留，暂不做 UI 入口**；后续给 harness 使用（用户可观看 harness 在终端做什么） | `TerminalAuthority` 支持 controller/observer 角色与 snapshot/read_rows；未来 harness 经宿主/服务创建终端并挂 observer 视图 |
| D7 | UI 层长尾细节（链接 hover/点击、find、右键菜单、粘贴保护、滚动条、marks、主题跟随…）纳入本期范围 | 见 `terminal-ui-parity-gaps.md` 与 `terminal-ref-input-ui.md` / `terminal-ref-qt-rendering.md` |
| D8 | **不新增终端外观配置入口**（字体/字号设置）：沿用 subapp-framework §10.2 既有定案「TerminalFont 无配置入口（#8）」；同时不搬 opencode 的 optionMeta / leaderKey 设置 | 仅保留 Steer 现有 `TerminalItem.fontSize` 属性（无 UI 入口）；如产品改判再开 settings 分区 |

---

## 1. 目标架构（Steer 单进程）

```
┌──────────────────────────── Steer（Qt 进程） ──────────────────────────────┐
│ Steer/TerminalSheet.qml  (sheet body：handle / lifecycle / 占位 / handle 写) │
│   └ C++ TerminalItem : QQuickItem（IME、键鼠、焦点、QML 属性）                │
│        ├ TerminalRowCache + TerminalRenderer + GlyphAtlas（QSG，保留）        │
│        └ C++ TerminalSession（视图：VtCore / worker / 状态机 / snapshot）       │
│              │ 同进程调用（TerminalService / TerminalAuthority，无 IPC）        │
│ C++ TerminalService（sheet id → terminal；create/list/rename/remove/read；     │
│                     observer/controller 附件管理；应用生命周期）               │
│   └ TerminalAuthority（每终端 actor 线程：PTY + 权威 VT + replay/checkpoint）   │
│        └ C++ Pty（保留 PtyPosix / PtyConPty + 现有修复）── shell / TUI 子进程   │
│ C++ TerminalUx（links / find / paste guard / menu / scroll / marks / theme）   │
└──────────────────────────────────────────────────────────────────────────────┘
```

与 OpenCode 的对应关系：

| OpenCode | Steer C++ |
|---|---|
| `packages/process-daemon`（`opencode-pty`）：PTY、权威 libghostty-vt、2 MiB replay、snapshot checkpoint/text/rows、controller/observer、canonical size | `src/backend/terminal/authority/TerminalAuthority`（进程内，无 socket/transport/handoff/Pipe 模式） |
| `packages/server` persistent-pty + `packages/core/src/persistent-pty`：session→terminal、ticket/WS、attach 帧 | `src/backend/terminal/authority/TerminalService` 的直调 API（保留语义：attach/replay/checkpoint/roles/generation；去掉 HTTP/WS/ticket/CORS） |
| `packages/desktop/crates/terminal`（Rust 9.5k）：VtCore/worker/快照/状态机/编码/查找/marks/压缩 | `src/backend/terminal/{VtCore,GhosttyTerminal,RenderExtract,Selection,Find,Marks,InputEncode,Compress,Theme,Types}` + `session/` |
| `packages/desktop/features/terminal-surface`（Rune 13.3k） | 渲染/交互：`src/backend/terminal/ui/*` + QML；行为细节见 refs |
| 无（opencode 持久化 `persist/`） | **不搬**（D4） |

---

## 2. 目录布局（目标）

```
src/backend/terminal/
  Types.h                         RenderedCell(16B 等价)/BgSpan/TerminalRow/TerminalSnapshot/Cursor/Scrollbar/
                                  FindView/FindHit/SelectionOp/ScrollOp/KeyInput/MouseInput/VtEvent/SessionStatus
  GhosttyTerminal.{h,cpp}         libghostty-vt 1.4.0 RAII（全部 OPT/回调、RAII 析构序、Mutex/线程约束）
  VtCore.{h,cpp}                  feed/resize/scroll/theme/select/find/encode/events/hyperlink
  RenderExtract.{h,cpp}           增量 render-state 抽取、RowId 行缓存、scratch 复用
  Selection.{h,cpp} Find.{h,cpp} Marks.{h,cpp} InputEncode.{h,cpp} Compress.{h,cpp} Theme.{h,cpp}
  authority/
    TerminalAuthority.{h,cpp}     actor 线程、PTY、权威 VT、replay/checkpoint、订阅者、角色、canonical size
    ReplayBuffer.{h,cpp}          2 MiB replay（head/tail 偏移）
    TerminalService.{h,cpp}       sheet id ↔ terminal；创建/读数/改名/移除；controller/observer 附件表；退出清理
  session/
    TerminalSession.{h,cpp}       视图 worker：attach/Connection/Pane/Sizing 状态机、合并、发布、snapshot 读语义
  ui/
    TerminalRowCache.{h,cpp}      4 级行缓存（id+content_hash、槽位、滚动偏移、HashMap）
    TerminalLinks.{h,cpp} FindBar / PasteGuard / ContextMenu / ScrollBar / CursorBlink / Ux{...}
    （现有 TerminalItem / TerminalRenderer / GlyphAtlas / TerminalFont / TermProfile / Pty 保留，按 refs 改造）
  TermProfile.{h,cpp} LoginShellEnv（宿主公共品，保持现状）; Pty{PtyPosix,PtyConPty}.cpp（保留）
Steer/TerminalSheet.qml          保持 sheet body；新增 QML 组件（find bar、确认弹窗、右键菜单壳、滚动条）
subapps/terminal.ts              manifest 保持 terminal surface / runtime native；按需加 settings（marks）
```

宿主边界纪律（subapp-framework §3.2）：`src/backend/host/` 不 include 任何 terminal 头（`check-host-boundary.sh` 守卫保持）；terminal 可依赖 host 公共品（`LoginShellEnv` 白名单），但终端逻辑全部留在 `src/backend/terminal/`。

---

## 3. 与「宿主-子应用 / Sheet」架构的衔接（摘要，详设见 `terminal-ref-subapp-sheet.md`）

### 3.1 四概念归属（subapp-framework §3）
- **Manifest**：`subapps/terminal.ts`（已存在）：`surface: terminal`（hosting qml、restore never、termination graceful、graceMs 5000、title 终端、glyph terminal）；`runtime: native`；`capabilities: []`；可选 `settings`（建议只加 `terminal.marks` 的 string-set，见 shell-integration ref；不加外观设置——D8）。
- **Runtime**：native（C++ 进程内）。`TerminalService` 作为 terminal 子应用侧服务，进程级单例：首个终端创建时懒启（authority 无进程，只是对象）；应用退出/`quit` drain 时统一收尾。host 不感知其存在（不往 host 加 terminal 服务；若需共享机制走 host 公共品白名单）。
- **Surface**：`SheetHost.qml` 的 `terminalC` 类型化适配器保持；`TerminalSheet.qml` 仍是 body（`required sheetId/handle/lifecycle/shown`）。
- **Capability**：无新增 host capability；打开链接等由 TerminalItem/Ux 直接调宿主既有动作（`ShellBridge::openExternal`/QDesktopServices 策略、文件打开路径）。

### 3.2 Sheet 两个协议保持不变
- **SheetHandle（表现）**：`TerminalSheet` 继续写 `handle.title`（OSC 0/2，经 handle 卫生规则）、`busy` / `progressPercent` / `progressError`（OSC 9;4）、`bellAt`（BEL）、`onbell` 提示音、`HostNotifier.notifyTerminal`（OSC 9/777）。last-writer-wins、卫生集中在 handle。
- **SheetLifecycle（控制）**：
  - `requested(reason)` → `needsTime()`（v1 不查前台作业、不问用户）→ `proceed(graceMs)` → `TerminalService::remove(sheetId)`（优雅终止 PTY：SIGHUP/关闭写端/宽限/强杀，沿用现有 Pty 顺序）→ `exited` → `done()`。
  - `forceHook` → `TerminalService::remove(..., graceMs=0)` 立即强释；STATIC 自检保持「trap 脚本吞信号 → 宽限到点强释」。
  - 自然退出：`TerminalSession` 报 `Exited` → 现有 TerminalSheet 逻辑（idle 时 `closeSheetById`）保持。
  - `quit` 宽限 3000ms（编排侧覆盖）对所有常驻 sheet 发请求：所有终端在宽限内终止。
  - **不驱逐**（容器切换不终止终端）；`shown` 切回只恢复焦点/重挂视图，不重启 authority。

### 3.3 restore never + 隐藏不建帧（保留现有实践）
- `restore: never`：布局落盘过滤 terminal 描述符；重启后无 terminal sheet（只保留 titleCache 静态标题）。
- 隐藏（容器切换/`shown=false`）时：`TerminalItem` 停止建帧（`refresh()` 早退，`!isVisible()` 同样算隐藏），`TerminalSession` 仍喂 VT（或按选配 idle-detach，见 `terminal-ref-vt-session.md` §6），shell 继续跑。
- 启动：`TerminalItem::start` 保留现有启动防线（最小网格 20×6 / 150ms / 2s）；先由 `TerminalService::ensure(sheetId, {cwd,shell})` 创建/复用 authority，再挂视图；启动前占位（现有狐獴 +「终端启动中…」），`sessionStarted` 后隐；`failed` → `startError` 占位；software 渲染后备占位保留。

### 3.4 跨重启与 tmux（D4 的用户体验说明）
- 单进程方案下 Steer 退出 = 其 shell 子进程结束；重启不恢复 terminal sheet、**不恢复画面**（`restore never`）。
- **但 tmux 不受影响**：tmux 的 server 是用户态独立 daemon（`setsid`/双 fork，socket 在 `/tmp/tmux-<uid>/default` 或 `$TMUX_TMPDIR`），不在我们 shell 的进程组/会话里。我们终止终端时：`kill(pid, SIGHUP)` + `kill(-pgid, SIGTERM/SIGKILL)`（job 表之外），tmux client 收到 SIGHUP 只是 detach，tmux server 存活。下次打开终端执行 `tmux attach` / `tmux ls` 即可回到原会话（含 tmux 自己的 scrollback）。
- 前提：新终端里的 `TERM` 与 terminfo 能被 tmux 与其中程序正确识别 —— 保留现有 `TermProfile`（`xterm-ghostty` + vendored terminfo 自装、失败回退 `xterm-256color`；`TERM_PROGRAM=ghostty`、`COLORTERM=truecolor`）。
- 平台注意：Windows 上 tmux 跑在 WSL 内；Steer 通过 ConPTY/Job Object 终止 `wsl.exe` 进程树，WSL 内的 tmux server 是否存活取决于 WSL 自身（通常只要该发行版没有整体退出就存活；若发行版随最后一个进程结束而终止则不会）——这是平台差异，不做特殊处理（可在文档/FAQ 说明）。
- 不做「自动 reattach tmux」；可作为后续可选便利功能（检测 `$TMUX` 残留 / 记住上次 pty 的 shell 命令行），不在本期。

### 3.5 指标 / 自检 / 能力
- 指标（可选）：terminal 为 native runtime，可在 manifest `metrics` 声明并经 Registry 直写（subapp-framework §9.2）。基础项 `steer_ptys` 由宿主已有；新增业务指标后置。
- 自检（`STEER_SELFTEST_TERMINAL_SHEET=1`）：保留现有组（注册/lifecycle/入口/restore never 滤除/不驱逐/graceful close/forceHook/software 后备）；新增：authority 生命周期（sheet 关闭才 remove、隐藏不重启）、view attach/reattach、find/链接/粘贴保护/右键菜单存在性探针。
- 边界守卫：`check-host-boundary.sh` 维持。

---

## 4. 数据流与线程模型（摘要）

| 线程 | 职责 |
|---|---|
| Qt GUI | QML/事件；`TerminalItem::updatePolish` 读 snapshot、建帧、命令下发；IME/焦点；handle 写入 |
| Qt 渲染线程 | `updatePaintNode`：收不可变帧 + atlas 快照、上传/展开（现有纪律不变） |
| Rust→C++ **TerminalAuthority actor**（每终端 1 线程） | PTY 读/写、权威 VT（feed/resize）、replay buffer、checkpoint 生成、订阅者事件分发、批量输出 8KB/1ms；回答终端查询并写回 PTY |
| **TerminalSession worker**（每视图 1 线程） | attach（snapshot checkpoint → replay → live）、view VT feed + render 抽取（仅当 UI 读走上一张）、compress、输入/尺寸帧、合并 2ms/256KB、发布 wake |
| 主线程服务（TerminalService） | create/remove/rename/read；无自身线程（调用 actor 队列或直调薄锁） |

唤醒：authority → 订阅队列 → session worker；session worker 发布快照后 wake（Qt 层用 `QMetaObject::invokeMethod(..., Qt::QueuedConnection)` 或 atomic flag + event 到 GUI）。

---

## 5. 语义对齐清单（与 OpenCode 逐项核对，验收锚点）

1. **权威/视图分离**：权威 VT 唯一负责查询应答（DA VT520 / XTWINOPS / XT checksum / resize 请求）与 canonical size；视图 `write_pty` 应答丢弃；`reply_to_pty` 仅用于需要视图侧上下文的应答（剪贴板读等，见 §6）。
2. **attach/replay/checkpoint**：`head==0` 时整段 replay（客户端逻辑）；否则从 checkpoint 恢复 + cursor 之后的 replay；`Resized` 带新 checkpoint（reset 视图 VT 再喂）；`ReplayComplete`；`ControllerChanged`；`Exited{code}`；observer 只读（输入/尺寸无效）；`generation` 每次变更递增。
3. **状态机**：`Connection{Restoring, Replaying, Live, Exited, Failed}` + `Pane{Unsized(Held), Sized}` + `Sizing`（100ms debounce）；`Held` 缓冲输入直到有尺寸；`Outdated`（协议不符）不适用（同进程同版本，留常数可省）；`Exited` 在 Restoring/Replaying 也接受（opencode 修过的 bug 语义保留）。
4. **节流/发布**：`COALESCE_BUDGET=2ms`、`COALESCE_MAX_BYTES=256KB`、`DirtyKind{None,Output,Immediate}`、`publish` 读语义（`snapshot()` 读走才发布下一张；`peek()` 不消费；`generation()` 廉价判据；`SHOWN_AGAIN=50ms`/`SHOW_WAIT=16ms`）、`RenderHold`（`?2026`，超时 1s 释放）、压力合并（18ms 进入/12ms 退出/16–33ms 窗口）、`FOREGROUND_ECHO_WINDOW=150ms`、空闲 `compress`（3s idle、20ms 步进、LZ4 incremental、max 1024 步）。
5. **快照契约**：`TerminalSnapshot` 字段 = cols/rows/screen_rows/cursor/scrollbar{total,offset,len,at_bottom}/fg/bg/cursor_color/selection_alpha/alt_screen/mouse_tracking/mouse_motion/mouse_sgr_pixels/bracketed_paste/focus_reporting/kitty_keyboard_flags/title/pwd/bell_count/find/marks/written；`RenderedCell` 16B 等价格式；`TerminalRow{id:u128, content_hash:u64, wrapped, ascii_1to1, cells, bg_spans, text}`。
6. **抽取缓存**：`ROW_CACHE_CAP=256`、`ACTIVE_ROW_CACHE_CAP=64`、scratch 上限（cells 512/bg 256/text 4096/grapheme 4096）。
7. **常量**：`DEFAULT_SCROLLBACK_LINES=10000`（native；wasm 不适用）、`MAX_PERSIST_SCROLLBACK=2000` 不用于持久化（D4）、`GHOSTTY_STD_PAGE_BYTES=392KiB`、scrollback max bytes 公式 `8+8*cols`（cols clamp 80..240，+2 pages slack）。
8. **输入编码**：Ghostty key/mouse encoder（kitty keyboard flags 从终端同步）、`KeyInput/MouseInput` 类型、mods 掩码 `effective=mods & ~consumedMods`（Steer 既有）+ opencode `map_key_event` 语义（见 `terminal-ref-input-ui.md`）。
9. **find / selection / marks**：ghostty search（`find/find_step`、`snapshot.find`）；`SelectionOp{Word,Line,All,Range,Extend,Nudge,Clear}` + `selected_text/html`；OSC 133 `marks.rs` 扫描 + `ScrollOp::Prompt`。
10. **Shell integration**：Windows 5 壳 + Nushell（按 `terminal.marks`）+ zsh（macOS/Linux 始终注入 prompt-redraw，marks 勾选附加 D）；脚本 `bash.sh`/`pwsh.ps1` 直接采用（MIT，注明出处）。
11. **UI 行为**：链接 hover/点击/OSC8 确认/文件引用、右键菜单、粘贴保护、富文本复制、键盘滚动、Shift+滚轮旁路、alt-screen 滚轮箭头、滚动条、键入回底、preedit caret、主题跟随、a11y（见 `terminal-ui-parity-gaps.md`）。
12. **steer 超集**：见 §6。

---

## 6. Steer 超集 vs 新架构：保留 / 冲突处置（D5）

| 超集能力（Steer 现有） | 处置 |
|---|---|
| 自研 PTY 修复（macOS fork+ctty/SIGWINCH、winsize 首开归零、ConPTY 销毁五步、Job Object） | **保留**：Pty 层整体迁入 authority 之下，逻辑不动 |
| 登录 shell env / `TermProfile`（`xterm-ghostty` terminfo 自装回退、`TERM_PROGRAM`、`COLORTERM`） | **保留**：authority 创建 PTY 前沿用现有 `TerminalSession::launchShell` 的 env 解析/注入路径（迁到 authority） |
| OSC 52/1337/5522 剪贴板写 + 读（fail-closed） | **保留在视图侧**（QClipboard + 现有 handler 语义）；与双 VT 冲突点：读的应答需写回 PTY → **新增 authority `reply_to_pty(id, attachment_id, bytes)`（仅 controller）**，视图不得用通用 write_pty 通道；权威 VT 不接剪贴板回调 |
| OSC 9/777 桌面通知（`OPT_DESKTOP_NOTIFICATION`） | **保留在视图侧**（VtEvent/回调 → `HostNotifier`）；权威 VT 不接 |
| OSC 9;4 进度（`OPT_PROGRESS_REPORT`）→ SheetHandle busy/progressPercent/progressError | **保留在视图侧**（与现有 TerminalSheet 逻辑一致）；提示符回归清进度用现有 foreground 机制 |
| DA VT520（`OPT_DEVICE_ATTRIBUTES`）、XTWINOPS（`OPT_SIZE`）、XT checksum（`OPT_XT_CHECKSUM_REPORT`+ext 23）、`OPT_RESIZE_WINDOW`（CSI 8t/DECCOLM） | **迁到权威 VT**（双 VT 的查询归属原则）：authority 配置这些 OPT，回调写回 PTY；`OPT_RESIZE_WINDOW` 由 authority 改 canonical size + PTY resize + 通知各视图 `Resized`(+checkpoint)；`OPT_SIZE` 需要 cell 像素：controller 在 control/resize 帧附带 `cell_w_px/cell_h_px`（扩展输入帧或独立 API），无值时用 8×18 缺省。视图侧这些 OPT **不再接**（否则查询应答双写） |
| CJK 选词边界表 | **保留**（视图 selection Word 边界用 Steer 表 + opencode 标点表合并）；不影响其它 |
| kitty consumed-mods 细节/小键盘/F13–F25/5 键鼠标/轮 6/7/focus 1004 | **保留**（输入映射 + 视图 VT 模式）；opencode 的 `map_key_event` 表作为对照补齐 F13+、keypad 等差异 |
| macOS ⌘V 图片剪贴板转发 ⌃V、non-mac Ctrl+Shift+C 无选区回落、IME composing 守卫、`ime` 候选框矩形/preedit overlay | 保留（TerminalItem 现有逻辑） |
| `OPT_RESET` 复位标题/进度、`XTGETTCAP TN`=TermProfile::term() | 保留在各自归属（标题/进度 view；TN 属权威查询应答） |
| `esctest2`/`ucs-detect` conformance 门禁与现有 tests | **保留并改驱动**：conformance 跑「authority + PTY」；新增视图快照一致性对照（见 `terminal-ref-build-test.md`） |

与新架构冲突被精简的：
- view 侧不再注册 DA/XTWINOPS/XT checksum/resize-window OPT（归权威）；现有 `handleDeviceAttributes/handleSize/handleResizeWindow` 从 TerminalSession 移到 authority。
- `OPT_RESIZE_WINDOW` 行为从「只改网格 + PTY、渲染 letterbox」改为「canonical size 由 authority 定，视图按新尺寸重建 VT/网格」——与 opencode 一致。
- 不再有「本地 PTY + 无权威」路径：所有终端都经 authority（哪怕只有 1 个视图）。

---

## 7. 分阶段投入（单人估时，已含 UI 长尾与宿主集成）

| 阶段 | 内容 | 估时 |
|---|---|---|
| 0. 准备 | libghostty-vt **1.4.0** 三平台 vendored 产线 + `GhosttyTerminal` 封装升级 + esctest 基线重生成 | 1–2 周 |
| 1. View core 移植 | `Types/VtCore/RenderExtract/Selection/Find/Marks/InputEncode/Compress/Theme`（等价 Rust terminal crate） | 4–5 周 |
| 2. Authority + Service | `TerminalAuthority`（actor/PTY/权威 VT/replay/checkpoint/attach/roles/canonical size/查询应答/reply 通道）、`TerminalService`（sheet→terminal、生命周期）、双 VT 接线 | 3–4 周 |
| 3. Qt 表现层与交互 | `TerminalItem/Renderer` 快照源 + `TerminalRowCache` + 矢量/光标/overlay + 输入映射 + **链接（hover/点击/OSC8 确认/文件引用）** + find + 右键菜单 + 粘贴保护 + 富文本复制 + 滚动条/键鼠滚动/选区细节 + preedit caret + 主题跟随 + a11y 基础 | 6–8 周 |
| 4. Shell integration + 收尾 | 5 壳脚本/argv/设置 + OSC133 marks/提示符跳转 + 状态 notices + 自检/一致性门禁/打包文档 | 3–5 周 |
| **合计** | | **约 17–24 周** |

---

## 8. 风险与缓解（摘要）

| 风险 | 缓解 |
|---|---|
| 移植语义偏差（Rust 侧无单测可借） | 逐文件对照 + §5 常量/行为断言 + 保留并扩展现有 conformance/像素/输入/PTY 测试 |
| 双 VT 解析开销（权威 + 视图各解析一遍） | 与 opencode 同量级；视图用 RowId 行缓存/仅变更行抽取；压测后再评估共享优化（不改语义） |
| 终端渲染几何/overlay/atlas 性能 | 已落 `terminal_bench` 确定性 CPU/结构门禁（默认底色零背景实例、overlay 独立节点、行带局部几何、atlas 预热+增量补丁、hover 热路径）；`render_test --bench`（GPU）与 `terminal_e2e_bench`（PTY）report-only/nightly；报告与证据见 `docs/terminal-perf.md` |
| 状态机/生命周期错误（attach、Held、发布 handoff、退出顺序） | 显式状态机 + 单元测试（不依赖 Qt）；RAII 析构序；线程契约注释 + Debug 断言 |
| ghostty 1.0.2→1.4.0 行为变化 | spike 先升级封装 + 重生成 esctest 基线 + 差异 triage；`ui-parity-gaps` 测试并行 |
| PTY 修复迁移回归 | `ptysize_test`/`pty_test` 保留为新 authority 驱动；macOS ctty/SIGWINCH 仍为门禁 |
| 与 Steer 应用快捷键冲突 | 按 Steer 自己的键位表取舍（`terminal-ref-input-ui.md` §4）；新增快捷键需宿主角色的键位表评审 |
| Qt 渲染跨线程纪律 | 维持现有「GUI 建帧（updatePolish）→ 渲染线程只收不可变帧（updatePaintNode）」；Debug 断言 |

---

## 9. 文档索引（本目录）

| 文档 | 内容 |
|---|---|
| `cpp-terminal-alignment.md`（本文） | 主设计、决策、范围、阶段 |
| `terminal-ref-subapp-sheet.md` | 宿主-子应用 / Sheet 集成详设（manifest、native runtime、SheetHost/Handle/Lifecycle、占位、自检） |
| `terminal-ref-authority.md` | 进程内权威层（等价 daemon + server 语义）：API、actor、replay/checkpoint、角色/observer、查询应答、canonical size、生命周期、未来 harness |
| `terminal-ref-vt-session.md` | 视图层：GhosttyTerminal 1.4 封装、VtCore、render 抽取/行缓存、状态机、发布/合并/压缩、快照契约、selection/find/marks、编码、事件、D4 去持久化 |
| `terminal-ref-qt-rendering.md` | Qt Quick Scene Graph 渲染与 UI：帧管线、RowCache、矢量、光标、overlay、主题、preedit、a11y、隐藏不建帧、测试 |
| `terminal-perf.md` | 终端渲染性能基准两层口径、`terminal_bench --gate` 结构门禁、P0（bg/glyph 分流 + overlay 独立节点）前后数据与复跑命令 |
| `terminal-ref-input-ui.md` | 键盘/鼠标映射、快捷键、IME、剪贴板、粘贴保护、链接（OSC8/URL/文件引用/确认弹窗）、右键菜单、滚动与选区交互 |
| `terminal-ref-shell-integration.md` | Shell integration 脚本/argv、OSC133 marks、提示符跳转、设置项、TERM/terminfo 身份 |
| `terminal-ref-build-test.md` | libghostty-vt 1.4 vendoring、CMake、测试与 conformance、打包 |
| `terminal-ui-parity-gaps.md` | UI 层长尾差距清单（含决策后修订） |