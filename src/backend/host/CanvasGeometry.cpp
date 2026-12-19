#include "CanvasGeometry.h"

#include <qqml.h>

#include <QJSEngine>
#include <QMetaObject>
#include <QQmlEngine>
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

qreal jsRound(qreal value) { return std::floor(value + 0.5); }

qreal propReal(QObject *object, const char *name) {
    return object ? object->property(name).toDouble() : 0.0;
}

QObject *engineSingleton(QObject *context, const char *name) {
    QQmlEngine *engine = qmlEngine(context);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    return tid >= 0 ? engine->singletonInstance<QObject *>(tid) : nullptr;
}

qreal themeValue(QObject *context, const char *name) {
    QObject *theme = engineSingleton(context, "Theme");
    return theme ? theme->property(name).toDouble() : 0.0;
}

// sheet 内容起点 = TabGroup 轨道底（swLift + swHeight），随 Theme 变化而非硬编码。
qreal sheetTopInset(QObject *canvas) {
    return themeValue(canvas, "swLift") + themeValue(canvas, "swHeight");
}

QStringList sheetIdsOf(const QVariantMap &node) {
    QStringList out;
    for (const QVariant &entry : listOf(node.value(QStringLiteral("sheets"))))
        out.append(entry.toString());
    return out;
}

QVariantMap rootOf(QObject *canvas) {
    return canvas ? mapOf(canvas->property("root")) : QVariantMap{};
}

QVariantMap sizeOverridesOf(QObject *canvas) {
    return canvas ? mapOf(canvas->property("sizeOverrides")) : QVariantMap{};
}

qreal snapValue(QObject *canvas, qreal value) {
    if (!canvas) return value;
    if (canvas->property("sepDragging").toBool()) {
        const qreal dpr = propReal(canvas, "dpr");
        if (dpr > 0) return jsRound(value * dpr) / dpr;
        return value;
    }
    const qreal unit = propReal(canvas, "snapUnit");
    if (unit > 0) return jsRound(value / unit) * unit;
    return value;
}

QVariantList equalSizes(qsizetype count) {
    QVariantList out;
    if (count <= 0) return out;
    const qreal each = 1.0 / static_cast<qreal>(count);
    out.reserve(count);
    for (qsizetype i = 0; i < count; ++i) out.append(each);
    return out;
}

QVariantList normalizedSizes(const QVariantList &sizes) {
    qreal sum = 0;
    for (const QVariant &v : sizes) sum += v.toDouble();
    if (sum <= 0) return equalSizes(sizes.size());
    QVariantList out;
    out.reserve(sizes.size());
    for (const QVariant &v : sizes) out.append(v.toDouble() / sum);
    return out;
}

QVariantList sizesForCanvas(QObject *canvas, const QVariant &nodeValue) {
    const QVariantMap node = mapOf(nodeValue);
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    const QVariantMap overrides = sizeOverridesOf(canvas);
    const QString nid = node.value(QStringLiteral("nid")).toString();
    if (overrides.contains(nid)) {
        const QVariantList sizes = listOf(overrides.value(nid));
        if (sizes.size() == children.size() && !sizes.isEmpty()) return normalizedSizes(sizes);
    }
    if (node.contains(QStringLiteral("sizes"))) {
        const QVariantList sizes = listOf(node.value(QStringLiteral("sizes")));
        if (sizes.size() == children.size() && !sizes.isEmpty()) return normalizedSizes(sizes);
    }
    return equalSizes(children.size());
}

QVariantMap childGeomWithSizes(QObject *canvas, const QVariantMap &node, int index, qreal nx,
                               qreal ny, qreal nw, qreal nh, const QVariantList &sizes) {
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    const int n = static_cast<int>(children.size());
    if (index < 0 || index >= n) return {};
    const bool horizontal = node.value(QStringLiteral("axis")).toString() == QLatin1String("h");
    const qreal span = snapValue(canvas, horizontal ? nw : nh);
    const qreal total = span - static_cast<qreal>(n - 1);
    const qreal origin = horizontal ? nx : ny;
    qreal off = 0;
    for (int i = 0; i < index; ++i)
        off += total * (i < sizes.size() ? sizes.at(i).toDouble() : 0.0) + 1.0;
    const qreal start = snapValue(canvas, origin + off);
    const qreal end = snapValue(
        canvas, origin + off + total * (index < sizes.size() ? sizes.at(index).toDouble() : 0.0));
    if (horizontal)
        return QVariantMap{{QStringLiteral("x"), start},
                           {QStringLiteral("y"), ny},
                           {QStringLiteral("w"), end - start},
                           {QStringLiteral("h"), nh}};
    return QVariantMap{{QStringLiteral("x"), nx},
                       {QStringLiteral("y"), start},
                       {QStringLiteral("w"), nw},
                       {QStringLiteral("h"), end - start}};
}

