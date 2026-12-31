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

// zsh 集成（自研）：经 `ZDOTDIR` 链式包装 `.zshenv` / `.zprofile` / `.zshrc` /
// `.zlogin`。`.zshenv` 还原用户 ZDOTDIR 并链入用户 `.zshenv`（交互 shell 之后
// 再把 ZDOTDIR 指回包装目录以接管后续文件），各包装用用户真实 ZDOTDIR 执行
// 用户文件；用户 `.zshenv`/`.zprofile`/`.zshrc` 对 ZDOTDIR 的修改/export 属性
// 会传递给下一段包装。`.zshrc` 末尾（用户配置完成之后）安装 OSC 133 提示符与
// 命令 hook；登录 shell 再经 `.zlogin` 包装收尾（用户 `.zlogin` 重置 hook 数组
// 后幂等重装）并恢复最终 ZDOTDIR。主提示符 `A;redraw=1` / `B` 供 resize
// prompt-redraw；PS2 续行 `A;redraw=0;k=c` / `B` 关闭 prompt-redraw 避免 resize
// 抹掉主 prompt 与已输入行；`C` 始终发（命令输出语义 output）；`D` 仅
// STEER_ZSH_MARKS=1 时发。`D` 与 `C` 分别由最前 precmd/preexec hook 发出（不把
// 用户 precmd hook 耗时计入命令耗时），提示符包裹 hook 保持在 precmd 末尾。
const char *kZshEnvScript = R"ZENV(# Steer zsh shell integration bootstrap (clean-room)
'builtin' 'typeset' _steer_wrap_dir="${${(%):-%x}:A:h}"
'builtin' 'typeset' _steer_zdotdir_was_set=0
if [[ -n "${STEER_ZSH_ZDOTDIR-}" ]]; then
  'builtin' 'typeset' _steer_user_dir="${STEER_ZSH_ZDOTDIR}"
  'builtin' 'typeset' _steer_zdotdir_was_set=1
else
  'builtin' 'typeset' _steer_user_dir="${HOME-}"
fi
'builtin' 'unset' STEER_ZSH_ZDOTDIR
if (( _steer_zdotdir_was_set )); then
  'builtin' 'export' ZDOTDIR="$_steer_user_dir"
else
  'builtin' 'unset' ZDOTDIR
fi
if [[ -r "${_steer_user_dir}/.zshenv" ]]; then
  'builtin' 'source' -- "${_steer_user_dir}/.zshenv"
fi
# 记录用户 .zshenv 生效后的 ZDOTDIR 值/export 属性并传给后续包装；空值归一为
# HOME（与 zsh 启动文件查找一致）。
_steer_zdotdir_exported=0
if [[ -n "${ZDOTDIR-}" ]]; then
  if [[ "${(t)ZDOTDIR}" == *export* ]]; then
    _steer_zdotdir_exported=1
  fi
  STEER_ZSH_ZDOTDIR="$ZDOTDIR"
else
  'builtin' 'unset' STEER_ZSH_ZDOTDIR ZDOTDIR
fi
if [[ -o interactive ]]; then
  if (( _steer_zdotdir_exported )); then
    'builtin' 'export' ZDOTDIR="$_steer_wrap_dir"
  else
    ZDOTDIR="$_steer_wrap_dir"
  fi
else
  'builtin' 'unset' STEER_ZSH_ZDOTDIR STEER_ZSH_MARKS _steer_zdotdir_exported
fi
'builtin' 'unset' _steer_wrap_dir _steer_user_dir _steer_zdotdir_was_set
)ZENV";

const char *kZshProfileScript = R"ZPROF(# Steer zsh shell integration profile wrapper
'builtin' 'typeset' _steer_wrap_dir="${${(%):-%x}:A:h}"
if [[ -n "${STEER_ZSH_ZDOTDIR-}" ]]; then
  'builtin' 'typeset' _steer_user_dir="${STEER_ZSH_ZDOTDIR}"
  if (( ${_steer_zdotdir_exported:-0} )); then
    'builtin' 'export' ZDOTDIR="$_steer_user_dir"
  else
    ZDOTDIR="$_steer_user_dir"
  fi
