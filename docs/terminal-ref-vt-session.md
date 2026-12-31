# Terminal reference：视图层（GhosttyTerminal 1.4 / VtCore / TerminalSession）

> 对应 OpenCode `packages/desktop/crates/terminal`（9,492 行 Rust）。C++ 移植目标：同样的行为/常量/快照契约，语言 C++20，线程模型一致（每视图一个 worker）。
> 依赖：`libghostty-vt` **1.4.0**（对齐 OpenCode client `1.4.0@83fb956`；Steer 现为 1.0.2）。构建见 `terminal-ref-build-test.md`。

## 1. 模块与移植对照

| Rust（`crates/terminal/src/`） | C++（`src/backend/terminal/`） | 说明 |
|---|---|---|
| `lib.rs` 导出 | `Types.h` / `VtCore.h` | 公共类型与 API |
| `types.rs` | `Types.h` | 快照/命令类型；`RenderedCell` 保持 16B 紧凑（见 §3.4） |
| `theme.rs` | `Theme.{h,cpp}` | `Rgb`、`TerminalTheme{dark,fg,bg,cursor,selection_alpha,ansi_base[16]}`、256 色 ramp（`ghostty_color_palette_default`/`ghostty_color_parse` 同源） |
| `ghostty/mod.rs` + `ghostty/{callbacks,encode,refs,render,search}.rs` | `GhosttyTerminal.{h,cpp}` + `InputEncode` | RAII 句柄、回调、选项、key/mouse encoder 封装、search、render-state 迭代器 |
| `ffi.rs` / `ffi/{input,render}.rs` / `ffi_fns.rs` | `GhosttyFfi.{h,cpp}`（直接 include ghostty 头文件） | 1.4.0 C ABI（Steer 已有 vendored 头 + 部分接线，按 1.4.0 更新） |
| `core.rs` | `VtCore.{h,cpp}` | feed/resize/scroll/theme/select/find/encode/events/compress/hyperlink |
| `render_extract.rs` | `RenderExtract.{h,cpp}` | 增量抽取、RowId 行缓存、scratch 复用 |
| `selection.rs` / `find.rs` / `marks.rs` | `Selection/Find/Marks` | 见 §5 |
| `input.rs` + `ghostty/encode.rs` | `InputEncode` | `KeyInput/MouseInput` → 字节（§6） |
| `compress.rs` | `Compress.{h,cpp}` | 空闲 LZ4 增量压缩（§7） |
| `publish.rs` | `TerminalSession`（publish 段） | 快照 handoff / 压力合并（§4） |
| `pty.rs` / `pty_worker.rs` / `persistent_pty.rs` / `persistent_pty_web.rs` / `connection.rs` / `inbox.rs` | `session/TerminalSession.{h,cpp}` | 视图 worker 与状态机（§2/§4）；`*_web.rs` 不移植（不做 wasm） |
| `grapheme.rs` | `Grapheme.{h,cpp}` | 多码点字素簇表示（row.text 切片引用） |

不移植：`persist` 相关（D4）、`wasm32` 分支、`opencode_kit`（由进程内 authority 调用替代）。

## 2. GhosttyTerminal（1.4.0 封装）

### 2.1 构造与默认（对齐 Rust `OwnedTerminal::new/configure_defaults`）
- `ghostty_terminal_new(allocator=null, &term, cols>=1, rows>=1)`；RAII：`search` → `terminal` → `callback box` 的析构顺序（回调 userdata 在 terminal free 后才释放）。
- 注册回调（视图侧）：`OPT_USERDATA`、`OPT_WRITE_PTY`（**视图侧丢弃应答**，不写回 PTY；仅保留调试计数）、`OPT_BELL`、`OPT_TITLE_CHANGED`、`OPT_PWD_CHANGED`、`OPT_COLOR_SCHEME`（显式 false 拒绝应答）、`OPT_SIZE`、`OPT_RENDER_HOLD`。
  - ⚠️ 1.4.0 的 `OPT_DEVICE_ATTRIBUTES / OPT_XT_CHECKSUM_* / OPT_RESIZE_WINDOW` **不在视图侧设置**（属权威，见 authority ref §3.2）。
  - 视图侧超集：`OPT_CLIPBOARD_WRITE/READ`（Steer 现有 handler；读应答改走 `authority.replyToPty`）、`OPT_DESKTOP_NOTIFICATION`、`OPT_PROGRESS_REPORT`、`OPT_RESET`。
