#include "MathMl.h"

#include <qqml.h>

#include <QHash>
#include <QJSEngine>
#include <QQmlEngine>
#include <QRegularExpression>
#include <QStringList>
#include <cmath>

#include "boundary/qt_ownership.h"

namespace {

QVariant normalized(const QVariant &value) {
    if (value.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue js = value.value<QJSValue>();
        if (js.isNull() || js.isUndefined()) return {};
        return js.toVariant();
    }
    return value;
}

QVariantMap mapOf(const QVariant &value) { return normalized(value).toMap(); }

QVariantList listOf(const QVariant &value) { return normalized(value).toList(); }

bool isNodeMap(const QVariantMap &map) {
    if (!map.contains(QStringLiteral("tag"))) return false;
    const QVariant tag = normalized(map.value(QStringLiteral("tag")));
    return tag.metaType().id() == QMetaType::QString;
}

QString decodeEntities(const QString &text) {
    if (!text.contains(QLatin1Char('&'))) return text;
    QString out;
    out.reserve(text.size());
    qsizetype i = 0;
    while (i < text.size()) {
        const QChar ch = text.at(i);
        if (ch != QLatin1Char('&')) {
            out.append(ch);
            ++i;
            continue;
        }
        const qsizetype semi = text.indexOf(QLatin1Char(';'), i + 1);
        if (semi < 0) {
            out.append(ch);
            ++i;
            continue;
        }
        const QString body = text.mid(i + 1, semi - i - 1);
        bool decoded = false;
        if (body.startsWith(QLatin1Char('#'))) {
            const bool hex = body.size() > 1 &&
                             (body.at(1) == QLatin1Char('x') || body.at(1) == QLatin1Char('X'));
            bool ok = false;
            const uint code = body.mid(hex ? 2 : 1).toUInt(&ok, hex ? 16 : 10);
            if (ok) {
                if (code <= 0xFFFFu) {
                    out.append(QChar(static_cast<char16_t>(code)));
                } else {
                    const uint u = code - 0x10000u;
                    out.append(QChar(static_cast<char16_t>(0xD800u + (u >> 10))));
                    out.append(QChar(static_cast<char16_t>(0xDC00u + (u & 0x3FFu))));
                }
                decoded = true;
            }
        } else {
            static const QHash<QString, QString> kNamed = {
                {QStringLiteral("amp"), QStringLiteral("&")},
                {QStringLiteral("lt"), QStringLiteral("<")},
                {QStringLiteral("gt"), QStringLiteral(">")},
                {QStringLiteral("quot"), QStringLiteral("\"")},
                {QStringLiteral("apos"), QStringLiteral("'")},
                {QStringLiteral("nbsp"), QStringLiteral("\u00a0")},
                {QStringLiteral("thinsp"), QStringLiteral("\u2009")},
                {QStringLiteral("ensp"), QStringLiteral("\u2002")},
                {QStringLiteral("emsp"), QStringLiteral("\u2003")},
            };
            const auto it = kNamed.constFind(body);
            if (it != kNamed.constEnd()) {
                out.append(it.value());
                decoded = true;
            }
        }
        if (decoded) {
            i = semi + 1;
        } else {
            out.append(text.mid(i, semi - i + 1));
            i = semi + 1;
        }
    }
    return out;
}

qsizetype findTagEnd(const QString &text, qsizetype from) {
    QChar quote;
    for (qsizetype i = from; i < text.size(); ++i) {
        const QChar ch = text.at(i);
        if (!quote.isNull()) {
            if (ch == quote) quote = QChar();
        } else if (ch == QLatin1Char('"') || ch == QLatin1Char('\'')) {
            quote = ch;
        } else if (ch == QLatin1Char('>')) {
            return i;
        }
    }
    return text.size() - 1;
}

QVariantMap parseAttributes(const QString &raw) {
    static const QRegularExpression re(
        QStringLiteral("([A-Za-z_][\\w:.-]*)\\s*=\\s*(?:\"([^\"]*)\"|'([^']*)'|([^\\s\"'>]+))"));
    QVariantMap attrs;
    auto it = re.globalMatch(raw);
    while (it.hasNext()) {
        const QRegularExpressionMatch match = it.next();
        QString value;
        if (!match.captured(2).isNull())
            value = match.captured(2);
        else if (!match.captured(3).isNull())
            value = match.captured(3);
        else
            value = match.captured(4);
        attrs.insert(match.captured(1), decodeEntities(value));
    }
    return attrs;
}

QVariantMap parseXml(const QString &xml) {
    qsizetype pos = 0;
    const auto parseChildren = [&](const auto &self) -> QVariantList {
        QVariantList children;
        while (pos < xml.size()) {
            if (xml.mid(pos, 2) == QLatin1String("</")) {
                const qsizetype end = xml.indexOf(QLatin1Char('>'), pos);
                pos = end < 0 ? xml.size() : end + 1;
                return children;
            }
            if (xml.mid(pos, 4) == QLatin1String("<!--")) {
                const qsizetype end = xml.indexOf(QLatin1String("-->"), pos);
                pos = end < 0 ? xml.size() : end + 3;
                continue;
            }
            if (xml.mid(pos, 2) == QLatin1String("<?") || xml.mid(pos, 2) == QLatin1String("<!")) {
                const qsizetype end = xml.indexOf(QLatin1Char('>'), pos);
                pos = end < 0 ? xml.size() : end + 1;
                continue;
            }
            if (xml.at(pos) == QLatin1Char('<')) {
                const qsizetype end = findTagEnd(xml, pos + 1);
                const QString raw = xml.mid(pos + 1, end - pos - 1);
                pos = end + 1;
                const bool selfClosing = raw.endsWith(QLatin1Char('/'));
                const QString body = selfClosing ? raw.left(raw.size() - 1) : raw;
                qsizetype p = 0;
                while (p < body.size() && body.at(p).isSpace()) ++p;
                qsizetype tagEnd = p;
                bool validStart = false;
                if (p < body.size()) {
                    const QChar c = body.at(p);
                    validStart = (c >= QLatin1Char('A') && c <= QLatin1Char('Z')) ||
                                 (c >= QLatin1Char('a') && c <= QLatin1Char('z')) ||
                                 c == QLatin1Char('_');
                }
                if (validStart) {
                    ++tagEnd;
                    while (tagEnd < body.size()) {
                        const QChar c = body.at(tagEnd);
                        const bool tagChar = c.isLetterOrNumber() || c == QLatin1Char('_') ||
                                             c == QLatin1Char(':') || c == QLatin1Char('.') ||
                                             c == QLatin1Char('-');
                        if (!tagChar) break;
                        ++tagEnd;
                    }
                    const QString tag = body.mid(p, tagEnd - p);
                    const QString attrsRaw = body.mid(tagEnd);
                    QVariantMap node{
                        {QStringLiteral("tag"), tag},
                        {QStringLiteral("attrs"), parseAttributes(attrsRaw)},
                        {QStringLiteral("children"), selfClosing ? QVariantList{} : self(self)}};
                    children.append(node);
                }
            } else {
                const qsizetype next = xml.indexOf(QLatin1Char('<'), pos);
                const qsizetype end = next < 0 ? xml.size() : next;
                const QString text = decodeEntities(xml.mid(pos, end - pos));
                if (!text.isEmpty()) children.append(text);
                pos = end;
            }
        }
        return children;
    };
    return QVariantMap{{QStringLiteral("tag"), QStringLiteral("#document")},
                       {QStringLiteral("attrs"), QVariantMap{}},
                       {QStringLiteral("children"), parseChildren(parseChildren)}};
}

QVariantList mergeTextChildren(const QVariantList &children) {
    QVariantList merged;
    for (const QVariant &raw : children) {
        const QVariant value = normalized(raw);
        if (value.metaType().id() == QMetaType::QString) {
            if (!merged.isEmpty() && merged.last().metaType().id() == QMetaType::QString)
                merged.last() = merged.last().toString() + value.toString();
            else
                merged.append(value.toString());
            continue;
        }
        const QVariantMap folder = mapOf(raw);
        if (!isNodeMap(folder)) continue;
        QVariantMap node = folder;
        node.insert(QStringLiteral("children"),
                    mergeTextChildren(listOf(node.value(QStringLiteral("children")))));
        const QString tag = node.value(QStringLiteral("tag")).toString();
        if (tag != QLatin1String("annotation") && tag != QLatin1String("annotation-xml"))
            merged.append(node);
    }
    return merged;
}

QVariantList normalizeChildren(const QVariantList &children, bool preserveWhitespace) {
    QVariantList out;
    for (const QVariant &raw : children) {
        const QVariantMap folder = mapOf(raw);
        if (!isNodeMap(folder)) {
            const QVariant value = normalized(raw);
            if (preserveWhitespace || !value.toString().trimmed().isEmpty()) out.append(value);
            continue;
        }
        QVariantMap node = folder;
        const QString tag = node.value(QStringLiteral("tag")).toString();
        if (tag == QLatin1String("annotation") || tag == QLatin1String("annotation-xml")) continue;
        const QVariantList kids = listOf(node.value(QStringLiteral("children")));
        if (tag == QLatin1String("mspace") && kids.isEmpty()) {
            out.append(node);
            continue;
        }
        const bool keepText = tag == QLatin1String("mi") || tag == QLatin1String("mn") ||
                              tag == QLatin1String("mo") || tag == QLatin1String("mtext") ||
                              tag == QLatin1String("ms");
        node.insert(QStringLiteral("children"), normalizeChildren(kids, keepText));
        out.append(node);
    }
    return out;
}

QVariantMap unwrapMath(const QVariantMap &math) {
    QVariantList content = listOf(math.value(QStringLiteral("children")));
    for (const QVariant &child : content) {
        const QVariantMap node = mapOf(child);
        if (isNodeMap(node) &&
            node.value(QStringLiteral("tag")).toString() == QLatin1String("semantics")) {
            content = listOf(node.value(QStringLiteral("children")));
            break;
        }
    }
    QVariantList filtered;
    for (const QVariant &child : content) {
        const QVariantMap node = mapOf(child);
        if (isNodeMap(node)) {
            const QString tag = node.value(QStringLiteral("tag")).toString();
            if (tag == QLatin1String("annotation") || tag == QLatin1String("annotation-xml"))
                continue;
        }
        filtered.append(child);
    }
    if (filtered.size() == 1) {
        const QVariantMap only = mapOf(filtered.at(0));
        if (isNodeMap(only) &&
            only.value(QStringLiteral("tag")).toString() == QLatin1String("mrow"))
            return only;
    }
    return QVariantMap{{QStringLiteral("tag"), QStringLiteral("mrow")},
                       {QStringLiteral("attrs"), QVariantMap{}},
                       {QStringLiteral("children"), filtered}};
}

const QString &relationChars() {
    static const QString chars = QStringLiteral("=<>≤≥≠≈≡≅∼∝→←↔⇒⇐⇔⊂⊃⊆⊇∈∉∣");
    return chars;
}

const QString &binaryChars() {
    static const QString chars = QStringLiteral("+−±∓×÷·∗∪∩∧∨⊕⊗⊙");
    return chars;
}

const QString &punctChars() {
    static const QString chars = QStringLiteral(",;:");
    return chars;
}

const QString &largeOpChars() {
    static const QString chars = QStringLiteral("∑∏∐∫∬∭∮⋃⋂⨁⨂⨀");
    return chars;
}

const QString &integralChars() {
    static const QString chars = QStringLiteral("∫∬∭∮");
    return chars;
}

bool isRelationChar(const QString &text) {
    return text.size() == 1 && relationChars().contains(text);
}

bool isBinaryChar(const QString &text) { return text.size() == 1 && binaryChars().contains(text); }

bool isPunctuationChar(const QString &text) {
    return text.size() == 1 && punctChars().contains(text);
}

bool isFenceNode(const QVariantMap &node) {
    if (!isNodeMap(node) || node.value(QStringLiteral("tag")).toString() != QLatin1String("mo"))
        return false;
    const QVariantMap attrs = mapOf(node.value(QStringLiteral("attrs")));
    return attrs.value(QStringLiteral("fence")).toString() == QLatin1String("true") ||
           attrs.value(QStringLiteral("stretchy")).toString() == QLatin1String("true");
}

QString variantToString(const QVariant &value) {
    if (!value.isValid()) return QStringLiteral("undefined");
    if (value.isNull()) return QStringLiteral("null");
    const int type = value.metaType().id();
    if (type == QMetaType::Bool)
        return value.toBool() ? QStringLiteral("true") : QStringLiteral("false");
    return value.toString();
}

}  // namespace

