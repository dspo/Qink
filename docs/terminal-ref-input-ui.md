# Terminal reference：输入、链接、查找、粘贴保护、菜单与交互详设

> 对应 OpenCode：`features/terminal-surface/src/{input.rs,links.rs,osc8.rs,menu.rs,find.rs,paste.rs,grid/pointer.rs,grid/hover_cache.rs}`、`crates/terminal/src/{input.rs,selection.rs,find.rs}`、`crates/browser-policy/*`。
> 保留 Steer 现有：`TerminalItem` 的键映射纯函数/IME/剪贴板拦截/焦点上报、`TerminalSession` 的选区手势编码器接线（迁入 view 层后的等价实现）。

## 1. 键映射（Qt → `KeyInput`）

对齐 opencode `input.rs::map_key_event` 的语义，并保留 Steer 既有超集（F13–F25、小键盘、AltGr 等）：

```cpp
struct KeyInput {
  optional<string> text; optional<uint32_t> unshifted_codepoint;
  GhosttyKey key; KeyAction action; // Press/Repeat/Release
  bool shift, ctrl, alt, cmd;
};
```

- Qt 侧映射（现有 `TerminalItem::mapKeyEvent` 保留并补）：
  1. `Qt::KeypadModifier` → `kQtKeypadTable`（NUMPAD_* 物理键，丢文本）；
  2. `mapKey(qtKey)` → `GHOSTTY_KEY_*`；补 F13–F25、PrintScreen/ScrollLock/Pause、AltGr→ALT_RIGHT；
  3. 修饰：`mapModifiers` 平台交换（mac 物理 ⌃→CTRL、⌘→SUPER）保持；
  4. 布局文本：仅 press/repeat 携带；`producedText = 非空且无 C0/C1`（macOS ⌃C 的 `"\x03"` 剥掉）；多字符文本 → `Unidentified` + text；单字符 → `char_to_ghostty_key`（letter/digit/shifted digit/标点表）得到 key + unshifted；
  5. **consumed mods**（现有 Steer 表 + kitty 规范）：mac Option 产字 → 消费 ALT；非 mac AltGr（GroupSwitchModifier 或 Ctrl+Alt 且产文本）→ 消费 CTRL\|ALT；Shift 仅当 `(mods & ~consumed) == SHIFT` 且首码点 ≠ unshifted 时消费；`sendKey` 边界 `effective = mods & ~consumed`、`consumed` 照常上报；
  6. opencode 补充语义：非 mac 的 `ctrl` 也包含 `cmd`（`ctrl = m.ctrl || (!mac && m.cmd)`）；`text` 只在 `!ctrl && !alt && cmd_held` 之外才带；`cmd` 位由 `logo_held(m)` 决定（平台修饰映射）；文本为控制码时折叠（`\0`→空格，0x01–0x1a→`a..z`）——Steer 现有实现已等价处理 ⌃C 等，按 opencode 表补齐差异即可。
- 编码：`ghostty_key_encoder_set_from_terminal()`（每事件前，跟随 kitty flags/模式）→ 填 `GhosttyKeyEvent`（action/key/effective mods/consumed mods/unshifted/utf8）→ `ghostty_key_encoder_encode`（>128B 走堆探底，现有实现保留）。
- **composing 守卫**：preedit 非空时按键标 `composing`，`sendKey` 边界拒收（不依赖库行为）；IME commit 文本走键盘/输入同一路径（不带 composing）。
- 鼠标：`MouseInput{x_px, y_px, kind: Press|Release|Move, button: None|Left|Right|Middle|WheelUp|WheelDown|WheelLeft|WheelRight, shift/ctrl/alt/cmd}` → `ghostty_mouse_encoder`（`set_from_terminal`、SGR/SGR-pixels 由终端模式决定）；wheel press+release 成对；mouse move 合并（`pending_mouse_move` 按 seq 取最新，对齐 opencode 16ms 限速）；focus 1004 上报保留（`activeFocus && window active` 双沿按值去重）。

## 2. 快捷键（Steer 现有 + 对齐补充）

保持 Steer 现有剪贴板拦截框架（`TerminalItem::matchClipboardShortcut` + `m_consumedShortcut` 对称吞 release）**并扩展**：

