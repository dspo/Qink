#include "OpenIdeaLink.h"

#include "OpenIdeaBridge.h"

#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonDocument>
#include <QLocale>
#include <QJsonObject>
#include <QStandardPaths>
#include <QTimer>

#ifdef Q_OS_UNIX
#include <signal.h>
#include <unistd.h>
#endif

namespace {

// stderr 只留尾部供诊断（不读会堆内存，同 PiSessionLink）
constexpr int kStderrTailLines = 200;
// 应用退出：关 stdin 后最多等 10 秒（服务端 host.shutdown 要回收 LSP/PTY），
// 超时再终止进程组
constexpr int kQuitWaitMs = 10000;
// 期望的线协议版本，与 openidea-src/crates/ide-host/src/rpc.rs 的
// PROTOCOL_VERSION 对应（4 = 二进制参数 base64 + AgentEvent::ToolOutput 追加）
constexpr int kExpectedProtocolVersion = 4;

QString stateRoot()
{
    // 状态根：与 Workspaces / PiSessionLink 同源（STEER_STATE_ROOT，缺省 ~/.steer）
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation))
                   .filePath(".steer");
    }
    return root;
}

// Content-Length 帧头（JSON-RPC 2.0 over stdio，同 LSP）：
// 「Content-Length: <n>\r\n\r\n」+ n 字节 UTF-8 JSON
QByteArray frameOf(const QByteArray &payload)
{
    return QByteArrayLiteral("Content-Length: ") + QByteArray::number(payload.size())
        + QByteArrayLiteral("\r\n\r\n") + payload;
}

} // namespace

OpenIdeaLink::OpenIdeaLink(QObject *parent)
    : QObject(parent)
{
    connect(QGuiApplication::instance(), &QGuiApplication::aboutToQuit,
            this, &OpenIdeaLink::shutdown);
}

OpenIdeaLink::~OpenIdeaLink()
{
    shutdown();
}

QObject *OpenIdeaLink::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return new OpenIdeaLink();
}

QString OpenIdeaLink::systemLocale() const
{
    return QLocale::system().bcp47Name();
}

bool OpenIdeaLink::pageAvailable() const
{
    return QFile::exists(QStringLiteral(":/steer/openidea/index.html"));
}

// 后端程序路径：STEER_OPENIDEA_SERVER（绝对路径原样用）→ macOS bundle 的
// Contents/Helpers/openidea-server → 可执行文件同目录 → CMake 注入的开发树路径
QString OpenIdeaLink::resolveBackendPath() const
{
    if (!m_overrideProgram.isEmpty())
        return m_overrideProgram;
    const QString override_ = qEnvironmentVariable("STEER_OPENIDEA_SERVER");
    if (!override_.isEmpty())
        return override_;

    const QString appDir = QCoreApplication::applicationDirPath();
    const QStringList candidates{
        QDir(appDir).filePath(QLatin1String("../Helpers/openidea-server")),
        QDir(appDir).filePath(QLatin1String("openidea-server")),
#ifdef STEER_OPENIDEA_SERVER_DEV_PATH
        QString::fromUtf8(STEER_OPENIDEA_SERVER_DEV_PATH),
#endif
    };
    for (const QString &c : candidates) {
        const QFileInfo info(QDir::cleanPath(c));
        if (info.isFile() && info.isExecutable())
            return info.absoluteFilePath();
    }
    return QString();
}

void OpenIdeaLink::ensureProcess()
{
    if (m_running || m_proc)
        return;

    const QString program = resolveBackendPath();
    if (program.isEmpty()) {
        qWarning().noquote() << "OpenIdeaLink: 找不到 openidea-server 后端程序"
                                "（STEER_OPENIDEA_SERVER / bundle Helpers / 同目录 / 开发树路径）";
        failStartup(-1);
        return;
    }
    if (program == m_handshakeFailedPath) {
        failStartup(-1);
        return;
    }
    startBackend(program);
}