QObject *MathMl::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    MathMl *math = steer::boundary::qt::createQt<MathMl>();
    math->m_engine = jsEngine;
    return math;
}

MathMl::MathMl(QObject *parent) : QObject(parent) {}

QJSValue MathMl::parseMathML(const QVariant &html) const {
    if (!html.isValid() || html.isNull()) return QJSValue(QJSValue::NullValue);
    const QString source = normalized(html).toString();
    const qsizetype start = source.indexOf(QLatin1String("<math"));
    if (start < 0) return QJSValue(QJSValue::NullValue);
    const qsizetype openEnd = findTagEnd(source, start + 5);
    const bool selfClosing = openEnd > 0 && source.at(openEnd - 1) == QLatin1Char('/');
    QString xml;
    if (selfClosing) {
        xml = source.mid(start, openEnd - start + 1);
    } else {
        const qsizetype close = source.indexOf(QLatin1String("</math>"), openEnd);
        if (close < 0) return QJSValue(QJSValue::NullValue);
        xml = source.mid(start, close + 7 - start);
    }
    const QVariantMap document = parseXml(xml);
    QVariantMap math;
    for (const QVariant &child : listOf(document.value(QStringLiteral("children")))) {
        const QVariantMap node = mapOf(child);
        if (isNodeMap(node) &&
            node.value(QStringLiteral("tag")).toString() == QLatin1String("math")) {
            math = node;
            break;
        }
    }
    if (math.isEmpty()) return QJSValue(QJSValue::NullValue);
    QVariantMap unwrapped = unwrapMath(math);
    unwrapped.insert(
        QStringLiteral("children"),
        normalizeChildren(mergeTextChildren(listOf(unwrapped.value(QStringLiteral("children")))),
                          false));
    QJSEngine *eng = m_engine ? m_engine : qmlEngine(this);
    if (!eng) return QJSValue(QJSValue::NullValue);
    return eng->toScriptValue(QVariant(unwrapped));
}

