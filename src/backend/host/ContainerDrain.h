#pragma once

#include <QtQml/qqmlregistration.h>

#include <QHash>
#include <QJSValue>
#include <QList>
#include <QMetaObject>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>

class QJSEngine;

// ContainerDrain：容器/sheet 终止两相编排（原 Steer/ContainerDrain.qml 迁 C++）。
// kind-blind：只认 SheetLifecycle 契约信号与 AppRegistry.surfaceSpec 的
// termination 元数据。DECLARE → ADJUDICATE → CLEANUP → FINALIZE 四相，
// 单脉冲 Timer 扫 deadline；finalizeCb 经 QJSValue 延迟调用。
class ContainerDrain : public QObject {
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(QString phase READ phase NOTIFY phaseChanged)
    Q_PROPERTY(QString reason READ reason WRITE setReason NOTIFY reasonChanged)
    Q_PROPERTY(QVariantList dialogReasons READ dialogReasons NOTIFY dialogReasonsChanged)
    Q_PROPERTY(QString dialogTitle READ dialogTitle WRITE setDialogTitle NOTIFY dialogTitleChanged)
    Q_PROPERTY(bool autoAdjudicate READ autoAdjudicate WRITE setAutoAdjudicate NOTIFY
                   autoAdjudicateChanged)
    Q_PROPERTY(int declareWindowMs READ declareWindowMs CONSTANT)
    Q_PROPERTY(int globalCapMs READ globalCapMs CONSTANT)

public:
    explicit ContainerDrain(QObject *parent = nullptr);

    QString phase() const;
    QString reason() const;
    void setReason(const QString &reason);
    QVariantList dialogReasons() const;
    QString dialogTitle() const;
    void setDialogTitle(const QString &title);
    bool autoAdjudicate() const;
    void setAutoAdjudicate(bool value);
    int declareWindowMs() const;
    int globalCapMs() const;

    Q_INVOKABLE bool start(const QVariant &ids, const QString &reason, const QString &dialogTitle,
                           const QJSValue &finalizeCb, bool autoAdjudicate = false);
    Q_INVOKABLE void declareReady(const QString &id);
    Q_INVOKABLE void declareNeedsTime(const QString &id);
    Q_INVOKABLE void declareAskUser(const QString &id, const QString &reason);
    Q_INVOKABLE void continueDrain();
    Q_INVOKABLE void cancelDrain();
    Q_INVOKABLE void sheetDone(const QString &id);
    Q_INVOKABLE void tick();

signals:
    void phaseChanged();
    void reasonChanged();
    void dialogReasonsChanged();
    void dialogTitleChanged();
    void autoAdjudicateChanged();

private slots:
    void onLifecycleReady();
    void onLifecycleNeedsTime();
    void onLifecycleAskUser(const QString &reason);
    void onLifecycleDone();

private:
    struct Sheet {
        QString state;
        QPointer<QObject> lc;
        QList<QMetaObject::Connection> connections;
        int graceMs = 0;
        qint64 deadline = 0;
        QString reason;
    };

    QObject *engineSingleton(const char *name) const;
    QObject *shellStore() const;
    QObject *appRegistry() const;
    QObject *callShellObject(const QString &method, const QString &id) const;
    QVariantMap surfaceSpec(const QString &kind) const;
    static QString objectId(const QVariant &value);

    void setPhase(const QString &phase);
    void checkDeclareComplete();
    void adjudicate();
    void proceedAll();
    void checkAllSettled();
    void forceSheet(const QString &id);
    void finalize();
    void cleanup();
    void connectLifecycle(const QString &id, QObject *lc, Sheet &sheet);
    void invokeSignal(QObject *object, const char *signal, const QVariant &arg = {});
    void invokeForceHook(QObject *lc) const;

    QString m_phase = QStringLiteral("idle");
    QString m_reason;
    QVariantList m_dialogReasons;
    QString m_dialogTitle;
    bool m_autoAdjudicate = false;
    QHash<QString, Sheet> m_sheets;
    QList<QString> m_order;
    QHash<QObject *, QString> m_lcToId;
    QJSValue m_finalizeCb;
    qint64 m_declareDeadline = 0;
    qint64 m_globalDeadline = 0;
    QTimer m_pulse;
};
