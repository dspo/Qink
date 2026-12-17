# 终端 UI 层长尾差距盘点：Steer.app vs OpenCode (Rune) terminal

> 对照对象：`/Users/chenzhongrun/projects/github/opencode/packages/desktop/features/terminal-surface/src/*`（Rune 表现层，13.3k 行）与 `src/backend/terminal/*` + `Steer/TerminalSheet.qml`。
> 前提决策（已拍板）：**C++ 单进程方案、保留双 VT（权威+视图）、一 Sheet 一终端、不搬 opencode 的 tabs/workspaces/narrow/touch keys**。

## 修订（2026-12-17，决策落定后）

主设计见 `cpp-terminal-alignment.md`（D1–D8）。本清单的范围修订：

| 原编号 | 修订 |
|---|---|
| T2 字体/字号设置（TERM_FONT/TERM_SIZE/自定义家族/tracking） | **不搬**：与 subapp-framework §10.2 既有定案「不做 terminal 外观，TerminalFont 无配置入口（#8）」及 D8 冲突。保留 `TerminalItem.fontSize` 属性（无 UI 入口）、内嵌 JetBrains Mono 13px、现有度量/DPR 重折算。 |
| T3 optionMeta / leaderKey 设置 | **不搬**（D8）：Steer 无 leader 概念；Option-as-Meta 保留现状语义。 |
| T5 视觉 bell（顶边闪） | 后置；保留 Steer 现有页签脉冲 + 系统提示音。 |
| 持久化（opencode `plugin.terminal`、2000 行 buffer、idle_detach 的 4/90s workspace 模型） | **不搬**（D4 + restore never）：不做磁盘画面持久化；重启不恢复 terminal sheet；跨重启会话交给 tmux（主文档 §3.4）。可选的隐藏视图 detach（90s）仅为内存优化，默认不启用。 |
| E1 状态提示（disconnected / connection failed / outdated / retry） | **部分**：同进程无网络 attach，不需要这些文案；保留启动占位、`Failed` 占位（authority 创建/启动失败）、software 后备占位；`Exited` 走现有自然退出关闭逻辑。 |
| M1–M5 Shell integration + OSC133 marks + prompt jump + `terminal.marks` 设置 | **本期做**：详设见 `terminal-ref-shell-integration.md`（manifest settings `marks`，脚本直接采用 MIT 资产并署名）。 |
| L1–L7 / F1–F4 / S1–S15 / K1–K8 / V1–V4 / A1–A3 | **本期按 P0/P1 纳入**（落层见 `terminal-ref-input-ui.md`、`terminal-ref-qt-rendering.md`）；T2/T3/N/A 项除外。 |
| J（tabs/workspace/narrow/touch keys/rename/quote/observer UI） | **不搬**（D3/D6）；observer 只保留内部能力（未来 harness 观看用途）。 |
| K6（F6 pane 切分 / bubble_to_app） | 按 Steer 自身快捷键表与 `ShellStore.terminalInputFocused` 机制评估，不照搬 opencode 键位表。 |
| 查询/应答类超集（DA VT520、XTWINOPS、XT checksum、CSI 8t/DECCOLM） | 由**权威 VT** 承担（原属 TerminalSession 的 OPT 接线迁到 `TerminalAuthority`）；视图侧不再注册这些 OPT（防双应答）。剪贴板读等需视图上下文应答的走 `replyToPty()` 显式通道。 |

---

## 0. 批注问答