- 默认项：
  - 光标：`OPT_DEFAULT_CURSOR_STYLE = BAR`、`OPT_DEFAULT_CURSOR_BLINK = true`，并喂 `\x1b[0 q`（DECSCUSR 0）让初始屏幕立即取 Bar+blink；
  - 模式默认 + 当前：`CURSOR_BLINKING`、`GRAPHEME_CLUSTER`（mode 2027）；
  - `scrollback_max_bytes = scrollback_max_bytes(lines, cols, rows)`：行字节 `8 + 8*clamp(cols,80..240)` × `(lines + rows)` + 2 个标准页（`GHOSTTY_STD_PAGE_BYTES=392KiB`）余量；`lines==0 → 0`；`lines` 缺省 10000（`DEFAULT_SCROLLBACK_LINES`，native）。
- 主题：`applyThemeColors(fg,bg,cursor,palette[256])`（`OPT_COLOR_FOREGROUND/BACKGROUND/CURSOR/COLOR_PALETTE`）；视图 `OPT_COLOR_SCHEME` 回调显式返回 false，不产生颜色方案应答（`CSI ?996n` / OSC 10/11/12 由权威侧回写并应用宿主色板）。

### 2.2 VT 操作
- `feed(bytes)`：`ghostty_terminal_vt_write`；drain 控制字节（见 §4.3 背压）。
- `resize(cols, rows, cell_w_px, cell_h_px)`：`ghostty_terminal_resize`（reflow）；视图网格以 authority 的 canonical size 为准（`Resized` 事件触发）。
- `renderHold`：`OPT_RENDER_HOLD`（`?2026` 同步输出）；`RENDER_HOLD_TIMEOUT = 1s`（publish.rs 常量）超时释放出帧。
- `takePtyWrites()`（超集 read 类应答不进这里）→ 丢弃。
- `takeEvents()` → `VtEvent{Bell, TitleChanged, PwdChanged, RenderHold}`（`TitleChanged/PwdChanged`：标题/pwd 单一事实源在 authority `ProcessInfo`，视图事件可用于内部一致性/测试；UI 标题用 authority）。
- `compressIncremental()` / `compressionActivity()`（§7）。
- `modeEnabled(mode)`：mode 2048 等查询（`GHOSTTY_MODE_*`）。
- `hyperlinkAt(col,row)`（OSC 8 URI）；`search`（§5）。

### 2.3 1.4.0 需要重新核对的 API 差异（spike 清单）
- `ghostty_terminal_set` 选项名/结构体尺寸（`GhosttyTerminalOptions`? 1.0.2 vs 1.4.0 新增 `max_scrollback`、`OPT_RENDER_HOLD`、`ghostty_terminal_compress`、selection/search API、`OPT_DEVICE_ATTRIBUTES` 等）——以 vendored 1.4.0 头文件为准重写 `GhosttyFfi`。
- render-state API（`GhosttyRenderState`、row iterator、cell、style、colors、cursor、selection、scrollbar、hyperlink）按 1.4.0 头对齐（Steer 现有 render 抽取需改造以产出 opencode 同构快照）。
- key/mouse encoder API（`ghostty_key_encoder_*`、`ghostty_key_event_set_*`、`ghostty_mouse_encoder_*`）按 1.4.0 头核对（现 Steer 已有封装，新增 `set_from_terminal` 等）。
- `OPT_SELECTION` / selection gestures（Steer 现有 gesture 用法保留，但目标是 opencode 的 `SelectionOp` 语义，见 §5.1）。

## 3. 快照契约（Types.h）

