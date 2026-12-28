#pragma once

#include <QJSValue>
#include <QMetaType>
#include <QVariant>
#include <QVariantList>
#include <QVariantMap>

// MathML 布局树的节点形态与规范化（原 mathml-parse.js 的树后处理，MathMl 与
// QuickTex 单例共用）。节点为 QVariantMap {tag, attrs, children}，文本叶子为
// QString；树经 QJSValue 返回 QML。调用方传入的值可能来自 QML（QJSValue 包装
// 的 QVariant），一律先过 normalized()。
namespace steer::math {

// QJSValue 包装的 QVariant 解包；null/undefined 归一为无效 QVariant
inline QVariant normalized(const QVariant &value) {
    if (value.metaType().id() == qMetaTypeId<QJSValue>()) {
        const QJSValue js = value.value<QJSValue>();
        if (js.isNull() || js.isUndefined()) return {};
        return js.toVariant();
    }
    return value;
}

inline QVariantMap mapOf(const QVariant &value) { return normalized(value).toMap(); }

inline QVariantList listOf(const QVariant &value) { return normalized(value).toList(); }

// 节点与文本叶子的判别：带字符串 tag 的 map 是节点，其余按文本处理
inline bool isNodeMap(const QVariantMap &map) {
    if (!map.contains(QStringLiteral("tag"))) return false;
    const QVariant tag = normalized(map.value(QStringLiteral("tag")));
    return tag.metaType().id() == QMetaType::QString;
}

// 相邻文本叶子合并为一个字符串
inline QVariantList mergeTextChildren(const QVariantList &children) {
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

// 空白规范化：丢弃纯空白文本（mi/mn/mo/mtext/ms 内保留），丢弃 annotation；
// 空 mspace 保留（宽度在 attrs 上）
inline QVariantList normalizeChildren(const QVariantList &children, bool preserveWhitespace) {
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

// <math> → 根 mrow：剥掉 semantics 与 annotation；内容恰为单个 mrow 时直接
// 返回它，否则包一层合成 mrow
inline QVariantMap unwrapMath(const QVariantMap &math) {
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

}  // namespace steer::math
