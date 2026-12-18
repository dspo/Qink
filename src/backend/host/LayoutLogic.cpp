#include "LayoutLogic.h"

#include <qqml.h>

#include <QJSEngine>
#include <QQmlEngine>
#include <algorithm>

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

QVariantMap projectTree(const QVariantMap &node, const QJSValue &descriptorFor) {
    if (node.isEmpty()) return {};
    const QString type = node.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("tabs")) {
        QVariantList sheets;
        const QVariantList ids = listOf(node.value(QStringLiteral("sheets")));
        for (const QVariant &idValue : ids) {
            const QString id = idValue.toString();
            bool keep = true;
            if (descriptorFor.isCallable()) {
                const QJSValue arg = QJSValue(id);
                const QJSValue verdict = descriptorFor.call(QJSValueList{arg});
                const QVariantMap descriptor = verdict.toVariant().toMap();
                if (!descriptor.isEmpty() &&
                    descriptor.value(QStringLiteral("restore")).toString() ==
                        QLatin1String("never"))
                    keep = false;
            }
            if (keep) sheets.append(id);
        }
        if (sheets.isEmpty()) return {};
        return QVariantMap{{QStringLiteral("type"), QStringLiteral("tabs")},
                           {QStringLiteral("nid"), node.value(QStringLiteral("nid"))},
                           {QStringLiteral("sheets"), sheets}};
    }
    if (type != QLatin1String("split")) return {};
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    const QVariantList rawSizes = listOf(node.value(QStringLiteral("sizes")));
    QVariantList projectedChildren;
    QVariantList sizes;
    for (qsizetype i = 0; i < children.size(); ++i) {
        const QVariantMap child = projectTree(mapOf(children.at(i)), descriptorFor);
        if (child.isEmpty()) continue;
        projectedChildren.append(child);
        if (i < rawSizes.size()) sizes.append(normalized(rawSizes.at(i)));
    }
    if (projectedChildren.isEmpty()) return {};
    if (projectedChildren.size() == 1) return mapOf(projectedChildren.at(0));
    return QVariantMap{{QStringLiteral("type"), QStringLiteral("split")},
                       {QStringLiteral("nid"), node.value(QStringLiteral("nid"))},
                       {QStringLiteral("axis"), node.value(QStringLiteral("axis"))},
                       {QStringLiteral("sizes"), sizes},
                       {QStringLiteral("children"), projectedChildren}};
}

bool containsNode(const QVariantMap &node, const QString &nid) {
    if (node.isEmpty()) return false;
    if (node.value(QStringLiteral("nid")).toString() == nid) return true;
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    return std::ranges::any_of(
        children, [&nid](const QVariant &child) { return containsNode(mapOf(child), nid); });
}

void collectActiveAndSheets(const QVariantMap &node, const QVariantMap &activeMap,
                            const QJSValue &descriptorFor, const QJSValue &synthesizeFor,
                            const QJSValue &sheetTitleFor, QVariantMap &active,
                            QVariantMap &sheets) {
    if (node.isEmpty()) return;
    if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
        const QVariantList ids = listOf(node.value(QStringLiteral("sheets")));
        if (ids.isEmpty()) return;
        const QString nid = node.value(QStringLiteral("nid")).toString();
        if (activeMap.contains(nid))
            active.insert(nid,
                          std::min(activeMap.value(nid).toInt(), static_cast<int>(ids.size()) - 1));
        for (const QVariant &idValue : ids) {
            const QString id = idValue.toString();
            QVariantMap descriptor;
            if (descriptorFor.isCallable()) {
                descriptor = descriptorFor.call(QJSValueList{QJSValue(id)}).toVariant().toMap();
            }
            if (descriptor.isEmpty() && synthesizeFor.isCallable()) {
                descriptor = synthesizeFor.call(QJSValueList{QJSValue(id)}).toVariant().toMap();
            }
            if (sheetTitleFor.isCallable()) {
                const QJSValue title = sheetTitleFor.call(QJSValueList{QJSValue(id)});
                if (!title.isUndefined() && !title.isNull())
                    descriptor.insert(QStringLiteral("titleCache"), title.toString());
            }
            sheets.insert(id, descriptor);
        }
        return;
    }
    for (const QVariant &child : listOf(node.value(QStringLiteral("children"))))
        collectActiveAndSheets(mapOf(child), activeMap, descriptorFor, synthesizeFor, sheetTitleFor,
                               active, sheets);
}

}  // namespace

QObject *LayoutLogic::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    LayoutLogic *logic = steer::boundary::qt::createQt<LayoutLogic>();
    logic->m_engine = jsEngine;
    return logic;
}

LayoutLogic::LayoutLogic(QObject *parent) : QObject(parent) {}

QJSEngine *LayoutLogic::engine() const {
    if (m_engine) return m_engine;
    return qmlEngine(this);
}

QVariantMap LayoutLogic::buildPersistPayload(const QVariant &rootTree, const QVariant &activeMap,
                                             const QString &zoom, const QJSValue &descriptorFor,
                                             const QJSValue &synthesizeFor,
                                             const QJSValue &sheetTitleFor) const {
    const QVariantMap root = mapOf(rootTree);
    const QVariantMap activeSrc = mapOf(activeMap);
    QVariantMap projected;
    if (!root.isEmpty()) projected = projectTree(root, descriptorFor);

    QVariantMap active;
    QVariantMap sheets;
    if (!projected.isEmpty())
        collectActiveAndSheets(projected, activeSrc, descriptorFor, synthesizeFor, sheetTitleFor,
                               active, sheets);
    QString outZoom = zoom;
    if (!outZoom.isEmpty() && (projected.isEmpty() || !containsNode(projected, outZoom)))
        outZoom.clear();
    const bool rootValid = !projected.isEmpty();
    return QVariantMap{
        {QStringLiteral("rootValid"), rootValid},
        {QStringLiteral("root"), rootValid ? QVariant(projected) : QVariant(QVariantMap{})},
        {QStringLiteral("active"), active},
        {QStringLiteral("zoom"), outZoom},
        {QStringLiteral("sheets"), sheets},
    };
}
