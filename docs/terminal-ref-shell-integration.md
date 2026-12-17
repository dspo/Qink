# Terminal reference：Shell integration / OSC 133 marks / 提示符跳转

> 对应 OpenCode：`features/terminal-surface/src/integration.rs`、`integration/bash.sh`、`integration/pwsh.ps1`、`calls.rs::launch`、`core/src/... marks.rs`（`crates/terminal/src/marks.rs`）、`grid/paint.rs::render_marks`、`input.rs` prompt jump、`host.rs::terminal_marks/shell_integration_dir`。
> 许可：脚本直接采用 OpenCode 仓库的 `bash.sh` / `pwsh.ps1`（MIT），在 `src/backend/terminal/integration/` 目录附 README（出处、commit、license）；不是复制黑盒。

## 1. 范围

- **做**：给 5 种 shell（PowerShell 7、Windows PowerShell、cmd、Git Bash、WSL）注入 OSC 133 标记启动脚本；Nushell 自带标记不处理；按 shell 的开关设置；视图侧解析 OSC 133 → `CommandMark{exit, ms}`；snapshot.marks；边距圆点渲染 + tooltip/a11y 文案；`Ctrl/⌘+Up/Down` 提示符跳转（`ScrollOp::Prompt`）。
- **不做**：`terminal.marks` 之外的外观设置；opencode 的 bash 脚本"仅本机 server 可读文件"限制在 Steer 单进程下自然无（脚本路径 = 我们自己的数据目录）；不写用户 profile 文件（脚本只经 argv/init-file/EncodedCommand 注入）。

## 2. 脚本与注入（对齐 `integration.rs`）

脚本资产：`src/backend/terminal/integration/bash.sh`、`pwsh.ps1`（内容逐字取自 OpenCode，改 CRLF→LF 后落盘；`bash.sh` 内容：bash 的 `--init-file`，先执行用户 `~/.bashrc`（`OC_LOGIN` 时走 `/etc/profile` + `~/.bash_profile`/`~/.bash_login`/`~/.profile`），再安装 `PROMPT_COMMAND`（`D;<exit>` + OSC 7 cwd + `A`）、`PS1` 后缀 `133;B`、`PS0` 前缀 `133;C`；`pwsh.ps1`：包装 `prompt` 发 `D;exit`/`9;9;cwd`/`A`，包装 `PSConsoleHostReadLine` 发 `C`，不碰用户 profile）。

