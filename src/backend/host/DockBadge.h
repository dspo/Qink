#pragma once

#include <QtQml/qqml.h>

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>

class QQmlEngine;
class QJSEngine;

namespace steer::host {

// 宿主 dock / 应用图标徽标平台落地层（issues-1207 issue_2，docs/subapp-framework.md §5.10）：
// 策略（计数口径 / 何时计入）在 QML（ShellStore.updateAttentionBadge：AttentionRegistry
// 中「当前对用户不可见」的注意力条目数）；本类只做平台写入与自检探针。
//
// macOS 走 NSApp.dockTile.badgeLabel（Obj-C++：本 .cpp 在 APPLE 下以
// -x objective-c++ 编译，照 NativeFolderPicker / SystemNotifier 先例）；其它平台
// supported=false（setCount 空操作；显示到对应平台再议）。
//
// 计数呈现：count <= 0 → 清除（nil）；0 < count <= 99 → 数字；count > 99 → 「99+」。
//
// 自检探针：STEER_SELFTEST=1 下不写真实 NSApp.dockTile，改记录 records()
//（{ action: "setCount", count, label }）。真机验收（Dock 图标徽标）不走探针。
//
// QML 单例纪律与 AppRegistry / EventBus / SystemNotifier 同款：带默认构造时引擎
// 不经 create() 直接实例化，C++ 侧取同一实例须向引擎要（QQmlEngine::singletonInstance）。
class DockBadge : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 本平台是否有 dock 徽标落地层（macOS true；其它平台 false → setCount 空操作）
    Q_PROPERTY(bool supported READ supported CONSTANT)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit DockBadge(QObject *parent = nullptr);
    ~DockBadge() override;

    bool supported() const;

    // 设置徽标计数：<=0 清除；>99 显示「99+」；其余数字。仅 GUI 线程。
    // 平台写入按最近一次 label 去重（同值不重复写 NSDockTile）。
    Q_INVOKABLE void setCount(int count);

    // ---- 自检探针（STEER_SELFTEST 下记录；simulate 不需要：无系统回调）----
    Q_INVOKABLE QVariantList records() const;
    Q_INVOKABLE void clearRecords();

signals:
    void recordsChanged();

private:
    void appendRecord(const QVariantMap &record);

    QVariantList m_records;
    // STEER_SELFTEST=1：探针模式（不写真实 NSApp），构造时读一次
    bool m_probe = false;
    // 最近一次写到平台的 label（去重；空串 = 已清除）
    QString m_lastLabel;
};

}  // namespace steer::host