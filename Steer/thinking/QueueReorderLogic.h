#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

// QueuePanel 纯逻辑（thinking 双泳道队列面板）：
//   - resolveDrop：抓柄拖拽落点解析（同泳道内插入槽；跨泳道钳制；beforeId 协议）
//   - applyReorder / snapshotOrder：纯函数重排 / 快照序归一（mock 镜像与测试）
//   - stepBeforeId：键盘上下微移（返回 "q<id>" 本身表示不可移动）
//   - laneBoundaryIndex：双泳道分隔线位置（2px 行距内 1px 线，不占行步长）
//   - freshIdsJson / mergeSeenIdsJson / isFlashing：入列闪光 id 差分（QML 以显式
//     JSON 字符串承载，不新增 property var）
//
// 展示序 = 快照序 = drain 序：steering 在前、follow_up 在后，各自保持队内序。
class QueueReorderLogic : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit QueueReorderLogic(QObject *parent = nullptr);

    // items 为展示序；pointerY 为 rowsColumn 局部 y（调用方已 mapFromItem）；
    // rowStride = rowHeight + rowSpacing（32 + 2 = 34）。
    // 返回 { changed: bool, beforeId: QString, indicatorIndex: int }：
    //   - 同泳道内按行中心槽计算；越界/跨泳道钳制到本泳道首/尾槽；
    //   - beforeId 为空串表示泳道尾；changed=false 表示落回原位（不发命令）；
    //   - indicatorIndex 为插入指示线在平面行序中的位置（泳道尾 = 下一泳道首行前/列表尾）。
    Q_INVOKABLE QVariantMap resolveDrop(const QVariantList &items, const QString &dragId,
                                        double pointerY, double rowStride) const;

    // 纯函数应用重排（mock 镜像）：同泳道移到 beforeId 前（空 = 泳道尾）；
    // 非法/跨泳道原样返回；条目字段（quotes/text/mode/id/lane）原样保留。
    Q_INVOKABLE QVariantList applyReorder(const QVariantList &items, const QString &id,
                                          const QString &beforeId) const;

    // 快照序归一：按 lane 分组（steering 在前、follow_up 在后），组内保序。
    Q_INVOKABLE QVariantList snapshotOrder(const QVariantList &items) const;

    // 键盘微移：delta = -1 上移 / +1 下移；返回新 beforeId（""=泳道尾；返回 id 本身 = no-op）。
    Q_INVOKABLE QString stepBeforeId(const QVariantList &items, const QString &id, int delta) const;

    // 双泳道分隔线位置：两泳道都非空返回 follow_up 首行平面 index，否则 -1。
    Q_INVOKABLE int laneBoundaryIndex(const QVariantList &items) const;

    // 入列闪光差分（JSON 字符串承载 id 数组）：新出现 id 列表 / 当前快照 id 集（旧 id 过期）/ 是否在 flash 集。
    Q_INVOKABLE QString freshIdsJson(const QString &seenIdsJson, const QVariantList &items) const;
    Q_INVOKABLE QString mergeSeenIdsJson(const QString &seenIdsJson,
                                         const QVariantList &items) const;
    Q_INVOKABLE bool isFlashing(const QString &flashIdsJson, const QString &id) const;

    // 批注只读摘要：「text」comment 以空格相接（面板行内摘要；空数组 → 空串）。
    Q_INVOKABLE QString quotesSummary(const QVariantList &quotes) const;
};