### 0.1 「应用退出 shell 结束、只持久化画面」对用户体验意味着什么
- **单进程方案**：应用退出/重启/崩溃时，shell 及其所有子进程（dev server、`cargo build`、vim、tail、跑着的 agent CLI…）全部结束；重新打开后**只能恢复最多 2000 行 scrollback 画面**（静态），接着的是一个**新 shell**。
- **OpenCode daemon 方案**：`opencode-pty` 守护进程独立于客户端/服务重启（handoff），重新打开后是**同一个活着的 shell**：里面的任务还在跑、屏幕继续更新、可以接着输入。
- **用户能感知到的差异只在「退出再进来 / 应用崩溃重启」这个场景**：在跑的任务会不会丢。
- 在应用内切页签/切容器/隐藏，两种方案都不会杀进程（in-process 权威层同样能保持 shell 活着）。
- Steer 现状：`restore: never`，退出即杀、重启什么都不恢复；所以「只持久化画面」相对现状仍是**新增能力**，不是退步。是否要真正的跨重启保活是唯一需要产品拍板的点（要 → 就必须有外部进程）。

### 0.2 双 VT
已记下：**保留双 VT**（进程内 `TerminalAuthority` 权威 VT + 每个视图自己的 VT），无额外进程、无 IPC。

### 0.3 一 Sheet 一终端
已记下：**不做 Sheet 内多 tab**。因此 OpenCode 的 tabs / workspace(active tab) / 窄屏 tab 栏 / 内联 tab 重命名 / touch keys 等「多终端 chrome」不搬迁；持久化按 terminal（sheet）为单位记录，workspace 概念退化为 sheet 归属。

### 0.4 「Steer 超集」是什么
指 **Steer 现在已有、OpenCode 终端实现（客户端 crate/surface 源码里）没有显式接线**的能力：
- 自研 PTY 的实测修复：macOS fork+ctty/SIGWINCH、winsize 首开归零、ConPTY 销毁五步、Job Object；
- OSC 52 / 1337 / 5522 剪贴板写 + 读（fail-closed）；
- OSC 9 / 777 桌面通知（macOS 通知中心）；
- OSC 9;4 进度 → 页签 busy / 进度条 / error 条；
- DA 认领 VT520、XTWINOPS 尺寸应答、XT checksum、CSI 8t/DECCOLM 程序化改网格；
- `xterm-ghostty` terminfo 自装+回退、`TERM_PROGRAM=ghostty`、`COLORTERM`；
- CJK 友好选词边界表（OpenCode 用标点表）；
- 键盘映射细节：kitty consumed-mods 处理、小键盘、F13–F25、鼠标 5 键、焦点上报 1004；
- macOS ⌘V 图片剪贴板转发 ⌃V；非 macOS Ctrl+Shift+C 无选区回落；
- IME composing 守卫、esctest2/ucs-detect conformance 门禁（工程资产）。

「本期保留还是后续补」= 在 C++ 化/对齐时，这些是要**继续保留在本期**，还是先按 OpenCode 功能集交付、以后再补回来。**建议本期保留**：大多只是 ghostty options 接线或沿用现有 PTY/映射代码，删掉反而回退用户体验；唯一要重新挂位置的是 DA/XTWINOPS/XT checksum/进度/剪贴板回调——双 VT 下应由**权威 VT** 负责应答/回调。

### 0.5 「observer 只读视图」是什么
OpenCode 的终端 attach 有角色：`controller`（可输入、可改尺寸）与 **`observer`（只读观察：收输出/快照/重放，但不能输入、不控尺寸）**。用于只读/headless/多个观察者等场景；不是普通用户会点的功能。
Steer 结论：**内部保留 role 语义（authority 支持 observer；测试/只读消费者用），不需要任何 UI 入口**。

---

## 0.6 盘点说明
下列「OpenCode 行为」全部来自源码阅读（路径注明），「Steer 现状」来自现有 C++/QML 实现。标 **N/A** 的因 §0.3 决策不搬。

---

## 1. 链接 / URL（你点名的例子）

