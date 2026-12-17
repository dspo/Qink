#pragma once

#include <QtQml/qqml.h>

#include <QObject>
#include <QString>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

namespace steer::host {

// 宿主事件/事实面（issues-1208 issue_7，docs/subapp-framework.md §5.8）：子应用
// 向宿主广播「发生了一件事」的单向口。v1 是边沿事实面，不是跨应用消息总线
//（无 sidecar 订阅、无寻址投递、无重放/持久化）：同线程同步发信号，不排队；
// 仅 GUI 线程调用。订阅断连由 Qt 信号自然处理。
//
// 事件信封字段同 @steer/protocol 的 FrameworkEvent（单源在
// framework/protocol/src/events.ts）：name / appId / sheetId? / address? /
// summary? / time / data?。time 由本入口盖戳（不上线、不由调用方给）；来源分域
// 至多一个在场（sheetId = 进程内子应用，address = sidecar 频道）。
//
// QML 单例纪律与 AppRegistry / SettingsStore 同款：带默认构造时引擎不经
// create() 直接实例化，C++ 侧取同一实例须向引擎要（QQmlEngine::singletonInstance），
// 不得自行 new——否则会出现两份总线。QML 订阅：
//   Connections { target: EventBus; function onPublished(ev) { … } }
// C++：connect(bus, &EventBus::published, …)。
class EventBus : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    // QML 单例入口。注意：本类带默认构造时引擎不经过 create() 直接实例化，
    // C++ 侧要用同一实例须向 QML 引擎要（QQmlEngine::singletonInstance），
    // 不要自行 new——否则会出现两份总线（AppRegistry 同款纪律）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit EventBus(QObject *parent = nullptr);

    // 发布一条事件（仅 GUI 线程；同线程同步 emit published）。
    // appId = 来源应用 manifest id（宿主断言，必填）；name 必填，以 "steer." 开头
    // 的保留前缀词只能取框架封闭集（FRAMEWORK_EVENTS 的 C++ 镜像在 EventBus.cpp），
    // 其余自定义名原样透传（总线不按非 steer. 名称过滤，订阅者按名过滤）。
    // options 只认 { sheetId?, address?, summary?, data? }——appId/name/time 等
    // 其余键一律忽略（不能经 options 覆写身份/时间）。校验失败一律 qWarning +
    // 丢弃（不发信号、不发半截事件）：空 appId/name、未登记 steer.*、sheetId 与
    // address 同时非空（来源域互斥）。空串 sheetId/address 归一为缺省；summary
    // 非字符串忽略该键；data 非 map 忽略该键（空 map 视同不在场）。
    Q_INVOKABLE void publish(const QString &appId, const QString &name,
                             const QVariantMap &options = {});

signals:
    // 事件信封（字段同 @steer/protocol FrameworkEvent；只带在场键）：
    // { name, appId, sheetId?, address?, summary?, time, data? }
    void published(const QVariantMap &event);
};

}  // namespace steer::host