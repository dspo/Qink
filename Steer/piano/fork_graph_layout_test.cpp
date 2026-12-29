// ForkGraphLayout 纯逻辑单测（四期分叉 graph）：projectNodes 的节点投影与
// layoutWithSize 的树布局。纯控制台（Qt6::Core + Qml）；仿 queue_reorder_logic_test。
#include <QCoreApplication>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <cmath>
#include <iostream>

#include "ForkGraphLayout.h"

namespace {

int gFailures = 0;

void check(const char *name, bool ok) {
    if (!ok) {
        ++gFailures;
        std::cerr << "FAIL " << name << "\n";
    }
}

QVariantMap node(double id, const QString &parentKind = QString()) {
    QVariantMap n{{QStringLiteral("id"), id},
                  {QStringLiteral("title"), QStringLiteral("t")},
                  {QStringLiteral("busy"), false},
                  {QStringLiteral("cwd"), QStringLiteral("/w")}};
    if (parentKind == QLatin1String("fork"))
        n.insert(QStringLiteral("forkOrigin"),
                 QVariantMap{{QStringLiteral("reason"), QStringLiteral("retry")}});
    if (parentKind == QLatin1String("child")) n.insert(QStringLiteral("child"), true);
    return n;
}

QVariantMap edge(double from, double to, const QString &kind = QStringLiteral("fork")) {
    return QVariantMap{
        {QStringLiteral("from"), from}, {QStringLiteral("to"), to}, {QStringLiteral("kind"), kind}};
}

QVariantMap rowOf(const QVariantList &rows, const QString &id) {
    for (const QVariant &v : rows)
        if (v.toMap().value(QStringLiteral("id")).toString() == id) return v.toMap();
    return {};
}

bool near(qreal a, qreal b) { return std::fabs(a - b) < 0.01; }

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    Q_UNUSED(app)
    ForkGraphLayout logic;

    // projectNodes：id 字符串化、parentId 取边、kind / reason
    {
        const QVariantMap graph{
            {QStringLiteral("nodes"), QVariantList{node(1), node(2, "fork"), node(3, "child")}},
            {QStringLiteral("edges"), QVariantList{edge(1, 2), edge(1, 3, "subagent")}},
        };
        const QVariantList nodes = logic.projectNodes(graph);
        check("project.count", nodes.size() == 3);
        check("project.root",
              rowOf(nodes, "1").value(QStringLiteral("kind")).toString() == "root" &&
                  rowOf(nodes, "1").value(QStringLiteral("parentId")).toString().isEmpty());
        check("project.fork",
              rowOf(nodes, "2").value(QStringLiteral("kind")).toString() == "fork" &&
                  rowOf(nodes, "2").value(QStringLiteral("reason")).toString() == "retry" &&
                  rowOf(nodes, "2").value(QStringLiteral("parentId")).toString() == "1");
        check("project.subagent",
              rowOf(nodes, "3").value(QStringLiteral("kind")).toString() == "subagent");
    }

    // layout：单链 root→a→b 竖向；root 两个子节点横排、root 居中
    {
        const QVariantList nodes{
            QVariantMap{{QStringLiteral("id"), "1"}, {QStringLiteral("kind"), "root"}},
            QVariantMap{{QStringLiteral("id"), "2"},
                        {QStringLiteral("parentId"), "1"},
                        {QStringLiteral("kind"), "fork"},
                        {QStringLiteral("reason"), "retry"}},
            QVariantMap{{QStringLiteral("id"), "3"},
                        {QStringLiteral("parentId"), "1"},
                        {QStringLiteral("kind"), "fork"},
                        {QStringLiteral("reason"), "edit"}},
        };
        const QVariantMap l = logic.layoutWithSize(nodes);
        const QVariantList rows = l.value(QStringLiteral("rows")).toList();
        check("layout.rows_sorted",
              rows.size() == 3 && rowOf(rows, "1").value(QStringLiteral("depth")).toInt() == 0);
        const qreal x2 = rowOf(rows, "2").value(QStringLiteral("x")).toDouble();
        const qreal x3 = rowOf(rows, "3").value(QStringLiteral("x")).toDouble();
        const qreal x1 = rowOf(rows, "1").value(QStringLiteral("x")).toDouble();
        check("layout.children_side_by_side",
              x2 < x3 && near(x3 - x2, ForkGraphLayout::cardWidth() + ForkGraphLayout::gapX()));
        check("layout.root_centered", near(x1, x2 + (x3 - x2) / 2));
        check("layout.badge",
              rowOf(rows, "2").value(QStringLiteral("badge")).toString() == "retry" &&
                  rowOf(rows, "1").value(QStringLiteral("badge")).toString() == "root");
        check("layout.size", near(l.value(QStringLiteral("width")).toDouble(),
                                  2 * ForkGraphLayout::cardWidth() + ForkGraphLayout::gapX()) &&
                                 near(l.value(QStringLiteral("height")).toDouble(),
                                      2 * ForkGraphLayout::cardHeight() + ForkGraphLayout::gapY()));
        const QVariantList edges = l.value(QStringLiteral("edges")).toList();
        check("layout.edges", edges.size() == 2 &&
                                  near(edges.first().toMap().value(QStringLiteral("y1")).toDouble(),
                                       ForkGraphLayout::cardHeight()));
    }

    // 多根横排；断链（parentId 不在集合）按独立根
    {
        const QVariantMap n10{{QStringLiteral("id"), QStringLiteral("10")},
                              {QStringLiteral("kind"), QStringLiteral("root")}};
        const QVariantMap n20{{QStringLiteral("id"), QStringLiteral("20")},
                              {QStringLiteral("parentId"), QStringLiteral("10")},
                              {QStringLiteral("kind"), QStringLiteral("fork")}};
        const QVariantMap n30{{QStringLiteral("id"), QStringLiteral("30")},
                              {QStringLiteral("parentId"), QStringLiteral("999")},
                              {QStringLiteral("kind"), QStringLiteral("fork")}};
        const QVariantList nodes{n10, n20, n30};
        const QVariantList rows =
            logic.layoutWithSize(nodes).value(QStringLiteral("rows")).toList();
        const qreal x10 = rowOf(rows, "10").value(QStringLiteral("x")).toDouble();
        const qreal x20 = rowOf(rows, "20").value(QStringLiteral("x")).toDouble();
        const qreal x30 = rowOf(rows, "30").value(QStringLiteral("x")).toDouble();
        check("layout.multi_root", x30 > x20 && x10 == x20);
        check("layout.broken_link_is_root",
              rowOf(rows, "30").value(QStringLiteral("depth")).toInt() == 0);
    }

    if (gFailures > 0) {
        std::cerr << "fork_graph_layout failed: " << gFailures << "\n";
        return 1;
    }
    std::cout << "fork_graph_layout PASS\n";
    return 0;
}
