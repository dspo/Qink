// 自检 SHELL_PLUGIN 组合：算式演示 sheet（kind calc）经 qink-plugin-shell 端到端
//（issues-1210 issue_2 §6）。QML 前端 CalcSheet × Bun sidecar demos/shell-calc：
// 开发态入口（devMenu / devSurfaces → macOS 原生「开发」菜单与非 mac 兜底菜单，
// 本组直接触发两条菜单项开页签）；多实例 spawn + 公共频道一行算式换一行结果；
// 关页签 → 进程随 body 析构 stop、无残留；程序不可用的失败路径与换回后的恢复。
// 纯 headless 生命周期组，断言在模型/桥层，offscreen 跑。
// 需要 demos/shell-calc/dist/calc 已构建（bun run build:calc）——未构建时首条求值
// 等不到结果，FAIL 行附提示。STEER_DEV_MENU=1 由 main.cpp 自检分支置（AppRegistry
// 单例在 Main 装载时构造，env 必须先于它）。
#include "selftest_util.h"

#include <QQmlListReference>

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

// 失败诊断：body 的 lastError（非空即后端自报的原因）；「backend program not
// found」= 开发树产物缺失，直接给出构建命令
QString failureHint(QQuickItem *body)
{
    if (!body)
        return QStringLiteral("（body 不在）");
    const QString err = body->property("lastError").toString();
    if (err.isEmpty())
        return QStringLiteral("（lastError 为空：应答未到达）");
    if (err.contains(QLatin1String("not found")))
        return QStringLiteral("（%1；先在仓库根 bun run build:calc）").arg(err);
    return QStringLiteral("（%1）").arg(err);
}

// 历史里含「expr = want」一行（结果以 want 开头即可：错误文案带原因）
bool historyHasLine(QQuickItem *body, const QString &expr, const QString &want)
{
    if (!body)
        return false;
    const QStringList lines = call(body, "historyText").toString().split(QLatin1Char('\n'));
    for (const QString &line : lines) {
        if (line.startsWith(expr + QStringLiteral(" = ") + want))
            return true;
    }
    return false;
}

// 常驻层第一个 kind calc 的 sheet id（菜单触发后 C++ 侧轮询拿到新页签）
QString firstCalcSheetId(QQuickItem *selfTest)
{
    const QJsonArray ids = QJsonDocument::fromJson(
        call(selfTest, "openSheetIdsJson").toString().toUtf8()).array();
    for (const QJsonValue &v : ids) {
        if (v.toString().startsWith(QLatin1String("calc:")))
            return v.toString();
    }
    return QString();
}

// 触发 Controls Menu 的第 index 个条目（StyledMenuItem 的程序化触发面 trigger()）
bool triggerControlsMenuItem(QObject *menu, int index)
{
    if (!menu)
        return false;
    // Menu::itemAt(int) 的签名是 int → QQuickItem*：形参类型须逐字匹配
    QQuickItem *item = nullptr;
    if (!QMetaObject::invokeMethod(menu, "itemAt", Q_RETURN_ARG(QQuickItem *, item),
                                   Q_ARG(int, index)))
        return false;
    if (!item || !QMetaObject::invokeMethod(item, "trigger")) {
        qWarning() << "selftest: Controls 菜单条目触发失败：itemAt" << index << "=" << item
                   << "item 类型 =" << (item ? item->metaObject()->className() : "<null>");
        return false;
    }
    return true;
}

} // namespace

