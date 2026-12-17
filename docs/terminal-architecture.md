# 集成终端架构（Terminal Sheet）—— v1 历史参考

> **已被替代**：本页记录 1.0.2 时期旧架构（单 VT、TerminalSession 自持权威）。
> 现行架构为纯 C++ 单进程「权威层 TerminalAuthority + 视图层 TerminalSession」
> 双 VT（libghostty-vt 1.4.0），主设计见 `docs/terminal-architecture-v2.md`，
> 分卷详设见 `docs/terminal-ref-*.md`、`docs/terminal-ui-parity-gaps.md`。
> 本页仅保留作历史背景，具体版本/接口/测试口径以 v2 文档与代码为准。


## 1. 一句话

集成终端 = 自持薄 PTY 层（clean-room）+ libghostty-vt（VT 仿真）+ Qt Quick 公共 Scene Graph 自定义材质 GPU 渲染（QSGGeometryNode + QSGMaterial，无私有依赖），三层解耦、三线程分工；以 kind `terminal` 经 `AppRegistry.surfaceSpec` 注册（qml 承载、restore never、termination graceful），复用 SheetHost 常驻、属性上报与终止契约，不另起炉灶。

## 2. 选型结论

| 层 | 选型 | 判定 | 依据 |
|---|---|---|---|
| PTY | 自持薄抽象（POSIX + ConPTY） | ✅ | Qt 生态无社区认可的在维护库：ptyqt MIT 但 2022-04 停更、52 star、vcpkg port 依赖 **qt5-base**、WinPty 优先【源码】vcpkg.json；其余候选 0 star 或 GPL-3.0-only（红线）。主流终端均自持 PTY 层【先例】 |
| VT 仿真 | libghostty-vt 1.0.x | ✅ | MIT；独立 semver + SONAME + ABI golden CI；render-state API 专为「自带渲染器」设计；预编译只覆盖 Apple/Windows/wasm——Linux 从签名源码 tarball 规范构建后 vendored（见 §5.3 与 third_party/ghostty-vt/README.md）【文档】PACKAGING-LIBGHOSTTY.md |
| 渲染 | QQuickItem + 自定义 QSGMaterial/QSGGeometryNode | ✅ | Qt 6 公共 Scene Graph API（全程无私有模块依赖），Metal/D3D11/Vulkan/GL 一套代码；帧在 GUI 线程 `updatePolish` 构建、渲染线程 `updatePaintNode`（GUI 阻塞期）只收不可变帧（§6.1）【文档】Qt docs |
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
        Renderer["TerminalFrameNode<br/>每帧全量展开顶点，无跨帧状态"]
    end
    subgraph IO["每 PTY 一个读线程"]
        Reader["阻塞 read(master / pipe)"]
    end
    Pty["Pty（POSIX / ConPTY）"]
    VT["libghostty-vt（C 库）"]
    Shell["shell / TUI 子进程"]

    Sheet --> Item
    Item -->|"updatePaintNode：不可变帧 + atlas 快照"| Renderer
    Session --> VT
    Session --> Pty
    Pty --> Shell
    Shell -->|字节流| Reader
    Reader -->|"queued invokeMethod"| Session
    Session -->|"frameReady → refresh()"| Item
    Item -->|"updatePolish：读快照建帧"| Session
    Atlas --> Item
```

```
src/backend/terminal/
    Pty.h / Pty.cpp             平台无关接口（QObject，信号驱动）
    PtyPosix.cpp                macOS：fork+setsid+子进程 open slave；Linux：posix_spawn
    PtyConPty.cpp               Windows 11：ConPTY + Job Object
    TerminalSession.h/.cpp      vt 接线、IO 编排、键鼠编码、OSC 标题、终止裁决
    TerminalItem.h/.cpp         QQuickItem 子类（QML_ELEMENT，ItemHasContents）：帧管线 + 输入映射
    TerminalRenderer.h/.cpp     buildTerminalFrame + TerminalFrameNode：QSGGeometryNode×3 + 自定义 QSGMaterial
    GlyphAtlas.h/.cpp           shaping + 光栅化 + atlas 位图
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

env 注入复用登录 shell 环境解析（Dock 启动也能拿到用户 PATH）。解析机制收敛在共享 helper `LoginShellEnv`（src/backend/LoginShellEnv.h/.cpp），sidecar 侧（`steer::host::SidecarRuntime`，qink-plugin-shell 的 `SidecarProcess` 组合它；PR1 时代是 PiSessionLink）与 TerminalSession 消费同一份，不另写一套；探针按登录 shell 路径进程内缓存 + 应用启动预热，首个终端起跑时多半已就绪；`env` 与 `args` 都为空（真实终端场景）才异步探针（并等待 TermProfile 的 TERM/terminfo 探针，§4.7），显式传 env / args 的脚手架与测试保持同步启动。

### 4.2 Unix：Linux posix_spawn；macOS fork（ctty 语义）

**多线程 fork 的锁继承是真坑**：子进程只继承调用线程，其他线程持有的 malloc/Qt/dyld 锁永久锁死；fork↔exec 之间只允许 async-signal-safe 调用【文档】POSIX。但 `forkpty` = openpty + fork + login_tty，换成 `posix_openpt + grantpt + unlockpt + ptsname` **仍然要 fork**——风险来自 fork 本身，与打开 PTY 的 API 正交。正解是 `posix_spawn`：glibc 走 `clone(CLONE_VM|CLONE_VFORK)`、macOS 内核辅助，不在调用者地址空间复制线程状态【文档】。**macOS 例外**：posix_spawn 的 file actions 与 SETSID 先后不可赌，addopen 拿不到控制终端（zsh 恒 `??`），无 ctty 则内核 SIGWINCH 无处投、全屏 TUI 不重绘（resize 缺陷根因）；macOS 改走 fork，子进程内只做 async-signal-safe 调用后立即 execve，锁继承坑由「fork↔exec 间仅 async-signal-safe」契约兜住。

配方（父进程内完成全部准备，子进程路径由 spawn 辅助执行）：

```c
int master = posix_openpt(O_RDWR | O_NOCTTY | O_CLOEXEC);
grantpt(master); unlockpt(master);
const char *slave_name = ptsname(master);

// 临时打开 slave 设 termios / winsize（O_NOCTTY：父进程不抢控制终端）。
// 这个 fd 要持有到子进程持有 slave 才关（Linux: posix_spawn 返回；
// macOS: ready pipe 回传），见下方「winsize 首开归零」
int slave = open(slave_name, O_RDWR | O_NOCTTY | O_CLOEXEC);
struct termios tio; tcgetattr(slave, &tio);
tio.c_iflag |= IUTF8;                 // 退格按 UTF-8 字素边界擦除
tio.c_cc[VERASE] = 0x7f;              // 现代终端发 DEL，不是 0x08
tcsetattr(slave, TCSANOW, &tio);
struct winsize ws = { rows, cols, 0, 0 };
ioctl(slave, TIOCSWINSZ, &ws);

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
close(slave);   // file actions 已执行完，临时 slave 使命结束（成败两路都关）
```

