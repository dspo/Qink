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

bool isAsciiAlpha(QChar ch) {
    const ushort code = ch.unicode();
    return (code >= 'A' && code <= 'Z') || (code >= 'a' && code <= 'z');
}

bool isAsciiDigit(QChar ch) {
    const ushort code = ch.unicode();
    return code >= '0' && code <= '9';
}

bool startsHtmlTag(const QString &text, qsizetype at) {
    const qsizetype n = text.size();
    if (at + 1 >= n) return false;
    const QChar next = text.at(at + 1);
    if (next == QLatin1Char('!') || next == QLatin1Char('?')) return true;
    if (next == QLatin1Char('/')) return at + 2 < n && isAsciiAlpha(text.at(at + 2));
    if (!isAsciiAlpha(next)) return false;
    qsizetype j = at + 2;
    while (j < n &&
           (isAsciiAlpha(text.at(j)) || isAsciiDigit(text.at(j)) || text.at(j) == QLatin1Char('-')))
        ++j;
    if (j >= n) return true;
    const QChar delim = text.at(j);
    return delim.isSpace() || delim == QLatin1Char('/') || delim == QLatin1Char('>');
}

bool escapedByBackslash(const QString &text, qsizetype at) {
    qsizetype count = 0;
    for (qsizetype k = at - 1; k >= 0 && text.at(k) == QLatin1Char('\\'); --k) ++count;
    return count % 2 == 1;
}

bool lineIsBlank(const QString &line) {
    return std::ranges::all_of(line, [](QChar ch) { return ch.isSpace(); });
}

// 链接语法中的空白至多跨一个换行；空行是段落分隔，不再属于链接目标。
qsizetype skipLinkWhitespaceForward(const QString &text, qsizetype from) {
    const qsizetype n = text.size();
    qsizetype j = from;
    bool crossedNewline = false;
    while (j < n) {
        const QChar ch = text.at(j);
        if (ch == QLatin1Char('\n')) {
            if (crossedNewline) return -1;
            crossedNewline = true;
            ++j;
            continue;
        }
        if (ch.isSpace()) {
            ++j;
            continue;
        }
        break;
    }
    return j;
}

qsizetype skipLinkWhitespaceBackward(const QString &text, qsizetype from) {
    qsizetype k = from;
    bool crossedNewline = false;
    while (k >= 0) {
        const QChar ch = text.at(k);
        if (ch == QLatin1Char('\n')) {
            if (crossedNewline) return -1;
            crossedNewline = true;
            --k;
            continue;
        }
        if (ch.isSpace()) {
            --k;
            continue;
        }
        break;
    }
    return k;
}

// 返回尖括号目标 `>` 的位置；目标不得跨行或含嵌套 `<`。
qsizetype angleDestinationEnd(const QString &text, qsizetype at) {
    const qsizetype n = text.size();
    qsizetype j = at + 1;
    while (j < n && text.at(j) != QLatin1Char('>') && text.at(j) != QLatin1Char('\n')) {
        if (text.at(j) == QLatin1Char('<')) return -1;
        ++j;
    }
    return j < n && text.at(j) == QLatin1Char('>') ? j : -1;
}

// 可选链接标题（"…" / '…' / (…)），返回标题结束后的位置。
qsizetype skipLinkTitle(const QString &text, qsizetype at) {
    const qsizetype n = text.size();
    if (at >= n) return -1;
    const QChar open = text.at(at);
    QChar close;
    if (open == QLatin1Char('"')) {
        close = QLatin1Char('"');
    } else if (open == QLatin1Char('\'')) {
        close = QLatin1Char('\'');
    } else if (open == QLatin1Char('(')) {
        close = QLatin1Char(')');
    } else {
        return -1;
    }
    qsizetype j = at + 1;
    while (j < n && text.at(j) != close) {
        if (text.at(j) == QLatin1Char('\n')) return -1;
        if (text.at(j) == QLatin1Char('\\') && j + 1 < n) ++j;
        ++j;
    }
    return j < n ? j + 1 : -1;
}

bool hasInlineLinkTail(const QString &text, qsizetype afterDest) {
    const qsizetype n = text.size();
    qsizetype j = skipLinkWhitespaceForward(text, afterDest);
    if (j < 0) return false;
    if (j < n && text.at(j) == QLatin1Char(')')) return true;
    const qsizetype titleEnd = skipLinkTitle(text, j);
    if (titleEnd < 0) return false;
    j = skipLinkWhitespaceForward(text, titleEnd);
    return j >= 0 && j < n && text.at(j) == QLatin1Char(')');
}

