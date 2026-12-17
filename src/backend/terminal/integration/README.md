# Shell integration 资产出处

本目录的 `bash.sh` 与 `pwsh.ps1` 逐字取自 OpenCode 仓库（MIT 许可）：

- 上游：`https://github.com/anomalyco/opencode`
- 路径：`packages/desktop/features/terminal-surface/src/integration/{bash.sh,pwsh.ps1}`
- 参考提交：`83fb95624b0439ee660c2679b43b38c8b63769cd`（与终端 crates 1.4.0 对照基线同源）
- 许可：MIT（OpenCode contributors）。脚本仅经 argv / `--init-file` / `-EncodedCommand` 注入，不写用户 profile。
- 落盘时统一 LF（bash 要求）；`ShellIntegration::scriptFile()` 会检测内容漂移并重写。

功能：为 bash（Git Bash/WSL）与 PowerShell（pwsh/Windows PowerShell）注入 OSC 133 提示符标记（A/B/C/D;exit）与 OSC 7/9;9 工作目录。Nushell 自带标记，无需脚本。
