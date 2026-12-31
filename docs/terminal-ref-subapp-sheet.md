# Terminal reference：宿主-子应用架构与 Sheet 集成详设

> 适用：`subapps/terminal.ts`、`src/backend/terminal/*`、`Steer/TerminalSheet.qml`、`SheetHost/SheetHandle/SheetLifecycle` 接线。
> 依据：`docs/subapp-framework.md`、`docs/sheet-handle-protocol.md`、`docs/sheet-termination-protocol.md`、`docs/terminal-architecture.md`（v1 历史参考）。

## 1. Manifest（`subapps/terminal.ts`）

保持现有 surface 声明不变：

```ts
export default {
  schemaVersion: 1,
  id: "terminal",
  version: "0.1.2",
  surfaces: [{
    kind: "terminal",
    hosting: "qml",
    restore: "never",            // D4：重启不恢复终端 sheet（仅 titleCache 静态标题）
    termination: "graceful",
    graceMs: 5000,
    title: "终端",
    glyph: "terminal",
  }],
  runtime: { type: "native" },   // C++ 进程内（TerminalService 属应用侧）
  capabilities: [],              // 无 host capability；链接打开走既有 ShellBridge/QDesktopServices 策略
  // 可选（若本期落地 shell integration 开关）：settings 分区，见 terminal-ref-shell-integration.md §5
  // settings: { sections: [{ id: "terminal", title: "终端", fields: [
  //   { key: "marks", type: "string-set", label: "在以下 shell 标记命令", default: [],
  //     enumValues: [pwsh, powershell, cmd, gitbash, wsl, zsh].map(...) },
  // ]}]}
} satisfies SubAppManifest;
```

- 不新增 hosting / kind / 多 tab；不改 `SheetHost.qml` 的 `terminalC` 适配器结构（`kind→Component` 显式表 + manifest drift 守卫保持绿）。
- `restore: never` 的落盘过滤（`Workspaces` 持久化投影）保持；`titleCache` 仍由框架负责。
- 宿主边界：`host/` 不 include terminal 头；terminal 可 include 宿主公共品（`LoginShellEnv.h` 已在白名单）。`TerminalService` 定义在应用侧，不进 `src/backend/host/`。

## 2. Runtime：native（进程内服务）的归属与生命周期

### 2.1 `TerminalService`（进程级单例，应用侧）
- 首次需要终端时懒初始化（静态对象/`Q_GLOBAL_STATIC`，无后台线程本身）。
- 职责：
  - `ensure(sheetId, TerminalCreate{cwd, shell, cols, rows, env…}) -> TerminalHandle`：已有 authority → 复用（容器切回/重新显示），否则创建；
  - `remove(sheetId, graceMs)`：终止该 terminal 的 PTY（复用现有 `Pty::terminate` 顺序），释放 authority 与所有视图；
  - `attachView(sheetId, TerminalConfig, observer=false) -> TerminalSession`（视图会话，由 `TerminalItem` 持有）；
  - 查询/改名/读数（`snapshotText`, `readRows`, `title` 等）供 UI / 自检 / 未来 harness；
  - `shutdown()`（应用退出兜底）：对所有 terminal `remove(..., 0)`。
- **与 Sheet 生命周期映射**：
  - sheet 创建/首次显示 → `ensure`（authority + 视图）→ 启动占位直到首帧/`started`；
  - sheet 隐藏（容器切换）：不销毁、不 remove；`TerminalItem` 隐藏不建帧，session worker 继续消费（选配 idle-detach 见 vt-session ref §6）；
  - sheet 真正关闭/归档/项目移除/退出 → 走 `SheetLifecycle`（§3），proceed 后 `remove`；
  - 自然退出（shell exit）：`TerminalSession` 的 `SessionStatus::Exited` → 现有 TerminalSheet 逻辑（idle 时 `closeSheetById`）保持；authority 在 remove 时释放。
- 应用层单例与测试隔离：自检/单测可通过 `SteerService` 测试钩子重置（或 service 以 `unique_ptr` 注入 `TerminalItem` 的 owner）。建议 `TerminalService::instance()` + `resetForTests()`（仅测试）。

### 2.2 启动与占位（保持现有 TerminalSheet 行为）
- `TerminalItem::start(shellPath, cwd)` 保留：网格最小下限 20×6（三条出路：达下限即起 / 网格稳定 150ms / 2s 强起）、全屏 TUI 不错初始化。
- 新流程：`start` → 请求 service `ensure`（同步拿到 authority/视图或异步就绪）→ 通知 `started`（`sessionStarted` 置 true）→ 占位隐去。若 `ensure` 失败 → `failed(reason)` → `startError` 占位。
- 现有占位：狐獴「思考中/终端启动中…」、software 渲染后备占位（优先显示）、spawn 失败占位 —— 全部保留。

## 3. Sheet 协议接线（保持不变，按新层重接）