else
  'builtin' 'typeset' _steer_user_dir="${HOME-}"
  'builtin' 'unset' ZDOTDIR
fi
if [[ -r "${_steer_user_dir}/.zprofile" ]]; then
  'builtin' 'source' -- "${_steer_user_dir}/.zprofile"
fi
_steer_zdotdir_exported=0
if [[ -n "${ZDOTDIR-}" ]]; then
  if [[ "${(t)ZDOTDIR}" == *export* ]]; then
    _steer_zdotdir_exported=1
  fi
  'builtin' 'unset' STEER_ZSH_ZDOTDIR
  STEER_ZSH_ZDOTDIR="$ZDOTDIR"
else
  'builtin' 'unset' STEER_ZSH_ZDOTDIR ZDOTDIR
fi
if (( _steer_zdotdir_exported )); then
  'builtin' 'export' ZDOTDIR="$_steer_wrap_dir"
else
  ZDOTDIR="$_steer_wrap_dir"
fi
'builtin' 'unset' _steer_wrap_dir _steer_user_dir
)ZPROF";

const char *kZshRcScript = R"ZRC(# Steer zsh shell integration (clean-room)
'builtin' 'typeset' _steer_wrap_dir="${${(%):-%x}:A:h}"
if [[ -n "${STEER_ZSH_ZDOTDIR-}" ]]; then
  'builtin' 'typeset' _steer_user_dir="${STEER_ZSH_ZDOTDIR}"
  if (( ${_steer_zdotdir_exported:-0} )); then
    'builtin' 'export' ZDOTDIR="$_steer_user_dir"
  else
    ZDOTDIR="$_steer_user_dir"
  fi
else
  'builtin' 'typeset' _steer_user_dir="${HOME-}"
  'builtin' 'unset' ZDOTDIR
fi
if [[ -r "${_steer_user_dir}/.zshrc" ]]; then
  'builtin' 'source' -- "${_steer_user_dir}/.zshrc"
fi
# 用户 .zshrc 可能设置/改变/取消 ZDOTDIR：记录最终用户目录与 export 属性，
# 供 .zlogin 包装（登录 shell）或本文件末尾恢复使用。
_steer_zdotdir_exported=0
if [[ -n "${ZDOTDIR-}" ]]; then
  if [[ "${(t)ZDOTDIR}" == *export* ]]; then
    _steer_zdotdir_exported=1
  fi
  'builtin' 'unset' STEER_ZSH_ZDOTDIR
  STEER_ZSH_ZDOTDIR="$ZDOTDIR"
else
  'builtin' 'unset' STEER_ZSH_ZDOTDIR ZDOTDIR
fi

'builtin' 'typeset' -g _steer_command_marks="${STEER_ZSH_MARKS-0}"
'builtin' 'unset' STEER_ZSH_MARKS

_steer_precmd_d() {
  'builtin' 'typeset' _steer_status=$?
  if [[ "$_steer_command_marks" == "1" ]]; then
    'builtin' 'print' -rn -- $'\e]133;D;'"${_steer_status}"$'\a'
  fi
}

_steer_precmd_wrap() {
  _steer_install_hooks
  if [[ "${PROMPT-}" != *$'\e]133;A;redraw=1'* ]]; then
    PROMPT=$'%{\e]133;A;redraw=1\a%}'"${PROMPT-}"$'%{\e]133;B\a%}'
  fi
  if [[ "${PROMPT2-}" != *$'\e]133;A;redraw=0;k=c'* ]]; then
    'builtin' 'typeset' _steer_prompt2="${PROMPT2-}"
    if [[ -z "${PROMPT2+x}" ]]; then
      _steer_prompt2="${PS2-%_> }"
      [[ -n "$_steer_prompt2" ]] || _steer_prompt2='%_> '
    fi
    PROMPT2=$'%{\e]133;A;redraw=0;k=c\a%}'"${_steer_prompt2}"$'%{\e]133;B\a%}'
    'builtin' 'unset' _steer_prompt2
  fi
}

