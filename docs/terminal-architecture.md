# 集成终端架构（Terminal Sheet）

## 1. 一句话

集成终端 = 自持薄 PTY 层（clean-room）+ libghostty-vt（VT 仿真）+ Qt Quick 公共 Scene Graph 自定义材质 GPU 渲染（QSGGeometryNode + QSGMaterial，无私有依赖），三层解耦、三线程分工；以 kind `terminal` 注册进 SheetRegistry（qml 承载、restore never、termination graceful），复用 SheetHost 常驻、属性上报与终止契约，不另起炉灶。

## 2. 选型结论

| 层 | 选型 | 判定 | 依据 |
|---|---|---|---|
| PTY | 自持薄抽象（POSIX + ConPTY） | ✅ | Qt 生态无社区认可的在维护库：ptyqt MIT 但 2022-04 停更、52 star、vcpkg port 依赖 **qt5-base**、WinPty 优先【源码】vcpkg.json；其余候选 0 star 或 GPL-3.0-only（红线）。主流终端均自持 PTY 层【先例】 |
| VT 仿真 | libghostty-vt 1.0.x | ✅ | MIT；独立 semver + SONAME + ABI golden CI；render-state API 专为「自带渲染器」设计；预编译只覆盖 Apple/Windows/wasm——Linux 从签名源码 tarball 规范构建后 vendored（见 §5.3 与 third_party/ghostty-vt/README.md）【文档】PACKAGING-LIBGHOSTTY.md |
| 渲染 | QQuickItem + 自定义 QSGMaterial/QSGGeometryNode | ✅ | Qt 6 公共 Scene Graph API（全程无私有模块依赖），Metal/D3D11/Vulkan/GL 一套代码；GUI 线程建帧、渲染线程消费的同形契约经 updatePaintNode（GUI 阻塞期）保持【文档】Qt docs |
| PTY 备选 | ptyqt / qtermwidget / vnm_terminal | ❌ | 停更且 Qt5 / GPL / GPL-3.0-only |
| 渲染备选 | QSGRenderNode 裸用 / QQuickFramebufferObject | ❌ | 前者无公共稳定契约；后者绑死 OpenGL |
| Unix 启动 | forkpty / fork+posix_openpt | ❌ | 多线程 fork 锁继承风险；posix_openpt 换名不换 fork，不解决问题（§4.2） |

libghostty-vt 内置第三方：simdutf（Apache-2.0 OR MIT）、Highway（Apache-2.0 OR BSD-3-Clause），均宽松许可；上游 `deps/libghostty-vt-third-party.json` 逐条列 SPDX，合规审计现成【文档】。分发随附 LICENSE 文本。

## 3. 分层与仓库布局

```mermaid
flowchart TB
    subgraph GUI["GUI 线程"]
        Sheet["TerminalSheet.qml<br/>（body，SheetHost 常驻）"]
        Item["TerminalItem : QQuickItem<br/>（QML_ELEMENT，ItemHasContents）"]
        Session["TerminalSession<br/>vt 仿真 + IO 编排 + OSC 标题"]
        Atlas["GlyphAtlas<br/>shaping + 光栅化"]
    end
    subgraph RT["渲染线程"]
        Renderer["TerminalRenderer<br/>实例化管线，1~2 次 draw"]
    end
    subgraph IO["每 PTY 一个读线程"]
        Reader["阻塞 read(master / pipe)"]
    end
    Pty["Pty（POSIX / ConPTY）"]
    VT["libghostty-vt（C 库）"]
    Shell["shell / TUI 子进程"]

    Sheet --> Item
    Item -->|"synchronize(): 快照 + atlas 增量"| Renderer
    Session --> VT
    Session --> Pty
    Pty --> Shell
    Shell -->|字节流| Reader
    Reader -->|"queued invokeMethod"| Session
    Session -->|"帧节拍 render_state_update"| Item
    Atlas --> Item
```

```
src/backend/terminal/
    Pty.h / Pty.cpp             平台无关接口（QObject，信号驱动）
    PtyPosix.cpp                macOS / Linux：posix_spawn
    PtyConPty.cpp               Windows 11：ConPTY + Job Object
    TerminalSession.h/.cpp      vt 接线、IO 编排、OSC 标题、终止裁决
    TerminalItem.h/.cpp         QQuickItem 子类（QML_ELEMENT，ItemHasContents）
    TerminalRenderer.h/.cpp     TerminalFrameNode：QSGGeometryNode×2 + 自定义 QSGMaterial
    GlyphAtlas.h/.cpp           shaping + 光栅化 + atlas 纹理管理
Steer/TerminalSheet.qml         body：TerminalItem + handle/lifecycle 接线
third_party/ghostty-vt/         vendored 安装树（按平台），find_package(ghostty-vt)
```

依赖方向单向：TerminalSheet → TerminalItem → TerminalSession → Pty；渲染器只消费快照，不反向调用仿真。终端是渲染/运行时子系统，归 `src/backend/terminal/` 子目录，仍在「业务逻辑在 C++」约定伞下。

## 4. PTY 层（clean-room，依据 POSIX man pages 与 Microsoft ConPTY 文档）

### 4.1 接口

`Pty : QObject`，每终端一个实例：

| 成员 | 语义 |
|---|---|
| `start(shellPath, cwd, env, cols, rows)` | 铸 PTY + 起子进程；`started()` / `failed(reason)` |
| `write(QByteArray)` | 用户输入 → master / 输入管道 |
| `resize(cols, rows)` | 仅整数格子变化时调用（§4.6） |
| `terminate(graceMs)` | 按 §4.4 顺序销毁；`exited(code)` 信号收尾 |
| `readyRead(QByteArray)` | 读线程经队列投递的输出字节 |

env 注入复用登录 shell 环境解析（Dock 启动也能拿到用户 PATH）。解析机制收敛在共享 helper `LoginShellEnv`（src/backend/LoginShellEnv.h/.cpp），PiSessionLink 与 TerminalSession 消费同一份，不另写一套；探针按登录 shell 路径进程内缓存 + 应用启动预热，首个终端起跑时多半已就绪；`env` 与 `args` 都为空（真实终端场景）才异步探针（并等待 TermProfile 的 TERM/terminfo 探针，§4.7），显式传 env / args 的脚手架与测试保持同步启动。

### 4.2 Unix：posix_spawn，彻底绕开 fork

**多线程 fork 的锁继承是真坑**：子进程只继承调用线程，其他线程持有的 malloc/Qt/dyld 锁永久锁死；fork↔exec 之间只允许 async-signal-safe 调用【文档】POSIX。但 `forkpty` = openpty + fork + login_tty，换成 `posix_openpt + grantpt + unlockpt + ptsname` **仍然要 fork**——风险来自 fork 本身，与打开 PTY 的 API 正交。正解是 `posix_spawn`：glibc 走 `clone(CLONE_VM|CLONE_VFORK)`、macOS 内核辅助，不在调用者地址空间复制线程状态【文档】。