| # | OpenCode 行为（源码） | Steer 现状 | 优先级 |
|---|---|---|---|
| L1 | 链接识别：优先 OSC 8（cell `CellFlags::HYPERLINK`）；否则整行文本（**跨软换行拼接**）里的 `http(s)://`、`file://`（括号平衡、尾随标点剔除）、文件引用 `src/a.rs:12:5` / `src\a.ts(12,5)` / `File "a.py", line 9` / 裸路径（`links.rs::at/span/is_url_at`，`cell_is_plain_stop` 排除不可点格） | **无任何链接识别** | P0 |
| L2 | 悬停：非 mouse tracking 下，光标所在格解析链接 → 画下划线（**颜色=该格前景色、1px、贴行底**；跨换行多行分段），鼠标变 `Cursor::Pointer`（`grid/pointer.rs::handle_pointer_move`、`grid/paint.rs::render_hovered_links`、`grid/mod.rs` `.cursor(...)`） | **无 hover、无 pointer 光标** | P0 |
| L3 | 悬停缓存：按软换行行身份（`(id, content_hash)` 序列）做 2-slot LRU，命中零分配、不整屏扫描（`grid/hover_cache.rs`） | — | 性能对齐 |
| L4 | 点击打开：主修饰 = macOS **⌘** / 其他 **Ctrl** + click；**Shift+click** 对 URL/OSC8 直接走系统浏览器（file 引用 Shift 不打开）（`links.rs::follow`） | 无 | P0 |
| L5 | **OSC 8 防伪确认**：目标 URI 与可见文本不一致、或非 web scheme（如 `file:`）→ 弹确认框（可见文本 / 真实目标 / 域名）；HTTP 带凭据 URL、UNC/控制字符路径走各自策略拒绝或改道（`osc8.rs::ask/dialog`、`browser-policy::{is_http_with_credentials,is_raw_unc_href,osc8_needs_confirm}`） | 无（无 OSC8 暴露） | P0（安全项） |
| L6 | 打开去向：web → `host.open_web_link`（Shift=系统默认浏览器，否则应用浏览器策略/内置 browser）；file → `host.open_link`：解析为绝对路径（相对 shell cwd，来自 OSC 7/pwd，`links::shell_folder`；本机判断）并**在文件查看器打开且定位到行号** | 无（Steer 有 `ShellBridge::openExternal` 可调系统浏览器，但无 UI 入口/无文件定位） | P0 |
| L7 | 鼠标 tracking 激活时不显示链接 hover（避免误导），Shift 才让回本地选择/悬停（`hovered_link_state` 的 `snap.mouse_tracking` 分支） | — | 对齐 |

## 2. 查找（Find）

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| F1 | `⌘F/Ctrl+F` 打开面板内查找条（**alternate screen 下 Ctrl+F 留给程序，用 Ctrl+Shift+F**；leader key 模式另有规则）（`find.rs`、`input.rs`） | 无 | P0 |
| F2 | 打开时若选中了单行 ≤200 字符文本，自动填入为查询 | 无 | P1 |
| F3 | 实时搜索（ghostty search，覆盖 scrollback，随输出更新）；显示匹配数/当前序号、上/下一步按钮、关闭；`Enter/⌘G` 找更旧、`Shift+Enter/⇧⌘G` 找更新、`Esc` 关闭 | 无 | P0 |
| F4 | 命中高亮：非选中 accent 28% 透明、选中 50%；自动滚动到选中命中（`grid/mod.rs` find hits 渲染、`terminal::FindView/FindHit`） | 无（core 也没有 find） | P0 |