- `POSIX_SPAWN_SETSID`：macOS SDK `sys/spawn.h` 有（0x0400）【实测】；glibc ≥ 2.29 有【文档】。**macOS 上 setsid 与 file actions 的先后不可赌**：早期 spike 用 `/bin/sh` 观察到 ctty 自动获取，误记为「setsid 先于 file actions」；resize 缺陷排查中以 `ps -o tty=` 矩阵复测，`/bin/zsh`（`-c`/`-l`/`-i` 全组合）恒 `??`（无控制终端），`/bin/sh` 偶得——addopen 打开 slave 时子进程尚非会话首进程，ctty 不授予。故 **macOS 改走 fork**（见下条），非 macOS 保持 posix_spawn。
- **winsize 首开归零（macOS，ptysize_test 固化回归）**【实测】：macOS 内核在「slave 全部 fd 关闭后的首次 open」把 pty 的 winsize 清成 0×0；`close()` 本身不清。早先的配方设完 `TIOCSWINSZ` 就 `close(slave)`，子进程 addopen 时 tty 已全关，刚设好的尺寸被清掉——子进程第一条指令（`stty size`、TUI init）读到 0 0，TUI 落回默认网格（「TUI 不认窗口尺寸 / 全屏布局错位」的本因；未修前 130×100 起 20 次 `stty size` 全部回 `0 0`，确定性非时序）。修法是让 tty 全程不全关：临时 slave 以 `O_CLOEXEC` 打开（不漏进子进程，子进程的 0/1/2 仍由 addopen 落位），持有到子进程确已持有 slave 才关（Linux 为 `posix_spawn` 返回；macOS fork 变体为 ready pipe 回传，见下条）。**不**在 spawn 后对 master 补一次 `TIOCSWINSIZE`——那仍是和快子进程赛跑，且会给刚起跑的程序多发一次 SIGWINCH。
- **macOS ctty 与 SIGWINCH 投递（resize 缺陷根因，ptysize_test ctty 相位固化回归）**【实测】：无 ctty 则 tty 没有前台进程组，内核随 `TIOCSWINSZ` 投的 SIGWINCH 无处可落；宿主显式 `kill(shell_pid)` 只打到 shell，打不到它的子进程（claude / pi 一系全屏 TUI）→ TUI 永不按新尺寸重绘，vt 被 resize 截断/补白后旧画面留存＝「屏随 sheet 边缘平移 / 右缘像被擦除 / 敲键、再 resize、切页签都救不回、只有重开才好」。对照实验（python：setsid 后子进程自己 open slave）zsh 稳定持有 ctty，且 ioctl  alone 即送达子进程 trap——证明内核投递在有 ctty 时完好。修法：macOS 走 fork，子进程内 `setsid()` → 自己 `open(slave, O_RDWR)`（会话首进程、不带 O_NOCTTY → 内核授 ctty，**不需要** `TIOCSCTTY`/helper）→ dup2 → chdir → execve，全 async-signal-safe，符合多线程进程 fork 后立即 exec 的契约；父进程经 pipe 等子进程持有 slave 后才放临时 fd（保住 winsize 首开归零回归）。exec 结局经第二根 CLOEXEC pipe 回传（成功=EOF，失败=errno），保住「spawn 失败 → failed 透传」回归（item_test / TS10）。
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
| 桌面通知 | OSC 9 / OSC 777 → `OPT_DESKTOP_NOTIFICATION` | ✅ 已接线 | TerminalSession.notificationReceived（标题/正文剥 C0/C1 控制符与 Cf 双向格式字符、截断 120/400）→ TerminalSheet.onNotificationReceived → HostNotifier.notifyTerminal(sheetId, title, body) → SystemNotifier（macOS UNUserNotificationCenter，系统通知中心；issues-1208 issue_6；同 sheet 1s 限流）——非 macOS 降级保留 tray showMessage（Qt.labs.platform） |
| 进度报告 | OSC 9;4 → `OPT_PROGRESS_REPORT` | ✅ 已接线 | ConEmu 语义直通（0 REMOVE / 1 SET / 2 ERROR / 3 INDETERMINATE / 4 PAUSE，percent 库钳 -1…100，同值重发不刷信号）→ SheetHandle 状态通道：SET/INDETERMINATE/PAUSE → busy（侧栏容器行 spinner 聚合外显）、SET 带百分比 → progressPercent（页签底缘 2px 进度条）、ERROR → progressError（页签 destructive 条）；session 退出清残留；前台命令结束（shell 提示符返回，`foregroundChanged` 有→空）由终端复位进度态（置 REMOVE 态）并 emit progressChanged——不依赖程序发 REMOVE（被 ⌃C 打断 / 崩溃 / 不发完成都清），中途改名（vim→less，有→有）不清（issues-1210 issue_1） |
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
| 选区 | `ghostty_terminal_select_word / line / all`、`ghostty_selection_gesture_*`；取词边界显式传本仓 CJK 友好码点表（TerminalSession `kWordBoundaryCodepoints`）——上游默认边界是纯 ASCII，CJK/全角标点不分词，双击选词与双击拖拽的词并集在中文混排输出里跨半行。残余边界：本表是标点分词而非 UAX #29 词切分，无标点的纯中文长句仍整句选中、emoji 与相邻汉字粘连（有意取舍，见表注释） |
| 粘贴 | `ghostty_terminal_paste`（bracketed paste 由 vt 处理） |
| 尺寸应答（XTWINOPS） | `OPT_SIZE` 回调：CSI 14/16/18/19 t 与 mode 2048 的应答源（嵌入式职责，不装则查询零应答）；网格读内核当前值（DECCOLM 如实反映），像素尺寸取字形度量 |
| DA 身份 | `OPT_DEVICE_ATTRIBUTES`：显式认领 VT520（conformance 65 + 特性 22，device_type 64）——内核应答本就是 VT4+ 级语义，身份对齐后下游等级分支（esctest2 getVTLevel、ncurses 协商）与内核行为一致 |
| 屏幕校验和 | `OPT_XT_CHECKSUM_REPORT`（默认关，对齐 xterm 默认开）+ `OPT_XT_CHECKSUM_EXTENSION = 23`（xterm checksumExtension 默认位：不取负/不计属性/不省空白/全码点） |
| 程序化改网格 | `OPT_RESIZE_WINDOW`（CSI 8 t / DECSET_DECCOLM 载体）：接受——回调只暂存，喂食块落定即应用（流序语义；inline resize 是对 vt_write 未文档化的重入，不采用）；只动网格 + PTY，不动 item 像素（渲染 letterbox，用户改视图重折算） |
| 标题（OSC 0/2） | `ghostty_osc_next / command_type / command_data` → SheetHandle.title |
| Bell（BEL） | `OPT_BELL` → bellReceived → 页签脉冲 + attentionBeep（§4.7 parity） |
| 剪贴板写（OSC 52/1337/5522） | `OPT_CLIPBOARD_WRITE`（同步回调，回调内 reply）→ QClipboard（§4.7 parity） |
| 剪贴板读（OSC 52 `?`/5522） | `OPT_CLIPBOARD_READ`（同步回调）→ granted 供读 / 否则 DENIED（§4.7 parity） |
| 桌面通知（OSC 9/777） | `OPT_DESKTOP_NOTIFICATION` → notificationReceived → HostNotifier → SystemNotifier（macOS 系统通知中心；非 macOS tray showMessage） |
| 进度（OSC 9;4） | `OPT_PROGRESS_REPORT` → progressChanged → SheetHandle busy/progressPercent/progressError；前台命令结束（`foregroundChanged` 回空）→ 终端复位进度态（issues-1210 issue_1） |