| 动作 | 键位（opencode keymap，按平台） | Steer 现状 → 处置 |
|---|---|---|
| Copy | mac `⌘C`；Win `Ctrl+Shift+C` / `⌘C`；Linux `Ctrl+Shift+C` / `⌘C` | 已等价（mac ⌘C；非 mac Ctrl+Shift+C + Shift+Insert）保留 |
| Paste | mac `⌘V`；Win `Ctrl+V`/`Ctrl+Shift+V`/`⌘V`；Linux `Ctrl+Shift+V`/`⌘V` | 已等价；保留 ⌘V 图片剪贴板→物理 ⌃V（超集） |
| Select All | `⌘A`（platform） | 已有 |
| Kill Line | `⌘Backspace` → 发 `Backspace` + cmd 给编码器 | **新增**（非 mac 不绑） |
| Find | `⌘/Ctrl+F`；alt screen 下 `Ctrl+Shift+F`；`⌘G`/`⇧⌘G` 步进；`Esc` 关 | **新增**（见 §4） |
| 键盘滚动 | `Shift+PageUp/PageDown/Home/End` | **新增** |
| 提示符跳转 | `Ctrl/⌘+Up/Down`（非 alt screen，需 OSC133 marks） | **新增** |
| 选区微调 | `Shift+方向键`（有选区时 `SelectionOp::Nudge`） | **新增** |
| `Shift+Enter` | kitty flags==0 时写 `\x1b\r` 并回底 | **新增** |
| F6 / Shift+F6 | 切 pane（Standard 模式；Ctrl+F6 给 shell） | 按 Steer 自身 pane 键位表评估（不盲搬；Steer 现有 F6 冲突性检查） |
| 应用快捷键冒泡 | opencode `bubble_to_app`：Standard = cmd 持有 或 (cmd/alt 且 takes_from_pane) 或 plugin 占用；Ctrl/Alt 交给应用 | Steer 用现成 `ShellStore.terminalInputFocused`/QML Shortcut 机制；TerminalItem 仅拦截上表；其余交给 Qt/QML 冒泡。冲突项（如 `⌘K`/`⌘W`）按 Steer 现有规则走，不照搬 opencode 的表 |
| Option as Meta | 设置项 `terminal.optionMeta` | **不搬**（D8）；保留 Steer 现状（Option 产字，无字 Option 作 Meta） |
| Leader key | opencode `terminal.leaderKey` 三模式 | **不搬**（D8） |

- 键盘滚动/Find/提示符跳转在 `alt_screen` 下的例外（Find 用 `Ctrl+Shift+F`；prompt jump 禁用；Opencode 的 `find_unshifted_allowed` 规则保留：非 alt screen 才让 `⌘F/Ctrl+F` 给 Find）。
- 所有“键盘/动作”最终调 `TerminalSession` 命令（`scroll/select/find/...`）；不直接写 PTY。
- `reset_view()`：发送任何输入（key/mouse interaction/paste）前：`select(Clear)` + `if !scrollbar.at_bottom → scroll(Bottom)`。

## 3. 鼠标 / 选区 / 滚轮 / 右键

### 3.1 指针与选区
- 左键 press：
  - 若终端 mouse tracking 开启且未按 **Shift** → 上报 mouse（`MouseInput`）；否则进入本地选区；
  - 现有 Steer gesture（press/drag/release + 400ms/1 格双/三击）保留：单击 cell / 双击 Word / 三击 Line（opencode 用 `SelectionOp::Word/Line`；Steer gesture 输出可映射为 SelectionOp 或直接 gesture 安装选择——保留现有灵巧实现即可，但**行为对齐**）。
- **Shift+click → `SelectionOp::Extend`**（新增；从原选区另一端延伸）；
- **Shift+方向键 → `SelectionOp::Nudge{dx,dy}`**（新增）；
- **拖选靠边自动滚动**（新增）：拖动时指针在网格上下边缘外持续滚动（timer 每 ~50ms 调 `scroll(Delta(±1))`，保持选区延伸），对齐 opencode `poll_edge_scroll`；
- 滚轮转发给 TUI 时清选区；点击/键入清选区（现有）；
- 复制的选区状态从 snapshot 反映（`cell.selected`）；`selected_text/selected_html` 用于剪贴板。