## 3. 选区 / 复制 / 粘贴 / 右键菜单 / 滚动

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| S1 | 右键上下文菜单（程序不读鼠标，或 `Shift`+右键时）：Copy（有选区才可用）、Paste、Select All、Find、Quote（可选）、Clear scrollback（`menu.rs`、`grid/pointer.rs::handle_secondary_press`） | **无右键菜单**，右键只进编码器（tracking 关时无反应）；无 Clear scrollback 入口 | P0 |
| S2 | 粘贴保护：单行直发；单行带尾换行（非 bracketed）去尾换行等 Enter；**多行/含控制字符/含 `ESC[201~` 且非 bracketed → 弹确认框**（预览前 8 行×120 字符，可取消；确认后默认去最后换行）（`paste.rs`） | `pasteText` `allow_unsafe=true` 直接放行（源码注释："确认对话框留 sheet 集成期再议"） | P0 |
| S3 | 复制写富文本：`selected_text` + `selected_html` 同时写剪贴板（`input.rs::copy_selection` → `tx.copy_rich`） | 只 `setText` 纯文本 | P1 |
| S4 | Shift+click 扩展选区（`SelectionOp::Extend`） | 未按 Shift 分支 → 会重新起选区 | P0 |
| S5 | Shift+方向键微调选区（`SelectionOp::Nudge`） | 无 | P1 |
| S6 | 双击词/三击行：OpenCode 用标点边界表（`selection.rs` WORD_BOUNDARIES）；Steer 用 ghostty gesture（400ms/1 格）并额外有 **CJK 友好表**（保留超集） | 有（细节不同可接受） | — |
| S7 | 拖拽选区靠边**自动滚动**（`poll_edge_scroll`） | 未实现（代码注释"将来补 AUTOSCROLL_TICK"） | P1 |
| S8 | 键盘滚动：`Shift+PageUp/PageDown/Home/End` | 无（键盘无法滚 scrollback） | P0 |
| S9 | 提示符跳转：`Ctrl/Cmd+Up/Down` → `ScrollOp::Prompt`（非 alt screen；依赖 OSC133 marks） | 无 | P1（随 D 组） |
| S10 | 发送输入前 `reset_view`：清选区 **且若不在底部则 `ScrollOp::Bottom`**（`input.rs`） | 只清选区，**不回底部**（滚上去后敲键看不到输入） | P0 |
| S11 | 滚轮：`Shift` 绕过 mouse tracking 滚本地（`handle_wheel`）；**alternate screen 且无 tracking 时滚轮发 ArrowUp/Down**（xterm alt-scroll ?1007，vim/less 可滚） | 无 Shift 旁路（跟踪模式 Shift+滚仍上报 TUI）；alt screen 滚轮调 scrollViewport（无 scrollback → 无效果） | P0 |
| S12 | 精确滚轮按像素累积（`precise → cell_h`，否则 `cell_h*0.5`，min 4px） | 120/notch ≈ 3 行 + 余数累积（手感略不同，可对齐） | P2 |
| S13 | **可见、可拖拽的滚动条**（有 scrollback 才显示；thumb 拖动、hover 状态）（`grid/pointer.rs::handle_scrollbar_drag/render_scrollbar`） | 无 | P0 |
| S14 | 光标：**未聚焦或 HollowBlock 时画空心描边**（alpha 0.75）；Block 填充 42% alpha；bar 2px；underline 贴底；闲置 **60s 后停闪**（`BLINK_IDLE_SECS`，`machines.rs::CursorBlink`，`render_cursor`） | 支持 4 种 shape（含 hollow block），但**未聚焦不空心**、无 60s 停闪 | P1 |
| S15 | mouse tracking 下 `Shift` 旁路选择/右键/滚轮（多处 `!mods.shift`） | 需核对：Steer 选区/滚轮没有 Shift 旁路分支 | P1 |
| S16 | 滚轮转发 TUI 时清选区、键入清选区 | Steer 均已实现（保留） | — |