_steer_preexec_c() {
  'builtin' 'print' -rn -- $'\e]133;C\a'
}

_steer_install_hooks() {
  # D hook 最前（先捕获 $? 且不计入用户 precmd 耗时）；wrap hook 最后，保证
  # 提示符包裹看到用户 hook 修改后的最终 PROMPT/PROMPT2。使用 [@] 过滤以兼容
  # setopt KSH_ARRAYS（${(@)arr:#pat} 在 KSH_ARRAYS 下只展开元素 0）。
  'builtin' 'typeset' -ga precmd_functions preexec_functions
  precmd_functions=("_steer_precmd_d" "${precmd_functions[@]:#_steer_precmd_d}")
  precmd_functions=("${precmd_functions[@]:#_steer_precmd_wrap}" _steer_precmd_wrap)
  preexec_functions=("_steer_preexec_c" "${preexec_functions[@]:#_steer_preexec_c}")
}

_steer_install_hooks

if [[ -o login ]]; then
  # 登录 shell 随后从 ZDOTDIR 读取 .zlogin：指向包装目录，让 .zlogin 包装在用户
  # .zlogin 之后幂等重装 hooks 并恢复最终 ZDOTDIR/export 属性。
  if (( _steer_zdotdir_exported )); then
    'builtin' 'export' ZDOTDIR="$_steer_wrap_dir"
  else
    ZDOTDIR="$_steer_wrap_dir"
  fi
else
  if [[ -n "${STEER_ZSH_ZDOTDIR-}" ]]; then
    if (( _steer_zdotdir_exported )); then
      'builtin' 'export' ZDOTDIR="$STEER_ZSH_ZDOTDIR"
    else
      ZDOTDIR="$STEER_ZSH_ZDOTDIR"
    fi
  else
    'builtin' 'unset' ZDOTDIR
  fi
  'builtin' 'unset' STEER_ZSH_ZDOTDIR _steer_zdotdir_exported
fi
'builtin' 'unset' _steer_wrap_dir _steer_user_dir
)ZRC";

const char *kZshLoginScript = R"ZLOGIN(# Steer zsh shell integration login wrapper
if [[ -n "${STEER_ZSH_ZDOTDIR-}" ]]; then
  'builtin' 'typeset' _steer_user_dir="${STEER_ZSH_ZDOTDIR}"
  if (( ${_steer_zdotdir_exported:-0} )); then
    'builtin' 'export' ZDOTDIR="$_steer_user_dir"
  else
    ZDOTDIR="$_steer_user_dir"
  fi
else
  'builtin' 'typeset' _steer_user_dir="${HOME-}"
  'builtin' 'unset' ZDOTDIR
fi
if [[ -r "${_steer_user_dir}/.zlogin" ]]; then
  'builtin' 'source' -- "${_steer_user_dir}/.zlogin"
fi
# 用户 .zlogin 可能重置 precmd_functions/preexec_functions：幂等重装 Steer hooks。
if (( ${+functions[_steer_install_hooks]} )); then
  _steer_install_hooks
fi
'builtin' 'unset' _steer_user_dir _steer_zdotdir_exported STEER_ZSH_ZDOTDIR
)ZLOGIN";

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

std::optional<QString> writeFileIfChanged(const QString &filePath, const QString &body) {
    if (filePath.isEmpty()) return std::nullopt;
    QFile existing(filePath);
    if (existing.open(QIODevice::ReadOnly)) {
        const QString current = QString::fromUtf8(existing.readAll());
        existing.close();
        if (current == body) return filePath;
    }
    if (!QDir().mkpath(QFileInfo(filePath).absolutePath())) return std::nullopt;
    QFile out(filePath);
    if (!out.open(QIODevice::WriteOnly | QIODevice::Truncate)) return std::nullopt;
    if (out.write(body.toUtf8()) < 0) {
        out.close();
        return std::nullopt;
    }
    out.close();
    return filePath;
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
    if (file.compare(QStringLiteral("zsh"), Qt::CaseInsensitive) == 0) return Shell::Zsh;
    return {};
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
        case Shell::Zsh:
            return QStringLiteral("zsh");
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
        case Shell::Zsh:
            return QStringLiteral("zsh");
    }
    return {};
}

