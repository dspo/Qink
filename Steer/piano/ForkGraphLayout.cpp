#include "ForkGraphLayout.h"

#include <QHash>
#include <QStringList>
#include <algorithm>
#include <functional>

#include "boundary/qt_ownership.h"
#include "piano/PianoDiff.h"

namespace {

struct Placed {
    QString id;
    qreal x = 0;
    qreal y = 0;
    int depth = 0;
    QString badge;
};

// 节点行的类型徽标：fork 的 reason（fork / retry / edit）或 child（子代理）；根为 root
QString badgeOf(const QVariantMap &node) {
    const QString kind = node.value(QStringLiteral("kind")).toString();
    if (kind == QLatin1String("subagent")) return QStringLiteral("subagent");
    if (kind == QLatin1String("fork")) {
        const QString reason = node.value(QStringLiteral("reason")).toString();
        return reason.isEmpty() ? QStringLiteral("fork") : reason;
    }
    return QStringLiteral("root");
}

}  // namespace

QObject *ForkGraphLayout::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<ForkGraphLayout>();
}

ForkGraphLayout::ForkGraphLayout(QObject *parent) : QObject(parent) {}

QVariantList ForkGraphLayout::projectNodes(const QVariantMap &graph) const {
    // 边索引：to → from（节点按 edges 建父子关系；一条 to 只认一条入边）
    QHash<QString, QString> parentOf;
    const QVariantList edges = graph.value(QStringLiteral("edges")).toList();
    for (const QVariant &v : edges) {
        const QVariantMap e = v.toMap();
        // 线上数值 id → 十进制串（与 PianoConversationListModel / forked 同口径）
        const QString to = steer::piano::pianoIdToString(e.value(QStringLiteral("to")).toDouble());
        const QString from =
            steer::piano::pianoIdToString(e.value(QStringLiteral("from")).toDouble());
        if (to.isEmpty() || from.isEmpty()) continue;
        parentOf.insert(to, from);
    }
    QVariantList out;
    const QVariantList nodes = graph.value(QStringLiteral("nodes")).toList();
    for (const QVariant &v : nodes) {
        const QVariantMap n = v.toMap();
        const QString id = steer::piano::pianoIdToString(n.value(QStringLiteral("id")).toDouble());
        const QVariantMap forkOrigin = n.value(QStringLiteral("forkOrigin")).toMap();
        const bool child = n.value(QStringLiteral("child")).toBool();
        const QString kind = child                   ? QStringLiteral("subagent")
                             : !forkOrigin.isEmpty() ? QStringLiteral("fork")
                                                     : QStringLiteral("root");
        out.append(QVariantMap{
            {QStringLiteral("id"), id},
            {QStringLiteral("parentId"), parentOf.value(id)},
            {QStringLiteral("kind"), kind},
            {QStringLiteral("reason"), forkOrigin.value(QStringLiteral("reason")).toString()},
            {QStringLiteral("busy"), n.value(QStringLiteral("busy")).toBool()},
            {QStringLiteral("title"), n.value(QStringLiteral("title")).toString()},
            {QStringLiteral("key"), n.value(QStringLiteral("key")).toString()},
            {QStringLiteral("cwd"), n.value(QStringLiteral("cwd")).toString()},
        });
    }
    return out;
}

QVariantList ForkGraphLayout::layout(const QVariantList &nodes) const {
    return layoutWithSize(nodes).value(QStringLiteral("rows")).toList();
}