### 3.1 `TerminalSnapshot`（与 Rust 逐字段一致）
```
cols, rows
screen_rows: vector<shared_ptr<TerminalRow>>
cursor: {col, row, shape: Bar|Block|Underline|HollowBlock, in_viewport, wide_tail, visible, blinking, password_input}
scrollbar: {total, offset, len, at_bottom}
fg, bg, cursor_color, selection_alpha
alt_screen, mouse_tracking, mouse_motion, mouse_sgr_pixels, bracketed_paste, focus_reporting, kitty_keyboard_flags
title, pwd            // 来自视图 VT 的状态（UI 以 authority 为准）
bell_count, written
find: optional<FindView{total, selected, hits: [{row,start,end,selected}]}>
marks: vector<pair<row, CommandMark{exit: optional<int>, ms: uint32}>>
```
- `written`：字节计数（视图用来区分滚动/选择/新写入）。
- `bell_count` 等只增。

### 3.2 `TerminalRow`
```
id: u128 (RowId)     content_hash: u64
wrapped: bool        ascii_1to1: bool（text 为 ASCII 且每个 cell 1:1 单字节）
cells: vector<RenderedCell>
bg_spans: vector<BgSpan{start_col,end_col,color: optional<Rgb>,selected: bool}>
text: string         // 多码点 grapheme 簇的 UTF-8 切片源；单字节/单字符内联
```
- `trimmedText()`；`pushCellText/cellString` 解析 grapheme；`estimated_bytes()`（缓存内存核算用）。

### 3.3 `RenderedCell`（保持 16B 等价格式，逻辑字段一致）
`grapheme`（内联/切片引用，编码进 16B）、`underline_color: optional<Rgb>`、`flags: u16`（`CellFlags`：HYPERLINK、WIDE_WIDE、WIDE_SPACER_HEAD/TAIL 等）、`fg: Rgb`、`width: u8`、`underline: UnderlineKind{None,Single,Double,Curly,Dotted,Dashed}`、`selected: bool`。
- 注意：不做 Rust `repr(Rust)` 直接内存映射；C++ 自己定义 `RenderedCell` 布局（16B），并在 FFI 无关的前提下由 `RenderExtract` 直接填充。

### 3.4 抽取（`RenderExtract`，对齐 `render_extract.rs`）
- 每次 `snapshot()`：`ghostty_render_state_update`（dirty 三态）+ 按需迭代 viewport 行 → 构建/复用行。
- 行缓存：`ROW_CACHE_CAP = 256`（滚入历史时缓存离屏行）、`ACTIVE_ROW_CACHE_CAP = 64`（贴底时保留刚滚出行的热缓存）；按 `RowId` 索引，`RowId` 稳定跨 scroll；`content_hash`（FNV 风格）用于 `TerminalRowCache` 命中；`evictRowCache` 与 idle 修剪（`memory.rs`/`retained.rs` 对应 C++ 版本：后台/隐藏时裁剪）。
- scratch 复用：cells 512 / bg 256 / text 4096 / grapheme_overflow 4096（保留容量，避免每帧分配）。
- `SnapshotDirty{Clean, Dirty}`：`Clean` 时仅 viewport 滚动可能移动行（缓存仍有效）；`Dirty` 时丢缓存重抽。
- 颜色解析：`resolve_style_color`（palette/rgb/none → `Rgb`）。
- 宽字符/字素：`Grapheme` 解析规则（宽 spacer head/tail、ZWJ、组合字符）；`ascii_1to1` 快速路径。
- 性能目标：行级增量（未变行共享 `shared_ptr<TerminalRow>`，`id+hash` 不变则复用）。

## 4. 会话 worker 与状态机（`session/TerminalSession`）

