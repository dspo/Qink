#include "ide_server_host.h"

#include <QCoreApplication>
#include <QDir>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QProcessEnvironment>
#include <algorithm>
#include <utility>

#include "boundary/qt_ownership.h"
#include "ide_server_path.h"
#include "ide_window_session.h"
#include "vcs_commands.h"

namespace quickidea {

namespace {

constexpr int kErrorUnavailable = -32000;
constexpr int kErrorMethodNotFound = -32601;
constexpr int kRequiredProtocol = 2;
constexpr qsizetype kMaxFrameBytes = 64LL * 1024 * 1024;
constexpr qsizetype kMaxStderrLineBytes = 16LL * 1024;
constexpr int kSidecarEofGraceMs = 300;
constexpr int kSidecarTerminateGraceMs = 300;

[[nodiscard]] QJsonObject parseIdeError(const QString &raw, QString *kind) {
    const QJsonDocument doc = QJsonDocument::fromJson(raw.toUtf8());
    if (!doc.isObject()) {
        return {};
    }
    QJsonObject obj = doc.object();
    if (!obj.contains(QStringLiteral("message"))) {
        return {};
    }
    if (kind != nullptr) {
        *kind = obj.value(QStringLiteral("kind")).toString();
    }
    return obj;
}

}  // namespace

IdeServerHost::IdeServerHost(QObject *parent) : QObject(parent) {
    m_process = steer::boundary::qt::createQt<QProcess>(this);
    m_process->setProcessChannelMode(QProcess::SeparateChannels);
    connect(m_process, &QProcess::started, this, &IdeServerHost::onProcessStarted);
    connect(m_process, &QProcess::readyReadStandardOutput, this, &IdeServerHost::onStdout);
    connect(m_process, &QProcess::readyReadStandardError, this, &IdeServerHost::onStderr);
    connect(m_process, &QProcess::finished, this, &IdeServerHost::onProcessFinished);
    connect(m_process, &QProcess::errorOccurred, this, &IdeServerHost::onProcessError);
    m_handshakeTimer.setSingleShot(true);
    m_handshakeTimer.setInterval(10000);
    connect(&m_handshakeTimer, &QTimer::timeout, this, [this]() {
        if (m_state == State::Starting || m_state == State::Initializing) {
            fail(QStringLiteral("sidecar 握手超时（10s 内未完成 initialize/commands）"));
        }
    });
}

IdeServerHost::~IdeServerHost() {
    m_handshakeTimer.stop();
    m_pending.clear();
    m_restartPending = false;
    m_process->disconnect(this);
    stop();
    if (m_process->state() != QProcess::NotRunning) {
        m_process->kill();
        m_process->waitForFinished(500);
    }
}

IdeServerHost *IdeServerHost::instance() {
    static QPointer<IdeServerHost> host;
    if (host.isNull()) {
        host = steer::boundary::qt::createQt<IdeServerHost>(QCoreApplication::instance());
    }
    return host.data();
}

QStringList IdeServerHost::requiredCommands() {
    QStringList required = {
        QStringLiteral("open_project"),
        QStringLiteral("project_current"),
        QStringLiteral("project_trust_status"),
        QStringLiteral("project_trust_set"),
        QStringLiteral("fs_read_dir"),
        QStringLiteral("fs_probe"),
        QStringLiteral("fs_create_file"),
        QStringLiteral("fs_create_dir"),
        QStringLiteral("fs_rename"),
        QStringLiteral("fs_delete"),
        QStringLiteral("fs_copy"),
        QStringLiteral("fs_compare_directories"),
        QStringLiteral("fs_copy_merge"),
        QStringLiteral("doc_open"),
        QStringLiteral("doc_edit"),
        QStringLiteral("doc_save"),
        QStringLiteral("doc_save_all"),
        QStringLiteral("doc_snapshot"),
        QStringLiteral("doc_sync_from_disk"),
        QStringLiteral("doc_close"),
        QStringLiteral("doc_highlights"),
        QStringLiteral("doc_outline"),
        QStringLiteral("search_start"),
        QStringLiteral("cancel_request"),
        QStringLiteral("lsp_completion"),
        QStringLiteral("lsp_resolve_completion"),
        QStringLiteral("lsp_hover"),
        QStringLiteral("lsp_signature_help"),
        QStringLiteral("lsp_goto"),
        QStringLiteral("lsp_implementations"),
        QStringLiteral("lsp_references"),
        QStringLiteral("lsp_document_highlights"),
        QStringLiteral("lsp_workspace_symbols"),
        QStringLiteral("lsp_call_hierarchy"),
        QStringLiteral("lsp_type_hierarchy"),
        QStringLiteral("lsp_code_actions"),
        QStringLiteral("lsp_apply_code_action"),
        QStringLiteral("lsp_prepare_rename"),
        QStringLiteral("lsp_rename"),
        QStringLiteral("lsp_format"),
        QStringLiteral("lsp_inlay_hints"),
        QStringLiteral("lsp_inline_completion"),
        QStringLiteral("apply_workspace_edit"),
        QStringLiteral("lsp_servers"),
        QStringLiteral("lsp_restart"),
        QStringLiteral("index_status"),
        QStringLiteral("find_files"),
        QStringLiteral("find_symbols"),
        QStringLiteral("recent_files"),
        QStringLiteral("syntax_support"),
        QStringLiteral("syntax_node_at"),
        QStringLiteral("syntax_locals"),
        QStringLiteral("syntax_identifiers"),
        QStringLiteral("syntax_errors"),
        QStringLiteral("refactor_file_move_edits"),
        QStringLiteral("refactor_file_move_text_edits"),
        QStringLiteral("refactor_move_files"),
        QStringLiteral("refactor_undo_file_move"),
        QStringLiteral("refactor_can_undo_file_move"),
    };
    required += vcsSupportedCommands();
    required.removeDuplicates();
    return required;
}

void IdeServerHost::setExecutableOverride(const QString &path) { m_executableOverride = path; }

void IdeServerHost::setServerHome(const QString &path) { m_serverHome = path; }

qint64 IdeServerHost::processId() const {
    return m_process != nullptr ? m_process->processId() : 0;
}

QString IdeServerHost::executable() const {
    if (!m_executable.isEmpty()) {
        return m_executable;
    }
    return m_executableOverride;
}

QString IdeServerHost::serverHome() const {
    if (!m_serverHome.isEmpty()) {
        return m_serverHome;
    }
    return defaultQuickIdeaServerHome();
}

QString IdeServerHost::stateName() const {
    switch (m_state) {
        case State::Stopped:
            return QStringLiteral("stopped");
        case State::Starting:
            return QStringLiteral("starting");
        case State::Initializing:
            return QStringLiteral("initializing");
        case State::Ready:
            return QStringLiteral("ready");
        case State::Failed:
            return QStringLiteral("failed");
    }
    return {};
}

bool IdeServerHost::hasCommand(const QString &cmd) const { return m_commands.contains(cmd); }

void IdeServerHost::setState(State state) {
    if (m_state == state) {
        return;
    }
    m_state = state;
    emit stateChanged();
}

void IdeServerHost::setErrorString(const QString &error) {
    if (m_errorString == error) {
        return;
    }
    m_errorString = error;
    emit errorStringChanged();
}

void IdeServerHost::finishAllPending(const QString &message, bool notify) {
    const auto pending = std::exchange(m_pending, {});
    if (!notify) {
        return;
    }
    for (auto it = pending.cbegin(); it != pending.cend(); ++it) {
        if (it.value().callback) {
            it.value().callback(
                RpcResult::failure(kErrorUnavailable, message, QStringLiteral("unavailable")));
        }
    }
}

void IdeServerHost::clearChannels() {
    const auto channels = std::exchange(m_channels, {});
    Q_UNUSED(channels)
}

void IdeServerHost::fail(const QString &message) {
    m_handshakeTimer.stop();
    m_restartPending = false;
    setErrorString(message);
    setState(State::Failed);
    finishAllPending(message, true);
    clearChannels();
    if (m_process->state() != QProcess::NotRunning) {
        m_stopping = true;
        m_process->kill();
    }
}

void IdeServerHost::ensureStarted() {
    if (m_state == State::Starting || m_state == State::Initializing || m_state == State::Ready) {
        return;
    }
    beginStart();
}

void IdeServerHost::restart() {
    if (m_process->state() != QProcess::NotRunning) {
        m_restartPending = true;
        stop();
        return;
    }
    stop();
    beginStart();
}

void IdeServerHost::beginStart() {
    if (m_process->state() != QProcess::NotRunning) {
        m_restartPending = true;
        stop();
        return;
    }
    m_buffer.clear();
    m_recentStderr.clear();
    m_stderrLineBuffer.clear();
    m_serverVersion.clear();
    m_protocol = 0;
    m_commands.clear();
    m_stopping = false;
    setErrorString({});

    QString executablePath = m_executableOverride;
    if (executablePath.isEmpty()) {
        const SidecarResolution resolution = resolveSidecarPath();
        if (resolution.path.isEmpty()) {
            m_executable.clear();
            fail(resolution.error.isEmpty() ? sidecarGuidance() : resolution.error);
            return;
        }
        executablePath = resolution.path;
    }
    const QFileInfo exeInfo(executablePath);
    if (!exeInfo.exists() || !exeInfo.isFile()) {
        m_executable.clear();
        fail(QStringLiteral("sidecar 可执行文件不存在：%1").arg(executablePath));
        return;
    }
    if (!exeInfo.isExecutable()) {
        m_executable.clear();
        fail(QStringLiteral("sidecar 不可执行（缺少执行权限）：%1").arg(executablePath));
        return;
    }
    m_executable = exeInfo.absoluteFilePath();

    QProcessEnvironment env = QProcessEnvironment::systemEnvironment();
    if (!env.contains(QStringLiteral("OPENIDEA_SERVER_HOME"))) {
        const QString home = serverHome();
        QDir().mkpath(home);
        env.insert(QStringLiteral("OPENIDEA_SERVER_HOME"), home);
    }
    if (!env.contains(QStringLiteral("QUICKIDEA_LOG"))) {
        env.insert(QStringLiteral("QUICKIDEA_LOG"), QStringLiteral("info"));
    }
    m_process->setProcessEnvironment(env);
    setState(State::Starting);
    m_process->start(m_executable, {QStringLiteral("--stdio")});
}

void IdeServerHost::stop() {
    if (m_stopInProgress) {
        return;
    }
    if (m_state == State::Stopped && m_process->state() == QProcess::NotRunning) {
        return;
    }
    m_handshakeTimer.stop();
    m_stopping = true;
    finishAllPending(QStringLiteral("sidecar 已停止"), true);
    clearChannels();
    m_stderrLineBuffer.clear();
    if (m_process->state() != QProcess::NotRunning) {
        m_stopInProgress = true;
        m_buffer.clear();
        m_stderrLineBuffer.clear();
        m_serverVersion.clear();
        m_protocol = 0;
        m_commands.clear();
        setErrorString({});
        setState(State::Stopped);
        const qint64 stoppedPid = m_process->processId();
        m_process->closeWriteChannel();
        // 先给 stdin EOF 的优雅退出窗口，再 SIGTERM，最后才强制 kill；
        // 定时器按 pid / m_stopInProgress 归属本次停止，避免误杀重启后的新进程。
        QTimer::singleShot(kSidecarEofGraceMs, this, [this, stoppedPid]() {
            if (!m_stopInProgress || m_process->state() == QProcess::NotRunning ||
                (stoppedPid > 0 && m_process->processId() != stoppedPid)) {
                return;
            }
            m_process->terminate();
            QTimer::singleShot(kSidecarTerminateGraceMs, this, [this, stoppedPid]() {
                if (!m_stopInProgress || m_process->state() == QProcess::NotRunning ||
                    (stoppedPid > 0 && m_process->processId() != stoppedPid)) {
                    return;
                }
                m_process->kill();
            });
        });
        return;
    }
    m_stopping = false;
    m_stopInProgress = false;
    m_buffer.clear();
    m_stderrLineBuffer.clear();
    m_serverVersion.clear();
    m_protocol = 0;
    m_commands.clear();
    setErrorString({});
    setState(State::Stopped);
    if (m_restartPending) {
        m_restartPending = false;
        beginStart();
    }
}

void IdeServerHost::onProcessStarted() {
    if (m_state != State::Starting) {
        return;
    }
    setState(State::Initializing);
    m_handshakeTimer.start();
    beginHandshake();
}

void IdeServerHost::beginHandshake() {
    request(QStringLiteral("initialize"),
            QJsonObject{{QStringLiteral("version"), kRequiredProtocol}},
            [this](const RpcResult &initialized) {
                if (!handshakeResultOk(initialized)) {
                    return;
                }
                const QJsonObject info = initialized.result.toObject();
                const int protocol = info.value(QStringLiteral("protocol")).toInt();
                if (protocol != kRequiredProtocol) {
                    fail(QStringLiteral("sidecar 协议版本不匹配：期望 %1，实际 %2")
                             .arg(kRequiredProtocol)
                             .arg(protocol));
                    return;
                }
                m_serverVersion = info.value(QStringLiteral("version")).toString();
                m_protocol = protocol;
                emit serverInfoChanged();
                request(QStringLiteral("commands"), QJsonObject{},
                        [this](const RpcResult &commandsResult) {
                            if (!handshakeResultOk(commandsResult)) {
                                return;
                            }
                            QStringList available;
                            const QJsonArray array = commandsResult.result.toArray();
                            available.reserve(array.size());
                            for (const auto &value : array) {
                                available.append(value.toString());
                            }
                            m_commands = available;
                            emit serverInfoChanged();
                            QStringList missing;
                            for (const QString &required : requiredCommands()) {
                                if (!m_commands.contains(required)) {
                                    missing.append(required);
                                }
                            }
                            if (!missing.isEmpty()) {
                                fail(QStringLiteral("sidecar 缺少必需命令：%1")
                                         .arg(missing.join(QStringLiteral(", "))));
                                return;
                            }
                            if (m_protocol != kRequiredProtocol) {
                                fail(QStringLiteral("sidecar 协议版本不匹配"));
                                return;
                            }
                            m_handshakeTimer.stop();
                            setState(State::Ready);
                        });
            });
}

bool IdeServerHost::handshakeResultOk(const RpcResult &result) {
    if (!result.ok) {
        fail(QStringLiteral("sidecar 握手失败：%1").arg(result.error.message));
        return false;
    }
    if (m_state != State::Initializing) {
        return false;
    }
    return true;
}

void IdeServerHost::onStdout() {
    m_buffer.append(m_process->readAllStandardOutput());
    processBuffer();
}

void IdeServerHost::onStderr() {
    const QByteArray chunk = m_process->readAllStandardError();
    if (chunk.isEmpty()) {
        return;
    }
    m_stderrLineBuffer.append(m_stderrDecoder(chunk));
    qsizetype newline = m_stderrLineBuffer.indexOf(QLatin1Char('\n'));
    while (newline >= 0) {
        const QString line = m_stderrLineBuffer.left(newline).trimmed();
        m_stderrLineBuffer.remove(0, newline + 1);
        if (!line.isEmpty()) {
            m_recentStderr.append(line);
            while (m_recentStderr.size() > 50) {
                m_recentStderr.removeFirst();
            }
            emit stderrText(line);
        }
        newline = m_stderrLineBuffer.indexOf(QLatin1Char('\n'));
    }
    if (m_stderrLineBuffer.size() > kMaxStderrLineBytes) {
        m_stderrLineBuffer = m_stderrLineBuffer.right(kMaxStderrLineBytes);
    }
}

void IdeServerHost::onProcessFinished(int exitCode, QProcess::ExitStatus exitStatus) {
    if (m_state == State::Failed) {
        m_stopping = false;
        m_stopInProgress = false;
        return;
    }
    if (m_stopping || m_stopInProgress) {
        m_stopping = false;
        m_stopInProgress = false;
        m_handshakeTimer.stop();
        m_buffer.clear();
        m_stderrLineBuffer.clear();
        m_serverVersion.clear();
        m_protocol = 0;
        m_commands.clear();
        setState(State::Stopped);
        if (m_restartPending) {
            m_restartPending = false;
            beginStart();
        }
        return;
    }
    if (m_state == State::Stopped) {
        return;
    }
    const QString detail =
        m_recentStderr.isEmpty() ? QStringLiteral("无 stderr 输出") : m_recentStderr.constLast();
    fail(QStringLiteral("sidecar 意外退出（exit=%1, status=%2）：%3")
             .arg(exitCode)
             .arg(exitStatus == QProcess::CrashExit ? QStringLiteral("crash")
                                                    : QStringLiteral("normal"))
             .arg(detail));
}

void IdeServerHost::onProcessError(QProcess::ProcessError error) {
    if (error == QProcess::FailedToStart) {
        m_handshakeTimer.stop();
        fail(QStringLiteral("无法启动 sidecar：%1").arg(m_process->errorString()));
    }
}

void IdeServerHost::processBuffer() {
    constexpr qsizetype kMaxHeaderlessBytes = 16LL * 1024;
    for (;;) {
        const qsizetype headerEnd = m_buffer.indexOf("\r\n\r\n");
        if (headerEnd < 0) {
            if (m_buffer.size() > kMaxHeaderlessBytes) {
                m_buffer.clear();
                fail(QStringLiteral("sidecar 分帧协议错误：无帧头缓冲超过上限"));
            }
            return;
        }
        qsizetype contentLength = -1;
        bool invalidLength = false;
        const QList<QByteArray> headerLines = m_buffer.left(headerEnd).split('\n');
        for (const QByteArray &rawLine : headerLines) {
            const QByteArray line = rawLine.trimmed();
            const qsizetype colon = line.indexOf(':');
            if (colon <= 0) {
                continue;
            }
            const QByteArray key = line.left(colon).trimmed().toLower();
            if (key == "content-length") {
                bool ok = false;
                const qsizetype parsed = line.mid(colon + 1).trimmed().toLongLong(&ok);
                if (!ok || parsed < 0 || parsed > kMaxFrameBytes) {
                    invalidLength = true;
                } else {
                    contentLength = parsed;
                }
            }
        }
        if (invalidLength || contentLength < 0) {
            m_buffer.clear();
            fail(QStringLiteral("sidecar 分帧协议错误：缺少合法 Content-Length 或超出上限"));
            return;
        }
        const qsizetype total = headerEnd + 4 + contentLength;
        if (m_buffer.size() < total) {
            return;
        }
        const QByteArray body = m_buffer.mid(headerEnd + 4, contentLength);
        m_buffer.remove(0, total);

        QJsonParseError parseError{};
        const QJsonDocument doc = QJsonDocument::fromJson(body, &parseError);
        if (parseError.error != QJsonParseError::NoError || !doc.isObject()) {
            emit protocolError(QStringLiteral("非法 JSON 消息：%1").arg(parseError.errorString()));
            continue;
        }
        handleMessage(doc.object());
    }
}

void IdeServerHost::handleMessage(const QJsonObject &message) {
    if (message.contains(QStringLiteral("method"))) {
        const QString method = message.value(QStringLiteral("method")).toString();
        if (method == QLatin1String("event")) {
            const QJsonObject params = message.value(QStringLiteral("params")).toObject();
            const QJsonValue windowValue = params.value(QStringLiteral("window"));
            const QString window = windowValue.isString() ? windowValue.toString() : QString();
            emit eventReceived(window, params.value(QStringLiteral("event")).toObject());
        } else if (method == QLatin1String("channel")) {
            const QJsonObject params = message.value(QStringLiteral("params")).toObject();
            const int id = params.value(QStringLiteral("id")).toInt();
            const QJsonValue data = params.value(QStringLiteral("data"));
            emit channelData(id, data);
            const auto it = m_channels.constFind(id);
            if (it != m_channels.cend() && it.value().callback) {
                it.value().callback(data);
            }
        } else if (message.contains(QStringLiteral("id"))) {
            handleServerRequest(message);
        }
        return;
    }
    if (message.contains(QStringLiteral("id"))) {
        handleResponse(message);
    }
}

void IdeServerHost::handleResponse(const QJsonObject &message) {
    const QJsonValue idValue = message.value(QStringLiteral("id"));
    qint64 id = -1;
    if (idValue.isDouble()) {
        id = static_cast<qint64>(idValue.toDouble());
    } else if (idValue.isString()) {
        id = idValue.toString().toLongLong();
    }
    const auto it = m_pending.find(id);
    if (it == m_pending.end()) {
        return;
    }
    Pending pending = std::move(it.value());
    m_pending.erase(it);

    if (message.contains(QStringLiteral("error"))) {
        const QJsonObject error = message.value(QStringLiteral("error")).toObject();
        const int code = static_cast<int>(error.value(QStringLiteral("code")).toDouble());
        const QString raw = error.value(QStringLiteral("message")).toString();
        QString kind;
        QString text = raw;
        const QJsonObject ideError = parseIdeError(raw, &kind);
        if (!ideError.isEmpty()) {
            text = ideError.value(QStringLiteral("message")).toString(text);
        }
        if (pending.callback) {
            pending.callback(RpcResult::failure(code, text, kind));
        }
        return;
    }
    if (pending.callback) {
        pending.callback(RpcResult::success(message.value(QStringLiteral("result"))));
    }
}

void IdeServerHost::handleServerRequest(const QJsonObject &message) {
    const QJsonValue idValue = message.value(QStringLiteral("id"));
    const QString method = message.value(QStringLiteral("method")).toString();
    QJsonObject response;
    response.insert(QStringLiteral("jsonrpc"), QStringLiteral("2.0"));
    response.insert(QStringLiteral("id"), idValue);
    if (method == QLatin1String("plugin_secret")) {
        response.insert(QStringLiteral("result"), QJsonValue::Null);
    } else {
        QJsonObject error;
        error.insert(QStringLiteral("code"), kErrorMethodNotFound);
        error.insert(QStringLiteral("message"),
                     QStringLiteral("method %1 is not supported").arg(method));
        response.insert(QStringLiteral("error"), error);
    }
    sendMessage(response);
}

void IdeServerHost::sendMessage(const QJsonObject &message) {
    if (m_process->state() != QProcess::Running) {
        return;
    }
    const QByteArray body = QJsonDocument(message).toJson(QJsonDocument::Compact);
    const QByteArray header = QByteArrayLiteral("Content-Length: ") +
                              QByteArray::number(body.size()) + QByteArrayLiteral("\r\n\r\n");
    m_process->write(header);
    m_process->write(body);
}

qint64 IdeServerHost::request(const QString &method, const QJsonObject &params, RpcCallback cb,
                              const QString &window) {
    if (m_process->state() != QProcess::Running) {
        if (cb) {
            cb(RpcResult::failure(
                kErrorUnavailable,
                m_errorString.isEmpty() ? QStringLiteral("sidecar 未运行") : m_errorString,
                QStringLiteral("unavailable")));
        }
        return -1;
    }
    const qint64 id = m_nextId++;
    m_pending.insert(id, Pending{std::move(cb), method, window});
    QJsonObject message;
    message.insert(QStringLiteral("jsonrpc"), QStringLiteral("2.0"));
    message.insert(QStringLiteral("id"), id);
    message.insert(QStringLiteral("method"), method);
    message.insert(QStringLiteral("params"), params);
    sendMessage(message);
    return id;
}

qint64 IdeServerHost::invokeForWindow(const QString &windowId, const QString &cmd,
                                      const QJsonObject &args, RpcCallback cb) {
    if (m_state != State::Ready) {
        if (cb) {
            cb(RpcResult::failure(
                kErrorUnavailable,
                m_errorString.isEmpty() ? QStringLiteral("sidecar 尚未就绪") : m_errorString,
                QStringLiteral("unavailable")));
        }
        return -1;
    }
    QJsonObject params;
    params.insert(QStringLiteral("window"), windowId);
    params.insert(QStringLiteral("cmd"), cmd);
    params.insert(QStringLiteral("args"), args);
    return request(QStringLiteral("invoke"), params, std::move(cb), windowId);
}

int IdeServerHost::openChannel(const QString &windowId, ChannelCallback cb) {
    const int id = m_nextChannelId++;
    m_channels.insert(id, Channel{windowId, std::move(cb)});
    return id;
}

void IdeServerHost::closeChannel(const QString &windowId, int channelId) {
    const auto it = m_channels.find(channelId);
    if (it != m_channels.end() && it.value().window == windowId) {
        m_channels.erase(it);
    }
}

IdeWindowSession *IdeServerHost::createSession(const QString &windowId, QObject *parent) {
    m_windows.insert(windowId);
    return steer::boundary::qt::createQt<IdeWindowSession>(this, windowId, parent);
}

bool IdeServerHost::hasWindow(const QString &windowId) const {
    return m_windows.contains(windowId);
}

void IdeServerHost::detachWindow(const QString &windowId) {
    if (!m_windows.remove(windowId)) {
        return;
    }
    for (auto it = m_pending.begin(); it != m_pending.end();) {
        if (it.value().window == windowId) {
            it = m_pending.erase(it);
        } else {
            ++it;
        }
    }
    for (auto it = m_channels.begin(); it != m_channels.end();) {
        if (it.value().window == windowId) {
            it = m_channels.erase(it);
        } else {
            ++it;
        }
    }
    if (m_windows.isEmpty() && m_state != State::Stopped) {
        QMetaObject::invokeMethod(
            this,
            [this]() {
                if (m_windows.isEmpty() && m_state != State::Stopped) {
                    stop();
                }
            },
            Qt::QueuedConnection);
    }
}

}  // namespace quickidea