### 5.2 线程归属：默认 GUI 线程仿真

`ghostty_terminal_vt_write` 是纯内存操作（SIMD 加速解析），GUI 线程吃得下【推断，PR3 profiling 验证】。只有 profiling 证明仿真阻塞 GUI 时才拆独立仿真线程。

**背压合并（防事件队列洪泛）**：`yes` / `cat` 大文件时读线程毫秒级产出海量字节，若每块都投一个 queued invokeMethod，QMetaCallEvent 队列无界积压会饿死输入事件（Ctrl+C、关窗）并涨内存。因此读线程与仿真之间做**源端合并**：

- 读线程：`read` 到的字节追加进互斥锁保护的 `QByteArray` 累积缓冲；仅当「无在途通知」标志 false→true 时投**一次** `invokeMethod(session, drain, Qt::QueuedConnection)`。
- GUI 槽 `drain()`：`std::exchange` 一次取走全部积压，按 **≤64KB 一块**喂 `vt_write`；单轮消费到预算上限即让出事件循环（剩余再投一次 queued drain），让键鼠/关闭事件插得进来。64KB 是初始预算，PR3 压测调。
- 通知仍走 Qt 事件队列（receiver 销毁后投递自动失效，生命周期安全）；合并的是**数据**不是通知机制——这不是裸锁环形缓冲，是「累积缓冲 + 单飞通知」。

帧节拍：drain 落定后做一次 `render_state_update`（不是每块一次）；`frameReady` 的判据是 **dirty≠FALSE 或本轮喂过字节**，TerminalItem 接 `refresh()`（polish，GUI 线程建帧，§6.1）。渲染器不区分 PARTIAL/FULL——每帧全量重建实例缓冲，节点不携带跨帧差分状态。

**库的 dirty 不是「快照变没变」的完备信号**（探针实证）：只动光标态/默认色的序列——`DECSCUSR`、`CSI ?25l/h`、OSC 12、OSC 10——update 后 dirty 报 FALSE，快照里的 blinking / visible / 光标色 / 默认前景却已经翻了。只认 dirty，这类变化要等下一段可见输出才顺带进帧：blinking 光标的节拍器起不来（真窗终端自检 TS9 抓到）、光标藏了还画在屏上。所以喂过字节即视为「快照可能变了」，宁可多建一帧（隐藏时 `refresh()` 本就早退）。回归锚 session_test 第 9 条。

### 5.3 构建与 vendoring

- 锁定 `vt-1.0.x`（当前 1.0.2）；semver + SONAME 纪律，minor/patch 升级无需重链【文档】。
- CI 从签名源码 tarball + 离线 deps tarball 构建（minisign 验签）， pinned Zig 版本（1.0.x 要 0.17.x）；产物按平台 vendored 进 `third_party/ghostty-vt/<platform>/` 安装树。**日常开发不碰 Zig**。
- CMake：`find_package(ghostty-vt 1.0 REQUIRED)`，vendored imported target 由 **`steer-terminal` 静态库 PUBLIC 链接**（复杂度隔离施工第四项：PTY/探针/仿真/渲染/字体编译归属 `steer-terminal`，Steer 经 `target_link_libraries(Steer PRIVATE steer-terminal)` 传递获取，不再直链），`CMAKE_PREFIX_PATH` 指向 vendored 树。
- macOS：dylib 进 bundle Frameworks，`@rpath` 安装名修正；Windows：gnu ABI 构建的 `ghostty-vt.dll` + import lib，**MSVC 经 import library 链接，上游 CI 验证过**【文档】；Linux：**上游不发预编译**——源码 tarball 构建 `libghostty-vt.a` 静态库 vendored 进 `linux/lib/`（静态链接无运行期 so 部署、无 glibc 版本符号约束），构建参数与 sha256 台账见 `third_party/ghostty-vt/README.md`。
- Windows **aarch64 是 Tier 2**（构建未测试）【文档】——若 Win11 arm64 进支持矩阵需自测。

## 6. 渲染层（Qt Quick 公共 Scene Graph + 自定义材质）

### 6.1 管线

帧管线是**两相纯函数**：屏幕恒等于「最近一次 vt 快照」的函数，任何一侧都不携带跨帧差分状态。

```
frameReady / 闪烁相位 / resize / padding / 字体度量 / DPR 变化 / 滚动 / 选区 / preedit
   → refresh() = polish()                                  [GUI 线程]
   → updatePolish(): rebuildFrame() + update()              [GUI 线程：读快照、shaping、
                                                              光栅化、QTimer、updateInputMethod]
   → updatePaintNode(): node->setFrame(不可变帧, atlas 快照) [渲染线程只收值、上传、展开、绘制]
```

