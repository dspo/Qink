#pragma once

#include <QtQml/qqmlregistration.h>

#include <QList>
#include <QObject>
#include <QPair>
#include <QPointer>
#include <QString>
#include <QVariant>
#include <QVariantList>

class QJSEngine;
class QQmlEngine;
class QTimer;

// ThinkingPort：thinking sheet 与后端之间冻结契约的单例表面（原
// Steer/thinking/ThinkingPort.qml 迁入 C++，QML API 保持）。
//
// mock 模式驱动 MockAgent 时间线：16ms 泵消费到期事件，40ms 合帧把 assistant
// delta 与每工具输出合并成单事件；real 模式逐方法委派 C++ ThinkingLink 并转发
// 五信号（UI 只认 ThinkingPort）。冻结契约：
//   signals event(type,payload) / snapshotReady(sessionId,entries) /
//           stateChanged(busy,unread,failed) / commandsReady(list) / filesReady(query,list)
//   methods open(sessionId,workspaceRoot) / sendUser(text,quotes) / steer(text) /
//           followUp(text) / abort(reason) / approve(id,decision) /
//           requestCommands() / requestFiles(query) / close()
// 非冻结运维面：forceClose（SheetLifecycle.forceHook 宽限到点强释）。
class ThinkingPort : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    Q_PROPERTY(bool mockMode READ mockMode WRITE setMockMode NOTIFY mockModeChanged)
    // 测试/诊断探针：当前打开会话 id（原 QML 内部 `_session`；空串 = 未开）。
    Q_PROPERTY(QString _session READ sessionId NOTIFY sessionIdChanged)

public:
    // 冻结契约信号名为 event(type,payload)（QML onEvent）；引入基类 QEvent 入口
    // 避免 -Woverloaded-virtual 隐藏告警（QML 信号面仍只暴露契约两参 event）。
    using QObject::event;

    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ThinkingPort(QObject *parent = nullptr);

    bool mockMode() const;
    void setMockMode(bool mode);
    QString sessionId() const;

    Q_INVOKABLE void open(const QString &sessionId, const QString &workspaceRoot);
    Q_INVOKABLE void sendUser(const QVariant &text, const QVariant &quotes);
    Q_INVOKABLE void steer(const QString &text);
    Q_INVOKABLE void followUp(const QString &text);
    Q_INVOKABLE void abort(const QString &reason);
    Q_INVOKABLE void approve(const QString &id, const QString &decision);
    Q_INVOKABLE void requestCommands();
    Q_INVOKABLE void requestFiles(const QString &query);
    Q_INVOKABLE void close();
    Q_INVOKABLE void forceClose();

    // ---- 模型/登录/用量来源（OpenCode Go + Pi，运维面非契约）----
    // real 模式委派 ThinkingLink 同名方法；mock 模式产生夹具事件（models /
    // login / opencode_usage / context_usage）驱动 QML 交互回归。
    Q_INVOKABLE void requestModelsFor(const QString &source);
    Q_INVOKABLE void requestLogin();
    // 剪贴板写入（登录卡验证码复制；real 委派 ThinkingLink 同名方法；mock 无面 no-op）。
    Q_INVOKABLE void copyToClipboard(const QString &text);
    Q_INVOKABLE void loginSelect(const QString &provider);
    Q_INVOKABLE void loginCancel();
    Q_INVOKABLE void loginApiKey(const QString &provider, const QString &key);
    Q_INVOKABLE void requestUsage();

signals:
    void mockModeChanged();
    void sessionIdChanged();
    void event(const QString &type, const QVariant &payload);
    void snapshotReady(const QString &sessionId, const QVariant &entries);
    void stateChanged(bool busy, bool unread, bool failed);
    void commandsReady(const QVariantList &list);
    void filesReady(const QString &query, const QVariantList &list);

private Q_SLOTS:
    void onLinkSessionEvent(const QString &type, const QVariant &payload);
    void onLinkSnapshotReady(const QString &sessionId, const QVariant &entries);
    void onLinkStateChanged(bool busy, bool unread, bool failed);
    void onLinkCommandsReady(const QVariantList &list);
    void onLinkFilesReady(const QString &query, const QVariantList &list);

private:
    QObject *linkObject();
    void invokeLink(const char *method, const QString &a0, const QString &a1);
    void invokeLinkOne(const char *method, const QString &a0);
    void invokeLinkNoArg(const char *method);
    void startPump();
    void stopPump();
    void pumpTick();
    void bufferEvent(const QVariantMap &ev);
    void flushPending();
    void setBusy(bool busy);
    void dropPending();
    void setSession(const QString &session);

    bool m_mockMode = true;
    QString m_session;
    QString m_scenario = QStringLiteral("tour");
    bool m_snapshotMode = false;
    QVariantList m_tl;
    qsizetype m_tlIdx = 0;
    qint64 m_t0 = 0;
    bool m_busy = false;
    bool m_failed = false;
    bool m_lastBusy = false;
    bool m_lastFailed = false;
    bool m_hasPendMsg = false;
    QString m_pendText;
    QString m_pendThink;
    QList<QPair<QString, QString>> m_pendTools;
    QPointer<QObject> m_link;
    QString m_loginProvider;
    QTimer *m_pump = nullptr;
    QTimer *m_flushTimer = nullptr;
    QTimer *m_snapTimer = nullptr;
    QTimer *m_loginTimer = nullptr;
};
