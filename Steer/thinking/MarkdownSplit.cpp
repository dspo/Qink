#include "MarkdownSplit.h"

#include <QRegularExpression>
#include <QStringList>
#include <algorithm>

#include "boundary/qt_ownership.h"

namespace {

QVariantMap block(const QString &type, const QString &text, const QString &lang, qsizetype start) {
    return QVariantMap{
        {QStringLiteral("type"), type},
        {QStringLiteral("text"), text},
        {QStringLiteral("lang"), lang},
        {QStringLiteral("start"), static_cast<qlonglong>(start)},
    };
}

QVariantMap segment(const QString &kind, const QString &text, const QString &tex, bool display) {
    return QVariantMap{
        {QStringLiteral("kind"), kind},
        {QStringLiteral("text"), text},
        {QStringLiteral("tex"), tex},
        {QStringLiteral("display"), display},
    };
}

// 与 JS 正则 /^```(\w*)\s*$/ 对齐（\w 为 ASCII 字母数字下划线；行内无换行）。
const QRegularExpression &fenceRe() {
    static const QRegularExpression re(QStringLiteral("^```([A-Za-z0-9_]*)\\s*$"));
    return re;
}

const QRegularExpression &closeFenceRe() {
    static const QRegularExpression re(QStringLiteral("^```\\s*$"));
    return re;
}

const QRegularExpression &mathFenceRe() {
    static const QRegularExpression re(QStringLiteral("^\\$\\$\\s*$"));
    return re;
}

const QRegularExpression &quoteRe() {
    static const QRegularExpression re(QStringLiteral("^>\\s?"));
    return re;
}

const QRegularExpression &hrRe() {
    static const QRegularExpression re(QStringLiteral("^(?:-{3,}|\\*{3,})\\s*$"));
    return re;
}

bool isSpace(QChar ch) { return ch.isSpace(); }

}  // namespace

QObject *MarkdownSplit::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<MarkdownSplit>();
}

MarkdownSplit::MarkdownSplit(QObject *parent) : QObject(parent) {}

QVariantList MarkdownSplit::split(const QString &text) const {
    QVariantList blocks;
    const QStringList lines = text.split(QLatin1Char('\n'), Qt::KeepEmptyParts);
    QStringList md;
    qsizetype mdStart = 0;
    qsizetype pos = 0;
    const auto flushMd = [&]() {
        if (md.isEmpty()) return;
        blocks.append(block(QStringLiteral("md"), md.join(QLatin1Char('\n')), QString(), mdStart));
        md.clear();
    };
    qsizetype i = 0;
    while (i < lines.size()) {
        const QString &line = lines.at(i);
        const QRegularExpressionMatch fence = fenceRe().match(line);
        if (fence.hasMatch()) {
            flushMd();
            const QString lang = fence.captured(1);
            const qsizetype start = pos;
            QStringList buf;
            ++i;
            pos += line.size() + 1;
            while (i < lines.size() && !closeFenceRe().match(lines.at(i)).hasMatch()) {
                buf.append(lines.at(i));
                pos += lines.at(i).size() + 1;
                ++i;
            }
            if (i < lines.size()) {
                pos += lines.at(i).size() + 1;
                ++i;
            }
            blocks.append(block(QStringLiteral("code"), buf.join(QLatin1Char('\n')),
                                lang.isEmpty() ? QStringLiteral("text") : lang, start));
            continue;
        }
        if (mathFenceRe().match(line).hasMatch()) {
            flushMd();
            const qsizetype start = pos;
            QStringList buf;
            ++i;
            pos += line.size() + 1;
            while (i < lines.size() && !mathFenceRe().match(lines.at(i)).hasMatch()) {
                buf.append(lines.at(i));
                pos += lines.at(i).size() + 1;
                ++i;
            }
            if (i < lines.size()) {
                pos += lines.at(i).size() + 1;
                ++i;
            }
            blocks.append(
                block(QStringLiteral("math"), buf.join(QLatin1Char('\n')), QString(), start));
            continue;
        }
        if (quoteRe().match(line).hasMatch()) {
            flushMd();
            const qsizetype start = pos;
            QStringList buf;
            while (i < lines.size() && quoteRe().match(lines.at(i)).hasMatch()) {
                const QRegularExpressionMatch match = quoteRe().match(lines.at(i));
                buf.append(lines.at(i).mid(match.capturedLength()));
                pos += lines.at(i).size() + 1;
                ++i;
            }
            blocks.append(
                block(QStringLiteral("quote"), buf.join(QLatin1Char('\n')), QString(), start));
            continue;
        }
        if (hrRe().match(line).hasMatch()) {
            flushMd();
            blocks.append(block(QStringLiteral("hr"), QString(), QString(), pos));
            pos += line.size() + 1;
            ++i;
            continue;
        }
        if (md.isEmpty()) mdStart = pos;
        md.append(line);
        pos += line.size() + 1;
        ++i;
    }
    flushMd();
    return blocks;
}

