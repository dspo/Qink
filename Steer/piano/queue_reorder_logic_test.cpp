// QueueReorderLogic 纯逻辑单测（Piano 队列面板拖拽/重排/mock 归一/闪光差分）。
// 纯控制台（Qt6::Core + Qml），不建窗；仿 model_picker_logic_test 的 Check 计数。
#include <QCoreApplication>
#include <QString>
#include <QStringList>
#include <QVariantList>
#include <QVariantMap>
#include <iostream>

#include "QueueReorderLogic.h"

namespace {

int gFailures = 0;

void check(const char *name, bool ok) {
    if (!ok) {
        ++gFailures;
        std::cerr << "FAIL " << name << "\n";
    }
}

QVariantMap item(const char *id, const char *lane, const char *text, const char *mode = "queue") {
    return QVariantMap{
        {QStringLiteral("id"), QString::fromUtf8(id)},
        {QStringLiteral("lane"), QString::fromUtf8(lane)},
        {QStringLiteral("text"), QString::fromUtf8(text)},
        {QStringLiteral("mode"), QString::fromUtf8(mode)},
        {QStringLiteral("quotes"),
         QVariantList{QVariantMap{{QStringLiteral("text"), QString::fromUtf8(text)}}}}};
}

QStringList idsOf(const QVariantList &items) {
    QStringList out;
    for (const QVariant &v : items) out.append(v.toMap().value(QStringLiteral("id")).toString());
    return out;
}

QVariantList laneItems() {
    return QVariantList{
        item("q1", "steering", "s-a", "steer"),
        item("q2", "steering", "s-b", "steer"),
        item("q3", "follow_up", "f-a"),
        item("q4", "follow_up", "f-b"),
    };
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    QueueReorderLogic logic;

    const QVariantList base = laneItems();

    // resolveDrop：同泳道内上移（B 拖到 A 前）。
    {
        const QVariantMap r = logic.resolveDrop(base, QStringLiteral("q2"), 0.0, 34.0);
        check("drop.same_lane_up_changed",
              r.value(QStringLiteral("changed")).toBool() &&
                  r.value(QStringLiteral("beforeId")).toString() == QStringLiteral("q1") &&
                  r.value(QStringLiteral("indicatorIndex")).toInt() == 0);
    }
    // resolveDrop：原位（B 在 A 之后）no-op。
    {
        const QVariantMap r = logic.resolveDrop(base, QStringLiteral("q2"), 16.0, 34.0);
        check("drop.same_lane_noop", !r.value(QStringLiteral("changed")).toBool());
    }
    // resolveDrop：置尾（A 拖到 steering 尾 = 锚到 follow_up 首行前——协议的空 beforeId
    // 是追加队尾，会把 steering 行落到 follow_up 之后，故泳道尾一律锚到下一泳道首行）。
    {
        const QVariantMap r = logic.resolveDrop(base, QStringLiteral("q1"), 67.0, 34.0);
        check("drop.lane_tail",
              r.value(QStringLiteral("changed")).toBool() &&
                  r.value(QStringLiteral("beforeId")).toString() == QStringLiteral("q3") &&
                  r.value(QStringLiteral("indicatorIndex")).toInt() == 2);
    }
    // resolveDrop：跨泳道指针钳制在本泳道尾（A 拖到 follow-up 区域 → 只能到 steering 尾）。
    {
        const QVariantMap r = logic.resolveDrop(base, QStringLiteral("q1"), 200.0, 34.0);
        check("drop.cross_lane_clamped",
              r.value(QStringLiteral("beforeId")).toString() == QStringLiteral("q3") &&
                  r.value(QStringLiteral("indicatorIndex")).toInt() == 2);
    }
    // resolveDrop：follow_up 内移动（q4 拖到 q3 前）。
    {
        const QVariantMap r = logic.resolveDrop(base, QStringLiteral("q4"), 68.0, 34.0);
        check("drop.follow_up_up",
              r.value(QStringLiteral("changed")).toBool() &&
                  r.value(QStringLiteral("beforeId")).toString() == QStringLiteral("q3") &&
                  r.value(QStringLiteral("indicatorIndex")).toInt() == 2);
    }
    // resolveDrop：未知拖拽 id。
    {
        const QVariantMap r = logic.resolveDrop(base, QStringLiteral("zz"), 10.0, 34.0);
        check("drop.unknown_id", !r.value(QStringLiteral("changed")).toBool() &&
                                     r.value(QStringLiteral("indicatorIndex")).toInt() == -1);
    }

    // applyReorder：字段保留 + 顺序变化 + 锚点到更低秩泳道拒绝（更高秩泳道 = 泳道尾）。
    {
        const QVariantList moved =
            logic.applyReorder(base, QStringLiteral("q2"), QStringLiteral("q1"));
        check("apply.up", idsOf(moved).join(",") == QStringLiteral("q2,q1,q3,q4"));
        const QVariantMap first = moved.at(0).toMap();
        check("apply.fields_kept",
              first.value(QStringLiteral("text")).toString() == QStringLiteral("s-b") &&
                  first.value(QStringLiteral("mode")).toString() == QStringLiteral("steer") &&
                  first.value(QStringLiteral("quotes")).toList().size() == 1);
        const QVariantList tail = logic.applyReorder(base, QStringLiteral("q1"), QString());
        check("apply.tail", idsOf(tail).join(",") == QStringLiteral("q2,q1,q3,q4"));
        const QVariantList anchored =
            logic.applyReorder(base, QStringLiteral("q1"), QStringLiteral("q3"));
        check("apply.anchor_later_lane",
              idsOf(anchored).join(",") == QStringLiteral("q2,q1,q3,q4"));
        const QVariantList cross =
            logic.applyReorder(base, QStringLiteral("q3"), QStringLiteral("q1"));
        check("apply.cross_lane_rejected", idsOf(cross).join(",") == QStringLiteral("q1,q2,q3,q4"));
        const QVariantList unknown =
            logic.applyReorder(base, QStringLiteral("q1"), QStringLiteral("zz"));
        check("apply.unknown_before_rejected",
              idsOf(unknown).join(",") == QStringLiteral("q1,q2,q3,q4"));
    }

    // snapshotOrder：steering 在前、follow_up 在后，组内保序。
    {
        const QVariantList scrambled{
            item("q3", "follow_up", "f-a"),
            item("q1", "steering", "s-a", "steer"),
            item("q4", "follow_up", "f-b"),
            item("q2", "steering", "s-b", "steer"),
        };
        check("snapshot.order",
              idsOf(logic.snapshotOrder(scrambled)).join(",") == QStringLiteral("q1,q2,q3,q4"));
    }

    // stepBeforeId：上下微移与边界 no-op（steering 尾锚到 follow_up 首行；follow_up 尾
    // 之后无更高秩泳道 → 空串）。
    {
        check("step.up",
              logic.stepBeforeId(base, QStringLiteral("q2"), -1) == QStringLiteral("q1"));
        check("step.down_to_tail",
              logic.stepBeforeId(base, QStringLiteral("q1"), 1) == QStringLiteral("q3"));
        check("step.follow_up_down", logic.stepBeforeId(base, QStringLiteral("q3"), 1).isEmpty());
        check("step.up_boundary",
              logic.stepBeforeId(base, QStringLiteral("q1"), -1) == QStringLiteral("q1"));
        check("step.down_boundary",
              logic.stepBeforeId(base, QStringLiteral("q4"), 1) == QStringLiteral("q4"));
    }

    // laneBoundaryIndex：两泳道都非空 → follow_up 首行（2）；单泳道 → -1。
    {
        check("boundary.both", logic.laneBoundaryIndex(base) == 2);
        const QVariantList onlySteer{item("q1", "steering", "s-a", "steer")};
        const QVariantList onlyFollow{item("q3", "follow_up", "f-a")};
        check("boundary.single", logic.laneBoundaryIndex(onlySteer) == -1 &&
                                     logic.laneBoundaryIndex(onlyFollow) == -1);
    }

    // write 泳道（A4）：泳道尾锚到首条 write 行；write 行不可重排；分隔线与快照序三桶。
    {
        const QVariantList withWrite{
            item("q1", "steering", "s-a", "steer"),
            item("q3", "follow_up", "f-a"),
            item("q4", "follow_up", "f-b"),
            item("w1", "write", "pi.reset", "write"),
            item("w2", "write", "pi.compaction", "write"),
        };
        // follow_up 行拖到泳道尾（指针落在 write 区域被钳制）→ beforeId = w1，指示线在 w1 前
        const QVariantMap tail = logic.resolveDrop(withWrite, QStringLiteral("q3"), 200.0, 34.0);
        check("write.drop_tail_anchors_write",
              tail.value(QStringLiteral("changed")).toBool() &&
                  tail.value(QStringLiteral("beforeId")).toString() == QStringLiteral("w1") &&
                  tail.value(QStringLiteral("indicatorIndex")).toInt() == 3);
        // 已在泳道尾的 q4 再拖到尾 → no-op（锚点与原位后一条一致）
        const QVariantMap noop = logic.resolveDrop(withWrite, QStringLiteral("q4"), 200.0, 34.0);
        check("write.drop_tail_noop",
              !noop.value(QStringLiteral("changed")).toBool() &&
                  noop.value(QStringLiteral("beforeId")).toString() == QStringLiteral("w1"));
        // steering 尾仍锚到 follow_up 首行（更高秩泳道的最首一条）
        const QVariantMap steerTail =
            logic.resolveDrop(withWrite, QStringLiteral("q1"), 200.0, 34.0);
        check("write.steering_tail_unchanged",
              steerTail.value(QStringLiteral("beforeId")).toString() == QStringLiteral("q3"));
        // 键盘：q3 下移到 follow_up 尾 → w1；q4 已在尾 → no-op
        check("write.step_tail",
              logic.stepBeforeId(withWrite, QStringLiteral("q3"), 1) == QStringLiteral("w1") &&
                  logic.stepBeforeId(withWrite, QStringLiteral("q4"), 1) == QStringLiteral("q4"));
        // applyReorder：锚到更高秩泳道行 = 泳道尾；write 行锚到更低秩泳道拒绝
        const QVariantList moved =
            logic.applyReorder(withWrite, QStringLiteral("q3"), QStringLiteral("w1"));
        check("write.apply_anchor_later_lane",
              idsOf(moved).join(",") == QStringLiteral("q1,q4,q3,w1,w2"));
        const QVariantList cross =
            logic.applyReorder(withWrite, QStringLiteral("w2"), QStringLiteral("q1"));
        check("write.apply_lower_lane_rejected",
              idsOf(cross).join(",") == QStringLiteral("q1,q3,q4,w1,w2"));
        // 快照序三桶；分隔线：steer|rest 在 1，rest|write 在 3；纯 write 泳道不画
        const QVariantList scrambled{
            item("w1", "write", "pi.reset", "write"),
            item("q3", "follow_up", "f-a"),
            item("q1", "steering", "s-a", "steer"),
        };
        check("write.snapshot_order",
              idsOf(logic.snapshotOrder(scrambled)).join(",") == QStringLiteral("q1,q3,w1"));
        check("write.lane_start", logic.laneStartIndex(withWrite, QStringLiteral("write")) == 3 &&
                                      logic.laneBoundaryIndex(withWrite) == 1);
        const QVariantList onlyWrite{item("w1", "write", "pi.reset", "write"),
                                     item("w2", "write", "pi.compaction", "write")};
        check("write.lane_start_single",
              logic.laneStartIndex(onlyWrite, QStringLiteral("write")) == -1);
        // write 行不可重排：三个入口对 write 行一律 no-op（逻辑层设防，不靠 QML）
        const QVariantMap dragWrite = logic.resolveDrop(withWrite, QStringLiteral("w1"), 0.0, 34.0);
        check("write.drag_is_noop",
              !dragWrite.value(QStringLiteral("changed")).toBool() &&
                  dragWrite.value(QStringLiteral("beforeId")).toString().isEmpty());
        check("write.apply_is_noop",
              idsOf(logic.applyReorder(withWrite, QStringLiteral("w1"), QStringLiteral("q3")))
                      .join(",") == QStringLiteral("q1,q3,q4,w1,w2"));
        check("write.step_is_noop",
              logic.stepBeforeId(withWrite, QStringLiteral("w2"), -1) == QStringLiteral("w2") &&
                  logic.stepBeforeId(withWrite, QStringLiteral("w1"), 1) == QStringLiteral("w1"));
    }

    // 闪光差分：fresh/merge/isFlashing。
    {
        const QString fresh = logic.freshIdsJson(QStringLiteral("[\"q1\",\"q2\"]"), base);
        check("flash.fresh", fresh == QStringLiteral("[\"q3\",\"q4\"]"));
        const QString merged = logic.mergeSeenIdsJson(QStringLiteral("[\"old\"]"), base);
        check("flash.merge_pruned",
              merged.contains(QStringLiteral("q4")) && !merged.contains(QStringLiteral("old")));
        check("flash.is_flashing",
              logic.isFlashing(QStringLiteral("[\"q3\"]"), QStringLiteral("q3")) &&
                  !logic.isFlashing(QStringLiteral("[\"q3\"]"), QStringLiteral("q1")));
    }

    // 批注摘要：「text」comment 空格相接。
    {
        const QVariantList quotes{QVariantMap{{QStringLiteral("text"), QStringLiteral("引用")},
                                              {QStringLiteral("comment"), QStringLiteral("批注")}},
                                  QVariantMap{{QStringLiteral("text"), QStringLiteral("仅引用")}}};
        check("quotes.summary",
              logic.quotesSummary(quotes) == QStringLiteral("「引用」批注 「仅引用」"));
    }

    if (gFailures > 0) {
        std::cerr << "queue_reorder_logic failed: " << gFailures << "\n";
        return 1;
    }
    std::cout << "queue_reorder_logic PASS\n";
    return 0;
}