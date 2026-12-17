// event_bus_test：宿主事件/事实面（EventBus）headless 回归（issues-1208 issue_7，
// docs/subapp-framework.md §5.8；信封契约单源 framework/protocol/src/events.ts）。
// 纯控制台 QCoreApplication，绝不打开 GUI。覆盖：
//   1. 信封字段与 time 落窗：name/appId 必填，time 由入口盖戳（落调用窗口），
//      框架封闭集四词（steer.attention/attentionCleared/workCompleted/workFailed）
//      全部接受；可选键缺省即省略（不凭空出现）
//   2. 校验丢弃 + qWarning（不发信号）：空 appId / 空 name / 未登记 steer.*
//      （保留前缀强制）/ sheetId 与 address 同时非空（来源域互斥）
//   3. 非 steer. 自定义名原样透传
//   4. options 覆写 appId/name/time 无效（白名单外键忽略，身份与时间由入口/宿主断言）
//   5. 空串归一：sheetId/address "" → 缺省；空 data map 视同不在场
//   6. 非字符串 summary / 非 map data 忽略该键（事件照发）
//   7. 多订阅者同收（同一信封）
//   8. QML 单例纪律：create() 经引擎注册后 singletonInstance 同一实例（自行 new
//      是新实例，故 C++ 侧须向引擎要）；QMetaObject::invokeMethod 调 publish 发事件
// 验证：ctest -R event_bus 或 ./build/event_bus_test
#include <QtQml/qqml.h>

#include <QCoreApplication>
#include <QDateTime>
#include <QDebug>
#include <QJSEngine>
#include <QMetaObject>
#include <QQmlEngine>
#include <cstdio>
#include <functional>

#include "host/EventBus.h"

using steer::host::EventBus;

