#pragma once

// Shell integration（对齐 OpenCode `features/terminal-surface/src/integration.rs`）：
// 5 种 shell 按 `terminal.marks` 设置注入 OSC 133 标记脚本（PowerShell 7、
// Windows PowerShell、cmd、Git Bash、WSL）；Nushell 自带标记不处理。
// 不写用户 profile：只经 argv / --init-file / -EncodedCommand 注入。

#include <QString>
#include <QStringList>
#include <optional>
#include <vector>

namespace ShellIntegration {

enum class Shell { Pwsh, PowerShell, Cmd, GitBash, Wsl };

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
QString defaultDataDir();
QString shellIntegrationDir();
std::optional<Launch> launch(Shell shell, const QString &program, const QString &dir);

// WSLENV 追加 COLORTERM（去重）
QString wslenv(const QString &current);

// 读取 settings.json 的 terminal.marks（string-set）；默认空 = 不注入。
std::vector<Shell> configuredMarks();
bool isConfigured(const QString &marksJsonPath, Shell shell);

// 在已有 argv 上应用 marks 注入（返回是否改写了 command/args）
bool applyToLaunch(QString *program, QStringList *args, const QString &dataDir,
                   const std::vector<Shell> &marks);

}  // namespace ShellIntegration
