#include "host/SheetClient.h"

#include <utility>

#include "host/SheetBroker.h"

SheetClient::SheetClient(QObject *parent) : QObject(parent) {}

SheetClient::SheetClient(SheetBroker *broker, QString callerSheetId, QObject *parent)
    : QObject(parent), m_broker(broker), m_callerSheetId(std::move(callerSheetId)) {
    if (m_broker) {
        connect(m_broker, &SheetBroker::callFinished, this,
                [this](const QString &requestId, const QVariantMap &result) {
                    forwardResult(requestId, result);
                });
    }
}

void SheetClient::forwardResult(const QString &requestId, const QVariantMap &result) {
    if (!m_pending.contains(requestId)) return;
    m_pending.remove(requestId);
    emit callFinished(requestId, result);
}

QVariantMap SheetClient::errorObject(const QString &code, const QString &message) const {
    return QVariantMap{
        {QStringLiteral("ok"), false},
        {QStringLiteral("error"),
         QVariantMap{{QStringLiteral("code"), code}, {QStringLiteral("message"), message}}},
    };
}

QVariantMap SheetClient::listSheets() const {
    if (!m_broker)
        return errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
    return m_broker->listSheets(m_callerSheetId);
}

QVariantMap SheetClient::getSheet(const QVariant &target) const {
    if (!m_broker)
        return errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
    return m_broker->getSheet(m_callerSheetId, target);
}

QVariantMap SheetClient::describeSheet(const QString &targetSheetId) const {
    if (!m_broker)
        return errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
    return m_broker->describeSheet(m_callerSheetId, targetSheetId);
}

QVariantMap SheetClient::describeMethod(const QString &targetSheetId, const QString &method) const {
    if (!m_broker)
        return errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
    return m_broker->describeMethod(m_callerSheetId, targetSheetId, method);
}

QString SheetClient::callSheet(const QString &targetSheetId, const QString &method,
                               const QVariantMap &params) {
    return callSheetWithTimeout(targetSheetId, method, params, 3000);
}

QString SheetClient::callSheetWithTimeout(const QString &targetSheetId, const QString &method,
                                          const QVariantMap &params, int timeoutMs) {
    if (!m_broker) {
        const QString requestId = QStringLiteral("sheet-client-error");
        const QVariantMap result =
            errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
        QMetaObject::invokeMethod(
            this, [this, requestId, result]() { emit callFinished(requestId, result); },
            Qt::QueuedConnection);
        return requestId;
    }
    const QString requestId =
        m_broker->callSheetWithTimeout(m_callerSheetId, targetSheetId, method, params, timeoutMs);
    m_pending.insert(requestId);
    return requestId;
}

QVariantMap SheetClient::screenshotSheet(const QString &targetSheetId) {
    if (!m_broker)
        return errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
    return m_broker->screenshotSheet(m_callerSheetId, targetSheetId);
}

QVariantMap SheetClient::blobInfo(const QString &blobId) const {
    if (!m_broker)
        return errorObject(QStringLiteral("sheet_not_found"), QStringLiteral("no broker"));
    return m_broker->blobInfo(m_callerSheetId, blobId);
}