- **帧内容入口一律 `refresh()`，不直接 `update()`**：单独的 `update()` 只会让渲染线程再贴一遍旧帧。同一帧内的多次请求由 polish 合并成一次建帧。
- `updatePolish()`（GUI 线程，先于 sync）里 `rebuildFrame()`：`buildTerminalFrame` 读 render-state 快照、miss 的字素簇经 `GlyphAtlas` shaping + 光栅化，产出 `TerminalFrameData`（每 cell 一个 64B 实例）；`consumeFrame` 消脏（`render_state_clean`）、同步光标态（ImCursorRectangle、闪烁计时启停）；帧与 atlas 位图快照（`QImage` 句柄 + 代数）一起入库。末尾 `update()`。
- `updatePaintNode()`（渲染线程、GUI 阻塞期）只剩 `TerminalFrameNode::setFrame(m_frame, …, m_atlasImage, m_atlasVersion)`：atlas 代数变了就整幅重建纹理，然后把实例全量展开成顶点。**不读 vt 快照、不碰 GlyphAtlas、不启停计时器、不调 `updateInputMethod`**。
- **线程纪律有实证**：真实窗口下 `updatePaintNode` 是渲染线程（Qt 文档契约；offscreen 是 basic 渲染循环，全在 GUI 线程，暴露不出来）。早先帧在 `updatePaintNode` 里建：`consumeFrame` 的 `QTimer::start` 报 `QObject::startTimer: Timers cannot be started from another thread` 并静默失效——光标在真实窗口里从不闪烁。真窗探针（cocoa，同一份 main 分别链改造前后的 TerminalItem）：改造前计时器未启动、相位不翻转；改造后计时器在跑、相位正常翻转。`rebuildFrame` / `buildTerminalFrame` 入口有 Debug 线程断言。
- atlas 快照的线程安全靠 `QImage` 写时复制：每次建帧先放手上一帧的句柄（否则光栅化写 atlas 会触发整幅拷贝），建完重新取；纹理侧持有的旧位图在渲染线程上传期间不会被 GUI 线程改写（引用计数原子）。
- **隐藏即不建帧**：`refresh()` 在 `!isVisible()` 时直接返回（祖先不可见同样算隐藏）——后台页签的终端持续输出不付 shaping/光栅化，也不靠 polish 把窗口叫醒；`ItemVisibleHasChanged` 回到可见时无条件补建一帧（polish 相位先于 sync，回场首帧不空屏、不闪旧帧）。闪烁节拍器同样只在可见时跑。
- `TerminalItem : QQuickItem`（QML_ELEMENT，GUI 线程，ItemHasContents）+ `TerminalFrameNode : QSGNode`。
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

- **全程公共 API，零 GuiPrivate**：渲染核心只用 QQuickItem/QSGGeometryNode/QSGMaterial/QSGMaterialShader（+ qsb 烘焙的 .qsb），configure 时不再出现私有模块版本绑定警告；跟随 Qt 升级无私有 ABI 风险。代价：无 GPU 实例化（CPU 逐顶点展开，cells ≤ 数万顶点，代价可控）；atlas 没有子图更新面（`QSGPlainTexture::setImage` 私有），代数变化即整幅重建纹理（atlas ≤ 数 MB，仅键入产生新字形的帧发生）。
- **软件渲染后备下自定义 QSGMaterial 不可渲染**（`QT_QUICK_BACKEND=software`）【文档】。落地：TerminalSheet 检测到 software 后备（rendererInterface 报 Software——`QQuickWindow::graphicsApi()` 静态预判不把 scene graph 后端算进去，不能用作判据）即叠占位提示「终端需要 GPU 渲染」，但 session 照常跑（lifecycle/自检不依赖渲染）；不做 QPainter 软绘后备（双渲染器维护成本不值）。
- kitty graphics 图片协议：vt 层会解析，**v1 渲染器不画图片**（占位或忽略），v2 再接。

### 6.4 输入法（IME）与焦点接线

CJK 是核心用户群，IME 是 v1 必做项，不是 v2：

- `TerminalItem` 开 `setFlag(ItemAcceptsInputMethod, true)` + 焦点策略（点击/Tab 获焦）；KeyPress/KeyRelease 经 `ghostty_key_encoder` 编码写 PTY。
- `inputMethodQuery(Qt::ImCursorRectangle)`：返回**当前光标 cell 相对 item 的坐标矩形**——候选框跟随终端光标，不漂到屏幕左上角。`ImEnabled` / `ImHints`（关自动大写等）一并实现。
- `inputMethodEvent`：commit 串 → UTF-8 → `Pty.write`；preedit（组合中）文本 v1 在光标处做 overlay 渲染（渲染器叠加层），不进 vt 状态。
- IME 事件在 GUI 线程到达 TerminalItem，转发 session → pty，与键鼠同路径。
- **组合守卫**：preedit 非空期间到达的按键事件标 `composing`，`sendKey` 在边界丢弃。守卫在自己的这一层显式做，不交给库：composing 位对输出有无抑制，vendored 头文件没有承诺（只说「是否处在组合序列」）；当前库对 composing 事件零输出，input_test 把它作为行为记录钉住（真设该位，两种模式都零输出，不设则同一事件有输出）。没有这道守卫，候选框开着时原键会再进 shell 一次。（此处曾写成「探针实证 composing=true 照样出 0x20、库无输出抑制」——那条断言其实从未设过该位，review rv_81RDQ6 指出后真设位实测，结论相反。）
- **隐藏即交还键盘焦点**：item 变不可见且持活跃焦点时 `setFocus(false)`——Qt 文档明言不可见 item 继续收键盘事件并保留焦点，切容器后键击会落进看不见的 shell。交还触发 `ItemActiveFocusHasChanged` → `updateFocusReporting`，mode 1004 的焦点离场照常上报；回场聚焦仍由 `shown → forceActiveFocus()` 承担（真窗自检 TS9 断言切换容器后焦点撤离、切回续用）。
- **⌘V 遇图片-only 剪贴板**（macOS）：没有文本可粘，改投一对物理 `⌃V`（press+release 成对，同次 ⌘V 内发完）——Claude Code 一类 TUI 的图片粘贴触发键是 control+v（kitty 协议下编码 `CSI 118;5u`，legacy `0x16`）。⌘V 自身的 release 走 `m_consumedShortcut` 记账对称吞掉。

### 6.5 输入映射（键盘 / 鼠标 / 焦点）

键鼠映射是**纯函数**：`TerminalItem::mapKey / mapModifiers / unshiftedCodepoint / mapKeyEvent / mapMouseButton` 不读实例状态，产出 `TerminalSession::TerminalKeyEvent` 值对象（原 `sendKey` 五个叠加默认参的形态到此为止，再添字段一律进 struct）；`sendKey` 只负责编码与写 PTY。回归分三层断言：纯函数输出、编码器直接行为矩阵、经真实 PTY 的端到端闭环（`input_test`，§12）。实现依据只有 libghostty-vt 头文件、Qt 文档与 kitty 键盘协议规范。