QVariantMap barIndexAt(QObject *canvas, const QVariantMap &hit, const QVariantMap &node,
                       int fromIdx) {
    const int n = static_cast<int>(sheetIdsOf(node).size());
    const qreal swMargin = themeValue(canvas, "swMargin");
    const qreal swContentInset = themeValue(canvas, "swContentInset");
    const qreal swGap = themeValue(canvas, "swGap");
    const qreal tabBaseX = swMargin + swContentInset;
    const qreal trackW = hit.value(QStringLiteral("w")).toDouble() - swMargin;
    const qreal inner = trackW - 2.0 * swContentInset - themeValue(canvas, "swPlus");
    const qreal rawWidth = std::max(themeValue(canvas, "swMinTab"),
                                    (inner - swGap * static_cast<qreal>(std::max(0, n - 1))) /
                                        static_cast<qreal>(std::max(1, n)));
    const qreal tw = std::min(rawWidth, 240.0);
    const qreal rel = hit.value(QStringLiteral("px")).toDouble() -
                      hit.value(QStringLiteral("x")).toDouble() - tabBaseX;
    const qreal slot = tw + swGap;
    const qreal frac = slot != 0 ? (rel + swGap / 2.0) / slot + 0.5 : 0.0;
    int i = static_cast<int>(std::floor(frac));
    i = std::clamp(i, 0, n);
    const int hole = (fromIdx >= 0 && i > fromIdx) ? i - 1 : i;
    return QVariantMap{
        {QStringLiteral("index"), i},
        {QStringLiteral("lineX"), hit.value(QStringLiteral("x")).toDouble() + tabBaseX +
                                      static_cast<qreal>(hole) * slot - swGap / 2.0 - 1.0},
    };
}

int activeFor(QObject *canvas, const QString &nid) {
    QObject *shell = engineSingleton(canvas, "ShellStore");
    if (!shell) return 0;
    QVariant result;
    if (!QMetaObject::invokeMethod(shell, "activeFor", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariant, result), Q_ARG(QVariant, nid)))
        return 0;
    return result.toInt();
}

QVariantMap nodeByNid(QObject *canvas, const QString &nid) {
    QObject *shell = engineSingleton(canvas, "ShellStore");
    if (!shell) return {};
    QVariant result;
    if (!QMetaObject::invokeMethod(shell, "nodeByNid", Qt::DirectConnection,
                                   Q_RETURN_ARG(QVariant, result), Q_ARG(QVariant, nid)))
        return {};
    return mapOf(result);
}

QVariantMap hitTabs(QObject *canvas, const QVariantMap &node, qreal x, qreal y, qreal w, qreal h,
                    qreal px, qreal py) {
    if (node.isEmpty()) return {};
    const QString type = node.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("tabs")) {
        if (px >= x && px <= x + w && py >= y && py <= y + h) {
            return QVariantMap{{QStringLiteral("nid"), node.value(QStringLiteral("nid"))},
                               {QStringLiteral("x"), x},
                               {QStringLiteral("y"), y},
                               {QStringLiteral("w"), w},
                               {QStringLiteral("h"), h},
                               {QStringLiteral("px"), px},
                               {QStringLiteral("py"), py}};
        }
        return {};
    }
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    const QVariantList sizes = sizesForCanvas(canvas, node);
    for (qsizetype i = 0; i < children.size(); ++i) {
        const QVariantMap child = mapOf(children.at(i));
        const QVariantMap r =
            childGeomWithSizes(canvas, node, static_cast<int>(i), x, y, w, h, sizes);
        const qreal rx = r.value(QStringLiteral("x")).toDouble();
        const qreal ry = r.value(QStringLiteral("y")).toDouble();
        const qreal rw = r.value(QStringLiteral("w")).toDouble();
        const qreal rh = r.value(QStringLiteral("h")).toDouble();
        const bool inX = px >= rx - 0.5 && px <= rx + rw + 0.5;
        const bool inY = py >= ry - 0.5 && py <= ry + rh + 0.5;
        const bool horizontal = node.value(QStringLiteral("axis")).toString() == QLatin1String("h");
        const bool hitChild =
            horizontal ? (inX && py >= y && py <= y + h) : (inY && px >= x && px <= x + w);
        if (!hitChild) continue;
        const QVariantMap res = hitTabs(canvas, child, rx, ry, rw, rh, px, py);
        if (!res.isEmpty()) return res;
    }
    return {};
}

