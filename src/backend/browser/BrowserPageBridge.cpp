#include "browser/BrowserPageBridge.h"

#include <QJsonDocument>
#include <QJsonObject>
#include <QQmlEngine>

#include "boundary/qt_ownership.h"
#include "browser/BrowserContext.h"

namespace steer::browser {

QObject *BrowserPageBridge::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<BrowserPageBridge>();
}

BrowserPageBridge::BrowserPageBridge(QObject *parent) : QObject(parent) {}

void BrowserPageBridge::setSheetId(const QString &sheetId) {
    if (m_sheetId == sheetId) return;
    m_sheetId = sheetId;
    emit sheetIdChanged();
}

void BrowserPageBridge::setPageTitle(const QString &pageTitle) {
    if (m_pageTitle == pageTitle) return;
    m_pageTitle = pageTitle;
    emit pageTitleChanged();
}

void BrowserPageBridge::setPageUrl(const QString &pageUrl) {
    if (m_pageUrl == pageUrl) return;
    m_pageUrl = pageUrl;
    emit pageUrlChanged();
}

void BrowserPageBridge::report(const QString &payloadJson) {
    const QJsonDocument doc = QJsonDocument::fromJson(payloadJson.toUtf8());
    if (!doc.isObject()) return;
    const QJsonObject payload = doc.object();
    const QString kind = payload.value(QStringLiteral("kind")).toString();
    BrowserContext *ctx = context();
    if (!ctx) return;
    if (kind == QLatin1String("text")) {
        ctx->publishText(m_sheetId, m_pageTitle, m_pageUrl,
                         payload.value(QStringLiteral("text")).toString());
        return;
    }
    if (kind == QLatin1String("element")) {
        const QJsonObject element = payload.value(QStringLiteral("element")).toObject();
        if (element.isEmpty()) return;
        ctx->publishElement(m_sheetId, m_pageTitle, m_pageUrl, element);
        emit pickerFinished();
    }
}

void BrowserPageBridge::cancelPicker() { emit pickerFinished(); }

BrowserContext *BrowserPageBridge::context() {
    if (m_context) return m_context;
    QQmlEngine *engine = qmlEngine(this);
    if (!engine) return nullptr;
    m_context = engine->singletonInstance<BrowserContext *>(QStringLiteral("Steer"),
                                                            QStringLiteral("BrowserContext"));
    return m_context;
}

}  // namespace steer::browser
