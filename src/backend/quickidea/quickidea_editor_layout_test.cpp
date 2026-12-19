// quickidea_editor_layout_test：QuickIdeaEditorLayout 递归 split/tab/ratio/
// close/序列化往返 headless 回归。
#include <QCoreApplication>
#include <QJsonDocument>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "QuickIdeaEditorLayout.h"

namespace {

int s_failures = 0;

void check(bool ok, const QString &what) {
    if (ok) {
        qInfo().noquote() << "PASS" << what;
    } else {
        qWarning().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

QVariantMap paneById(const QVariantList &panes, const QString &paneId) {
    for (const QVariant &value : panes) {
        const QVariantMap pane = value.toMap();
        if (pane.value(QStringLiteral("paneId")).toString() == paneId) return pane;
    }
    return {};
}

QVariantMap rectById(const QVariantList &rects, const QString &paneId) {
    for (const QVariant &value : rects) {
        const QVariantMap rect = value.toMap();
        if (rect.value(QStringLiteral("paneId")).toString() == paneId) return rect;
    }
    return {};
}

QStringList tabsOf(const QVariantList &panes, const QString &paneId) {
    return paneById(panes, paneId).value(QStringLiteral("tabs")).toStringList();
}

void fillTabs(QuickIdeaEditorLayout &layout, const QStringList &tabs) {
    for (const QString &tab : tabs) layout.openDoc(tab);
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);

    // 初始：单空 pane（正式实现不播种 mock 文档）
    QuickIdeaEditorLayout layout;
    check(layout.panes().size() == 1 && layout.activePaneId() == QStringLiteral("pane-1") &&
              layout.activeDocId().isEmpty() &&
              tabsOf(layout.panes(), QStringLiteral("pane-1")).isEmpty(),
          QStringLiteral("初始：单空 pane，activeDoc 为空"));
    check(layout.splits().isEmpty(), QStringLiteral("初始：无 split"));

    const QStringList docs = {QStringLiteral("workbench"), QStringLiteral("sheet"),
                              QStringLiteral("explorer"),  QStringLiteral("manifest"),
                              QStringLiteral("readme"),    QStringLiteral("icon")};
    for (const QString &doc : docs) layout.openDoc(doc);
    check(tabsOf(layout.panes(), QStringLiteral("pane-1")) == docs &&
              layout.activeDocId() == QStringLiteral("icon"),
          QStringLiteral("openDoc 顺序追加并激活"));

    // 右侧拆分
    check(layout.dropOnEdge(QStringLiteral("sheet"), QStringLiteral("pane-1"),
                            QStringLiteral("pane-1"), QStringLiteral("right")),
          QStringLiteral("dropOnEdge(right) 成功"));
    QVariantList panes = layout.panes();
    QVariantList splits = layout.splits();
    const QString splitId = splits.value(0).toMap().value(QStringLiteral("splitId")).toString();
    check(panes.size() == 2 && splits.size() == 1 &&
              layout.activePaneId() == QStringLiteral("pane-2") &&
              layout.activeDocId() == QStringLiteral("sheet") &&
              tabsOf(panes, QStringLiteral("pane-2")) == QStringList{QStringLiteral("sheet")} &&
              !tabsOf(panes, QStringLiteral("pane-1")).contains(QStringLiteral("sheet")),
          QStringLiteral("右侧拆分：新 pane 只含被拖 tab，原 pane 保留其余"));
    check(splits.value(0).toMap().value(QStringLiteral("orientation")).toString() ==
                  QStringLiteral("h") &&
              splits.value(0).toMap().value(QStringLiteral("ratio")).toDouble() == 0.5,
          QStringLiteral("右侧拆分：h split ratio=0.5"));

    // ratio clamp / reset
    check(layout.setSplitRatio(splitId, 0.3), QStringLiteral("setSplitRatio(0.3) 成功"));
    QVariantMap left = rectById(layout.paneRects(), QStringLiteral("pane-1"));
    QVariantMap right = rectById(layout.paneRects(), QStringLiteral("pane-2"));
    check(qAbs(left.value(QStringLiteral("w")).toDouble() - 0.3) < 0.0001 &&
              qAbs(right.value(QStringLiteral("w")).toDouble() - 0.7) < 0.0001,
          QStringLiteral("ratio 更新 paneRects 几何"));
    check(layout.setSplitRatio(splitId, 0.01) &&
              qAbs(layout.splits().value(0).toMap().value(QStringLiteral("ratio")).toDouble() -
                   0.08) < 0.0001,
          QStringLiteral("ratio clamp 下限 0.08"));
    check(layout.setSplitRatio(splitId, 0.99) &&
              qAbs(layout.splits().value(0).toMap().value(QStringLiteral("ratio")).toDouble() -
                   0.92) < 0.0001,
          QStringLiteral("ratio clamp 上限 0.92"));
    check(layout.resetSplit(splitId) &&
              qAbs(layout.splits().value(0).toMap().value(QStringLiteral("ratio")).toDouble() -
                   0.5) < 0.0001,
          QStringLiteral("resetSplit 复位 0.5"));

    // duplicateOnEdge：同文档多 pane 共享入口
    check(layout.duplicateOnEdge(QStringLiteral("sheet"), QStringLiteral("pane-2"),
                                 QStringLiteral("bottom")),
          QStringLiteral("duplicateOnEdge 复制到新 pane 成功"));
    const QString duplicatedPane = layout.activePaneId();
    check(layout.panes().size() == 3 && layout.splits().size() == 2 && !duplicatedPane.isEmpty() &&
              duplicatedPane != QStringLiteral("pane-2") &&
              layout.containsDoc(QStringLiteral("sheet")) &&
              layout.paneActiveDoc(duplicatedPane) == QStringLiteral("sheet") &&
              tabsOf(layout.panes(), QStringLiteral("pane-2")) ==
                  QStringList{QStringLiteral("sheet")},
          QStringLiteral("duplicateOnEdge：原 pane 保留文档且新 pane 共享同一 docId"));

    // 同 pane 中心无操作、tab 条重排
    {
        QuickIdeaEditorLayout small;
        fillTabs(small, {QStringLiteral("a"), QStringLiteral("b"), QStringLiteral("c")});
        check(!small.dropOnPane(QStringLiteral("b"), QStringLiteral("pane-1"),
                                QStringLiteral("pane-1"), -1) &&
                  small.activeDocId() == QStringLiteral("c"),
              QStringLiteral("同 pane 中心落点（insertIndex=-1）无操作"));
        check(small.reorderTab(QStringLiteral("a"), QStringLiteral("pane-1"), 3) &&
                  tabsOf(small.panes(), QStringLiteral("pane-1")) ==
                      QStringList({QStringLiteral("b"), QStringLiteral("c"), QStringLiteral("a")}),
              QStringLiteral("reorderTab 同 pane 排序"));
        QuickIdeaEditorLayout single;
        fillTabs(single, {QStringLiteral("only")});
        check(!single.dropOnEdge(QStringLiteral("only"), QStringLiteral("pane-1"),
                                 QStringLiteral("pane-1"), QStringLiteral("right")) &&
                  single.panes().size() == 1 && single.splits().isEmpty(),
              QStringLiteral("唯一 tab 拖到自身边缘：无操作"));
    }

    // 跨 pane 并入与折叠
    check(layout.dropOnPane(QStringLiteral("sheet"), duplicatedPane, QStringLiteral("pane-1"), 0),
          QStringLiteral("dropOnPane 跨 pane 并入成功"));
    panes = layout.panes();
    check(panes.size() == 2 && layout.containsDoc(QStringLiteral("sheet")) &&
              layout.paneOfDoc(QStringLiteral("sheet")) == QStringLiteral("pane-1") &&
              tabsOf(panes, QStringLiteral("pane-1")).first() == QStringLiteral("sheet") &&
              layout.activeDocId() == QStringLiteral("sheet"),
          QStringLiteral("跨 pane 并入后源空 pane 折叠、目标激活"));

    // 其余方向与四向拆分
    {
        QuickIdeaEditorLayout edge;
        fillTabs(edge, {QStringLiteral("x"), QStringLiteral("y")});
        check(edge.dropOnEdge(QStringLiteral("x"), QStringLiteral("pane-1"),
                              QStringLiteral("pane-1"), QStringLiteral("left")),
              QStringLiteral("dropOnEdge(left) 成功"));
        check(edge.panes().value(0).toMap().value(QStringLiteral("tabs")).toStringList().first() ==
                      QStringLiteral("x") &&
                  edge.splits().value(0).toMap().value(QStringLiteral("orientation")).toString() ==
                      QStringLiteral("h"),
              QStringLiteral("左侧拆分：新 pane 位于左侧"));
        QuickIdeaEditorLayout bottom;
        fillTabs(bottom, {QStringLiteral("x"), QStringLiteral("y")});
        check(bottom.dropOnEdge(QStringLiteral("y"), QStringLiteral("pane-1"),
                                QStringLiteral("pane-1"), QStringLiteral("bottom")),
              QStringLiteral("dropOnEdge(bottom) 成功"));
        check(bottom.splits().value(0).toMap().value(QStringLiteral("orientation")).toString() ==
                      QStringLiteral("v") &&
                  bottom.panes()
                          .last()
                          .toMap()
                          .value(QStringLiteral("tabs"))
                          .toStringList()
                          .first() == QStringLiteral("y"),
              QStringLiteral("底部拆分：v split 新 pane 在下"));
        QuickIdeaEditorLayout top;
        fillTabs(top, {QStringLiteral("x"), QStringLiteral("y")});
        check(top.dropOnEdge(QStringLiteral("y"), QStringLiteral("pane-1"),
                             QStringLiteral("pane-1"), QStringLiteral("top")),
              QStringLiteral("dropOnEdge(top) 成功"));
        check(top.panes().first().toMap().value(QStringLiteral("tabs")).toStringList().first() ==
                      QStringLiteral("y") &&
                  top.splits().value(0).toMap().value(QStringLiteral("orientation")).toString() ==
                      QStringLiteral("v"),
              QStringLiteral("顶部拆分：新 pane 在上"));
    }

    // close 语义
    {
        QuickIdeaEditorLayout closing;
        fillTabs(closing, {QStringLiteral("a"), QStringLiteral("b"), QStringLiteral("c"),
                           QStringLiteral("d")});
        closing.closeTabsToRight(QStringLiteral("pane-1"), QStringLiteral("b"));
        check(tabsOf(closing.panes(), QStringLiteral("pane-1")) ==
                  QStringList({QStringLiteral("a"), QStringLiteral("b")}),
              QStringLiteral("closeTabsToRight 截断右侧 tabs"));
        closing.closeOtherTabs(QStringLiteral("pane-1"), QStringLiteral("a"));
        check(tabsOf(closing.panes(), QStringLiteral("pane-1")) == QStringList{QStringLiteral("a")},
              QStringLiteral("closeOtherTabs 只保留 keepDoc"));
        closing.closeTab(QStringLiteral("pane-1"), QStringLiteral("a"));
        check(closing.panes().isEmpty() && closing.activePaneId().isEmpty() &&
                  closing.activeDocId().isEmpty(),
              QStringLiteral("关闭最后一个 tab：pane 折叠、工作区为空"));
        closing.openDoc(QStringLiteral("new"));
        check(closing.panes().size() == 1 && closing.activeDocId() == QStringLiteral("new"),
              QStringLiteral("空工作区重新 openDoc 自动建 pane"));
    }

    // removeDoc 从所有 pane 移除并折叠
    {
        QuickIdeaEditorLayout shared;
        fillTabs(shared, {QStringLiteral("a"), QStringLiteral("b")});
        shared.duplicateOnEdge(QStringLiteral("a"), QStringLiteral("pane-1"),
                               QStringLiteral("right"));
        shared.removeDoc(QStringLiteral("a"));
        check(!shared.containsDoc(QStringLiteral("a")) && shared.panes().size() == 1 &&
                  tabsOf(shared.panes(), QStringLiteral("pane-1")) ==
                      QStringList{QStringLiteral("b")},
              QStringLiteral("removeDoc 移除共享文档后折叠空 pane"));
    }

    // serialize / restore round-trip（含多 pane、ratio、同 doc 多 pane）
    {
        QuickIdeaEditorLayout original;
        fillTabs(original, {QStringLiteral("/p/a.cpp"), QStringLiteral("/p/b.cpp"),
                            QStringLiteral("/p/c.md")});
        original.dropOnEdge(QStringLiteral("/p/b.cpp"), QStringLiteral("pane-1"),
                            QStringLiteral("pane-1"), QStringLiteral("right"));
        original.duplicateOnEdge(QStringLiteral("/p/c.md"), QStringLiteral("pane-1"),
                                 QStringLiteral("bottom"));
        original.setSplitRatio(
            original.splits().value(0).toMap().value(QStringLiteral("splitId")).toString(), 0.37);
        const QVariantMap data = original.serialize();
        check(data.value(QStringLiteral("version")).toInt() == 1 &&
                  data.value(QStringLiteral("root"))
                          .toMap()
                          .value(QStringLiteral("type"))
                          .toString() == QStringLiteral("split"),
              QStringLiteral("serialize 产出 v1 split 树"));
        QuickIdeaEditorLayout restored;
        check(restored.restore(data), QStringLiteral("restore 接受合法序列化数据"));
        check(
            restored.panes() == original.panes() &&
                restored.paneRects().size() == original.paneRects().size() &&
                restored.activePaneId() == original.activePaneId() &&
                restored.activeDocId() == original.activeDocId() &&
                restored.containsDoc(QStringLiteral("/p/c.md")) &&
                qAbs(restored.splits().value(0).toMap().value(QStringLiteral("ratio")).toDouble() -
                     0.37) < 0.0001,
            QStringLiteral("serialize/restore 往返：panes/active/ratio 保持"));
        check(!restored.restore(QVariantMap{{QStringLiteral("version"), 2}}),
              QStringLiteral("restore 拒绝未知版本"));
        QVariantMap badRoot = data.value(QStringLiteral("root")).toMap();
        badRoot.insert(QStringLiteral("type"), QStringLiteral("nope"));
        QVariantMap badData = data;
        badData.insert(QStringLiteral("root"), badRoot);
        const QVariantList beforePanes = restored.panes();
        const QVariantList beforeSplits = restored.splits();
        const QString beforeActivePane = restored.activePaneId();
        const QString beforeActiveDoc = restored.activeDocId();
        check(!restored.restore(badData) && restored.panes() == beforePanes &&
                  restored.splits() == beforeSplits &&
                  restored.activePaneId() == beforeActivePane &&
                  restored.activeDocId() == beforeActiveDoc,
              QStringLiteral("restore 拒绝非法节点类型且不破坏现值"));
    }

    // clear
    layout.clear();
    check(layout.panes().size() == 1 &&
              tabsOf(layout.panes(), QStringLiteral("pane-1")).isEmpty() &&
              layout.activePaneId() == QStringLiteral("pane-1"),
          QStringLiteral("clear 重置为单空 pane"));

    return s_failures == 0 ? 0 : 1;
}
