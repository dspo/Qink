#pragma once

#include <QtQml/qqml.h>

#include <QObject>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <memory>

class QQmlEngine;
class QJSEngine;

namespace steer::host {

// 系统通知平台落地层（issues-1208 issue_6，docs/subapp-framework.md §5.9）：
// 策略（何时发 / 文案 / 点击定位 / 内联回复路由）在 QML HostNotifier；本类只做
// 平台投递与系统回调回传（activated / replied）。
//
// macOS 走 UNUserNotificationCenter（Obj-C++：本 .cpp 在 APPLE 下以
// -x objective-c++ 编译，照 NativeFolderPicker 先例）；其它平台 supported=false
// （策略层降级：终端 OSC 保留既有 tray 气泡、事件通知不发）。
//
// 自检探针：STEER_SELFTEST 下不触碰真实通知中心（不弹授权框、不投递），改为
// 记录 records()（notify / cancel），并以 simulateActivate / simulateReply 驱动
// 同一条 activated / replied 回调路径。真机验收（UNUserNotificationCenter 真
// 横幅 / 回复 / 定位）不走探针。
//
// QML 单例纪律与 AppRegistry / EventBus 同款：带默认构造时引擎不经 create()
// 直接实例化，C++ 侧取同一实例须向引擎要（QQmlEngine::singletonInstance），
// 不得自行 new。
class SystemNotifier : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 本平台是否有系统通知落地层（macOS true；其它平台 false → 策略层降级）
    Q_PROPERTY(bool supported READ supported CONSTANT)

public:
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    explicit SystemNotifier(QObject *parent = nullptr);
    ~SystemNotifier() override;

    bool supported() const;

    // 发一条本地通知：identifier 固定（同 id 替换已投递的那条 / 待投递的队列
    // 条目——唯一性由策略层保证）；withReply=true 挂「回复」文本输入动作（内联
    // 回复）。授权懒请求（首次 notify）；未授权/被拒 → 丢弃（告警一次）。
    // 仅 GUI 线程。
    Q_INVOKABLE void notify(const QString &identifier, const QString &title, const QString &body,
                            bool withReply = false);
    // 撤下同 id 的已投递 / 待投递通知（注意解除、来源关闭）
    Q_INVOKABLE void cancel(const QString &identifier);

    // ---- 自检探针（STEER_SELFTEST 下 records 才记录；simulate* 恒可调）----
    // 调用记录：{ action: "notify", identifier, title, body, withReply } /
    //           { action: "cancel", identifier }
    Q_INVOKABLE QVariantList records() const;
    Q_INVOKABLE void clearRecords();
    // 模拟系统回调（点击通知正文 / 内联回复），走同一条 activated / replied 路径
    Q_INVOKABLE void simulateActivate(const QString &identifier);
    Q_INVOKABLE void simulateReply(const QString &identifier, const QString &text);

signals:
    // 用户点击通知（默认动作）
    void activated(const QString &identifier);
    // 用户在通知上内联回复（文本）
    void replied(const QString &identifier, const QString &text);
    void recordsChanged();

private:
    void appendRecord(const QVariantMap &record);

    struct Impl;
    std::unique_ptr<Impl> m_impl;
    QVariantList m_records;
    // STEER_SELFTEST=1：探针模式（不碰真实通知中心），构造时读一次
    bool m_probe = false;
};

}  // namespace steer::host