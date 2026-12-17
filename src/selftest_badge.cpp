// 自检 BADGE 组合：dock 未读 badge（issues-1207 issue_2）。
// 探针链：DockBadge（STEER_SELFTEST 探针模式：不写真实 NSApp.dockTile，records 记
// setCount {count,label}）→ ShellStore 计数投影（AttentionRegistry × 可见性：不可见
// 条目数；0 清除、>99 → 「99+」）→ 断言：后台 attention 计入、前台+来源页隐藏计入、
// 前台+来源页可见不计入、cleared 清除、多来源累加、窗口活跃切换重算、来源关闭不残留、
// 99+ 格式、0 清除。offscreen 跑（macOS only；其它平台 SKIP）。
#include "selftest_util.h"
#include "host/DockBadge.h"

namespace SteerSelfTest {

namespace {

// 引擎单例取法（selftest_capabilities.cpp 同款纪律：向引擎要同一实例，不 new 第二份）
QObject *engineSingleton(QQuickItem *anchor, const char *name)
{
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine)
        return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0)
        return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

} // namespace

int runBadge(QQuickWindow *window, QQuickItem *selfTest)
{
    Q_UNUSED(window)

    auto *dock = qobject_cast<steer::host::DockBadge *>(engineSingleton(selfTest, "DockBadge"));
    check(dock != nullptr, "BADGE：DockBadge 单例就位");
    if (!dock) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }
    if (!dock->supported()) {
        qDebug().noquote() << "SKIP  BADGE：本平台无 dock 徽标落地层（当前仅 macOS）";
        return 0;
    }
    QObject *bus = engineSingleton(selfTest, "EventBus");
    check(bus != nullptr, "BADGE：EventBus 单例就位");
    if (!bus) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    const auto publish = [&](const QString &name, const QVariantMap &opts) {
        QMetaObject::invokeMethod(bus, "publish", Q_ARG(QString, QStringLiteral("selftest")),
                                  Q_ARG(QString, name), Q_ARG(QVariantMap, opts));
        pump(20);
    };
    const auto records = [&]() {
        return QJsonDocument::fromJson(call(selfTest, "badgeRecordsJson").toString().toUtf8()).array();
    };
    const auto lastSet = [&](const QJsonArray &arr) {
        QJsonObject hit;
        for (const auto &v : arr) {
            const QJsonObject o = v.toObject();
            if (o.value(QStringLiteral("action")).toString() == QLatin1String("setCount"))
                hit = o;
        }
        return hit;
    };
    const auto lastCount = [&]() {
        return lastSet(records()).value(QStringLiteral("count")).toInt();
    };
    const auto lastLabel = [&]() {
        return lastSet(records()).value(QStringLiteral("label")).toString();
    };

    // layout 树读取（页签激活 / 缩放切换用例：找 tabs 节点与 sheets 下标）
    const auto tabsRoot = [&]() {
        return QJsonDocument::fromJson(call(selfTest, "layoutJson").toString().toUtf8()).object();
    };
    std::function<QJsonObject(const QJsonObject &, const QString &)> findTabsWith =
        [&](const QJsonObject &node, const QString &sid) -> QJsonObject {
            if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
                for (const auto &v : node.value(QStringLiteral("sheets")).toArray())
                    if (v.toString() == sid)
                        return node;
                return {};
            }
            for (const auto &v : node.value(QStringLiteral("children")).toArray()) {
                const QJsonObject hit = findTabsWith(v.toObject(), sid);
                if (!hit.isEmpty())
                    return hit;
            }
            return {};
        };
    std::function<void(const QJsonObject &, QList<QJsonObject> &)> collectTabs =
        [&](const QJsonObject &node, QList<QJsonObject> &out) {
            if (node.value(QStringLiteral("type")).toString() == QLatin1String("tabs")) {
                out.append(node);
                return;
            }
            for (const auto &v : node.value(QStringLiteral("children")).toArray())
                collectTabs(v.toObject(), out);
        };

    // 夹具：两个 web sheet（B 活跃页签，A 隐藏）
    call(selfTest, "setupOneWeb");
    const QString cid = call(selfTest, "activeContainerId").toString();
    const QString sidA = call(selfTest, "firstSheetOfContainer", cid, {}, 1).toString();
    const QString sidB = call(selfTest, "openBrowserWithUrl",
                              QStringLiteral("about:blank"), {}, 1).toString();
    check(!sidA.isEmpty() && !sidB.isEmpty() && sidA != sidB,
          "BADGE：两个 web sheet 就位（B 活跃、A 隐藏）");
    call(selfTest, "clearHostToasts");
    call(selfTest, "setHostWindowActive", true, {}, 1);
    call(selfTest, "clearBadgeRecords");

    QVariantMap aOpts;
    aOpts.insert(QStringLiteral("sheetId"), sidA);
    QVariantMap bOpts;
    bOpts.insert(QStringLiteral("sheetId"), sidB);

    // 1) 前台 + 来源页隐藏 → 计入（不可见口径）
    publish(QStringLiteral("steer.attention"), aOpts);
    check(lastCount() == 1 && lastLabel() == QStringLiteral("1"),
          "BADGE：前台+来源页隐藏的注意计入（count=1, label 1）");
    call(selfTest, "clearHostToasts");

    // 2) 前台 + 来源页可见 → 不计入（清除）
    call(selfTest, "focusSheetProbe", sidA, {}, 1);
    pump(20);
    check(lastCount() == 0 && lastLabel().isEmpty(),
          "BADGE：前台且来源页可见 → 不计入（清除）");
    publish(QStringLiteral("steer.attentionCleared"), aOpts);
    check(lastCount() == 0, "BADGE：attentionCleared 后仍为 0");

    // 2b) 页签激活（activateTab → setActive，不经过 updateCounts）也重算 badge
    {
        const QJsonObject tabNode = findTabsWith(tabsRoot(), sidA);
        const QString nid = tabNode.value(QStringLiteral("nid")).toString();
        const QJsonArray sheets = tabNode.value(QStringLiteral("sheets")).toArray();
        int idxA = -1, idxB = -1;
        for (int i = 0; i < sheets.size(); ++i) {
            if (sheets.at(i).toString() == sidA) idxA = i;
            if (sheets.at(i).toString() == sidB) idxB = i;
        }
        check(!nid.isEmpty() && idxA >= 0 && idxB >= 0, "BADGE：找到含 A/B 的 tabs 节点");
        call(selfTest, "activateTab", nid, idxB, 2); // sidA 隐藏
        pump(10);
        call(selfTest, "clearBadgeRecords");
        publish(QStringLiteral("steer.attention"), aOpts); // 前台 + sidA 隐藏 → 1
        check(lastCount() == 1 && lastLabel() == QStringLiteral("1"),
              "BADGE：activateTab 隐藏 sidA 后 attention 计入 1");
        call(selfTest, "activateTab", nid, idxA, 2); // 纯页签激活切回来源页（不经 updateCounts）
        pump(10);
        check(lastCount() == 0 && lastLabel().isEmpty(),
              "BADGE：activateTab 切回来源页 → 不计入（页签激活即重算）");
        call(selfTest, "activateTab", nid, idxB, 2); // 再切走
        pump(10);
        check(lastCount() == 1, "BADGE：activateTab 再次切走 → 计入 1");
        publish(QStringLiteral("steer.attentionCleared"), aOpts);
        check(lastCount() == 0, "BADGE：cleared 后归零");
        call(selfTest, "clearHostToasts");
    }

    // 3) 后台：多来源累加；逐个清除
    call(selfTest, "setHostWindowActive", false, {}, 1);
    pump(10);
    call(selfTest, "clearBadgeRecords");
    publish(QStringLiteral("steer.attention"), aOpts);
    check(lastCount() == 1 && lastLabel() == QStringLiteral("1"),
          "BADGE：后台 attention 计入（count=1）");
    publish(QStringLiteral("steer.attention"), bOpts);
    check(lastCount() == 2 && lastLabel() == QStringLiteral("2"),
          "BADGE：多来源累加（count=2）");
    publish(QStringLiteral("steer.attentionCleared"), bOpts);
    check(lastCount() == 1, "BADGE：清除一个来源 → count=1");
    publish(QStringLiteral("steer.attentionCleared"), aOpts);
    check(lastCount() == 0 && lastLabel().isEmpty(), "BADGE：清完 → 0 清除");

    // 4) 窗口活跃切换重算：后台注意计入（活动页签在窗口不活跃时也不计可见）；
    //    回前台且来源页可见 → 清除
    call(selfTest, "focusSheetProbe", sidA, {}, 1); // sidA 作活动页签（窗口不活跃）
    call(selfTest, "setHostWindowActive", false, {}, 1);
    call(selfTest, "clearBadgeRecords");
    publish(QStringLiteral("steer.attention"), aOpts); // 窗口不活跃 → 1
    check(lastCount() == 1, "BADGE：后台 attention 计入（活动页签在窗口不活跃时也不计可见）");
    call(selfTest, "setHostWindowActive", true, {}, 1); // 回前台且来源页可见 → 0
    pump(20);
    check(lastCount() == 0, "BADGE：回前台且来源页可见 → 不计入（窗口活跃切换重算）");
    publish(QStringLiteral("steer.attentionCleared"), aOpts);
    call(selfTest, "clearHostToasts");

    // 4b) 缩放切换（toggleZoom → zoomedNid，不经过 updateCounts）也重算 badge
    {
        call(selfTest, "focusSheetProbe", sidB, {}, 1); // sidA 隐藏
        call(selfTest, "setHostWindowActive", true, {}, 1);
        call(selfTest, "clearBadgeRecords");
        publish(QStringLiteral("steer.attention"), aOpts); // 隐藏 → 1
        call(selfTest, "focusSheetProbe", sidA, {}, 1); // 可见 → 0
        pump(10);
        check(lastCount() == 0 && lastLabel().isEmpty(), "BADGE：zoom 前来源页可见 → 0");
        // 拆出第二个 tabs 组（新组含新 web sheet）
        const QString nid = findTabsWith(tabsRoot(), sidA).value(QStringLiteral("nid")).toString();
        call3(selfTest, "splitWithNewProbe", nid, QStringLiteral("right"), QStringLiteral("web"));
        pump(20);
        QList<QJsonObject> tabsNodes;
        collectTabs(tabsRoot(), tabsNodes);
        QString otherNid;
        for (const QJsonObject &t : tabsNodes) {
            bool hasA = false;
            for (const auto &v : t.value(QStringLiteral("sheets")).toArray())
                if (v.toString() == sidA)
                    hasA = true;
            if (!hasA) {
                otherNid = t.value(QStringLiteral("nid")).toString();
                break;
            }
        }
        check(!otherNid.isEmpty() && tabsNodes.size() == 2, "BADGE：拆分出第二个 tabs 组");
        call(selfTest, "toggleZoomProbe", otherNid, {}, 1); // 放大另一组 → sidA 不可见 → 1
        pump(20);
        check(lastCount() == 1, "BADGE：zoom 到另一组（来源页不可见）→ 计入 1（缩放切换即重算）");
        call(selfTest, "toggleZoomProbe", otherNid, {}, 1); // 取消 zoom → sidA 可见 → 0
        pump(20);
        check(lastCount() == 0 && lastLabel().isEmpty(), "BADGE：取消 zoom 来源页可见 → 清 0");
        publish(QStringLiteral("steer.attentionCleared"), aOpts);
        call(selfTest, "clearHostToasts");
    }

    // 5) 来源 sheet 关闭不残留：后台注意 → closeSheet → dropSheet → 0
    call(selfTest, "focusSheetProbe", sidB, {}, 1);
    call(selfTest, "setHostWindowActive", false, {}, 1);
    call(selfTest, "clearBadgeRecords");
    publish(QStringLiteral("steer.attention"), aOpts);
    check(lastCount() == 1, "BADGE：关闭来源页前 count=1");
    call(selfTest, "closeSheet", sidA, {}, 1);
    pump(30);
    check(lastCount() == 0, "BADGE：来源 sheet 关闭 → 撤下 badge（不残留）");

    // 6) 格式与去重：99 → 「99」；100 → 「99+」；同值不重复记录；0 清除
    call(selfTest, "clearBadgeRecords");
    QMetaObject::invokeMethod(dock, "setCount", Q_ARG(int, 99));
    check(lastCount() == 99 && lastLabel() == QStringLiteral("99"),
          "BADGE：99 → 「99」");
    const int beforeDup = static_cast<int>(records().size());
    QMetaObject::invokeMethod(dock, "setCount", Q_ARG(int, 99));
    check(records().size() == beforeDup, "BADGE：同值 setCount 不重复记录（去重）");
    QMetaObject::invokeMethod(dock, "setCount", Q_ARG(int, 100));
    check(lastCount() == 100 && lastLabel() == QStringLiteral("99+"),
          "BADGE：100 → 「99+」");
    const int afterHundred = static_cast<int>(records().size());
    QMetaObject::invokeMethod(dock, "setCount", Q_ARG(int, 120));
    check(records().size() == afterHundred,
          "BADGE：同为 99+ 的不同计数不重复记录（同 label 去重）");
    QMetaObject::invokeMethod(dock, "setCount", Q_ARG(int, 0));
    check(lastCount() == 0 && lastLabel().isEmpty(), "BADGE：0 清除徽标");

    // 收尾
    call(selfTest, "setHostWindowActive", true, {}, 1);
    call(selfTest, "clearHostToasts");
    call(selfTest, "clearBadgeRecords");

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

} // namespace SteerSelfTest