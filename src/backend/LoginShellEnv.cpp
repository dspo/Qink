#include "LoginShellEnv.h"

#include <QFileInfo>
#include <QProcess>
#include <QTimer>
#include <QUuid>

#ifdef Q_OS_UNIX
#include <pwd.h>
#include <unistd.h>
#endif

namespace LoginShellEnv {

namespace {

// 登录 shell 环境解析的超时。交互式 shell（-i）要读 .zshrc，本机实测约 1.2 秒。
// 取 10 秒是对齐 VS Code 的默认值：用户的 shell 配置可能很慢，宁可多等一会儿，
// 也别让子进程跑在一个缺 PATH、缺代理、缺凭据的环境里。超时告警后沿用当前环境
constexpr int kProbeTimeoutMs = 10 * 1000;

} // namespace

bool loginEnvEnabled()
{
    return qEnvironmentVariableIntValue("STEER_PI_NO_LOGIN_ENV") != 1;
}

QString loginShellPath()
{
#ifdef Q_OS_UNIX
    const auto unusable = [](const QString &path) {
        return path.isEmpty() || path == QLatin1String("/bin/false");
    };
    QString shell = qEnvironmentVariable("SHELL");
    if (unusable(shell)) {
        if (const passwd *entry = ::getpwuid(::getuid()))
            shell = QString::fromLocal8Bit(entry->pw_shell);
    }
    return unusable(shell) ? QStringLiteral("/bin/sh") : shell;
#else
    return QString();
#endif
}

QMap<QString, QString> parseProbedEnv(const QByteArray &out, const QByteArray &marker)
{
    QMap<QString, QString> result;
    const QByteArray framed = marker + '\0';
    const int begin = out.indexOf(framed);
    if (begin < 0)
        return result;
    const int from = begin + framed.size();
    const int end = out.indexOf(framed, from);
    if (end < 0)
        return result;
    const QList<QByteArray> records = out.mid(from, end - from).split('\0');
    for (const QByteArray &record : records) {
        const int eq = record.indexOf('=');
        // 没有键名的记录跳过
        if (eq <= 0)
            continue;
        const QString key = QString::fromUtf8(record.left(eq));
        // 登录 shell 报的 XDG_RUNTIME_DIR 可能指向不存在的目录，不采信。
        // VS Code 同样剔除它，见其 shellEnv.ts 引的 microsoft/vscode#22593
        if (key == QLatin1String("XDG_RUNTIME_DIR"))
            continue;
        result.insert(key, QString::fromUtf8(record.mid(eq + 1)));
    }
    return result;
}

void requestEnvironment(QObject *receiver, const EnvCallback &onDone)
{
    // 禁用/不支持：回调空表（调用方沿用应用继承环境）。singleShot 绕一拍，
    // 避免在调用者栈内同步重入
    if (!loginEnvEnabled()) {
        QTimer::singleShot(0, receiver, [onDone] { onDone({}); });
        return;
    }
#ifndef Q_OS_UNIX
    QTimer::singleShot(0, receiver, [onDone] { onDone({}); });
    return;
#else
    const QString shell = loginShellPath();
    // csh / tcsh 没有单独的登录参数，用 -ic；其余 shell 都是 -i -l -c
    const QString baseName = QFileInfo(shell).fileName();
    QStringList args{QLatin1String("-i")};
    if (baseName == QLatin1String("csh") || baseName == QLatin1String("tcsh")) {
        args << QLatin1String("-c");
    } else {
        args << QLatin1String("-l") << QLatin1String("-c");
    }
    // 标记每次随机生成，前后各一个，都用 NUL 收尾，和 env -0 的分隔一致。
    // 只取两个标记之间的内容，shell 配置打印的噪声落在外面
    const QString mark = QStringLiteral("STEER_ENV_PROBE_")
        + QUuid::createUuid().toString(QUuid::WithoutBraces);
    const QString script = QStringLiteral("printf '%1\\0' %2; env -0; printf '%1\\0' %2")
                               .arg(QStringLiteral("%s"), mark);

    auto *probe = new QProcess(receiver);
    // stdin 接 /dev/null：shell 配置里要是有读输入的命令，不至于挂到超时
    probe->setStandardInputFile(QProcess::nullDevice());
    QObject::connect(probe, &QProcess::errorOccurred, receiver,
            [probe, onDone, shell](QProcess::ProcessError error) {
                // 启动不了登录 shell 时 finished 不会来：这里收尾，否则调用方的
                // 后续动作永远排着。超时 kill 的 Crashed 走 finished 分支
                if (error != QProcess::FailedToStart)
                    return;
                qWarning().noquote() << "LoginShellEnv: 启动不了登录 shell，沿用当前环境，"
                                              "shell =" << shell;
                probe->deleteLater();
                onDone({});
            });
    QObject::connect(probe, &QProcess::finished, receiver,
            [probe, onDone, mark, shell](int exitCode, QProcess::ExitStatus st) {
                QMap<QString, QString> env;
                if (st == QProcess::NormalExit && exitCode == 0)
                    env = parseProbedEnv(probe->readAllStandardOutput(), mark.toUtf8());
                // 变量值可能带凭据，只记个数，不记内容
                if (!env.isEmpty()) {
                    qInfo().noquote() << "LoginShellEnv: 已取得登录 shell 环境，"
                                      << env.size() << "个变量，shell =" << shell;
                } else if (st == QProcess::NormalExit && exitCode == 0) {
                    qWarning().noquote()
                            << "LoginShellEnv: 登录 shell 环境解析失败（输出里找不到标记），沿用当前环境";
                } else if (st == QProcess::NormalExit) {
                    qWarning().noquote() << "LoginShellEnv: 登录 shell 环境解析失败（exitCode ="
                                         << exitCode << "），沿用当前环境";
                }
                // 被信号终止（超时 kill）已在超时处告警
                probe->deleteLater();
                onDone(env);
            });
    // 超时定时器的上下文必须是 probe 而非 receiver：finished/errorOccurred 收尾会
    // deleteLater(probe)，而 receiver（会话对象）通常还在。定时器若挂 receiver 上，
    // probe 先删、10s 定时器后发，就会对悬空指针调 state()（use-after-free 段错误）。
    // 挂 probe 上：probe 一销毁定时器即自动取消，回调只在 probe 存活时触发
    QTimer::singleShot(kProbeTimeoutMs, probe, [probe] {
        if (probe->state() != QProcess::NotRunning) {
            qWarning().noquote() << "LoginShellEnv: 登录 shell 环境解析超时（"
                                 << kProbeTimeoutMs << "ms），沿用当前环境";
            probe->kill(); // 超时：杀探测，finished 分支照常收尾
        }
    });
    probe->start(shell, args << script);
#endif
}

void ensureLocale(QMap<QString, QString> &env)
{
    if (env.contains(QLatin1String("LANG")) || env.contains(QLatin1String("LC_ALL"))
        || env.contains(QLatin1String("LC_CTYPE")))
        return;
    env.insert(QLatin1String("LANG"), QLatin1String("en_US.UTF-8"));
}

} // namespace LoginShellEnv