| 项 | 规则 | 依据 / 实证 |
|---|---|---|
| 已消费修饰（consumed mods） | kitty 规范语义：被文本生成消费掉的修饰不再上报。macOS：Option 产字（Option+A → "å"）→ 消费 ALT，无字的 Option 组合（Option+Left / Option+Backspace）不消费；Windows/Linux：AltGr（`GroupSwitchModifier` 在场，或 Ctrl+Alt 与布局文本同来）→ 消费 CTRL\|ALT，裸 ALT 不消费；Shift **仅当其余修饰都已消费、且文本首码点 ≠ 无 Shift 码点**才算被消费 | 编码器探针：kitty disambiguate 下 Shift+A 不标消费，发出的是 `CSI 97;2u` 而不是 "A"——开了 kitty 协议的 TUI（Claude Code）里大写字母和上档符号全打不出来。Shift+Space 文本同字，不消费：legacy 0x20、kitty `CSI 32;2u`，应用能绑 Shift+Space（与 kitty 一致）。⌃⇧A 不消费 Shift，照常 `CSI 97;6u` |
| 消费的落点 | `sendKey` 在边界按 `mods & ~consumedMods` 送编码器，consumed 照常上报 | vendored legacy 路径的 ctrl 映射不采纳 consumed（探针：mods=CTRL\|ALT + consumed=CTRL\|ALT + text "@" → 0x00 垃圾码），只在 encoder 侧掩不掉；边界掩码后德语 AltGr+Q 在两种模式下都送 "@" |
| 布局文本 | 只有「非空且无 C0/C1 控制符」的 text 才算产了文本 | macOS ⌃C 的 text 是 `"\x03"`：不剥掉则被当成 produced，ctrl+c 在 legacy 下编成 `CSI 3;5u`（C0 形态文本也违反 vendored `set_utf8` 契约） |
| 小键盘 | `Qt::KeypadModifier` 在场的数字/运算/回车 → `GHOSTTY_KEY_NUMPAD_*` 物理键位，丢弃布局文本 | kitty 闭环回显 `CSI 57400u`（NUMPAD_1 专属号）。macOS 方向键也带 KeypadModifier，查表落空回主区映射 |
| 键表补齐 | F13–F25、PrintScreen / ScrollLock / Pause、AltGr → ALT_RIGHT | — |
| 鼠标 | 左 / 中 / 右 / 前进 / 后退五个键全收；只有左键做选区，其余按键在跟踪模式下编码；垂直滚轮转发给跟踪 TUI 时清选区（TUI 滚动是清屏重画，文字锚定的选区会陈旧地钉在屏位——与键盘滚动清选区同语义） | SGR 闭环：中键 `<1;…M`、右键 `<2;…M`、后退 `<128;…M`、前进 `<129;…M`（X11 编号） |
| 滚轮 | 跟踪模式下纵向 → button 4/5、横向 → button 6/7（`MouseWheelFlow`，press+release 成对）；纵向无跟踪落本地滚回，横向无跟踪零动作 | SGR 闭环 `CSI <66;…M` / `CSI <67;…M`；无跟踪返回 false |
| 焦点上报（mode 1004） | 有效焦点 = item 活跃焦点 **且** 宿主窗口活跃（`activeFocusChanged` 与 `QWindow::activeChanged` 两路边沿汇到 `updateFocusReporting`，按值去重）；只在终端自己开了 1004 时发 `CSI I` / `CSI O` | Qt 在窗口失活时保留 activeFocus，单查 `hasActiveFocus` 会让后台窗口里的终端抢报；对没开 1004 的 shell 命令行，CSI I/O 是纯垃圾注入 |
| RESET（`ESC c`） | `OPT_RESET` 回调清 OSC 标题源并重发布；cwd 源保留 | terminal.h 契约：TITLE/PWD_CHANGED 不为清空补发；进度态由库前置的 REMOVE 回调落定 |
| TERMINFO_NAME | 铸成 `TermProfile::term()` | XTGETTCAP TN 应答与 `$TERM` 同一身份（闭环回显 `xterm-256color` 的十六进制） |

## 7. Sheet 集成

### 7.1 注册表（AppRegistry.surfaceSpec / manifest 声明）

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

- SheetHost 按 sheetId 常驻：切容器/切页签不销毁终端，子进程继续跑。TerminalItem **隐藏即不建帧**（§6.1）：不可见期间 `refresh()` 直接返回，PTY 输出照常进 vt，只是不付 shaping/光栅化、不请求窗口出帧；回场时补建一帧。
- 不驱逐（定案，与 session 同款）：容器切换永不终止终端进程，body 常驻无数量上限；终端进程的终点只有显式关闭/归档/退出（drain）与自然退出。终端进程是用户自有进程，保活成本由用户掌控。

### 7.5 入口与标题

- 入口三处 + 空容器按钮，与「对话」并列（newSheetMenu 同款 objectName 惯例，自检逐个查）。
- cwd = 容器所属项目目录（与 session 同款查询）；params 形状 `{ cwd?, shell? }`，kind 自释义。
- 标题：**OSC 0/2 显式 > 前台命令行 > cwd 缺省**（TerminalSession 三源合成，#5 重做）。cwd 缺省：start 时以 cwd basename 起底，OSC 7 跟随更新；前台命令行取组首进程完整 argv 归一化（argv[0] basename、单空格连接、折叠空白、剥离控制字符），超 32 字符截断加「…」；前后台跳变双向清 OSC 源（归因启发式：只认当前主体在场期间发的 OSC——命令在跑期间发的照常入库并优先外显，空闲期 shell 发的空闲期生效、起跑命令时清除不带入运行期）回落 cwd 缺省。合成结果经 `handle.title` 上报（属性上报协议，last-writer-wins 不变）；全空时缺省「终端」。
- **启动防线**（`TerminalItem::start`）：网格达下限（20×6）才真正 spawn——全屏 TUI 在极小网格 spawn 会错初始化。item 尚无几何时折算出的网格是占位的 1×1，请求挂起等布局送来真实网格；达下限立即起（正常路径无附加延迟——实测 `Component.onCompleted` 时几何已到，起跑网格就是最终网格）。三条出路：① 达下限即起；② 几何已到但网格不足（极小分栏、布局动画中）：网格稳定 150ms 后按当前网格起，极小分栏不必白等兜底期；③ 几何迟迟不到：2s 到点按当前网格（钳 ≥1）强起，页签不永远停在「启动中」。回归锚 item_test 组 1（四条路径各有断言）。
- **失败可见**：`TerminalSession::failed` 透传为 `TerminalItem::failed`，sheet 落 `startError`——spawn 失败（壳路径不存在等）时 started 永远不来，占位常驻但文案换成失败原因；关页签走 onProceed 的「从未起跑」分支，proceed 一到即 done，不空等 exited（真窗自检 TS10）。此前 failed 接到哪儿都没有，失败页签永远停在「启动中…」。
- 启动空白期占位（§7.2 补）：真实终端路径先异步解析登录 shell 环境 + TERM/terminfo 探针（§4.1/§4.7），起跑前画面叠狐獴「思考中」+「终端启动中…」占位（`terminalStartupPlaceholder`），`sessionStarted` 即隐；software 后备占位（§6.3）声明在其上层，两占位同现时 software 语义优先。狐獴经语义图标单源画：`meerkat-thinking` 的 path d 登记在 `@steer/icons`（`icons/src/registry.ts` → 生成 `Glyph`），`Glyph { tint: Theme.mutedForeground }` 随明暗主题翻面。直接加载 SVG 行不通——`stroke="currentColor"` 在 Image 下没有 CSS 上下文，Qt SVG 兜底成黑（暗色主题隐身），`layer + MultiEffect` 着色也救不了（colorization 保源亮度，黑线稿仍是黑，读回像素实证）；同步 XHR 读 qrc 换色则被 Qt 默认禁掉（file/qrc）。真窗自检 TS10 断言明暗两套主题下狐獴像素都落在底色↔tint 的颜色盒内。