QVariantMap findSheetProj(QObject *canvas, const QVariantMap &node, qreal x, qreal y, qreal w,
                          qreal h, const QString &sheetId) {
    if (node.isEmpty()) return {};
    if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
        const QStringList sheets = sheetIdsOf(node);
        const qsizetype idx = sheets.indexOf(sheetId);
        if (idx < 0) return {};
        const int place =
            static_cast<int>(idx) - activeFor(canvas, node.value(QStringLiteral("nid")).toString());
        return QVariantMap{{QStringLiteral("x"), x},
                           {QStringLiteral("y"), y},
                           {QStringLiteral("w"), w},
                           {QStringLiteral("h"), h},
                           {QStringLiteral("place"), place}};
    }
    const QVariantList children = listOf(node.value(QStringLiteral("children")));
    const QVariantList sizes = sizesForCanvas(canvas, node);
    for (qsizetype i = 0; i < children.size(); ++i) {
        const QVariantMap child = mapOf(children.at(i));
        const QVariantMap r =
            childGeomWithSizes(canvas, node, static_cast<int>(i), x, y, w, h, sizes);
        const QVariantMap res = findSheetProj(
            canvas, child, r.value(QStringLiteral("x")).toDouble(),
            r.value(QStringLiteral("y")).toDouble(), r.value(QStringLiteral("w")).toDouble(),
            r.value(QStringLiteral("h")).toDouble(), sheetId);
        if (!res.isEmpty()) return res;
    }
    return {};
}

QVariantMap invisibleProjection(QObject *canvas) {
    return QVariantMap{{QStringLiteral("x"), 0},
                       {QStringLiteral("y"), 0},
                       {QStringLiteral("w"), snapValue(canvas, propReal(canvas, "width"))},
                       {QStringLiteral("h"), snapValue(canvas, propReal(canvas, "height"))},
                       {QStringLiteral("offset"), 0},
                       {QStringLiteral("place"), 0},
                       {QStringLiteral("near"), false},
                       {QStringLiteral("shown"), false},
                       {QStringLiteral("live"), false}};
}

}  // namespace

QObject *CanvasGeometry::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<CanvasGeometry>();
}

CanvasGeometry::CanvasGeometry(QObject *parent) : QObject(parent) {}

qreal CanvasGeometry::snap(QObject *canvas, qreal value) const { return snapValue(canvas, value); }

QVariantMap CanvasGeometry::buildFlat(QObject *canvas) const {
    QVariantList nodes;
    QVariantList seps;
    const QVariantMap root = rootOf(canvas);
    const auto walk = [&](auto &&self, const QVariantMap &node) -> void {
        if (node.isEmpty()) return;
        if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
            nodes.append(QVariantMap{{QStringLiteral("nid"), node.value(QStringLiteral("nid"))},
                                     {QStringLiteral("node"), node}});
            return;
        }
        const QVariantList children = listOf(node.value(QStringLiteral("children")));
        for (qsizetype i = 0; i < children.size(); ++i) {
            self(self, mapOf(children.at(i)));
            if (i < children.size() - 1) {
                seps.append(
                    QVariantMap{{QStringLiteral("nid"), node.value(QStringLiteral("nid"))},
                                {QStringLiteral("axis"), node.value(QStringLiteral("axis"))},
                                {QStringLiteral("child"), static_cast<int>(i)}});
            }
        }
    };
    if (!root.isEmpty()) walk(walk, root);
    return QVariantMap{{QStringLiteral("nodes"), nodes}, {QStringLiteral("seps"), seps}};
}

QVariantMap CanvasGeometry::nodeGeom(QObject *canvas, const QString &nid) const {
    QVariantMap result{{QStringLiteral("x"), 0},
                       {QStringLiteral("y"), 0},
                       {QStringLiteral("w"), 0},
                       {QStringLiteral("h"), 0}};
    const QVariantMap root = rootOf(canvas);
    const auto walk = [&](auto &&self, const QVariantMap &node, qreal x, qreal y, qreal w,
                          qreal h) -> bool {
        if (node.value(QStringLiteral("nid")).toString() == nid) {
            result = QVariantMap{{QStringLiteral("x"), x},
                                 {QStringLiteral("y"), y},
                                 {QStringLiteral("w"), w},
                                 {QStringLiteral("h"), h}};
            return true;
        }
        if (node.value(QStringLiteral("type")).toString() != QLatin1String("split")) return false;
        const QVariantList children = listOf(node.value(QStringLiteral("children")));
        const QVariantList sizes = sizesForCanvas(canvas, node);
        for (qsizetype i = 0; i < children.size(); ++i) {
            const QVariantMap cg =
                childGeomWithSizes(canvas, node, static_cast<int>(i), x, y, w, h, sizes);
            if (self(self, mapOf(children.at(i)), cg.value(QStringLiteral("x")).toDouble(),
                     cg.value(QStringLiteral("y")).toDouble(),
                     cg.value(QStringLiteral("w")).toDouble(),
                     cg.value(QStringLiteral("h")).toDouble()))
                return true;
        }
        return false;
    };
    if (!root.isEmpty())
        walk(walk, root, 0, 0, snapValue(canvas, propReal(canvas, "width")),
             snapValue(canvas, propReal(canvas, "height")));
    return result;
}

