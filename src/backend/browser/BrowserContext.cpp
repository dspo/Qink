#include "browser/BrowserContext.h"

#include <QJsonDocument>
#include <QJsonValue>
#include <QStringList>
#include <algorithm>

#include "boundary/qt_ownership.h"

namespace steer::browser {
namespace {

QString clampChars(const QString &input, int maxChars, bool *truncated) {
    const auto limit = static_cast<qsizetype>(maxChars);
    if (input.size() <= limit) {
        if (truncated) *truncated = false;
        return input;
    }
    if (truncated) *truncated = true;
    qsizetype cut = limit;
    // 不把 surrogate pair 从中间切开（截断后仍是合法 UTF-16 文本）。
    if (cut > 0 && input.at(cut - 1).isHighSurrogate()) --cut;
    return input.left(cut) + QStringLiteral("…");
}

QJsonObject pageObject(const QString &title, const QString &url) {
    return QJsonObject{
        {QStringLiteral("title"), clampChars(title, kMaxContextPageTitleChars, nullptr)},
        {QStringLiteral("url"), clampChars(url, kMaxContextPageUrlChars, nullptr)},
    };
}

bool eligibleAttribute(const QString &key) {
    return !key.isEmpty() && key.size() <= 80 && key != QLatin1String("style") &&
           !key.startsWith(QLatin1String("on"));
}

QJsonObject compactAttributes(const QJsonObject &raw, bool *truncated) {
    static const QStringList kPriority = {
        QStringLiteral("id"),         QStringLiteral("class"),       QStringLiteral("role"),
        QStringLiteral("aria-label"), QStringLiteral("href"),        QStringLiteral("src"),
        QStringLiteral("alt"),        QStringLiteral("title"),       QStringLiteral("name"),
        QStringLiteral("type"),       QStringLiteral("placeholder"),
    };
    QStringList keys;
    for (const QString &key : kPriority) {
        if (raw.contains(key) && eligibleAttribute(key)) keys.append(key);
    }
    QStringList rest = raw.keys();
    rest.sort();
    for (const QString &key : rest) {
        if (eligibleAttribute(key) && !keys.contains(key)) keys.append(key);
    }
    const auto limit = static_cast<qsizetype>(kMaxContextAttributeCount);
    if (truncated) *truncated = keys.size() > limit;
    QJsonObject out;
    for (qsizetype i = 0; i < keys.size() && i < limit; ++i) {
        const QString &key = keys.at(i);
        out.insert(key,
                   clampChars(raw.value(key).toString(), kMaxContextAttributeValueChars, nullptr));
    }
    return out;
}

QJsonObject rectObject(const QJsonObject &raw) {
    QJsonObject out;
    const QStringList keys = {QStringLiteral("x"), QStringLiteral("y"), QStringLiteral("width"),
                              QStringLiteral("height")};
    for (const QString &key : keys) {
        if (raw.contains(key)) out.insert(key, raw.value(key).toInt());
    }
    return out;
}

}  // namespace

QJsonObject buildTextContext(const QString &pageTitle, const QString &pageUrl,
                             const QString &text) {
    bool truncated = false;
    const QString clipped = clampChars(text, kMaxContextSelectedTextChars, &truncated);
    const QJsonObject selection{
        {QStringLiteral("type"), QStringLiteral("text")},
        {QStringLiteral("text"), clipped},
        {QStringLiteral("chars"), static_cast<double>(text.size())},
        {QStringLiteral("truncated"), truncated},
    };
    return QJsonObject{
        {QStringLiteral("schema"), QStringLiteral("steer.browser-context.v1")},
        {QStringLiteral("page"), pageObject(pageTitle, pageUrl)},
        {QStringLiteral("selection"), selection},
    };
}

QJsonObject buildElementContext(const QString &pageTitle, const QString &pageUrl,
                                const QJsonObject &element) {
    const QString rawTag = element.value(QStringLiteral("tag")).toString();
    const QString rawSelector = element.value(QStringLiteral("selector")).toString();
    const QString rawText = element.value(QStringLiteral("text")).toString();
    const QString rawHtml = element.value(QStringLiteral("html")).toString();

    bool textTruncated = false;
    const QString text = clampChars(rawText, kMaxContextElementTextChars, &textTruncated);
    const auto reportedTextChars =
        static_cast<qint64>(element.value(QStringLiteral("textChars")).toDouble(0));
    const qint64 textChars =
        std::max<qint64>(reportedTextChars, static_cast<qint64>(rawText.size()));

    bool htmlTruncated = false;
    const QString html = clampChars(rawHtml, kMaxContextElementHtmlChars, &htmlTruncated);
    const auto reportedHtmlChars =
        static_cast<qint64>(element.value(QStringLiteral("htmlChars")).toDouble(0));
    const qint64 htmlChars =
        std::max<qint64>(reportedHtmlChars, static_cast<qint64>(rawHtml.size()));

    bool attributesTruncated = false;
    const QJsonObject attributes = compactAttributes(
        element.value(QStringLiteral("attributes")).toObject(), &attributesTruncated);

    QJsonObject selection{
        {QStringLiteral("type"), QStringLiteral("element")},
        {QStringLiteral("tag"), clampChars(rawTag, kMaxContextElementTagChars, nullptr)},
        {QStringLiteral("selector"),
         clampChars(rawSelector, kMaxContextElementSelectorChars, nullptr)},
        {QStringLiteral("text"), text},
        {QStringLiteral("textChars"), static_cast<double>(textChars)},
        {QStringLiteral("textTruncated"), textTruncated},
        {QStringLiteral("html"), html},
        {QStringLiteral("htmlChars"), static_cast<double>(htmlChars)},
        {QStringLiteral("htmlTruncated"), htmlTruncated},
        {QStringLiteral("attributes"), attributes},
        {QStringLiteral("attributesTruncated"), attributesTruncated},
    };
    const QJsonObject rect = rectObject(element.value(QStringLiteral("rect")).toObject());
    if (!rect.isEmpty()) selection.insert(QStringLiteral("rect"), rect);
    return QJsonObject{
        {QStringLiteral("schema"), QStringLiteral("steer.browser-context.v1")},
        {QStringLiteral("page"), pageObject(pageTitle, pageUrl)},
        {QStringLiteral("selection"), selection},
    };
}

QString serializeContext(const QJsonObject &context) {
    return QString::fromUtf8(QJsonDocument(context).toJson(QJsonDocument::Indented));
}

QObject *BrowserContext::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<BrowserContext>();
}