## 8. 线程模型总览

| 线程 | 职责 | 不做 |
|---|---|---|
| 读线程（每 PTY 一个） | 阻塞 read，字节经 queued invokeMethod 投递 | 不碰 vt、不碰 QML |
| GUI 线程 | vt write / render_state_update / 建帧（`updatePolish`：读快照 + atlas shaping/光栅化 + 计时器 + updateInputMethod）/ 键鼠编码 / 终止编排 / OSC 标题 | 不做阻塞 IO |
| 渲染线程 | `updatePaintNode`（GUI 阻塞期）：收不可变帧与 atlas 位图快照 → 建纹理、展开顶点、draw | 不读终端状态、不碰 QFont、不启停 QTimer、不调 updateInputMethod |

与 Qt Quick Scene Graph 官方契约（item 在 GUI、`updatePaintNode` 在渲染侧且 GUI 阻塞）严丝合缝，不发明新线程模型。契约的另一半同样要守：`updatePaintNode` 里「只用带 QSG 前缀的类」——建帧曾放在那里，真实窗口（threaded 渲染循环）下 `QTimer::start` 跨线程静默失效（§6.1 的实证）。QuickMirror EditorView 走 QQuickItem 原生 `updatePaintNode` 场景图通路，不引入跨线程 UI 引擎触点。

## 9. v1 范围

**做**：文本渲染（ASCII/CJK/emoji fallback）、光标（block/bar/underline + 闪烁）、选区 + 复制、滚回滚动、resize、OSC 标题、bracketed paste、键鼠编码、**IME（commit + 候选框跟随 + preedit overlay）**、graceful 终止、三平台 PTY、TERM/COLORTERM 环境注入。

**不做（v2+）**：kitty graphics 图片、shell integration（语义提示接线）、ligature、终端内搜索 UI、关闭时前台作业询问、字体配置 UI、URL 检测点击、实例级 restore 覆盖、OSC 52 读的 ask 询问 UI（§4.7 parity：现状 fail-closed DENIED）。（注：macOS 原生通知中心接驳已由 issues-1208 issue_6 落地）

## 10. 风险与未验证

| 项 | 状态 | 缓解 |
|---|---|---|
| 子进程 ctty 获取 | 【实测】macOS posix_spawn 配方对 zsh 不成立（恒 ??），已改 fork+setsid+子进程 open slave（§4.2）；Linux posix_spawn 待实机 | ptysize_test ctty 相位固化；PR2 补 Linux 实机 + 交互式 Ctrl+Z / vim 挂起恢复 |
| ConPTY 销毁顺序与 drain 行为 | 【先例】未本机验证 | PR2 spike：起 `ping -t` 类持续输出进程验证关闭不卡死 |
| GUI 事件队列洪泛（yes/cat） | 设计已防（§5.2） | 源端合并 + 单飞通知 + 64KB 让出；PR3 压测验证输入不饿死 |
| GUI 线程仿真吞吐 | 【推断】 | PR3 profiling：`yes` / 大文件 cat 压测，阻塞再拆线程 |
| IME 候选框定位 / preedit | v1 必做（§6.4） | ImCursorRectangle + overlay；PR4 中文输入目视验收 |
| 自定义 QSGMaterial 依赖场景图批渲染契约（合批/zorder） | 【文档+实证】 | 渲染器单模块隔离；BATCHABLE 烘焙；深度路径/画家算法模式均实证 |
| Windows arm64（Tier 2） | 【文档】 | 进支持矩阵时自测 |
| atlas 性能（4K + DPR2） | 【推断】 | PR4 压测：满屏滚动帧时间 |
| Zig 工具链进 CI | 一次性成本 | 签名 tarball + 离线 deps，产物 vendored |
| shaping 正确性（字素簇/宽字符） | 自研厚度 | PR4 夹具：录制字节流 + 期望格子断言 |
| 子进程启动时 winsize 为 0×0（macOS slave 首开归零） | 【实测】已修（§4.2） | ptysize_test 20 连发 + pty_test 相位 7 固化回归 |
| 子进程无控制终端 → 内核 SIGWINCH 无处投 → 全屏 TUI 不随 resize 重绘（macOS） | 【实测】已修（§4.2） | ptysize_test ctty 相位（zsh 子进程 ps tty 不得 ??；RED=main 恒 ?? / GREEN=fork 补 ctty）+ item_test spawn 失败透传 |
| 建帧跑到渲染线程（真实窗口 threaded 渲染循环） | 【实测】已修（§6.1） | 帧只在 updatePolish 构建 + Debug 线程断言；真窗终端自检 TS9（blinking 节拍器探针）覆盖渲染线程路径，`make terminal-tests` 每次都跑 |
| 只动光标态/默认色的输出不置 dirty（DECSCUSR、光标显隐、OSC 10/12） | 【实测】已修（§5.2） | 发帧判据改为「dirty≠FALSE 或喂过字节」；session_test 第 9 条 + TS9（内容静默后单独发 `CSI 5 q`） |
| offscreen 下场景图落 software 后备 | 【实测】 | 终端渲染器在 offscreen 自检里根本不出帧：像素与线程纪律只能靠 cocoa 的 render_test 双 DPR 腿 + 真窗终端自检（`make terminal-tests` 的 2–4 段），CI macOS 腿已接 |
| GitHub 镜像 CI 现状 | 【实测】main 即红 | macOS 腿红在 SCRIPTED 自检组、Linux 腿红在 `bun test`（且 Linux configure 因 ghostty-vt 未 vendoring 而 FATAL_ERROR）——均与终端无关、先于本 PR 存在 |

## 11. 分阶段落地（每阶段独立 worktree + PR，已全部合入）

