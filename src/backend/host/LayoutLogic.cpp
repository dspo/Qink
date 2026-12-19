#include "LayoutLogic.h"

#include <qqml.h>

#include <QHash>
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

QVariantMap projectTree(const QVariantMap &node,
                        const std::function<QVariantMap(const QString &)> &descriptorFor) {
    if (node.isEmpty()) return {};
    const QString type = node.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("tabs")) {
        QVariantList sheets;
        const QVariantList ids = listOf(node.value(QStringLiteral("sheets")));
        for (const QVariant &idValue : ids) {
            const QString id = idValue.toString();
            bool keep = true;
            const QVariantMap descriptor = descriptorFor(id);
            if (!descriptor.isEmpty() &&
                descriptor.value(QStringLiteral("restore")).toString() == QLatin1String("never"))
                keep = false;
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
                            const std::function<QVariantMap(const QString &)> &descriptorFor,
                            const std::function<QVariantMap(const QString &)> &synthesizeFor,
                            const std::function<QVariant(const QString &)> &sheetTitleFor,
                            QVariantMap &active, QVariantMap &sheets) {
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
            QVariantMap descriptor = descriptorFor(id);
            if (descriptor.isEmpty()) descriptor = synthesizeFor(id);
            const QVariant title = sheetTitleFor(id);
            if (title.isValid() && !title.isNull())
                descriptor.insert(QStringLiteral("titleCache"), title.toString());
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

QVariantMap LayoutLogic::buildPersistPayloadWith(
    const QVariant &rootTree, const QVariant &activeMap, const QString &zoom,
    const std::function<QVariantMap(const QString &)> &descriptorFor,
    const std::function<QVariantMap(const QString &)> &synthesizeFor,
    const std::function<QVariant(const QString &)> &sheetTitleFor) const {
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

QVariantMap LayoutLogic::buildPersistPayload(const QVariant &rootTree, const QVariant &activeMap,
                                             const QString &zoom, const QJSValue &descriptorFor,
                                             const QJSValue &synthesizeFor,
                                             const QJSValue &sheetTitleFor) const {
    const auto descriptorForCpp = [&descriptorFor](const QString &id) -> QVariantMap {
        if (!descriptorFor.isCallable()) return {};
        return descriptorFor.call(QJSValueList{QJSValue(id)}).toVariant().toMap();
    };
    const auto synthesizeForCpp = [&synthesizeFor](const QString &id) -> QVariantMap {
        if (!synthesizeFor.isCallable()) return {};
        return synthesizeFor.call(QJSValueList{QJSValue(id)}).toVariant().toMap();
    };
    const auto sheetTitleForCpp = [&sheetTitleFor](const QString &id) -> QVariant {
        if (!sheetTitleFor.isCallable()) return {};
        const QJSValue title = sheetTitleFor.call(QJSValueList{QJSValue(id)});
        if (title.isUndefined() || title.isNull()) return {};
        return QVariant(title.toString());
    };
    return buildPersistPayloadWith(rootTree, activeMap, zoom, descriptorForCpp, synthesizeForCpp,
                                   sheetTitleForCpp);
}

QVariantMap LayoutLogic::adoptLayoutWith(
    const QVariant &payload, const std::function<QString()> &makeNid,
    const std::function<QVariantMap(const QVariantMap &, const QString &)> &normalizeFor,
    const std::function<QVariantMap(const QString &)> &synthesizeFor) const {
    const QVariantMap payloadMap = mapOf(payload);
    const QVariantMap srcSheets = mapOf(payloadMap.value(QStringLiteral("sheets")));
    const auto nextNid = [&makeNid]() -> QString { return makeNid ? makeNid() : QString(); };
    const auto asArray = [](const QVariant &value) -> QVariantList {
        const QVariant norm = normalized(value);
        if (!norm.isValid() || norm.isNull() || norm.metaType().id() == QMetaType::QString)
            return {};
        if (norm.metaType().id() == QMetaType::QVariantList) return norm.toList();
        return {};
    };
    const auto normalizeDesc = [&normalizeFor](const QVariantMap &d,
                                               const QString &id) -> QVariantMap {
        return normalizeFor ? normalizeFor(d, id) : d;
    };
    const auto synthesizeDesc = [&synthesizeFor](const QString &id) -> QVariantMap {
        return synthesizeFor ? synthesizeFor(id) : QVariantMap{};
    };
    QHash<QString, QString> nidMap;
    QVariantMap outSheets;
    const auto adopt = [&](const auto &self, const QVariant &raw) -> QVariantMap {
        const QVariantMap node = mapOf(raw);
        if (node.isEmpty()) return {};
        const QString type = node.value(QStringLiteral("type")).toString();
        if (type == QLatin1String("tabs")) {
            const QString freshNid = nextNid();
            const QVariantList sheets = asArray(node.value(QStringLiteral("sheets")));
            nidMap.insert(node.value(QStringLiteral("nid")).toString(), freshNid);
            for (const QVariant &idValue : sheets) {
                const QString id = idValue.toString();
                const QVariant rawDesc = srcSheets.value(id);
                const bool hasDesc =
                    srcSheets.contains(id) && rawDesc.isValid() && !rawDesc.isNull();
                outSheets.insert(id, hasDesc ? QVariant(normalizeDesc(rawDesc.toMap(), id))
                                             : QVariant(synthesizeDesc(id)));
            }
            return QVariantMap{{QStringLiteral("type"), QStringLiteral("tabs")},
                               {QStringLiteral("nid"), freshNid},
                               {QStringLiteral("sheets"), sheets}};
        }
        if (type != QLatin1String("split")) return {};
        const QVariantList kids = asArray(node.value(QStringLiteral("children")));
        const QVariantList srcSizes = asArray(node.value(QStringLiteral("sizes")));
        QVariantList children;
        QVariantList sizes;
        for (qsizetype i = 0; i < kids.size(); ++i) {
            const QVariantMap c = self(self, kids.at(i));
            if (c.isEmpty()) continue;
            children.append(c);
            if (i < srcSizes.size()) sizes.append(normalized(srcSizes.at(i)));
        }
        if (children.isEmpty()) return {};
        if (children.size() == 1) return mapOf(children.at(0));
        return QVariantMap{{QStringLiteral("type"), QStringLiteral("split")},
                           {QStringLiteral("nid"), nextNid()},
                           {QStringLiteral("axis"), node.value(QStringLiteral("axis"))},
                           {QStringLiteral("sizes"), sizes},
                           {QStringLiteral("children"), children}};
    };
    const QVariantMap rootTree = adopt(adopt, payloadMap.value(QStringLiteral("root")));
    QVariantMap active;
    const QVariantMap srcActive = mapOf(payloadMap.value(QStringLiteral("active")));
    for (auto it = srcActive.constBegin(); it != srcActive.constEnd(); ++it) {
        const auto mapped = nidMap.constFind(it.key());
        if (mapped != nidMap.constEnd()) active.insert(mapped.value(), it.value());
    }
    const QString srcZoom = payloadMap.value(QStringLiteral("zoom")).toString();
    const QString mappedZoom = srcZoom.isEmpty() ? QString() : nidMap.value(srcZoom);
    return QVariantMap{{QStringLiteral("hasLayout"), !rootTree.isEmpty()},
                       {QStringLiteral("layout"), rootTree},
                       {QStringLiteral("zoom"), mappedZoom},
                       {QStringLiteral("active"), active},
                       {QStringLiteral("sheets"), outSheets}};
}

QVariantMap LayoutLogic::adoptLayout(const QVariant &payload, const QJSValue &newNid,
                                     const QJSValue &normalizeFor,
                                     const QJSValue &synthesizeFor) const {
    QJSEngine *eng = engine();
    if (!eng) return {};
    const auto makeNidCpp = [&newNid]() -> QString {
        return newNid.isCallable() ? newNid.call().toString() : QString();
    };
    const auto normalizeCpp = [&normalizeFor, eng](const QVariantMap &d,
                                                   const QString &id) -> QVariantMap {
        if (!normalizeFor.isCallable()) return d;
        const QJSValue result =
            normalizeFor.call(QJSValueList{eng->toScriptValue(QVariant(d)), QJSValue(id)});
        return result.toVariant().toMap();
    };
    const auto synthesizeCpp = [&synthesizeFor](const QString &id) -> QVariantMap {
        if (!synthesizeFor.isCallable()) return {};
        return synthesizeFor.call(QJSValueList{QJSValue(id)}).toVariant().toMap();
    };
    return adoptLayoutWith(payload, makeNidCpp, normalizeCpp, synthesizeCpp);
}