bool referenceDestinationTailIsValid(const QString &text, qsizetype afterDest) {
    const qsizetype n = text.size();
    qsizetype j = afterDest;
    while (j < n && text.at(j) != QLatin1Char('\n') && text.at(j).isSpace()) ++j;
    if (j >= n || text.at(j) == QLatin1Char('\n')) return true;
    const qsizetype titleEnd = skipLinkTitle(text, j);
    if (titleEnd < 0) return false;
    j = titleEnd;
    while (j < n && text.at(j) != QLatin1Char('\n') && text.at(j).isSpace()) ++j;
    return j >= n || text.at(j) == QLatin1Char('\n');
}

bool endsBlockBeforeReference(const QString &line) {
    const QString trimmed = line.trimmed();
    if (trimmed.isEmpty()) return true;
    if (trimmed.startsWith(QLatin1Char('#'))) return true;
    if (trimmed.startsWith(QLatin1Char('[')) && trimmed.contains(QLatin1String("]:"))) return true;
    if (trimmed.size() < 3) return false;
    return std::ranges::all_of(trimmed, [](QChar ch) {
        return ch == QLatin1Char('`') || ch == QLatin1Char('~') || ch == QLatin1Char('-') ||
               ch == QLatin1Char('*') || ch == QLatin1Char('_') || ch == QLatin1Char('=');
    });
}

bool referenceLabelStartsBlock(const QString &text, qsizetype colon) {
    const qsizetype lineStart = text.lastIndexOf(QLatin1Char('\n'), colon) + 1;
    qsizetype first = lineStart;
    qsizetype spaces = 0;
    while (first < colon && text.at(first) == QLatin1Char(' ') && spaces < 3) {
        ++first;
        ++spaces;
    }
    if (first >= colon || text.at(first) != QLatin1Char('[')) return false;
    if (lineStart == 0) return true;
    const qsizetype prevEnd = lineStart - 1;
    const qsizetype prevStart =
        prevEnd > 0 ? text.lastIndexOf(QLatin1Char('\n'), prevEnd - 1) + 1 : 0;
    const QString prev = text.mid(prevStart, prevEnd - prevStart);
    return endsBlockBeforeReference(prev);
}

// 链接/图片目标 [text](<dest>)、[text](\n<dest>) 与引用式链接定义 [id]: <dest>、
// [id]:\n<dest> 的尖括号属于 Markdown 语法而非 HTML 标签，转义会破坏链接解析。
// 仅在目标确实构成完整链接语法时保留，未闭合/段落中间的 `]:`/`](` 仍按文本转义。
bool isLinkDestination(const QString &text, qsizetype at) {
    const qsizetype destEnd = angleDestinationEnd(text, at);
    if (destEnd < 0) return false;
    const qsizetype opener = skipLinkWhitespaceBackward(text, at - 1);
    if (opener < 1) return false;
    if (text.at(opener) == QLatin1Char('(') && text.at(opener - 1) == QLatin1Char(']'))
        return hasInlineLinkTail(text, destEnd + 1);
    if (text.at(opener) == QLatin1Char(':') && text.at(opener - 1) == QLatin1Char(']')) {
        return referenceLabelStartsBlock(text, opener) &&
               referenceDestinationTailIsValid(text, destEnd + 1);
    }
    return false;
}

bool isFenceOpen(const QString &line, QChar *fenceChar, qsizetype *fenceLen) {
    qsizetype k = 0;
    while (k < line.size() && k < 3 && line.at(k) == QLatin1Char(' ')) ++k;
    if (k >= line.size()) return false;
    const QChar marker = line.at(k);
    if (marker != QLatin1Char('`') && marker != QLatin1Char('~')) return false;
    qsizetype run = 0;
    while (k + run < line.size() && line.at(k + run) == marker) ++run;
    if (run < 3) return false;
    for (qsizetype j = k + run; j < line.size(); ++j) {
        if (marker == QLatin1Char('`') && line.at(j) == QLatin1Char('`')) return false;
    }
    *fenceChar = marker;
    *fenceLen = run;
    return true;
}

bool isFenceClose(const QString &line, QChar fenceChar, qsizetype fenceLen) {
    qsizetype k = 0;
    while (k < line.size() && k < 3 && line.at(k) == QLatin1Char(' ')) ++k;
    if (k >= line.size() || line.at(k) != fenceChar) return false;
    qsizetype run = 0;
    while (k + run < line.size() && line.at(k + run) == fenceChar) ++run;
    if (run < fenceLen) return false;
    for (qsizetype j = k + run; j < line.size(); ++j) {
        if (!line.at(j).isSpace()) return false;
    }
    return true;
}

