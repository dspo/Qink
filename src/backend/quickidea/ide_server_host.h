// QuickIdea 进程级 sidecar 宿主：单进程 openidea-server + 多 window 路由。
//
// 独占 QProcess stdin/stdout，负责 Content-Length 分帧、JSON-RPC 2.0 握手、
// 全局 requestId、pending 表按 window 归属、channel 按 window 归属、事件按
// window 分发，以及失败/退出/重启状态机。每个 QuickIdea Sheet 通过
// IdeWindowSession 使用唯一 window id；宿主核心不解析应用负载。
#pragma once

#include <QByteArray>
#include <QHash>
#include <QJsonObject>
#include <QJsonValue>
#include <QObject>
#include <QPointer>
#include <QProcess>
#include <QSet>
#include <QString>
#include <QStringDecoder>
#include <QStringList>
#include <QTimer>
#include <functional>

#include "ide_types.h"

namespace quickidea {

class IdeWindowSession;

class IdeServerHost : public QObject {
    Q_OBJECT

public:
    enum class State {
        Stopped,
        Starting,
        Initializing,
        Ready,
        Failed,
    };
    Q_ENUM(State)

    using RpcCallback = std::function<void(const RpcResult &)>;
    using ChannelCallback = std::function<void(const QJsonValue &)>;

    explicit IdeServerHost(QObject *parent = nullptr);
    ~IdeServerHost() override;

    // 生产单例：懒创建并挂到 QCoreApplication（应用退出析构停止 sidecar）。
    [[nodiscard]] static IdeServerHost *instance();

    // 必需命令表（握手校验：doc/fs/search/lsp/vcs 白名单统一集合）。
    [[nodiscard]] static QStringList requiredCommands();

    // 测试/诊断用覆盖；空路径恢复自动解析。
    void setExecutableOverride(const QString &path);
    void setServerHome(const QString &path);
    [[nodiscard]] QString executable() const;
    [[nodiscard]] qint64 processId() const;
    [[nodiscard]] QString serverHome() const;

    [[nodiscard]] State state() const { return m_state; }
    [[nodiscard]] QString stateName() const;
    [[nodiscard]] bool ready() const { return m_state == State::Ready; }
    [[nodiscard]] QString errorString() const { return m_errorString; }
    [[nodiscard]] QString serverVersion() const { return m_serverVersion; }
    [[nodiscard]] int protocolVersion() const { return m_protocol; }
    [[nodiscard]] const QStringList &commands() const { return m_commands; }
    [[nodiscard]] bool hasCommand(const QString &cmd) const;

    void ensureStarted();
    void restart();
    void stop();

    // IdeWindowSession 生命周期登记（通常经 createSession）。
    IdeWindowSession *createSession(const QString &windowId, QObject *parent = nullptr);
    [[nodiscard]] bool hasWindow(const QString &windowId) const;
    [[nodiscard]] int windowCount() const { return static_cast<int>(m_windows.size()); }

    // session 背面调用：
    qint64 invokeForWindow(const QString &windowId, const QString &cmd, const QJsonObject &args,
                           RpcCallback cb);
    int openChannel(const QString &windowId, ChannelCallback cb);
    void closeChannel(const QString &windowId, int channelId);
    void detachWindow(const QString &windowId);

signals:
    void stateChanged();
    void errorStringChanged();
    void serverInfoChanged();
    void eventReceived(const QString &window, const QJsonObject &event);
    void channelData(int channelId, const QJsonValue &data);
    void stderrText(const QString &text);
    void protocolError(const QString &message);

private:
    struct Pending {
        RpcCallback callback;
        QString method;
        QString window;
    };
    struct Channel {
        QString window;
        ChannelCallback callback;
    };

    void setState(State state);
    void setErrorString(const QString &error);
    void fail(const QString &message);
    void beginStart();
    void beginHandshake();
    [[nodiscard]] bool handshakeResultOk(const RpcResult &result);
    void sendMessage(const QJsonObject &message);
    qint64 request(const QString &method, const QJsonObject &params, RpcCallback cb,
                   const QString &window = {});
    void onProcessStarted();
    void onStdout();
    void onStderr();
    void onProcessFinished(int exitCode, QProcess::ExitStatus exitStatus);
    void onProcessError(QProcess::ProcessError error);
    void processBuffer();
    void handleMessage(const QJsonObject &message);
    void handleResponse(const QJsonObject &message);
    void handleServerRequest(const QJsonObject &message);
    void finishAllPending(const QString &message, bool notify);
    void clearChannels();

    QProcess *m_process = nullptr;
    State m_state = State::Stopped;
    QString m_errorString;
    QString m_executableOverride;
    QString m_serverHome;
    QString m_executable;
    QString m_serverVersion;
    int m_protocol = 0;
    QStringList m_commands;
    QByteArray m_buffer;
    QHash<qint64, Pending> m_pending;
    qint64 m_nextId = 1;
    QHash<int, Channel> m_channels;
    int m_nextChannelId = 1;
    QStringList m_recentStderr;
    QSet<QString> m_windows;
    bool m_stopping = false;
    bool m_stopInProgress = false;
    bool m_restartPending = false;
    QTimer m_handshakeTimer;
    QStringDecoder m_stderrDecoder{QStringDecoder::Utf8};
    QString m_stderrLineBuffer;
};

}  // namespace quickidea