配方（父进程内完成全部准备，子进程路径由 spawn 辅助执行）：

```c
int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
grantpt(master); unlockpt(master);
const char *slave_name = ptsname(master);

// 临时打开 slave 设 termios / winsize（O_NOCTTY：父进程不抢控制终端）
int slave = open(slave_name, O_RDWR | O_NOCTTY);
struct termios tio; tcgetattr(slave, &tio);
tio.c_iflag |= IUTF8;                 // 退格按 UTF-8 字素边界擦除
tio.c_cc[VERASE] = 0x7f;              // 现代终端发 DEL，不是 0x08
tcsetattr(slave, TCSANOW, &tio);
struct winsize ws = { rows, cols, 0, 0 };
ioctl(slave, TIOCSWINSZ, &ws);
close(slave);

posix_spawn_file_actions_t fa; posix_spawn_file_actions_init(&fa);
// 关键：让子进程自己 open slave（不带 O_NOCTTY）——会话首进程 open tty
// 时自动获得控制终端。父进程先 open 再 dup2 传 fd 不会触发获取（Linux）。
posix_spawn_file_actions_addopen(&fa, 0, slave_name, O_RDWR, 0);
posix_spawn_file_actions_adddup2(&fa, 0, 1);
posix_spawn_file_actions_adddup2(&fa, 0, 2);

posix_spawnattr_t attr; posix_spawnattr_init(&attr);
sigset_t all; sigfillset(&all);
posix_spawnattr_setsigdefault(&attr, &all);   // SIGPIPE/SIGINT 等恢复默认
sigset_t empty; sigemptyset(&empty);
posix_spawnattr_setsigmask(&attr, &empty);    // 解除 Qt 可能阻塞的信号
posix_spawnattr_setflags(&attr,
    POSIX_SPAWN_SETSIGDEF | POSIX_SPAWN_SETSIGMASK | POSIX_SPAWN_SETSID);

posix_spawn(&pid, shell_path, &fa, &attr, argv, envp);
```

- `POSIX_SPAWN_SETSID`：macOS SDK `sys/spawn.h` 有（0x0400）【实测】；glibc ≥ 2.29 有【文档】。setsid 在 file actions 之前生效，addopen 时子进程已是会话首进程。
- **macOS ctty 自动获取已实测**：spike 用上述配方起 `/bin/sh`，`ps -o pid,tty,stat` 显示 `ttysNNN` + `Rs+`（`+` = 控制终端前台进程组）；向 master 写 `\x03`，子进程被 SIGINT 终止——ctty 绑定与信号路径全通【实测】。xnu 与 Linux 一样对会话首进程的 open 自动分配 ctty，**不需要**显式 `TIOCSCTTY`，更不需要 helper binary；fork+setsid+TIOCSCTTY 仅作对照验证，不是 macOS 必需分支。PR2 补 Linux 实机与交互式 Ctrl+Z / vim 挂起恢复验证。
- `IUTF8`：macOS SDK 确认存在（`0x00004000 /* maintain state for UTF-8 VERASE */`）【实测】，Linux 同有【文档】。
- argv/envp 全部在父进程构建完毕再 spawn；spawn 后父进程只持 master。
- 读线程阻塞 `read(master)`；master 关闭后读到 EOF/EIO 即退出。

### 4.3 Windows 11：ConPTY

```
CreatePipe(&in_read, &in_write)      // 应用写 → ConPTY 读
CreatePipe(&out_read, &out_write)    // ConPTY 写 → 应用读
CreatePseudoConsole({cols, rows}, in_read, out_write, 0, &hPC)
CloseHandle(in_read)                 // ConPTY 已复制持有；out_write 应用副本留到销毁③
STARTUPINFOEX + InitializeProcThreadAttributeList(1)
UpdateProcThreadAttribute(PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE, hPC)
CreateProcessW(..., EXTENDED_STARTUPINFO_PRESENT | CREATE_SUSPENDED, ..., &si, &pi)
AssignProcessToJobObject(pi.hProcess, job)   // 先绑 job 再 resume，防孙进程抢跑逃逸
ResumeThread(pi.hThread)
```