QString MathMl::textOf(const QVariant &node) const {
    const QVariantMap map = mapOf(node);
    if (!isNodeMap(map)) return variantToString(normalized(node));
    QString out;
    for (const QVariant &child : listOf(map.value(QStringLiteral("children")))) {
        const QVariantMap childMap = mapOf(child);
        if (isNodeMap(childMap))
            out += textOf(child);
        else
            out += normalized(child).toString();
    }
    return out;
}

bool MathMl::isLargeOp(const QString &text) const {
    return text.size() == 1 && largeOpChars().contains(text);
}

bool MathMl::isIntegral(const QString &text) const {
    return text.size() == 1 && integralChars().contains(text);
}

double MathMl::lengthToPx(const QVariant &value, double fontSize) const {
    if (!value.isValid() || value.isNull()) return 0.0;
    const QString text = normalized(value).toString().trimmed();
    static const QRegularExpression numberRe(
        QStringLiteral("^[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?"));
    const QRegularExpressionMatch match = numberRe.match(text);
    if (!match.hasMatch()) return 0.0;
    bool ok = false;
    const double number = match.captured(0).toDouble(&ok);
    if (!ok || !std::isfinite(number)) return 0.0;
    if (text.endsWith(QLatin1String("em"))) return number * fontSize;
    if (text.endsWith(QLatin1String("ex"))) return number * fontSize * 0.43;
    if (text.endsWith(QLatin1String("mu"))) return number / 18.0 * fontSize;
    if (text.endsWith(QLatin1String("px"))) return number;
    return number * fontSize;
}

