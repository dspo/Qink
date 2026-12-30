#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// 分叉 graph 的布局纯逻辑（四期）：把「节点 + 边」摆成一棵自根向下的树。
//   - 节点行 = { id: string, parentId?: string, kind: "root" | "fork" | "subagent",
//               reason?: string, busy: bool, title: string }（ForkGraphView 投影）；
//   - 布局：按 parent 深度分层（root 深度 0）；同层节点按出现序横向排布；节点宽 /
//     行高 / 间距为常量；多根时按根的出现序横排（各根的子树占位相加）。
//   - 返回行 = { id, x, y, depth, badge: string }；badge 是类型徽标文案键
//    （"root" / "fork" / "retry" / "edit" / "subagent"）。
// 纯函数、无状态；QML 只按返回的几何摆卡片和连线。
class ForkGraphLayout : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit ForkGraphLayout(QObject *parent = nullptr);

    // 节点卡片宽、行高、横向间距、纵向层距（QML 绘制与 C++ 布局同一份常量）
    Q_PROPERTY(qreal cardWidth READ cardWidth CONSTANT)
    Q_PROPERTY(qreal cardHeight READ cardHeight CONSTANT)
    Q_PROPERTY(qreal gapX READ gapX CONSTANT)
    Q_PROPERTY(qreal gapY READ gapY CONSTANT)

    [[nodiscard]] static qreal cardWidth() { return 200.0; }
    // 两行 uiLg（14px）自然行高约 40px；52 − 2×4 内衬 = 44px 余量，避免文字贴边。
    [[nodiscard]] static qreal cardHeight() { return 52.0; }
    [[nodiscard]] static qreal gapX() { return 16.0; }
    [[nodiscard]] static qreal gapY() { return 40.0; }

    // graph 应答（{ nodes, edges }，契约 §4 conversations.graph）→ 布局节点行：
    // { id, parentId, kind, reason, busy, title, key, cwd }。parentId 取边 from
    //（subagent 边与 fork 边同形）；kind = child 在场 → "subagent"，forkOrigin 在场
    // → "fork"，否则 "root"；reason = forkOrigin.reason（root / subagent 为空）。
    [[nodiscard]] Q_INVOKABLE QVariantList projectNodes(const QVariantMap &graph) const;

    // 布局：nodes 为 projectNodes 的输出。返回按 id 升序的几何行
    //（{ id, x, y, depth, badge }）与总尺寸 { width, height }（见 layoutWithSize）。
    [[nodiscard]] Q_INVOKABLE QVariantList layout(const QVariantList &nodes) const;
    // 同 layout，并返回 { rows, width, height }（QML 据此设 Flickable.contentWidth）。
    [[nodiscard]] Q_INVOKABLE QVariantMap layoutWithSize(const QVariantList &nodes) const;
};