BrowserContext::BrowserContext(QObject *parent) : QObject(parent) {}

void BrowserContext::clear() { reset(); }

void BrowserContext::clearForSheet(const QString &sheetId) {
    if (sheetId.isEmpty() || m_sourceSheetId == sheetId) reset();
}

void BrowserContext::publishText(const QString &sheetId, const QString &pageTitle,
                                 const QString &pageUrl, const QString &text) {
    const QString cleaned = text.trimmed();
    if (cleaned.isEmpty()) {
        if (m_selectionKind == QLatin1String("text") && m_sourceSheetId == sheetId) reset();
        return;
    }
    apply(sheetId, QStringLiteral("text"),
          serializeContext(buildTextContext(pageTitle, pageUrl, cleaned)));
}

void BrowserContext::publishElement(const QString &sheetId, const QString &pageTitle,
                                    const QString &pageUrl, const QJsonObject &element) {
    if (element.isEmpty()) return;
    apply(sheetId, QStringLiteral("element"),
          serializeContext(buildElementContext(pageTitle, pageUrl, element)));
}

void BrowserContext::apply(const QString &sheetId, const QString &kind,
                           const QString &contextJson) {
    if (m_contextJson == contextJson && m_selectionKind == kind && m_sourceSheetId == sheetId)
        return;
    m_contextJson = contextJson;
    m_selectionKind = kind;
    m_sourceSheetId = sheetId;
    emit contextChanged();
}

void BrowserContext::reset() {
    if (m_contextJson.isEmpty() && m_selectionKind.isEmpty() && m_sourceSheetId.isEmpty()) return;
    m_contextJson.clear();
    m_selectionKind.clear();
    m_sourceSheetId.clear();
    emit contextChanged();
}

}  // namespace steer::browser
