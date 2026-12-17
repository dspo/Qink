#include "ShellIntegration.h"

#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QProcessEnvironment>
#include <QStandardPaths>
#include <algorithm>

#include "boundary/ffi.h"

namespace {

const char *kBashScript =
#include "integration_bash_generated.inc"
    ;

const char *kPwshScript =
#include "integration_pwsh_generated.inc"
    ;

bool endsWithIgnoreCase(const QString &s, const QString &suffix) {
    return s.size() >= suffix.size() &&
           s.right(suffix.size()).compare(suffix, Qt::CaseInsensitive) == 0;
}

bool containsIgnoreCase(const QString &s, const QString &needle) {
    return s.contains(needle, Qt::CaseInsensitive);
}

QString base64(const QByteArray &bytes) { return QString::fromLatin1(bytes.toBase64()); }

QString utf16leBase64(const QString &s) {
    std::vector<uint8_t> bytes;
    bytes.reserve(static_cast<size_t>(s.size()) * 2);
    for (const QChar &c : s) {
        const ushort u = c.unicode();
        bytes.push_back(static_cast<uint8_t>(u & 0xFF));
        bytes.push_back(static_cast<uint8_t>((u >> 8) & 0xFF));
    }
    return base64(QByteArray(steer::boundary::ffi::charsOf(bytes.data()),
                             static_cast<qsizetype>(bytes.size())));
}

QString settingsPath() {
    const QString env = qEnvironmentVariable("STEER_STATE_ROOT");
    const QString root = env.isEmpty() ? QDir::homePath() + QStringLiteral("/.steer") : env;
    return QDir(root).filePath(QStringLiteral("settings.json"));
}

}  // namespace