double MathMl::spacingBetween(const QVariant &previous, const QVariant &current,
                              double fontSize) const {
    const QVariantMap prev = mapOf(previous);
    const QVariantMap cur = mapOf(current);
    if (!isNodeMap(prev) || !isNodeMap(cur)) return 0.0;
    if (isFenceNode(prev) || isFenceNode(cur)) return 0.0;
    double explicitSpace = 0.0;
    bool hasExplicit = false;
    const QVariantMap curAttrs = mapOf(cur.value(QStringLiteral("attrs")));
    if (curAttrs.contains(QStringLiteral("lspace"))) {
        explicitSpace += lengthToPx(curAttrs.value(QStringLiteral("lspace")), fontSize);
        hasExplicit = true;
    }
    const QVariantMap prevAttrs = mapOf(prev.value(QStringLiteral("attrs")));
    if (prevAttrs.contains(QStringLiteral("rspace"))) {
        explicitSpace += lengthToPx(prevAttrs.value(QStringLiteral("rspace")), fontSize);
        hasExplicit = true;
    }
    if (hasExplicit) return explicitSpace;
    const QString prevText = textOf(QVariant(prev));
    const QString curText = textOf(QVariant(cur));
    if (prev.value(QStringLiteral("tag")).toString() == QLatin1String("mtd") &&
        cur.value(QStringLiteral("tag")).toString() == QLatin1String("mtd"))
        return fontSize * 0.9;
    if (isRelationChar(prevText) || isRelationChar(curText)) return fontSize * 0.2778;
    if (isBinaryChar(prevText) || isBinaryChar(curText)) return fontSize * 0.2222;
    if (isPunctuationChar(prevText)) return fontSize * 0.1667;
    if (isLargeOp(prevText) || isLargeOp(curText)) return fontSize * 0.1667;
    return 0.0;
}