## 4. Shell integration / 命令标记（OSC 133）

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| M1 | 每个 shell 可开关的「Mark commands in …」：Pwsh / PowerShell / Cmd / Git Bash / WSL（Nushell 自带）；脚本 `integration/bash.sh`、`integration/pwsh.ps1`（**直接可复用，MIT 注明出处**）；注入：pwsh `-NoExit -EncodedCommand`、cmd `/S /K prompt`、Git Bash `--init-file`、WSL `wsl -e sh -c bash --init-file`；Bash 脚本自数据目录 `shell-integration/`（`integration.rs`、`host.rs::terminal_marks/shell_integration_dir`） | 无 shell integration（文档 v2 遗留） | P1 |
| M2 | core 扫描 OSC 133（A/C/D;exit），记录 (row, exit, ms)（`marks.rs`）；snapshot.marks 的 row 跟随 RowId 跨滚动 | 无 | P1 |
| M3 | 渲染：左边距 **6px 圆点**（成功 success / 失败 danger / 未知 muted），tooltip 与 a11y 文案显示耗时（`340 ms` / `2.4 s` / `3 min 5 s`）（`grid/paint.rs::render_marks`） | 无 | P1 |
| M4 | `Ctrl/Cmd+Up/Down` 在 prompt 间跳转 | 无 | P1 |
| M5 | 按 shell 的开关设置（`terminal.marks`） | 无终端设置 | P1 |

## 5. 主题 / 字体 / 设置

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| T1 | 终端配色跟随应用/系统：`terminal_palette(system_dark, system_contrast, increased_contrast)` → `TerminalTheme::opencode_dark/light`，主题切换时终端重绘（`lib.rs::theme_from_pal/PaintedTheme`）；selection alpha dark 0.25/light 0.20 | 固定 Paper 主题（`applyPaperColors`），不随应用/系统明暗/对比度变 | P0 |
| T2 | 字体设置：`TERM_FONT` knob（字体选择）+ `TERM_SIZE` knob（11–18，默认 14）+ `Settings›Appearance›Terminal Font` 可选**已安装家族**（`set_custom_font`）+ cell tracking（`grid/metrics.rs`、`lib.rs`） | 固定内嵌 JetBrains Mono 13px；`TerminalItem.fontSize` 属性存在但无设置 UI/持久化；无自定义家族、无 tracking 调整 | P1 |
| T3 | 终端选项设置：`terminal.optionMeta`（macOS Option as Meta）、`terminal.leaderKey`（leader 键模式：激活时 Ctrl/Alt 直达 PTY、双击 leader 强制终端）、`terminal.marks`（M5） | 无任何终端设置页 | P2（optionMeta/leader 视产品） |
| T4 | 字号/字体/DPR 变化时重建度量并重折算网格 | Steer 已有（保留） | — |
| T5 | 视觉 bell：顶边 140ms 闪（`machines.rs::Bell`） | Steer 已有「页签脉冲 + 系统提示音」（产品语义不同；可选补终端内闪） | P2 |

## 6. 状态 / 错误 / 重试

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| E1 | `PaneState::Missing`（加载中提示）/`Failed(err)`（保留最后画面 + notice）/`SessionStatus::Failed` 文案（`Terminal disconnected` / `Terminal connection failed` / `This server is too old for terminals; update OpenCode on it`）；列表失败有 **Retry 按钮**（`grid/shell.rs::failed_terminal_el/notice`） | 有启动占位、spawn 失败占位、software 后备占位；无断连/过期/重试 UI | P1（迁到权威 attach 模型后需要） |
| E2 | 连接失败不自动重连（view 重新挂载新 attachment 才重试） | 现为本地 PTY，无此语义 | 随新架构落地 |

## 7. 无障碍（A11y）

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| A1 | 屏幕暴露给 AccessKit：可聚焦、**无 focus ring**（用光标表示焦点）、label（"Terminal"/自定义标题/`Terminal N`）、description（离开终端提示）；`rune::grid(...).grid_caret(col,row)` 供读屏读网格文字与光标（`grid/shell.rs::screen_a11y_shell`、`grid/mod.rs::screen_a11y_attrs`） | **无任何 accessibility**（无 QAccessible role/name/文字） | P1（中） |
| A2 | 焦点变化同步上报 1004（`on_screen_focus_change`） | Steer 已有（保留） | — |
| A3 | marks / find / scrollbar 等有 a11y 节点（label/help） | 无 | P2 |