bool startsIndentedCode(const QString &line) {
    if (line.isEmpty()) return false;
    if (line.at(0) == QLatin1Char('\t')) return true;
    return line.size() >= 4 && line.left(4) == QLatin1String("    ");
}

// 行内代码可以跨行（不跨空行/围栏）：找到恰好同长度的闭合反引号串，
// 找不到则按 CommonMark 逐字面量处理。
qsizetype findCodeSpanClose(const QString &text, qsizetype from, qsizetype run) {
    const qsizetype n = text.size();
    qsizetype j = from;
    while (j < n) {
        const QChar ch = text.at(j);
        if (ch == QLatin1Char('\n')) {
            const qsizetype next = j + 1;
            if (next >= n) return -1;
            const qsizetype eol = text.indexOf(QLatin1Char('\n'), next);
            const QString line = text.mid(next, (eol < 0 ? n : eol) - next);
            if (lineIsBlank(line)) return -1;
            QChar fenceChar;
            qsizetype fenceLen = 0;
            if (isFenceOpen(line, &fenceChar, &fenceLen)) return -1;
            ++j;
            continue;
        }
        if (ch != QLatin1Char('`')) {
            ++j;
            continue;
        }
        qsizetype closeRun = 1;
        while (j + closeRun < n && text.at(j + closeRun) == QLatin1Char('`')) ++closeRun;
        if (closeRun == run) return j;
        j += closeRun;
    }
    return -1;
}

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

QString MarkdownSplit::escapeHtmlTags(const QString &markdown) const {
    if (!markdown.contains(QLatin1Char('<'))) return markdown;
    QString out;
    out.reserve(markdown.size() + 16);
    const qsizetype n = markdown.size();
    qsizetype i = 0;
    bool atLineStart = true;
    bool lineHasContent = false;
    bool prevLineBlank = true;
    bool prevIndentedCode = false;
    QChar fenceChar;
    qsizetype fenceLen = 0;
    while (i < n) {
        if (atLineStart) {
            const qsizetype eol = markdown.indexOf(QLatin1Char('\n'), i);
            const qsizetype lineEnd = eol < 0 ? n : eol;
            const QString line = markdown.mid(i, lineEnd - i);
            if (fenceLen > 0) {
                const bool closed = isFenceClose(line, fenceChar, fenceLen);
                if (closed) {
                    fenceLen = 0;
                    fenceChar = QChar();
                }
                out.append(line);
                if (eol >= 0) out.append(QLatin1Char('\n'));
                i = eol < 0 ? n : eol + 1;
                // 围栏闭合后下一行可直接起缩进代码块（无需空行分隔）
                prevLineBlank = closed;
                prevIndentedCode = false;
                lineHasContent = false;
                continue;
            }
            QChar openChar;
            qsizetype openLen = 0;
            if (isFenceOpen(line, &openChar, &openLen)) {
                fenceChar = openChar;
                fenceLen = openLen;
                out.append(line);
                if (eol >= 0) out.append(QLatin1Char('\n'));
                i = eol < 0 ? n : eol + 1;
                prevLineBlank = false;
                prevIndentedCode = false;
                lineHasContent = false;
                continue;
            }
            if (startsIndentedCode(line) && (prevLineBlank || prevIndentedCode)) {
                out.append(line);
                if (eol >= 0) out.append(QLatin1Char('\n'));
                i = eol < 0 ? n : eol + 1;
                prevLineBlank = false;
                prevIndentedCode = true;
                lineHasContent = false;
                continue;
            }
            prevIndentedCode = false;
            lineHasContent = false;
            atLineStart = false;
        }
        const QChar ch = markdown.at(i);
        if (ch == QLatin1Char('\n')) {
            out.append(ch);
            ++i;
            atLineStart = true;
            prevLineBlank = !lineHasContent;
            lineHasContent = false;
            continue;
        }
        if (ch == QLatin1Char('`')) {
            qsizetype run = 1;
            while (i + run < n && markdown.at(i + run) == QLatin1Char('`')) ++run;
            const qsizetype close = findCodeSpanClose(markdown, i + run, run);
            if (close >= 0) {
                const qsizetype end = close + run;
                out.append(markdown.mid(i, end - i));
                i = end;
                lineHasContent = true;
                continue;
            }
            out.append(markdown.mid(i, run));
            i += run;
            lineHasContent = true;
            continue;
        }
        if (ch == QLatin1Char('<') && !escapedByBackslash(markdown, i) &&
            startsHtmlTag(markdown, i) && !isLinkDestination(markdown, i)) {
            out.append(QStringLiteral("&lt;"));
            ++i;
            lineHasContent = true;
            continue;
        }
        out.append(ch);
        if (!ch.isSpace()) lineHasContent = true;
        ++i;
    }
    return out;
}
