#include "LoginShellEnv.h"
#include "boundary/qt_ownership.h"

#include <QCoreApplication>
#include <QFileInfo>
#include <QPointer>
#include <QProcess>
#include <QThread>
#include <QSet>
#include <QTimer>
#include <QUuid>

#ifdef Q_OS_UNIX
#include <pwd.h>
#include <unistd.h>
#endif

#include <mutex>
#include <utility>
#include <vector>

namespace LoginShellEnv {

namespace {

// 登录 shell 环境解析的超时。交互式 shell（-i）要读 .zshrc，本机实测约 1.2 秒。
// 取 10 秒是对齐 VS Code 的默认值：用户的 shell 配置可能很慢，宁可多等一会儿，
// 也别让子进程跑在一个缺 PATH、缺代理、缺凭据的环境里。超时告警后沿用当前环境
constexpr int kProbeTimeoutMs = 10 * 1000;

#ifdef Q_OS_UNIX
// 全局状态（缓存/在途集/等待队列）可被多个 TerminalAuthority actor 线程与
// GUI 线程并发访问，统一经此互斥锁保护；锁内只做容器读写，回调投递在锁外。
std::mutex &globalMutex()
{
    static std::mutex m;
    return m;
}

// 进程内缓存（requestEnvironment 注释是契约）：shell 路径 → 成功探得的
// 环境。只缓存成功——失败/超时不落缓存，下次请求照常重试
QMap<QString, QMap<QString, QString>> &cache()
{
    static QMap<QString, QMap<QString, QString>> c;
    return c;
}

// 缓存键 = shell 路径 + shell 初始化环境指纹：探针结果不只取决于 shell 路径——
// ZDOTDIR/ENV/BASH_ENV/HOME 决定读哪份配置（自检夹具经 ZDOTDIR 注入变量；
// 只按路径键会让 warmUp 的宿主环境缓存顶掉夹具配置下的新探针）。
QString probeCacheKey(const QString &shell)
{
    return shell + QLatin1Char('\0') + qEnvironmentVariable("HOME")
        + QLatin1Char('\0') + qEnvironmentVariable("ZDOTDIR")
        + QLatin1Char('\0') + qEnvironmentVariable("ENV")
        + QLatin1Char('\0') + qEnvironmentVariable("BASH_ENV");
}

// 探针在途集与并队回调（同一缓存键的并发请求等同一次探针）。在途按键记：
// 全局旗会让 warmUp 探宿主 shell 期间，异键（夹具/params 指定）的请求被误递
// 宿主环境——洗队只认同键的等待者。
// 回调带 QPointer：receiver 先亡则洗队时跳过
struct Waiter
{
    QPointer<QObject> receiver;
    QString key;
    EnvCallback onDone;
};

QSet<QString> &probesInFlight()
{
    static QSet<QString> s;
    return s;
}

std::vector<Waiter> &waiters()
{
    static std::vector<Waiter> w;
    return w;
}
#endif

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
    const qsizetype begin = out.indexOf(framed);
    if (begin < 0)
        return result;
    const qsizetype from = begin + framed.size();
    const qsizetype end = out.indexOf(framed, from);
    if (end < 0)
        return result;
    const QList<QByteArray> records = out.mid(from, end - from).split('\0');
    for (const QByteArray &record : records) {
        const qsizetype eq = record.indexOf('=');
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

#ifdef Q_OS_UNIX
// 单飞探针本体（首次请求发起，结果按 shell 路径落缓存并洗队）。QProcess 挂
// 应用根对象而非某个 receiver：探针是多请求共享的，不随任一 receiver 的销毁
// 走；连接上下文一律用 probe 自身（老实现挂 receiver 的前提是探针私有，缓存
// 化后不成立——receiver 亡了探针还得把结果递给其余排队者）
void startProbeForShell(const QString &shell, const QString &cacheKey)
{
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

    // 探针可能在非 GUI 线程（TerminalAuthority actor）发起：QProcess 父对象
    // 必须与当前线程同属，否则 Qt 报跨线程 parent 警告；无父时由收尾 deleteLater 回收
    QObject *probeParent = (QCoreApplication::instance()
        && QCoreApplication::instance()->thread() == QThread::currentThread())
        ? QCoreApplication::instance() : nullptr;
    auto *probe = steer::boundary::qt::createQt<QProcess>(probeParent);
    // stdin 接 /dev/null：shell 配置里要是有读输入的命令，不至于挂到超时
    probe->setStandardInputFile(QProcess::nullDevice());

    // 收尾：成功才落缓存（失败/超时不缓存，下次请求重试）；洗队逐个回调，
    // receiver 已亡的跳过（QPointer）。singleShot 带上下文投递，保持回调
    // 「不在收尾栈内同步重入」的老约定
    auto complete = [probe, shell, cacheKey](QMap<QString, QString> env) {
        std::vector<Waiter> drained;
        {
            std::lock_guard<std::mutex> lock(globalMutex());
            if (!env.isEmpty())
                cache().insert(cacheKey, env);
            probesInFlight().remove(cacheKey);
            // 只洗本键的等待者；异键的请求继续排自己的探针
            auto &all = waiters();
            for (auto it = all.begin(); it != all.end();) {
                if (it->key == cacheKey) {
                    drained.push_back(std::move(*it));
                    it = all.erase(it);
                } else {
                    ++it;
                }
            }
        }
        for (const Waiter &w : drained) {
            if (!w.receiver)
                continue;
            QTimer::singleShot(0, w.receiver,
                [w, env] { w.onDone(env); });
        }
        probe->deleteLater();
    };

    QObject::connect(probe, &QProcess::errorOccurred, probe,
            [complete, shell](QProcess::ProcessError error) {
                // 启动不了登录 shell 时 finished 不会来：这里收尾，否则排队
                // 的后续动作永远排着。超时 kill 的 Crashed 走 finished 分支
                if (error != QProcess::FailedToStart)
                    return;
                qWarning().noquote() << "LoginShellEnv: 启动不了登录 shell，沿用当前环境，"
                                              "shell =" << shell;
                complete({});
            });
    QObject::connect(probe, &QProcess::finished, probe,
            [probe, complete, mark, shell](int exitCode, QProcess::ExitStatus st) {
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
                complete(env);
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
}
#endif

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
    const QString key = probeCacheKey(shell);
    bool cacheHit = false;
    QMap<QString, QString> cachedEnv;
    bool startProbe = false;
    {
        std::lock_guard<std::mutex> lock(globalMutex());
        // 缓存命中：下一拍直接回缓存值（保持异步语义——调用方按「回调必来」写）
        const auto hit = cache().constFind(key);
        if (hit != cache().cend()) {
            cacheHit = true;
            cachedEnv = hit.value();
        } else {
            // 未命中：并队等待；本键探针未在途才真起（同键并发共享一次探针）
            waiters().push_back({QPointer<QObject>(receiver), key, onDone});
            if (!probesInFlight().contains(key)) {
                probesInFlight().insert(key);
                startProbe = true;
            }
        }
    }
    if (cacheHit) {
        QTimer::singleShot(0, receiver, [onDone, env = cachedEnv] { onDone(env); });
        return;
    }
    if (startProbe)
        startProbeForShell(shell, key);
#endif
}

void warmUp()
{
    // 预热 = 以应用为 receiver 发一次请求，结果落缓存即目的，回调空实现
    // （探针在途时并队、命中时下一拍，都无害）。禁用/非 Unix 在
    // requestEnvironment 里自然短路
    requestEnvironment(QCoreApplication::instance(),
        [](const QMap<QString, QString> &) {});
}

void ensureLocale(QMap<QString, QString> *env)
{
    if (env->contains(QLatin1String("LANG")) || env->contains(QLatin1String("LC_ALL"))
        || env->contains(QLatin1String("LC_CTYPE")))
        return;
    env->insert(QLatin1String("LANG"), QLatin1String("en_US.UTF-8"));
}

} // namespace LoginShellEnv