### 3.2 滚轮（`handle_wheel` 语义）
- 精确滚动累计：`step = ev.precise ? cell_h : cell_h*0.5`（min 4px），`accum += dy; lines = trunc(accum/step)`，余数留下次；
- **mouse tracking 且未按 Shift** → 发 `WheelUp/WheelDown` 按下+抬起（`MouseInput`，Press+Release 成对），并清选区；
- **Shift** 轻触：绕过 tracking → 本地滚动（旁路鼠标上报；`Shift+wheel` 在 TUI 中也滚本地）；
- **alt screen 且无 tracking**：不发滚动（无 scrollback），按 xterm alt-scroll `?1007` 语义发 `ArrowUp/ArrowDown`（`lines` 次，cap 50）；
- 其余 → `session.scroll(ScrollOp::Delta(-lines))`；
- 横向滚轮：tracking → wheel left/right（button 6/7）；无 tracking → 无动作（同 opencode）。

### 3.3 右键上下文菜单（`menu.rs`）
- 触发：右键 press 且（未开 mouse tracking 或按了 **Shift**）；否则路给程序（tracking 时）。
- 条目：Copy（有选区才 enabled）、Paste（读剪贴板→paste guard）、Select All、Separator、Find、Separator、Clear scrollback（**Quote 不搬**，D3/产品）。
- 实现：QML `StyledMenu` 弹出菜单（`Steer/TerminalSheet.qml` 的 `terminalContextMenu`，按 Steer 现有弹层风格；不用 Qt Widgets `QMenu`）；动作经 `TerminalItem::invokeContextMenuAction` 回调到 `TerminalItem`/`TerminalSession`；`Clear scrollback` → `session.clear_scrollback()`。
- `Clear scrollback` **没有**键盘绑定（opencode 仅菜单）。

## 4. 查找（Find，`find.rs` + core `find.rs`）

- 打开：`⌘/Ctrl+F`（alt screen 下 `Ctrl+Shift+F`）；若当前选区是**单行且 ≤200 字符** → 预填为查询（并立即 `find(query)`）。
- UI：面板右上角浮层（QML）：输入框（自动聚焦、全选/光标在末尾）、命中计数（`selected+1 / total`，无命中显示 0/0）、上一步/下一步按钮、关闭按钮；`Esc` 关闭；`Enter/⌘G` → 更旧匹配（older），`Shift+Enter/⇧⌘G` → 更新匹配（newer）；输入实时更新（每次变更 `session.find(query)`）；空查询 → 关闭搜索态。
- 渲染：高亮来自 `snapshot.find.hits`（非选中 accent 0.28 / 选中 0.5，见渲染 ref §5）。
- 行为：搜索覆盖 scrollback（ghostty search）；随输出更新（view VT 在 feed 时自动重算）；选中命中时自动滚动使命中可见（跨 viewport 滚动由 core 搜索步进/或 Ux 用 hit.row 滚动定位——与 opencode 一致：`FindView` 的 hits 在 viewport；搜索态在 VtCore 内维护并自动调整 viewport/scroll 位置）；关闭时 `find(null)` 清除状态与高亮。
- 键盘焦点：find bar 打开时键输入进 find 输入框（不是终端）；关闭后焦点回 `TerminalItem`；`Ctrl+F` 在 find bar 内不重复打开。

## 5. 粘贴保护（`paste.rs`）

输入：剪贴板文本（读入后判定）+ 当前 `snapshot.bracketed_paste` 状态。