QVariantMap MarkdownSplit::splitIncremental(const QString &prevSynced, int prevTailStart,
                                            const QString &newText) const {
    if (prevSynced.isEmpty() || newText.size() < prevSynced.size() ||
        newText.left(prevSynced.size()) != prevSynced) {
        return QVariantMap{
            {QStringLiteral("stable"), QVariantList{}},
            {QStringLiteral("tail"), split(newText)},
            {QStringLiteral("base"), 0},
            {QStringLiteral("full"), true},
        };
    }
    const qsizetype requestedStart = static_cast<qsizetype>(prevTailStart);
    const qsizetype tailStart = qBound<qsizetype>(0, requestedStart, newText.size());
    QVariantList tail = split(newText.mid(tailStart));
    for (QVariant &entry : tail) {
        QVariantMap map = entry.toMap();
        map.insert(QStringLiteral("start"),
                   map.value(QStringLiteral("start")).toLongLong() + requestedStart);
        entry = map;
    }
    return QVariantMap{
        {QStringLiteral("stable"), QVariantList{}},
        {QStringLiteral("tail"), tail},
        {QStringLiteral("base"), prevTailStart},
        {QStringLiteral("full"), false},
    };
}

QVariantList MarkdownSplit::inlineSegments(const QString &text) const {
    QVariantList segments;
    QString plain;
    qsizetype i = 0;
    bool inCode = false;
    const auto flushText = [&]() {
        if (plain.isEmpty()) return;
        segments.append(segment(QStringLiteral("text"), plain, QString(), false));
        plain.clear();
    };
    while (i < text.size()) {
        const QChar ch = text.at(i);
        if (ch == QLatin1Char('`')) {
            inCode = !inCode;
            plain += ch;
            ++i;
            continue;
        }
        if (inCode || ch != QLatin1Char('$')) {
            plain += ch;
            ++i;
            continue;
        }
        if (i > 0 && text.at(i - 1) == QLatin1Char('\\')) {
            plain += ch;
            ++i;
            continue;
        }
        const bool display = i + 1 < text.size() && text.at(i + 1) == QLatin1Char('$');
        const qsizetype opener = display ? 2 : 1;
        const QString delim = display ? QStringLiteral("$$") : QStringLiteral("$");
        const qsizetype end = text.indexOf(delim, i + opener);
        if (end < 0) {
            plain += ch;
            ++i;
            continue;
        }
        const QString tex = text.mid(i + opener, end - (i + opener));
        if (tex.isEmpty() || isSpace(tex.front()) || isSpace(tex.back())) {
            plain += ch;
            ++i;
            continue;
        }
        flushText();
        segments.append(segment(QStringLiteral("math"), QString(), tex, display));
        i = end + delim.size();
    }
    flushText();
    return segments;
}

bool MarkdownSplit::hasInlineMath(const QString &text) const {
    const QVariantList segments = inlineSegments(text);
    return std::ranges::any_of(segments, [](const QVariant &s) {
        return s.toMap().value(QStringLiteral("kind")).toString() == QLatin1String("math");
    });
}
