#include "MermaidLayout.h"

#include <qqml.h>

#include <QHash>
#include <QJSValue>
#include <QList>
#include <QPointF>
#include <QRectF>
#include <QStringList>
#include <QVector>
#include <algorithm>
#include <cmath>
#include <limits>

#include "boundary/qt_ownership.h"

namespace {

constexpr double kNodeGap = 36.0;
constexpr double kLayerGap = 58.0;
constexpr double kArrowSize = 9.0;
constexpr double kDiagramMargin = 6.0;

struct Size {
    double w = 0;
    double h = 0;
};

struct Box {
    double x = 0;
    double y = 0;
    double w = 0;
    double h = 0;
};

struct EdgeInput {
    int edgeIndex = 0;
    int from = 0;
    int to = 0;
    QString label;
    QString style;
    bool arrowEnd = true;
    bool selfLoop = false;
};

struct Route {
    EdgeInput link;
    QVector<QPointF> points;
    QVector<QPointF> arrowPoints;
    QString label;
    double labelWidth = 0;
    double labelHeight = 0;
    bool hasLabelRect = false;
    Box labelRect;
};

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

bool truthy(const QVariant &value) {
    if (!value.isValid() || value.isNull()) return false;
    const int type = value.metaType().id();
    if (type == QMetaType::Bool) return value.toBool();
    if (type == QMetaType::QString) return !value.toString().isEmpty();
    if (type == QMetaType::Double || type == QMetaType::Float) return value.toDouble() != 0.0;
    if (type == QMetaType::Int || type == QMetaType::LongLong) return value.toLongLong() != 0;
    return true;
}

double jsRound(double value) { return std::floor(value + 0.5); }

double round2(double value) { return jsRound(value * 100.0) / 100.0; }

Size sizeForShape(const QString &shape, const QVariant &textValue) {
    const QVariantMap text = mapOf(textValue);
    const double tw = (!text.isEmpty() && truthy(text.value(QStringLiteral("w"))))
                          ? text.value(QStringLiteral("w")).toDouble()
                          : 40.0;
    const double th = (!text.isEmpty() && truthy(text.value(QStringLiteral("h"))))
                          ? text.value(QStringLiteral("h")).toDouble()
                          : 16.0;
    if (shape == QLatin1String("diamond"))
        return {std::max(84.0, std::ceil(tw * 2.0 + 30.0)),
                std::max(56.0, std::ceil(th * 2.0 + 26.0))};
    if (shape == QLatin1String("circle")) {
        const double diameter =
            std::ceil(2.0 * std::sqrt((tw / 2.0) * (tw / 2.0) + (th / 2.0) * (th / 2.0)) + 20.0);
        const double d = std::max(56.0, diameter);
        return {d, d};
    }
    if (shape == QLatin1String("stadium"))
        return {std::max(72.0, std::ceil(tw + 40.0)), std::ceil(th + 22.0)};
    if (shape == QLatin1String("round"))
        return {std::max(64.0, std::ceil(tw + 32.0)), std::ceil(th + 22.0)};
    return {std::max(56.0, std::ceil(tw + 28.0)), std::ceil(th + 20.0)};
}

QPointF pointAtFraction(const QVector<QPointF> &points, double fraction) {
    if (points.isEmpty()) return {0, 0};
    if (points.size() == 1) return points.first();
    QVector<double> lengths;
    double total = 0;
    for (int i = 1; i < points.size(); ++i) {
        const double dx = points.at(i).x() - points.at(i - 1).x();
        const double dy = points.at(i).y() - points.at(i - 1).y();
        const double length = std::sqrt(dx * dx + dy * dy);
        lengths.append(length);
        total += length;
    }
    if (total <= 0.001) return points.last();
    double target = total * fraction;
    for (int i = 0; i < lengths.size(); ++i) {
        if (target <= lengths.at(i) || i == lengths.size() - 1) {
            const double ratio = lengths.at(i) <= 0.001 ? 0.0 : target / lengths.at(i);
            return {points.at(i).x() + (points.at(i + 1).x() - points.at(i).x()) * ratio,
                    points.at(i).y() + (points.at(i + 1).y() - points.at(i).y()) * ratio};
        }
        target -= lengths.at(i);
    }
    return points.last();
}

QVector<QPointF> arrowTriangle(const QVector<QPointF> &points, double size) {
    QVector<QPointF> out;
    if (points.size() < 2) return out;
    const QPointF tip = points.last();
    QPointF previous;
    bool found = false;
    for (int i = static_cast<int>(points.size()) - 2; i >= 0; --i) {
        const double dx = tip.x() - points.at(i).x();
        const double dy = tip.y() - points.at(i).y();
        if (std::sqrt(dx * dx + dy * dy) > 0.5) {
            previous = points.at(i);
            found = true;
            break;
        }
    }
    if (!found) return out;
    const double dx = tip.x() - previous.x();
    const double dy = tip.y() - previous.y();
    const double length = std::sqrt(dx * dx + dy * dy);
    const double ux = dx / length;
    const double uy = dy / length;
    const double baseX = tip.x() - ux * size;
    const double baseY = tip.y() - uy * size;
    const double half = size * 0.48;
    out.append(QPointF(round2(tip.x()), round2(tip.y())));
    out.append(QPointF(round2(baseX - uy * half), round2(baseY + ux * half)));
    out.append(QPointF(round2(baseX + uy * half), round2(baseY - ux * half)));
    return out;
}

QVariantList pointsToList(const QVector<QPointF> &points, double offsetX, double offsetY,
                          bool rounded) {
    QVariantList out;
    out.reserve(points.size());
    for (const QPointF &p : points) {
        double x = p.x() + offsetX;
        double y = p.y() + offsetY;
        if (rounded) {
            x = round2(x);
            y = round2(y);
        }
        out.append(QVariantMap{{QStringLiteral("x"), x}, {QStringLiteral("y"), y}});
    }
    return out;
}

}  // namespace