void OpenIdeaLink::startBackend(const QString &program)
{
    m_proc = new QProcess(this);
    m_proc->setProgram(program);
    m_proc->setArguments(m_overrideProgram.isEmpty() ? QStringList{QStringLiteral("--stdio")}
                                                     : m_overrideArgs);
    m_proc->setWorkingDirectory(QStandardPaths::writableLocation(QStandardPaths::HomeLocation));

    // 登录 shell 环境由服务端自己继承（server.rs init_process_env），宿主只
    // 注入状态目录：OpenIDEA 的配置/索引/工具落在 ~/.steer/openidea 下，
    // 不与独立运行的 OpenIDEA（~/.openidea）互相踩
    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    env.insert(QLatin1String("OPENIDEA_SERVER_HOME"),
               QDir(stateRoot()).filePath(QLatin1String("openidea")));
    m_proc->setProcessEnvironment(env);

#ifdef Q_OS_UNIX
    // 独立会话/进程组：超时终止时连进程组一起杀（LSP/PTY 孙进程不留残留）
    m_proc->setChildProcessModifier([] { ::setsid(); });
#endif

    connect(m_proc, &QProcess::started, this, [this, program] {
        m_running = true;
        emit runningChanged();
        qInfo().noquote() << "OpenIdeaLink: 后端已启动，pid =" << m_proc->processId()
                          << "program =" << QFileInfo(program).fileName();
        // initialize 必须是写出的第一帧（应答即「进程就绪」信号，版本不匹配
        // 按握手失败处理）；握手前到达的消息排在它之后
        const QJsonObject req{{QLatin1String("jsonrpc"), QLatin1String("2.0")},
                              {QLatin1String("id"), m_initializeId = m_nextRequestId++},
                              {QLatin1String("method"), QLatin1String("initialize")},
                              {QLatin1String("params"),
                               QJsonObject{{QLatin1String("version"), kExpectedProtocolVersion}}}};
        m_proc->write(frameOf(QJsonDocument(req).toJson(QJsonDocument::Compact)));
    });
    connect(m_proc, &QProcess::readyReadStandardOutput, this, [this] {
        m_outBuf += m_proc->readAllStandardOutput();
        while (true) {
            const int headerEnd = m_outBuf.indexOf("\r\n\r\n");
            if (headerEnd < 0)
                break;
            const QByteArray headers = m_outBuf.left(headerEnd);
            int length = -1;
            for (const QByteArray &line : headers.split('\n')) {
                const QByteArray trimmed = line.trimmed();
                if (trimmed.startsWith(QByteArrayLiteral("Content-Length:")))
                    length = trimmed.mid(qstrlen("Content-Length:")).trimmed().toInt();
            }
            if (length < 0 || length > m_maxFrameBytes) {
                qWarning().noquote() << "OpenIdeaLink: 帧头非法或超限（Content-Length ="
                                     << length << "），丢弃缓冲重新同步";
                m_outBuf.clear();
                return;
            }
            const int bodyStart = headerEnd + 4;
            if (m_outBuf.size() < bodyStart + length)
                break; // 半帧，等后续字节
            const QByteArray frame = m_outBuf.mid(bodyStart, length);
            m_outBuf.remove(0, bodyStart + length);
            dispatchMessage(frame);
        }
        if (m_outBuf.size() > m_maxFrameBytes) {
            qWarning().noquote() << "OpenIdeaLink: 半帧超过上限（" << m_maxFrameBytes
                                 << "B），丢弃缓冲重新同步";
            m_outBuf.clear();
        }
    });
    connect(m_proc, &QProcess::readyReadStandardError, this, [this] {
        const QStringList lines =
            QString::fromUtf8(m_proc->readAllStandardError()).split(u'\n', Qt::SkipEmptyParts);
        // 诊断门控：OPENIDEA_LOG 在设时把 sidecar 日志转宿主 stdout（wire trace 可见）
        if (qEnvironmentVariableIsSet("OPENIDEA_LOG")) {
            for (const QString &line : lines)
                qInfo().noquote() << "[openidea-server]" << line;
        }
        m_stderrTail.append(lines);
        while (m_stderrTail.size() > kStderrTailLines)
            m_stderrTail.removeFirst();
        emit stderrTailChanged();
    });
    connect(m_proc, &QProcess::errorOccurred, this, [this](QProcess::ProcessError error) {
        if (error == QProcess::FailedToStart) {
            qWarning() << "OpenIdeaLink: 后端启动失败";
            finishProcess(-1);
        } else {
            qWarning() << "OpenIdeaLink: 后端进程错误" << error;
        }
    });
    connect(m_proc, &QProcess::finished, this, [this](int exitCode) {
        qWarning() << "OpenIdeaLink: 后端退出，exitCode =" << exitCode;
        finishProcess(exitCode);
    });

    m_proc->start();
}