QVariantMap CanvasGeometry::childGeom(QObject *canvas, const QVariant &node, int index, qreal nx,
                                      qreal ny, qreal nw, qreal nh, const QVariant &sizes) const {
    return childGeomWithSizes(canvas, mapOf(node), index, nx, ny, nw, nh, listOf(sizes));
}

QVariantList CanvasGeometry::sizesFor(QObject *canvas, const QVariant &node) const {
    return sizesForCanvas(canvas, node);
}

qreal CanvasGeometry::tabWidthFor(QObject *canvas, qreal trackW, int n) const {
    const qreal inner =
        trackW - 2.0 * themeValue(canvas, "swContentInset") - themeValue(canvas, "swPlus");
    const qreal w =
        std::max(themeValue(canvas, "swMinTab"),
                 (inner - themeValue(canvas, "swGap") * static_cast<qreal>(std::max(0, n - 1))) /
                     static_cast<qreal>(std::max(1, n)));
    return std::min(w, 240.0);
}

QVariant CanvasGeometry::computeDrop(QObject *canvas, qreal px, qreal py) const {
    if (!canvas) return {};
    const qreal width = propReal(canvas, "width");
    const qreal height = propReal(canvas, "height");
    if (px < 0 || py < 0 || px > width || py > height) return {};
    const QVariantMap root = rootOf(canvas);
    const QString rootType = root.value(QStringLiteral("type")).toString();
    if (root.isEmpty() || (rootType == QLatin1String("tabs") && sheetIdsOf(root).isEmpty()))
        return {};
    const QVariantMap hit = hitTabs(canvas, root, 0, 0, width, height, px, py);
    if (hit.isEmpty()) return {};
    const qreal hitY = hit.value(QStringLiteral("y")).toDouble();
    const qreal hitH = hit.value(QStringLiteral("h")).toDouble();
    const qreal topInset = sheetTopInset(canvas);
    if (py < hitY + topInset) {
        const QString nid = hit.value(QStringLiteral("nid")).toString();
        const QVariantMap node = nodeByNid(canvas, nid);
        const QVariantMap drag = mapOf(canvas->property("drag"));
        const int fromIdx =
            (!drag.isEmpty() && drag.value(QStringLiteral("fromNid")).toString() == nid)
                ? drag.value(QStringLiteral("fromIdx")).toInt()
                : -1;
        const QVariantMap b = barIndexAt(canvas, hit, node, fromIdx);
        return QVariantMap{{QStringLiteral("mode"), QStringLiteral("bar")},
                           {QStringLiteral("nid"), hit.value(QStringLiteral("nid"))},
                           {QStringLiteral("index"), b.value(QStringLiteral("index"))},
                           {QStringLiteral("rect"), hit},
                           {QStringLiteral("lineX"), b.value(QStringLiteral("lineX"))}};
    }
    const qreal hitX = hit.value(QStringLiteral("x")).toDouble();
    const qreal hitW = hit.value(QStringLiteral("w")).toDouble();
    const qreal ex = hitW * 0.25;
    const qreal ey = (hitH - topInset) * 0.25;
    if (px - hitX < ex) {
        return QVariantMap{{QStringLiteral("mode"), QStringLiteral("split")},
                           {QStringLiteral("side"), QStringLiteral("left")},
                           {QStringLiteral("nid"), hit.value(QStringLiteral("nid"))},
                           {QStringLiteral("rect"), hit}};
    }
    if (hitX + hitW - px < ex) {
        return QVariantMap{{QStringLiteral("mode"), QStringLiteral("split")},
                           {QStringLiteral("side"), QStringLiteral("right")},
                           {QStringLiteral("nid"), hit.value(QStringLiteral("nid"))},
                           {QStringLiteral("rect"), hit}};
    }
    if (py - (hitY + topInset) < ey) {
        return QVariantMap{{QStringLiteral("mode"), QStringLiteral("split")},
                           {QStringLiteral("side"), QStringLiteral("top")},
                           {QStringLiteral("nid"), hit.value(QStringLiteral("nid"))},
                           {QStringLiteral("rect"), hit}};
    }
    if (hitY + hitH - py < ey) {
        return QVariantMap{{QStringLiteral("mode"), QStringLiteral("split")},
                           {QStringLiteral("side"), QStringLiteral("bottom")},
                           {QStringLiteral("nid"), hit.value(QStringLiteral("nid"))},
                           {QStringLiteral("rect"), hit}};
    }
    return QVariantMap{{QStringLiteral("mode"), QStringLiteral("center")},
                       {QStringLiteral("nid"), hit.value(QStringLiteral("nid"))},
                       {QStringLiteral("rect"), hit}};
}

