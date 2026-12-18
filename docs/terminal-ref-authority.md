# Terminal reference：进程内权威层（TerminalAuthority + TerminalService）

> 等价物：`packages/process-daemon`（`opencode-pty`）+ `packages/server/src/handlers/persistent-pty.ts` + `packages/core/src/persistent-pty` 的**语义**，进程内 C++ 实现，无 IPC/HTTP/WS/ticket/CORS/handoff/Pipe 模式。
> 关键原则（D2）：**权威 VT 是唯一「终端状态」事实源**：canonical size、查询应答、checkpoint、text/rows、exit/title/foreground；视图只渲染与输入。

## 1. 实体与数据模型

```
TerminalId = uint64_t（单调递增）
ProcessInfo {
  id, pid, command, args, cwd, group_id(=sheetId), title, user_title?,
  status: Running | Exited{exit_code, signal, exited_at} | Failed{message},
  size: {cols, rows},
  output: {head: u64, tail: u64},      // replay 窗口偏移（head==0 表示从最初开始全量可重放）
  foreground: Option<String>,           // 前台进程名（title 合成/进度复位用；Windows 可能恒无）
  started_at, exited_at?
}
Attachment { id, terminal, role: Controller|Observer, generation, subscriber queue }
```

## 2. API（C++，进程内直调；语义 = daemon `Request/Response` + server WS 帧）

### 2.1 生命周期 / 管理（`TerminalService` 面向 UI/未来 harness）
```cpp
TerminalId create(TerminalCreate{
  owner /* sheetId */, cols, rows,
  command /* 缺省用户 shell */, args, cwd, env, title,
  cell_w_px, cell_h_px      // 给 XTWINOPS/像素查询用（缺省 8×18；controller resize 时更新）
});
bool remove(TerminalId, graceMs);   // 幂等；终止 PTY 并释放
std::vector<ProcessInfo> list();    // 可选按 owner 过滤
std::optional<ProcessInfo> get(TerminalId);
void rename(TerminalId, std::optional<std::string> title);  // None = 交给 OSC 标题
std::optional<Snapshot> snapshot(TerminalId);   // {info, text, checkpoint, cursor_x, cursor_y}
std::vector<std::string> readRows(TerminalId, std::optional<uint16_t> rows);
void shutdown();                    // 应用退出兜底：全部 remove(grace=0)
```

### 2.2 附件（视图 / observer；`TerminalAuthority` 内部）
```cpp
struct AttachResult {
  ProcessInfo info; Role role; uint64_t generation;
  struct Replay { uint64_t requested_offset, available_offset, end_offset; bool truncated; std::vector<uint8_t> bytes; } replay;
  uint64_t generation; Role role;
};
AttachResult attach(TerminalId, uint64_t offset, std::string attachment_id, Role, bool takeover); // 无 cursor 参数：游标由 checkpoint/snapshot 提供，重放只按 offset
void detach(TerminalId, std::string attachment_id);
```
事件（每个附件一个队列；投递顺序与偏移单调）：
- `Output{ start, end, bytes }`（二进制输出；replay 与实时都走此；批 8 KiB / 延迟 1 ms 合并）
- `Resized{ cols, rows, generation, checkpoint }`（canonical size 变化或 controller resize；checkpoint 是新的 VT 快照字节）
- `Attached{ info, role, generation, replay{requested,available,end,truncated}, replay_bytes }`（attach 立即投递，随后 replay 完成后 `ReplayComplete{end_offset}`）
- `ReplayComplete{ end_offset }`
- `ControllerChanged{ attachment_id? , generation }`（takeover / controller detach）
- `Exited{ exit_code?, final_offset, exited_at }`
- `TitleChanged{ title }`、`ForegroundProcessChanged{ process? }`

### 2.3 输入 / 控制 / 回复
```cpp
void input(TerminalId, attachment_id, cols, rows, bytes);  // 仅 controller（带帧尺寸）
void control(TerminalId, attachment_id, cols, rows);       // 仅 controller：声明尺寸（无输入）
void resizeFor(TerminalId, attachment_id, cols, rows);     // 仅 controller：daemon-side resize（视图侧 100ms debounce 后调用）
void replyToPty(TerminalId, attachment_id, bytes);         // Steer 超集：视图显式写回（剪贴板读等）；仅 controller
```

