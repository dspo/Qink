#include "QuoteComposerLogic.h"

#include <QJsonArray>
#include <QJsonDocument>
#include <QSet>
#include <QStringList>
#include <algorithm>
#include <utility>

#include "boundary/qt_ownership.h"

namespace {

constexpr int kMaxTextLength = 8000;
constexpr int kMaxCount = 8;
constexpr int kMaxTotalLength = 16000;
constexpr int kMaxCommentLength = 2000;
constexpr int kMaxSentMarks = 64;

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

QString normalizedComment(const QString &comment) {
    return comment.trimmed().left(kMaxCommentLength);
}

QVariantMap rowFromInfo(const QVariantMap &info, const QString &id) {
    if (!info.contains(QStringLiteral("text")) || !info.value(QStringLiteral("text")).isValid())
        return {};
    QVariant anchorsValue = info.value(QStringLiteral("anchors"));
    QVariantList anchors;
    if (anchorsValue.typeId() == QMetaType::QVariantList) {
        anchors = anchorsValue.toList();
    } else if (info.value(QStringLiteral("source")).typeId() == QMetaType::QVariantMap) {
        const QVariantMap source = info.value(QStringLiteral("source")).toMap();
        if (!source.value(QStringLiteral("rowId")).toString().isEmpty()) anchors.append(source);
    }
    QVariantMap row{
        {QStringLiteral("quoteText"), info.value(QStringLiteral("text")).toString()},
        {QStringLiteral("comment"),
         normalizedComment(info.value(QStringLiteral("comment")).toString())},
        {QStringLiteral("spansJson"), compactJson(anchors)},
    };
    if (!id.isEmpty()) row.insert(QStringLiteral("id"), id);
    return row;
}

QVariantMap rowFromEntryAny(const QVariantMap &entry) {
    if (!entry.contains(QStringLiteral("quoteText"))) return rowFromInfo(entry, QString());
    QVariantMap row{
        {QStringLiteral("quoteText"), entry.value(QStringLiteral("quoteText")).toString()},
        {QStringLiteral("comment"),
         normalizedComment(entry.value(QStringLiteral("comment")).toString())},
        {QStringLiteral("spansJson"),
         compactJson(anchorsOf(entry.value(QStringLiteral("spansJson")).toString()))},
    };
    return row;
}

QString rowKey(const QVariantMap &row) {
    const QString spans = row.value(QStringLiteral("spansJson")).toString();
    if (!spans.isEmpty() && spans != QLatin1String("[]")) return QStringLiteral("a:") + spans;
    return QStringLiteral("t:") + row.value(QStringLiteral("quoteText")).toString();
}

int totalTextLength(const QVariantList &rows) {
    int total = 0;
    for (const QVariant &entry : rows)
        total +=
            static_cast<int>(entry.toMap().value(QStringLiteral("quoteText")).toString().size());
    return total;
}

QVariantMap rowCopyWithComment(const QVariantMap &row, const QString &comment) {
    QVariantMap next = row;
    next.insert(QStringLiteral("comment"), normalizedComment(comment));
    return next;
}

}  // namespace

QObject *QuoteComposerLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<QuoteComposerLogic>();
}

QuoteComposerLogic::QuoteComposerLogic(QObject *parent) : QObject(parent) {}

