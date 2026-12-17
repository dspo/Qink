#pragma once

#include <QtQml/qqml.h>

#include <QHash>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <optional>

#include "SidecarDeclarations.h"
#include "SidecarProcess.h"
#include "host/EventBus.h"

class QQmlEngine;
class QJSEngine;

namespace steer::plugin {

// qink-plugin-shell：sidecar 类子应用前后端通信的宿主插件入口（issues-1210
// issue_2；参考 Tauri v2 tauri-plugin-shell）。只做与传递有关的事——监管进程、
// 握手、切分消息、按地址投递；不实现功能，不看消息内容（issue_2 §2.5）。
// 两种进程级句柄模型（§2.1，按 manifest runtime.singleton 声明）：
//   - instance(appId)：单实例，宿主监管、进程内唯一、懒建；父为本插件
//   - spawn(appId, options)：多实例，前端每次启动一个；无父，有引擎时
//     JavaScriptOwnership（前端自管生命周期，析构即 stop）
// 声明是可执行 sidecar 的白名单：manifest 没声明的无从启动（§2.6）。
// 权限：唯一闸门 permit()，全部可执行操作经它一处，v1 恒放行（设计口子）。
//
// QML 单例纪律与 AppRegistry 同款：带默认构造时引擎不经 create()
// 直接实例化，C++ 侧要用同一实例须向 QML 引擎要
//（QQmlEngine::singletonInstance），不要自行 new——否则会出现两份插件、两套
// 单实例句柄表。声明经引擎 AppRegistry 单例懒取（构造时 qmlEngine(this) 尚
// 不可用，首次需要时才要）；headless 测试经 setDeclarations 注入
class SidecarPlugin : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 插件 id（Tauri 命名惯例，日志/文档对得上）
    Q_PROPERTY(QString pluginId READ pluginId CONSTANT)
    // 最近一次失败的说明（instance/spawn 返回 nullptr 时读它）；成功即清空
    Q_PROPERTY(QString lastError READ lastError NOTIFY lastErrorChanged)

public:
    // QML 单例入口。注意：本类带默认构造时引擎不经过 create() 直接实例化，
    // C++ 侧要用同一实例须向 QML 引擎要（QQmlEngine::singletonInstance），
    // 不要自行 new——否则会出现两份插件、两套单实例句柄表（AppRegistry 同款纪律）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit SidecarPlugin(QObject *parent = nullptr);

    QString pluginId() const { return QStringLiteral("qink-plugin-shell"); }
    QString lastError() const { return m_lastError; }

    // 单实例：取宿主监管的进程级句柄（懒建、进程内唯一、父为本插件）；声明
    // 非 singleton / 未知 id → nullptr + lastError。经权限闸门 op "instance"
    Q_INVOKABLE SidecarProcess *instance(const QString &appId);

    // 多实例：每次启动一个新进程（无父；有引擎时 JavaScriptOwnership，析构
    // stop）；声明 singleton / 未知 id → nullptr + lastError。options 本期只认
    //   argv（字符串数组，显式 argv 不经 shell；追加在声明 argv 之后——声明
    //   目前无 argv 字段，故这就是全部参数）、cwd（工作目录，空 = 宿主当前
    //   目录）；已知键类型错 → nullptr + lastError，未知键告警忽略。
    // 经权限闸门 op "spawn"
    Q_INVOKABLE SidecarProcess *spawn(const QString &appId, const QVariantMap &options = {});

    // 已声明的 sidecar 应用 id（manifest 声明序）
    Q_INVOKABLE QStringList sidecarIds() const;

    // headless 测试注入（无引擎时 AppRegistry 不可得）；注入后不再向引擎懒取
    void setDeclarations(const QList<SidecarDeclaration> &declarations);

    // 宿主事件/事实面（issues-1208 issue_7 §6.2）：sidecar /host event op 的发布
    // 目标。引擎 EventBus 单例懒取并缓存 QPointer（declarations() 同款纪律）；
    // 引擎不可得时返回注入值或 nullptr（未注入 → nullptr，event 丢弃告警）
    steer::host::EventBus *eventBus() const;

    // headless 测试注入（无引擎时 EventBus 单例不可得；setDeclarations 同款）：
    // 注入后不再向引擎懒取
    void setEventBus(steer::host::EventBus *eventBus);

    // 权限口子（唯一闸门）：op ∈ {instance, spawn, channel.new, channel.get,
    // send, close, stop, event}；appId 是声明里的应用。句柄侧的操作经
    // SidecarProcess::permitted 转调到这里——将来加校验只改这一处
    bool permit(const QString &op, const QString &appId);

signals:
    void lastErrorChanged();

private:
    // 声明懒取（引擎 AppRegistry 单例 → parseSidecarDeclarations）；无引擎且未
    // 注入时为空表，且每次都再问一次引擎（注入/挂引擎可能发生在之后）。
    // mutable：sidecarIds() 等 const 读面也要能触发懒取
    const QList<SidecarDeclaration> &declarations() const;
    // 按 appId 找声明；未声明 → nullopt
    std::optional<SidecarDeclaration> declarationFor(const QString &appId);
    // 失败收口：置 lastError（总是通知，同值也发——绑定靠它重新求值）+ 返回 nullptr
    SidecarProcess *fail(const QString &error);
    void clearError();
    // 单实例句柄表惰性清理（QPointer：句柄随插件析构或被显式删除后留空槽）
    void sweepInstances();

    mutable bool m_declarationsLoaded = false;
    mutable QList<SidecarDeclaration> m_declarations;
    // EventBus 单例懒取缓存（mutable：eventBus() const 触发）+ headless 注入标记
    mutable QPointer<steer::host::EventBus> m_eventBus;
    bool m_eventBusInjected = false;
    QHash<QString, QPointer<SidecarProcess>> m_instances;
    QString m_lastError;
};

}  // namespace steer::plugin