### 4.1 状态机（对齐 Rust `connection.rs`）
```
Connection = Restoring{desired: optional<Size>, held}          // 等 Attached；snapshot checkpoint 已画上屏
           | Replaying{controller, desired, held}              // Attached 后 replay 流到 ReplayComplete
           | Live{controller, pane}                            // Pane = Unsized(held) | Sized(size)
           | Exited{code}
           | Failed(Disconnected|Failed|Outdated)              // Outdated 仅协议版本不符（同进程可省）
事件：Attached{controller,role,size} | Resized{size,checkpoint} | ReplayComplete | ControllerChanged{ours}
     | Exited{code} | Input(bytes) | Interacted | SizeChanged(size after debounce) | Detached/Closed/Errored
效果：Resize{size,checkpoint,reset} | Send{size,input?} | RequestControl | Fail(failure)
```
- 关键规则（照 Rust transition）：
  - `Restoring` → `Attached`：若 `size` 存在 → `Resize{reset:false}`；进入 `Replaying`；**`Exited` 在 Restoring/Replaying 也接受**（修官方 bug）。
  - `Replaying|Live` 收到 `Resized{size,checkpoint}` → `Resize{reset:true}`（视图 reset VT 再喂 checkpoint）。checkpoint 是完整状态 VT（活动屏幕 + formatter extras：modes/palette/keyboard/screen.* + OSC 10/11/12 override；不含 scrollback 与瞬时 mode 2026），reset 后必须整段喂入，否则 TUI 的鼠标、focus、bracketed paste、alt screen、kitty flags 会丢。
  - `ReplayComplete`：`Replaying → Live`（若 `desired` 已定 → 立即 flush 尺寸/held 输入）。
  - `Live`：`Input` → `Send{size, input}`（`Held` 直到 `Pane` 有尺寸）；`Interacted` → 若 observer 请求控制（`controller_changed`），发 `control` 取控制；`ControllerChanged{ours}` 更新 controller 标志（非 controller 的输入不发送）。
  - `SizeChanged`：`Sizing::sampled/due` → **100ms trailing debounce**（`SIZE_DEBOUNCE`），首次定版立即应用（不走 debounce）；controller 才发送 `resize/control` 帧；observer 只记录不发送。
  - 失败映射：`SocketClosed→Disconnected`、`SocketErrored→Failed`、`4404/不存在→Exited{None}`（C++ 版：service 返回 NotFound → Exited）；失败后不再自动重连（重挂新 view 才重试——与 opencode 一致；单进程下隐藏/显示不重挂）。
- `Held{wants_control, input: vector<bytes>}`：未定尺寸前缓冲输入/取控制（上限见 Rust：`MAX_DEFERRED_INPUT_BYTES=64KiB`、`MAX_DEFERRED_INPUT_ITEMS=256`）。

### 4.2 命令（视图 API，对齐 Rust `TerminalSession`）
```cpp
// 创建：TerminalSession::spawnPersistent(TerminalService&, owner/sheetId, TerminalConfig, observer)
std::shared_ptr<const TerminalSnapshot> snapshot();  // 读走 → 允许 worker 发布下一张（见 §4.3）
std::shared_ptr<const TerminalSnapshot> peek();      // 不消费
uint64_t generation();  SessionStatus status();  bool revealed();  int64_t cursor_offset();
std::optional<std::string> selected_text(); selected_html();
std::vector<VtEvent> drain_events();
void write_bytes(span bytes); void send_key(KeyInput); void send_mouse(MouseInput);
void paste(std::string); void scroll(ScrollOp); void resize(cols, rows, cell_w_px, cell_h_px);
void select(SelectionOp); void interact(); void send_break();
void find(optional<string> needle); void find_step(bool older);
std::optional<string> hyperlink_at(col,row);
void clear_scrollback(); void set_theme(TerminalTheme); // 单进程内隐藏/显示不重挂，无 request_reattach 接口
```
- `TerminalConfig{cols, rows, cell_w_px, cell_h_px, scrollback_lines, theme}`；`SessionStatus{Connecting/Connected/Exited{code}/Failed{reason}}`。
- `scroll(ScrollOp{Delta(isize), Top, Bottom, Row(usize), Prompt(isize)})`；`SelectionOp{Range{start,end,rectangular}, Word(pt), Line(pt), All, Clear, Extend(pt), Nudge{dx,dy}}`；`GridPoint{Viewport{col,row}, Screen{col,row:u32}, Active{col,row}}`。
- `VtEvent{Bell, TitleChanged(string), PwdChanged(string), RenderHold(bool)}`。
- 另需（Steer 超集/UI 细节）：`clearSelection` 用 `SelectionOp::Clear`；`writeback reply` 调 `service.replyToPty(id, bytes)`（视图仅用于剪贴板读等）。