| PR | 内容 | 验收 |
|---|---|---|
| 1 | vendored libghostty-vt + CMake 接线 + LICENSE 文本 | 三平台 configure/build 过；smoke 打印 headers/library 版本一致 |
| 2 | Pty 层（Linux posix_spawn / macOS fork + ConPTY + Job Object + 销毁顺序） | macOS ctty/SIGWINCH 已固化回归（ctty 相位）；Linux 实机 + ConPTY 销毁 spike；loopback 单测（echo/resize/terminate）；pty_test |
| 3 | TerminalSession vt 接线（GUI 线程仿真 + 队列投递 + OSC） | 录制字节流确定性单测（session_test）；profiling 报告 |
| 4 | GlyphAtlas + TerminalRenderer + TerminalItem | 视觉自检（render_test 像素断言）：ASCII/CJK/emoji/选区/光标/滚动；输入与 IME 在 PR4b |
| 5 | Sheet 集成（registry/host/lifecycle/入口）+ 文档入册 | TERMINAL_SHEET 组（注册/lifecycle/入口/持久化/software 后备）；`make lint && make selftest-all` 绿 |
| 6 | 终端统一（PTY winsize + 呈现纯函数化 + 输入移植 + 启动防线 + 测试门禁） | ptysize_test / input_test / render_test 双 DPR 腿 / 真窗终端自检 / `make terminal-tests`（§12） |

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
- **单测**：vt 字节流夹具（确定性，不依赖真实 shell，session_test）；Pty loopback（`/bin/sh -c` / `cmd /c`，pty_test）；ctty 绑定 + SIGWINCH 投递回归（macOS fork 补 ctty，ptysize_test ctty 相位固化）；渲染像素断言走 QQuickRenderControl + OpenGL 离屏 FBO 读回（render_test 像素组，全程公开 API）。剪贴板快捷键（#11）在 render_test 断言平台映射（macOS ⌘C/⌘V/⌘A 由 `QKeySequence` 标准键识别，物理 ⌃V 不误触、⌃C 继续送 SIGINT；非 macOS Ctrl+Shift+C/V + Shift+Insert），并在 offscreen 平台跑端到端（进程内剪贴板，不碰系统剪贴板）。修饰键物理键位映射（#11 后续）在 render_test 断言平台守卫：mapModifiers（macOS 物理 ⌃ 报 Meta→CTRL、物理 ⌘ 报 Control→SUPER、修饰键本体 Key 随同交换）、`unshiftedCodepoint` 表（与 mapKey 同一张 kQtKeyTable）、端到端三道：物理 ⌃A 进 tty（legacy ECHOCTL 回显 ^A）、kitty 协议 fixture（`CSI > 1u` push 后 ⌃A 按 CSI 97;5u 编码）与合成 Ctrl+C（⌘C 无选区）在协议下按 CSI 99;5u 编码。
- **终端测试一条命令 `make terminal-tests`**（CI macOS 腿同命令，`BUILD_DIR` 可覆写）：① ctest 终端注册组（pty / ptysize / session / env / experience / title / osc_wiring / input / item / render 帧逻辑组，全部 offscreen、无 GPU 依赖，随 `ctest` 步骤跑）；② `render_test --dpr 1`；③ `render_test --dpr 2`——像素组经 QQuickRenderControl + GL 离屏 FBO 读回，`--dpr N` 把有效 DPR 钉在恰为 N（不等则改 `QT_SCALE_FACTOR` re-exec 自身；cocoa 实测 `QScreen::devicePixelRatio` 已含 scale），宿主显示器是 1× 还是 2× 都跑得出同结论；④ 真窗终端 sheet 自检（cocoa，本地会弹窗约 1 分钟）。像素腿与 ④ 必须 cocoa：offscreen 建不了 GL 上下文，且是 basic 渲染循环、场景图落 software 后备。
- **render_test 像素组的新钉**（两腿全量）：Stage A 与每个尺寸上的网格折算断言 `cols·cellW ≤ 可视宽 < (cols+1)·cellW`（抓 DPR 双算）；Stage F 全屏 TUI 夹具（`fixtures/fullscreen_tui.sh`：按真实 winsize 画满幅——四边框、logo 块、输入框、`fixture <rows>x<cols>` 水印，SIGWINCH 重画）经真实 PTY 回放，断言「子进程眼里的尺寸 == item 网格 == 可视像素」，并在放大/缩小两条缩放腿上重断；Stage G 隐藏即不建帧（自身隐藏与祖先隐藏两条路径：帧与 atlas 代数都不动，回场补建）。故意删掉夹具的底边框行，三条尺寸的底部两角全部按「读回色 / 期望色 / 格位」报红。门禁自身的口径（review rv_81RDQ6）：DPR 腿的 re-exec 父进程先看子进程 `exitStatus()` 再透传退出码（被信号收掉的崩溃不得报成绿）；像素组任何提前退出都经作用域守卫拆除 harness，并留一行 `SKIP 像素：自「…」起的阶段未执行` 说明哪些阶段没跑。
- **其余新测试**：`ptysize_test`（130×100 网格 20 连发 `stty size`，抓 winsize 首开归零）；`input_test`（117 项：纯函数映射、编码器行为矩阵、焦点/kitty/legacy/鼠标经真实 PTY 的闭环、RESET、XTGETTCAP TN、IME 组合守卫）；`item_test`（macOS 上 23 项：启动防线四条路径、⌘V 图片转发、文本粘贴回归锚、spawn 失败透传；进程内置 `STEER_PI_NO_LOGIN_ENV=1` 隔离登录 shell 探针，组 2 只在 macOS 编译）；`session_test` 第 9 条（dirty=FALSE 的输出也发帧）。
- **自检新组**（`STEER_SELFTEST_TERMINAL_SHEET=1`，并入 `make selftest-all`，offscreen；真窗形态由 `make terminal-tests` 第 ④ 段跑）：聚焦注册/lifecycle/入口/持久化语义——三处入口 objectName 探针、经入口 instantiate 断言 kind/hosting/restore/forceHook、graceful close 走 drain（needsTime → proceed → terminate → exited → done → 摘页签 → 自动归档）、forceHook 兜底（trap 脚本吞 SIGHUP/TERM，宽限到点强释 + SIGKILL 清场）、不驱逐（再开 5 个容器切换后 pid 断言存活；显式归档后无残留）、restore never 投影滤除（落盘文件无 terminal 描述符）；Makefile 另以 `QT_QUICK_BACKEND=software` 重跑本组（software 后备下 session 照常跑、占位叠显）。TS9–TS10 只有真窗才验得到本意：TS9 的 blinking 节拍器探针在旧管线下因帧建于渲染线程、`QTimer::start` 跨线程失败而起不来（offscreen 是 basic 循环，两种管线都能过）；TS10 的狐獴着色像素与「隐藏即交还焦点」同理。格子内容的像素验证归 render_test/session_test，不在本组。
- **目视验收**（PR4/5 交付时附）：`make dev` → 侧栏项目「+」→ 终端；验收点：vim/htop 全功能、中文退格不半个字、拖拽 resize 不闪、关页签不残留进程（`ps` 验证）、切容器回来会话还在。

## 13. 定案记录