void OpenIdeaLink::writeFrame(const QByteArray &payload)
{
    const QByteArray frame = frameOf(payload);
    if (m_running && m_proc && m_handshakeDone) {
        m_proc->write(frame);
        return;
    }
    // 进程未运行/握手中：排队，initialize 应答后按序写出
    m_outQueue.append(frame);
    ensureProcess();
}

void OpenIdeaLink::send(const QString &label, const QString &jsonLine)
{
    if (label.isEmpty() || jsonLine.isEmpty()) {
        qWarning() << "OpenIdeaLink: send 缺 label 或负载";
        return;
    }
    const QByteArray payload = jsonLine.toUtf8();
    // 浅解析路由信封：带 method 的是请求，记 id → label 供应答投回；
    // 带 result/error 的是页面回复服务端请求（plugin_secret 等），直接写出
    const QJsonObject obj = QJsonDocument::fromJson(payload).object();
    if (obj.contains(QLatin1String("method"))) {
        const qint64 id = static_cast<qint64>(obj.value(QLatin1String("id")).toDouble());
        if (id != 0) {
            // 防御：id 唯一性由 shim 窗口基址保证；异窗同 id 意味着基址失效，
            // 覆盖会把应答投错窗——告警暴露回归（link_test T3 守路由正确性）
            const QString prev = m_pending.value(id);
            if (!prev.isEmpty() && prev != label)
                qWarning().noquote() << "OpenIdeaLink: 请求 id 跨窗碰撞，id =" << id
                                     << prev << "->" << label;
            m_pending.insert(id, label);
        }
    }
    writeFrame(payload);
}

void OpenIdeaLink::registerChannel(const QString &label, double channelId)
{
    if (label.isEmpty())
        return;
    m_channels.insert(static_cast<qint64>(channelId), label);
}

void OpenIdeaLink::setLaunch(const QString &label, const QVariantMap &launch)
{
    m_launches.insert(label, launch);
}

QVariantMap OpenIdeaLink::takeLaunch(const QString &label)
{
    return m_launches.take(label).toMap();
}