namespace {

int s_failures = 0;
QStringList s_warnings;

void check(bool ok, const QString &what) {
    if (ok) {
        qDebug().noquote() << "PASS" << what;
    } else {
        qDebug().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

// 收集 qWarning（校验丢弃必须告警）；其余级别原样转 stderr
void messageHandler(QtMsgType type, const QMessageLogContext &, const QString &msg) {
    if (type == QtWarningMsg) s_warnings << msg;
    fprintf(stderr, "%s\n", msg.toUtf8().constData());
}

// 期待一次发布被丢弃：不发信号 + 至少一条 qWarning（不清空调用方此前的事件）
void expectDropped(EventBus &bus, int &eventCount, const QString &what,
                   const std::function<void(EventBus &)> &publish) {
    const int before = eventCount;
    s_warnings.clear();
    publish(bus);
    check(eventCount == before && !s_warnings.isEmpty(),
          what + QStringLiteral("：丢弃且 qWarning"));
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    qInstallMessageHandler(messageHandler);

    EventBus bus;
    int eventCount = 0;
    QList<QVariantMap> events;
    QObject::connect(&bus, &EventBus::published, &bus, [&](const QVariantMap &event) {
        ++eventCount;
        events.append(event);
    });

    // ---- 1. 信封字段 + time 落窗 + 框架四词 ----
    const QStringList frameworkNames = {
        QStringLiteral("steer.attention"),
        QStringLiteral("steer.attentionCleared"),
        QStringLiteral("steer.workCompleted"),
        QStringLiteral("steer.workFailed"),
    };
    for (const QString &name : frameworkNames) {
        events.clear();
        const qint64 before = QDateTime::currentMSecsSinceEpoch();
        bus.publish(QStringLiteral("pi"), name,
                    QVariantMap{
                        {QStringLiteral("sheetId"), QStringLiteral("sheet-1")},
                        {QStringLiteral("summary"), QStringLiteral("waiting for you")},
                        {QStringLiteral("data"), QVariantMap{{QStringLiteral("k"), 1}}},
                    });
        const qint64 after = QDateTime::currentMSecsSinceEpoch();
        const QVariantMap ev = events.value(0);
        const qint64 time = ev.value(QStringLiteral("time")).toLongLong();
        check(
            events.size() == 1 && ev.value(QStringLiteral("name")).toString() == name &&
                ev.value(QStringLiteral("appId")).toString() == QStringLiteral("pi") &&
                ev.value(QStringLiteral("sheetId")).toString() == QStringLiteral("sheet-1") &&
                ev.value(QStringLiteral("summary")).toString() ==
                    QStringLiteral("waiting for you") &&
                ev.value(QStringLiteral("data")).toMap() == QVariantMap{{QStringLiteral("k"), 1}} &&
                ev.size() == 6  // name/appId/sheetId/summary/time/data
                && !ev.contains(QStringLiteral("address")) && time >= before && time <= after,
            QStringLiteral("框架事件 %1：信封字段齐备、time 落窗、无多余键").arg(name));
    }

    // 可选键缺省：只带必填 + time（3 键，无 sheetId/address/summary/data）
    events.clear();
    bus.publish(QStringLiteral("terminal"), QStringLiteral("steer.workCompleted"), QVariantMap{});
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 && ev.size() == 3 &&
                  ev.value(QStringLiteral("name")).toString() ==
                      QStringLiteral("steer.workCompleted") &&
                  ev.value(QStringLiteral("appId")).toString() == QStringLiteral("terminal") &&
                  ev.value(QStringLiteral("time")).toLongLong() > 0 &&
                  !ev.contains(QStringLiteral("sheetId")) &&
                  !ev.contains(QStringLiteral("address")) &&
                  !ev.contains(QStringLiteral("summary")) && !ev.contains(QStringLiteral("data")),
              QStringLiteral("可选键缺省即省略（只带 name/appId/time）"));
    }

    // address 域（sidecar 频道）事件：address/summary 在场、sheetId/data 缺省
    events.clear();
    bus.publish(QStringLiteral("pi"), QStringLiteral("steer.workFailed"),
                QVariantMap{
                    {QStringLiteral("address"), QStringLiteral("chan-1")},
                    {QStringLiteral("summary"), QStringLiteral("boom")},
                });
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 &&
                  ev.value(QStringLiteral("address")).toString() == QStringLiteral("chan-1") &&
                  ev.value(QStringLiteral("summary")).toString() == QStringLiteral("boom") &&
                  !ev.contains(QStringLiteral("sheetId")) && !ev.contains(QStringLiteral("data")),
              QStringLiteral("address 域：address/summary 在场、sheetId/data 缺省"));
    }

    // ---- 2. 非 steer. 自定义名原样透传 ----
    events.clear();
    bus.publish(QStringLiteral("myapp"), QStringLiteral("myapp.progress"),
                QVariantMap{{QStringLiteral("summary"), QStringLiteral("half")}});
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 &&
                  ev.value(QStringLiteral("name")).toString() == QStringLiteral("myapp.progress") &&
                  ev.value(QStringLiteral("appId")).toString() == QStringLiteral("myapp"),
              QStringLiteral("非 steer. 自定义名原样透传"));
    }

    // ---- 3. options 覆写 appId/name/time 无效（白名单外键忽略）----
    events.clear();
    {
        const qint64 before = QDateTime::currentMSecsSinceEpoch();
        bus.publish(QStringLiteral("real-app"), QStringLiteral("steer.attention"),
                    QVariantMap{
                        {QStringLiteral("appId"), QStringLiteral("fake-app")},
                        {QStringLiteral("name"), QStringLiteral("steer.workFailed")},
                        {QStringLiteral("time"), 123},
                        {QStringLiteral("unknownKey"), QStringLiteral("ignored")},
                    });
        const qint64 after = QDateTime::currentMSecsSinceEpoch();
        const QVariantMap ev = events.value(0);
        const qint64 time = ev.value(QStringLiteral("time")).toLongLong();
        check(
            events.size() == 1 &&
                ev.value(QStringLiteral("appId")).toString() == QStringLiteral("real-app") &&
                ev.value(QStringLiteral("name")).toString() == QStringLiteral("steer.attention") &&
                time >= before && time <= after && time != 123 && ev.size() == 3 &&
                !ev.contains(QStringLiteral("unknownKey")),
            QStringLiteral("options 覆写 appId/name/time 无效、未知键忽略（信封仍 3 键）"));
    }

    // ---- 4. 校验丢弃 + qWarning ----
    expectDropped(bus, eventCount, QStringLiteral("空 appId"), [](EventBus &b) {
        b.publish(QString(), QStringLiteral("steer.attention"), QVariantMap{});
    });
    expectDropped(bus, eventCount, QStringLiteral("空 name"),
                  [](EventBus &b) { b.publish(QStringLiteral("pi"), QString(), QVariantMap{}); });
    expectDropped(bus, eventCount, QStringLiteral("未登记 steer.*（steer.bogus）"),
                  [](EventBus &b) {
                      b.publish(QStringLiteral("pi"), QStringLiteral("steer.bogus"), QVariantMap{});
                  });
    expectDropped(
        bus, eventCount, QStringLiteral("未登记 steer.*（steer.attention2）"), [](EventBus &b) {
            b.publish(QStringLiteral("pi"), QStringLiteral("steer.attention2"), QVariantMap{});
        });
    expectDropped(bus, eventCount, QStringLiteral("sheetId 与 address 同时非空"), [](EventBus &b) {
        b.publish(QStringLiteral("pi"), QStringLiteral("steer.attention"),
                  QVariantMap{
                      {QStringLiteral("sheetId"), QStringLiteral("s-1")},
                      {QStringLiteral("address"), QStringLiteral("a-1")},
                  });
    });

    // ---- 5. 空串归一 / 空 data map 视同不在场 ----
    events.clear();
    bus.publish(QStringLiteral("pi"), QStringLiteral("steer.attention"),
                QVariantMap{
                    {QStringLiteral("sheetId"), QString()},
                    {QStringLiteral("address"), QString()},
                    {QStringLiteral("data"), QVariantMap{}},
                });
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 && ev.size() == 3 && !ev.contains(QStringLiteral("sheetId")) &&
                  !ev.contains(QStringLiteral("address")) && !ev.contains(QStringLiteral("data")),
              QStringLiteral("空串 sheetId/address 归一缺省、空 data map 视同不在场"));
    }
    // 空串 sheetId 不与 address 冲突：地址域照常生效
    events.clear();
    bus.publish(QStringLiteral("pi"), QStringLiteral("steer.attention"),
                QVariantMap{
                    {QStringLiteral("sheetId"), QString()},
                    {QStringLiteral("address"), QStringLiteral("chan-2")},
                });
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 &&
                  ev.value(QStringLiteral("address")).toString() == QStringLiteral("chan-2") &&
                  !ev.contains(QStringLiteral("sheetId")),
              QStringLiteral("空串 sheetId 归一缺省（不与 address 冲突），address 照常在场"));
    }

    // ---- 6. 非字符串 summary / 非 map data 忽略该键（事件照发）----
    events.clear();
    bus.publish(QStringLiteral("pi"), QStringLiteral("steer.attention"),
                QVariantMap{
                    {QStringLiteral("summary"), 42},
                    {QStringLiteral("data"), QStringLiteral("not-a-map")},
                });
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 && ev.size() == 3 && !ev.contains(QStringLiteral("summary")) &&
                  !ev.contains(QStringLiteral("data")),
              QStringLiteral("非字符串 summary / 非 map data 忽略该键（事件照发）"));
    }
    // data 为数组同样非 map → 忽略
    events.clear();
    bus.publish(QStringLiteral("pi"), QStringLiteral("steer.attention"),
                QVariantMap{{QStringLiteral("data"), QVariantList{1, 2}}});
    {
        const QVariantMap ev = events.value(0);
        check(events.size() == 1 && !ev.contains(QStringLiteral("data")),
              QStringLiteral("data 为数组（非 map）忽略该键"));
    }

    // ---- 7. 多订阅者同收 ----
    QList<QVariantMap> second;
    const QMetaObject::Connection secondConn =
        QObject::connect(&bus, &EventBus::published, &bus,
                         [&second](const QVariantMap &event) { second.append(event); });
    events.clear();
    second.clear();
    bus.publish(QStringLiteral("pi"), QStringLiteral("steer.attention"),
                QVariantMap{{QStringLiteral("sheetId"), QStringLiteral("sheet-2")}});
    check(events.size() == 1 && second.size() == 1 && second.first() == events.first(),
          QStringLiteral("多订阅者同收同一信封"));
    QObject::disconnect(secondConn);

    // ---- 8. QML 单例纪律：引擎缓存同一实例，自行 new 得到的是新实例 ----
    // 宏路径（QML_ELEMENT + QML_SINGLETON 带默认构造）在 Qt 6.12 走 Constructor
    // 模式、create() 不可达（app_registry_test 同款实证）；此处以回调注册复刻引擎
    // 单例缓存，并对照证明纪律的理由：create() 每次 new 新实例，故 C++ 侧不得自行
    // new，须向引擎要同一份。
    QQmlEngine engine;
    qmlRegisterSingletonType<EventBus>("Steer", 1, 0, "EventBus",
                                       [](QQmlEngine *qmlEngine, QJSEngine *jsEngine) -> QObject * {
                                           return EventBus::create(qmlEngine, jsEngine);
                                       });
    auto *first =
        engine.singletonInstance<EventBus *>(QStringLiteral("Steer"), QStringLiteral("EventBus"));
    auto *secondInstance =
        engine.singletonInstance<EventBus *>(QStringLiteral("Steer"), QStringLiteral("EventBus"));
    check(first && first == secondInstance,
          QStringLiteral("引擎单例缓存：singletonInstance 两次取同一实例"));
    auto *manual = EventBus::create(&engine, nullptr);
    check(manual && manual != first,
          QStringLiteral("纪律理由：create() 自 new 是新实例（须向引擎要同一份）"));
    delete manual;

    // QML 可达性：QMetaObject::invokeMethod 调 Q_INVOKABLE publish（三参形态）
    QList<QVariantMap> singletonEvents;
    QObject::connect(
        first, &EventBus::published, first,
        [&singletonEvents](const QVariantMap &event) { singletonEvents.append(event); });
    const QVariantMap qmlOptions{{QStringLiteral("sheetId"), QStringLiteral("s-qml")}};
    const bool invoked = QMetaObject::invokeMethod(
        first, "publish", Q_ARG(QString, QStringLiteral("pi")),
        Q_ARG(QString, QStringLiteral("steer.attention")), Q_ARG(QVariantMap, qmlOptions));
    check(invoked && singletonEvents.size() == 1 &&
              singletonEvents.value(0).value(QStringLiteral("name")).toString() ==
                  QStringLiteral("steer.attention") &&
              singletonEvents.value(0).value(QStringLiteral("appId")).toString() ==
                  QStringLiteral("pi") &&
              singletonEvents.value(0).value(QStringLiteral("sheetId")).toString() ==
                  QStringLiteral("s-qml") &&
              singletonEvents.value(0).value(QStringLiteral("time")).toLongLong() > 0,
          QStringLiteral("QMetaObject::invokeMethod 调 publish → 信封发出"));

    qDebug().noquote() << (s_failures == 0 ? QStringLiteral("ALL PASS")
                                           : QStringLiteral("%1 FAILURES").arg(s_failures));
    return s_failures == 0 ? 0 : 1;
}