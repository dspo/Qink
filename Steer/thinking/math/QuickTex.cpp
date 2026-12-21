#include "QuickTex.h"

#include <QJSEngine>
#include <QQmlEngine>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <expected>
#include <string>
#include <variant>

#include "MathTree.h"
#include "boundary/qt_ownership.h"
#include "quicktex/QuickTex.h"

namespace {

using quicktex::MathmlChild;
using quicktex::MathmlElement;

// 库的边界编码是 UTF-8，孤代理项按 WTF-8（见 quicktex/src/Text.h：错误上下文
// 按码元截断输入会切开 astral 字符的代理对）。Qt 的 UTF-8 解码把编码的代理
// 项替换为 U+FFFD，这里不做特殊处理——只有退化输入的错误消息文本会走到。
QString toQString(std::string_view utf8) {
    return QString::fromUtf8(utf8.data(), static_cast<qsizetype>(utf8.size()));
}

// MathML 元素 → 布局树节点 {tag, attrs, children}。文本叶子为 QString，空文本
// 叶子不出现（同旧 XML 解析口径，规范化阶段再合并相邻文本）。
QVariant toLayoutNode(const MathmlChild &child) {
    if (const auto *text = std::get_if<std::string>(&child)) return QVariant(toQString(*text));
    const auto &element = std::get<MathmlElement>(child);
    QVariantMap attrs;
    QVariantList children;
    for (const quicktex::MathmlAttribute &attribute : element.attributes)
        attrs.insert(toQString(attribute.name), toQString(attribute.value));
    for (const MathmlChild &grandchild : element.children) {
        const QVariant node = toLayoutNode(grandchild);
        if (node.metaType().id() == QMetaType::QString && node.toString().isEmpty()) continue;
        children.append(node);
    }
    return QVariantMap{{QStringLiteral("tag"), toQString(element.tag)},
                       {QStringLiteral("attrs"), attrs},
                       {QStringLiteral("children"), children}};
}

}  // namespace

QObject *QuickTex::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    QuickTex *parser = steer::boundary::qt::createQt<QuickTex>();
    parser->m_engine = jsEngine;
    return parser;
}

QuickTex::QuickTex(QObject *parent) : QObject(parent) {}

QJSValue QuickTex::parse(const QString &tex, bool displayMode) const {
    QJSEngine *eng = m_engine ? m_engine : qmlEngine(this);
    // 实际不可达（QML 单例恒有引擎）；无引擎造不出 JS 对象，按失败契约
    // 返回 null，调用方同样走「解析失败」的降级路径。
    if (!eng) return QJSValue(QJSValue::NullValue);

    std::expected<MathmlElement, quicktex::ParseError> result =
        quicktex::renderToTree(tex.toStdString(), quicktex::Options{.displayMode = displayMode});

    QVariantMap out;
    if (!result) {
        out.insert(QStringLiteral("ok"), false);
        out.insert(QStringLiteral("error"), toQString(result.error().message));
        return eng->toScriptValue(QVariant(out));
    }

    // 与旧 MathMl.parseMathML 同一套树后处理：剥 semantics/annotation → 合并
    // 相邻文本 → 空白规范化
    QVariantMap unwrapped =
        steer::math::unwrapMath(toLayoutNode(MathmlChild{std::move(*result)}).toMap());
    unwrapped.insert(
        QStringLiteral("children"),
        steer::math::normalizeChildren(steer::math::mergeTextChildren(steer::math::listOf(
                                           unwrapped.value(QStringLiteral("children")))),
                                       false));
    out.insert(QStringLiteral("ok"), true);
    out.insert(QStringLiteral("tree"), unwrapped);
    return eng->toScriptValue(QVariant(out));
}
