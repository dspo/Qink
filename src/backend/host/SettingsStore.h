#pragma once

#include <QtQml/qqml.h>

#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

namespace steer::host {

class AppRegistry;

// settings.json 的写者（docs/subapp-framework.md §5.5/§10）：补既有
// ~/.steer/settings.json 共享契约缺失的写者，不另立第二权威（§10.3）。
// 读侧是 pi-harness 装配层（raw["disabledExtensions"] 只认顶层、未知键宽容，
// pi-harness/src/settings.ts）；宿主是唯一写者，sidecar 只读——无写竞争。
//
// 映射规则（可执行规则而非意图，二轮 P1-1）：
//   - 字段声明 topLevel:true → 读写 settings.json 根键 <key>（pi 的
//     disabledExtensions：读者只认顶层，错位静默失效）；
//   - 其余字段 → 读写 <appId>.<key>（浅合并，分区内其余键原样保留）。
// 写纪律：read-modify-write 保留全部未知键（手工编辑与其他写者遗留是合理
// 输入）；写前按 schema 校验（type/enumValues 值域/min/max/string-set 元素
// 值域），任一失败整体拒绝不落盘；QSaveFile 原子换名（Workspaces::writeJson
// 同款事务纪律）；成功 emit settingsChanged(appId)。
// 读宽容（读者同款契约）：文件缺失/坏 JSON/非对象根 → get 取 schema default、
// set 从空对象重建；声明字段现值类型/值域不合也回落 default（与 pi-harness
// 忽略坏字段同一解释口径）。
//
// QML 单例纪律与 AppRegistry 同款：带默认构造时引擎不经
// create() 直接实例化，C++ 侧取同一实例须向引擎要（QQmlEngine::singletonInstance），
// 不得自行 new。schema 经引擎 AppRegistry 单例懒取（SidecarPlugin::declarations
// 同款纪律），不自行 new 第二份注册表。
class SettingsStore : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    // QML 单例入口。注意：本类带默认构造时引擎不经过 create() 直接实例化，
    // C++ 侧要用同一实例须向 QML 引擎要（QQmlEngine::singletonInstance），
    // 不要自行 new——否则会出现两份写者（AppRegistry 同款纪律）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    // 生产形态：状态根 STEER_STATE_ROOT 或 ~/.steer（与 Workspaces / SidecarProcess 的
    // STEER_STATE_DIR 注入同源）；schema 懒取自引擎 AppRegistry 单例
    explicit SettingsStore(QObject *parent = nullptr);

    // headless 直驱形态（settings_store_test）：显式 schema + 状态根，不依赖
    // 引擎/qrc，临时目录隔离（parseManifests 抽自由函数供测试直驱同款理由）
    SettingsStore(const QVariantList &sections, const QString &stateRoot,
                  QObject *parent = nullptr);

    // 该应用分区字段现值（扁平 key→value，跨该应用全部分区声明）；缺失/坏值
    // 取 schema default。无分区声明的 appId 返回空 map
    Q_INVOKABLE QVariantMap get(const QString &appId) const;

    // 按 schema 校验后 read-modify-write 原子落盘，成功 emit settingsChanged。
    // 校验失败/写失败返回 false（不落盘不发信号）；无分区声明的 appId 拒绝
    // （无 schema 不写）
    Q_INVOKABLE bool set(const QString &appId, const QVariantMap &patch);

signals:
    void settingsChanged(const QString &appId);

private:
    // schema 来源：显式注入（headless）或引擎 AppRegistry 单例懒取（生产）
    QVariantList sections() const;
    QString filePath() const;

    // mutable：get() const 里的懒取缓存（AppRegistry 启动后静态，指针缓存即可）
    mutable QPointer<AppRegistry> m_registry;
    QVariantList m_sections;
    bool m_explicitSchema = false;
    QString m_root;
};

}  // namespace steer::host