QVariantMap ForkGraphLayout::layoutWithSize(const QVariantList &nodes) const {
    QVariantList rows;
    const qreal stepX = cardWidth() + gapX();
    const qreal stepY = cardHeight() + gapY();
    // 索引：id → 节点、id → 子节点（按出现序）
    QHash<QString, QVariantMap> byId;
    QHash<QString, QStringList> children;
    QStringList order;
    for (const QVariant &v : nodes) {
        const QVariantMap node = v.toMap();
        const QString id = node.value(QStringLiteral("id")).toString();
        if (id.isEmpty() || byId.contains(id)) continue;
        byId.insert(id, node);
        order.append(id);
        const QString parent = node.value(QStringLiteral("parentId")).toString();
        if (!parent.isEmpty()) children[parent].append(id);
    }
    // 根 = 无 parentId（或 parentId 不在集合内：断链按独立根摆，graph 不因此散架）
    QStringList roots;
    for (const QString &id : order) {
        const QString parent = byId.value(id).value(QStringLiteral("parentId")).toString();
        if (parent.isEmpty() || !byId.contains(parent)) roots.append(id);
    }
    // 子树宽度（叶子 = 1 个卡位；内部节点 = max(自身, 子树宽之和)）
    QHash<QString, int> widthCache;
    const std::function<int(const QString &)> subtreeWidth = [&](const QString &id) -> int {
        if (widthCache.contains(id)) return widthCache.value(id);
        int childSum = 0;
        for (const QString &c : children.value(id)) childSum += subtreeWidth(c);
        const int w = std::max(1, childSum);
        widthCache.insert(id, w);
        return w;
    };
    // 子树内所有节点（含自身）的 x 偏移 = 子树左缘 + (子树宽 - 自身宽) / 2
    QHash<QString, Placed> placed;
    const std::function<void(const QString &, qreal, int)> place = [&](const QString &id, qreal x,
                                                                       int depth) {
        const int w = subtreeWidth(id);
        placed.insert(id,
                      {id, x + (w - 1) * stepX / 2, depth * stepY, depth, badgeOf(byId.value(id))});
        qreal cx = x;
        for (const QString &c : children.value(id)) {
            place(c, cx, depth + 1);
            cx += subtreeWidth(c) * stepX;
        }
    };
    qreal rootX = 0;
    for (const QString &root : roots) {
        place(root, rootX, 0);
        rootX += subtreeWidth(root) * stepX;
    }
    int maxDepth = 0;
    int totalWidthUnits = 0;
    for (const QString &root : roots) totalWidthUnits += subtreeWidth(root);
    for (const auto &p : placed) {
        rows.append(QVariantMap{{QStringLiteral("id"), p.id},
                                {QStringLiteral("x"), p.x},
                                {QStringLiteral("y"), p.y},
                                {QStringLiteral("depth"), p.depth},
                                {QStringLiteral("badge"), p.badge}});
        maxDepth = std::max(maxDepth, p.depth);
    }
    // 按 id 升序（数值串按数值比较，与 sidecar 的 nodes 顺序一致）
    std::sort(rows.begin(), rows.end(), [](const QVariant &a, const QVariant &b) {
        return a.toMap().value(QStringLiteral("id")).toString().toLongLong() <
               b.toMap().value(QStringLiteral("id")).toString().toLongLong();
    });
    const qreal width = totalWidthUnits * stepX - gapX();
    const qreal height = (maxDepth + 1) * stepY - gapY();
    // 连线几何：from 卡片底中 → to 卡片顶中（三段折线的四个端点；QML 只画不算）
    QVariantList edgeRows;
    for (const QVariant &v : nodes) {
        const QVariantMap n = v.toMap();
        const QString parent = n.value(QStringLiteral("parentId")).toString();
        if (parent.isEmpty() || !placed.contains(parent)) continue;
        const Placed &from = placed.value(parent);
        const Placed &to = placed.value(n.value(QStringLiteral("id")).toString());
        const qreal cx = cardWidth() / 2;
        const qreal midY = from.y + cardHeight() + gapY() / 2;
        edgeRows.append(QVariantMap{
            {QStringLiteral("kind"), n.value(QStringLiteral("kind"))},
            {QStringLiteral("x1"), from.x + cx},
            {QStringLiteral("y1"), from.y + cardHeight()},
            {QStringLiteral("x2"), from.x + cx},
            {QStringLiteral("y2"), midY},
            {QStringLiteral("x3"), to.x + cx},
            {QStringLiteral("y3"), midY},
            {QStringLiteral("x4"), to.x + cx},
            {QStringLiteral("y4"), to.y},
        });
    }
    return QVariantMap{{QStringLiteral("rows"), rows},
                       {QStringLiteral("edges"), edgeRows},
                       {QStringLiteral("width"), std::max(0.0, width)},
                       {QStringLiteral("height"), std::max(0.0, height)}};
}
