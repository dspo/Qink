#pragma once

#include <QByteArray>
#include <QHash>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <QtQml/qqml.h>

class QQmlEngine;
class QJSEngine;

namespace steer::host {

// manifest 运行时读侧的解析结果（纯数据，无 QObject 树）：有效应用的完整
// manifest + kind→surface spec 索引 + 设置分区声明。抽成自由函数供 headless
// 测试直驱（qrc 不可运行时注入，坏 manifest 的 fail-safe 经此函数验证）。
struct ManifestData {
    // 有效应用的完整 manifest（JSON→QVariant，字段逐字保持）
    QVariantList apps;
    // kind → surface spec：{kind, hosting, restore, termination, graceMs,
    // title?, glyph?, appId}（title/glyph 仅声明了才有；appId 是归属应用）
    QHash<QString, QVariantMap> surfaceByKind;
    // 带 settings 的应用分区声明（扁平化，每条含 appId：{appId, id, title, fields}）
    QVariantList settingsSections;
};

// fail-safe 解析（docs/subapp-framework.md §4.3/§5.1）：深度校验在 configure 期
//（TypeBox）已做，运行时只兜底——整体非法（JSON 解析失败/非对象/apps 非数组）
// → 空注册表 + qWarning（全部 kind 走兜底）；单份应用非法（缺必填/类型错/kind
// 撞名）→ 该应用禁用 + qWarning，其余应用不受影响，外壳不崩。
ManifestData parseManifests(const QByteArray &json);

// manifest 的运行时读侧（docs/subapp-framework.md §5.1）：构造时读
// qrc:/steer/apps/manifests.json（configure 期聚合生成，任务一），启动后静态，
// 无 NOTIFY。QML 单例纪律与 PiSessionLink 同款：带默认构造时引擎不经 create()
// 直接实例化，C++ 侧取同一实例须向引擎要（QQmlEngine::singletonInstance），
// 不得自行 new。
class AppRegistry : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    // QML 单例入口。注意：本类带默认构造时引擎不经过 create() 直接实例化，
    // C++ 侧要用同一实例须向 QML 引擎要（QQmlEngine::singletonInstance），
    // 不要自行 new——否则会出现两份注册表（PiSessionLink 同款纪律）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit AppRegistry(QObject *parent = nullptr);

    // kind → surface spec。未知 kind 兜底与现 SheetRegistry.qml default 分支
    // 逐字一致：{kind, hosting:"qml", restore:"manual", termination:"immediate",
    // graceMs:0}——无 title/glyph（读侧兜底归 ShellStore，不在这里）
    Q_INVOKABLE QVariantMap surfaceSpec(const QString &kind) const;

    // appId → 完整 manifest（未知 appId 返回空 map）
    Q_INVOKABLE QVariantMap app(const QString &appId) const;

    // 全部有效应用的完整 manifest（声明序）
    Q_INVOKABLE QVariantList apps() const;

    // 带 settings schema 的应用分区声明（每条含 appId，SettingsWindow 渲染用）
    Q_INVOKABLE QVariantList settingsSections() const;

    // appId → metrics 声明数组（无声明/未知 appId 返回空列表）
    Q_INVOKABLE QVariantList metricDecls(const QString &appId) const;

private:
    ManifestData m_data;
};

} // namespace steer::host