namespace ShellIntegration {

std::optional<Shell> of(const QString &program) {
    const qsizetype slash =
        std::max(program.lastIndexOf(QLatin1Char('/')), program.lastIndexOf(QLatin1Char('\\')));
    QString file = slash >= 0 ? program.mid(slash + 1) : program;
    if (endsWithIgnoreCase(file, QStringLiteral(".exe"))) file.chop(4);
    if (file.compare(QStringLiteral("pwsh"), Qt::CaseInsensitive) == 0) return Shell::Pwsh;
    if (file.compare(QStringLiteral("powershell"), Qt::CaseInsensitive) == 0)
        return Shell::PowerShell;
    if (file.compare(QStringLiteral("cmd"), Qt::CaseInsensitive) == 0) return Shell::Cmd;
    if (file.compare(QStringLiteral("wsl"), Qt::CaseInsensitive) == 0) return Shell::Wsl;
    if (file.compare(QStringLiteral("bash"), Qt::CaseInsensitive) == 0) {
        if (containsIgnoreCase(program, QStringLiteral("\\system32\\"))) return Shell::Wsl;
        return Shell::GitBash;
    }
    return std::nullopt;
}

QString id(Shell shell) {
    switch (shell) {
        case Shell::Pwsh:
            return QStringLiteral("pwsh");
        case Shell::PowerShell:
            return QStringLiteral("powershell");
        case Shell::Cmd:
            return QStringLiteral("cmd");
        case Shell::GitBash:
            return QStringLiteral("gitbash");
        case Shell::Wsl:
            return QStringLiteral("wsl");
    }
    return {};
}

QString settingKey(Shell shell) { return QStringLiteral("terminal-marks-") + id(shell); }

QString label(Shell shell) {
    switch (shell) {
        case Shell::Pwsh:
            return QStringLiteral("PowerShell 7");
        case Shell::PowerShell:
            return QStringLiteral("Windows PowerShell");
        case Shell::Cmd:
            return QStringLiteral("cmd");
        case Shell::GitBash:
            return QStringLiteral("Git Bash");
        case Shell::Wsl:
            return QStringLiteral("WSL");
    }
    return {};
}

bool readsFile(Shell shell) { return shell == Shell::GitBash || shell == Shell::Wsl; }

const std::vector<Shell> &allShells() {
    static const std::vector<Shell> all = {Shell::Pwsh, Shell::PowerShell, Shell::Cmd,
                                           Shell::GitBash, Shell::Wsl};
    return all;
}

std::optional<QString> scriptFile(const QString &dir) {
    if (dir.isEmpty()) return std::nullopt;
    QString filePath = QDir(dir).filePath(QStringLiteral("bash.sh"));
    QString body = QString::fromUtf8(kBashScript);
    body.remove(QLatin1Char('\r'));
    QFile existing(filePath);
    if (existing.open(QIODevice::ReadOnly)) {
        const QString current = QString::fromUtf8(existing.readAll());
        existing.close();
        if (current == body) return filePath;
    }
    if (!QDir().mkpath(dir)) return std::nullopt;
    QFile out(filePath);
    if (!out.open(QIODevice::WriteOnly | QIODevice::Truncate)) return std::nullopt;
    if (out.write(body.toUtf8()) < 0) {
        out.close();
        return std::nullopt;
    }
    out.close();
    return filePath;
}

QString defaultDataDir() {
    const QString env = qEnvironmentVariable("STEER_STATE_ROOT");
    if (!env.isEmpty()) return QDir(env).filePath(QStringLiteral("shell-integration"));
    QString base = QStandardPaths::writableLocation(QStandardPaths::AppDataLocation);
    if (base.isEmpty()) base = QDir::homePath() + QStringLiteral("/.steer");
    return QDir(base).filePath(QStringLiteral("shell-integration"));
}

QString shellIntegrationDir() { return defaultDataDir(); }

std::optional<Launch> launch(Shell shell, const QString &program, const QString &dir) {
    Launch out;
    out.command = program;
    switch (shell) {
        case Shell::Cmd:
            out.args = {
                QStringLiteral("/S"),
                QStringLiteral("/K"),
                QStringLiteral(
                    "if defined PROMPT (prompt $e]9;9;$P$e\\$e]133;A$e\\%PROMPT%$e]133;B$e\\) else "
                    "(prompt $e]9;9;$P$e\\$e]133;A$e\\$P$G$e]133;B$e\\)"),
            };
            return out;
        case Shell::Pwsh:
        case Shell::PowerShell:
            out.args = {
                QStringLiteral("-NoExit"),
                QStringLiteral("-EncodedCommand"),
                utf16leBase64(
                    QString::fromUtf8(kPwshScript).replace(QLatin1String("\r"), QLatin1String(""))),
            };
            return out;
        case Shell::GitBash: {
            const auto file = scriptFile(dir);
            if (!file) return std::nullopt;
            out.args = {QStringLiteral("--init-file"),
                        QString(*file).replace(QLatin1Char('\\'), QLatin1Char('/'))};
            return out;
        }
        case Shell::Wsl: {
            const auto fileOpt = scriptFile(dir);
            if (!fileOpt) return std::nullopt;
            QString file = *fileOpt;
            file.replace(QLatin1Char('\\'), QLatin1Char('/'));
            file.replace(QLatin1Char('\''), QStringLiteral("'\\''"));
            const QString wsl = endsWithIgnoreCase(program, QStringLiteral("bash.exe"))
                                    ? QStringLiteral("wsl.exe")
                                    : program;
            const QString sh = QStringLiteral(
                                   "s=$(getent passwd \"$(id -un)\" | cut -d: -f7); case \"$s\" in "
                                   "*/bash) OC_LOGIN=1 exec bash --init-file \"$(wslpath -u "
                                   "'%1')\" ;; *) exec \"${s:-sh}\" -l ;; esac")
                                   .arg(file);
            out.command = wsl;
            out.args = {QStringLiteral("-e"), QStringLiteral("sh"), QStringLiteral("-c"), sh};
            return out;
        }
    }
    return std::nullopt;
}

QString wslenv(const QString &current) {
    const QStringList parts = current.split(QLatin1Char(':'));
    for (const QString &p : parts) {
        if (p.section(QLatin1Char('/'), 0, 0) == QLatin1String("COLORTERM")) return current;
    }
    if (current.isEmpty()) return QStringLiteral("COLORTERM");
    return current + QStringLiteral(":COLORTERM");
}

bool isConfigured(const QString &marksJsonPath, Shell shell) {
    QFile f(marksJsonPath);
    if (!f.open(QIODevice::ReadOnly)) return false;
    const QJsonDocument doc = QJsonDocument::fromJson(f.readAll());
    if (!doc.isObject()) return false;
    const QJsonObject root = doc.object();
    const QJsonValue terminal = root.value(QStringLiteral("terminal"));
    if (!terminal.isObject()) return false;
    const QJsonValue marks = terminal.toObject().value(QStringLiteral("marks"));
    if (!marks.isArray()) return false;
    return std::ranges::any_of(
        marks.toArray(), [&](const auto &v) { return v.isString() && v.toString() == id(shell); });
}

std::vector<Shell> configuredMarks() {
    std::vector<Shell> out;
    const QString path = settingsPath();
    for (Shell s : allShells()) {
        if (isConfigured(path, s)) out.push_back(s);
    }
    return out;
}

bool applyToLaunch(QString *program, QStringList *args, const QString &dataDir,
                   const std::vector<Shell> &marks) {
    if (!program || !args || marks.empty() || !args->isEmpty()) return false;
    const auto shell = of(*program);
    if (!shell) return false;
    if (std::find(marks.begin(), marks.end(), *shell) == marks.end()) return false;
    const auto launched = launch(*shell, *program, dataDir);
    if (!launched) return false;
    *program = launched->command;
    *args = launched->args;
    return true;
}

}  // namespace ShellIntegration