- 三层解耦：PTY / VT 仿真 / 渲染各自可替换；仿真是状态机不是「内核」，渲染器只消费快照。
- PTY 自持 clean-room，否 ptyqt（停更 + Qt5 + WinPty 优先）与一切 GPL 候选。
- Unix 启动：Linux 用 posix_spawn，否 forkpty 与 fork+posix_openpt（换名不换 fork，不解决锁继承）；**macOS 用 fork**（posix_spawn 的 file actions 与 SETSID 先后不可赌，addopen 拿不到 ctty），子进程内仅 async-signal-safe 调用后立即 execve；ctty 靠子进程 setsid 后自己 open slave 获取，不靠父进程 dup2。
- IUTF8 + VERASE=0x7f；termios/winsize 在 spawn 前设好。
- macOS ctty 是 SIGWINCH 投递的前提（无 ctty 则 tty 无前台进程组，内核随 TIOCSWINSZ 的信号无处投，全屏 TUI 不重绘）；早期「posix_spawn SETSID + addopen 自动获 ctty」的 spike 结论只对 /bin/sh 成立、对 zsh 不成立，已被 ctty 回归锚推翻并修正（§4.2）。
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
- v1 不做：kitty graphics、shell integration、ligature、搜索 UI、前台作业询问、字体配置、OSC 52 读 ask UI（fail-closed DENIED 顶位，§4.7 parity）。（注：macOS 原生通知中心已由 issues-1208 issue_6 落地）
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
- PTY winsize 自 spawn 起即正确（2026-12-10）：临时 slave 以 `O_CLOEXEC` 打开并持有到
  `posix_spawn` 返回才关——macOS 在「slave 全关后首开」时清 winsize（§4.2），
  子进程第一条指令读到的就是请求的行列。否决「spawn 后对 master 补一次
  TIOCSWINSIZE」：仍是和快子进程赛跑。回归锚 ptysize_test（20 连发）+ pty_test 相位 7。
- 呈现层纯函数化（2026-12-10，§6.1）：帧只在 GUI 线程 `updatePolish` 构建，
  `updatePaintNode` 只收不可变帧；渲染节点每帧全量重建、不携带跨帧差分状态；
  帧内容入口一律 `refresh()`。隐藏即不建帧，回场补建。选区变化自己请求重建
  （原先 press/drag 后没有任何重绘请求：静止画面上拖选区不出高亮，要等下一次
  输出或闪烁才显形）。
- 单一终端链，否决 Kwi（ghostty-qt / ghostty-qt-quick，LGPL）二代路线（2026-12-10）：
  ① 封装层缺四个一致性门禁依赖的嵌入式回调（OPT_RESIZE_WINDOW、
  OPT_XT_CHECKSUM_REPORT / EXTENSION、OPT_CLIPBOARD_READ），terminal 句柄私有，
  不 fork 补不上；② `TerminalItem2::syncGridSize` 把逻辑像素的 cell 尺寸当成
  设备像素用，Retina 上 vt 网格是可视容量的 2 倍（实测 115×41 的 vt 只装得下
  约 57×20）；③ 其渲染节点按 row identity/version 跨帧差分，多出一类「漏一次
  同步就永久粘住」的失败面（排查期未能在隔离复现里证实它是「大窗口首启顶部
  行缺失」的成因，根因未立）。自有会话层直连 libghostty-vt、回调齐全，
  一致性 411/567 与 nsh-pi 基线一致——保留自有链，把二代里验证过的行为逐项
  移植进来（输入映射、启动防线、测试门禁）。实现只依据 libghostty-vt 头文件、
  Qt 文档与 kitty 键盘协议规范，不读不抄 Kwi 源码（clean-room）。
- 输入映射收口为纯函数（2026-12-10，§6.5）：`mapKeyEvent` 产出
  `TerminalKeyEvent` 值对象，`sendKey` 只编码不判定。已消费修饰按「字变了才
  消费」判定——macOS Option 产字消费 ALT、Windows/Linux AltGr 消费 CTRL|ALT、
  Shift 仅当它是唯一剩余修饰且文本首码点变了才消费。否决「Shift 永不消费」：
  编码器探针实证 kitty disambiguate 下它把大写字母编成 `CSI 97;2u`。消费在
  `sendKey` 边界掩码而不只上报 encoder，因为 vendored legacy 路径的 ctrl 映射
  不采纳 consumed。焦点上报取「活跃焦点且窗口活跃」，并按 1004 模式门控。
  IME 组合守卫在 `sendKey` 边界丢弃，不依赖 encoder 的 composing 位——库对
  该位的行为头文件未承诺（当前实测零输出），守卫在自己这层显式做。
- composing 位的库行为以实测为准（2026-12-10，review rv_81RDQ6 纠正）：此前
  注释与本文写「探针实证 composing=true 照样出 0x20、库无输出抑制」，而
  input_test 里那条断言从未真设过该位。真设位实测：当前库在 kitty 与
  legacy 两种模式下对 composing 事件都零输出（不设位则同一事件有输出）。
  `sendKey` 的边界拒收保留——它不依赖库行为（头文件未承诺），库变了也
  照样拒收；测试改为把库的实测行为作为记录钉住，并配一条不设位的对照。
- 发帧判据不看库的 dirty（2026-12-10，§5.2）：dirty≠FALSE **或**本轮喂过字节
  才算「快照可能变了」。库对 DECSCUSR、光标显隐、OSC 10/12 恒报 dirty=FALSE，
  只认它会让 blinking 节拍器起不来、藏了的光标还画在屏上。子代理在自检里把
  光标样式与内容输出配对来绕开这个缺口，评审不予接受：修产品代码，夹具改成
  内容静默后单独发 `CSI 5 q`，打在缺口本身上。
- 启动防线三出路（2026-12-10，§7.5）：达下限即起 / 小网格稳定 150ms 即起 /
  无几何 2s 兜底。否决「不足下限一律等满 2s 兜底」：极小分栏每次开终端都
  白等 2s，是纯 UX 倒退；网格稳定这个信号已经能把「布局还在动」和「就是
  这么小」分开。
- ⌘V 图片-only 剪贴板投一对物理 ⌃V（press+release 同次发完），不为它新增
  转发态——⌘V 自身的 release 由既有 `m_consumedShortcut` 记账对称吞掉。
- 狐獴占位走语义图标单源（2026-12-10，§7.5）：`meerkat-thinking` 登记进
  `@steer/icons`，QML 侧用 `Glyph` 取主题色。否决 `Image + MultiEffect`：
  colorization 保源亮度，黑色线稿着不上色（读回像素实证）；否决同步 XHR
  读 qrc 换色：Qt 默认禁 file/qrc 的 XHR。描边宽随注册表规则（24 盒 1.8，
  资产是 2）。
- 测试门禁（2026-12-10，§12）：`make terminal-tests` 四段（ctest 终端组 /
  render_test DPR 1 腿 / DPR 2 腿 / 真窗终端自检），进 CI macOS 腿。全屏
  TUI 夹具是合成脚本而不是 Claude Code 的现场字节流——现场 dump 带本地路径
  与会话标识、且只是残缺的首帧，不适合入库；合成夹具建模同一契约（信任
  winsize、画到四条边）。