## 8. 键盘快捷键与输入语义

| # | OpenCode 行为（`opencode-ui/src/keymap/mod.rs` + `terminal-surface/src/input.rs`） | Steer 现状 | 优先级 |
|---|---|---|---|
| K1 | Copy: `⌘C`；非 mac `Ctrl+Shift+C`（Windows 还有 `⌘C`）；Paste: `⌘V` / non-mac `Ctrl+V/Ctrl+Shift+V/⌘V`；SelectAll: `⌘A`；**KillLine `⌘Backspace`**（编码 Cmd+Backspace） | 有 Copy/Paste/SelectAll 平台映射；**无 KillLine** | P1 |
| K2 | Find `⌘/Ctrl+F`（alt screen 例外 `Ctrl+Shift+F`）；`⌘G` / `⇧⌘G` 步进 | 无 | P0（随 F） |
| K3 | 滚动：`Shift+PageUp/PageDown/Home/End`；Prompt 跳转 `Ctrl/⌘+Up/Down` | 无 | P0/P1 |
| K4 | `Shift+Enter` 发 `ESC CR`（kitty flags=0 时）并回底部 | 无特殊处理（Shift 修饰随编码器走，行为不同） | P1 |
| K5 | `Shift+方向键` 选区 Nudge | 无 | P1 |
| K6 | `F6` / `Shift+F6` 切 pane（`Ctrl+F6` 给 shell）；leader key 模式（`LeaderActive`/`ForceTerminal`）与 `⌘/Alt/Ctrl` 冒泡策略 `bubble_to_app`（logo_held / takes_from_pane / plugin_takes_chord） | Steer 走自己的 ShellStore 焦点/快捷键策略；需要按 Steer 自己的键位表对齐/评估（不是照搬） | 评估 |
| K7 | macOS Option as Meta 设置（`meta_key` + `option_meta`） | 无（固定 macOS Option 产字语义） | P2 |
| K8 | 输入时回底部 + 清选区（`reset_view`） | 仅清选区（见 S10） | P0 |
| K9 | 手机触控 Ctrl latch（`touch_keys.rs`） | N/A（桌面） | N/A |

## 9. 其他视觉/IME 细节

| # | OpenCode 行为 | Steer 现状 | 优先级 |
|---|---|---|---|
| V1 | IME preedit overlay：底色擦除 + 下划线 + **光标（caret）按输入法 cursor 位置画**（`grid/paint.rs::render_preedit`） | 底色擦除 + 下划线 + 逐簇铺格；**无 caret** | P1 |
| V2 | 光标未聚焦/空心/HollowBlock 画法、60s 停闪（S14） | 见 S14 | P1 |
| V3 | 选中区 hover/quote 按钮（见 §11 Quote） | 无 | 产品相关 |
| V4 | 查找高亮（F4）、marks 圆点（M3） | 无 | 随 F/M |

## 10. 明确不搬（因「一 Sheet 一终端」/非 opencode 产品）

- **tabs / workspace（active tab）/ 窄屏 tab 栏 / inline tab 重命名 / touch keys / 窄屏布局**（`narrow.rs`、`touch_keys.rs`、`rename.rs`、workspace persist 的 active/all 形态）
- **Quote into composer + 锚定评论编辑器**（`grid/quote.rs`、`host.quote_terminal_selection`）：opencode 的会话 composer 交互，Steer 若无对应 composer 则不做；若有（dsh/agent 侧）可作为可选产品需求
- **Observer 只读视图 UI 入口**（只保留内部 role 能力）
- **多终端/多附件列表 UI、`read lines` 的插件 UI**：无
- **`terminal leader key`**：若 Steer 自身没有 leader 概念，可后置/不做

## 11. Steer 已有、务必不要回退（超集）

