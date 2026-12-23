#pragma once

#include <QtQml/qqmlregistration.h>

#include <QList>
#include <QObject>
#include <QPair>
#include <QPointer>
#include <QString>
#include <QVariant>
#include <QVariantList>

#include "ThinkingSession.h"

class QJSEngine;
class QQmlEngine;
class QTimer;

// ThinkingPort：thinking sheet 与后端之间的会话端点工厂 + mock 会话（原
// Steer/thinking/ThinkingPort.qml 迁入 C++，契约表面见 ThinkingSession.h）。
//
// sheet 的唯一入口是 attach(sessionId, workspaceRoot)：
//   · mock 模式返回自身——本单例即 mock 会话（16ms 泵消费 MockAgent 时间线，
//     40ms 合帧把 assistant delta 与每工具输出合并成单事件）；台架 / qmltest
//     以 ThinkingPort.event(...) 直驱 sheet 子件，与此前契约完全一致。mock 是
//     单会话语境（bench 只挂一张 sheet），多 sheet 共用同一 mock 端点；
//   · real 模式委派 ThinkingLink.attach，返回该会话的专属端点（每 sheet 一个）。
//
// 本类自身的契约方法/信号在 real 模式下保留为**遗留面**：方法委派 ThinkingLink
// 的遗留目标（最近一次 attach/open 的会话），信号转发该目标的五信号——仅供
// 自检探针 / 契约测试 / 台架观测，生产 QML 不再直接消费（sheet 子件一律经注入
// 的 ThinkingSession 端点）。
class ThinkingPort : public ThinkingSession {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ThinkingPort(QObject *parent = nullptr);

    bool mockMode() const override;
    void setMockMode(bool mode) override;
    QString sessionId() const override;
    QString approvalMode() const override;
    QString accessMode() const override;
    void setAccessMode(const QString &mode) override;
    QString effort() const override;
    void setEffort(const QString &level) override;

    // 契约原语（mock 时间线起播；空 sessionId = 新会话）。real 模式等价 attach
    // 到遗留目标但不返回端点——sheet 走 attach。
    Q_INVOKABLE void open(const QString &sessionId, const QString &workspaceRoot);
    // sheet 接线入口：返回该会话的端点（mock = this；real = ThinkingLink 端点）。
    Q_INVOKABLE ThinkingSession *attach(const QString &sessionId, const QString &workspaceRoot);

    // ---- 冻结契约：方法面（mock 驱动时间线；real 委派遗留目标）----
    void sendUser(const QVariant &text, const QVariant &quotes) override;
    void steer(const QString &text) override;
    void followUp(const QString &text) override;
    void sendWithMode(const QString &text, const QString &mode, const QVariant &quotes) override;
    // 带图发送（issues-1222 #3）：mock 会话在 user 事件回显 images（段二 QML 附件条 /
    // 看图器可在 mock 下开发）；real 委派遗留目标的 *WithImages。其余三个带图方法沿用
    // 基类默认（委托无图版本——mock 的 steer/followUp 只发 note，无行可回显）。
    void sendUserWithImages(const QVariant &text, const QVariant &quotes,
                            const QVariant &images) override;
    void abort(const QString &reason) override;
    void approve(const QString &id, const QString &decision) override;
    void requestCommands() override;
    void requestFiles(const QString &query) override;
    void close() override;
    void forceClose() override;
    void notifyShown(bool shown) override;
    void requestQueue() override;
    void queueRemove(const QString &id) override;
    void queueSetMode(const QString &id, const QString &mode) override;
    void queueReorder(const QString &id, const QString &beforeId) override;
    void queueClear() override;
    void queueSendNow(const QString &id) override;
    void editUserRow(const QString &rowId, const QString &newText) override;
    void retryTurn(const QString &turnId) override;
    void forkFromRow(const QString &fromRowId) override;
    void rewindFiles(const QString &turnId, const QVariant &paths) override;
    void copyToClipboard(const QString &text) override;
    void requestModelsFor(const QString &source) override;
    void requestLogin() override;
    void loginSelect(const QString &provider) override;
    void loginCancel() override;
    void loginApiKey(const QString &provider, const QString &key) override;
    void requestUsage() override;
    void setModel(const QString &provider, const QString &modelId) override;
    void setApprovalMode(const QString &mode) override;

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
    quint64 m_attachGen = 0;  // mock attach 代际（close 推进；延后起播前已关则作废）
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
    // 三档运维真源的 mock 镜像（real 模式 sheet 经端点读 ThinkingLink 真源，
    // 这里的值只在 mock 会话上被读到）
    QString m_approvalMode = QStringLiteral("sandbox");
    QString m_accessMode = QStringLiteral("sandbox");
    QString m_effort = QStringLiteral("off");
    QTimer *m_pump = nullptr;
    QTimer *m_flushTimer = nullptr;
    QTimer *m_snapTimer = nullptr;
    QTimer *m_loginTimer = nullptr;
};
