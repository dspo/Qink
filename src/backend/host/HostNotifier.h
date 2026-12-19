#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QObject>
#include <QPointer>
#include <QSet>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 宿主系统通知策略（原 Steer/HostNotifier.qml 迁 C++ QML 单例）。
// 事实（EventBus / AttentionRegistry）→ 呈现策略 → 平台落地（SystemNotifier）。
// ShellStore/AttentionRegistry/SystemNotifier 均经 QML 引擎单例取同一实例。
class HostNotifier : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    Q_PROPERTY(QVariantMap active READ active NOTIFY activeChanged)
    Q_PROPERTY(int terminalMinIntervalMs READ terminalMinIntervalMs CONSTANT)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit HostNotifier(QObject *parent = nullptr);

    QVariantMap active() const;
    int terminalMinIntervalMs() const;

    Q_INVOKABLE void markToastShown(const QString &sheetId);
    Q_INVOKABLE void onFrameworkEvent(const QVariantMap &ev);
    Q_INVOKABLE void notifyTerminal(const QString &sheetId, const QString &title,
                                    const QString &body);
    Q_INVOKABLE void notifyShutdownFailure(const QString &message);
    Q_INVOKABLE void reconcile();
    Q_INVOKABLE void dropSheet(const QString &sheetId);

signals:
    void activeChanged();

private slots:
    void onSystemActivated(const QString &identifier);
    void onSystemReplied(const QString &identifier, const QString &text);
    void onAttentionCleared(const QVariantMap &entry);
    void onShellWindowActiveChanged();

private:
    void ensureAttached();
    QObject *engineSingleton(const char *name) const;
    QObject *shellObject() const;
    bool shellWindowActive() const;
    QVariant callShell1(const char *method, const QVariant &a0) const;
    void callShellVoid1(const char *method, const QVariant &a0) const;
    void callShellVoid2(const char *method, const QVariant &a0, const QVariant &a1) const;
    void callShellVoid3(const char *method, const QVariant &a0, const QVariant &a1,
                        const QVariant &a2) const;
    QVariantMap sheetHandlesMap() const;
    QVariantMap surfaceSpec(const QString &kind) const;
    QString sheetIdForEvent(const QVariantMap &ev) const;
    QString titleFor(const QString &sheetId) const;
    QString shellFocusSheet(const QString &sheetId) const;
    QVariantList attentionEntries() const;
    bool systemSupported() const;
    void systemNotify(const QString &identifier, const QString &title, const QString &body,
                      bool withReply) const;
    void systemCancel(const QString &identifier) const;
    void setActive(const QString &identifier, const QString &sheetId, const QString &kind);
    void removeActive(const QString &identifier);
    bool hasActive(const QString &identifier) const;
    QVariantMap activeEntry(const QString &identifier) const;
    void clearRoundMarks(const QString &sheetId);
    void notifyAttention(const QString &sheetId, const QString &summary);
    void cancelAttention(const QString &sheetId);
    void notifyWork(const QVariantMap &ev);
    static QVariantMap variantMap(const QVariant &value);
    static QObject *variantObject(const QVariant &value);
    static bool handleFailed(const QVariant &handle);

    QVariantMap m_active;
    QHash<QString, qint64> m_terminalLastAt;
    QSet<QString> m_toastShown;
    QHash<QString, QString> m_attentionSummary;
    mutable QPointer<QObject> m_shell;
    mutable QPointer<QObject> m_system;
    mutable QPointer<QObject> m_attentionRegistry;
    bool m_shellConnected = false;
    bool m_systemConnected = false;
    bool m_attentionConnected = false;
};
