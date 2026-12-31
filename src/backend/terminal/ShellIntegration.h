#pragma once

// Shell integration（对齐 OpenCode `features/terminal-surface/src/integration.rs`）：
// 5 种 Windows 壳按 `terminal.marks` 设置注入 OSC 133 标记脚本（PowerShell 7、
// Windows PowerShell、cmd、Git Bash、WSL）；Nushell 自带标记不处理。
// zsh（macOS/Linux）始终注入（`ZDOTDIR` 链式包装 .zshenv/.zprofile/.zshrc/.zlogin）：
// 主 prompt 恒带 `OSC 133;A;redraw=1` / `133;B`（PS2 续行为 `A;redraw=0;k=c` /
// `B`），`C` 恒发，保证 libghostty-vt resize 走 prompt-redraw 而非 reflow 提示符；
// `terminal.marks` 勾选 zsh 时仅额外发 `D` 命令标记。
// 不写用户 profile：只经 argv / --init-file / -EncodedCommand / ZDOTDIR 注入。

#include <QMap>
#include <QString>
#include <QStringList>
#include <optional>
#include <vector>

namespace ShellIntegration {

enum class Shell { Pwsh, PowerShell, Cmd, GitBash, Wsl, Zsh };

struct Launch {
    QString command;
    QStringList args;
};

std::optional<Shell> of(const QString &program);
QString id(Shell shell);
QString settingKey(Shell shell);
QString label(Shell shell);
bool readsFile(Shell shell);
const std::vector<Shell> &allShells();

// `<dir>/bash.sh`：缺失或内容漂移时重写（LF）；写失败返回 nullopt（不注入）。
std::optional<QString> scriptFile(const QString &dir);
// `<dir>/zsh/{.zshenv,.zprofile,.zshrc,.zlogin}`：zsh 集成包装文件（经由 ZDOTDIR
// 加载，链回用户 ZDOTDIR/startup files）；同上确保内容与 LF，返回 .zshenv 路径。
QString zshDotDir(const QString &dir);
std::optional<QString> zshScriptFile(const QString &dir);
QString defaultDataDir();
QString shellIntegrationDir();
std::optional<Launch> launch(Shell shell, const QString &program, const QString &dir);
// 在已合并的子进程环境上应用 zsh 集成：保存既有 ZDOTDIR 到
// STEER_ZSH_ZDOTDIR，把 ZDOTDIR 指向 `<dir>/zsh`；commandMarks=true 时
// 设 STEER_ZSH_MARKS=1 让脚本额外发 D 命令标记（A;redraw=1/B 与 C 恒发）。
void applyZshEnv(QMap<QString, QString> *env, const QString &dir, bool commandMarks);

// WSLENV 追加 COLORTERM（去重）
QString wslenv(const QString &current);

// 读取 settings.json 的 terminal.marks（string-set）；默认空（Windows 壳不注入，
// zsh 的 prompt-redraw 集成常开，仅 D 命令标记受此开关控制）。
std::vector<Shell> configuredMarks();
bool isConfigured(const QString &marksJsonPath, Shell shell);

// 在已有 argv 上应用 marks 注入（返回是否改写了 command/args）
bool applyToLaunch(QString *program, QStringList *args, const QString &dataDir,
                   const std::vector<Shell> &marks);

}  // namespace ShellIntegration
