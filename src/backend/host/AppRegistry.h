#pragma once

#include <QtQml/qqml.h>

#include <QByteArray>
#include <QHash>
#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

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
    // title?, glyph?, readOnly?, appId}（title/glyph/readOnly 仅声明了才有；
    // appId 是归属应用）。surface 对象逐字带出，WebAppSheet 按 contains 判缺省
    QHash<QString, QVariantMap> surfaceByKind;
    // 带 settings 的应用分区声明（扁平化，每条含 appId：{appId, id, title, fields}）
    QVariantList settingsSections;
};

// fail-safe 解析（docs/subapp-framework.md §4.3/§5.1）：深度校验在 configure 期
//（TypeBox）已做，运行时只兜底——整体非法（JSON 解析失败/非对象/apps 非数组）
// → 空注册表 + qWarning（全部 kind 走兜底）；单份应用非法（缺必填/类型错/kind
// 撞名）→ 该应用禁用 + qWarning，其余应用不受影响，外壳不崩。
ManifestData parseManifests(const QByteArray &json);

// devSurfaces 的纯过滤（docs/subapp-framework.md §5.1 开发态入口）：仅开发态
//（manifest runtime.devOnly === true）应用的 surface 清单，每条
// {appId, kind, title?, glyph?, hosting}，按 manifest 声明序；title/glyph
// 仅 surface 声明了才有。抽成自由函数供 headless 测试直驱（qrc 不可运行时
// 注入，与 parseManifests 同款纪律）；AppRegistry::devSurfaces 即本函数
QVariantList devSurfaces(const ManifestData &data);

// manifest 的运行时读侧（docs/subapp-framework.md §5.1）：构造时读
// qrc:/steer/apps/manifests.json（configure 期聚合生成，任务一），启动后静态，
// 无 NOTIFY。QML 单例纪律（与 AppRegistry 外的各单例同款）：带默认构造时引擎不经 create()
// 直接实例化，C++ 侧取同一实例须向引擎要（QQmlEngine::singletonInstance），
// 不得自行 new。
class AppRegistry : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 开发态入口的门（issues-1210 issue_2 §5「仅开发态」）：env STEER_DEV_MENU=1 时
    // 为 true，宿主据此显示「开发」菜单（devSurfaces 的入口）；release 用户不见。
    // 启动读一次、不随运行时变，故 CONSTANT
    Q_PROPERTY(bool devMenu READ devMenu CONSTANT)

public:
    // QML 单例入口。注意：本类带默认构造时引擎不经过 create() 直接实例化，
    // C++ 侧要用同一实例须向 QML 引擎要（QQmlEngine::singletonInstance），
    // 不要自行 new——否则会出现两份注册表（QML 单例通例）。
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

    // 开发态菜单开关（STEER_DEV_MENU=1）
    bool devMenu() const { return m_devMenu; }

    // 仅开发态（manifest runtime.devOnly === true）应用的 surface 清单，供宿主
    // 「开发」菜单逐项开页签（issues-1210 issue_2 §5：演示 sub-app 不进常规
    // 「新建」菜单，也不随包发布——打包脚本按同一声明跳过）。每条
    // {appId, kind, title?, glyph?, hosting}，按 manifest 声明序；title/glyph
    // 仅 surface 声明了才有（与 surfaceByKind 同款可选性）。无 devOnly 应用 → 空
    Q_INVOKABLE QVariantList devSurfaces() const;

private:
    ManifestData m_data;
    bool m_devMenu = false;
};

}  // namespace steer::host