- **句柄所有权模型（与 §4.4 自洽）**：`CreatePseudoConsole` 复制持有 in_read/out_write。应用侧 in_read 启动即关；**out_write 的应用副本刻意保留到销毁第③步**才关——这样 `ClosePseudoConsole`（关 ConPTY 内部副本）后读端仍不见 EOF，直到第③步关掉应用副本才触发 `ERROR_BROKEN_PIPE`。另一种 equally-valid 模型是启动即关 out_write 副本（MS EchoCon 示例做法），则销毁无需第③步；本方案取前者，§4.3 与 §4.4 必须配套，不可混用。
- `CREATE_SUSPENDED` 下先绑 Job Object 再 `ResumeThread`：防子进程抢在绑定前派生逃逸的孙进程。
- 只走 ConPTY，不引入 WinPty（遗留方案，要随包分发 winpty.dll + agent）。
- 子进程绑 **Job Object**（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`）：终端关闭连带清理孙进程（构建脚本、dev server）。子进程自身要用 job 时依赖 Win8+ 嵌套 job 或 `SILENT_BREAKAWAY_OK`【文档】。
- 读线程阻塞 `ReadFile(out_read)`，`ERROR_BROKEN_PIPE` 即退出。匿名管道不做 OVERLAPPED/IOCP——ConPTY 官方示例与 Windows Terminal 都走专用阻塞读线程【先例】。

### 4.4 销毁顺序（防死锁，两平台各一套）

**ConPTY**：`ClosePseudoConsole` 阻塞等输出管道 drain，顺序写反主线程卡死【先例】：

1. `CloseHandle(in_write)` —— 关**应用持有的写端**，子进程输入侧见 EOF；
2. `ClosePseudoConsole(hPC)` —— 内部副本关闭，等 drain 返回；
3. `CloseHandle(out_write)` —— **应用自己的写端副本必须显式关**，否则读端永远等不到 EOF（ClosePseudoConsole 不替你关）；
4. 读线程见 `ERROR_BROKEN_PIPE` 退出 → 宽限内等进程退出，到点 `TerminateProcess`；
5. `CloseHandle(hProcess/hThread)` → `DeleteProcThreadAttributeList` → `CloseHandle(job)`（触发杀树）。

**Unix**：

1. `kill(pid, SIGHUP)`（会话首进程）；
2. 读线程 drain master 至 EOF/EIO；
3. 宽限内 `waitpid`；到点未退 → `kill(-pid, SIGTERM)`，再宽限 → `SIGKILL`（setsid 后子进程自成进程组，-pid 覆盖孙进程）；
4. `close(master)`。

### 4.5 进程树清理的平台不对称（显式决策）

| 平台 | 机制 | 残留风险 |
|---|---|---|
| Windows | Job Object KILL_ON_JOB_CLOSE，关句柄即杀树 | 嵌套 job breakaway 的孙进程可能漏 |
| Unix | SIGHUP + kill(-pgid) 兜底 | 脱离进程组的 daemon 化孙进程杀不到 |

接受「daemon 化孙进程可能残留」，不做 cgroup/进程追踪器（过度设计）；与主流终端行为一致【先例】。

### 4.6 resize 防抖

- **只在 cols/rows 整数变化时**触发系统调用（像素级 resize 绝大多数不改格子数，天然滤掉大部分事件）；再加 **80ms trailing debounce** 兜底连续拖拽（TerminalItem::syncGridSize → session resize 路径，QTimer 单拍；**首次定版立即生效**不走 debounce——start/首帧必须按当前尺寸铸网格）。
- Unix：`ioctl(TIOCSWINSZ)` + `kill(pid, SIGWINCH)`；Windows：`ResizePseudoConsole`。
- **ConPTY resize 会从输出管道注入 VT 重绘序列**【文档】——vt 层正常消化，渲染器对「resize 后画面重排」有预期，不是 bug。
- debounce 期间渲染器用旧格子数 + 新像素尺寸做 letterbox/裁剪，不等 resize 完成才画。
- 防抖的真正代价不是 SIGWINCH（便宜），是 ConPTY 整屏重排与 TUI 程序全量重绘。

### 4.7 环境与 TERM

- 子进程环境块显式注入身份变量（Pty 起子进程时盖写，三平台都设，不只 Windows）：
  - **`TERM`**：TERM 自管理（TermProfile，Unix）——Ghostty 默认 `TERM=xterm-ghostty`，配套 terminfo 自装：启动预热探针 `infocmp -x xterm-ghostty`，未装则以 `tic -x` 安装 vendored 源（third_party/ghostty-vt/terminfo/，ncurses 上游提取，X11/MIT 系，出处见文件头与 LICENSES/）到用户 terminfo 目录（`~/.terminfo`）再探；**tic 缺失/失败/超时回退 `TERM=xterm-256color`**（保守兜底）。结果进程内缓存；Windows 无 Ghostty 先例，恒 xterm-256color。
  - **`TERM_PROGRAM=ghostty` + `TERM_PROGRAM_VERSION`=应用版本**（git tag 单一事实源，bundle-mac 推导经 `STEER_APP_VERSION` 构建定义注入，dev 构建回退 project VERSION）：**身份即能力契约**——下游按 Ghostty 声明的能力对标，应用层把承诺的能力补齐（本仓库不fork 不假扮 GUI，只认领协议身份）；版本随构建走，用户报障可对版本。
  - **`COLORTERM=truecolor`**：现代 CLI（Neovim / Starship 等）启用 24 位色的约定，保留。
- env 基底：Unix 复用登录 shell 环境解析（§4.1），应用继承环境打底、探针结果盖写，探针失败/超时/`STEER_PI_NO_LOGIN_ENV=1` 沿用继承环境；探针按登录 shell 路径进程内缓存（成功才缓存，失败/超时不缓存下次重试），应用启动预热（`LoginShellEnv::warmUp`），首个终端/session 起跑时多半已就绪；Windows 取 `GetEnvironmentStrings` 合并注入项，`CreateProcessW` 的 `lpEnvironment` 显式构建。
- 登录态与 locale：`args` 为空的真实终端以登录 shell 起（argv 追加 `-l`，csh/tcsh 用 `-i`），.zprofile/.zshrc 正常加载；LANG/LC_ALL/LC_CTYPE 全缺时设 `LANG=en_US.UTF-8` 兜底——zsh 依 locale 进多字节模式，这是 CJK 交互的前提。
- **Windows UTF-8 的准确边界**：ConPTY 终端侧输出流恒为 UTF-8（conhost 把子进程控制台 API 的 UTF-16 翻译成 UTF-8 VT）；直接写 UTF-8 字节到管道的现代工具天然正确。遗留控制台程序的 OEM 代码页行为是子进程自己的事，与 Windows Terminal 行为一致——**v1 不做 `chcp 65001` 注入之类的 hack**，不承诺修复遗留代码页问题。
- **Ghostty 能力契约 parity（§4.7「身份即能力契约」的应用层账本，PR6 接线）**：`TERM_PROGRAM=ghostty` 认领的能力，应用层落点与缺口逐项对账。vt 解析层能力齐全（回调/选项面见 terminal.h effects 页），差距只在应用层接线：

| 能力 | 协议入口 | 状态 | 应用层落点与语义 |
|---|---|---|---|
| Bell | BEL → `OPT_BELL` | ✅ 已接线 | TerminalSession.bellReceived → 页签注意力脉冲（SheetHandle.bellAt，短促 wash 两闪、不可见页签不补放）+ 系统提示音（TerminalItem::attentionBeep → QApplication::beep；headless 进程 no-op） |
| 剪贴板写 | OSC 52 / OSC 1337 Copy / kitty 5522 → `OPT_CLIPBOARD_WRITE` | ✅ 已接线 | 对齐 Ghostty clipboard-write=allow 默认（不做询问 UI）：首个 text/\* 表示 → QClipboard::setText；目的地按 X11 语义映射——STANDARD→Clipboard，SELECTION/PRIMARY→primary selection（QClipboard::Selection），平台无选区概念（macOS/Windows）落 UNSUPPORTED；contents_len=0 清空目的地；kitty 5522 事务上限（默认 64MiB）由 vt 层把守 |
| 剪贴板读 | OSC 52 `?` / kitty 5522 → `OPT_CLIPBOARD_READ` | ⚠️ fail-closed | **已记录 parity 缺口**：Ghostty 默认 ask（询问 UI 未做前）——非 granted 读一律 DENIED（OSC 52 答空剪贴板 / OSC 5522 答 EPERM）；唯一例外 granted=true（kitty 粘贴流「用户刚粘贴完」的后续读与会话口令授权——拒绝会打破用户明示动作的粘贴，照契约供 text/plain）。注意：装此回调即启用 kitty paste 事件（mode 5522），paste 到开了该模式的 TUI 改送事件、程序经 granted 读回 |
| 桌面通知 | OSC 9 / OSC 777 → `OPT_DESKTOP_NOTIFICATION` | ✅ 已接线 | TerminalSession.notificationReceived（标题/正文剥 C0/C1 控制符与 Cf 双向格式字符、截断 120/400）→ ShellStore.trayMessageRequested → 品牌 tray showMessage（Qt.labs.platform，跨平台最小实现；**macOS 原生通知中心接驳为已记录缺口**） |
| 进度报告 | OSC 9;4 → `OPT_PROGRESS_REPORT` | ✅ 已接线 | ConEmu 语义直通（0 REMOVE / 1 SET / 2 ERROR / 3 INDETERMINATE / 4 PAUSE，percent 库钳 -1…100，同值重发不刷信号）→ SheetHandle 状态通道：SET/INDETERMINATE/PAUSE → busy（侧栏容器行 spinner 聚合外显）、SET 带百分比 → progressPercent（页签底缘 2px 进度条）、ERROR → progressError（页签 destructive 条）；session 退出清残留 |
| kitty graphics | CSI/OSC 图形协议 | ❌ 缺口 | vt 层可解析，v1 渲染器不画（§6.3），v2 再接（§8 遗留项） |
| shell integration | OSC 1337 / DSC 133 语义提示 | ❌ 缺口 | 独立后续：未装 `OPT_SEMANTIC_PROMPT`，命令级四步事件（prompt/output/exit）不上报；标题（OSC 0/2）与进度（OSC 9;4）已按协议面独立接线，不依赖它 |

## 5. VT 仿真层（libghostty-vt）

### 5.1 接线

| 用途 | C API（已核实头文件）【源码】 |
|---|---|
| 生命周期 | `ghostty_terminal_new / free / reset` |
| 输出字节 → 状态 | `ghostty_terminal_vt_write` |
| 尺寸 | `ghostty_terminal_resize` |
| 帧快照 | `ghostty_render_state_update / get`（dirty 三态、row identity、overscan、光标、调色板） |
| 配色（Paper 默认主题） | `ghostty_terminal_set OPT_COLOR_FOREGROUND/BACKGROUND/PALETTE` + `ghostty_color_parse` / `ghostty_color_palette_default`（铸 vt 后即设，渲染层读 render-state 自动生效） |
| 键盘/鼠标编码 | `ghostty_key_encoder_* / ghostty_mouse_encoder_*`（`set_from_terminal` 跟随终端模式） |
| 滚回滚动 | `ghostty_terminal_scroll_viewport` |
| 选区 | `ghostty_terminal_select_word / line / all`、`ghostty_selection_gesture_*` |
| 粘贴 | `ghostty_terminal_paste`（bracketed paste 由 vt 处理） |
| 尺寸应答（XTWINOPS） | `OPT_SIZE` 回调：CSI 14/16/18/19 t 与 mode 2048 的应答源（嵌入式职责，不装则查询零应答）；网格读内核当前值（DECCOLM 如实反映），像素尺寸取字形度量 |
| DA 身份 | `OPT_DEVICE_ATTRIBUTES`：显式认领 VT520（conformance 65 + 特性 22，device_type 64）——内核应答本就是 VT4+ 级语义，身份对齐后下游等级分支（esctest2 getVTLevel、ncurses 协商）与内核行为一致 |
| 屏幕校验和 | `OPT_XT_CHECKSUM_REPORT`（默认关，对齐 xterm 默认开）+ `OPT_XT_CHECKSUM_EXTENSION = 23`（xterm checksumExtension 默认位：不取负/不计属性/不省空白/全码点） |
| 程序化改网格 | `OPT_RESIZE_WINDOW`（CSI 8 t / DECSET_DECCOLM 载体）：接受——回调只暂存，喂食块落定即应用（流序语义；inline resize 是对 vt_write 未文档化的重入，不采用）；只动网格 + PTY，不动 item 像素（渲染 letterbox，用户改视图重折算） |
| 标题（OSC 0/2） | `ghostty_osc_next / command_type / command_data` → SheetHandle.title |
| Bell（BEL） | `OPT_BELL` → bellReceived → 页签脉冲 + attentionBeep（§4.7 parity） |
| 剪贴板写（OSC 52/1337/5522） | `OPT_CLIPBOARD_WRITE`（同步回调，回调内 reply）→ QClipboard（§4.7 parity） |
| 剪贴板读（OSC 52 `?`/5522） | `OPT_CLIPBOARD_READ`（同步回调）→ granted 供读 / 否则 DENIED（§4.7 parity） |
| 桌面通知（OSC 9/777） | `OPT_DESKTOP_NOTIFICATION` → notificationReceived → tray showMessage |
| 进度（OSC 9;4） | `OPT_PROGRESS_REPORT` → progressChanged → SheetHandle busy/progressPercent/progressError |

### 5.2 线程归属：默认 GUI 线程仿真

`ghostty_terminal_vt_write` 是纯内存操作（SIMD 加速解析），GUI 线程吃得下【推断，PR3 profiling 验证】。只有 profiling 证明仿真阻塞 GUI 时才拆独立仿真线程。

**背压合并（防事件队列洪泛）**：`yes` / `cat` 大文件时读线程毫秒级产出海量字节，若每块都投一个 queued invokeMethod，QMetaCallEvent 队列无界积压会饿死输入事件（Ctrl+C、关窗）并涨内存。因此读线程与仿真之间做**源端合并**：

- 读线程：`read` 到的字节追加进互斥锁保护的 `QByteArray` 累积缓冲；仅当「无在途通知」标志 false→true 时投**一次** `invokeMethod(session, drain, Qt::QueuedConnection)`。
- GUI 槽 `drain()`：`std::exchange` 一次取走全部积压，按 **≤64KB 一块**喂 `vt_write`；单轮消费到预算上限即让出事件循环（剩余再投一次 queued drain），让键鼠/关闭事件插得进来。64KB 是初始预算，PR3 压测调。
- 通知仍走 Qt 事件队列（receiver 销毁后投递自动失效，生命周期安全）；合并的是**数据**不是通知机制——这不是裸锁环形缓冲，是「累积缓冲 + 单飞通知」。

帧节拍：drain 落定后做一次 `render_state_update`（不是每块一次）；dirty=FALSE 跳过渲染，PARTIAL 按 row identity 增量更新实例缓冲，FULL 全量重建。

### 5.3 构建与 vendoring

- 锁定 `vt-1.0.x`（当前 1.0.2）；semver + SONAME 纪律，minor/patch 升级无需重链【文档】。
- CI 从签名源码 tarball + 离线 deps tarball 构建（minisign 验签）， pinned Zig 版本（1.0.x 要 0.17.x）；产物按平台 vendored 进 `third_party/ghostty-vt/<platform>/` 安装树。**日常开发不碰 Zig**。
- CMake：`find_package(ghostty-vt 1.0 REQUIRED)`，vendored imported target 由 **`steer-terminal` 静态库 PUBLIC 链接**（复杂度隔离施工第四项：PTY/探针/仿真/渲染/字体编译归属 `steer-terminal`，Steer 经 `target_link_libraries(Steer PRIVATE steer-terminal)` 传递获取，不再直链），`CMAKE_PREFIX_PATH` 指向 vendored 树。
- macOS：dylib 进 bundle Frameworks，`@rpath` 安装名修正；Windows：gnu ABI 构建的 `ghostty-vt.dll` + import lib，**MSVC 经 import library 链接，上游 CI 验证过**【文档】；Linux：**上游不发预编译**——源码 tarball 构建 `libghostty-vt.a` 静态库 vendored 进 `linux/lib/`（静态链接无运行期 so 部署、无 glibc 版本符号约束），构建参数与 sha256 台账见 `third_party/ghostty-vt/README.md`。
- Windows **aarch64 是 Tier 2**（构建未测试）【文档】——若 Win11 arm64 进支持矩阵需自测。

## 6. 渲染层（Qt Quick 公共 Scene Graph + 自定义材质）

### 6.1 管线

- `TerminalItem : QQuickItem`（QML_ELEMENT，GUI 线程，ItemHasContents）+ `TerminalFrameNode : QSGNode`（updatePaintNode 在 GUI 阻塞期建帧并展开顶点）。
- 绘制形态：公共 Scene Graph 无 instancing，CPU 把每 cell 实例展开为 6 顶点（两三角形；pos/uv/fg/bg 共 48B/顶点）；三个 QSGGeometryNode——整幅背景（独立节点，见下）+ 背景 cells 趟（不透明）+ 字形趟（blending）。
- 自定义 `TerminalBgMaterial`/`TerminalGlyphMaterial` + `TerminalBgShader`/`TerminalGlyphShader`：着色器经 qsb 烘焙（**BATCHABLE**，Scene Graph 材质必需）；uniform 走场景图供给的 qt_Matrix（binding 0）；字形趟输出 premultiplied alpha（场景图 blending 约定）。
- **结构红线（本机实证）**：全屏背景 quad 与 cells 同批时，深度启用路径上合批优化会吞掉后续 quad——背景必须独立成节点；三个节点各持独立材质实例（一个 QSGMaterial 挂多节点是 UB）；atlas 纹理上传由材质侧 `commitTextureOperations` 主动触发，漏调则纹理恒黑。
- shader 经 `qt_add_shaders()` 产 .qsb（Vulkan 风格 GLSL 440），跨后端一套。
- `alphaBlending: false`（终端背景不透明）；DPR 感知：color buffer 默认跟随 item 尺寸 × devicePixelRatio。
- **内缩 padding（#6）**：网格相对 item 边缘内缩 `TerminalItem.padding`（默认 7 逻辑像素；Theme 尚无 spacing 刻度，先落常量）——底色满幅延伸到边，格子/光标 quad/preedit/选区高亮按 `TerminalFrameOptions::paddingPx` 内缩；cols/rows 折算减两侧 padding，鼠标/选区手势/滚轮编码与 IME 候选框同偏移（item 侧把坐标平移进格原点系，session 层「原点即格子原点」的坐标语义不变）。

### 6.2 GlyphAtlas（自研最厚的一层）

- shaping 走 Qt 文本栈：`QTextLayout` / `QRawFont`（内置 HarfBuzz）→ `QGlyphRun` → `QImage` 光栅化 → atlas 纹理上传。**光栅化在 GUI 线程**（QFont/QImage 非渲染线程安全）。
- atlas：DPR 感知、LRU 逐出、按需扩容；粗体/斜体变体独立 glyph 槽。
- v1 覆盖：等宽 ASCII、CJK 宽字符（双格）、emoji/组合字素簇（fallback 字体链）。**ligature 不做**（等宽终端 ligature 是体验加分项不是正确项，v2）。
- 字体（#8）：随包内嵌 **JetBrains Mono v2.304** 静态四字面（Regular/Bold/Italic/BoldItalic，OFL-1.1；资产单源 `theme/assets/fonts/jetbrains-mono/`，qrc 前缀 `/steer/fonts/jetbrains-mono`，来源与校验和见目录内 README）。`TerminalFont` helper 经 `QFontDatabase::addApplicationFont` 注册一次（幂等；注册失败回落系统等宽），family 链 **JetBrains Mono → Menlo → monospace**（macOS 字体表里不写 `monospace` 这个缺失族名——Qt 会在首次 CJK 回退时扫全表建别名，实测 +120ms；改用 `StyleHint(Monospace)` 表达系统等宽终极回落）；字号默认 **13 逻辑像素**（Paper 有效值，`QFont::pixelSize` × DPR 折算设备像素），regular 400 / bold 700、italic 由 Italic 实例（`GlyphAtlas` 的 bold/italic 变体共用同一 family 的对应字面）。行高/基线取 `QFontMetrics`，**不猜 adjust-cell-height**（Paper 未定义）。窗口跨屏或显示缩放变化（`ItemDevicePixelRatioHasChanged` + `window::screenChanged`）时重配度量并重折算网格。

### 6.3 已知边界

- **全程公共 API，零 GuiPrivate**：渲染核心只用 QQuickItem/QSGGeometryNode/QSGMaterial/QSGMaterialShader（+ qsb 烘焙的 .qsb），configure 时不再出现私有模块版本绑定警告；跟随 Qt 升级无私有 ABI 风险。代价：无 GPU 实例化（CPU 逐顶点展开，cells ≤ 数万顶点，代价可控）。
- **软件渲染后备下自定义 QSGMaterial 不可渲染**（`QT_QUICK_BACKEND=software`）【文档】。落地：TerminalSheet 检测到 software 后备（rendererInterface 报 Software——`QQuickWindow::graphicsApi()` 静态预判不把 scene graph 后端算进去，不能用作判据）即叠占位提示「终端需要 GPU 渲染」，但 session 照常跑（lifecycle/自检不依赖渲染）；不做 QPainter 软绘后备（双渲染器维护成本不值）。
- kitty graphics 图片协议：vt 层会解析，**v1 渲染器不画图片**（占位或忽略），v2 再接。

### 6.4 输入法（IME）与焦点接线

CJK 是核心用户群，IME 是 v1 必做项，不是 v2：

- `TerminalItem` 开 `setFlag(ItemAcceptsInputMethod, true)` + 焦点策略（点击/Tab 获焦）；KeyPress/KeyRelease 经 `ghostty_key_encoder` 编码写 PTY。
- `inputMethodQuery(Qt::ImCursorRectangle)`：返回**当前光标 cell 相对 item 的坐标矩形**——候选框跟随终端光标，不漂到屏幕左上角。`ImEnabled` / `ImHints`（关自动大写等）一并实现。
- `inputMethodEvent`：commit 串 → UTF-8 → `Pty.write`；preedit（组合中）文本 v1 在光标处做 overlay 渲染（渲染器叠加层），不进 vt 状态。
- IME 事件在 GUI 线程到达 TerminalItem，转发 session → pty，与键鼠同路径。

## 7. Sheet 集成

### 7.1 注册表（SheetRegistry.spec 加 case）

```qml
case "terminal":
    return { kind: kind, hosting: "qml", restore: "never",
             termination: "graceful", graceMs: 5000 }
