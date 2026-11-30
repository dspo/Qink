#include "PiSessionLink.h"

#include "PiSessionBridge.h"

#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <QTimer>
#include <QUuid>

#ifdef Q_OS_UNIX
#include <pwd.h>
#include <signal.h>
#include <unistd.h>
#endif

namespace {

// 线协议（docs/pi-harness-protocol.md §5）：一行一帧，UTF-8；
// 单行上限 32 MiB 是 PiSessionLink::m_maxLineBytes 的默认值
// stderr 只留尾部供诊断（docs/pi-harness-pitfalls.md §4：不读会堆内存）
constexpr int kStderrTailLines = 200;
// 应用退出：关 stdin 后最多等 2 秒，超时再终止
constexpr int kQuitWaitMs = 2000;
// 登录 shell 环境解析的超时。交互式 shell（-i）要读 .zshrc，本机实测约 1.2 秒。
// 取 10 秒是对齐 VS Code 的默认值：用户的 shell 配置可能很慢，宁可多等一会儿，
// 也别让后端跑在一个缺 PATH、缺代理、缺凭据的环境里。超时告警后沿用当前环境
constexpr int kEnvProbeTimeoutMs = 10000;
// 期望的线协议版本，与 contracts/src/frame.ts 的 PROTOCOL_VERSION 对应
//（2 = 新增装载进度通知 op:"progress" 与 status 查询）
constexpr int kExpectedProtocolVersion = 2;
// status 查询的超时兜底：到点没应答按 busy 结算（failure-safe）。查询是本地
// 管道往返，正常毫秒级；须短于 drain 的声明窗口（2s），sheet 才来得及在窗口内
// 表态 askUser，不被编排侧当未表态强释
constexpr int kStatusTimeoutMs = 1500;

// 空闲活动状态（status 的零值）：进程没跑或会话休眠时用
QVariantMap idleStatus()
{
    return QVariantMap{
        {QLatin1String("ok"), true},
        {QLatin1String("running"), false},
        {QLatin1String("turnRunning"), false},
        {QLatin1String("bashRunning"), false},
        {QLatin1String("compacting"), false},
        {QLatin1String("pendingUICount"), 0},
        {QLatin1String("pendingAskCount"), 0},
        {QLatin1String("subagentRunning"), false},
    };
}

// 设为 1 就不解析登录 shell 环境，后端只用应用继承到的环境。对标 VS Code 的
// --force-disable-user-env；自检接真实后端时靠它隔离，不让 shell 配置里的
// 凭据流进被测进程
constexpr char kNoLoginEnv[] = "STEER_PI_NO_LOGIN_ENV";
bool loginEnvEnabled()
{
    return qEnvironmentVariableIntValue(kNoLoginEnv) != 1;
}

// 探测输出的解析。输出形如「标记␀键=值␀键=值␀…␀标记␀」：变量之间用 NUL 分隔
//（env -0），值里有换行、等号、中文都不会错位；两个随机标记把 shell 配置打印的
// 噪声夹在外面。缺任何一个标记都算解析失败，返回空表。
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

#ifdef Q_OS_UNIX
// 用户的登录 shell，规则对齐 VS Code 的 getSystemShellUnixLike：先看 $SHELL，
// 没设就查系统里的登录 shell，再不行用 sh；/bin/false 换成 bash
QString loginShellPath()
{
    const auto unusable = [](const QString &path) {
        return path.isEmpty() || path == QLatin1String("/bin/false");
    };
    QString shell = qEnvironmentVariable("SHELL");
    if (unusable(shell)) {
        if (const passwd *entry = ::getpwuid(::getuid()))
            shell = QString::fromLocal8Bit(entry->pw_shell);
    }
    return unusable(shell) ? QStringLiteral("/bin/sh") : shell;
}
#endif

QString stateRoot()
{
    // 状态根：与 Workspaces 的 stateRoot() 同源（STEER_STATE_ROOT，缺省 ~/.steer）
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation))
                   .filePath(".steer");
    }
    return root;
}

// ~/x → 家目录绝对路径（sheet 的容器 cwd 可能带 ~）
QString expandTilde(const QString &path)
{
    if (path == QLatin1String("~"))
        return QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
    if (path.startsWith(QLatin1String("~/"))) {
        return QStandardPaths::writableLocation(QStandardPaths::HomeLocation)
            + QStringView(path).mid(1);
    }
    return path;
}

} // namespace

PiSessionLink::PiSessionLink(QObject *parent)
    : QObject(parent)
{
    // 应用退出：优雅结束后端（关 stdin → 最多等 2 秒 → 终止）
    connect(QGuiApplication::instance(), &QGuiApplication::aboutToQuit,
            this, &PiSessionLink::shutdown);
}

PiSessionLink::~PiSessionLink()
{
    // 引擎销毁时后端若还在跑：走优雅关停（幂等），而不是 QProcess 析构
    // 函数里的 kill + 警告
    shutdown();
}

// 带默认构造的 QML_SINGLETON，引擎不经过 create() 直接实例化（与引擎自身
// 行为一致）；C++ 侧取单例须向 QML 引擎要，不要 new 第二份
QObject *PiSessionLink::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return new PiSessionLink();
}

QString PiSessionLink::newSessionId()
{
    return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

// 后端程序路径：STEER_PI_HARNESS（绝对路径原样用）→ macOS bundle 的
// Contents/Helpers/pi-harness → 可执行文件同目录 → CMake 注入的开发树路径。
QString PiSessionLink::resolveBackendPath() const
{
    const QString override_ = qEnvironmentVariable("STEER_PI_HARNESS");
    if (!override_.isEmpty())
        return override_;

    const QString appDir = QCoreApplication::applicationDirPath();
    const QStringList candidates{
        QDir(appDir).filePath(QLatin1String("../Helpers/pi-harness")),
        QDir(appDir).filePath(QLatin1String("pi-harness")),
#ifdef STEER_PI_HARNESS_DEV_PATH
        QString::fromUtf8(STEER_PI_HARNESS_DEV_PATH),
#endif
    };
    for (const QString &c : candidates) {
        const QFileInfo info(QDir::cleanPath(c));
        if (info.isFile() && info.isExecutable())
            return info.absoluteFilePath();
    }
    return QString();
}

void PiSessionLink::ensureProcess()
{
    if (m_running || m_proc)
        return; // 在跑或正在启动（等待 started 清队列），都不重复拉起

    const QString program = resolveBackendPath();
    if (program.isEmpty()) {
        qWarning().noquote() << "PiSessionLink: 找不到 pi-harness 后端程序"
                                "（STEER_PI_HARNESS / bundle Helpers / 同目录 / 开发树路径）";
        failStartup(-1);
        return;
    }
    // 握手失败过的程序：本次运行不再自动重启（每条命令一次重启没意义）；
    // 换了程序路径（env 指向别的后端）则允许再试
    if (program == m_handshakeFailedPath) {
        failStartup(-1);
        return;
    }

    // 登录 shell 环境只异步解析一次：GUI 线程不等它，解析期间到达的命令
    // 照旧排队，完成或超时后回到这里真正启动
    if (!m_envProbed) {
        m_envProbed = true;
        if (loginEnvEnabled())
            startEnvProbe();
        else
            startBackend(program);
        return;
    }
    if (m_envProbe)
        return; // 探测仍在进行（m_proc 为空，靠这里挡住重复启动）

    startBackend(program);
}

// 解析登录 shell 的环境，做法对齐 VS Code 的 shell environment resolution
//（microsoft/vscode 的 src/vs/platform/shell/node/shellEnv.ts）：用登录加交互的
// shell 跑一条命令，把整个环境打印出来，之后盖在后端的继承环境上。从 Finder
// 或 Dock 启动时应用的环境只有系统给的那一份，用户的 PATH、代理、凭据都在
// shell 配置里；只加 -l 读不到 .zshrc，所以要带 -i。
// 异步执行，独立超时兜底，不阻塞 GUI 线程；启动不了、失败、超时、解析不出
// 结果都沿用当前环境。Windows 不做，VS Code 也跳过。
void PiSessionLink::startEnvProbe()
{
#ifdef Q_OS_UNIX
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

    m_envProbe = new QProcess(this);
    // stdin 接 /dev/null：shell 配置里要是有读输入的命令，不至于挂到超时
    m_envProbe->setStandardInputFile(QProcess::nullDevice());
    connect(m_envProbe, &QProcess::errorOccurred, this, [this, shell](QProcess::ProcessError error) {
        // 启动不了登录 shell 时 finished 不会来：这里收尾，否则第一条命令永远排着
        if (error != QProcess::FailedToStart || !m_envProbe)
            return;
        qWarning().noquote() << "PiSessionLink: 启动不了登录 shell，沿用当前环境，shell =" << shell;
        m_envProbe->deleteLater();
        m_envProbe = nullptr;
        ensureProcess();
    });
    connect(m_envProbe, &QProcess::finished, this,
            [this, mark, shell](int exitCode, QProcess::ExitStatus st) {
                m_probedEnv.clear();
                if (st == QProcess::NormalExit && exitCode == 0) {
                    m_probedEnv = parseProbedEnv(m_envProbe->readAllStandardOutput(),
                                                 mark.toUtf8());
                }
                // 变量值可能带凭据，只记个数，不记内容
                if (!m_probedEnv.isEmpty()) {
                    qInfo().noquote() << "PiSessionLink: 已取得登录 shell 环境，"
                                      << m_probedEnv.size() << "个变量，shell =" << shell;
                } else if (st == QProcess::NormalExit && exitCode == 0) {
                    qWarning().noquote()
                            << "PiSessionLink: 登录 shell 环境解析失败（输出里找不到标记），沿用当前环境";
                } else if (st == QProcess::NormalExit) {
                    qWarning().noquote() << "PiSessionLink: 登录 shell 环境解析失败（exitCode ="
                                         << exitCode << "），沿用当前环境";
                }
                // 被信号终止（超时 kill）已在超时处告警
                m_envProbe->deleteLater();
                m_envProbe = nullptr;
                ensureProcess();
            });
    QTimer::singleShot(kEnvProbeTimeoutMs, this, [this] {
        if (m_envProbe && m_envProbe->state() != QProcess::NotRunning) {
            qWarning().noquote() << "PiSessionLink: 登录 shell 环境解析超时（"
                                 << kEnvProbeTimeoutMs << "ms），沿用当前环境";
            m_envProbe->kill(); // 超时：杀探测，finished 分支照常收尾
        }
    });
    m_envProbe->start(shell, args << script);
#else
    QTimer::singleShot(0, this, [this] { ensureProcess(); });
#endif
}

void PiSessionLink::startBackend(const QString &program)
{
    m_proc = new QProcess(this);
    // argv 显式（无参数），不经 shell；工作目录显式指向家目录
    m_proc->setProgram(program);
    m_proc->setWorkingDirectory(QStandardPaths::writableLocation(QStandardPaths::HomeLocation));

    // 后端的环境 = 应用当前的环境，叠上登录 shell 的环境：两边都有的变量以
    // 登录 shell 为准（对齐 VS Code 的 { ...process.env, ...shellEnv }）。
    // 解析失败、或用 STEER_PI_NO_LOGIN_ENV 关掉时 m_probedEnv 为空，
    // 就只剩应用自己的环境
    const QString home = QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    if (loginEnvEnabled()) {
        for (auto it = m_probedEnv.cbegin(); it != m_probedEnv.cend(); ++it)
            env.insert(it.key(), it.value());
    }
    // 这两个键由宿主定，最后写，不被登录环境改写（STEER_PI_AGENT_DIR 供测试隔离）
    env.insert(QLatin1String("STEER_STATE_DIR"), stateRoot());
    const QString piAgentDir = qEnvironmentVariable("STEER_PI_AGENT_DIR");
    env.insert(QLatin1String("PI_CODING_AGENT_DIR"),
               piAgentDir.isEmpty() ? QDir(home).filePath(QLatin1String(".pi/agent"))
                                    : piAgentDir);
    m_proc->setProcessEnvironment(env);

#ifdef Q_OS_UNIX
    // 独立会话/进程组：超时终止时连进程组一起杀（孙进程不留残留）
    m_proc->setChildProcessModifier([] { ::setsid(); });
#endif

    connect(m_proc, &QProcess::started, this, [this, program] {
        m_running = true;
        emit runningChanged();
        qInfo().noquote() << "PiSessionLink: 后端已启动，pid =" << m_proc->processId()
                          << "program =" << QFileInfo(program).fileName();
        // hello 必须是写出的第一行（协议 §4.2：应答即「进程就绪」信号，
        // 版本不匹配按握手失败处理）；登录环境解析期间排队的命令排在它之后
        m_proc->write(helloFrame());
        for (const QByteArray &frame : std::as_const(m_outQueue))
            m_proc->write(frame);
        m_outQueue.clear();
    });
    connect(m_proc, &QProcess::readyReadStandardOutput, this, [this] {
        m_outBuf += m_proc->readAllStandardOutput();
        while (true) {
            const int nl = m_outBuf.indexOf('\n');
            if (nl < 0)
                break;
            const QByteArray frame = m_outBuf.left(nl);
            m_outBuf.remove(0, nl + 1);
            if (m_discarding) {
                // 之前半行超限：它的余部丢到这个换行为止，只丢这一段
                m_discarding = false;
                continue;
            }
            if (frame.size() > m_maxLineBytes) {
                // 已经完整取出的一整行超限：只丢这一行，不置丢弃标记
                //（下一帧是无关的正常帧，必须照常分发）
                qWarning().noquote() << "PiSessionLink: 单行超过上限（"
                                     << m_maxLineBytes << "B），整行丢弃";
                continue;
            }
            dispatchLine(QString::fromUtf8(frame));
        }
        if (m_outBuf.size() > m_maxLineBytes) {
            // 半行超限：清掉已到的部分，余部丢到下一个换行为止
            if (!m_discarding)
                qWarning().noquote() << "PiSessionLink: 单行超过上限（"
                                     << m_maxLineBytes << "B），整行丢弃";
            m_outBuf.clear();
            m_discarding = true;
        }
    });
    connect(m_proc, &QProcess::readyReadStandardError, this, [this] {
        // 持续读，只留尾部 200 行
        const QStringList lines =
            QString::fromUtf8(m_proc->readAllStandardError()).split(u'\n', Qt::SkipEmptyParts);
        m_stderrTail.append(lines);
        while (m_stderrTail.size() > kStderrTailLines)
            m_stderrTail.removeFirst();
        emit stderrTailChanged();
    });
    connect(m_proc, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) {
            qWarning() << "PiSessionLink: 后端启动失败";
            // 不自动循环重启：通知并复位，下一次命令到达时再试
            finishProcess(-1);
        } else {
            qWarning() << "PiSessionLink: 后端进程错误" << error;
        }
    });
    connect(m_proc, &QProcess::finished, this, [this](int exitCode) {
        qWarning() << "PiSessionLink: 后端退出，exitCode =" << exitCode;
        finishProcess(exitCode);
    });

    m_proc->start();
}

// 队列作废：里面的命令再也发不出去了——告警 + 逐会话通知桥（页面把未决命令标失败）
void PiSessionLink::invalidateQueue()
{
    if (m_outQueue.isEmpty())
        return;
    QStringList affected;
    for (const QByteArray &frame : std::as_const(m_outQueue)) {
        const int sp = frame.indexOf(' ');
        if (sp <= 0)
            continue;
        const QString route = QString::fromUtf8(frame.left(sp));
        if (route.startsWith(QLatin1String("/sessions/"))
            && !affected.contains(route.mid(qstrlen("/sessions/"))))
            affected.append(route.mid(qstrlen("/sessions/")));
    }
    qWarning().noquote() << "PiSessionLink: " << m_outQueue.size()
                         << "条未写出的命令作废（涉及会话：" << affected.join(u", ") << "）";
    for (const QString &id : std::as_const(affected)) {
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            emit bridge->pendingDropped();
    }
    m_outQueue.clear();
}

// 启动不可用（找不到后端程序）：已排队的命令作废并通知，发 backendExited(-1)。
// 每条到达的命令都会再走一遍——页面每次都得到「这一轮失败」的通知，队列不积压。
void PiSessionLink::failStartup(int exitCode)
{
    invalidateQueue();
    emit backendExited(exitCode);
}

QByteArray PiSessionLink::helloFrame() const
{
    return QByteArrayLiteral("/process {\"op\":\"hello\"}\n");
}

// 进程终止（正常退出/崩溃/启动失败/握手失败）的统一收尾：作废队列并通知
// 仍挂着的桥、标未运行、发 backendExited
void PiSessionLink::finishProcess(int exitCode)
{
    const bool wasRunning = m_running;
    m_running = false;
    m_outBuf.clear();
    m_discarding = false;
    invalidateQueue();
    m_piVersion.clear();
    m_protocolVersion = 0;
    if (m_proc) {
        m_proc->deleteLater();
        m_proc = nullptr;
    }
    emit piVersionChanged();
    if (wasRunning)
        emit runningChanged();
    emit backendExited(exitCode);
}

void PiSessionLink::writeRouted(const QString &route, const QString &payload)
{
    const QByteArray frame = (route + u' ' + payload + u'\n').toUtf8();
    if (m_running && m_proc) {
        m_proc->write(frame);
        return;
    }
    // 进程未运行（含探测中/启动中）：排队，启动后写在 hello 之后
    m_outQueue.append(frame);
    // 后端不可用（找不到程序、握手失败过）时，ensureProcess 会连同这一帧
    // 一起作废并通知，队列不积压
    ensureProcess();
}

void PiSessionLink::hello()
{
    writeRouted(QLatin1String("/process"), QStringLiteral("{\"op\":\"hello\"}"));
}

void PiSessionLink::open(const QString &sessionId, const QString &cwd)
{
    if (sessionId.isEmpty()) {
        qWarning() << "PiSessionLink: open 缺会话 id";
        return;
    }
    QString dir = expandTilde(cwd.trimmed());
    if (dir.isEmpty())
        dir = QDir(stateRoot()).filePath(QLatin1String("__chat__"));
    const QJsonObject req{{QLatin1String("op"), QLatin1String("open")},
                          {QLatin1String("id"), sessionId},
                          {QLatin1String("cwd"), dir}};
    writeRouted(QLatin1String("/process"),
                QString::fromUtf8(QJsonDocument(req).toJson(QJsonDocument::Compact)));
}

void PiSessionLink::close(const QString &sessionId, int graceMs)
{
    if (sessionId.isEmpty()) {
        qWarning() << "PiSessionLink: close 缺会话 id";
        return;
    }
    if (!m_running) {
        // 按需启动：不为「释放」把后端拉起来。进程没跑就无事可做；
        // 正在启动（或登录环境解析推迟了启动）时把该会话排队的 open 摘掉——
        // close 取消这次尚未发出的建立
        dropQueuedOpens(sessionId);
        // 进程没跑即会话不在跑：回一条 close ok，终止 drain 的 sheet 据此 done
        // （否则懒启动竞态下 sheet 等不到应答，drain 卡死）
        emit controlReply(QVariantMap{{QLatin1String("op"), QLatin1String("close")},
                                      {QLatin1String("id"), sessionId},
                                      {QLatin1String("ok"), true}});
        return;
    }
    QJsonObject req{{QLatin1String("op"), QLatin1String("close")},
                    {QLatin1String("id"), sessionId}};
    if (graceMs > 0)
        req.insert(QLatin1String("graceMs"), graceMs);
    writeRouted(QLatin1String("/process"),
                QString::fromUtf8(QJsonDocument(req).toJson(QJsonDocument::Compact)));
}

void PiSessionLink::status(const QString &sessionId)
{
    if (sessionId.isEmpty()) {
        qWarning() << "PiSessionLink: status 缺会话 id";
        return;
    }
    if (!m_running) {
        // 进程没跑就没有会话在跑：直接回空闲，不为查询拉起后端
        emit statusReply(sessionId, idleStatus());
        return;
    }
    if (m_pendingStatus.contains(sessionId))
        return; // 同一 id 已有在途查询，等它结算
    m_pendingStatus.insert(sessionId);
    const QJsonObject req{{QLatin1String("op"), QLatin1String("status")},
                          {QLatin1String("id"), sessionId}};
    writeRouted(QLatin1String("/process"),
                QString::fromUtf8(QJsonDocument(req).toJson(QJsonDocument::Compact)));
    // failure-safe 兜底：到点没应答就按 busy 结算（宁可询问也不静默归档）
    QTimer::singleShot(kStatusTimeoutMs, this, [this, sessionId]() {
        if (m_pendingStatus.remove(sessionId)) {
            qWarning() << "PiSessionLink: status 超时，按 busy 兜底，id =" << sessionId;
            QVariantMap busy = idleStatus();
            busy.insert(QLatin1String("ok"), false);
            busy.insert(QLatin1String("running"), true);
            busy.insert(QLatin1String("error"), QLatin1String("status timeout"));
            emit statusReply(sessionId, busy);
        }
    });
}

// 从启动队列里摘掉该会话的 open 帧（帧形如「/process {json}\n」，控制帧数量少，逐帧解析）
void PiSessionLink::dropQueuedOpens(const QString &sessionId)
{
    for (int i = m_outQueue.size() - 1; i >= 0; --i) {
        const QByteArray &frame = m_outQueue.at(i);
        const int sp = frame.indexOf(' ');
        if (sp < 0)
            continue;
        const QJsonObject o = QJsonDocument::fromJson(frame.mid(sp + 1)).object();
        if (o.value(QLatin1String("op")).toString() == QLatin1String("open")
            && o.value(QLatin1String("id")).toString() == sessionId)
            m_outQueue.removeAt(i);
    }
}

// 诊断/测试：主动结束后端（应用退出的 aboutToQuit 也走同一条路）。
// 主动停不算握手失败：清掉标记，之后允许再拉起
void PiSessionLink::stopBackend()
{
    m_handshakeFailedPath.clear();
    shutdown();
}

void PiSessionLink::send(const QString &sessionId, const QString &jsonLine)
{
    if (sessionId.isEmpty() || jsonLine.isEmpty()) {
        qWarning() << "PiSessionLink: send 缺 id 或负载";
        return;
    }
    writeRouted(QLatin1String("/sessions/") + sessionId, jsonLine);
}

// 按第一个空格切出路由（信封）；会话 id 是 uuid，不含空格，切分无歧义
void PiSessionLink::dispatchLine(const QString &line)
{
    const int sp = line.indexOf(u' ');
    const QString route = sp < 0 ? line : line.left(sp);
    const QString paper = sp < 0 ? QString() : line.mid(sp + 1);

    if (route.startsWith(QLatin1String("/sessions/"))) {
        const QString id = route.mid(qstrlen("/sessions/"));
        // 惰性清理：顺带摘掉已销毁桥的空槽
        for (auto it = m_bridges.begin(); it != m_bridges.end();) {
            if (it.value().isNull())
                it = m_bridges.erase(it);
            else
                ++it;
        }
        const QPointer<PiSessionBridge> bridge = m_bridges.value(id);
        if (!bridge) {
            // 查不到 id（未注册/已释放）：记日志丢弃，不能让管道失步
            qWarning().noquote() << "PiSessionLink: 丢弃未知会话行，id =" << id;
            return;
        }
        emit bridge->lineReceived(paper);
        return;
    }

    if (route == QLatin1String("/process")) {
        handleControlLine(paper);
        return;
    }

    // 无路由前缀的行按协议落到默认会话 default（协议 §5），补 id 再查表
    const QPointer<PiSessionBridge> bridge = m_bridges.value(QLatin1String("default"));
    if (!bridge) {
        qWarning().noquote() << "PiSessionLink: 丢弃无路由行（default 无桥）："
                             << line.left(80);
        return;
    }
    emit bridge->lineReceived(sp < 0 ? line : paper);
}

void PiSessionLink::handleControlLine(const QString &paper)
{
    const QJsonObject obj = QJsonDocument::fromJson(paper.toUtf8()).object();
    if (obj.isEmpty()) {
        qWarning().noquote() << "PiSessionLink: 控制行解析失败，丢弃：" << paper.left(80);
        return;
    }
    const QString op = obj.value(QLatin1String("op")).toString();
    if (op == QLatin1String("hello")) {
        m_piVersion = obj.value(QLatin1String("piVersion")).toString();
        m_protocolVersion = obj.value(QLatin1String("protocolVersion")).toInt();
        emit piVersionChanged();
        if (m_protocolVersion != kExpectedProtocolVersion) {
            // 握手失败（协议 §4.2：hello 应答即「进程就绪」信号）：关停进程、
            // 作废队列并通知受影响的桥、发 backendExited(-1)；本次运行不再
            // 对这个程序自动重启（标记按程序路径记，换后端仍可再试）
            qWarning().noquote() << "PiSessionLink: 协议版本不匹配（期望"
                                 << kExpectedProtocolVersion << "，实际"
                                 << m_protocolVersion << "）：关停后端，"
                                 << "本次运行不再自动重启";
            m_handshakeFailedPath = resolveBackendPath();
            if (m_proc) {
                // 收尾改走下面的 finishProcess，掐断 QProcess 的信号避免双跑
                QObject::disconnect(m_proc, nullptr, this, nullptr);
#ifdef Q_OS_UNIX
                // 后端在自己的会话里：连进程组一起杀
                if (m_proc->processId() > 0) {
                    qWarning().noquote() << "PiSessionLink: 终止握手失败的后端，pid ="
                                         << m_proc->processId();
                    ::kill(-m_proc->processId(), SIGKILL);
                }
#endif
                m_proc->kill();
                m_proc->waitForFinished(kQuitWaitMs); // 等它退干净，免得析构函数再报一次
            }
            finishProcess(-1);
            return;
        }
    } else if (op == QLatin1String("progress")) {
        // 附着进度（协议 §4.2）：宿主消费后转发——progress 是通知不是应答，
        // 不投信纸，按 id 投给对应桥的 bootState，页面据此在加载屏画播报清单。
        // 唤醒重附着的进度照发：转录已就绪的页面无处渲染它，自然静默
        const QString id = obj.value(QLatin1String("id")).toString();
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            bridge->notifyBootProgress(QJsonObject(obj).toVariantMap());
    } else if (op == QLatin1String("open") && !obj.value(QLatin1String("ok")).toBool()) {
        // open 失败（如 Pi 首条消息前不落盘、附着空会话失败）：控制应答归宿主、
        // 不投信纸，故经对应桥的 openFailed 信号通知页面（而非合成 Pi 失败应答），
        // 页面据此把等待中的一轮标失败并提示重试。
        // open **成功**时 bootState 不清空：warm 进程里 attach（几十毫秒）远早于
        // 页面连上 QWebChannel（约 1 秒），清空了页面就读不到本次装载的清单，
        // 横幅明细永远空白。保留最近一次装载的阶段，下一次 attach 自然覆盖，
        // 页面晚连/切页签重连都拿得到（协议 §4.2）
        const QString id = obj.value(QLatin1String("id")).toString();
        qWarning().noquote() << "PiSessionLink: open 失败，id =" << id
                             << "error =" << obj.value(QLatin1String("error")).toString();
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            bridge->notifyOpenFailed(obj.value(QLatin1String("error")).toString());
    } else if (op == QLatin1String("status")) {
        // status 应答：摘除在途标记（超时兜底随之失效），经 statusReply 投给
        // 查询的 sheet。controlReply 照发，供自检录制
        const QString id = obj.value(QLatin1String("id")).toString();
        if (m_pendingStatus.remove(id))
            emit statusReply(id, QJsonObject(obj).toVariantMap());
    }
    emit controlReply(QJsonObject(obj).toVariantMap());
}

bool PiSessionLink::attachBridge(const QString &sessionId, PiSessionBridge *bridge)
{
    if (sessionId.isEmpty() || !bridge)
        return false;
    const QPointer<PiSessionBridge> existing = m_bridges.value(sessionId);
    if (existing && existing != bridge) {
        // 同一个 id 重复附着（1:1 约束）视为错误
        qWarning().noquote() << "PiSessionLink: 会话 id 重复附着，id =" << sessionId;
        return false;
    }
    m_bridges.insert(sessionId, bridge);
    return true;
}

void PiSessionLink::detachBridge(PiSessionBridge *bridge)
{
    if (!bridge)
        return;
    for (auto it = m_bridges.begin(); it != m_bridges.end();) {
        if (it.value() == bridge)
            it = m_bridges.erase(it);
        else
            ++it;
    }
}

PiSessionBridge *PiSessionLink::bridgeFor(const QString &sessionId) const
{
    return m_bridges.value(sessionId).data();
}

void PiSessionLink::shutdown()
{
    if (!m_running || !m_proc)
        return;
    // 关 stdin 即可让后端干净退出（坑清单 §6），最多等 2 秒，超时杀进程组
    m_proc->closeWriteChannel();
    if (!m_proc->waitForFinished(kQuitWaitMs)) {
#ifdef Q_OS_UNIX
        if (m_proc->processId() > 0) {
            qWarning().noquote() << "PiSessionLink: 后端 2 秒内未退出，终止进程组，pid ="
                                 << m_proc->processId();
            ::kill(-m_proc->processId(), SIGKILL);
        }
#endif
        m_proc->kill();
        m_proc->waitForFinished(1000);
    }
}
