#include "ide_window_session.h"

#include <utility>

namespace quickidea {

IdeWindowSession::IdeWindowSession(IdeServerHost *host, QString windowId, QObject *parent)
    : QObject(parent), m_host(host), m_windowId(std::move(windowId)) {
    if (m_host == nullptr) {
        return;
    }
    connect(m_host, &QObject::destroyed, this, [this]() { m_host = nullptr; });
    connect(m_host, &IdeServerHost::stateChanged, this, &IdeWindowSession::stateChanged);
    connect(m_host, &IdeServerHost::errorStringChanged, this,
            &IdeWindowSession::errorStringChanged);
    connect(m_host, &IdeServerHost::serverInfoChanged, this, &IdeWindowSession::serverInfoChanged);
    connect(m_host, &IdeServerHost::eventReceived, this,
            [this](const QString &window, const QJsonObject &event) {
                if (window == m_windowId || window.isEmpty()) {
                    emit eventReceived(window, event);
                }
            });
    connect(m_host, &IdeServerHost::channelData, this, &IdeWindowSession::channelData);
    connect(m_host, &IdeServerHost::stderrText, this, &IdeWindowSession::stderrText);
    connect(m_host, &IdeServerHost::protocolError, this, &IdeWindowSession::protocolError);
}

IdeWindowSession::~IdeWindowSession() {
    if (m_host != nullptr) {
        m_host->detachWindow(m_windowId);
    }
}

IdeWindowSession::State IdeWindowSession::state() const {
    return m_host != nullptr ? m_host->state() : State::Stopped;
}

QString IdeWindowSession::stateName() const {
    return m_host != nullptr ? m_host->stateName() : QStringLiteral("stopped");
}

bool IdeWindowSession::ready() const { return m_host != nullptr && m_host->ready(); }

QString IdeWindowSession::errorString() const {
    return m_host != nullptr ? m_host->errorString() : QString();
}

QString IdeWindowSession::serverVersion() const {
    return m_host != nullptr ? m_host->serverVersion() : QString();
}

int IdeWindowSession::protocolVersion() const {
    return m_host != nullptr ? m_host->protocolVersion() : 0;
}

int IdeWindowSession::commandCount() const {
    return m_host != nullptr ? static_cast<int>(m_host->commands().size()) : 0;
}

const QStringList &IdeWindowSession::commands() const {
    static const QStringList empty;
    return m_host != nullptr ? m_host->commands() : empty;
}

bool IdeWindowSession::hasCommand(const QString &cmd) const {
    return m_host != nullptr && m_host->hasCommand(cmd);
}

qint64 IdeWindowSession::invoke(const QString &cmd, const QJsonObject &args, RpcCallback cb) {
    return invokeIn(m_windowId, cmd, args, std::move(cb));
}

qint64 IdeWindowSession::invokeIn(const QString &window, const QString &cmd,
                                  const QJsonObject &args, RpcCallback cb) {
    if (m_host == nullptr) {
        if (cb) {
            cb(RpcResult::failure(-32000, QStringLiteral("sidecar 宿主未初始化"),
                                  QStringLiteral("unavailable")));
        }
        return -1;
    }
    return m_host->invokeForWindow(window, cmd, args, std::move(cb));
}

int IdeWindowSession::openChannel(ChannelCallback onData) {
    if (m_host == nullptr) {
        return -1;
    }
    return m_host->openChannel(m_windowId, std::move(onData));
}

void IdeWindowSession::closeChannel(int channelId) {
    if (m_host != nullptr) {
        m_host->closeChannel(m_windowId, channelId);
    }
}

QJsonObject IdeWindowSession::channelArgument(int channelId) {
    return QJsonObject{{QStringLiteral("$channel"), channelId}};
}

}  // namespace quickidea
