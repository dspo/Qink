// 自检 NOTIFY 组合：系统通知（issues-1208 issue_6）。
// 探针链：SystemNotifier（STEER_SELFTEST 探针模式：不碰真实通知中心，records 记
// notify/cancel，simulateActivate/simulateReply 驱动同一条回调路径）→ HostNotifier
// 策略 → 断言：前台 attention 走 host toast、后台 attention 发系统通知（同事实不
// 双弹）、attentionCleared 撤下、前台注意随后切后台补发（沿用事件 summary）、
// work* 仅后台、workFailed 文案取 summary、点击通知聚焦来源（attention 再跳 ask）、
// 内联回复经框架通知 steer.notificationReply 递回来源并消费 active、终端 OSC 总是
// 发（含前台）+ 1s 限流 + 点击聚焦、来源 sheet 关闭撤下 attention/work/terminal
// 全部通知、回前台补弹 toast 一次且手动关闭后窗口切换不重弹。offscreen 跑
//（macOS only；其它平台 SKIP）。
#include "selftest_util.h"
#include "host/SystemNotifier.h"

namespace SteerSelfTest {

namespace {

// 引擎单例取法（selftest_capabilities.cpp 同款纪律：向引擎要同一实例，不 new 第二份）
QObject *engineSingleton(QQuickItem *anchor, const char *name)
{
    QQmlEngine *engine = qmlEngine(anchor);
    if (!engine)
        return nullptr;
    const int tid = qmlTypeId("Steer", 1, 0, name);
    if (tid < 0)
        return nullptr;
    return engine->singletonInstance<QObject *>(tid);
}

} // namespace

int runNotify(QQuickWindow *window, QQuickItem *selfTest)
{
    Q_UNUSED(window)

    auto *sys = qobject_cast<steer::host::SystemNotifier *>(engineSingleton(selfTest, "SystemNotifier"));
    check(sys != nullptr, "NOTIFY：SystemNotifier 单例就位");
    if (!sys) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }
    if (!sys->supported()) {
        qDebug().noquote() << "SKIP  NOTIFY：本平台无系统通知落地层（当前仅 macOS）";
        return 0;
    }
    QObject *bus = engineSingleton(selfTest, "EventBus");
    check(bus != nullptr, "NOTIFY：EventBus 单例就位");
    if (!bus) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }

    const auto publish = [&](const QString &name, const QVariantMap &opts) {
        QMetaObject::invokeMethod(bus, "publish", Q_ARG(QString, QStringLiteral("selftest")),
                                  Q_ARG(QString, name), Q_ARG(QVariantMap, opts));
        pump(20);
    };
    const auto records = [&]() {
        return QJsonDocument::fromJson(call(selfTest, "notifyRecordsJson").toString().toUtf8()).array();
    };
    // 同 identifier 可能有多条记录（同 id 替换投递）：取最近一条
    const auto lastRecord = [&](const QJsonArray &arr, const QString &action,
                                const QString &identifier) {
        QJsonObject hit;
        for (const auto &v : arr) {
            const QJsonObject o = v.toObject();
            if (o.value(QStringLiteral("action")).toString() == action
                    && o.value(QStringLiteral("identifier")).toString() == identifier)
                hit = o;
        }
        return hit;
    };
    const auto countAction = [&](const QJsonArray &arr, const QString &action,
                                 const QString &identifier = QString()) {
        int n = 0;
        for (const auto &v : arr) {
            const QJsonObject o = v.toObject();
            if (o.value(QStringLiteral("action")).toString() != action)
                continue;
            if (!identifier.isEmpty() && o.value(QStringLiteral("identifier")).toString() != identifier)
                continue;
            ++n;
        }
        return n;
    };
    const auto toasts = [&]() {
        return QJsonDocument::fromJson(call(selfTest, "hostToastsJson").toString().toUtf8()).array();
    };
    const auto activeIds = [&]() {
        return QJsonDocument::fromJson(call(selfTest, "hostNotifierActiveJson").toString().toUtf8()).object();
    };

    // 夹具：两个 web sheet（B 活跃页签，A 隐藏）
    call(selfTest, "setupOneWeb");
    const QString cid = call(selfTest, "activeContainerId").toString();
    const QString sidA = call(selfTest, "firstSheetOfContainer", cid, {}, 1).toString();
    const QString sidB = call(selfTest, "openBrowserWithUrl",
                              QStringLiteral("about:blank"), {}, 1).toString();
    check(!sidA.isEmpty() && !sidB.isEmpty() && sidA != sidB,
          "NOTIFY：两个 web sheet 就位（B 活跃、A 隐藏）");
    call(selfTest, "clearHostToasts");
    call(selfTest, "setHostWindowActive", true, {}, 1);

    QVariantMap aOpts;
    aOpts.insert(QStringLiteral("sheetId"), sidA);

    // 1) 前台 attention → host toast，不发系统通知
    call(selfTest, "clearNotifyRecords");
    publish(QStringLiteral("steer.attention"), aOpts);
    check(toasts().size() == 1 && countAction(records(), QStringLiteral("notify")) == 0,
          "NOTIFY：前台 attention 走 host toast、不发系统通知");
    publish(QStringLiteral("steer.attentionCleared"), aOpts);
    check(toasts().isEmpty(), "NOTIFY：attentionCleared 撤下 toast");

    // 2) 后台 attention → 系统通知（带回复动作）、不弹 toast；cleared 撤下
    call(selfTest, "setHostWindowActive", false, {}, 1);
    call(selfTest, "clearNotifyRecords");
    publish(QStringLiteral("steer.attention"), aOpts);
    {
        const QJsonObject r = lastRecord(records(), QStringLiteral("notify"),
                                         QStringLiteral("attention:") + sidA);
        check(!r.isEmpty() && r.value(QStringLiteral("withReply")).toBool()
                  && !r.value(QStringLiteral("title")).toString().isEmpty()
                  && !r.value(QStringLiteral("body")).toString().isEmpty()
                  && toasts().isEmpty(),
              "NOTIFY：后台 attention 发系统通知（带回复动作）、不弹 toast");
    }
    publish(QStringLiteral("steer.attentionCleared"), aOpts);
    check(countAction(records(), QStringLiteral("cancel"),
                      QStringLiteral("attention:") + sidA) >= 1,
          "NOTIFY：后台 attentionCleared 撤下对应通知");

    // 3) 前台发起注意（带 summary）、随后切后台 → 转后台时补发系统通知（沿用 summary）
    call(selfTest, "setHostWindowActive", true, {}, 1);
    QVariantMap sOpts;
    sOpts.insert(QStringLiteral("sheetId"), sidA);
    sOpts.insert(QStringLiteral("summary"), QStringLiteral("1 个待答提问"));
    publish(QStringLiteral("steer.attention"), sOpts);
    call(selfTest, "clearNotifyRecords");
    call(selfTest, "setHostWindowActive", false, {}, 1);
    pump(30);
    {
        const QJsonObject r = lastRecord(records(), QStringLiteral("notify"),
                                         QStringLiteral("attention:") + sidA);
        check(!r.isEmpty()
                  && r.value(QStringLiteral("body")).toString() == QStringLiteral("1 个待答提问"),
              "NOTIFY：前台注意随后切后台 → 补发系统通知（沿用事件 summary）");
    }
    publish(QStringLiteral("steer.attentionCleared"), aOpts);

    // 4) work* 仅后台发系统通知；workFailed 文案取 summary
    call(selfTest, "clearNotifyRecords");
    publish(QStringLiteral("steer.workCompleted"), aOpts);
    {
        const QJsonObject r = lastRecord(records(), QStringLiteral("notify"),
                                         QStringLiteral("work:") + sidA);
        check(!r.isEmpty() && r.value(QStringLiteral("withReply")).toBool()
                  && !r.value(QStringLiteral("body")).toString().isEmpty(),
              "NOTIFY：后台 workCompleted 发系统通知（带回复动作）");
    }
    QVariantMap fOpts;
    fOpts.insert(QStringLiteral("sheetId"), sidA);
    fOpts.insert(QStringLiteral("summary"), QStringLiteral("boom"));
    publish(QStringLiteral("steer.workFailed"), fOpts);
    {
        const QJsonObject r = lastRecord(records(), QStringLiteral("notify"),
                                         QStringLiteral("work:") + sidA);
        check(r.value(QStringLiteral("body")).toString() == QStringLiteral("boom"),
              "NOTIFY：workFailed 文案取事件 summary");
    }
    call(selfTest, "setHostWindowActive", true, {}, 1);
    call(selfTest, "clearNotifyRecords");
    publish(QStringLiteral("steer.workCompleted"), aOpts);
    check(countAction(records(), QStringLiteral("notify")) == 0,
          "NOTIFY：前台 work* 不发系统通知");

    // 5) 点击通知：聚焦来源 sheet；attention 类并请求跳 ask 卡
    call(selfTest, "focusSheetProbe", sidB, {}, 1);
    check(!call(selfTest, "sheetShownInCanvas", sidA, {}, 1).toBool()
              && call(selfTest, "sheetShownInCanvas", sidB, {}, 1).toBool(),
          "NOTIFY：切到 sidB 后 sidA 隐藏");
    call(selfTest, "setHostWindowActive", false, {}, 1);
    call(selfTest, "clearNotifyRecords");
    publish(QStringLiteral("steer.attention"), aOpts);
    call(selfTest, "simulateNotificationActivate", QStringLiteral("attention:") + sidA, {}, 1);
    pump(20);
    check(call(selfTest, "sheetShownInCanvas", sidA, {}, 1).toBool()
              && call(selfTest, "pendingAskJump", sidA, {}, 1).toBool()
              && !activeIds().contains(QStringLiteral("attention:") + sidA),
          "NOTIFY：点击 attention 通知 → 聚焦来源 sheet + 请求跳 ask 卡（active 移除）");
    publish(QStringLiteral("steer.attentionCleared"), aOpts);

    // 6) 内联回复：聚焦 + 经框架通知 steer.notificationReply 递回来源页面（并消费 active）
    call(selfTest, "focusSheetProbe", sidB, {}, 1);
    call(selfTest, "setHostWindowActive", false, {}, 1);
    call(selfTest, "clearNotifyRecords");
    publish(QStringLiteral("steer.attention"), aOpts);
    call(selfTest, "simulateNotificationReply", QStringLiteral("attention:") + sidA,
         QStringLiteral("继续"), 2);
    pump(20);
    {
        const QJsonArray notes = QJsonDocument::fromJson(
            call(selfTest, "pendingNoticesJson", sidA, {}, 1).toString().toUtf8()).array();
        bool found = false;
        for (const auto &v : notes) {
            const QJsonObject o = v.toObject();
            if (o.value(QStringLiteral("name")).toString() == QLatin1String("steer.notificationReply")
                    && o.value(QStringLiteral("data")).toObject()
                           .value(QStringLiteral("text")).toString() == QStringLiteral("继续"))
                found = true;
        }
        check(found && call(selfTest, "sheetShownInCanvas", sidA, {}, 1).toBool()
                  && !activeIds().contains(QStringLiteral("attention:") + sidA),
              "NOTIFY：内联回复 → 聚焦 + steer.notificationReply{text} 递回来源；active 移除");
    }
    publish(QStringLiteral("steer.attentionCleared"), aOpts);

    // 7) 终端 OSC：总是发系统通知（含前台）、同 sheet 1s 限流、点击聚焦
    call(selfTest, "setHostWindowActive", true, {}, 1);
    call(selfTest, "focusSheetProbe", sidB, {}, 1);
    call(selfTest, "clearNotifyRecords");
    call3(selfTest, "notifyTerminal", sidA, QStringLiteral("构建"), QStringLiteral("完成"));
    pump(20);
    {
        const QJsonObject r = lastRecord(records(), QStringLiteral("notify"),
                                         QStringLiteral("terminal:") + sidA);
        check(!r.isEmpty() && r.value(QStringLiteral("title")).toString() == QStringLiteral("构建")
                  && r.value(QStringLiteral("body")).toString() == QStringLiteral("完成")
                  && !r.value(QStringLiteral("withReply")).toBool(),
              "NOTIFY：终端通知总是发系统通知（前台也发、无回复动作）");
    }
    call3(selfTest, "notifyTerminal", sidA, QStringLiteral("构建2"), QStringLiteral("完成2"));
    pump(10);
    check(countAction(records(), QStringLiteral("notify"),
                      QStringLiteral("terminal:") + sidA) == 1,
          "NOTIFY：同 sheet 终端通知 1s 限流");
    call(selfTest, "simulateNotificationActivate", QStringLiteral("terminal:") + sidA, {}, 1);
    pump(20);
    check(call(selfTest, "sheetShownInCanvas", sidA, {}, 1).toBool(),
          "NOTIFY：点击终端通知聚焦来源 sheet");

    // 8) 来源 sheet 真关闭 → 撤下该 sheet 的 attention / work / terminal 全部通知
    {
        const QString sidC = call(selfTest, "openBrowserWithUrl",
                                  QStringLiteral("about:blank"), {}, 1).toString();
        check(!sidC.isEmpty(), "NOTIFY：新建 sidC 用于关闭撤通知探针");
        QVariantMap cOpts;
        cOpts.insert(QStringLiteral("sheetId"), sidC);
        call(selfTest, "setHostWindowActive", false, {}, 1);
        call(selfTest, "clearNotifyRecords");
        publish(QStringLiteral("steer.attention"), cOpts);
        publish(QStringLiteral("steer.workCompleted"), cOpts);
        call3(selfTest, "notifyTerminal", sidC, QStringLiteral("终端"), QStringLiteral("完成"));
        pump(20);
        check(countAction(records(), QStringLiteral("notify"),
                          QStringLiteral("attention:") + sidC) >= 1
                  && countAction(records(), QStringLiteral("notify"),
                                 QStringLiteral("work:") + sidC) >= 1
                  && countAction(records(), QStringLiteral("notify"),
                                 QStringLiteral("terminal:") + sidC) >= 1,
              "NOTIFY：关闭前 attention/work/terminal 三通知就位");
        call(selfTest, "closeSheet", sidC, {}, 1);
        pump(30);
        check(countAction(records(), QStringLiteral("cancel"),
                          QStringLiteral("attention:") + sidC) >= 1
                  && countAction(records(), QStringLiteral("cancel"),
                                 QStringLiteral("work:") + sidC) >= 1
                  && countAction(records(), QStringLiteral("cancel"),
                                 QStringLiteral("terminal:") + sidC) >= 1,
              "NOTIFY：来源 sheet 关闭 → 撤下 attention/work/terminal 全部通知");
    }

    // 9a) 后台注意回前台补弹 toast 一次；手动关闭后窗口失活/激活不重弹
    {
        call(selfTest, "focusSheetProbe", sidB, {}, 1);
        call(selfTest, "setHostWindowActive", false, {}, 1);
        call(selfTest, "clearHostToasts");
        publish(QStringLiteral("steer.attention"), aOpts);
        call(selfTest, "setHostWindowActive", true, {}, 1);
        pump(20);
        const bool shown = toasts().size() == 1;
        call(selfTest, "dismissHostToast", "attention:" + sidA, {}, 1);
        pump(10);
        call(selfTest, "setHostWindowActive", false, {}, 1);
        pump(10);
        call(selfTest, "setHostWindowActive", true, {}, 1);
        pump(20);
        check(shown && toasts().isEmpty(),
              "NOTIFY：后台注意回前台补弹 toast 一次；手动关闭后窗口切换不重弹");
        publish(QStringLiteral("steer.attentionCleared"), aOpts);
    }
    // 9b) 前台注意手动关闭 toast 后切后台再回前台：不重弹
    {
        call(selfTest, "setHostWindowActive", true, {}, 1);
        call(selfTest, "clearHostToasts");
        publish(QStringLiteral("steer.attention"), aOpts);
        pump(10);
        call(selfTest, "dismissHostToast", "attention:" + sidA, {}, 1);
        pump(10);
        call(selfTest, "setHostWindowActive", false, {}, 1);
        pump(10);
        call(selfTest, "setHostWindowActive", true, {}, 1);
        pump(20);
        check(toasts().isEmpty(),
              "NOTIFY：前台注意手动关闭 toast 后，切后台再回前台不重弹");
        publish(QStringLiteral("steer.attentionCleared"), aOpts);
    }

    // 收尾
    call(selfTest, "setHostWindowActive", true, {}, 1);
    call(selfTest, "clearHostToasts");
    call(selfTest, "clearNotifyRecords");

    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

} // namespace SteerSelfTest