// 入站分发：只认路由信封（应答 id / 通知的 window 与 channel id），不解释负载
void OpenIdeaLink::dispatchMessage(const QByteArray &frame)
{
    const QJsonObject obj = QJsonDocument::fromJson(frame).object();
    if (obj.isEmpty()) {
        qWarning().noquote() << "OpenIdeaLink: 入站帧解析失败，丢弃：" << frame.left(80);
        return;
    }
    const QString paper = QString::fromUtf8(frame);

    // 应答（result/error）：按 id 投回发起窗口
    if (obj.contains(QLatin1String("result")) || obj.contains(QLatin1String("error"))) {
        const qint64 id = static_cast<qint64>(obj.value(QLatin1String("id")).toDouble());
        if (id == m_initializeId && !m_handshakeDone) {
            handleInitializeReply(obj);
            return;
        }
        const QString label = m_pending.take(id);
        const QPointer<OpenIdeaBridge> bridge = m_bridges.value(label);
        if (!bridge) {
            qWarning().noquote() << "OpenIdeaLink: 丢弃未知应答，id =" << id;
            return;
        }
        emit bridge->messageReceived(paper);
        return;
    }

    const QString method = obj.value(QLatin1String("method")).toString();
    const QJsonObject params = obj.value(QLatin1String("params")).toObject();

    if (method == QLatin1String("event") || method == QLatin1String("plugin")) {
        // window 为 null/缺省：广播（服务端的全局事件）
        if (!params.contains(QLatin1String("window"))
            || params.value(QLatin1String("window")).isNull()) {
            for (auto it = m_bridges.cbegin(); it != m_bridges.cend(); ++it) {
                if (it.value())
                    emit it.value()->messageReceived(paper);
            }
            return;
        }
        const QString label = params.value(QLatin1String("window")).toString();
        if (const QPointer<OpenIdeaBridge> bridge = m_bridges.value(label)) {
            emit bridge->messageReceived(paper);
            return;
        }
        qWarning().noquote() << "OpenIdeaLink: 丢弃未知窗口事件，label =" << label;
        return;
    }

    if (method == QLatin1String("channel")) {
        const qint64 id = static_cast<qint64>(params.value(QLatin1String("id")).toDouble());
        const QString label = m_channels.value(id);
        if (const QPointer<OpenIdeaBridge> bridge = m_bridges.value(label)) {
            emit bridge->messageReceived(paper);
            return;
        }
        // 通道未登记/窗口已关：流式值可丢（窗口关了终端也不在了），不失步
        return;
    }

    // 服务端主动请求（plugin_secret 等，无 window 归属）：广播，页面 shim 应答
    if (!method.isEmpty()) {
        for (auto it = m_bridges.cbegin(); it != m_bridges.cend(); ++it) {
            if (it.value())
                emit it.value()->messageReceived(paper);
        }
        return;
    }

    qWarning().noquote() << "OpenIdeaLink: 丢弃无路由入站帧：" << paper.left(80);
}

void OpenIdeaLink::handleInitializeReply(const QJsonObject &obj)
{
    const QJsonObject result = obj.value(QLatin1String("result")).toObject();
    m_serverVersion = result.value(QLatin1String("version")).toString();
    m_protocolVersion = result.value(QLatin1String("protocol")).toInt();
    emit serverVersionChanged();
    if (m_protocolVersion != kExpectedProtocolVersion) {
        qWarning().noquote() << "OpenIdeaLink: 协议版本不匹配（期望"
                             << kExpectedProtocolVersion << "，实际" << m_protocolVersion
                             << "）：关停后端，本次运行不再自动重启";
        m_handshakeFailedPath = resolveBackendPath();
        if (m_proc) {
            QObject::disconnect(m_proc, nullptr, this, nullptr);
#ifdef Q_OS_UNIX
            if (m_proc->processId() > 0)
                ::kill(-m_proc->processId(), SIGKILL);
#endif
            m_proc->kill();
            m_proc->waitForFinished(kQuitWaitMs);
        }
        finishProcess(-1);
        return;
    }
    m_handshakeDone = true;
    qInfo().noquote() << "OpenIdeaLink: 握手完成，openidea-server" << m_serverVersion
                      << "协议" << m_protocolVersion;
    for (const QByteArray &frame : std::as_const(m_outQueue))
        m_proc->write(frame);
    m_outQueue.clear();
}

void OpenIdeaLink::invalidateQueue()
{
    if (m_outQueue.isEmpty())
        return;
    qWarning().noquote() << "OpenIdeaLink:" << m_outQueue.size() << "条未写出的消息作废";
    m_outQueue.clear();
}

void OpenIdeaLink::failStartup(int exitCode)
{
    invalidateQueue();
    emit backendExited(exitCode);
}

void OpenIdeaLink::finishProcess(int exitCode)
{
    const bool wasRunning = m_running;
    m_running = false;
    m_handshakeDone = false;
    m_outBuf.clear();
    m_pending.clear();
    m_channels.clear();
    invalidateQueue();
    m_serverVersion.clear();
    m_protocolVersion = 0;
    m_initializeId = 0;
    if (m_proc) {
        m_proc->deleteLater();
        m_proc = nullptr;
    }
    emit serverVersionChanged();
    if (wasRunning)
        emit runningChanged();
    emit backendExited(exitCode);
}