QObject *MermaidLayout::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<MermaidLayout>();
}

MermaidLayout::MermaidLayout(QObject *parent) : QObject(parent) {}

QVariantMap MermaidLayout::layout(const QVariant &parsed, const QVariant &nodeSizes,
                                  const QVariant &labelSizes) const {
    const QVariantMap parsedMap = mapOf(parsed);
    const QVariantList nodes = listOf(parsedMap.value(QStringLiteral("nodes")));
    const QVariantList edges = listOf(parsedMap.value(QStringLiteral("edges")));
    const QVariantMap sizesMap = mapOf(nodeSizes);
    const QVariantList labelSizeList = listOf(labelSizes);
    const int count = static_cast<int>(nodes.size());
    if (count == 0)
        return QVariantMap{{QStringLiteral("width"), 0},
                           {QStringLiteral("height"), 0},
                           {QStringLiteral("nodes"), QVariantList{}},
                           {QStringLiteral("edges"), QVariantList{}}};

    QHash<QString, int> idToIndex;
    for (int i = 0; i < count; ++i) {
        const QVariantMap node = mapOf(nodes.at(i));
        idToIndex.insert(node.value(QStringLiteral("id")).toString(), i);
    }
    QVector<Size> sizes;
    sizes.reserve(count);
    for (int i = 0; i < count; ++i) {
        const QVariantMap node = mapOf(nodes.at(i));
        sizes.append(sizeForShape(node.value(QStringLiteral("shape")).toString(),
                                  sizesMap.value(node.value(QStringLiteral("id")).toString())));
    }
    QVector<EdgeInput> edgeList;
    for (qsizetype i = 0; i < edges.size(); ++i) {
        const QVariantMap edge = mapOf(edges.at(i));
        const auto fromIt = idToIndex.constFind(edge.value(QStringLiteral("from")).toString());
        const auto toIt = idToIndex.constFind(edge.value(QStringLiteral("to")).toString());
        if (fromIt == idToIndex.constEnd() || toIt == idToIndex.constEnd()) continue;
        const QVariant arrow = edge.value(QStringLiteral("arrowEnd"));
        const bool arrowEnd = arrow.metaType().id() != QMetaType::Bool || arrow.toBool();
        const QString style = edge.value(QStringLiteral("style")).toString();
        edgeList.append(EdgeInput{static_cast<int>(i), fromIt.value(), toIt.value(),
                                  edge.value(QStringLiteral("label")).toString(),
                                  style.isEmpty() ? QStringLiteral("solid") : style, arrowEnd,
                                  fromIt.value() == toIt.value()});
    }
    QVector<QVector<int>> outLinks(count);
    QVector<QVector<int>> inLinks(count);
    for (int li = 0; li < edgeList.size(); ++li) {
        const EdgeInput &link = edgeList.at(li);
        if (link.selfLoop) continue;
        outLinks[link.from].append(li);
        inLinks[link.to].append(li);
    }
    QVector<int> color(count, 0);
    QVector<bool> isBackEdge(edgeList.size(), false);
    struct Frame {
        int v = 0;
        int next = 0;
    };
    for (int start = 0; start < count; ++start) {
        if (color.at(start) != 0) continue;
        color[start] = 1;
        QVector<Frame> stack;
        stack.append(Frame{start, 0});
        while (!stack.isEmpty()) {
            Frame &frame = stack.last();
            const QVector<int> &links = outLinks.at(frame.v);
            if (frame.next < links.size()) {
                const EdgeInput &link = edgeList.at(links.at(frame.next));
                ++frame.next;
                if (link.selfLoop) continue;
                if (color.at(link.to) == 1) {
                    isBackEdge[links.at(frame.next - 1)] = true;
                } else if (color.at(link.to) == 0) {
                    color[link.to] = 1;
                    stack.append(Frame{link.to, 0});
                }
            } else {
                color[frame.v] = 2;
                stack.removeLast();
            }
        }
    }
    QVector<QVector<int>> dagOut(count);
    QVector<QVector<int>> dagIn(count);
    QVector<int> indegree(count, 0);
    for (int li = 0; li < edgeList.size(); ++li) {
        const EdgeInput &link = edgeList.at(li);
        if (link.selfLoop || isBackEdge.at(li)) continue;
        dagOut[link.from].append(link.to);
        dagIn[link.to].append(link.from);
        ++indegree[link.to];
    }
    QVector<int> layer(count, 0);
    QVector<int> queue;
    for (int i = 0; i < count; ++i)
        if (indegree.at(i) == 0) queue.append(i);
    int queueIndex = 0;
    while (queueIndex < queue.size()) {
        const int v = queue.at(queueIndex);
        ++queueIndex;
        for (int w : dagOut.at(v)) {
            layer[w] = std::max(layer[w], layer.at(v) + 1);
            --indegree[w];
            if (indegree.at(w) == 0) queue.append(w);
        }
    }
    const QString direction = parsedMap.value(QStringLiteral("direction")).toString();
    const QString dir = direction.isEmpty() ? QStringLiteral("TD") : direction;
    const bool vertical = dir != QLatin1String("LR") && dir != QLatin1String("RL");
    int maxLayer = 0;
    for (int value : layer) maxLayer = std::max(maxLayer, value);
    if (dir == QLatin1String("BT") || dir == QLatin1String("RL")) {
        for (int i = 0; i < count; ++i) layer[i] = maxLayer - layer.at(i);
    }
    QVector<QVector<int>> layers(maxLayer + 1);
    for (int i = 0; i < count; ++i) layers[layer.at(i)].append(i);
    QVector<int> position(count, 0);
    const auto refreshPositions = [&]() {
        for (int l = 0; l <= maxLayer; ++l) {
            const QVector<int> &list = layers[l];
            for (int i = 0; i < list.size(); ++i) position[list.at(i)] = i;
        }
    };
    const auto sortLayer = [&](int layerIndex, bool useIncoming) {
        QVector<int> &list = layers[layerIndex];
        if (list.size() < 2) return;
        struct Item {
            int v;
            double key;
            int order;
        };
        QVector<Item> items;
        for (int i = 0; i < list.size(); ++i) {
            const int v = list.at(i);
            const QVector<int> &links = useIncoming ? dagIn.at(v) : dagOut.at(v);
            double sum = 0;
            int neighbors = 0;
            for (int neighbor : links) {
                sum += position.at(neighbor);
                ++neighbors;
            }
            items.append(Item{v,
                              neighbors > 0 ? sum / static_cast<double>(neighbors)
                                            : static_cast<double>(position.at(v)),
                              i});
        }
        std::sort(items.begin(), items.end(), [](const Item &a, const Item &b) {
            if (a.key != b.key) return a.key < b.key;
            return a.order < b.order;
        });
        for (int i = 0; i < items.size(); ++i) list[i] = items.at(i).v;
    };
    refreshPositions();
    for (int iteration = 0; iteration < 4; ++iteration) {
        if (iteration % 2 == 0) {
            for (int l = 1; l <= maxLayer; ++l) {
                sortLayer(l, true);
                refreshPositions();
            }
        } else {
            for (int l = maxLayer - 1; l >= 0; --l) {
                sortLayer(l, false);
                refreshPositions();
            }
        }
    }
    QVector<Box> boxes(count);
    for (int i = 0; i < count; ++i) boxes[i] = Box{0, 0, sizes.at(i).w, sizes.at(i).h};
    QVector<double> rowTops;
    QVector<double> rowBottoms;
    QVector<double> colLefts;
    QVector<double> colRights;
    double naturalWidth = 0;
    double naturalHeight = 0;
    if (vertical) {
        QVector<double> rowHeights;
        QVector<double> rowWidths;
        double maxRowWidth = 0;
        for (int l = 0; l <= maxLayer; ++l) {
            double width = 0;
            double height = 0;
            for (int v : layers.at(l)) {
                width += sizes.at(v).w;
                height = std::max(height, sizes.at(v).h);
            }
            if (layers.at(l).size() > 1)
                width += kNodeGap * static_cast<double>(layers.at(l).size() - 1);
            rowHeights.append(height);
            rowWidths.append(width);
            maxRowWidth = std::max(maxRowWidth, width);
        }
        double y = 0;
        for (int l = 0; l <= maxLayer; ++l) {
            rowTops.append(y);
            rowBottoms.append(y + rowHeights.at(l));
            double x = (maxRowWidth - rowWidths.at(l)) / 2.0;
            for (int v : layers.at(l)) {
                boxes[v].x = jsRound(x);
                boxes[v].y = jsRound(y + (rowHeights.at(l) - sizes.at(v).h) / 2.0);
                x += sizes.at(v).w + kNodeGap;
            }
            y += rowHeights.at(l) + kLayerGap;
        }
        naturalWidth = maxRowWidth;
        naturalHeight = y - kLayerGap;
    } else {
        QVector<double> colWidths;
        QVector<double> colHeights;
        double maxColHeight = 0;
        for (int l = 0; l <= maxLayer; ++l) {
            double width = 0;
            double height = 0;
            for (int v : layers.at(l)) {
                height += sizes.at(v).h;
                width = std::max(width, sizes.at(v).w);
            }
            if (layers.at(l).size() > 1)
                height += kNodeGap * static_cast<double>(layers.at(l).size() - 1);
            colWidths.append(width);
            colHeights.append(height);
            maxColHeight = std::max(maxColHeight, height);
        }
        double x = 0;
        for (int l = 0; l <= maxLayer; ++l) {
            colLefts.append(x);
            colRights.append(x + colWidths.at(l));
            double y = (maxColHeight - colHeights.at(l)) / 2.0;
            for (int v : layers.at(l)) {
                boxes[v].x = jsRound(x + (colWidths.at(l) - sizes.at(v).w) / 2.0);
                boxes[v].y = jsRound(y);
                y += sizes.at(v).h + kNodeGap;
            }
            x += colWidths.at(l) + kLayerGap;
        }
        naturalWidth = x - kLayerGap;
        naturalHeight = maxColHeight;
    }
    (void)naturalWidth;
    (void)naturalHeight;
    double maxRight = 0;
    double maxBottom = 0;
    for (int i = 0; i < count; ++i) {
        maxRight = std::max(maxRight, boxes.at(i).x + boxes.at(i).w);
        maxBottom = std::max(maxBottom, boxes.at(i).y + boxes.at(i).h);
    }
    QVector<Route> routes;
    int gutterLane = 0;
    int loopLane = 0;
    int sameLayerLane = 0;
    const auto routeSelfLoop = [&](const Box &box) {
        const double x1 = box.x + box.w;
        const double y1 = box.y + box.h * 0.34;
        const double y2 = box.y + box.h * 0.72;
        const double outX = x1 + 26.0 + loopLane * 12.0;
        ++loopLane;
        return QVector<QPointF>{{x1, y1}, {outX, y1}, {outX, y2}, {x1, y2}};
    };
    const auto routeLink = [&](const EdgeInput &link, bool isBack) -> QVector<QPointF> {
        const Box &a = boxes.at(link.from);
        const Box &b = boxes.at(link.to);
        const int la = layer.at(link.from);
        const int lb = layer.at(link.to);
        if (link.selfLoop) return routeSelfLoop(a);
        if (vertical) {
            if (std::abs(lb - la) == 1 && !isBack) {
                const bool edgeGoesDown = b.y > a.y;
                const double sx = a.x + a.w / 2.0;
                const double tx = b.x + b.w / 2.0;
                const double startY = edgeGoesDown ? a.y + a.h : a.y;
                const double endY = edgeGoesDown ? b.y : b.y + b.h;
                const double midY = (startY + endY) / 2.0;
                if (std::abs(sx - tx) < 0.75) return {{sx, startY}, {sx, endY}};
                return {{sx, startY}, {sx, midY}, {tx, midY}, {tx, endY}};
            }
            const bool goingDown = lb > la;
            const double sx = a.x + a.w * 0.72;
            const double tx = b.x + b.w * 0.72;
            if (lb == la) {
                const double gapY = rowBottoms.at(la) + kLayerGap / 2.0 + sameLayerLane * 10.0;
                ++sameLayerLane;
                return {{sx, a.y + a.h}, {sx, gapY}, {tx, gapY}, {tx, b.y + b.h}};
            }
            const double gutterX = maxRight + 30.0 + gutterLane * 14.0;
            ++gutterLane;
            const double sourceGapY = rowBottoms.at(la) + kLayerGap / 2.0;
            if (goingDown) {
                const double targetGapY = rowTops.at(lb) - kLayerGap / 2.0;
                return {{sx, a.y + a.h},       {sx, sourceGapY}, {gutterX, sourceGapY},
                        {gutterX, targetGapY}, {tx, targetGapY}, {tx, b.y}};
            }
            const double targetGapY = rowBottoms.at(lb) + kLayerGap / 2.0;
            return {{sx, a.y + a.h},       {sx, sourceGapY}, {gutterX, sourceGapY},
                    {gutterX, targetGapY}, {tx, targetGapY}, {tx, b.y + b.h}};
        }
        if (std::abs(lb - la) == 1 && !isBack) {
            const bool edgeGoesRight = b.x > a.x;
            const double sy = a.y + a.h / 2.0;
            const double ty = b.y + b.h / 2.0;
            const double startX = edgeGoesRight ? a.x + a.w : a.x;
            const double endX = edgeGoesRight ? b.x : b.x + b.w;
            const double midX = (startX + endX) / 2.0;
            if (std::abs(sy - ty) < 0.75) return {{startX, sy}, {endX, sy}};
            return {{startX, sy}, {midX, sy}, {midX, ty}, {endX, ty}};
        }
        const bool goingRight = lb > la;
        if (lb == la) {
            const double gapX = colRights.at(la) + kLayerGap / 2.0 + sameLayerLane * 10.0;
            ++sameLayerLane;
            const double sy = a.y + a.h / 2.0;
            const double ty = b.y + b.h / 2.0;
            return {{a.x + a.w, sy}, {gapX, sy}, {gapX, ty}, {b.x + b.w, ty}};
        }
        const double gutterY = maxBottom + 30.0 + gutterLane * 14.0;
        ++gutterLane;
        const double sy = a.y + a.h / 2.0;
        const double ty = b.y + b.h * 0.72;
        if (goingRight) {
            const double sourceGapX = colRights.at(la) + kLayerGap / 2.0;
            const double targetGapX = colLefts.at(lb) - kLayerGap / 2.0;
            return {{a.x + a.w, sy},       {sourceGapX, sy}, {sourceGapX, gutterY},
                    {targetGapX, gutterY}, {targetGapX, ty}, {b.x, ty}};
        }
        const double sourceGapX = colLefts.at(la) - kLayerGap / 2.0;
        const double targetGapX = colRights.at(lb) + kLayerGap / 2.0;
        return {{a.x, sy},        {sourceGapX, sy}, {sourceGapX, gutterY}, {targetGapX, gutterY},
                {targetGapX, ty}, {b.x + b.w, ty}};
    };
    for (int li = 0; li < edgeList.size(); ++li) {
        const EdgeInput &link = edgeList.at(li);
        Route route;
        route.link = link;
        route.points = routeLink(link, isBackEdge.at(li));
        route.arrowPoints =
            link.arrowEnd ? arrowTriangle(route.points, kArrowSize) : QVector<QPointF>{};
        route.label = link.label;
        routes.append(route);
    }
    QVector<Box> placedLabelRects;
    const auto overlapsNode = [&](const Box &rect) {
        return std::ranges::any_of(boxes, [&rect](const Box &box) {
            return rect.x < box.x + box.w + 3 && rect.x + rect.w > box.x - 3 &&
                   rect.y < box.y + box.h + 3 && rect.y + rect.h > box.y - 3;
        });
    };
    const auto overlapsLabel = [&](const Box &rect) {
        return std::ranges::any_of(placedLabelRects, [&rect](const Box &other) {
            return rect.x < other.x + other.w + 4 && rect.x + rect.w > other.x - 4 &&
                   rect.y < other.y + other.h + 4 && rect.y + rect.h > other.y - 4;
        });
    };
    static const double kFractions[] = {0.5, 0.36, 0.64, 0.22, 0.78, 0.1, 0.9};
    for (Route &route : routes) {
        if (route.label.isEmpty()) continue;
        const qsizetype ei = route.link.edgeIndex;
        double measuredW = static_cast<double>(route.label.size()) * 9.0;
        double measuredH = 16.0;
        if (ei >= 0 && ei < labelSizeList.size()) {
            const QVariantMap measured = mapOf(labelSizeList.at(ei));
            measuredW = measured.value(QStringLiteral("w")).toDouble();
            measuredH = measured.value(QStringLiteral("h")).toDouble();
        }
        const double width = std::max(18.0, std::ceil(measuredW) + 10.0);
        const double height = std::max(18.0, std::ceil(measuredH) + 4.0);
        route.labelWidth = width;
        route.labelHeight = height;
        bool chosen = false;
        for (double fraction : kFractions) {
            const QPointF point = pointAtFraction(route.points, fraction);
            const Box rect{point.x() - width / 2.0, point.y() - height / 2.0, width, height};
            if (!overlapsNode(rect) && !overlapsLabel(rect)) {
                route.labelRect = rect;
                route.hasLabelRect = true;
                chosen = true;
                break;
            }
        }
        if (!chosen) {
            const QPointF point = pointAtFraction(route.points, 0.5);
            route.labelRect = Box{point.x() - width / 2.0, point.y() - height / 2.0, width, height};
            route.hasLabelRect = true;
        }
        placedLabelRects.append(route.labelRect);
    }
    double minX = std::numeric_limits<double>::infinity();
    double minY = std::numeric_limits<double>::infinity();
    double maxX = -std::numeric_limits<double>::infinity();
    double maxY = -std::numeric_limits<double>::infinity();
    const auto expand = [&](double x, double y) {
        minX = std::min(minX, x);
        minY = std::min(minY, y);
        maxX = std::max(maxX, x);
        maxY = std::max(maxY, y);
    };
    for (const Box &box : boxes) {
        expand(box.x, box.y);
        expand(box.x + box.w, box.y + box.h);
    }
    for (const Route &route : routes) {
        for (const QPointF &p : route.points) expand(p.x(), p.y());
        for (const QPointF &p : route.arrowPoints) expand(p.x(), p.y());
        if (route.hasLabelRect) {
            expand(route.labelRect.x, route.labelRect.y);
            expand(route.labelRect.x + route.labelRect.w, route.labelRect.y + route.labelRect.h);
        }
    }
    const double offsetX = kDiagramMargin - minX;
    const double offsetY = kDiagramMargin - minY;
    const double width = std::ceil(maxX - minX + kDiagramMargin * 2.0);
    const double height = std::ceil(maxY - minY + kDiagramMargin * 2.0);
    QVariantList outputNodes;
    for (int i = 0; i < count; ++i) {
        const QVariantMap node = mapOf(nodes.at(i));
        const Box &box = boxes.at(i);
        outputNodes.append(QVariantMap{
            {QStringLiteral("id"), node.value(QStringLiteral("id"))},
            {QStringLiteral("label"), node.value(QStringLiteral("label"))},
            {QStringLiteral("shape"), node.value(QStringLiteral("shape"))},
            {QStringLiteral("x"), box.x + offsetX},
            {QStringLiteral("y"), box.y + offsetY},
            {QStringLiteral("w"), box.w},
            {QStringLiteral("h"), box.h},
        });
    }
    QVariantList outputEdges;
    for (const Route &route : routes) {
        const bool hasLabel = route.hasLabelRect;
        outputEdges.append(QVariantMap{
            {QStringLiteral("points"), pointsToList(route.points, offsetX, offsetY, true)},
            {QStringLiteral("arrowPoints"),
             pointsToList(route.arrowPoints, offsetX, offsetY, true)},
            {QStringLiteral("label"), route.label},
            {QStringLiteral("labelX"),
             hasLabel ? round2(route.labelRect.x + offsetX + route.labelRect.w / 2.0) : 0.0},
            {QStringLiteral("labelY"),
             hasLabel ? round2(route.labelRect.y + offsetY + route.labelRect.h / 2.0) : 0.0},
            {QStringLiteral("labelW"), hasLabel ? route.labelRect.w : 0.0},
            {QStringLiteral("labelH"), hasLabel ? route.labelRect.h : 0.0},
            {QStringLiteral("style"), route.link.style},
        });
    }
    return QVariantMap{{QStringLiteral("width"), width},
                       {QStringLiteral("height"), height},
                       {QStringLiteral("nodes"), outputNodes},
                       {QStringLiteral("edges"), outputEdges}};
}
