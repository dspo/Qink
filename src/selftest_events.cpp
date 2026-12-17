// 自检 EVENTS 组合：宿主事件/事实面（issues-1208 issue_7）。
// 探针链：EventBus 单例（进程内 publish 往返：信封字段、入口 time 盖戳、来源分域、
// 自定义名透传、保留前缀校验丢弃）→ sheet 级 facade（SheetHandle.publishEvent：
// appId 按 kind 反查 manifest、sheetId 自动）→ 事件驱动 ShellStore → AttentionRegistry
// 投影（raise / 去重 / clear / 无来源不入表）→ 与宿主 toast 集成（隐藏 sheet
// attention 弹、cleared 撤）。offscreen 跑（断言在模型层，不需要真实屏幕）。
#include "host/EventBus.h"
#include "selftest_util.h"

namespace SteerSelfTest {

namespace {

// 引擎单例取法（selftest_capabilities.cpp 同款纪律：向引擎要同一实例，不 new 第二份）
QObject *engineSingleton(QQuickItem *anchor, const char *name) {
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine) return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0) return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

}  // namespace

int runEvents(QQuickWindow *window, QQuickItem *selfTest) {
    Q_UNUSED(window)

    auto *bus = qobject_cast<steer::host::EventBus *>(engineSingleton(selfTest, "EventBus"));
    check(bus != nullptr, "EVENTS：EventBus 单例就位");
    QObject *registry = engineSingleton(selfTest, "AttentionRegistry");
    check(registry != nullptr, "EVENTS：AttentionRegistry 单例就位");
    if (!bus || !registry) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    QVariantList got;
    QObject rec;
    QObject::connect(bus, &steer::host::EventBus::published, &rec,
                     [&got](const QVariantMap &ev) { got.append(ev); });

    const auto publish = [&](const QString &appId, const QString &name, const QVariantMap &opts) {
        QMetaObject::invokeMethod(bus, "publish", Q_ARG(QString, appId), Q_ARG(QString, name),
                                  Q_ARG(QVariantMap, opts));
        pump(10);
    };
    const auto attentionCount = [&]() { return call(selfTest, "attentionCount").toInt(); };
    const auto attentionHas = [&](const QString &sid) {
        return call(selfTest, "attentionHas", sid, {}, 1).toBool();
    };

    // 1) 进程内 publish 往返：信封字段与入口 time 盖戳（sheetId 来源域）
    {
        QVariantMap data;
        data.insert(QStringLiteral("k"), 1);
        QVariantMap opts;
        opts.insert(QStringLiteral("sheetId"), QStringLiteral("probe-sheet"));
        opts.insert(QStringLiteral("summary"), QStringLiteral("一句话"));
        opts.insert(QStringLiteral("data"), data);
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), opts);
        const QVariantMap ev = got.size() == 1 ? got.at(0).toMap() : QVariantMap{};
        check(
            got.size() == 1 &&
                ev.value(QStringLiteral("name")).toString() == QLatin1String("steer.attention") &&
                ev.value(QStringLiteral("appId")).toString() == QLatin1String("selftest") &&
                ev.value(QStringLiteral("sheetId")).toString() == QStringLiteral("probe-sheet") &&
                ev.value(QStringLiteral("summary")).toString() == QStringLiteral("一句话") &&
                ev.value(QStringLiteral("data")).toMap().value(QStringLiteral("k")).toInt() == 1 &&
                !ev.contains(QStringLiteral("address")) &&
                ev.value(QStringLiteral("time")).toLongLong() > 0,
            "EVENTS：进程内 publish 信封字段齐全、time 盖戳、来源分域（sheetId）");
    }
    // 2) 自定义事件名透传（非 steer. 前缀）与 address 来源域
    {
        QVariantMap opts;
        opts.insert(QStringLiteral("address"), QStringLiteral("addr-1"));
        publish(QStringLiteral("selftest"), QStringLiteral("custom.event"), opts);
        const QVariantMap ev = got.size() == 2 ? got.at(1).toMap() : QVariantMap{};
        check(got.size() == 2 &&
                  ev.value(QStringLiteral("name")).toString() == QLatin1String("custom.event") &&
                  ev.value(QStringLiteral("address")).toString() == QLatin1String("addr-1") &&
                  !ev.contains(QStringLiteral("sheetId")),
              "EVENTS：非 steer. 前缀自定义事件名透传（address 域）");
    }
    // 3) 保留前缀未登记 / 双来源域同时在场 → 丢弃不发
    {
        publish(QStringLiteral("selftest"), QStringLiteral("steer.notRegistered"), {});
        QVariantMap both;
        both.insert(QStringLiteral("sheetId"), QStringLiteral("s"));
        both.insert(QStringLiteral("address"), QStringLiteral("a"));
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), both);
        check(got.size() == 2, "EVENTS：未登记 steer.* 与双来源域丢弃（无 published）");
    }
    // 4) 事件 → ShellStore → AttentionRegistry 投影（raise / 去重 / clear / 无来源不入表）
    {
        QVariantMap opts;
        opts.insert(QStringLiteral("sheetId"), QStringLiteral("probe-sheet"));
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), opts);
        const bool raised = attentionHas(QStringLiteral("probe-sheet")) && attentionCount() == 1;
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), opts);
        const bool dedup = attentionCount() == 1;
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attentionCleared"), opts);
        const bool cleared = !attentionHas(QStringLiteral("probe-sheet")) && attentionCount() == 0;
        check(raised && dedup && cleared,
              "EVENTS：事件驱动 AttentionRegistry（raise / 重复去重 / clear）");
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), {});
        check(attentionCount() == 0, "EVENTS：无来源 attention 不入登记");
    }
    // 5) sheet 级 facade：SheetHandle.publishEvent（appId 按 kind 反查 manifest、sheetId 自动）
    QString sidA;
    {
        call(selfTest, "setupOneWeb");
        const QString cid = call(selfTest, "activeContainerId").toString();
        sidA = call(selfTest, "firstSheetOfContainer", cid, {}, 1).toString();
        check(!sidA.isEmpty(), "EVENTS：web sheet 就位（facade 探针）");
        const int before = static_cast<int>(got.size());
        call3(selfTest, "publishSheetEvent", sidA, QStringLiteral("custom.sheet.event"),
              QStringLiteral("摘要"));
        const QVariantMap ev = got.size() == before + 1 ? got.last().toMap() : QVariantMap{};
        check(got.size() == before + 1 &&
                  ev.value(QStringLiteral("name")).toString() ==
                      QLatin1String("custom.sheet.event") &&
                  ev.value(QStringLiteral("appId")).toString() == QLatin1String("browser") &&
                  ev.value(QStringLiteral("sheetId")).toString() == sidA &&
                  ev.value(QStringLiteral("summary")).toString() == QStringLiteral("摘要"),
              "EVENTS：SheetHandle.publishEvent 自动填 appId（manifest）与 sheetId");
    }
    // 6) 与宿主 toast 集成：隐藏 sheet attention 弹、cleared 撤（经事件，不经 handle.waiting）
    {
        const QString sidB =
            call(selfTest, "openBrowserWithUrl", QStringLiteral("about:blank"), {}, 1).toString();
        if (!call(selfTest, "hostWindowActive").toBool())
            call(selfTest, "setHostWindowActive", true, {}, 1);
        check(!sidB.isEmpty() && !sidA.isEmpty() && sidB != sidA,
              "EVENTS：两个 web sheet 就位（A 隐藏）");
        QVariantMap opts;
        opts.insert(QStringLiteral("sheetId"), sidA);
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), opts);
        const QJsonArray shown =
            QJsonDocument::fromJson(call(selfTest, "hostToastsJson").toString().toUtf8()).array();
        const bool toastShown =
            shown.size() == 1 && shown.at(0).toObject().value(QStringLiteral("key")).toString() ==
                                     QLatin1String("attention:") + sidA;
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attentionCleared"), opts);
        const QJsonArray after =
            QJsonDocument::fromJson(call(selfTest, "hostToastsJson").toString().toUtf8()).array();
        check(toastShown && after.isEmpty(), "EVENTS：隐藏 sheet attention 弹 toast、cleared 撤下");
        call(selfTest, "clearHostToasts");
    }
    // 7) address 来源域（sidecar 生产路径）：登记（token 校验）→ address→sheetId 解析
    //    → 只带 address 的 attention 命中 sheet 并弹 toast → cleared 清除 → 注销后
    //    晚到事件不入登记（不残留）
    {
        const QString addr = QStringLiteral("probe-channel-addr");
        check(call(selfTest, "registerTestChannelSource", addr, sidA, 2).toBool() &&
                  call(selfTest, "sheetIdForEventAddress", addr, {}, 1).toString() == sidA &&
                  call(selfTest, "channelSourceCount").toInt() == 1,
              "EVENTS：频道来源登记 address→sheetId 解析（登记表计数 1）");
        QVariantMap addrOpts;
        addrOpts.insert(QStringLiteral("address"), addr);
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), addrOpts);
        {
            const QJsonArray shown =
                QJsonDocument::fromJson(call(selfTest, "hostToastsJson").toString().toUtf8())
                    .array();
            check(attentionHas(sidA) && shown.size() == 1 &&
                      shown.at(0).toObject().value(QStringLiteral("key")).toString() ==
                          QLatin1String("attention:") + sidA,
                  "EVENTS：只带 address 的 attention 经登记解析命中 sheet（登记 + 隐藏弹 toast）");
        }
        // token 不匹配不注销
        call(selfTest, "unregisterTestChannelSource", addr, true, 2);
        check(call(selfTest, "sheetIdForEventAddress", addr, {}, 1).toString() == sidA,
              "EVENTS：token 不匹配不注销");
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attentionCleared"), addrOpts);
        check(!attentionHas(sidA), "EVENTS：address 来源 cleared 按解析的 sheet 清除");
        // 正确 token 注销：解析失效；此后的晚到 attention 不入登记
        call(selfTest, "unregisterTestChannelSource", addr, false, 2);
        check(call(selfTest, "sheetIdForEventAddress", addr, {}, 1).toString().isEmpty() &&
                  call(selfTest, "channelSourceCount").toInt() == 0,
              "EVENTS：注销后 address 不再解析（登记表计数 0）");
        publish(QStringLiteral("selftest"), QStringLiteral("steer.attention"), addrOpts);
        check(!attentionHas(sidA) && attentionCount() == 0,
              "EVENTS：注销后晚到 address attention 不入登记（不残留）");
        call(selfTest, "clearHostToasts");
    }

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest