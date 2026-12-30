#include "SidecarRuntime.h"

#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMetaMethod>
#include <QTimer>

#include "LoginShellEnv.h"
#include "boundary/qt_ownership.h"

#ifdef Q_OS_UNIX
#include <signal.h>
#include <unistd.h>
#endif

namespace steer::host {

SidecarRuntime::SidecarRuntime(const SidecarSpec &spec, QObject *parent)
    : QObject(parent),
      m_spec(spec),
      m_framer(SidecarFramer::create(spec.framing, spec.maxLineBytes)),
      m_controlRouteBytes(spec.controlRoute.toUtf8()),
      m_hostRouteBytes(spec.hostRoute.toUtf8()) {
    // 应用退出：优雅结束后端（关 stdin → 宽限 → 终止）。headless（无
    // QCoreApplication 实例）下不接——析构 stop 兜底仍在
    if (QCoreApplication::instance()) {
        connect(QCoreApplication::instance(), &QCoreApplication::aboutToQuit, this,
                &SidecarRuntime::stop);
    }
}

SidecarRuntime::~SidecarRuntime() {
    // 宿主销毁时后端若还在跑：走优雅关停（幂等），而不是 QProcess 析构
    // 函数里的 kill + 警告
    stop();
}

// 后端程序路径：env 覆盖（绝对路径原样用）→ bundle 候选（相对
// applicationDirPath）→ 开发树路径（spec.devPath，编译定义注入）。
// 候选与覆盖键来自 SidecarSpec，通用层不知道任何具体应用的路径语义
QString SidecarRuntime::resolveBackendPath() const {
    if (!m_spec.envOverride.isEmpty()) {
        const QString override_ = qEnvironmentVariable(m_spec.envOverride.toUtf8().constData());
        if (!override_.isEmpty()) return override_;
    }

    const QString appDir = QCoreApplication::applicationDirPath();
    QStringList candidates;
    for (const QString &c : m_spec.bundleCandidates) candidates.append(QDir(appDir).filePath(c));
    if (!m_spec.devPath.isEmpty()) candidates.append(m_spec.devPath);
    for (const QString &c : candidates) {
        const QFileInfo info(QDir::cleanPath(c));
        if (info.isFile() && info.isExecutable()) return info.absoluteFilePath();
    }
    return QString();
}

// 找不到后端程序时的原因（人话 + 查过的候选）：env 覆盖键 / bundle 候选 /
// 开发树路径（编译定义注入的绝对路径）。宿主把它当 statusError 展示，
// 排障能直接看出缺的是哪一步（没构建 / 路径不对 / env 没设对）
QString SidecarRuntime::missingBackendReason() const {
    QStringList tried;
    if (!m_spec.envOverride.isEmpty()) tried << QStringLiteral("$%1").arg(m_spec.envOverride);
    const QString appDir = QCoreApplication::applicationDirPath();
    for (const QString &c : m_spec.bundleCandidates) tried << QDir(appDir).filePath(c);
    if (!m_spec.devPath.isEmpty()) tried << m_spec.devPath;
    return QStringLiteral("找不到后端程序（候选：%1）").arg(tried.join(QStringLiteral("、")));
}

void SidecarRuntime::ensureProcess() {
    if (m_running || m_proc) return;  // 在跑或正在启动（等待 started 清队列），都不重复拉起

    const QString program = resolveBackendPath();
    if (program.isEmpty()) {
        // 失败原因带上「实际查过哪些候选」：排障时一眼看出是没构建还是路径错
        // （宿主 UI 把 startFailed 原因当 statusError 展示，不再是笼统一句话）
        const QString reason = missingBackendReason();
        qWarning().noquote() << "SidecarRuntime:" << reason;
        failStartup(reason);
        return;
    }
    // 握手失败过的程序：本次运行不再自动重启（每条命令一次重启没意义）；
    // 换了程序路径（env 指向别的后端）则允许再试
    if (program == m_handshakeFailedPath) {
        failStartup(QStringLiteral("握手失败（协议版本不匹配或后端异常）"));
        return;
    }

    // 登录 shell 环境只异步解析一次：GUI 线程不等它，解析期间到达的命令
    // 照旧排队，完成或超时后回到这里真正启动
    if (!m_envProbed) {
        m_envProbed = true;
        if (m_spec.loginShellEnv && LoginShellEnv::loginEnvEnabled())
            startEnvProbe();
        else
            startBackend(program);
        return;
    }
    if (m_envProbePending) return;  // 探测仍在进行（m_proc 为空，靠这里挡住重复启动）

    startBackend(program);
}

// 解析登录 shell 环境的机制（探针脚本、解析、超时兜底）在共享 helper
// LoginShellEnv（与集成终端共用，docs/terminal-architecture.md §4.1）。
// 这里只保留编排：探测期间挂起启动（m_envProbePending），结果回来（成功或
// 失败）再真正拉起。空结果 = 解析失败/超时，沿用当前环境
void SidecarRuntime::startEnvProbe() {
    m_envProbePending = true;
    LoginShellEnv::requestEnvironment(this, [this](const QMap<QString, QString> &env) {
        m_probedEnv = env;
        m_envProbePending = false;
        // 探测期间 stop 了：这次拉起作废（作废帧已通知）；下一条新帧会清掉
        // 标记并重新排队拉起
        if (m_startCancelled) {
            m_startCancelled = false;
            return;
        }
        ensureProcess();
    });
}

void SidecarRuntime::startBackend(const QString &program) {
    m_proc = steer::boundary::qt::createQt<QProcess>(this);
    // argv 显式，不经 shell；工作目录显式（spec 声明）
    m_proc->setProgram(program);
    m_proc->setArguments(m_spec.argv);
    if (!m_spec.workingDir.isEmpty()) m_proc->setWorkingDirectory(m_spec.workingDir);

    // 后端的环境 = 应用当前的环境，叠上登录 shell 的环境：两边都有的变量以
    // 登录 shell 为准（对齐 VS Code 的 { ...process.env, ...shellEnv }）。
    // 解析失败、或关掉登录环境时 m_probedEnv 为空，就只剩应用自己的环境
    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    if (m_spec.loginShellEnv && LoginShellEnv::loginEnvEnabled()) {
        for (auto it = m_probedEnv.cbegin(); it != m_probedEnv.cend(); ++it)
            env.insert(it.key(), it.value());
    }
    // 宿主自定键最后写，不被登录环境改写（值由应用 Link 算好填进 spec）
    for (auto it = m_spec.hostEnv.cbegin(); it != m_spec.hostEnv.cend(); ++it)
        env.insert(it.key(), it.value());
    m_proc->setProcessEnvironment(env);

#ifdef Q_OS_UNIX
    // 独立会话/进程组：超时终止时连进程组一起杀（孙进程不留残留）
    m_proc->setChildProcessModifier([] { ::setsid(); });
#endif

    connect(m_proc, &QProcess::started, this, [this, program] {
        m_running = true;
        emit runningChanged();
        qInfo().noquote() << "SidecarRuntime: 后端已启动，pid =" << m_proc->processId()
                          << "program =" << QFileInfo(program).fileName();
        // hello 必须是写出的第一行（协议 §4.2：应答即「进程就绪」信号，
        // 版本不匹配按握手失败处理）；登录环境解析期间排队的命令排在它之后
        m_proc->write(helloFrame());
        for (const QByteArray &frame : std::as_const(m_outQueue)) m_proc->write(frame);
        m_outQueue.clear();
    });
    connect(m_proc, &QProcess::readyReadStandardOutput, this, [this] {
        // 先切帧再分发：分帧器在 feed 内同步消费进程缓冲；分发途中若嵌套回到
        // 这里（槽内 stop() 的 waitForFinished 会再触发 readyRead），各持一份
        // 局部帧表，不会重发已分发的帧
        QList<QByteArray> frames;
        m_framer->feed(m_proc->readAllStandardOutput(), &frames);
        QProcess *const proc = m_proc;
        for (const QByteArray &frame : std::as_const(frames)) {
            // 分发途中进程被收尾（握手失败 / 槽内 stop）：剩余帧随缓冲一起
            // 作废——与抽取前「收尾清空半行缓冲、循环自然结束」一致
            if (m_proc != proc) break;
            dispatchFrame(frame);
        }
    });
    connect(m_proc, &QProcess::readyReadStandardError, this, [this] {
        // 持续读，只留尾部（spec 声明行数）
        const QStringList lines =
            QString::fromUtf8(m_proc->readAllStandardError()).split(u'\n', Qt::SkipEmptyParts);
        m_stderrTail.append(lines);
        while (m_stderrTail.size() > m_spec.stderrTailLines) m_stderrTail.removeFirst();
        emit stderrTailChanged();
    });
    connect(m_proc, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) {
            qWarning() << "SidecarRuntime: 后端启动失败";
            // 不自动循环重启：通知并复位，下一次命令到达时再试
            finishProcess(-1);
        } else {
            qWarning() << "SidecarRuntime: 后端进程错误" << error;
        }
    });
    connect(m_proc, &QProcess::finished, this, [this](int exitCode) {
        qWarning() << "SidecarRuntime: 后端退出，exitCode =" << exitCode;
        finishProcess(exitCode);
    });

    m_proc->start();
}

// hello 帧按声明的分帧包装（换行分帧下与抽取前逐字节相同）
QByteArray SidecarRuntime::helloFrame() const {
    return m_framer->wrap((m_spec.controlRoute + QLatin1String(" {\"op\":\"hello\"}")).toUtf8());
}

void SidecarRuntime::sendLine(const QString &line) { sendFrame(line.toUtf8()); }

void SidecarRuntime::sendFrame(const QByteArray &frameBody) {
    // 队列存已包装的帧字节（含分帧标记）：就绪后原样写出，removeQueuedFrames
    // 的谓词看到的与线上的形状一致（换行分帧下仍以 \n 结尾）
    const QByteArray frame = m_framer->wrap(frameBody);
    if (m_running && m_proc) {
        m_proc->write(frame);
        return;
    }
    // 进程未运行（含探测中/启动中）：排队，启动后写在 hello 之后
    m_outQueue.append(frame);
    // 新帧到达即重新表达启动意图：探针回调若带着 stop 的取消标记，不再取消
    m_startCancelled = false;
    // 后端不可用（找不到程序、握手失败过）时，ensureProcess 会连同这一帧
    // 一起作废并通知，队列不积压
    ensureProcess();
}

void SidecarRuntime::removeQueuedFrames(const std::function<bool(const QByteArray &)> &match) {
    for (qsizetype i = m_outQueue.size() - 1; i >= 0; --i) {
        if (match(m_outQueue.at(i))) m_outQueue.removeAt(i);
    }
}

