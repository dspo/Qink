#pragma once

#include <QObject>
#include <QSet>
#include <QString>
#include <QVariant>
#include <QVariantMap>

class SheetBroker;

// SheetClient：调用方作用域 facade（宿主按 caller 的 sheetId 创建并注入/绑定）。
// 调用方不再自报 containerId/callerSheetId；本对象把绑定的 callerSheetId 交给
// SheetBroker 做同 container 解析与路由。异步调用结果经 callFinished 回传，
// 只投递本 client 发起的 requestId。
class SheetClient : public QObject {
    Q_OBJECT

    Q_PROPERTY(QString callerSheetId READ callerSheetId CONSTANT)

public:
    explicit SheetClient(QObject *parent = nullptr);
    explicit SheetClient(SheetBroker *broker, QString callerSheetId, QObject *parent = nullptr);

    QString callerSheetId() const { return m_callerSheetId; }

    Q_INVOKABLE QVariantMap listSheets() const;
    Q_INVOKABLE QVariantMap getSheet(const QVariant &target) const;
    Q_INVOKABLE QVariantMap describeSheet(const QString &targetSheetId) const;
    Q_INVOKABLE QVariantMap describeMethod(const QString &targetSheetId,
                                           const QString &method) const;
    Q_INVOKABLE QString callSheet(const QString &targetSheetId, const QString &method,
                                  const QVariantMap &params);
    Q_INVOKABLE QString callSheetWithTimeout(const QString &targetSheetId, const QString &method,
                                             const QVariantMap &params, int timeoutMs);
    Q_INVOKABLE QVariantMap screenshotSheet(const QString &targetSheetId);
    Q_INVOKABLE QVariantMap blobInfo(const QString &blobId) const;

signals:
    void callFinished(const QString &requestId, const QVariantMap &result);

private:
    void forwardResult(const QString &requestId, const QVariantMap &result);
    QVariantMap errorObject(const QString &code, const QString &message) const;

    SheetBroker *m_broker = nullptr;
    QString m_callerSheetId;
    QSet<QString> m_pending;
};