## 3. 语义与不变量

### 3.1 attach / replay / checkpoint
- `replay` 缓冲区 **2 MiB**（`REPLAY_CAPACITY`），`head` = 被丢弃字节数（0=全部保留），`tail` = 当前末尾偏移。
- `attach(offset)` 从 `offset` 重放（服务端夹到 `[head, tail]`，`truncated` 标记）。
- **checkpoint** = 权威 VT 的完整状态序列化（`GhosttyTerminal::formatVt`）：`VT format` 的**活动屏幕**（仅当前活动屏幕，**不含 scrollback 历史**，历史靠 replay 补）+ formatter extras（`modes` 全部非默认 DEC/ANSI 模式：alt screen、鼠标跟踪、focus 上报、bracketed paste 等；`palette` OSC 4 索引色板；`keyboard`/`kitty_keyboard` 键盘 flags；`scrolling_region`/`tabstops`/`pwd`；`screen` 光标/样式/hyperlink/protection/charsets）+ 与默认色不同的 OSC 10/11/12 有效前景/背景/光标 override；`snapshot()` 返回 `{info, text(plain), checkpoint, cursor_x/cursor_y}`；client 侧逻辑：`head == 0` 时视图优先整段 replay（opencode `replays_all`），否则从 checkpoint 恢复再从 `offset` 重放。视图侧 `reset + feed checkpoint` 后才等价于权威 VT 状态（缺 modes 会在 resize 后静默丢 TUI 鼠标交互，`terminal_core_test` 回归锚）。
- `Resized` 携带新的 checkpoint：视图需 **reset 自己的 VT 再喂 checkpoint**，再继续 replay/live（opencode `Effect::Resize{reset:true}`）。上游 1.4.0 的 `extra.pwd` 会把 OSC 7 序列化为 `ESC]7;<uri><NUL>ESC\`（URI 与 ST 之间夹一个裸 NUL）；视图解析器容忍、取回 `pwd()` 无 NUL，cwd 的 UI 事实源仍是 authority `ProcessInfo`/`PwdChanged`（§3.2）。
- 角色：`controller` 唯一（takeover 时旧 controller 收到 `ControllerChanged{ours:false}`）；`observer` 可多个、只读；无 controller 时视图可 `Interact`（点击/输入）取控制（对应 opencode `Event::Interacted` → 以 pane 尺寸发 control）。
- **canonical size**：由 controller 的尺寸上报/输入帧决定并写回 PTY（`ioctl(TIOCSWINSZ)/ResizePseudoConsole`）；服务端不采纳 observer 尺寸；`ProcessInfo.size` 即 canonical；视图网格以 `Attached.info.size` / `Resized` 为准（不看自己 pane 尺寸，只把 pane 尺寸报给 authority）。
- `generation`：每次 canonical 状态变化（size/title/role/exited 等可观察状态）递增，用于视图/读取方去重。

### 3.2 权威 VT（headless）职责
- 每个终端一个 `GhosttyTerminal`（libghostty-vt **1.4.0**）：只做 `vt_write`、`resize`、formatter 输出；**不抽取 render snapshot**（不需要行缓存/渲染状态）。
- **应答终端查询**（`OPT_WRITE_PTY` 回调 → 写回 PTY）：
  - `OPT_DEVICE_ATTRIBUTES`：VT520（conformance 65 + feature 22，device_type 64）；
  - `OPT_SIZE`：XTWINOPS CSI 14/16/18/19 t + mode 2048 应答，读 authoritative 网格与 `cell_w_px/cell_h_px`；
  - `OPT_XT_CHECKSUM_REPORT`（默认关，与 xterm 默认一致）+ `OPT_XT_CHECKSUM_EXTENSION = 23`；
  - `OPT_RESIZE_WINDOW`（CSI 8t / DECSET_DECCOLM）：回调**只暂存**，喂食块结束后应用：更新 canonical size → PTY resize → 向附件发 `Resized`(+checkpoint)；
  - `OPT_PWD`/`OPT_TITLE`/`OPT_BELL` 等：权威 VT 用于 `title/pwd` 状态（`TitleChanged`/`Info`），bell 不在权威侧发（视图侧 `OPT_BELL` 处理）。
  - `OPT_COLOR_SCHEME` 与默认色板：权威侧接入 `OPT_COLOR_SCHEME` 并应用宿主主题色（`OPT_COLOR_*`），负责 `CSI ?996n`、OSC 10/11/12 应答及 mode 2031 方案更新。
  - `OPT_CLIPBOARD_*`、`OPT_DESKTOP_NOTIFICATION`、`OPT_PROGRESS_REPORT`：**不接**（属视图超集，见主文档 §6）。
- 关键细节：feed 是**块序**语义：`vt_write` 逐块；`OPT_RESIZE_WINDOW` 的暂存值在块末应用，避免 `vt_write` 未文档化的重入（沿用 Steer 现有注释/做法）。权威 VT resize 后自己的 render/report 状态与 PTY 尺寸同步（`ghostty_terminal_resize`）。
- 主题与调色板随宿主主题同步：`TerminalCreate.theme` 初始化权威 VT，`TerminalAuthority::setTheme` 更新默认前景/背景/光标/256 色板（`OPT_COLOR_*`）并应答 `OSC 10/11/12`、`CSI ?996n`；应用开启 mode 2031 时立即首报当前方案，之后仅在明暗方案翻转时补发 `CSI ?997;{1,2}n`（同方案幂等同步不重复报告）。视图侧 `colorScheme`/DA 回调显式返回 false 且通用 write_pty 应答丢弃，权威 VT 是颜色查询应答的唯一事实源。

### 3.3 PTY 与进程
- 直接复用现有 `Pty`（`PtyPosix`/`PtyConPty`）与现有启动前准备：登录 shell env（`LoginShellEnv`）、`TermProfile`（`xterm-ghostty`+terminfo 自装回退、`TERM_PROGRAM=ghostty`、`COLORTERM=truecolor`）、`IUTF8`/`VERASE`、winsize 首开归零修复、ConPTY 销毁五步、Job Object、SIGHUP + kill(-pgid) 兜底。
- **不再有本地 PTY 直连路径**：`TerminalSession` 不持有 `Pty`，只与 authority 通信。
- 进程树：沿用现有平台策略；`tmux` server 这类 setsid/daemon 化孙进程刻意不杀（见主文档 §3.4）。
- 进程信息速查：`pid` 通过 `Pty` 现有接口获取（自检/`metrics` 用）。

### 3.4 批处理与背压（对齐 daemon `service.rs`）
- 输出批：`OUTPUT_BATCH_BYTES = 8 KiB`，`OUTPUT_BATCH_DELAY = 1 ms`（聚合一读/多读后一次性投递给订阅者）。
- 队列上限：actor 命令队列 128、writer 队列 128、订阅者队列 1024（背压：满时合并/丢弃可合并的输出？—— daemon 语义：输出事件带 offset，慢消费者可以靠 replay 追；队列满时以**合并 offset** 发送/或切断该附件？实现取「保留最新 offset 区间」策略并在 reference 测试：慢 observer 不拖慢 controller/PTY）。
- 输入上限：单次输入 1 MiB（`MAX_INPUT_BYTES`）；`read_rows` 回复上限 1 MiB（`MAX_ROWS_BYTES`）。
- 默认网格：`100×30`（`DEFAULT_COLS/ROWS`，仅缺省；实际由创建/首次 control 决定）。

### 3.5 退出
- PTY 退出：flush 输出（final offset）、写 `Exited` 给所有附件；**保留 `ProcessInfo` 与 VT/replay 直到 `remove()`**（视图可能还在看最后画面；opencode daemon 同样保留 exited 状态供读取）。退出后的 `input/control` 忽略；`Resized` 不再发生。
- `remove()`：终止 PTY（若未退出）→ 等退出宽限（复用现有 terminate 逻辑）→ 释放 actor/VT/replay/附件（发关闭/结束事件给附件）→ service 删除表项。幂等。
- 失败（spawn 失败等）：`status = Failed{message}`；`attach` 也可返回 failed 状态（视图显示 Steer 现有失败占位）。

## 4. 线程模型与锁

- 每终端 **一个 actor 线程**：串行处理命令 + PTY 读事件 + VT feed + replay 追加 + 订阅者分发 + checkpoint 生成 + 查询回调（回调写字节 → PTY 写队列）。所有可变状态（vt、replay、attachments、info）只在该线程碰。
- 外部调用（service/view 线程）经线程安全队列投递命令；需要返回值（`snapshot`/`readRows`/`attach`）用 future/condition_variable 等 actor 应答（或 `attach` 由 actor 返回结果后同步回调用方）。
- 订阅者事件队列：每附件一个有界队列 + 唤醒（`std::condition_variable` 或 eventfd/socketpair；Windows 用 event/pipe）。视图 worker 阻塞等（不轮询）。
- 退出/销毁顺序：先停外部引用（UI 断开、service remove 标记）→ actor 退出（关闭队列）→ join → 释放。Debug 断言线程归属（同 Steer `rebuildFrame` 的入口断言风格）。
- 共享只读查询（`list()`/`get()`）：service 侧维护一份受 mutex 保护的 `ProcessInfo` 快照镜像（由 actor 更新），避免跨线程阻塞等待；`snapshot/readRows` 走 actor 队列。

## 5. 未来 harness / observer（D6）接口预留

- `create()` 的 `command/args/env` 字段即 opencode `PersistentPty.CreateInput` 的 `command/args/env`：harness 可创建运行指定命令的 terminal（而非用户 shell）。
- `attach(..., role=Observer)` + `snapshot/read_rows` 供只读观看/读取；controller 仍是 harness 或 UI（`takeover` 语义可让用户接管）。
- 不暴露给 Bun harness 的桥本期不做；但 **API 签名与线程安全不假设调用方是 UI**（可供未来 C++ 或经宿主 capability 暴露）。
- 无需 UI 入口；不新增 Sheet kind。

## 6. 与 Rust 实现的对照（移植时逐项核对）

| OpenCode | C++ |
|---|---|
| `process-daemon/protocol.rs` `Request/Response`（CreatePty/Get/List/Snapshot/ReadRows/Rename/Replay/Subscribe/Input/Control/Resize/Terminate/Shutdown） | 本文 §2 的 C++ 方法/事件 |
| `process-daemon/client.rs` `RemoteSnapshot{terminal,text,checkpoint,cursor_x,cursor_y}` / `RemoteReplay` / `TerminalSubscription` | `Snapshot` / `Replay` / `Attachment` |
| `process-daemon/service.rs`：actor/队列/批（8KB/1ms）、`REPLAY_CAPACITY=2MiB`、`OUTPUT_BATCH_*`、`MAX_INPUT_BYTES`、`MAX_ROWS_BYTES`、`DEFAULT_COLS/ROWS`、`ProcessMode::Pty|Pipe` | 保留（除 Pipe） |
| daemon `ghostty/{mod,ffi,effects}.rs`：只设 userdata/write_pty/title_changed/selection 等最小回调；formatter plain/VT；checkpoint | 权威 `GhosttyTerminal`：见 §3.2（接入 Steer 超集查询回调） |
| `server/src/handlers/persistent-pty.ts`：attach WS 帧（`attached/resized/replay_complete/controller_changed/exited`）、`4404`、ticket、observer、takeover、`input_protocol=1` 二进制帧 `[type u8][cols u16 BE][rows u16 BE][data]` | 用直调 API/结构体替代传输；语义保留（**不需要 ticket/CORS/keepalive**——同进程） |
| `core/src/persistent-pty/index.ts`：session↔pty、attachment 生命周期、`replay.requestedOffset/availableOffset/endOffset/truncated` | `TerminalService` 的 owner↔terminal + `AttachResult.replay` |

定义常量（可写进 `TerminalAuthority.h` 便于测试断言）：`kReplayCapacity = 2*1024*1024`、`kOutputBatchBytes = 8*1024`、`kOutputBatchDelay = 1ms`、`kMaxInputBytes = 1*1024*1024`、`kMaxRowsBytes = 1*1024*1024`、`kDefaultCols=100`、`kDefaultRows=30`、`kDefaultCellPx={8,18}`。