// 入站分帧后的路由切分：帧体 = address + ' ' + payload，按**第一个空格**切
//（address 不含空格、可为空；无空格帧 address="" payload=整帧——Pi 既有
//「裸行落 default」语义保持）。切分在字节上做：空格（0x20）不会出现在 UTF-8
// 多字节序列里，与抽取前按 QString 切分等价。控制路由归通用层拦截 hello、
// 其余 JSON 解析后转发应用；宿主路由（spec.hostRoute）JSON 解析后经 hostLine
// 转发；其余帧字节面盲转发，文本面只在其有连接时才解码发出。
// JSON 直接吃字节（RFC 8259 要求 UTF-8）：非法 UTF-8 的控制/宿主行按解析失败
// 告警丢弃（抽取前先经 QString 解码、非法字节替换成 U+FFFD 后还能解析——
// Bun 侧 JSON.stringify 恒输出合法 UTF-8，Pi 不会触发）
void SidecarRuntime::dispatchFrame(const QByteArray &frame) {
    const qsizetype sp = frame.indexOf(' ');
    const QByteArray addressBytes = sp < 0 ? QByteArray() : frame.left(sp);
    const QByteArray payload = sp < 0 ? frame : frame.mid(sp + 1);

    if (addressBytes == m_controlRouteBytes) {
        const QJsonObject obj = QJsonDocument::fromJson(payload).object();
        if (obj.isEmpty()) {
            qWarning().noquote() << "SidecarRuntime: 控制行解析失败，丢弃："
                                 << QString::fromUtf8(payload).left(80);
            return;
        }
        const QVariantMap payloadMap = QJsonObject(obj).toVariantMap();
        if (obj.value(QLatin1String("op")).toString() == QLatin1String("hello")) {
            handleHello(payloadMap);
            return;
        }
        emit appControlLine(payloadMap);
        return;
    }

    // 空宿主路由不设（空地址是公共频道，不能拿它当路由）；与控制路由同名时
    // 控制路由优先（上面已 return）
    if (!m_hostRouteBytes.isEmpty() && addressBytes == m_hostRouteBytes) {
        const QJsonObject obj = QJsonDocument::fromJson(payload).object();
        if (obj.isEmpty()) {
            qWarning().noquote() << "SidecarRuntime: 宿主行解析失败，丢弃："
                                 << QString::fromUtf8(payload).left(80);
            return;
        }
        emit hostLine(QJsonObject(obj).toVariantMap());
        return;
    }

    const QString address = QString::fromUtf8(addressBytes);
    emit frameReceived(address, payload);
    // 文本面只在此信号有连接时才解码发出（字节面消费者不付 UTF-8 解码代价）
    static const QMetaMethod lineReceivedMethod =
        QMetaMethod::fromSignal(&SidecarRuntime::lineReceived);
    if (isSignalConnected(lineReceivedMethod))
        emit lineReceived(address, QString::fromUtf8(payload));
}