int OpenIdeaLink::attachBridge(const QString &label, OpenIdeaBridge *bridge)
{
    if (label.isEmpty() || !bridge)
        return -1;
    const QPointer<OpenIdeaBridge> existing = m_bridges.value(label);
    if (existing && existing != bridge) {
        qWarning().noquote() << "OpenIdeaLink: 窗口 label 重复附着，label =" << label;
        return -1;
    }
    m_bridges.insert(label, bridge);
    if (!m_slots.contains(label))
        m_slots.insert(label, m_nextSlot++);
    return m_slots.value(label);
}

void OpenIdeaLink::detachBridge(OpenIdeaBridge *bridge)
{
    if (!bridge)
        return;
    for (auto it = m_bridges.begin(); it != m_bridges.end();) {
        if (it.value() == bridge) {
            // 窗口关了：在飞请求与通道归属一并注销，残留 id 不得被复用串台
            const QString label = it.key();
            for (auto pit = m_pending.begin(); pit != m_pending.end();) {
                if (pit.value() == label)
                    pit = m_pending.erase(pit);
                else
                    ++pit;
            }
            for (auto cit = m_channels.begin(); cit != m_channels.end();) {
                if (cit.value() == label)
                    cit = m_channels.erase(cit);
                else
                    ++cit;
            }
            it = m_bridges.erase(it);
        } else {
            ++it;
        }
    }
}

void OpenIdeaLink::setBackendOverride(const QString &program, const QStringList &args)
{
    m_overrideProgram = program;
    m_overrideArgs = args;
}

QString OpenIdeaLink::serverHome() const
{
    return QDir(stateRoot()).filePath(QLatin1String("openidea"));
}

bool OpenIdeaLink::alignedMarkerTaken()
{
    return QFile::exists(QDir(stateRoot()).filePath(QLatin1String("openidea/.steer-aligned")));
}

void OpenIdeaLink::setAlignedMarker()
{
    QDir().mkpath(QDir(stateRoot()).filePath(QLatin1String("openidea")));
    QFile f(QDir(stateRoot()).filePath(QLatin1String("openidea/.steer-aligned")));
    if (f.open(QIODevice::WriteOnly))
        f.write("1");
}

void OpenIdeaLink::setOpenWindowCount(int n)
{
    if (m_openWindowCount == n)
        return;
    m_openWindowCount = n;
    emit openWindowCountChanged();
}

void OpenIdeaLink::setQuitting(bool q)
{
    if (m_quitting == q)
        return;
    m_quitting = q;
    emit quittingChanged();
}

void OpenIdeaLink::retryBackend()
{
    m_handshakeFailedPath.clear();
    emit serverAvailableChanged();   // 入口可见性随重试刷新（sidecar 可能刚构建好）
    ensureProcess();                 // 真重启尝试；仍缺则 backendExited(-1) 回错误态
}

void OpenIdeaLink::stopBackend()
{
    m_handshakeFailedPath.clear();
    shutdown();
}

void OpenIdeaLink::shutdown()
{
    if (!m_running || !m_proc)
        return;
    // 关 stdin 即触发服务端优雅退出（回收 LSP/PTY），最多等 10 秒，超时杀进程组
    m_proc->closeWriteChannel();
    if (!m_proc->waitForFinished(kQuitWaitMs)) {
#ifdef Q_OS_UNIX
        if (m_proc->processId() > 0) {
            qWarning().noquote() << "OpenIdeaLink: 后端 10 秒内未退出，终止进程组，pid ="
                                 << m_proc->processId();
            ::kill(-m_proc->processId(), SIGKILL);
        }
#endif
        m_proc->kill();
        m_proc->waitForFinished(1000);
    }
}