bool readsFile(Shell shell) { return shell == Shell::GitBash || shell == Shell::Wsl; }

const std::vector<Shell> &allShells() {
    static const std::vector<Shell> all = {Shell::Pwsh,    Shell::PowerShell, Shell::Cmd,
                                           Shell::GitBash, Shell::Wsl,        Shell::Zsh};
    return all;
}

std::optional<QString> scriptFile(const QString &dir) {
    if (dir.isEmpty()) return std::nullopt;
    QString body = QString::fromUtf8(kBashScript);
    body.remove(QLatin1Char('\r'));
    return writeFileIfChanged(QDir(dir).filePath(QStringLiteral("bash.sh")), body);
}

QString zshDotDir(const QString &dir) { return QDir(dir).filePath(QStringLiteral("zsh")); }

std::optional<QString> zshScriptFile(const QString &dir) {
    if (dir.isEmpty()) return std::nullopt;
    const QString zshDir = zshDotDir(dir);
    const auto writeScript = [&](const QString &name, const char *script) {
        QString body = QString::fromUtf8(script);
        body.remove(QLatin1Char('\r'));
        return writeFileIfChanged(QDir(zshDir).filePath(name), body);
    };
    auto envFile = writeScript(QStringLiteral(".zshenv"), kZshEnvScript);
    auto profileFile = writeScript(QStringLiteral(".zprofile"), kZshProfileScript);
    auto rcFile = writeScript(QStringLiteral(".zshrc"), kZshRcScript);
    auto loginFile = writeScript(QStringLiteral(".zlogin"), kZshLoginScript);
    if (!envFile || !profileFile || !rcFile || !loginFile) return std::nullopt;
    return envFile;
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
        case Shell::Zsh: {
            if (!zshScriptFile(dir)) return std::nullopt;
            // 保持原 CLI 默认的登录 shell 语义（集成经由 ZDOTDIR 注入）。
            out.args = {QStringLiteral("-l")};
            return out;
        }
    }
    return std::nullopt;
}

void applyZshEnv(QMap<QString, QString> *env, const QString &dir, bool commandMarks) {
    if (!env) return;
    const auto it = env->constFind(QStringLiteral("ZDOTDIR"));
    if (it != env->cend())
        env->insert(QStringLiteral("STEER_ZSH_ZDOTDIR"), it.value());
    else
        env->remove(QStringLiteral("STEER_ZSH_ZDOTDIR"));
    env->insert(QStringLiteral("ZDOTDIR"), zshDotDir(dir));
    if (commandMarks)
        env->insert(QStringLiteral("STEER_ZSH_MARKS"), QStringLiteral("1"));
    else
        env->remove(QStringLiteral("STEER_ZSH_MARKS"));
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
    if (!program || !args || !args->isEmpty()) return false;
    const auto shell = of(*program);
    if (!shell) return false;
#if defined(Q_OS_WIN)
    // Windows/MSYS/Cygwin 下 ZDOTDIR 的 native 路径与 POSIX 路径语义不一致，
    // 未做路径转换前不注入 zsh（避免 zsh 找不到 .zshenv 而跳过全部用户启动文件）；
    // WSL 默认 shell 为 zsh 的分支也走原 exec "$s" -l，不在此列。
    if (*shell == Shell::Zsh) return false;
#endif
    // zsh 的 prompt-redraw 集成属于 resize 正确性，不受 terminal.marks 开关约束；
    // 其余 shell 只有被勾选时才注入。
    if (*shell != Shell::Zsh && std::find(marks.begin(), marks.end(), *shell) == marks.end())
        return false;
    const auto launched = launch(*shell, *program, dataDir);
    if (!launched) return false;
    *program = launched->command;
    *args = launched->args;
    return true;
}

}  // namespace ShellIntegration