QVariant QuoteComposerLogic::rowFromQuote(const QVariantMap &info) const {
    QVariantMap row = rowFromInfo(info, info.value(QStringLiteral("id")).toString());
    if (row.isEmpty()) return QVariant();
    return row;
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

QString QuoteComposerLogic::composeMessage(const QString &text, const QVariantList &quotes) const {
    if (quotes.isEmpty()) return text;
    QStringList blocks;
    blocks.reserve(quotes.size());
    for (const QVariant &entry : quotes) {
        const QVariantMap quote = entry.toMap();
        const QString quoteText = quote.contains(QStringLiteral("text"))
                                      ? quote.value(QStringLiteral("text")).toString()
                                      : entry.toString();
        QStringList blockLines;
        for (const QString &line : quoteText.split(QLatin1Char('\n')))
            blockLines.append(QStringLiteral("> ") + line);
        const QString comment = quote.value(QStringLiteral("comment")).toString().trimmed();
        if (!comment.isEmpty()) {
            blockLines.append(QStringLiteral(">"));
            const QStringList commentLines = comment.split(QLatin1Char('\n'));
            for (int i = 0; i < commentLines.size(); ++i) {
                blockLines.append(i == 0 ? QStringLiteral("> 批注：") + commentLines.at(i)
                                         : QStringLiteral("> ") + commentLines.at(i));
            }
        }
        blocks.append(blockLines.join(QLatin1Char('\n')));
    }
    return blocks.join(QStringLiteral("\n>\n")) + QStringLiteral("\n\n") + text;
}

QVariantMap QuoteComposerLogic::duplicateInfo(const QVariantList &rows,
                                              const QVariantMap &info) const {
    const QVariantMap row = rowFromEntryAny(info);
    if (row.isEmpty()) return {};
    const QString key = rowKey(row);
    for (int i = 0; i < rows.size(); ++i) {
        const QVariantMap existing = rows.at(i).toMap();
        if (rowKey(existing) != key) continue;
        return QVariantMap{
            {QStringLiteral("found"), true},
            {QStringLiteral("index"), i},
            {QStringLiteral("id"), existing.value(QStringLiteral("id"))},
            {QStringLiteral("quoteText"), existing.value(QStringLiteral("quoteText"))},
            {QStringLiteral("comment"), existing.value(QStringLiteral("comment"))},
            {QStringLiteral("spansJson"), existing.value(QStringLiteral("spansJson"))}};
    }
    return {};
}

QVariantMap QuoteComposerLogic::appendRow(const QVariantList &rows, const QVariantMap &info,
                                          const QString &comment, const QString &id) const {
    QVariantMap merged = info;
    merged.insert(QStringLiteral("comment"), comment);
    const QVariantMap row = rowFromInfo(merged, id);
    if (row.isEmpty()) {
        return QVariantMap{{QStringLiteral("ok"), false},
                           {QStringLiteral("reason"), QStringLiteral("invalid")}};
    }
    const QString text = row.value(QStringLiteral("quoteText")).toString();
    if (text.isEmpty()) {
        return QVariantMap{{QStringLiteral("ok"), false},
                           {QStringLiteral("reason"), QStringLiteral("invalid")}};
    }
    if (text.size() > kMaxTextLength) {
        return QVariantMap{{QStringLiteral("ok"), false},
                           {QStringLiteral("reason"), QStringLiteral("single")}};
    }
    QVariantList output = rows;
    const QString key = rowKey(row);
    int existingIndex = -1;
    for (int i = 0; i < output.size(); ++i) {
        if (rowKey(output.at(i).toMap()) == key) {
            existingIndex = i;
            break;
        }
    }
    if (existingIndex >= 0) {
        QVariantMap existing = output.at(existingIndex).toMap();
        const QString incoming = row.value(QStringLiteral("comment")).toString();
        if (!incoming.isEmpty() &&
            existing.value(QStringLiteral("comment")).toString() != incoming) {
            existing = rowCopyWithComment(existing, incoming);
            output[existingIndex] = existing;
        }
        return QVariantMap{{QStringLiteral("ok"), true},
                           {QStringLiteral("rows"), output},
                           {QStringLiteral("duplicate"), true},
                           {QStringLiteral("index"), existingIndex},
                           {QStringLiteral("id"), existing.value(QStringLiteral("id"))}};
    }
    if (output.size() >= kMaxCount) {
        return QVariantMap{{QStringLiteral("ok"), false},
                           {QStringLiteral("reason"), QStringLiteral("count")}};
    }
    if (totalTextLength(output) + text.size() > kMaxTotalLength) {
        return QVariantMap{{QStringLiteral("ok"), false},
                           {QStringLiteral("reason"), QStringLiteral("total")}};
    }
    output.append(row);
    return QVariantMap{{QStringLiteral("ok"), true},
                       {QStringLiteral("rows"), output},
                       {QStringLiteral("duplicate"), false},
                       {QStringLiteral("index"), static_cast<int>(output.size()) - 1},
                       {QStringLiteral("id"), id}};
}

QVariantList QuoteComposerLogic::updateComment(const QVariantList &rows, const QString &id,
                                               const QString &comment) const {
    QVariantList output = rows;
    for (auto &entry : output) {
        const QVariantMap row = entry.toMap();
        if (row.value(QStringLiteral("id")).toString() != id) continue;
        entry = rowCopyWithComment(row, comment);
        break;
    }
    return output;
}

QVariantMap QuoteComposerLogic::removeRow(const QVariantList &rows, const QString &id) const {
    QVariantList output = rows;
    for (int i = 0; i < output.size(); ++i) {
        const QVariantMap row = output.at(i).toMap();
        if (row.value(QStringLiteral("id")).toString() != id) continue;
        output.removeAt(i);
        return QVariantMap{{QStringLiteral("ok"), true},
                           {QStringLiteral("rows"), output},
                           {QStringLiteral("item"), row},
                           {QStringLiteral("index"), i}};
    }
    return QVariantMap{{QStringLiteral("ok"), false}, {QStringLiteral("rows"), rows}};
}

QVariantList QuoteComposerLogic::insertRow(const QVariantList &rows, const QVariantMap &item,
                                           int index) const {
    const QString text = item.value(QStringLiteral("quoteText")).toString();
    if (text.isEmpty() || text.size() > kMaxTextLength) return rows;
    QVariantList output = rows;
    const QString key = rowKey(item);
    for (const QVariant &entry : std::as_const(output)) {
        if (rowKey(entry.toMap()) == key) return rows;
    }
    if (output.size() >= kMaxCount || totalTextLength(output) + text.size() > kMaxTotalLength)
        return rows;
    const int at = std::clamp(index, 0, static_cast<int>(output.size()));
    output.insert(at, item);
    return output;
}

QVariantMap QuoteComposerLogic::restoreRows(const QVariantList &rows, const QVariantList &items,
                                            int nextId) const {
    QVariantList output = rows;
    int next = nextId;
    for (const QVariant &entry : items) {
        QVariantMap row = rowFromEntryAny(entry.toMap());
        if (row.isEmpty()) continue;
        const QString text = row.value(QStringLiteral("quoteText")).toString();
        if (text.isEmpty() || text.size() > kMaxTextLength) continue;
        const QString key = rowKey(row);
        int existingIndex = -1;
        for (int i = 0; i < output.size(); ++i) {
            if (rowKey(output.at(i).toMap()) == key) {
                existingIndex = i;
                break;
            }
        }
        if (existingIndex >= 0) {
            QVariantMap existing = output.at(existingIndex).toMap();
            const QString incoming = row.value(QStringLiteral("comment")).toString();
            if (!incoming.isEmpty() &&
                existing.value(QStringLiteral("comment")).toString() != incoming) {
                output[existingIndex] = rowCopyWithComment(existing, incoming);
            }
            continue;
        }
        if (output.size() >= kMaxCount ||
            totalTextLength(output) + static_cast<int>(text.size()) > kMaxTotalLength) {
            continue;
        }
        row.insert(QStringLiteral("id"), QStringLiteral("q%1").arg(next));
        next += 1;
        output.append(row);
    }
    return QVariantMap{{QStringLiteral("rows"), output}, {QStringLiteral("nextId"), next}};
}

QVariantList QuoteComposerLogic::markSentRows(const QVariantList &liveRows,
                                              const QVariantList &sentRows) const {
    QVariantList output = sentRows;
    for (const QVariant &entry : liveRows) {
        const QVariantMap row = entry.toMap();
        const QString key = rowKey(row);
        output.erase(std::remove_if(output.begin(), output.end(),
                                    [&key](const QVariant &candidate) {
                                        return rowKey(candidate.toMap()) == key;
                                    }),
                     output.end());
        output.append(row);
    }
    while (output.size() > kMaxSentMarks) output.removeFirst();
    return output;
}

QVariantList QuoteComposerLogic::markItems(const QVariantList &liveRows,
                                           const QVariantList &sentRows) const {
    QSet<QString> liveKeys;
    for (const QVariant &entry : liveRows) liveKeys.insert(rowKey(entry.toMap()));

    QList<QVariantMap> latestSent;
    QSet<QString> seenSent;
    for (const QVariant &entry : sentRows) {
        const QVariantMap row = entry.toMap();
        const QString key = rowKey(row);
        if (seenSent.contains(key)) {
            for (qsizetype i = 0; i < latestSent.size(); ++i) {
                if (rowKey(latestSent.at(i)) != key) continue;
                latestSent.removeAt(i);
                break;
            }
        }
        seenSent.insert(key);
        latestSent.append(row);
    }

    QVariantList out;
    int sentNumber = 0;
    for (const QVariantMap &row : std::as_const(latestSent)) {
        if (anchorsOf(row.value(QStringLiteral("spansJson")).toString()).isEmpty()) continue;
        if (liveKeys.contains(rowKey(row))) continue;
        sentNumber += 1;
        const QString comment = row.value(QStringLiteral("comment")).toString();
        out.append(QVariantMap{
            {QStringLiteral("id"), row.value(QStringLiteral("id"))},
            {QStringLiteral("number"), sentNumber},
            {QStringLiteral("variant"), comment.trimmed().isEmpty()
                                            ? QStringLiteral("sent-quote")
                                            : QStringLiteral("sent-comment")},
            {QStringLiteral("sent"), true},
            {QStringLiteral("spansJson"), row.value(QStringLiteral("spansJson"))},
            {QStringLiteral("quoteText"), row.value(QStringLiteral("quoteText"))},
            {QStringLiteral("comment"), comment},
        });
    }
    for (int i = 0; i < liveRows.size(); ++i) {
        const QVariantMap row = liveRows.at(i).toMap();
        const QString comment = row.value(QStringLiteral("comment")).toString();
        out.append(QVariantMap{
            {QStringLiteral("id"), row.value(QStringLiteral("id"))},
            {QStringLiteral("number"), i + 1},
            {QStringLiteral("variant"),
             comment.trimmed().isEmpty() ? QStringLiteral("quote") : QStringLiteral("comment")},
            {QStringLiteral("sent"), false},
            {QStringLiteral("spansJson"), row.value(QStringLiteral("spansJson"))},
            {QStringLiteral("quoteText"), row.value(QStringLiteral("quoteText"))},
            {QStringLiteral("comment"), comment},
        });
    }
    return out;
}
