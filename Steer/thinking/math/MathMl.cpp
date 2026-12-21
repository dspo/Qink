#include "MathMl.h"

#include <QMetaType>
#include <QRegularExpression>
#include <QVariantList>
#include <QVariantMap>
#include <cmath>

#include "MathTree.h"
#include "boundary/qt_ownership.h"

namespace {

using steer::math::isNodeMap;
using steer::math::listOf;
using steer::math::mapOf;
using steer::math::normalized;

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
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<MathMl>();
}

MathMl::MathMl(QObject *parent) : QObject(parent) {}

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
