// per-Sheet 窗口会话：IdeServerHost 的单 window 薄句柄，提供
// invoke/invokeIn/cancel/openChannel/commands/ready/eventReceived，
// 供 LspClient/VcsClient/InsightController/FileTreeModel/QuickIdeaController 使用。
#pragma once

#include <QJsonObject>
#include <QJsonValue>
#include <QObject>
#include <QString>
#include <QStringList>
#include <functional>

#include "ide_server_host.h"
#include "ide_types.h"

namespace quickidea {

class IdeWindowSession : public QObject {
    Q_OBJECT
    Q_PROPERTY(QString stateName READ stateName NOTIFY stateChanged)
    Q_PROPERTY(bool ready READ ready NOTIFY stateChanged)
    Q_PROPERTY(QString errorString READ errorString NOTIFY errorStringChanged)
    Q_PROPERTY(QString serverVersion READ serverVersion NOTIFY serverInfoChanged)
    Q_PROPERTY(int protocolVersion READ protocolVersion NOTIFY serverInfoChanged)
    Q_PROPERTY(int commandCount READ commandCount NOTIFY serverInfoChanged)
    Q_PROPERTY(QString window READ window CONSTANT)

public:
    using State = IdeServerHost::State;
    using RpcCallback = IdeServerHost::RpcCallback;
    using ChannelCallback = IdeServerHost::ChannelCallback;

    IdeWindowSession(IdeServerHost *host, QString windowId, QObject *parent = nullptr);
    ~IdeWindowSession() override;

    [[nodiscard]] IdeServerHost *host() const { return m_host; }
    [[nodiscard]] State state() const;
    [[nodiscard]] QString stateName() const;
    [[nodiscard]] bool ready() const;
    [[nodiscard]] QString errorString() const;
    [[nodiscard]] QString serverVersion() const;
    [[nodiscard]] int protocolVersion() const;
    [[nodiscard]] int commandCount() const;
    [[nodiscard]] const QStringList &commands() const;
    [[nodiscard]] bool hasCommand(const QString &cmd) const;
    [[nodiscard]] QString window() const { return m_windowId; }

    qint64 invoke(const QString &cmd, const QJsonObject &args = {}, RpcCallback cb = {});
    qint64 invokeIn(const QString &window, const QString &cmd, const QJsonObject &args,
                    RpcCallback cb);

    int openChannel(ChannelCallback onData);
    void closeChannel(int channelId);
    [[nodiscard]] static QJsonObject channelArgument(int channelId);

signals:
    void stateChanged();
    void errorStringChanged();
    void serverInfoChanged();
    void windowChanged();
    void eventReceived(const QString &window, const QJsonObject &event);
    void channelData(int channelId, const QJsonValue &data);
    void stderrText(const QString &text);
    void protocolError(const QString &message);

private:
    IdeServerHost *m_host = nullptr;
    QString m_windowId;
};

}  // namespace quickidea