// hello 应答拦截（框架控制 op，历史例外留在应用控制路由）：版本匹配 →
// ready（进程就绪）；不匹配 → 拉黑 + 杀进程组 + 统一收尾(-1)
void SidecarRuntime::handleHello(const QVariantMap &reply) {
    const int actual = reply.value(QLatin1String("protocolVersion")).toInt();
    if (actual != m_spec.protocolVersion) {
        // 握手失败（协议 §4.2：hello 应答即「进程就绪」信号）：关停进程、
        // 作废队列并通知、发 exited(-1)；本次运行不再对这个程序自动重启
        //（标记按程序路径记，换后端仍可再试）
        qWarning().noquote() << "SidecarRuntime: 协议版本不匹配（期望" << m_spec.protocolVersion
                             << "，实际" << actual << "）：关停后端，本次运行不再自动重启";
        m_handshakeFailedPath = resolveBackendPath();
        if (m_proc) {
            // 收尾改走下面的 finishProcess，掐断 QProcess 的信号避免双跑
            QObject::disconnect(m_proc, nullptr, this, nullptr);
#ifdef Q_OS_UNIX
            // 后端在自己的会话里：连进程组一起杀
            if (m_proc->processId() > 0) {
                qWarning().noquote()
                    << "SidecarRuntime: 终止握手失败的后端，pid =" << m_proc->processId();
                ::kill(-static_cast<pid_t>(m_proc->processId()), SIGKILL);
            }
#endif
            m_proc->kill();
            m_proc->waitForFinished(m_spec.quitWaitMs);  // 等它退干净，免得析构函数再报一次
        }
        finishProcess(-1);
        return;
    }
    emit ready(reply);
}

// 启动不可用（找不到后端程序/拉黑中）：已排队的命令作废并通知，发 startFailed。
// 每条到达的命令都会再走一遍——应用每次都得到「这一轮失败」的通知，队列不积压
void SidecarRuntime::failStartup(const QString &reason) {
    if (!m_outQueue.isEmpty()) {
        const QList<QByteArray> dropped = m_outQueue;
        m_outQueue.clear();
        emit pendingFramesDropped(dropped);
    }
    emit startFailed(reason);
}

// 进程终止（正常退出/崩溃/启动失败/握手失败）的统一收尾：作废队列并通知、
// 标未运行、发 exited
void SidecarRuntime::finishProcess(int exitCode, bool notifyExited) {
    const bool wasRunning = m_running;
    m_running = false;
    (*m_framer).reset();  // 半帧与超限丢弃状态不带到下一次
    if (!m_outQueue.isEmpty()) {
        const QList<QByteArray> dropped = m_outQueue;
        m_outQueue.clear();
        emit pendingFramesDropped(dropped);
    }
    if (m_proc) {
        m_proc->deleteLater();
        m_proc = nullptr;
    }
    if (wasRunning) emit runningChanged();
    if (notifyExited) emit exited(exitCode);
}

void SidecarRuntime::clearHandshakeBlacklist() { m_handshakeFailedPath.clear(); }

// 未启动时 stop 的半边：探针在途则置取消标记（回调不再拉起），排队帧作废并
// 通知（信号集与「启动中拟断」同口径：不发 exited）
void SidecarRuntime::cancelPendingStart() {
    if (m_envProbePending) m_startCancelled = true;
    if (!m_outQueue.isEmpty()) {
        const QList<QByteArray> dropped = m_outQueue;
        m_outQueue.clear();
        emit pendingFramesDropped(dropped);
    }
}

// 主动结束（应用退出的 aboutToQuit 与析构也走同一条路，幂等；未在跑时的
// 两条路径见头文件 stop 注释）
void SidecarRuntime::stop() {
    if (!m_proc) {
        // 未启动（探针在途或仅排队）：取消这次拉起，作废排队帧并通知
        cancelPendingStart();
        return;
    }
    if (!m_running) {
        // 启动中（started 未到）：还不能走关 stdin 的优雅路，直接拟断进程组。
        // 进程从未在消费者眼前跑起来，与「探针在途 stop」同口径：只作废排队帧
        // 并通知，不发 exited（exited 的语义是「进程终止」）。拟断 QProcess 的
        // 信号避免与下面的收尾双跑
        QObject::disconnect(m_proc, nullptr, this, nullptr);
#ifdef Q_OS_UNIX
        if (m_proc->processId() > 0) ::kill(-static_cast<pid_t>(m_proc->processId()), SIGKILL);
#endif
        m_proc->kill();
        m_proc->waitForFinished(1000);
        finishProcess(0, /*notifyExited=*/false);
        return;
    }
    // 关 stdin 即可让后端干净退出（坑清单 §6），最多等宽限，超时杀进程组
    m_proc->closeWriteChannel();
    if (!m_proc->waitForFinished(m_spec.quitWaitMs)) {
#ifdef Q_OS_UNIX
        if (m_proc->processId() > 0) {
            qWarning().noquote() << "SidecarRuntime: 后端宽限内未退出，终止进程组，pid ="
                                 << m_proc->processId();
            ::kill(-static_cast<pid_t>(m_proc->processId()), SIGKILL);
        }
#endif
        m_proc->kill();
        m_proc->waitForFinished(1000);
    }
}

}  // namespace steer::host