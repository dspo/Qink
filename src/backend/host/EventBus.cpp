#include "host/EventBus.h"
#include "boundary/qt_ownership.h"

#include <QDateTime>
#include <QDebug>
#include <QMetaType>
#include <QSet>

namespace steer::host {
namespace {

// 框架级事件名封闭集（保留前缀 "steer."）：单源在 framework/protocol/src/events.ts
// 的 FRAMEWORK_EVENTS——此处是宿主 C++ 侧的镜像，词汇增改必须两处同步。
// 事实分类见 events.ts 注释：attention 系列 = 可对账边沿（level-edge）；
// work 系列 = 一次性发生事实（occurrence）。
const QSet<QString> &frameworkEvents()
{
    static const QSet<QString> names = {
        QStringLiteral("steer.attention"),        // 来源现在需要用户注意
        QStringLiteral("steer.attentionCleared"), // 注意解除
        QStringLiteral("steer.workCompleted"),    // 一件工作正常落定
        QStringLiteral("steer.workFailed"),       // 一件工作以失败落定
    };
    return names;
}

// 可选字符串选项：只有 QString 才算在场；空串归一缺省，非字符串按缺省忽略
//（与 summary/data 的「非正确类型忽略该键」同口径）
QString optionString(const QVariantMap &options, const QString &key)
{
    const QVariant v = options.value(key);
    if (v.typeId() != QMetaType::QString)
        return {};
    return v.toString();
}

} // namespace

// 带默认构造的 QML_SINGLETON，引擎不经过 create() 直接实例化（与引擎自身
// 行为一致）；C++ 侧取单例须向 QML 引擎要，不要 new 第二份（QML 单例通例）
QObject *EventBus::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<EventBus>();
}

EventBus::EventBus(QObject *parent)
    : QObject(parent)
{
}

// 仅 GUI 线程调用：同线程同步 emit（不排队、不持久化、不重放）
void EventBus::publish(const QString &appId, const QString &name, const QVariantMap &options)
{
    if (appId.isEmpty()) {
        qWarning().noquote() << "EventBus: 丢弃事件：appId 为空（必填）";
        return;
    }
    if (name.isEmpty()) {
        qWarning().noquote() << "EventBus: 丢弃事件：name 为空（必填），appId =" << appId;
        return;
    }
    // "steer." 是保留前缀：只允许框架封闭集里的词，别的应用名不得冒充框架词汇
    if (name.startsWith(QLatin1String("steer.")) && !frameworkEvents().contains(name)) {
        qWarning().noquote() << "EventBus: 丢弃事件：未登记的框架事件名" << name
                             << "（steer. 为保留前缀），appId =" << appId;
        return;
    }

    // options 白名单：只认 sheetId / address / summary / data；appId / name / time
    // 一律忽略（身份由宿主断言、时间由入口盖戳，不得经 options 覆写）
    const QString sheetId = optionString(options, QStringLiteral("sheetId"));
    const QString address = optionString(options, QStringLiteral("address"));
    if (!sheetId.isEmpty() && !address.isEmpty()) {
        qWarning().noquote() << "EventBus: 丢弃事件：sheetId 与 address 同时非空（来源域互斥），name ="
                             << name << "appId =" << appId;
        return;
    }

    QVariantMap event;
    event.insert(QStringLiteral("name"), name);
    event.insert(QStringLiteral("appId"), appId);
    if (!sheetId.isEmpty())
        event.insert(QStringLiteral("sheetId"), sheetId);
    if (!address.isEmpty())
        event.insert(QStringLiteral("address"), address);
    const QVariant summary = options.value(QStringLiteral("summary"));
    if (summary.typeId() == QMetaType::QString)
        event.insert(QStringLiteral("summary"), summary);
    // time 由宿主入口盖戳（epoch ms），不上线
    event.insert(QStringLiteral("time"), QDateTime::currentMSecsSinceEpoch());
    const QVariant data = options.value(QStringLiteral("data"));
    if (data.typeId() == QMetaType::QVariantMap && !data.toMap().isEmpty())
        event.insert(QStringLiteral("data"), data);
    emit published(event);
}

} // namespace steer::host