### 4.3 发布与 handoff（对齐 `publish.rs` / `pty.rs`）
- `Handoff`：`READ / UNREAD / WANTED` 三态原子；**worker 仅在 UI 读走上一张后才抽取下一张**（`snapshot()` 消费；`peek()` 不消费）；隐藏/不绘制时最多多抽一次，之后不再建行、不 wake UI。
- 读落后唤醒：`SHOWN_AGAIN = 50ms`：UI 长时间未读后再读，等新快照（`SHOW_WAIT = 16ms`）以避免首帧陈旧。
- 合并：`COALESCE_BUDGET = 2ms`、`COALESCE_MAX_BYTES = 256 KiB`（worker 先看命令再有界合并输出）；`DirtyKind{None, Output, Immediate}`（交互/结构变化立即发布；纯输出可合并）。
- 压力合并（`Publish`）：`PRESSURE_ENTER_US=18_000`、`PRESSURE_EXIT_US=12_000`、`MAX_ACTIVE_LAG_US=250_000`、合并窗口 `16..=33ms`（测得 UI 消费滞后才启用；不影响交互命令/输入即时处理）；`FOREGROUND_ECHO_WINDOW=150ms`（键入/鼠标/粘贴后优先立即发布回显）。
- `RenderHold`：`?2026` 同步输出 → 暂停出帧（但继续喂 VT/吸输出），超时 `RENDER_HOLD_TIMEOUT=1s`（或 `RenderHold(false)`）解除。
- `generation()`：每次新快照/状态变更递增（无锁读）；UI 用 `generation` 变化决定 `refresh()`。
- 线程写回：wake 回调只置位/投递事件（`QMetaObject::invokeMethod(..., Qt::QueuedConnection)` 或 `QCoreApplication::postEvent`）；**worker 不直接触碰 QObject/QQuickItem**。

### 4.4 事件与权限（title/pwd/bell）
- 标题/pwd 的 UI 事实源 = authority `ProcessInfo`（`TitleChanged/ForegroundProcessChanged` 事件 → service → TerminalSheet 写 handle）；视图 VT 的 `TitleChanged/PwdChanged` 仅用于测试/内部一致，不驱动 UI。checkpoint 的 `pwd` extra 只为视图内部一致：1.4.0 formatter 的 OSC 7 末尾带裸 NUL，视图解析器容忍、取回无 NUL。
- `Bell` 由视图 `OPT_BELL` → `VtEvent::Bell` → `TerminalSheet`（页签脉冲 + beep）。
- 进度 `OPT_PROGRESS_REPORT` / 通知 `OPT_DESKTOP_NOTIFICATION` / 剪贴板 `OPT_CLIPBOARD_*`：视图侧回调（现有 Steer handler 迁移到 `VtCore`/`TerminalSession`，不再挂在 `TerminalSession::Ghostty` 一体化实现里）。

### 4.5 不做 wasm
- `persistent_pty_web.rs`、`inbox.rs` 的 JS/Waker 分支、`rune_core::task`、`wasm_bindgen` 均不移植；用 `std::thread` + `std::mutex/condition_variable`（或现有 `SocketWait` 等价的 pipe/event wait）。

## 5. Selection / Find / Marks / Scrollback

### 5.1 Selection（对齐 `selection.rs` + Steer 现有）
- `SelectionOp` → `GhosttySelection`（`ghostty_terminal_select_*` / gesture API）：`Word` 边界 = opencode 标点表 + Steer CJK 友好表（合并保留超集）；`Line`/`Range`（rectangular）/`Extend`/`Nudge`/`All`/`Clear`。
- `selected_text()`：plain；`selected_html()`：带样式/颜色（复制富文本用）。
- 选中态反映在 snapshot：`cell.selected` + `bg_span.selected`（Selection 后标 `SnapshotDirty::Dirty`）。
- 记住：Steer 现有 gesture 代码（press/drag/release + 400ms/1 格双/三击）保留，但输出以 `SelectionOp` 语义统一（Shift+click→Extend、Shift+arrows→Nudge 由视图层调用 `select`）。

### 5.2 Find（对齐 `find.rs`）
- `VtCore::find(needle)`：`ghostty` search 创建/销毁（`SearchState`）；`find_step(older)` 选上/下一匹配；`FindView{total, selected, hits[{row,start,end,selected}]}` 进 snapshot（仅 viewport 内 hits 合并成 runs）；随输出更新（搜索状态跨 feed 保留）；视图 UI 见 qt-rendering/input-ui refs。