```

- **restore never**：PTY 进程状态不可序列化，auto 后台重建语义不成立；注册表注释已预留此定位【源码】SheetRegistry.qml:15。保存侧投影滤除，跨启动不恢复。
- **termination graceful**：持有在跑子进程，必须实现终止处理器并登记 forceHook（自检断言）。
- qml 承载不挂恢复门（never 本就不恢复）。

### 7.2 SheetHost 接线

body 选择链加一路：`hosting === "qml" && handle.kind === "terminal"` → `terminalC`（TerminalSheet），注入 sheetId / handle / lifecycle / shown，与 sessionC 同款。其余 qml kind 仍落 placeholderC。

### 7.3 终止策略（TerminalSheet）

| reason | 裁决 | 后事 |
|---|---|---|
| close / archive / quit | `needsTime()`（v1 不查前台作业、不问用户） | proceed → `Pty.terminate(graceMs)`，exited 即 `done()` |
| forceHook | — | `Pty.terminate(0)` 立即强释 |
| 自然退出（用户敲 exit） | drain 不在场（相态 idle）→ body 自动 `ShellStore.closeSheetById` 走产品关闭路径；**任何退出码都关**，drain 在场时只走 finishRelease 不重复 close | drain 闭环 → 摘页签 + 末页签自动归档，资源回收 |

v2 再加「前台作业在跑 → askUser」：Unix 可 `tcgetpgrp(master)` 判前台进程组，Windows 无对等廉价查询，需另设计——v1 不做，failure-safe 语义不受影响（needsTime 本身即保守表态）。

### 7.4 常驻与搁置

- SheetHost 按 sheetId 常驻：切容器/切页签不销毁终端，子进程继续跑。隐藏时 frame 不可见，Qt Quick 跳过不可见 item 的渲染；但 TerminalItem **不按 shown 门控 `update()`**（shown 目前仅注入留档，PTY 输出照常驱动重绘调度）——「后台零渲染开销」不成立，成立的是「不可见即不渲染」。
- 不驱逐（定案，与 session 同款）：容器切换永不终止终端进程，body 常驻无数量上限；终端进程的终点只有显式关闭/归档/退出（drain）与自然退出。终端进程是用户自有进程，保活成本由用户掌控。

### 7.5 入口与标题

- 入口三处 + 空容器按钮，与「对话」并列（newSheetMenu 同款 objectName 惯例，自检逐个查）。
- cwd = 容器所属项目目录（与 session 同款查询）；params 形状 `{ cwd?, shell? }`，kind 自释义。
- 标题：**OSC 0/2 显式 > 前台命令行 > cwd 缺省**（TerminalSession 三源合成，#5 重做）。cwd 缺省：start 时以 cwd basename 起底，OSC 7 跟随更新；前台命令行取组首进程完整 argv 归一化（argv[0] basename、单空格连接、折叠空白、剥离控制字符），超 32 字符截断加「…」；前后台跳变双向清 OSC 源（归因启发式：只认当前主体在场期间发的 OSC——命令在跑期间发的照常入库并优先外显，空闲期 shell 发的空闲期生效、起跑命令时清除不带入运行期）回落 cwd 缺省。合成结果经 `handle.title` 上报（属性上报协议，last-writer-wins 不变）；全空时缺省「终端」。
- 启动空白期占位（§7.2 补）：真实终端路径先异步解析登录 shell 环境 + TERM/terminfo 探针（§4.1/§4.7），起跑前画面叠狐獴「思考中」+「终端启动中…」占位（`terminalStartupPlaceholder`，狐獴资产 resources/brand/mascot/），`sessionStarted` 即隐；software 后备占位（§6.3）声明在其上层，两占位同现时 software 语义优先。

## 8. 线程模型总览

| 线程 | 职责 | 不做 |
|---|---|---|
| 读线程（每 PTY 一个） | 阻塞 read，字节经 queued invokeMethod 投递 | 不碰 vt、不碰 QML |
| GUI 线程 | vt write / render_state_update / atlas 光栅化 / 终止编排 / OSC 标题 | 不做阻塞 IO |
| 渲染线程 | synchronize 收快照 → 实例化 draw | 不读终端状态、不碰 QFont |

与 Qt Quick Scene Graph 官方契约（item 在 GUI、updatePaintNode 在渲染侧且 GUI 阻塞）严丝合缝，不发明新线程模型。

## 9. v1 范围

**做**：文本渲染（ASCII/CJK/emoji fallback）、光标（block/bar/underline + 闪烁）、选区 + 复制、滚回滚动、resize、OSC 标题、bracketed paste、键鼠编码、**IME（commit + 候选框跟随 + preedit overlay）**、graceful 终止、三平台 PTY、TERM/COLORTERM 环境注入。

**不做（v2+）**：kitty graphics 图片、shell integration（语义提示接线）、ligature、终端内搜索 UI、关闭时前台作业询问、字体配置 UI、URL 检测点击、实例级 restore 覆盖、OSC 52 读的 ask 询问 UI（§4.7 parity：现状 fail-closed DENIED）、macOS 原生通知中心接驳（现状 tray showMessage）。

## 10. 风险与未验证

| 项 | 状态 | 缓解 |
|---|---|---|
| posix_spawn 子进程 ctty 获取 | 【实测】macOS 已验（ctty 绑定 + SIGINT 全通） | PR2 补 Linux 实机 + 交互式 Ctrl+Z / vim 挂起恢复 |
| ConPTY 销毁顺序与 drain 行为 | 【先例】未本机验证 | PR2 spike：起 `ping -t` 类持续输出进程验证关闭不卡死 |
| GUI 事件队列洪泛（yes/cat） | 设计已防（§5.2） | 源端合并 + 单飞通知 + 64KB 让出；PR3 压测验证输入不饿死 |
| GUI 线程仿真吞吐 | 【推断】 | PR3 profiling：`yes` / 大文件 cat 压测，阻塞再拆线程 |
| IME 候选框定位 / preedit | v1 必做（§6.4） | ImCursorRectangle + overlay；PR4 中文输入目视验收 |
| 自定义 QSGMaterial 依赖场景图批渲染契约（合批/zorder） | 【文档+实证】 | 渲染器单模块隔离；BATCHABLE 烘焙；深度路径/画家算法模式均实证 |
| Windows arm64（Tier 2） | 【文档】 | 进支持矩阵时自测 |
| atlas 性能（4K + DPR2） | 【推断】 | PR4 压测：满屏滚动帧时间 |
| Zig 工具链进 CI | 一次性成本 | 签名 tarball + 离线 deps，产物 vendored |
| shaping 正确性（字素簇/宽字符） | 自研厚度 | PR4 夹具：录制字节流 + 期望格子断言 |

## 11. 分阶段落地（每阶段独立 worktree + PR，已全部合入）

| PR | 内容 | 验收 |
|---|---|---|
| 1 | vendored libghostty-vt + CMake 接线 + LICENSE 文本 | 三平台 configure/build 过；smoke 打印 headers/library 版本一致 |
| 2 | Pty 层（posix_spawn + ConPTY + Job Object + 销毁顺序） | macOS ctty/SIGINT 已 spike 验，固化回归；Linux 实机 + ConPTY 销毁 spike；loopback 单测（echo/resize/terminate）；pty_test |
| 3 | TerminalSession vt 接线（GUI 线程仿真 + 队列投递 + OSC） | 录制字节流确定性单测（session_test）；profiling 报告 |
| 4 | GlyphAtlas + TerminalRenderer + TerminalItem | 视觉自检（render_test 像素断言）：ASCII/CJK/emoji/选区/光标/滚动；输入与 IME 在 PR4b |
| 5 | Sheet 集成（registry/host/lifecycle/入口）+ 文档入册 | TERMINAL_SHEET 组（注册/lifecycle/入口/持久化/software 后备）；`make lint && make selftest-all` 绿 |

## 12. 自检与目视验收

- **终端一致性（conformance，esctest2 + ucs-detect）**：`make conformance`
  （report-only）/ `make conformance-gate`（`--gate=p0`，CI macOS 腿同命令；
  vendored 切片只有 macOS，见 third_party/ghostty-vt/README.md）。esctest2
  （Ghostty 官方同款 567 项 VT 行为断言）与 ucs-detect（宽字符/emoji 宽度，
  record-only）当普通终端程序跑在产品同款 Pty + TerminalSession 上——驱动
  `conformance_test`（`STEER_ESCTEST_INCLUDE` 可单测 triage；
  `STEER_ESCTEST_TIMEOUT` 应答时限——抖动旋钮非性能旋钮：0.3s 紧时钟是
  「114 个基线失败靠超时推进」的速度前提（实测全量 0.3 用 33s、1.0 用 70s、
  结论一致），CI 设 1.0 只为消除共享 runner 偶发慢拍），编排
  `script/conformance.mjs`（pin + sha256 下载缓存到 ~/.cache/steer-conformance，
  与 nsh-pi 共享；基线切分；evidence 落 docs/evidence/conformance.json）。
  失败三桶切分：基线内 = 内核天花板（随 vendored 版本改善）；known-ours
  （esctest-known-ours.txt，已知竞态，单独计数不计入 ours、不影响徽章）；
  其余 = ours（必须修）。
  验收口径与内核基线再生成见 src/backend/terminal/conformance/README.md。
  首测（2026-12-08，vt-1.0.2）：411/567、ours 0、P0 全绿，失败集合与基线逐项一致；
  首测暴露并修复的产品级接线缺口：OPT_SIZE / OPT_DEVICE_ATTRIBUTES（VT520）/
  OPT_XT_CHECKSUM_REPORT / OPT_RESIZE_WINDOW 四个嵌入式回调未装，XTWINOPS
  查询零应答、DECXCPR/DECCOLM 语义错位（详见 §13）。
- **单测**：vt 字节流夹具（确定性，不依赖真实 shell，session_test）；Pty loopback（`/bin/sh -c` / `cmd /c`，pty_test）；ctty 绑定 + SIGINT 投递回归（macOS spike 已验，PR2 固化）；渲染像素断言走 QQuickRenderControl + OpenGL 离屏 FBO 读回（render_test 像素组，全程公开 API）。剪贴板快捷键（#11）在 render_test 断言平台映射（macOS ⌘C/⌘V/⌘A 由 `QKeySequence` 标准键识别，物理 ⌃V 不误触、⌃C 继续送 SIGINT；非 macOS Ctrl+Shift+C/V + Shift+Insert），并在 offscreen 平台跑端到端（进程内剪贴板，不碰系统剪贴板）。修饰键物理键位映射（#11 后续）在 render_test 断言平台守卫：mapModifiers（macOS 物理 ⌃ 报 Meta→CTRL、物理 ⌘ 报 Control→SUPER、修饰键本体 Key 随同交换）、`unshiftedCodepoint` 表（与 mapKey 同一张 kQtKeyTable）、端到端三道：物理 ⌃A 进 tty（legacy ECHOCTL 回显 ^A）、kitty 协议 fixture（`CSI > 1u` push 后 ⌃A 按 CSI 97;5u 编码）与合成 Ctrl+C（⌘C 无选区）在协议下按 CSI 99;5u 编码。
- **自检新组**（`STEER_SELFTEST_TERMINAL_SHEET=1`，并入 `make selftest-all`，offscreen）：聚焦注册/lifecycle/入口/持久化语义——三处入口 objectName 探针、经入口 instantiate 断言 kind/hosting/restore/forceHook、graceful close 走 drain（needsTime → proceed → terminate → exited → done → 摘页签 → 自动归档）、forceHook 兜底（trap 脚本吞 SIGHUP/TERM，宽限到点强释 + SIGKILL 清场）、不驱逐（再开 5 个容器切换后 pid 断言存活；显式归档后无残留）、restore never 投影滤除（落盘文件无 terminal 描述符）；Makefile 另以 `QT_QUICK_BACKEND=software` 重跑本组（software 后备下 session 照常跑、占位叠显）。格子内容的像素验证归 render_test/session_test，不在本组。
- **目视验收**（PR4/5 交付时附）：`make dev` → 侧栏项目「+」→ 终端；验收点：vim/htop 全功能、中文退格不半个字、拖拽 resize 不闪、关页签不残留进程（`ps` 验证）、切容器回来会话还在。

## 13. 定案记录

- 三层解耦：PTY / VT 仿真 / 渲染各自可替换；仿真是状态机不是「内核」，渲染器只消费快照。
- PTY 自持 clean-room，否 ptyqt（停更 + Qt5 + WinPty 优先）与一切 GPL 候选。
- Unix 启动用 posix_spawn，否 forkpty 与 fork+posix_openpt（换名不换 fork，不解决锁继承）；ctty 靠子进程 addopen 获取，不靠父进程 dup2。
- IUTF8 + VERASE=0x7f；termios/winsize 在 spawn 前设好。
- macOS ctty 自动获取已实测（posix_spawn SETSID + addopen，无需 TIOCSCTTY / helper binary）；SIGINT 路径同验。
- 读线程→仿真做源端背压合并：累积缓冲 + 单飞通知 + 64KB 让出，防 QMetaCallEvent 洪泛饿死输入。
- IME v1 必做：ItemAcceptsInputMethod + ImCursorRectangle 候选框跟随 + preedit overlay。
- 子进程身份注入（三平台）：TERM 按 TermProfile 探针（Unix 优先 xterm-ghostty + vendored terminfo 本地装，回退 xterm-256color；Windows 恒 xterm-256color）、TERM_PROGRAM=ghostty + TERM_PROGRAM_VERSION=构建版本（身份即能力契约）、COLORTERM=truecolor；Windows UTF-8 终端侧恒成立，遗留代码页不做 hack。
- 登录 shell 环境探针按 shell 路径进程内缓存 + 启动预热（失败不缓存，下次重试）。
- 标题三源合成：OSC 显式 > 前台命令行（完整 argv 归一化，32 字符截断）> cwd 缺省（start basename + OSC 7 跟随）；前后台跳变双向清 OSC 源（空闲 OSC 不带入运行期）。
- resize 防抖落实现：整数格子变化 + 80ms trailing（TerminalItem），首次定版立即生效。
- ConPTY 销毁五步，显式关应用自己的输出写端副本；Job Object 杀树。
- Unix 杀树靠 SIGHUP + kill(-pgid) 兜底；接受 daemon 化孙进程残留（平台不对称显式决策）。
- resize 仅整数格子变化 + trailing debounce；ConPTY resize 注入重绘序列是预期行为。
- 仿真默认 GUI 线程，读线程只搬字节（Qt 事件队列投递）；profiling 后再拆。
- 渲染入口 QQuickItem + 公共 Scene Graph 材质（零私有依赖）；软件后备落占位不做软绘。
- vendored 预编译 + CI 签名构建，日常开发不碰 Zig；锁 vt-1.0.x。
- kind terminal：qml 承载 / restore never / termination graceful(5000)；不驱逐——容器切换永不终止终端进程，终点只有显式关闭/归档/退出与自然退出。
- Paper 是唯一默认主题（#8，无配置入口）：色值取自 Otty Paper 的 RGB 事实数据（clean-room），铸 vt 后经 OPT_COLOR_FOREGROUND/BACKGROUND/PALETTE 设入（palette 先取 `ghostty_color_palette_default` 再覆写 0–15，256 色高位保持标准 xterm 扩展色；光标不设显式色、缺省跟前景）——渲染层零改动自动生效。
- 终端字体（#8）：内嵌 JetBrains Mono v2.304 四静态字面（OFL-1.1，上游官方发布，不从任何应用包提取），13 逻辑像素，family 回退 Menlo/monospace；行高取 QFontMetrics，不做 adjust-cell-height；跨屏 DPR 变化重配度量。
- 剪贴板快捷键（#11）：macOS 用 `QKeySequence` 平台标准键（物理 ⌘ 在 Qt 中报 ControlModifier，不能按 MetaModifier 判断）；非 macOS 保留 Ctrl+Shift+C/V，Ctrl+C 恒为 SIGINT；Shift+Insert 是粘贴别名；press/release 对称吞掉已接管的快捷键。
- 修饰键物理键位映射（#11 后续，2026-12-07）：GhosttyMods/GhosttyKey 恒为物理键位语义，Qt 的 macOS ⌘/⌃ 位交换在 mapModifiers/mapKey 出口统一补偿——Qt 源 qnsview_keys.mm 实证修饰位与修饰键本体 Key 同交换（物理 ⌃ 报 Meta/Key_Meta、物理 ⌘ 报 Control/Key_Control，仅显式设 AA_MacDontSwapCtrlAndMeta 才翻转，故不做全应用属性改）。不补偿则物理 ⌃ 组合被编成 SUPER（上游 legacy 在 macOS 对 SUPER 零输出，readline 全家静默失效）、物理 ⌘ 组合被编成 CTRL（⌘D 发 0x04 EOF 等 C0 误码）。unshifted codepoint（kitty CSI u 编码必需；vt 应答 kitty 查询，TUI 会开协议）与 mapKey 同一张 US 布局单表（kQtKeyTable）推导并全程透传；合成 Ctrl+C（⌘C 无选区）同样带 codepoint。sendKey 已 5 参，再添字段改传参 struct。
- 选中即拷贝默认开（#1，无开关）：钩子只在选区完成处（拖拽 release / 双击选词 / 三击选行）写剪贴板；Cmd+A 与 Cmd+C 原有路径保留共存。
- 自然退出关页签（#4）：用户敲 exit（任何退出码）时 body 相态 idle → closeSheetById 走产品关闭路径，drain 闭环回收资源；drain 在场的退出不重复 close。
- v1 不做：kitty graphics、shell integration、ligature、搜索 UI、前台作业询问、字体配置、OSC 52 读 ask UI（fail-closed DENIED 顶位，§4.7 parity）、macOS 原生通知中心（tray showMessage 顶位）。
- 搁置终端保进程停渲染；不驱逐（与 session 同款定案：视图管理永不终止工作，body 常驻无上限）。
- 终端一致性以 esctest2 + ucs-detect 黑盒套件为标准回归（nsh-pi 同款口径：
  pin 下载、内核基线切分、P0 门禁进 CI macOS 腿）；基线移植自 nsh-pi 042b16b
  实测，vt-1.0.2 首测失败集合与基线逐项一致（升级 vendored 版本时按
  conformance/README.md 重测内核基线）。
- 嵌入式回调补全（2026-12-08，首测暴露的四缺口）：OPT_SIZE 尺寸应答（网格读
  内核当前值，DECCOLM 如实反映）；OPT_DEVICE_ATTRIBUTES 显式认领 VT520
  （65+22/64，内核应答本就是 VT4+ 语义，身份对齐下游等级分支）；
  OPT_XT_CHECKSUM_REPORT 对齐 xterm 默认开（扩展位 23，明知并接受 DECRQCRA
  屏幕回读边界：每页签独立 PTY，泄漏面限于本会话先前输出，不跨页签/会话；
  esctest2 对账与 xterm 语义脚本依赖它；要收紧时改这一处）；OPT_RESIZE_WINDOW
  接受程序化改网格（CSI 8 t / DECCOLM）：回调暂存、喂食块落定即应用（流序
  语义；inline 是未文档化重入不采用），0 = 维持现值是库契约（在途判定靠
  标志位，不能用「宽或高 ≤0」语义——QSize::isEmpty() 哨兵会吞单轴请求，
  session_test 第 8 条回归锚），只动网格 + PTY 不动 item 像素（渲染
  letterbox，用户改视图重折算即视图文终裁）。已知非 P0 抖动：DECAWM 边距
  字节与 CSI 8 t 同块合流时边距被块尾 reflow 清掉（约 1/5 全量，重跑即绿，
  conformance/README.md 有机制记录），DECSETTests 不在 P0，gate 不受影响，
  但命中时分数/evidence/徽章会翻——已桶进 esctest-known-ours.txt 单独计数，
  ours 与徽章不含它。该竞态是「回调暂存→延迟应用」设计的固有代价：
  块落定应用与 drain 落定应用同一量级（窗口大小不同），非本次引入的 regression。