int runShellPlugin(QQuickWindow *window, QQuickItem *selfTest)
{
    // ---- 0. 开发态入口：门开 + 清单含 calc + macOS 原生「开发」菜单就位 ----
    QObject *registry = engineSingleton(selfTest, "AppRegistry");
    check(registry != nullptr, "SHELL_PLUGIN：AppRegistry 单例就位");
    if (!registry) {
        qDebug().noquote() << "SELFTEST FAILED";
        return 1;
    }
    check(registry->property("devMenu").toBool(),
          "开发菜单：STEER_DEV_MENU=1 下 devMenu 门开");
    QVariantList devSurfaces;
    QMetaObject::invokeMethod(registry, "devSurfaces", Q_RETURN_ARG(QVariantList, devSurfaces));
    bool hasCalc = false;
    for (const QVariant &entry : devSurfaces) {
        const QVariantMap s = entry.toMap();
        if (s.value(QStringLiteral("kind")).toString() == QLatin1String("calc")
            && s.value(QStringLiteral("appId")).toString() == QLatin1String("calc")) {
            hasCalc = true;
        }
    }
    check(hasCalc, "开发菜单：devSurfaces 含 calc（算式演示，runtime.devOnly）");
    // Qt.labs.platform 的 Menu 在 offscreen 下同样构造（Loader 只按 os 判）；
    // items 是它的条目表（QQmlListProperty，C++ 读用 QQmlListReference 而非
    // property().toList()——后者对非 QVariantList 恒空）——动态 addItem 的条目须真挂上
    QObject *devMenu = findNamedObject(window, QStringLiteral("devMenu"));
    const QQmlListReference devItems = devMenu
        ? QQmlListReference(devMenu, "items") : QQmlListReference();
    const int devItemCount = devItems.isReadable() ? devItems.count() : -1;
    check(devMenu != nullptr, "开发菜单：macOS 原生菜单就位（objectName devMenu）");
    check(devItemCount == devSurfaces.size(),
          QStringLiteral("开发菜单：条目数 == devSurfaces 数（%1，实得 %2）").arg(devSurfaces.size()).arg(devItemCount));
    if (devItemCount > 0) {
        QObject *first = qobject_cast<QObject *>(devItems.at(0));
        check(first && first->property("text").toString() == QStringLiteral("算式演示"),
              "开发菜单：首项标题 == manifest surface.title");
    }
    // 非 mac 兜底菜单栏的「开发」菜单（Repeater 生成）：本机也可能同时存在，
    // 条目按 kind 核对（count 是 Controls Menu 的条目数）
    QObject *devMenuControls = findNamedObject(window, QStringLiteral("devMenuControls"));
    check(devMenuControls && devMenuControls->property("count").toInt() == devSurfaces.size(),
          "开发菜单：Controls 兜底形态条目就位（objectName devMenuControls）");

    // ---- 1. 菜单即入口：触发原生菜单首项 → 开 calc 页（真实用户路径）----
    // 自检起步无活动容器：openDevSurface 走 createContainerWithPage 分支（先铸容器）
    check(call(selfTest, "activeContainerId").toString().isEmpty(), "前置：无活动容器");
    QObject *nativeItem = devItemCount > 0 ? qobject_cast<QObject *>(devItems.at(0)) : nullptr;
    if (nativeItem)
        QMetaObject::invokeMethod(nativeItem, "triggered");
    QString calcId;
    const bool opened = nativeItem && waitUntil([&] {
        calcId = firstCalcSheetId(selfTest);
        return !calcId.isEmpty();
    }, 5000);
    check(opened && !call(selfTest, "activeContainerId").toString().isEmpty(),
          "开发菜单：触发原生「算式演示」项 → 铸容器 + 开 calc 页");
    check(!calcId.isEmpty()
              && call(selfTest, "sheetKind", calcId, {}, 1).toString() == QLatin1String("calc"),
          "注册：kind calc 登记（handle）");
    const QJsonObject spec = QJsonDocument::fromJson(
        call(selfTest, "sheetSpecJson", QStringLiteral("calc"), {}, 1).toString().toUtf8()).object();
    check(spec["hosting"].toString() == QLatin1String("qml")
              && spec["restore"].toString() == QLatin1String("never")
              && spec["termination"].toString() == QLatin1String("immediate")
              && spec["graceMs"].toInt() == 0,
          "注册：qml 承载 / restore never / immediate(0)");
    check(call(selfTest, "hasOpenSheet", calcId, {}, 1).toBool(), "注册：常驻层登记（openSheetsModel）");
    // 页签名由 manifest 的 title 铸（ShellStore.kindSpecs ← AppRegistry.apps）
    // createContainerWithPage 铸页签名用 manifest title 不编号（「对话」「Web 浏览器」同款）
    check(call(selfTest, "sheetTitle", calcId, {}, 1).toString() == QStringLiteral("算式演示"),
          "注册：页签名取 manifest title（算式演示）");

    // ---- 2. body 就位：句柄已铸、进程未起（懒启动：首条出站帧才拉进程）----
    QPointer<QQuickItem> body = findSheetBody(window, QStringLiteral("calcSheet"), calcId);
    const bool bodyReady = body || waitUntil([&] {
        body = findSheetBody(window, QStringLiteral("calcSheet"), calcId);
        return body != nullptr;
    });
    check(bodyReady && body, "body 就位（calcSheet）");
    QObject *proc = body ? body->property("proc").value<QObject *>() : nullptr;
    check(proc != nullptr, "body：SidecarPlugin.spawn 铸出进程级句柄（非空）");
    check(body && !body->property("backendReady").toBool()
              && body->property("lastError").toString().isEmpty(),
          "body：进程未起（懒启动）、无失败");

    // ---- 3. 求值往返：首条触发登录环境探针 + 拉进程 + hello 握手，宽限给足 ----
    auto evaluate = [&](const QString &expr, const QString &want) {
        const bool sent = call(body.data(), "evaluate", expr, {}, 1).toBool();
        check(sent, QStringLiteral("evaluate(\"%1\") 发出").arg(expr));
        // 结果到达或后端自报失败（未构建等）即停，不让坏环境白等满宽限
        const bool settled = waitUntil([&] {
            return historyHasLine(body.data(), expr, want)
                || !body->property("lastError").toString().isEmpty();
        }, 20000);
        const bool ok = settled && historyHasLine(body.data(), expr, want);
        check(ok, QStringLiteral("evaluate(\"%1\") → \"%2\"%3")
                       .arg(expr, want, ok ? QString() : failureHint(body.data())));
        return ok;
    };
    evaluate(QStringLiteral("1 + 2 * 3"), QStringLiteral("7"));
    evaluate(QStringLiteral("(2 + 3) * 4"), QStringLiteral("20"));
    evaluate(QStringLiteral("-5 / 2"), QStringLiteral("-2.5"));
    evaluate(QStringLiteral("1 /"), QStringLiteral("错误"));

    // 握手完成后：running + pid 可探（processGone 的锚）
    check(body && body->property("backendReady").toBool(), "后端：握手后 running（backendReady）");
    check(proc && proc->property("running").toBool() && body->property("lastResult").toString() != "",
          "后端：proc.running 且 lastResult 已更新");
    const qint64 pid = proc ? proc->property("pid").toLongLong() : -1;
    check(pid > 0, "后端：pid 可探（processGone 锚）");

    // 历史四行按序、等宽一条一行；最近结果 = 末行
    const QStringList lines = call(body.data(), "historyText").toString().split(QLatin1Char('\n'));
    check(lines.size() == 4
              && lines.at(0) == QLatin1String("1 + 2 * 3 = 7")
              && lines.at(1) == QLatin1String("(2 + 3) * 4 = 20")
              && lines.at(2) == QLatin1String("-5 / 2 = -2.5")
              && lines.at(3).startsWith(QStringLiteral("1 / = 错误")),
          "历史：四行「算式 = 结果」按序（historyText）");
    check(body->property("lastResult").toString().startsWith(QStringLiteral("错误")),
          "历史：lastResult == 末行结果（错误文案）");
    // 空输入不发：历史不增
    check(!call(body.data(), "evaluate", QStringLiteral("   "), {}, 1).toBool()
              && call(body.data(), "historyText").toString().split(QLatin1Char('\n')).size() == 4,
          "空输入不发（历史不增）");
    // 状态通道：无红点（算式错误是业务结果，不是 transport 失败）
    const QJsonObject status = QJsonDocument::fromJson(
        call(selfTest, "sheetStatusJson", calcId, {}, 1).toString().toUtf8()).object();
    check(status["failed"].toBool() == false, "状态通道：handle.failed 为 false");

    // ---- 4. 关页签：immediate 拆除 → body 析构 stop → 进程无残留 ----
    call(selfTest, "closeSheet", calcId, {}, 1);
    check(waitUntil([&] { return !call(selfTest, "hasOpenSheet", calcId, {}, 1).toBool(); }, 8000),
          "close：immediate 拆除、常驻层摘除");
    check(waitUntil([&] { return processGone(pid); }, 8000),
          "close：sidecar 进程退出（body 析构 stop，无残留）");

    // ---- 5. 失败路径：程序不可用（env 覆盖到不存在的路径）→ 标红 + 在途行失败 ----
    // 覆盖键不做存在性检查（SidecarRuntime::resolveBackendPath），QProcess 起不来 →
    // FailedToStart → 收尾 exited(-1)：body 把 -1 归「启动或握手失败」
    // 入口换 Controls 兜底菜单（有活动容器 → openDevSurface 走 instantiate 分支）：
    // 空容器夹具就位后触发其首项
    check(!call(selfTest, "setupTerminalContainer").toString().isEmpty(), "失败路径：空容器夹具");
    triggerControlsMenuItem(devMenuControls, 0);
    QString failId;
    const bool openedByControls = waitUntil([&] {
        failId = firstCalcSheetId(selfTest);
        return !failId.isEmpty();
    }, 5000);
    check(openedByControls, "开发菜单：触发 Controls 兜底「算式演示」项 → 活动容器内开 calc 页");
    qputenv("STEER_CALC_SIDECAR", "/nonexistent/steer-selftest-calc");
    QPointer<QQuickItem> failBody = findSheetBody(window, QStringLiteral("calcSheet"), failId);
    const bool failBodyReady = failBody || waitUntil([&] {
        failBody = findSheetBody(window, QStringLiteral("calcSheet"), failId);
        return failBody != nullptr;
    });
    check(!failId.isEmpty() && failBodyReady && failBody, "失败路径：第二页 calc 就位");
    const bool failSent = failBody
        && call(failBody.data(), "evaluate", QStringLiteral("1 + 1"), {}, 1).toBool();
    const bool failed = failSent && waitUntil([&] {
        return !failBody->property("lastError").toString().isEmpty();
    }, 8000);
    check(failed, "失败路径：程序不存在 → lastError 非空（exitCode -1 收口）");
    check(failed && failBody->property("lastError").toString().startsWith(QStringLiteral("后端启动或握手失败")),
          "失败路径：lastError 文案为「后端启动或握手失败」");
    check(failed && failBody->property("unavailable").toBool()
              && !failBody->property("backendReady").toBool(),
          "失败路径：unavailable、不 running");
    const QJsonObject failStatus = QJsonDocument::fromJson(
        call(selfTest, "sheetStatusJson", failId, {}, 1).toString().toUtf8()).object();
    check(failStatus["failed"].toBool() == true, "失败路径：handle.failed 红点");
    check(failed && historyHasLine(failBody.data(), QStringLiteral("1 + 1"), QStringLiteral("未发出")),
          "失败路径：在途行标失败（队列作废 → pendingDropped → 结果列「未发出」）");
    // 输入面不禁用：lastError 可恢复（补上程序再求值即重新懒启动），禁了就堵死恢复路
    QQuickItem *failInput = failBody ? findItem(failBody.data(), QStringLiteral("calcInput")) : nullptr;
    check(failed && failInput && failInput->isEnabled(),
          "失败路径：输入框仍可用（恢复路不堵）");

    // ---- 6. 恢复：换回开发树程序再求值 → 重新懒启动成功 → ready 清红 ----
    // env 覆盖在每次 ensureProcess 时读，摘掉即回落到 manifest 的 devPath
    qunsetenv("STEER_CALC_SIDECAR");
    const bool recoverSent = call(failBody.data(), "evaluate", QStringLiteral("2 + 2"), {}, 1).toBool();
    const bool recovered = recoverSent && waitUntil([&] {
        return failBody->property("lastResult").toString() == QLatin1String("4")
            && failBody->property("lastError").toString().isEmpty();
    }, 20000);
    check(recovered, QStringLiteral("恢复：换回可用程序后再次求值 → 4，lastError 清空%1")
                        .arg(recovered ? QString() : failureHint(failBody.data())));
    const QJsonObject recoverStatus = QJsonDocument::fromJson(
        call(selfTest, "sheetStatusJson", failId, {}, 1).toString().toUtf8()).object();
    check(recovered && recoverStatus["failed"].toBool() == false
              && failBody->property("backendReady").toBool(),
          "恢复：握手成功（ready）清红、running");
    QObject *recoverProc = failBody ? failBody->property("proc").value<QObject *>() : nullptr;
    const qint64 recoverPid = recoverProc ? recoverProc->property("pid").toLongLong() : -1;
    call(selfTest, "closeSheet", failId, {}, 1);
    check(waitUntil([&] {
              return !call(selfTest, "hasOpenSheet", failId, {}, 1).toBool()
                  && processGone(recoverPid);
          }, 8000),
          "恢复页收尾：摘页签 + 进程退出（无残留）");

    QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

} // namespace SteerSelfTest