### 3.1 SheetHandle（`Steer/SheetHandle.qml`，写侧在 `TerminalSheet.qml`）
- `handle.title`：来自 authority `ProcessInfo.title`（OSC 0/2 权威）+ 前台命令行/ cwd 三源合成保持现有策略（**单源**：以 authority 的 title/foreground/cwd 为准；视图 VT 的 `TitleChanged/PwdChanged` 事件不再驱动标题，避免双写冲突）；经 handle 写入口的卫生（去控制字符、trim、>200 截断）。
- `handle.busy` / `progressPercent` / `progressError`：视图侧 `OPT_PROGRESS_REPORT`（Steer 超集）→ 现有 `TerminalSheet.onProgressChanged` 逻辑不变；前台命令结束由 authority `ForegroundProcessChanged`（或视图 foreground 机制）复位。
- `handle.bellAt` + `activityBeep`：视图 `OPT_BELL` → 现有逻辑。
- `onNotificationReceived` → `HostNotifier.notifyTerminal`：视图 `OPT_DESKTOP_NOTIFICATION`（Steer 超集）保持。
- 其它（`waiting/unread/failed/lastActiveAt/icon`）不变或不用（failed 沿用现有 startError/软件后备）。
- 不新增 handle 字段。

### 3.2 SheetLifecycle（`Steer/TerminalSheet.qml`，已有状态机）
| reason | 裁决 | 后事 |
|---|---|---|
| close / archive / quit / project-removal | `needsTime()`（v1 不查前台作业、不问用户；与现文档 §7.3 一致） | `proceed(graceMs)` → `TerminalService::remove(sheetId, graceMs)` → authority 按现有 `Pty::terminate` 逻辑结束（SIGHUP/关闭写端/宽限/`kill(-pgid)`/`SIGKILL`）→ `exited` → `done()` |
| forceHook | — | `TerminalService::remove(sheetId, 0)` 立即强释 |
| 自然退出 | 走现有 `exited → closeSheetById` | 资源回收 |

- `quit` 由编排侧覆盖 graceMs=3000；其余用 spec.graceMs=5000。
- `remove` 必须幂等（forceHook 可能接在 proceed 之后）。
- 现有 `terminal-architecture.md §7.3/§8` 的「不驱逐、隐藏不建帧、不查前台作业」实践保持。

### 3.3 入口与标题
- 入口三处 + 空容器按钮（`objectName` 自检探针）不变；cwd = 容器所属项目目录（`params { cwd?, shell? }`）不变。
- 标题三源合成改为读 authority：`custom_title`（改名，见 §4）> OSC title / 前台命令行 > cwd 缺省（`ProcessInfo.cwd`/title）。前台命令行来自 `ForegroundProcessChanged`（Steer 现有 Pty foreground 检测保留在 authority/PTY 层；Windows 无检测保持现状）。

## 4. 未来：harness 的 observer 视图（D6）

- **能力（本期实现）**：
  - `TerminalAuthority` 支持 `role = controller | observer` 的订阅：observer 收到 `attached/replay/resized/exit/title/foreground` 与输出流，但 `input/control/resize` 被拒绝；controller 可被 takeover（`controller_changed`）。
  - `TerminalService` 提供 `createForOwner(owner, command, args, env, cwd, cols, rows)` 与 `attachObserver(terminalId)`（等价 opencode 的 persistent-pty create（带 `command/args/env`）+ observer attach + `snapshot/read_rows` 文本读取）。
  - 这样未来 harness（Bun sidecar 或 C++）可以让终端运行指定命令，并让 UI/用户以 observer 视图观看「harness 在终端干嘛」，同时不影响 harness 的控制权。
- **本期不做**：UI 入口、host capability（未来可能需要一个宿主→应用的桥或让 harness 通过 host 公共品调用 `TerminalService`；届时按 subapp-framework 的 capability 模型加，不提前设计）。
- 设计约束（现在就要守住）：authority 的 API 不假设单一视图；附件表支持多 observer；`snapshot`/`read_rows` 可被非视图消费者读；观察者不写任何状态。

## 5. 自检与守卫（保持并扩展）

- `STEER_SELFTEST_TERMINAL_SHEET=1`（offscreen，`make selftest-all` 组合 7/8）现有项全部保持：
  - 注册（manifest 字段逐项）、入口三处、graceful close 闭环（proceed → exit → done → 摘页签）、forceHook（trap 脚本吞信号 → 宽限到点强释 + SIGKILL）、不驱逐（切容器/切页签 pid 存活）、restore never 落盘滤除、software 后备占位。
- 新增探针建议：
  - authority 生命周期：隐藏不 remove / 关闭 remove；`ensure` 复用同一 authority（pid 不变）；
  - 双 VT 查询归属：`printf '\e[c'`（DA）只回一次（无重复应答）；`printf '\e[8;30;120t'`（CSI 8t）→ canonical size 变 → `TerminalItem` 网格重建；
  - 视图 attach：新建 sheet → snapshot→replay→live 状态机到 Connected；
  - UI 细节探针：链接 hover/点击（见 input-ui ref）。
- `check-host-boundary.sh` 保持。

## 6. 与现有 `terminal-architecture.md` 的关系

- 现有文档描述 v1 实现（本地 PTY + GUI 线程 VT + QSG 合成）。重构落地前不改它；落地时重写/替换为「新架构 + 本文档/refs」的指向，或把本文档系列合并进 `docs/` 并归档旧文档。
- 不变的实践（仍以旧文档为准）：PTY 平台细节、QSG 渲染纪律与 DPR/padding、IME 责任、TERM/terminfo、终止契约、自检体系。