void CanvasGeometry::performDrop(QObject *canvas) const {
    if (!canvas) return;
    const QVariantMap drag = mapOf(canvas->property("drag"));
    const QVariantMap dropSpec = mapOf(canvas->property("dropSpec"));
    if (drag.isEmpty() || dropSpec.isEmpty()) return;
    QObject *shell = engineSingleton(canvas, "ShellStore");
    if (!shell) return;
    QMetaObject::invokeMethod(shell, "performDrop", Qt::DirectConnection,
                              Q_ARG(QVariant, drag.value(QStringLiteral("fromNid")).toString()),
                              Q_ARG(QVariant, drag.value(QStringLiteral("fromIdx")).toInt()),
                              Q_ARG(QVariant, QVariant(dropSpec)));
}

QVariantMap CanvasGeometry::projectionFor(QObject *canvas, const QString &sheetId) const {
    if (!canvas) return {};
    QObject *shell = engineSingleton(canvas, "ShellStore");
    if (!shell) return invisibleProjection(canvas);
    const QVariantMap sheetContainer = mapOf(shell->property("sheetContainer"));
    const QString cid = normalized(sheetContainer.value(sheetId)).toString();
    const QString activeContainerId = shell->property("activeContainerId").toString();
    if (cid.isEmpty() || cid != activeContainerId) return invisibleProjection(canvas);
    const qreal width = snapValue(canvas, propReal(canvas, "width"));
    const qreal height = snapValue(canvas, propReal(canvas, "height"));
    const QVariantMap found = findSheetProj(canvas, rootOf(canvas), 0, 0, width, height, sheetId);
    if (found.isEmpty()) return invisibleProjection(canvas);
    const qreal top =
        snapValue(canvas, found.value(QStringLiteral("y")).toDouble() + sheetTopInset(canvas));
    const qreal bottom = snapValue(canvas, found.value(QStringLiteral("y")).toDouble() +
                                               found.value(QStringLiteral("h")).toDouble());
    const int place = found.value(QStringLiteral("place")).toInt();
    const qreal foundW = found.value(QStringLiteral("w")).toDouble();
    return QVariantMap{{QStringLiteral("x"), found.value(QStringLiteral("x"))},
                       {QStringLiteral("y"), top},
                       {QStringLiteral("w"), foundW},
                       {QStringLiteral("h"), bottom - top},
                       {QStringLiteral("offset"), static_cast<qreal>(place) * foundW},
                       {QStringLiteral("place"), place},
                       {QStringLiteral("near"), std::abs(place) <= 1},
                       {QStringLiteral("shown"), place == 0},
                       {QStringLiteral("live"), true}};
}

void CanvasGeometry::setSizeOverride(QObject *canvas, const QString &nid,
                                     const QVariant &arr) const {
    if (!canvas) return;
    QVariantMap overrides = mapOf(canvas->property("sizeOverrides"));
    overrides.insert(nid, normalized(arr));
    canvas->setProperty("sizeOverrides", overrides);
}

void CanvasGeometry::commitSizeOverride(QObject *canvas, const QString &nid) const {
    if (!canvas) return;
    const QVariantMap overrides = mapOf(canvas->property("sizeOverrides"));
    const QVariant arr = overrides.value(nid);
    if (!arr.isValid() || arr.isNull()) return;
    if (QObject *shell = engineSingleton(canvas, "ShellStore")) {
        QMetaObject::invokeMethod(shell, "commitSplitSizes", Qt::DirectConnection,
                                  Q_ARG(QVariant, QVariant(nid)), Q_ARG(QVariant, normalized(arr)));
    }
    QVariantMap next = overrides;
    next.remove(nid);
    canvas->setProperty("sizeOverrides", next);
}
