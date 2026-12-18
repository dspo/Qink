#include "QuoteComposerLogic.h"

#include <QJsonArray>
#include <QJsonDocument>

#include "boundary/qt_ownership.h"

namespace {

QString compactJson(const QVariant &value) {
    const QJsonDocument doc = QJsonDocument::fromVariant(value);
    if (!doc.isArray() && !doc.isObject()) return QStringLiteral("[]");
    return QString::fromUtf8(doc.toJson(QJsonDocument::Compact).trimmed());
}

QVariantList anchorsOf(const QString &spansJson) {
    if (spansJson.isEmpty()) return {};
    const QJsonDocument doc = QJsonDocument::fromJson(spansJson.toUtf8());
    if (!doc.isArray()) return {};
    return doc.array().toVariantList();
}

QVariantMap sourceOf(const QVariantList &spans) {
    QVariantMap source{{QStringLiteral("rowId"), QString()},
                       {QStringLiteral("blockId"), QString()},
                       {QStringLiteral("start"), 0},
                       {QStringLiteral("end"), 0}};
    if (spans.isEmpty()) return source;
    const QVariantMap first = spans.at(0).toMap();
    for (const QString &key : source.keys()) {
        if (first.contains(key)) source.insert(key, first.value(key));
    }
    return source;
}

}  // namespace

QObject *QuoteComposerLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<QuoteComposerLogic>();
}

QuoteComposerLogic::QuoteComposerLogic(QObject *parent) : QObject(parent) {}

QVariant QuoteComposerLogic::rowFromQuote(const QVariantMap &info) const {
    if (!info.contains(QStringLiteral("text")) || !info.value(QStringLiteral("text")).isValid())
        return QVariant();
    QVariant anchorsValue = info.value(QStringLiteral("anchors"));
    QVariantList anchors;
    if (anchorsValue.typeId() == QMetaType::QVariantList) anchors = anchorsValue.toList();
    return QVariantMap{
        {QStringLiteral("quoteText"), info.value(QStringLiteral("text")).toString()},
        {QStringLiteral("comment"), QString()},
        {QStringLiteral("spansJson"), compactJson(anchors)},
    };
}

QVariantList QuoteComposerLogic::buildQuotes(const QVariantList &rows) const {
    QVariantList out;
    out.reserve(rows.size());
    for (const QVariant &entry : rows) {
        const QVariantMap row = entry.toMap();
        const QVariantList spans = anchorsOf(row.value(QStringLiteral("spansJson")).toString());
        QVariantMap item{
            {QStringLiteral("text"), row.value(QStringLiteral("quoteText")).toString()},
            {QStringLiteral("comment"), row.value(QStringLiteral("comment")).toString()},
            {QStringLiteral("source"), sourceOf(spans)},
        };
        if (spans.size() > 1) item.insert(QStringLiteral("anchors"), spans);
        out.append(item);
    }
    return out;
}

bool QuoteComposerLogic::canFire(const QString &text, int quoteCount) const {
    return !text.trimmed().isEmpty() || quoteCount != 0;
}