`Shell::of(program)`（按可执行文件名判断）：
- `pwsh` → Pwsh；`powershell` → PowerShell；`cmd` → Cmd；`wsl` → Wsl；
- `bash`：路径含 `\system32\`（Windows 自带 bash）→ WSL，否则 Git Bash；其他 → 不处理（Nushell 由自身发 marks）。

`launch(shell, program, dir) -> {command, args}`：
| shell | argv |
|---|---|
| Cmd | `cmd /S /K "if defined PROMPT (prompt $e]9;9;$P$e\$e]133;A$e\%PROMPT%$e]133;B$e\) else (prompt $e]9;9;$P$e\$e]133;A$e\$P$G$e]133;B$e\)"`（保留用户 PROMPT，夹在 marks 之间；heredoc 逐字照 `integration.rs`） |
| Pwsh / PowerShell | `-NoExit -EncodedCommand <base64(UTF-16LE(pwsh.ps1))>` |
| Git Bash | `--init-file <dir>/bash.sh`（路径 `/` 分隔） |
| WSL | `wsl.exe -e sh -c "s=$(getent passwd \"$(id -un)\" | cut -d: -f7); case \"$s\" in */bash) OC_LOGIN=1 exec bash --init-file \"$(wslpath -u '<dir>/bash.sh')\" ;; *) exec \"${s:-sh}\" -l ;; esac"`（`bash.exe` 换成 `wsl.exe`；单引号转义 `'\''`；路径转 `/`） |

- `script_file(dir)`：确保 `<data dir>/shell-integration/bash.sh` 存在且内容一致（不一致则重写；`QStandardPaths::AppDataLocation` 风格的 Steer 数据目录，与现有 `shell_integration_dir()` 语义一致；写失败 → 该 shell 不注入 marks）。
- Windows 本地 `WSLENV`：追加 `COLORTERM`（`wslenv()`：去重；`WSLENV=COLORTERM` 或 `<existing>:COLORTERM`），让 WSL 内 shell 看到真彩色声明（Windows 只自动传 `TERM`）。
- 只有当 `terminal.marks`（设置）包含该 shell 的 id **且** 程序名匹配 `Shell::of` 时才改写 command/args；否则原样启动用户 shell/命令。
- 创建终端时的顺序（`TerminalService/TerminalLauncher`）：
  1. 确定 `program`：显式 `command`（指定了 command+args 时保留原样，不再注入）；否则 params.shell / `$SHELL` / 平台默认（沿用 Steer 现有 shell 解析）；
  2. 应用现有 `TermProfile`/`LoginShellEnv` env 注入（`TERM=xterm-ghostty`+terminfo、`TERM_PROGRAM=ghostty`、`COLORTERM=truecolor` 等）——保留 Steer 超集；
  3. 按 marks 设置改写 argv（上表）；Windows 加 `WSLENV`；
  4. `TerminalCreate{program,args,env,cwd,title,cols,rows}` 交给 authority 的 `Pty`（`Pty::start` 现签名支持 program/args/env）。
- 注意：Steer 当前 `Pty::start(shellPath, cwd, env)` 需要扩展为 `program + args + env`（`PtyPosix`/`PtyConPty` 均支持 argv；与现有 login shell 环境解析组合）；这是本项的实现前置。

## 3. OSC 133 解析（视图侧 `Marks`，对齐 `marks.rs`）

- 流式状态机（跨 chunk 边界）：匹配 `ESC ] 133 ; <body> (BEL | ESC \)`；`body`：
  - `A`（可选参数 `A;...`）→ prompt 开始（`PromptEffect` 记录 prompt 行/时间点）
  - `B` → prompt 结束（可选，一般不需处理）
  - `C` → 命令开始（记录时间点 `started`）
  - `D;<exit>`（`exit` 可缺省/非数字 → None）→ 命令结束：`CommandMark{exit: Option<int>, ms: u32}`，绑定到 prompt 行（`RowId`）并记录耗时（`C`→`D` 的毫秒，四舍五入；无 `C` 则 ms=0）；显示在 prompt 行 margin。
  - 其它 body 忽略；OSC 7 cwd 由 ghostty 自身处理（`OPT_PWD_CHANGED`）。
- 存储：`by_row: HashMap<RowId, (CommandMark, Option<u64>)>`；`on_row(id, hash)` 取 mark（丢弃过时行/hash 不匹配）；`keep_rows` 裁剪（滚动出 scrollback 的行清理）；`estimated_bytes()` 用于内存统计。
- 运行时只暴露**viewport 内**的 marks：`TerminalSnapshot.marks: vector<pair<uint16 row, CommandMark>>`（按 row 排序）；`ScrollOp::Prompt(±1)` 依据全部 prompt marks（VtCore 内部）跳转到上/下一个 prompt 行（对齐 opencode `ScrollOp::Prompt` 语义；无 marks 时 no-op）。
- 测试：chunk 切分（逐字节喂）、`D;0`/`D;130`/`D`（无 exit）、`A` 无 `C`、多 prompt、跨行/滚动后 RowId 稳定、耗时计算、与 `marks_a11y` 文案。

## 4. 渲染与交互（对齐 `paint.rs::render_marks` + `input.rs`）

- 边距圆点：直径 6px（半径 3），x = `(PAD_X - 6)/2`（网格左 padding 外侧，不覆盖字符），y = 行中心；颜色：exit=0 → `success`；exit≠0 → `danger`；无 exit/未知 → `muted`。
- 文案（tooltip/`Accessible.name/help`）：`Exit 0 · 340 ms` / `Exit 130 · 2.4 s` 的等价本地化文案；耗时格式 `took(ms)`：`0..999 → "{n} ms"`、`1000..59999 → "{:.1} s"`、`>=60000 → "{m} min {s} s"`（照 `paint.rs::took`）；中文文案用 Steer i18n（若有）或沿用英数格式（opencode 的 `rune.terminal.mark.*` 文案可参考翻译）。
- 提示符跳转（`input.rs`）：
  - `Ctrl+Up/Down`（mac 为 `Cmd+Up/Down`；`primary` 规则）且 `!alt && !shift && !alt_screen` → `scroll(ScrollOp::Prompt(±1))`；
  - 与「键盘滚动 Shift+PageUp/Down」互不冲突；alt screen 禁用（程序自己的 Up/Down）。
- 进度复位（现有 Steer 行为）：`foregroundChanged` 运行→空闲时清 OSC 9;4 进度态（`TerminalSheet` 逻辑保留）；与 marks 无关但同属 shell 生命周期，一并保留。

## 5. 设置项（`subapps/terminal.ts` manifest `settings`）

按 subapp-framework §10（声明式 schema，宿主统一渲染），建议在 terminal manifest 增加分区：

```ts
settings: {
  sections: [{
    id: "terminal",
    title: "终端",
    fields: [{
      key: "marks",
      type: "string-set",
      label: "标记命令（OSC 133）",
      description: "为所选 shell 注入提示符标记；Nushell 自带标记。",
      default: [],
      enumValues: [
        { value: "pwsh", label: "PowerShell 7" },
        { value: "powershell", label: "Windows PowerShell" },
        { value: "cmd", label: "cmd" },
        { value: "gitbash", label: "Git Bash" },
        { value: "wsl", label: "WSL" },
      ],
    }],
  }],
}
```

- 写入 `settings.json` 的 terminal 分区（`SettingsStore.set("terminal", …)`，键名与 `integration.rs::Shell::id()` 对齐：`pwsh/powershell/cmd/gitbash/wsl`）；默认 `[]`（不做标记，与 opencode 默认一致——只有用户勾选才注入）。
- 不新增字体/字号设置（D8 / subapp-framework §10.2 #8）。
- 注意：`settings` schema 的 key 落在 `settings.json` 的 `<section id>` 下（实现时核对 SettingsStore 的读写姿势，保证与 pi 的 `disabledExtensions` 同款路径）；terminal 启动时读取现值（设置变更只影响之后新建的终端，已有终端不重启注入）。

## 6. 与 Steer 现有环境/标题设计的关系

- `TermProfile`（`xterm-ghostty`+terminfo 自装回退、`TERM_PROGRAM=ghostty`、版本、`COLORTERM`）**保留**，在 authority 创建 PTY 前注入；不因 marks 改变。
- 标题合成（OSC 0/2 + 前台命令行 + cwd）继续；OSC 7 cwd 由 ghostty 回调提供（`PwdChanged` / 权威 `ProcessInfo`），marks 的 OSC 133 不参与标题。
- 终端退出清理：marks 缓存随视图释放；authority 不需要 marks。

## 7. 测试与验收

- `Shell::of` / `launch` 各壳 argv 快照测试（含 Windows 路径/引号转义、`cmd` prompt 串逐字、Pwsh EncodedCommand 的 UTF-16LE base64 可解码回原脚本）。
- `script_file`：首次写、内容一致不改、内容漂移重写、LF 行尾；写失败优雅降级。
- `WSLENV` 追加/去重。
- OSC 133 扫描器：分块、退出码、耗时、跨 wrap、RowId 稳定、裁剪、内存核算。
- prompt jump（非 alt screen、有/无 marks）、marks 圆点渲染像素断言（成功/失败/muted/耗时 tooltip 文本）、a11y 文案。
- 集成：设置 `["pwsh"]` → 启动 PowerShell 7 → 跑一条命令 → 快照出现 mark（exit/ms）→ `Ctrl/Cmd+Up` 跳前一个 prompt。