- PTY 实测修复：macOS fork+ctty/SIGWINCH、winsize 0×0、ConPTY 销毁五步、Job Object；登录 shell env、`TermProfile`（`xterm-ghostty`+terminfo 自装回退）、`TERM_PROGRAM=ghostty`、`COLORTERM`。
- OSC 52/1337/5522 剪贴板写+读（fail-closed）、OSC 9/777 通知、OSC 9;4 进度 → 页签 busy/进度/error。
- DA VT520、XTWINOPS 尺寸应答、XT checksum、CSI 8t/DECCOLM、`OPT_RESIZE_WINDOW`。
- CJK 选词边界表；kitty consumed-mods 细节、小键盘、F13–F25、5 键鼠标、wheel 6/7、focus 1004 细节。
- macOS ⌘V 图片剪贴板转 ⌃V、non-mac Ctrl+Shift+C 无选区回落、IME composing 守卫。
- conformance gate（esctest2/ucs-detect）与像素/输入/PTY 测试体系。
- （另：右键菜单里 opencode 的 Quote 一节可选）

---

## 12. 优先级汇总与工作量增量

**P0（基础体验，必须对齐）**：L1–L6 链接（hover/pointer/点击/OSC8 确认/文件链接）、F1/F3/F4 查找条、S1 右键菜单、S2 粘贴保护、S4 Shift+click 扩选、S8 键盘滚动、S10 键入回底、S11 滚轮（Shift 旁路 + alt-screen 箭头）、S13 滚动条、T1 主题跟随。

**P1**：F2 选中填查询、S3 富文本复制、S5 Shift+方向 Nudge、S7 拖选自动滚动、S9/M1–M5 Shell integration + marks + prompt 跳转、T2 字体/字号设置、E1 状态/重试 notices、A1 a11y 基础、K1/K3/K4/K5 快捷键补齐、V1 preedit caret、S14 未聚焦空心+60s 停闪、S15 Shift 旁路核对。

> v1 实现口径备注：M3 marks 只渲染左侧圆点（`markLabel`/`took` helper 已备，tooltip/逐 mark 无障碍文案列为后续）；A1 a11y 仅 `Accessible.name/description`（`QAccessibleTextInterface` 网格读屏/逐元素节点列为后续可选）；文件链接 v1 回退系统默认打开文件本体（`:line:col` 已解析、宿主编辑器定位接口后续扩展）。

**P2**：S12 精确滚轮手感、T3 optionMeta/leaderKey、T5 视觉 bell、V3/V4、A3、K7。

**粗估增量**：在 C++ 方案原有 14–20 周基础上，把这份清单落地进 Phase 3/4，建议 **+3–5 周**（合计约 **17–25 周**）：
- 链接（L1–L6 + 确认弹窗 + 打开去向）：4–6 人日
- Find（core search + 高亮 + 条 UI + 键位）：3–5 人日
- 右键菜单 + 粘贴保护 + 粘贴/复制富文本：3–4 人日
- 选区/滚动/滚轮/键盘细节（S4–S15）：4–6 人日
- 主题跟随 + 字体/字号设置 + optionMeta：3–5 人日
- Shell integration + OSC133 marks + prompt 跳转：5–7 人日
- 状态 notices + a11y 基础：4–7 人日
- preedit caret/光标细节/测试回归：2–3 人日

**落层建议（对应 C++ 方案）**：
- `terminal` core（VtCore/session）：find 搜索、marks 扫描、SelectionOp 扩展/Nudge、selected_html、theme 切换、preedit cursor 信息、scroll/alt-screen 滚轮状态。
- Qt 表现层：hover 下划线 + pointer 光标、find bar、右键菜单、粘贴确认/OSC8 确认弹窗、滚动条、主题/字体、a11y、快捷键表、preedit caret 绘制。
- host：`open_web_link`（系统浏览器/内置 webview 策略）、`open_link`（文件查看器定位行号）、通知/进度（Steer 已有）、shell integration 脚本安装与 env。