### 5.3 Marks（OSC 133，对齐 `marks.rs`）
- 视图 VT 喂字节时并行扫描 OSC 133（`ESC ] 133 ; <body> (BEL | ESC \)`，跨 chunk 边界的状态机）：`A` prompt / `C` 命令开始 / `D;<exit>` 命令结束；记录 `(row id, CommandMark{exit: Option<int>, ms: u32})`；耗时由 `C`→`D` 计算；按 RowId 保留（跨滚动跟随行）；裁剪到 `keep_rows`（内存核算 `estimated_bytes`）。`A` 的 `k=c`/`k=s`（续行/PS2）与有活动主 prompt 时的 `k=r` 右 prompt 不覆盖主 prompt 行，保证多行命令的命令标记仍挂在主 prompt 行。
- snapshot.marks 仅暴露 viewport 内 marks（`(row, mark)`）。
- 不做：权威侧 marks（权威只做 checkpoint/text；marks 属视图显示）。

### 5.4 滚回/压缩/内存
- `ScrollOp::Prompt(±1)`：按 marks 的 prompt 行跳转（opencode）。
- `clear_scrollback()`：清历史并标 dirty。
- **Compress（对齐 `compress.rs`）**：`IDLE_DELAY=3s`、`STEP_INTERVAL=20ms`、`MAX_STEPS_PER_PASS=1024`；`ghostty_terminal_compress(INCREMENTAL)`（LZ4 增量、释放冷页）；事件循环 `Tick{activity, cache_warm, now}` / `Decompressed{now}` / `Stepped{outcome, activity, now}`；`Compress::deadline()==None` 后 worker 内核态睡眠（无周期唤醒）。同时修剪 `row_cache`（idle）。
- 内存核算：`estimatedBytes()`（dirty 时更新共享计数用于压力/资源监控，可选）。

## 6. 持久化（D4：不做）

- 不移植 `features/terminal-surface/src/persist/*`（`plugin.terminal` 存储行、StoredPty/StoredWorkspace、2000 行 buffer 落盘、启动恢复）。
- 不移植 `idle_detach` 的「多 workspace/active tab」模型；如果以后要做隐藏视图卸载：简化形式 = sheet 隐藏超过 `IDLE_DETACH_SECS=90s` 时视图可 `detach` 释放 view worker/VT（authority 保留 terminal，`Resized/attach` 恢复时从 checkpoint+replay 重建）——**可选优化，默认不启用**（一 Sheet 一终端下收益有限；如启用，常量对齐 90s，去掉 `MAX_MOUNTED_BG_WORKSPACES=4` 的 workspace 概念）。
- 保留 `RestoreState{Buffered, cols, rows, scroll_y, cursor}` 仅用于**测试夹具**（录制 VT 字节流重放：`spawnStream` 等价物，见 build-test ref），不用于产品恢复。

## 7. 视图 worker 的启动顺序（落地步骤）

1. `TerminalService::ensure(owner)` 返回 terminal id + `ProcessInfo`（可能已存在）。
2. `TerminalSession` worker：`snapshot(id)` 取 `{info, checkpoint, cursor}` → 用 `TerminalConfig.info.size` 建 `VtCore`（theme、scrollback）→ `feed(checkpoint)`（若 `head != 0`）或 `attach(cursor=0)` 走整段 replay（`head==0`）。
3. `attach(offset, attachment_id, role=controller|observer, takeover)` → 处理 `Attached`（`Resize{reset:false}` 取 canonical size、`Replaying`）→ 收 replay/`ReplayComplete` → `Live`；按 `Sizing` 发送 `control/resize`（controller）；`Held` 输入 flush。
4. 之后 worker 循环：等命令/事件 → feed VT → dirty 标记 → 合并/发布（只在 UI 读走后）→ `wake`。
5. `Exited`/`Failed` → 状态更新 + `wake`；UI 更新占位/自动关闭逻辑。

（对照 Rust：`persistent_pty.rs::Worker::new/step/finish`、`connection.rs::transition`、`publish.rs`。）