| 粘贴内容 | bracketed paste 开 | 未开 |
|---|---|---|
| 单行（无换行） | 直接发 | 直接发 |
| 单行 + 行尾换行 | 直接发（程序看到 paste，不执行） | **去掉行尾换行**发送（等用户 Enter） |
| 多行 / 含控制字符（不含 ESC[201~） | 直接发（bracketed 保护） | **弹确认框**：预览前 8 行×120 字符；确认后**去掉最后一个换行**发送 |
| 含 `ESC[201~`（会提前结束 bracketed paste） | **必弹确认** | **必弹确认**（同样去掉尾换行？opencode：ask；sent with without_last_break） |

- 判定函数 `judge(text, bracketed)` 语义照 `paste.rs`：`one_line` / `one_line_with_break` / `multi_line` / `has_control` / `contains_paste_end`；`without_last_break()` 剥掉末尾单个 `\n`/`\r\n`。
- 确认框（QML overlay）：标题/说明（会运行这些命令？）+ 代码预览（8 行×120 字符，超出以省略号）+ 取消/粘贴两个按钮；`Esc` 取消；确认后粘贴（不带尾换行）。
- 发送走 `TerminalSession::paste(text)`（ghostty paste：bracketed paste 由 VT 层按当前模式处理；`allow_unsafe` 只应在我们已做 guard 判定后对 unbracketed 多行使用——实现上视图 paste 调 `ghostty_terminal_paste`，与 Steer 现有 `pasteText` 等价但改由 guard 前置）。
- 既有 Steer 保留：macOS ⌘V 图片-only 剪贴板 → 物理 ⌃V press+release；其它无文本剪贴板无动作。
- 右侧菜单 Paste 同走 guard（读 `QClipboard`，opencode 是异步 host read —— Qt 同步可接受）。

## 6. 链接（`links.rs` / `osc8.rs` / `browser-policy`）

### 6.1 识别（`line` 级，跨软换行）
- 光标 cell：若 `cell.flags & HYPERLINK` → OSC 8（`session.hyperlink_at(col,row)`）；可见文本 = 连续 HYPERLINK run 的 cell 文本（跳过 wide spacer tail，trim）。
- 否则（`cell_is_plain_stop` 排除不可点区域）：
  - 快路径：`row.ascii_1to1` 单行 → 直接取文本；
  - 一般：从 row 起按 `wrapped` 链拼接整逻辑行文本（≥2 行：拼接去尾填充空格），建立 char → (row,col) 映射；
  - token 取词（`token`/`is_token_stop`）：字母数字 + URL 字符集；
  - 若 token 内含 `http://`、`https://`、`file://` → `url_slice`（括号平衡保留，尾随标点 `. , ; : ! ? ) ] }` 等剥离，`www.` 不算？——照 opencode `url_slice` 实现）；
  - 否则尝试文件引用：`path:line:col`、`path:line`、`src\a.ts(12,5)`、`File "a.py", line 9`、`app.py:12`、裸 `src/a.rs`（`parse_file`/`file`/`looks_like_path`：含 `/` 或 `\` 或已知扩展名/存在性启发式，照 opencode）。
- `span(col,row)` 返回该链接的分段 runs（row, firstCol, colPastLast）用于画下划线（跨软换行每行一段）。

### 6.2 Hover
- 指针移动（含 mouse tracking 期间）：记录 `HoverLink{None, Plain{col,row}, Followable{col,row}}`；tracking 时同一移动仍并发上报给 PTY，不吞 TUI 鼠标事件：
  - `primary` = mac `⌘` / 其他 `Ctrl`；`alt` 按住清 hover；`shift` 只在 `is_url_at` 时给 Followable（Shift+点 URL）；
  - `Followable` 才会变 pointer 光标与触发点击；`Plain` 只画下划线（或仅 hover 高亮）。
- 缓存：`HoverSpanCache` 按软换行行身份（`first_row, row_count, cols, col, row` + 各行 `(id, content_hash)`）做 2-slot LRU；命中零分配/不整屏扫描（性能对齐）。
- 渲染：1px 下划线（颜色 = run 起始 cell fg，y = 行底−2）；**鼠标指针 `Qt::PointingHandCursor`**（`follows=true` 时），否则 `Qt::IBeamCursor`/默认。
- 离开/失焦/滚动/输出变化 → 重新计算（或清除）。`mouse_tracking` 开启（opencode 等全屏 TUI）时仍保留 hover 下划线：motion 照常上报，仅链接提示由本地面板绘制（否则 TUI 内 URL/OSC 8 完全失去悬停反馈；指针手型仍只在 `Followable` 即 primary/shift 时出现）。

### 6.3 点击打开（`follow()`）
- 修饰：`primary`（⌘/Ctrl）或 Shift（Shift 仅对 OSC8/URL，file 引用 Shift 不打开）。
- OSC 8：
  - 可见文本 vs URL → `browser_policy::osc8_needs_confirm(visible, url)`（目标与可见文本不一致，或非 web scheme 等）→ **确认框**（显示可见文本、真实 URL、域名；取消/打开）；`shift` 状态保留（确认后按原修饰打开）；
  - `is_http_with_credentials` → 走 web policy（不弹 OSC8 确认框？照 opencode：直接 `open_web_link`）；`is_raw_unc_href`（UNC/控制字符/编码路径）→ `open_link`（本地路径策略）；`file:` scheme → 需确认则确认，否则 `open_link`；其他 → 确认或 `open_web_link`。
- 纯文本 URL：`Target::Url`（非 `file://`）→ `open_web_link(shift)`；`file://` → `open_link`。
- 文件引用：解析为绝对路径：`shell_folder()`——起始目录 `TerminalCreate.cwd`（我们记 `started_in`）+ 终端当前 `pwd`（OSC 7，若 host 是本机；`shell_folder` 含 hostname 校验/`%` 解码/本地判断）；绝对路径直接用；`\` → `/`；格式 `abs` 或 `abs:line`；`open_link`。
- 打开策略（Steer host，实现 `TerminalHost` 层）：
  - `open_web_link(url, shift)`：C++ 校验后发 `TerminalItem::webLinkActivated(url, shift)` 给 QML 宿主策略（`shift` 原样保留）；当前默认经 `openWebLinkExternally(url)` 走系统默认浏览器（`QDesktopServices::openUrl`，`http/https` 白名单）；非 Shift 切内置 WebEngine sheet（`ShellStore.openBrowserWithUrl(url)`）的接入点已保留。
  - `open_link(href)`：本地文件 → `QDesktopServices::openUrl(QUrl::fromLocalFile)` 打开文件本体；`:line:col` 解析后剥离，宿主编辑器打开到行列的跨组件接口列为后续扩展（v1 明确回退系统默认打开）；非本地 scheme → 系统打开（经白名单校验）。
  - 安全：拒绝 `javascript:`/`data:` 等危险 scheme；OSC8 确认框是防伪必需（不能跳过）；带凭据 URL 按 policy；UNC 路径仅本地打开不做网络访问。
- 确认框 QML（与粘贴确认同套 overlay 样式）：`title="打开链接？"`，显示可见文本（如不同）+ 目标 URL + 域名（host）+ 取消/打开；`Esc` 取消；确认后执行 `open_*`。

## 7. 状态文案 / 提示（对齐可见部分）

- 启动/加载占位：保留 Steer 现有「终端启动中…」+ 狐獴（alpha 阶段已有）。
- 失败：保留 `startError` 占位（`TerminalService::ensure`/spawn 失败、authority Failed）。
- authority `Exited`：现有自然退出自动关 sheet 语义保持。
- opencode 的 `disconnected / connection failed / outdated` 文案**不适用**（同进程无网络 attach）；不需要做。

## 8. 明确不搬（D3 / D8）

- Tabs / workspace(active tab) / 窄屏 tab 栏 / 内联 tab 重命名 / touch keys / narrow 布局 / Quote into composer / observer UI / leader key / option-as-Meta 设置 / 终端字体字号设置页（subapp-framework §10.2 #8 既有定案；仅保留 `TerminalItem.fontSize` 属性）。
- `terminal.marks` 设置**建议保留**（manifest settings 的 string-set 正好支持，见 shell-integration ref §5）。

## 9. 测试点（与 build-test ref 呼应）

- 键映射纯函数 + encoder 行为矩阵（迁 `input_test`）：kitty/legacy/consumed mods/AltGr/Option/keypad/F13+/鼠标/焦点 1004；新增 Shift+click Extend、Shift+arrows Nudge、Shift+Enter、KillLine、Find 键位；
- 链接解析纯函数单元（各类 URL 括号/尾标点、文件引用格式、跨换行、CJK 邻接、非 ASCII、OSC8 可见文本提取）；OSC8 确认判定（needs_confirm）；`shell_folder` 解析；hover cache 命中；
- 粘贴判定 `judge` 真值表 + 预览截断 + 无尾换行；
- Find（core search/find_step 结果、FindView 字段、预填规则、alt screen 键位例外）；
- 右键菜单触发条件（tracking/Shift）；
- 滚轮/键盘滚动/alt screen 箭头/Shift 旁路（可用 fixture 会话 + 假鼠标事件测试）。