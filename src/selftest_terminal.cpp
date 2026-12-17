// 自检 TERMINAL 组合：终端 sheet 集成（入口探针 / 注册语义 / graceful 终止 /
// forceHook 兜底 / 不驱逐 / restore never / 真窗闪烁与焦点释放 / spawn 失败
// 可见与狐獴着色）。
#include <QClipboard>
#include <QKeyEvent>
#include <QMouseEvent>
#include <QQuickGraphicsConfiguration>
#include <algorithm>

#include "TerminalItem.h"
#include "TerminalSession.h"
#include "selftest_util.h"

namespace SteerSelfTest {

// render-state 快照读成文本行（session_test / 真窗探针同款）：TS11 用夹具
// 水印核对子进程感知尺寸
// ---- TERMINAL_SHEET. 终端 sheet 集成（STEER_SELFTEST_TERMINAL_SHEET=1）：
// 入口三处探针、注册语义（qml 承载 / restore never / graceful(5000)）、
// graceful 终止闭环（drain → needsTime → proceed → terminate → exited →
// done → 摘页签）、forceHook 强释兜底（trap 脚本吞 SIGHUP/TERM 模拟
// terminate 不应答）、不驱逐（切换容器终端进程存活）、restore never 投影滤除、
// TS9 真窗回归探针（blinking 节拍器 + 隐藏即交还焦点）、TS10 spawn 失败可见
// + 狐獴着色像素。格子内容的像素验证归 render_test；本组只有狐獴着色一处
// 像素断言。Makefile 另以 QT_QUICK_BACKEND=software 重跑本组，验证 software
// 后备下 session 照常跑、占位随标记叠显。本组不触 Pi 后端（夹具容器不带
// WebEngine 页），早于基础场景返回
int runTerminalSheet(QQuickWindow *window, QQuickItem *selfTest) {
    const bool softwareExpected =
        window->rendererInterface()->graphicsApi() == QSGRendererInterface::GraphicsApi::Software;
    // 终端叠加层（光标 / hover 下划线 / marks）在 TerminalFrameNode 内按提交
    // 顺序画家算法合成；正式主窗必须关闭 2D 深度缓冲，否则格子背景盖住后提交
    // 的叠加层（渲染像素腿 render_test 的独立 harness 也显式关同项）。
    check(!window->graphicsConfiguration().isDepthBufferEnabledFor2D(),
          "TS0：主窗 2D 深度缓冲关闭（终端叠加层按提交顺序合成）");
    auto bodyOf = [&](const QString &id) {
        return findSheetBody(window, QStringLiteral("terminalSheet"), id);
    };

    // TS0. 夹具：无初始页容器（终端组不落 WebEngine）
    const QString cid = call(selfTest, "setupTerminalContainer").toString();
    check(!cid.isEmpty(), "TERMINAL 夹具：无初始页容器铸好");

    // TS1. 入口探针（objectName 以 newSheetMenu 开头，逐个查）
    check(findNamedObject(window, QStringLiteral("newSheetMenu.sidebar.terminal")) != nullptr,
          "入口：侧栏项目「+」菜单有「终端」项");
    check(findNamedObject(window, QStringLiteral("newSheetMenu.emptyState.terminal")) != nullptr,
          "入口：空容器页有「新建终端」按钮");

    // TS2. 经入口同款路径实例化：注册语义
    const QString termId = call(selfTest, "setupTerminal", QVariant(), {}, 1).toString();
    check(call(selfTest, "sheetKind", termId, {}, 1).toString() == QLatin1String("terminal"),
          "注册：kind terminal 登记（handle）");
    const QJsonObject spec =
        QJsonDocument::fromJson(
            call(selfTest, "sheetSpecJson", QStringLiteral("terminal"), {}, 1).toString().toUtf8())
            .object();
    check(spec["hosting"].toString() == QLatin1String("qml") &&
              spec["restore"].toString() == QLatin1String("never") &&
              spec["termination"].toString() == QLatin1String("graceful") &&
              spec["graceMs"].toInt() == 5000,
          "注册：qml 承载 / restore never / graceful(5000)");
    check(call(selfTest, "hasOpenSheet", termId, {}, 1).toBool(),
          "注册：常驻层登记（openSheetsModel）");
    check(call(selfTest, "terminalForceHooked", termId, {}, 1).toBool(),
          "契约：forceHook 已登记（graceful 义务）");
    check(findNamedObject(window, QStringLiteral("newSheetMenu.tabGroup.terminal")) != nullptr,
          "入口：页签组「+」菜单有「终端」项（tabs 节点就位后可达）");

    // TS3. body 就位 + session 起跑（software 后备下照常跑——lifecycle
    // 不依赖渲染）
    QPointer<QQuickItem> body = bodyOf(termId);
    const bool bodyReady = body || waitUntil([&] {
                               body = bodyOf(termId);
                               return body != nullptr;
                           });
    check(bodyReady && body, "body 就位（terminalSheet）");
    const bool startedOk =
        body && waitUntil([&] { return body->property("sessionStarted").toBool(); }, 10000);
    check(startedOk, "session 起跑（software 后备下照常）");
    const qint64 pid = body ? body->property("sessionPid").toLongLong() : -1;
    check(pid > 0, "子进程可探（pid 锚定）");

    // software 后备：占位层随 softwareFallback 翻转。GPU 后端（offscreen
    // 默认 RHI）恒隐；QT_QUICK_BACKEND=software 组合下真叠显
    QQuickItem *overlay =
        body ? findItem(body.data(), QStringLiteral("terminalSoftwareFallback")) : nullptr;
    check(overlay != nullptr, "software 后备：占位层就位");
    if (softwareExpected) {
        const bool shown = overlay && waitUntil([&] { return overlay->isVisible(); }, 5000);
        check(shown, "software 后备：占位叠显（「终端需要 GPU 渲染」，session 仍跑）");
    } else {
        check(overlay && !overlay->isVisible(), "GPU 后端：占位不显示");
    }

    // TS4. restore never：保存投影滤除——落盘文件树折叠、描述符表无 terminal
    pump(120);  // instantiate 已 flushPersist 立即落盘，让写盘事件落定
    const QJsonObject persisted =
        QJsonDocument::fromJson(
            call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8())
            .object();
    check(persisted["v"].toInt() == 1 && !persisted["sheets"].toObject().contains(termId) &&
              persisted["root"].isNull(),
          "restore never：落盘投影滤除 terminal（树折叠为空、无描述符）");

    // TS5. graceful close：closeTab 走 drain → needsTime → proceed(5000) →
    // terminate → exited → done → 摘页签；末页签关闭随后自动归档
    call(selfTest, "closeOnlySheet");
    const bool exitedSeen =
        waitUntil([&] { return !body || body->property("sessionExited").toBool(); }, 10000);
    check(exitedSeen, "close：terminate 后 exited 上报（done 的前置）");
    const bool tabGone =
        waitUntil([&] { return !call(selfTest, "hasOpenSheet", termId, {}, 1).toBool(); }, 8000);
    check(tabGone, "close：drain 完成、常驻层摘除");
    check(processGone(pid), "close：子进程退出（SIGHUP 优雅路径，无残留）");
    check(call(selfTest, "isArchived", cid, {}, 1).toBool(),
          "close：末页签关闭触发自动归档（容器可逆归档）");

    // TS6. forceHook 兜底：trap 脚本吞 SIGHUP/TERM（terminate 不应答），
    // 宽限到点宿主调 forceHook → terminate(0) 两级 0ms 升级 = 组 SIGKILL
    const QString trapPath =
        QDir::tempPath() + QStringLiteral("/steer-selftest-stubborn-shell-%1.sh")
                               .arg(QCoreApplication::applicationPid());
    {
        QFile trap(trapPath);
        if (trap.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            trap.write(
                "#!/bin/sh\n"
                "trap '' HUP TERM INT QUIT\n"
                "while :; do sleep 3600; done\n");
            trap.setPermissions(QFile::ReadOwner | QFile::WriteOwner | QFile::ExeOwner |
                                QFile::ExeGroup | QFile::ExeOther);
        }
    }
    const QString cid2 = call(selfTest, "setupTerminalContainer").toString();
    const QString stubId = call(selfTest, "setupTerminal", trapPath, {}, 1).toString();
    QPointer<QQuickItem> stubBody;
    const bool stubReady =
        waitUntil([&] {
            stubBody = bodyOf(stubId);
            return stubBody != nullptr;
        }) &&
        waitUntil([&] { return stubBody && stubBody->property("sessionStarted").toBool(); }, 10000);
    check(stubReady, "forceHook 夹具：trap shell 起跑（吞 SIGHUP/TERM）");
    const qint64 stubPid = stubBody ? stubBody->property("sessionPid").toLongLong() : -1;
    call(selfTest, "archiveContainer", cid2, {}, 1);
    // 终端无 askUser：declare 同步 needsTime → cleanup proceed(5000)，
    // 5s 宽限到点 forceHook 强释 → settled → 归档
    const bool forced = waitUntil(
        [&] {
            return call(selfTest, "drainPhase").toString() == QLatin1String("idle") &&
                   call(selfTest, "isArchived", cid2, {}, 1).toBool() &&
                   !call(selfTest, "hasOpenSheet", stubId, {}, 1).toBool();
        },
        15000);
    check(forced, "forceHook：terminate 不应答宽限到点强释、归档完成");
    check(waitUntil([&] { return processGone(stubPid); }, 8000),
          "forceHook：强释后子进程清场（SIGKILL，无残留）");
    QFile::remove(trapPath);

    // TS7. 不驱逐：容器切换永不终止终端进程——再开 5 个容器，原终端
    // body 常驻、子进程存活；显式归档仍走 drain 优雅释放（无残留）
    const QString cid3 = call(selfTest, "setupTerminalContainer").toString();
    const QString keepId = call(selfTest, "setupTerminal", QVariant(), {}, 1).toString();
    QPointer<QQuickItem> keepBody;
    const bool keepReady =
        waitUntil([&] {
            keepBody = bodyOf(keepId);
            return keepBody != nullptr;
        }) &&
        waitUntil([&] { return keepBody && keepBody->property("sessionStarted").toBool(); }, 10000);
    check(keepReady, "不驱逐夹具：终端起跑");
    const qint64 keepPid = keepBody ? keepBody->property("sessionPid").toLongLong() : -1;
    for (int i = 0; i < 5; i++) call(selfTest, "setupTerminalContainer");
    // 给旧逐出路径一个暴露窗口：切换后 body 仍常驻、进程仍存活
    pump(500);
    check(call(selfTest, "hasOpenSheet", keepId, {}, 1).toBool(),
          "不驱逐：切换容器后终端 body 仍常驻");
    check(!keepBody.isNull(), "不驱逐：body 不销毁（句柄/契约同终点）");
#if defined(Q_OS_UNIX)
    check(processAlive(keepPid), "不驱逐：容器切换不终止终端子进程");
#endif
    // 显式归档仍走 drain 优雅释放：子进程无残留
    call(selfTest, "archiveContainer", cid3, {}, 1);
    check(waitUntil([&] { return call(selfTest, "isArchived", cid3, {}, 1).toBool(); }, 8000),
          "显式归档：drain 优雅释放完成");
    check(waitUntil([&] { return processGone(keepPid); }, 8000), "显式归档：子进程清场（无残留）");

    // TS8. 自然退出关页签（TerminalSheet onExited，#4）：脚本自行 exit 7
    //（非零退出码——任何退出码都关），不经 terminate、drain 不在场（相态
    // idle）→ body 自动走 closeSheetById 产品路径 → drain 闭环（此刻
    // sessionExited 已 true，proceed 一到即 done）→ 摘页签 + 末页签自动
    // 归档 + 子进程消亡。drain 在场的退出（TS5 close、TS6 forceHook）不
    // 重复 close：相态非 idle 时 onExited 只走 finishRelease
    const QString exitShellPath =
        QDir::tempPath() +
        QStringLiteral("/steer-selftest-exit-shell-%1.sh").arg(QCoreApplication::applicationPid());
    {
        QFile exitShell(exitShellPath);
        if (exitShell.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            exitShell.write(
                "#!/bin/sh\n"
                "printf 'bye\\n'\n"
                "exit 7\n");
            exitShell.setPermissions(QFile::ReadOwner | QFile::WriteOwner | QFile::ExeOwner |
                                     QFile::ExeGroup | QFile::ExeOther);
        }
    }
    const QString cid4 = call(selfTest, "setupTerminalContainer").toString();
    const QString exitId = call(selfTest, "setupTerminal", exitShellPath, {}, 1).toString();
    QPointer<QQuickItem> exitBody;
    const bool exitFixtureReady =
        waitUntil([&] {
            exitBody = bodyOf(exitId);
            return exitBody != nullptr;
        }) &&
        waitUntil([&] { return exitBody && exitBody->property("sessionStarted").toBool(); }, 10000);
    check(exitFixtureReady, "自然退出夹具：终端起跑");
    const qint64 exitPid = exitBody ? exitBody->property("sessionPid").toLongLong() : -1;
    check(waitUntil(
              [&] {
                  // body 先亡也算过：页签摘除只能由 onExited → closeSheetById
                  // 触达，sessionExited 必先于摘除置位（closeSheetById 走 drain，
                  // 摘除发生在 done 之后）
                  return !exitBody || exitBody->property("sessionExited").toBool();
              },
              10000),
          "自然退出：脚本自行 exit（不经 terminate，onExited 上报）");
    check(waitUntil([&] { return !call(selfTest, "hasOpenSheet", exitId, {}, 1).toBool(); }, 10000),
          "自然退出：页签自动摘除（非零退出码 7 同样关，closeSheetById 路径）");
    check(!exitBody || exitBody->property("exitCode").toInt() == 7,
          "自然退出：退出码 7 原样上报（body 存续窗口内可见）");
    check(waitUntil([&] { return call(selfTest, "isArchived", cid4, {}, 1).toBool(); }, 8000),
          "自然退出：末页签关闭触发自动归档");
    check(waitUntil([&] { return processGone(exitPid); }, 8000),
          "自然退出：子进程消亡（资源回收，无残留）");
    QFile::remove(exitShellPath);

    // TS9. 真窗闪烁回归探针（两相帧管线）：blinking 光标 + 至少一帧后，闪烁
    // 节拍器必须活着。这是「光标在真窗会闪」的机器化形态——旧管线在真窗
    //（threaded render loop）下帧建于渲染线程，QTimer::start 报「Timers
    // cannot be started from another thread」、节拍器从未跑起来（光标常亮
    // 不闪）；offscreen basic loop 两种管线都能过，此探针只有真窗才区分。
    // 节拍器在跑 = 帧在 GUI 线程建过 ∧ vt 报 blinking ∧ item 可见，三事同证。
    // 夹具在内容静默 1s 后**单独**发 CSI 5 q（DECSCUSR 5，SP 是中间字节）：
    // 库对只动光标样的序列不置 dirty（direct-API 探针实证：dirty 恒 FALSE，
    // 快照却已带 blinking 位），改样式必须靠「喂过字节就发帧」的帧节拍
    // 独自把节拍器叫起来——与内容配对输出会把这条通路蒙混过去（回归锚：
    // session_test 第 9 条）
    const QString blinkShellPath =
        QDir::tempPath() +
        QStringLiteral("/steer-selftest-blink-shell-%1.sh").arg(QCoreApplication::applicationPid());
    {
        QFile blinkShell(blinkShellPath);
        if (blinkShell.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            blinkShell.write(
                "#!/bin/sh\n"
                "printf 'BLINK\\n'\n"
                "sleep 1\n"
                "printf '\\033[5 q'\n"
                "while :; do sleep 3600; done\n");
            blinkShell.setPermissions(QFile::ReadOwner | QFile::WriteOwner | QFile::ExeOwner |
                                      QFile::ExeGroup | QFile::ExeOther);
        }
    }
    const QString cid5 = call(selfTest, "setupTerminalContainer").toString();
    const QString blinkId = call(selfTest, "setupTerminal", blinkShellPath, {}, 1).toString();
    QPointer<QQuickItem> blinkBody;
    const bool blinkReady =
        waitUntil([&] {
            blinkBody = bodyOf(blinkId);
            return blinkBody != nullptr;
        }) &&
        waitUntil([&] { return blinkBody && blinkBody->property("sessionStarted").toBool(); },
                  10000);
    check(blinkReady, "闪烁夹具：终端起跑");
    const qint64 blinkPid = blinkBody ? blinkBody->property("sessionPid").toLongLong() : -1;
    QQuickItem *termItem =
        blinkBody ? findItem(blinkBody.data(), QStringLiteral("terminalItem")) : nullptr;
    check(termItem != nullptr, "闪烁夹具：TerminalItem 就位（objectName 探针）");
    QTimer *blinkTimer =
        termItem ? termItem->findChild<QTimer *>(QStringLiteral("terminalBlinkTimer")) : nullptr;
    check(blinkTimer != nullptr, "闪烁夹具：节拍器按 objectName 可探");
    check(blinkTimer && waitUntil([&] { return blinkTimer->isActive(); }, 5000),
          "blinking 光标：闪烁节拍器在跑（真窗回归探针）");
    // 隐藏即交还焦点（TerminalItem ItemVisibleHasChanged）：Qt 对不可见 item
    // 保留键盘焦点，切容器后键击不得落进看不见的 shell——必须显式释放；
    // 切回 shown → forceActiveFocus（onShownChanged）续用
    check(waitUntil([&] { return termItem && termItem->hasActiveFocus(); }, 5000),
          "焦点释放夹具：终端持 activeFocus");
    call(selfTest, "setupTerminalContainer");  // 切到新空容器，body 隐入后台
    pump(200);
    check(termItem && !termItem->hasActiveFocus(), "隐藏即交还焦点：切容器后 activeFocus 撤离");
    call(selfTest, "openContainerById", cid5, {}, 1);
    check(waitUntil([&] { return termItem && termItem->hasActiveFocus(); }, 5000),
          "切回终端容器：shown → forceActiveFocus 续用");
    // 显式归档仍走 drain 优雅释放：子进程无残留
    call(selfTest, "archiveContainer", cid5, {}, 1);
    check(waitUntil([&] { return call(selfTest, "isArchived", cid5, {}, 1).toBool(); }, 8000),
          "闪烁夹具收尾：drain 优雅释放完成");
    check(waitUntil([&] { return processGone(blinkPid); }, 8000),
          "闪烁夹具收尾：子进程清场（无残留）");
    QFile::remove(blinkShellPath);

    // TS10. spawn 失败可见（TerminalItem::failed 透传）：壳路径不存在 →
    // startError 非空（占位文案换失败原因）、失败之后不再有迟到的 started；
    // onFailed 把 busy/进度通道清回初值；关页签走 onProceed 的「从未起跑」
    // 分支——proceed 一到即 finishRelease 发 done，drain 不空等 exited
    const QString cid6 = call(selfTest, "setupTerminalContainer").toString();
    const QString failId = call(selfTest, "setupTerminal",
                                QStringLiteral("/nonexistent/steer-selftest-missing-shell"), {}, 1)
                               .toString();
    QPointer<QQuickItem> failBody;
    const bool failBodyReady = waitUntil([&] {
        failBody = bodyOf(failId);
        return failBody != nullptr;
    });
    check(failBodyReady, "失败夹具：body 就位");
    const bool failedSeen = waitUntil(
        [&] { return failBody && !failBody->property("startError").toString().isEmpty(); }, 15000);
    check(failedSeen, "spawn 失败：failed 透传 startError（非空原因）");
    // 失败后再给一段静默窗：started 不得迟到（比如失败后悄悄换兜底壳
    // 重试）——这是「failed 是终态」的契约，不是「初值恰好是 false」
    pump(500);
    check(failBody && !failBody->property("sessionStarted").toBool() &&
              failBody->property("sessionPid").toInt() == -1,
          "spawn 失败：failed 是终态（静默 500ms 后仍无 started、无 pid）");

    // onFailed 的清理要验得实：shell 从未起跑，没有 OSC 9;4 通路能把
    // busy/进度通道置起来——不先写脏的话「清干净了」恒真。这里把三个通道
    // 写成脏值，再从 TerminalItem 直接发一次 failed（QML onFailed 的唯一
    // 入口；真实失败已经到过，再发一次验的是 handler 本身），断言全部回初值
    QQuickItem *failTerm =
        failBody ? findItem(failBody.data(), QStringLiteral("terminalItem")) : nullptr;
    QObject *failHandle = failBody ? failBody->property("handle").value<QObject *>() : nullptr;
    if (failTerm && failHandle) {
        failHandle->setProperty("busy", true);
        failHandle->setProperty("progressError", true);
        failHandle->setProperty("progressPercent", 42);
        const QString probeReason = QStringLiteral("selftest-onFailed-probe");
        QMetaObject::invokeMethod(failTerm, "failed", Qt::DirectConnection,
                                  Q_ARG(QString, probeReason));
        check(failBody->property("startError").toString() == probeReason,
              "spawn 失败：onFailed 落 startError（handler 直发探针）");
        check(!failHandle->property("busy").toBool() &&
                  !failHandle->property("progressError").toBool() &&
                  failHandle->property("progressPercent").toInt() == -1,
              "spawn 失败：onFailed 清 busy/进度通道（先写脏再验）");
    } else {
        check(false, "spawn 失败：TerminalItem / handle 可探（onFailed 探针的前置）");
    }

    // 失败占位常驻 → 狐獴必须可见、且着主题墨色（GPU 后端；software 后备
    // 由上层占位盖住，不验）。狐獴经语义图标单源画（@steer/icons → Glyph，
    // Canvas 描边色 = tint）。grabWindow 读回渲染帧：狐獴屏幕矩形内必须有
    // tint 色的不透明像素（线稿可见），其余不透明像素必须落在底色↔tint
    // 的颜色盒内——不得有 currentColor 兜底出来的黑描边（旧画法在暗色主题
    // 下隐身）；明暗两套主题各验一遍（Theme.dark 是可写测试缝）
    if (!softwareExpected) {
        QQuickItem *mascot =
            failBody ? findItem(failBody.data(), QStringLiteral("terminalStartupMascot")) : nullptr;
        check(mascot != nullptr, "失败占位：狐獴 Glyph 就位（objectName 探针）");
        const QQuickItem *placeholder =
            failBody ? findItem(failBody.data(), QStringLiteral("terminalStartupPlaceholder"))
                     : nullptr;
        const bool darkBefore = call(selfTest, "themeDark").toBool();
        struct MascotPixels {
            int opaque = 0;
            int tinted = 0;  // ≈ tint
            int alien = 0;   // 落在底色↔tint 颜色盒之外的不透明像素（黑描边一类）
            QColor tint;
        };
        // 描边像素必须落在底色与 tint 张成的颜色盒里（各通道 ∈
        // [min(bg,tint) − 12, max(bg,tint) + 12]）：抗锯齿边缘是两者的混合，
        // 无论按哪种伽马混合都留在盒内；黑色描边（currentColor 兜底）则低于
        // 盒底——暗色底 #131316 离黑只有十几级，用「纯黑像素」当判据会把底色
        // 自己算进去
        const auto outsideTintBox = [](const QColor &c, const QColor &bg, const QColor &tint) {
            const int cVal[3] = {c.red(), c.green(), c.blue()};
            const int bgVal[3] = {bg.red(), bg.green(), bg.blue()};
            const int tintVal[3] = {tint.red(), tint.green(), tint.blue()};
            for (int i = 0; i < 3; ++i) {
                const int lo = (std::min)(bgVal[i], tintVal[i]) - 12;
                const int hi = (std::max)(bgVal[i], tintVal[i]) + 12;
                if (cVal[i] < lo || cVal[i] > hi) return true;
            }
            return false;
        };
        // 翻主题 → 等重绘 → 读回狐獴屏幕矩形里的像素分类（底色取占位
        // Rectangle 的 color）。重绘不靠固定等待：反复 grabWindow 直到线稿
        // 像素（≈ 当前 tint）出现——Glyph 是 Canvas，换色要等下一帧重画，
        // 固定 pump 在负载下会读到旧主题的描边，tinted 与 alien 同时假红
        auto sampleMascot = [&](bool dark) {
            MascotPixels m;
            call(selfTest, "setThemeDark", dark, {}, 1);
            if (!mascot || !mascot->isVisible() || !placeholder) return m;
            m.tint = mascot->property("tint").value<QColor>();
            const QColor &tint = m.tint;
            const QColor bg = placeholder->property("color").value<QColor>();
            const qreal scale =
                window->width() > 0
                    ? static_cast<qreal>(window->grabWindow().width()) / window->width()
                    : 1.0;
            const QRectF sceneRect = mascot->mapRectToScene(mascot->boundingRect());
            const QRect area(static_cast<int>(sceneRect.left() * scale),
                             static_cast<int>(sceneRect.top() * scale),
                             static_cast<int>(sceneRect.width() * scale),
                             static_cast<int>(sceneRect.height() * scale));
            auto measure = [&](const QImage &grab) {
                MascotPixels out;
                out.tint = tint;
                for (int y = area.top(); y <= area.bottom() && y < grab.height(); ++y) {
                    for (int x = area.left(); x <= area.right() && x < grab.width(); ++x) {
                        const QColor c = grab.pixelColor(x, y);
                        if (c.alpha() < 200) continue;
                        ++out.opaque;
                        if (qAbs(c.red() - tint.red()) <= 16 &&
                            qAbs(c.green() - tint.green()) <= 16 &&
                            qAbs(c.blue() - tint.blue()) <= 16) {
                            ++out.tinted;
                        } else if (outsideTintBox(c, bg, tint)) {
                            ++out.alien;
                        }
                    }
                }
                return out;
            };
            // 等待条件：当前主题的描边像素出现（下一帧重画后成立）
            waitUntil(
                [&] {
                    m = measure(window->grabWindow());
                    return m.tinted >= 60;
                },
                5000);
            return m;
        };
        // 线稿狐獴 64×64 逻辑像素：描边像素不少于几十个，异色像素为零
        const auto mascotOk = [](const MascotPixels &m) { return m.tinted >= 60 && m.alien == 0; };
        const auto describe = [](const MascotPixels &m) {
            return QStringLiteral("不透明 %1 描边色 %2 异色 %3")
                .arg(m.opaque)
                .arg(m.tinted)
                .arg(m.alien);
        };
        const MascotPixels darkPixels = sampleMascot(true);
        qDebug().noquote() << "      （暗色主题：" << describe(darkPixels) << "）";
        check(mascotOk(darkPixels), "失败占位：狐獴可见且着暗色主题墨色（非 currentColor 兜底黑）");
        const MascotPixels lightPixels = sampleMascot(false);
        qDebug().noquote() << "      （亮色主题：" << describe(lightPixels) << "）";
        check(mascotOk(lightPixels), "失败占位：狐獴可见且着亮色主题墨色（随主题翻面）");
        check(darkPixels.tint != lightPixels.tint,
              "失败占位：两套主题的描边色不同（绑定随主题翻面）");
        call(selfTest, "setThemeDark", darkBefore, {}, 1);
    }
    call(selfTest, "closeOnlySheet");
    check(waitUntil(
              [&] {
                  return !call(selfTest, "hasOpenSheet", failId, {}, 1).toBool() &&
                         call(selfTest, "isArchived", cid6, {}, 1).toBool() &&
                         call(selfTest, "drainPhase").toString() == QLatin1String("idle");
              },
              15000),
          "spawn 失败关页签：proceed 即 done、drain 完成归档（不空等 exited）");

    // TS11. sheet 层小幅 resize 跟随（用户现场：claude 全屏 TUI 稍改 sheet
    // 高宽即整屏错乱）：三层尺寸必须同收敛——
    //   1) item 几何 == body 几何：SheetHost 投影/分隔柄节流/滑动不得粘旧
    //      尺寸（body 冻在旧值时 item 网格折算永远旧值，画布背景却已新尺寸）；
    //   2) vt 网格 == item 网格：syncGridSize → worker 100ms debounce → session resize 链；
    //   3) 子进程感知尺寸 == item 网格：全屏夹具 SIGWINCH 重画水印，winsize
    //      漏发则水印停旧值——claude 现场「内容沉底、顶部全空」正是子进程按
    //      旧尺寸作画的屏形（矮屏藏横幅、输入框贴它自己的底）。
    // 裸 item 腿（render_test Stage F）只覆盖 2/3；sheet 投影层此前无回归锚。
    // 小幅序列净位移回起点；每步等 worker debounce(100ms) + 子进程重绘落定再断。
    const QString rzFixturePath =
        QFileInfo(QStringLiteral(__FILE__))
            .dir()
            .filePath(QStringLiteral("backend/terminal/fixtures/fullscreen_tui.sh"));
    check(QFileInfo::exists(rzFixturePath),
          QStringLiteral("resize 夹具：全屏 TUI 夹具就位（%1）").arg(rzFixturePath));
    const QString rzWrapper =
        QDir::tempPath() +
        QStringLiteral("/steer-selftest-rz-shell-%1.sh").arg(QCoreApplication::applicationPid());
    {
        QFile f(rzWrapper);
        if (f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            f.write(QByteArray("#!/bin/sh\nexec sh '") + rzFixturePath.toUtf8() + "'\n");
            f.setPermissions(QFile::ReadOwner | QFile::WriteOwner | QFile::ExeOwner |
                             QFile::ExeGroup | QFile::ExeOther);
        }
    }
    const QString cid7 = call(selfTest, "setupTerminalContainer").toString();
    const QString rzId = call(selfTest, "setupTerminal", rzWrapper, {}, 1).toString();
    // 诊断形态加分屏（man-2 坏屏形出现在 terminal+codespace 分屏）：
    // 右 pane 落 codespace，左 pane 终端被收窄
    QPointer<QQuickItem> rzBody;
    const bool rzReady =
        waitUntil([&] {
            rzBody = bodyOf(rzId);
            return rzBody != nullptr;
        }) &&
        waitUntil([&] { return rzBody && rzBody->property("sessionStarted").toBool(); }, 10000);
    check(rzReady, "resize 夹具：终端起跑");
    auto *rzItem =
        rzBody
            ? qobject_cast<TerminalItem *>(findItem(rzBody.data(), QStringLiteral("terminalItem")))
            : nullptr;
    check(rzItem != nullptr, "resize 夹具：TerminalItem 就位");
    auto watermarkOk = [&] {
        if (!rzItem || !rzItem->session()) return false;
        const QString needle =
            QStringLiteral("fixture%1x%2").arg(rzItem->rows()).arg(rzItem->cols());
        const auto snap = rzItem->session()->snapshot();
        if (!snap) return false;
        return std::ranges::any_of(snap->screen_rows, [&](const auto &row) {
            return row && QString::fromStdString(row->trimmedText())
                              .remove(QLatin1Char(' '))
                              .contains(needle);
        });
    };
    check(rzItem && waitUntil(watermarkOk, 8000), "resize 夹具：首尺寸水印 == item 网格");
    const QSize rzStart = window->size();
    const struct RzStep {
        int dw, dh;
        const char *name;
    } rzSteps[] = {
        {+6, +4, "+6x+4"}, {-8, -6, "-8x-6"},   {+12, 0, "+12x0"},
        {0, +10, "0x+10"}, {-10, -8, "-10x-8"},
    };
    for (const RzStep &s : rzSteps) {
        window->resize(window->width() + s.dw, window->height() + s.dh);
        pump(700);  // worker debounce 100ms + 夹具 SIGWINCH 重绘落定
        const QString tag = QString::fromUtf8(s.name);
        const bool geomOk = rzBody && rzItem && qFuzzyCompare(rzItem->width(), rzBody->width()) &&
                            qFuzzyCompare(rzItem->height(), rzBody->height());
        check(geomOk, QStringLiteral("resize%1：item 几何 == body 几何（item %2x%3 / body %4x%5）")
                          .arg(tag)
                          .arg(rzItem ? rzItem->width() : -1)
                          .arg(rzItem ? rzItem->height() : -1)
                          .arg(rzBody ? rzBody->width() : -1)
                          .arg(rzBody ? rzBody->height() : -1));
        uint16_t vc = 0, vr = 0;
        if (rzItem && rzItem->session()) {
            if (const auto snap = rzItem->session()->snapshot()) {
                vc = snap->cols;
                vr = snap->rows;
            }
        }
        check(rzItem && static_cast<int>(vc) == rzItem->cols() &&
                  static_cast<int>(vr) == rzItem->rows(),
              QStringLiteral("resize%1：vt 网格 == item 网格（vt %2x%3 / item %4x%5）")
                  .arg(tag)
                  .arg(vc)
                  .arg(vr)
                  .arg(rzItem ? rzItem->cols() : -1)
                  .arg(rzItem ? rzItem->rows() : -1));
        check(waitUntil(watermarkOk, 4000),
              QStringLiteral("resize%1：水印 == item 网格（winsize 抵达子进程）").arg(tag));
    }
    window->resize(rzStart);
    pump(400);
    call(selfTest, "closeOnlySheet");
    check(waitUntil(
              [&] {
                  return !call(selfTest, "hasOpenSheet", rzId, {}, 1).toBool() &&
                         call(selfTest, "isArchived", cid7, {}, 1).toBool();
              },
              15000),
          "resize 夹具收尾：drain 完成归档");
    QFile::remove(rzWrapper);

    // TS12. 交互/协议探针（Phase 3+4 新增）：find bar / 粘贴保护确认框 /
    // OSC 8 链接确认框 / 右键菜单 / 双 VT 查询去重 / 权威 canonical CSI 8t /
    // OSC 133 marks / 滚动条等 QML 叠加层存在性。
    {
        const QString featPath = QDir::tempPath() + QStringLiteral("/steer-selftest-features-%1.sh")
                                                        .arg(QCoreApplication::applicationPid());
        {
            QFile f(featPath);
            if (f.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
                f.write(
                    "#!/bin/sh\n"
                    "printf 'READY\\n'\n"
                    "printf '\\033[8;24;100t'\n"
                    "sleep 0.8\n"
                    "printf '\\033[c'\n"
                    "printf '\\033]133;A\\007$ \\033]133;C\\007\\ncmd-out\\n\\033]133;D;0\\007'\n"
                    "printf '\\033]8;;https://example.com\\007link\\033]8;;\\007\\n'\n"
                    "printf 'https://localhost:8080/\\n'\n"
                    "while :; do sleep 3600; done\n");
                f.setPermissions(QFile::ReadOwner | QFile::WriteOwner | QFile::ExeOwner |
                                 QFile::ExeGroup | QFile::ExeOther);
            }
        }
        const QString cid8 = call(selfTest, "setupTerminalContainer").toString();
        const QString featId = call(selfTest, "setupTerminal", featPath, {}, 1).toString();
        QPointer<QQuickItem> featBody;
        const bool featReady =
            waitUntil([&] {
                featBody = bodyOf(featId);
                return featBody != nullptr;
            }) &&
            waitUntil([&] { return featBody && featBody->property("sessionStarted").toBool(); },
                      10000);
        check(featReady, "交互探针夹具：终端起跑");
        QQuickItem *featTerm =
            featBody ? findItem(featBody.data(), QStringLiteral("terminalItem")) : nullptr;
        TerminalItem *featItem = qobject_cast<TerminalItem *>(featTerm);
        check(featItem && featItem->session(), "交互探针夹具：TerminalItem 就位");
        if (featItem && featItem->session()) {
            TerminalSession *ts = featItem->session();
            QByteArray raw;
            QObject::connect(ts, &TerminalSession::rawOutput, featItem,
                             [&raw](const QByteArray &b) { raw += b; });
            ts->setRawOutputTap(true);

            // QML 叠加层存在性（find bar / paste dialog / osc8 dialog / scrollbar）
            check(findNamedObject(window, QStringLiteral("terminalFindBar")) != nullptr,
                  "交互探针：find bar 就位（objectName）");
            check(findNamedObject(window, QStringLiteral("terminalPasteDialog")) != nullptr,
                  "交互探针：粘贴确认框就位");
            check(findNamedObject(window, QStringLiteral("terminalOsc8Dialog")) != nullptr,
                  "交互探针：OSC 8 确认框就位");
            check(findNamedObject(window, QStringLiteral("terminalScrollBar")) != nullptr,
                  "交互探针：滚动条就位");

            // 双 VT 查询去重：DA1 只由权威应答一次，视图侧不重复
            const bool daSeen = waitUntil([&] { return raw.contains("?65;22c"); }, 6000);
            pump(350);
            int daCount = 0;
            for (qsizetype at = raw.indexOf("?65;22c"); at >= 0;
                 at = raw.indexOf("?65;22c", at + 1))
                ++daCount;
            check(daSeen && daCount == 1,
                  QStringLiteral("交互探针：DA1 应答仅一次（%1 次，raw=%2B）")
                      .arg(daCount)
                      .arg(raw.size()));

            // 权威 canonical CSI 8t → 视图/网格收敛到 100x24
            const bool canonOk = waitUntil(
                [&] {
                    auto snap = ts->snapshot();
                    return snap && snap->cols == 100 && snap->rows == 24 &&
                           featItem->cols() == 100 && featItem->rows() == 24;
                },
                6000);
            check(canonOk, "交互探针：CSI 8t canonical resize → 100x24 收敛");

            // OSC 133 marks 进入快照
            const bool marksOk = waitUntil(
                [&] {
                    auto snap = ts->snapshot();
                    return snap && !snap->marks.empty() &&
                           snap->marks.front().second.exit.has_value() &&
                           *snap->marks.front().second.exit == 0;
                },
                6000);
            check(marksOk, "交互探针：OSC 133 命令 mark 进入快照（exit=0）");

            // find bar 打开/查询/关闭
            featItem->openFind();
            pump(120);
            auto *findBar = dynamic_cast<QQuickItem *>(
                findNamedObject(window, QStringLiteral("terminalFindBar")));
            check(findBar && findBar->isVisible(), "交互探针：openFind → find bar 可见");
            featItem->setFindQuery(QStringLiteral("READY"));
            const bool findHit = waitUntil(
                [&] {
                    return featItem->property("findHasMatches").toBool() &&
                           !featItem->property("findCount").toString().isEmpty();
                },
                5000);
            check(findHit, QStringLiteral("交互探针：find 命中且计数落定（%1）")
                               .arg(featItem->property("findCount").toString()));
            featItem->closeFind();
            pump(120);
            check(!featItem->property("findOpen").toBool() && (!findBar || !findBar->isVisible()),
                  "交互探针：closeFind → find bar 隐藏");

            // 粘贴保护：多行未 bracketed → 弹确认框；取消/单行直接发
            if (QClipboard *clip = QGuiApplication::clipboard()) {
                clip->setText(QStringLiteral("line one\nline two\n"));
                QKeyEvent pastePress(QEvent::KeyPress, Qt::Key_Insert, Qt::ShiftModifier);
                QCoreApplication::sendEvent(featItem, &pastePress);
                pump(120);
                auto *pasteDlg = dynamic_cast<QQuickItem *>(
                    findNamedObject(window, QStringLiteral("terminalPasteDialog")));
                check(featItem->property("pasteDialogOpen").toBool() && pasteDlg &&
                          pasteDlg->isVisible(),
                      "交互探针：多行粘贴弹确认框（paste guard）");
                check(!featItem->property("pastePreviewText").toString().isEmpty(),
                      "交互探针：粘贴确认框带预览文本");
                featItem->cancelPaste();
                pump(100);
                check(!featItem->property("pasteDialogOpen").toBool() &&
                          (!pasteDlg || !pasteDlg->isVisible()),
                      "交互探针：取消粘贴 → 确认框关闭");
                clip->setText(QStringLiteral("ok"));
                QKeyEvent pastePress2(QEvent::KeyPress, Qt::Key_Insert, Qt::ShiftModifier);
                QCoreApplication::sendEvent(featItem, &pastePress2);
                pump(100);
                check(!featItem->property("pasteDialogOpen").toBool(),
                      "交互探针：单行粘贴不弹确认框");
            }

            // OSC 8 链接：可见文本与目标不同 → 点击弹确认框
            auto linkInfo = [&]() -> std::optional<QPoint> {
                auto snap = ts->snapshot();
                if (!snap) return std::nullopt;
                for (size_t r = 0; r < snap->screen_rows.size(); ++r) {
                    const auto &row = snap->screen_rows[r];
                    if (!row) continue;
                    const QString txt = QString::fromStdString(row->trimmedText());
                    const qsizetype col = txt.indexOf(QStringLiteral("link"));
                    if (col >= 0) return QPoint(static_cast<int>(col), static_cast<int>(r));
                }
                return std::nullopt;
            };
            std::optional<QPoint> linkCell;
            const bool linkReady = waitUntil(
                [&] {
                    linkCell = linkInfo();
                    return linkCell.has_value() &&
                           ts->hyperlink_at(linkCell->x(), linkCell->y()).has_value();
                },
                6000);
            check(linkReady, "交互探针：OSC 8 链接进入快照");
            if (linkReady && linkCell) {
                const qreal dpr = window->effectiveDevicePixelRatio() > 0
                                      ? window->effectiveDevicePixelRatio()
                                      : 1.0;
                const qreal cw = static_cast<qreal>(featItem->cellWidth()) / dpr;
                const qreal ch = static_cast<qreal>(featItem->cellHeight()) / dpr;
                const QPointF pos(featItem->padding() + (linkCell->x() + 0.5) * cw,
                                  featItem->padding() + (linkCell->y() + 0.5) * ch);
                QMouseEvent press(QEvent::MouseButtonPress, pos, pos, Qt::LeftButton,
                                  Qt::LeftButton, Qt::ControlModifier);
                QCoreApplication::sendEvent(featItem, &press);
                QMouseEvent release(QEvent::MouseButtonRelease, pos, pos, Qt::LeftButton,
                                    Qt::NoButton, Qt::ControlModifier);
                QCoreApplication::sendEvent(featItem, &release);
                pump(150);
                auto *oscDlg = dynamic_cast<QQuickItem *>(
                    findNamedObject(window, QStringLiteral("terminalOsc8Dialog")));
                check(
                    featItem->property("osc8DialogOpen").toBool() && oscDlg && oscDlg->isVisible(),
                    "交互探针：⌘点击 OSC 8 链接弹防伪确认框");
                featItem->cancelOsc8();
                pump(100);
                check(!featItem->property("osc8DialogOpen").toBool(),
                      "交互探针：取消 OSC 8 确认框");
            }

            // 纯文本 URL hover：命中 span → hoverLinks 覆盖该格；普通 hover
            // 仅下划线不换手型，primary 按住才变 PointingHandCursor。
            {
                const QString needle = QStringLiteral("https://localhost:8080/");
                std::optional<QPoint> urlCell;
                const bool urlReady = waitUntil(
                    [&] {
                        auto snap = ts->snapshot();
                        if (!snap) return false;
                        for (size_t r = 0; r < snap->screen_rows.size(); ++r) {
                            const auto &row = snap->screen_rows[r];
                            if (!row) continue;
                            const QString txt = QString::fromStdString(row->trimmedText());
                            const qsizetype col = txt.indexOf(needle);
                            if (col >= 0) {
                                urlCell = QPoint(static_cast<int>(col) + 3, static_cast<int>(r));
                                return true;
                            }
                        }
                        return false;
                    },
                    5000);
                check(urlReady, "交互探针：URL 文本落屏");
                pump(200);
                if (urlCell) {
                    const qreal dpr = window->effectiveDevicePixelRatio() > 0
                                          ? window->effectiveDevicePixelRatio()
                                          : 1.0;
                    const qreal cw = static_cast<qreal>(featItem->cellWidth()) / dpr;
                    const qreal ch = static_cast<qreal>(featItem->cellHeight()) / dpr;
                    const QPointF pos(featItem->padding() + (urlCell->x() + 0.5) * cw,
                                      featItem->padding() + (urlCell->y() + 0.5) * ch);
                    QHoverEvent hover(QEvent::HoverMove, pos, pos, pos, Qt::NoModifier);
                    QCoreApplication::sendEvent(featItem, &hover);
                    pump(120);
                    const TerminalFrameOptions fo = featItem->frameOptions();
                    bool covered = false;
                    for (const auto &hl : fo.hoverLinks)
                        if (static_cast<int>(hl.row) == urlCell->y() &&
                            static_cast<int>(hl.startCol) <= urlCell->x() &&
                            static_cast<int>(hl.endCol) > urlCell->x())
                            covered = true;
                    check(covered, QStringLiteral("交互探针：URL hover → hoverLinks 覆盖 (%1)")
                                       .arg(fo.hoverLinks.size()));
                    check(featItem->cursor().shape() != Qt::PointingHandCursor,
                          "交互探针：URL 普通 hover 不换手型（仅下划线）");
                    QHoverEvent hoverMod(QEvent::HoverMove, pos, pos, pos, Qt::ControlModifier);
                    QCoreApplication::sendEvent(featItem, &hoverMod);
                    pump(80);
                    check(featItem->cursor().shape() == Qt::PointingHandCursor,
                          "交互探针：URL + primary hover → 手型指针");
                    QHoverEvent leave(QEvent::HoverLeave, QPointF(-10, -10), QPointF(-10, -10),
                                      QPointF(-10, -10), Qt::NoModifier);
                    QCoreApplication::sendEvent(featItem, &leave);
                    pump(60);
                }
            }

            // 右键菜单（非 tracking）→ QML StyledMenu 弹出（无 Qt Widgets）
            {
                QMouseEvent rpress(QEvent::MouseButtonPress, QPointF(40, 40), QPointF(40, 40),
                                   Qt::RightButton, Qt::RightButton, Qt::NoModifier);
                QCoreApplication::sendEvent(featItem, &rpress);
                QObject *ctx = findNamedObject(window, QStringLiteral("terminalContextMenu"));
                auto popupOpen = [ctx] {
                    return ctx &&
                           (ctx->property("visible").toBool() || ctx->property("opened").toBool());
                };
                check(waitUntil([&] { return popupOpen(); }, 1500),
                      "交互探针：右键弹出 terminalContextMenu（QML StyledMenu）");
                const QStringList actionIds = {QStringLiteral("copy"), QStringLiteral("paste"),
                                               QStringLiteral("select-all"), QStringLiteral("find"),
                                               QStringLiteral("clear")};
                bool allItems = true;
                for (const QString &id : actionIds)
                    allItems = allItems && findNamedObject(window, QStringLiteral("terminalMenu.") +
                                                                       id) != nullptr;
                check(
                    allItems,
                    "交互探针：terminalContextMenu 5 个动作项（copy/paste/select-all/find/clear）");
                bool triggered = false;
                if (QObject *selectAllItem =
                        findNamedObject(window, QStringLiteral("terminalMenu.select-all")))
                    triggered = QMetaObject::invokeMethod(selectAllItem, "trigger");
                pump(120);
                check(triggered && featItem->session()->hasSelection(),
                      "交互探针：菜单 Select All 触发 → 选区建立");
                if (ctx && popupOpen()) QMetaObject::invokeMethod(ctx, "close");
                pump(100);
                check(ctx && !popupOpen(), "交互探针：terminalContextMenu 关闭");
                featItem->session()->clearSelection();
            }
        }
        call(selfTest, "closeOnlySheet");
        check(waitUntil(
                  [&] {
                      return !call(selfTest, "hasOpenSheet", featId, {}, 1).toBool() &&
                             call(selfTest, "isArchived", cid8, {}, 1).toBool();
                  },
                  15000),
              "交互探针夹具收尾：drain 完成归档");
        QFile::remove(featPath);
    }

    QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}

}  // namespace SteerSelfTest
