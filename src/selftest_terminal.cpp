// 自检 TERMINAL 组合：终端 sheet 集成（入口探针 / 注册语义 / graceful 终止 /
// forceHook 兜底 / 不驱逐 / restore never）。从 selftest.cpp 纯移动。
#include "selftest_util.h"

namespace SteerSelfTest {

// ---- TERMINAL_SHEET. 终端 sheet 集成（STEER_SELFTEST_TERMINAL_SHEET=1）：
// 入口三处探针、注册语义（qml 承载 / restore never / graceful(5000)）、
// graceful 终止闭环（drain → needsTime → proceed → terminate → exited →
// done → 摘页签）、forceHook 强释兜底（trap 脚本吞 SIGHUP/TERM 模拟
// terminate 不应答）、不驱逐（切换容器终端进程存活）、restore never 投影滤除。
// 像素不在自检（render_test 已覆盖）；Makefile 另以 QT_QUICK_BACKEND=
// software 重跑本组，验证 software 后备下 session 照常跑、占位随标记叠显。
// 本组不触 Pi 后端（夹具容器不带 WebEngine 页），早于基础场景返回
int runTerminalSheet(QQuickWindow *window, QQuickItem *selfTest)
{
    const bool softwareExpected = window->rendererInterface()->graphicsApi()
        == QSGRendererInterface::GraphicsApi::Software;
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
    const QJsonObject spec = QJsonDocument::fromJson(
        call(selfTest, "sheetSpecJson", QStringLiteral("terminal"), {}, 1)
            .toString().toUtf8()).object();
    check(spec["hosting"].toString() == QLatin1String("qml")
              && spec["restore"].toString() == QLatin1String("never")
              && spec["termination"].toString() == QLatin1String("graceful")
              && spec["graceMs"].toInt() == 5000,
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
    const bool bodyReady = body
        || waitUntil([&] { body = bodyOf(termId); return body != nullptr; });
    check(bodyReady && body, "body 就位（terminalSheet）");
    const bool startedOk = body && waitUntil([&] {
        return body->property("sessionStarted").toBool();
    }, 10000);
    check(startedOk, "session 起跑（software 后备下照常）");
    const qint64 pid = body ? body->property("sessionPid").toLongLong() : -1;
    check(pid > 0, "子进程可探（pid 锚定）");

    // software 后备：占位层随 softwareFallback 翻转。GPU 后端（offscreen
    // 默认 RHI）恒隐；QT_QUICK_BACKEND=software 组合下真叠显
    QQuickItem *overlay = body ? findItem(body.data(), QStringLiteral("terminalSoftwareFallback"))
                               : nullptr;
    check(overlay != nullptr, "software 后备：占位层就位");
    if (softwareExpected) {
        const bool shown = overlay && waitUntil([&] { return overlay->isVisible(); }, 5000);
        check(shown, "software 后备：占位叠显（「终端需要 GPU 渲染」，session 仍跑）");
    } else {
        check(overlay && !overlay->isVisible(), "GPU 后端：占位不显示");
    }

    // TS4. restore never：保存投影滤除——落盘文件树折叠、描述符表无 terminal
    pump(120);   // instantiate 已 flushPersist 立即落盘，让写盘事件落定
    const QJsonObject persisted = QJsonDocument::fromJson(
        call(selfTest, "persistedLayoutJson", cid, {}, 1).toString().toUtf8()).object();
    check(persisted["v"].toInt() == 1
              && !persisted["sheets"].toObject().contains(termId)
              && persisted["root"].isNull(),
          "restore never：落盘投影滤除 terminal（树折叠为空、无描述符）");

    // TS5. graceful close：closeTab 走 drain → needsTime → proceed(5000) →
    // terminate → exited → done → 摘页签；末页签关闭随后自动归档
    call(selfTest, "closeOnlySheet");
    const bool exitedSeen = waitUntil([&] {
        return !body || body->property("sessionExited").toBool();
    }, 10000);
    check(exitedSeen, "close：terminate 后 exited 上报（done 的前置）");
    const bool tabGone = waitUntil([&] {
        return !call(selfTest, "hasOpenSheet", termId, {}, 1).toBool();
    }, 8000);
    check(tabGone, "close：drain 完成、常驻层摘除");
    check(processGone(pid), "close：子进程退出（SIGHUP 优雅路径，无残留）");
    check(call(selfTest, "isArchived", cid, {}, 1).toBool(),
          "close：末页签关闭触发自动归档（容器可逆归档）");

    // TS6. forceHook 兜底：trap 脚本吞 SIGHUP/TERM（terminate 不应答），
    // 宽限到点宿主调 forceHook → terminate(0) 两级 0ms 升级 = 组 SIGKILL
    const QString trapPath = QDir::tempPath()
        + QStringLiteral("/steer-selftest-stubborn-shell-%1.sh")
              .arg(QCoreApplication::applicationPid());
    {
        QFile trap(trapPath);
        if (trap.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            trap.write("#!/bin/sh\n"
                       "trap '' HUP TERM INT QUIT\n"
                       "while :; do sleep 3600; done\n");
            trap.setPermissions(QFile::ReadOwner | QFile::WriteOwner
                                | QFile::ExeOwner | QFile::ExeGroup
                                | QFile::ExeOther);
        }
    }
    const QString cid2 = call(selfTest, "setupTerminalContainer").toString();
    const QString stubId = call(selfTest, "setupTerminal", trapPath, {}, 1).toString();
    QPointer<QQuickItem> stubBody;
    const bool stubReady = waitUntil([&] {
        stubBody = bodyOf(stubId);
        return stubBody != nullptr;
    })
        && waitUntil([&] { return stubBody && stubBody->property("sessionStarted").toBool(); },
                     10000);
    check(stubReady, "forceHook 夹具：trap shell 起跑（吞 SIGHUP/TERM）");
    const qint64 stubPid = stubBody ? stubBody->property("sessionPid").toLongLong() : -1;
    call(selfTest, "archiveContainer", cid2, {}, 1);
    // 终端无 askUser：declare 同步 needsTime → cleanup proceed(5000)，
    // 5s 宽限到点 forceHook 强释 → settled → 归档
    const bool forced = waitUntil([&] {
        return call(selfTest, "drainPhase").toString() == QLatin1String("idle")
            && call(selfTest, "isArchived", cid2, {}, 1).toBool()
            && !call(selfTest, "hasOpenSheet", stubId, {}, 1).toBool();
    }, 15000);
    check(forced, "forceHook：terminate 不应答宽限到点强释、归档完成");
    check(waitUntil([&] { return processGone(stubPid); }, 8000),
          "forceHook：强释后子进程清场（SIGKILL，无残留）");
    QFile::remove(trapPath);

    // TS7. 不驱逐：容器切换永不终止终端进程——再开 5 个容器，原终端
    // body 常驻、子进程存活；显式归档仍走 drain 优雅释放（无残留）
    const QString cid3 = call(selfTest, "setupTerminalContainer").toString();
    const QString keepId = call(selfTest, "setupTerminal", QVariant(), {}, 1).toString();
    QPointer<QQuickItem> keepBody;
    const bool keepReady = waitUntil([&] {
        keepBody = bodyOf(keepId);
        return keepBody != nullptr;
    })
        && waitUntil([&] { return keepBody && keepBody->property("sessionStarted").toBool(); },
                     10000);
    check(keepReady, "不驱逐夹具：终端起跑");
    const qint64 keepPid = keepBody ? keepBody->property("sessionPid").toLongLong() : -1;
    for (int i = 0; i < 5; i++)
        call(selfTest, "setupTerminalContainer");
    // 给旧逐出路径一个暴露窗口：切换后 body 仍常驻、进程仍存活
    pump(500);
    check(call(selfTest, "hasOpenSheet", keepId, {}, 1).toBool(),
          "不驱逐：切换容器后终端 body 仍常驻");
    check(!keepBody.isNull(),
          "不驱逐：body 不销毁（句柄/契约同终点）");
#if defined(Q_OS_UNIX)
    check(processAlive(keepPid),
          "不驱逐：容器切换不终止终端子进程");
#endif
    // 显式归档仍走 drain 优雅释放：子进程无残留
    call(selfTest, "archiveContainer", cid3, {}, 1);
    check(waitUntil([&] { return call(selfTest, "isArchived", cid3, {}, 1).toBool(); },
                    8000),
          "显式归档：drain 优雅释放完成");
    check(waitUntil([&] { return processGone(keepPid); }, 8000),
          "显式归档：子进程清场（无残留）");

    // TS8. 自然退出关页签（TerminalSheet onExited，#4）：脚本自行 exit 7
    //（非零退出码——任何退出码都关），不经 terminate、drain 不在场（相态
    // idle）→ body 自动走 closeSheetById 产品路径 → drain 闭环（此刻
    // sessionExited 已 true，proceed 一到即 done）→ 摘页签 + 末页签自动
    // 归档 + 子进程消亡。drain 在场的退出（TS5 close、TS6 forceHook）不
    // 重复 close：相态非 idle 时 onExited 只走 finishRelease
    const QString exitShellPath = QDir::tempPath()
        + QStringLiteral("/steer-selftest-exit-shell-%1.sh")
              .arg(QCoreApplication::applicationPid());
    {
        QFile exitShell(exitShellPath);
        if (exitShell.open(QIODevice::WriteOnly | QIODevice::Truncate)) {
            exitShell.write("#!/bin/sh\n"
                            "printf 'bye\\n'\n"
                            "exit 7\n");
            exitShell.setPermissions(QFile::ReadOwner | QFile::WriteOwner
                                     | QFile::ExeOwner | QFile::ExeGroup
                                     | QFile::ExeOther);
        }
    }
    const QString cid4 = call(selfTest, "setupTerminalContainer").toString();
    const QString exitId = call(selfTest, "setupTerminal", exitShellPath, {}, 1).toString();
    QPointer<QQuickItem> exitBody;
    const bool exitFixtureReady = waitUntil([&] {
        exitBody = bodyOf(exitId);
        return exitBody != nullptr;
    })
        && waitUntil([&] { return exitBody && exitBody->property("sessionStarted").toBool(); },
                     10000);
    check(exitFixtureReady, "自然退出夹具：终端起跑");
    const qint64 exitPid = exitBody ? exitBody->property("sessionPid").toLongLong() : -1;
    check(waitUntil([&] {
              // body 先亡也算过：页签摘除只能由 onExited → closeSheetById
              // 触达，sessionExited 必先于摘除置位（closeSheetById 走 drain，
              // 摘除发生在 done 之后）
              return !exitBody || exitBody->property("sessionExited").toBool();
          }, 10000),
          "自然退出：脚本自行 exit（不经 terminate，onExited 上报）");
    check(waitUntil([&] { return !call(selfTest, "hasOpenSheet", exitId, {}, 1).toBool(); },
                    10000),
          "自然退出：页签自动摘除（非零退出码 7 同样关，closeSheetById 路径）");
    check(!exitBody || exitBody->property("exitCode").toInt() == 7,
          "自然退出：退出码 7 原样上报（body 存续窗口内可见）");
    check(waitUntil([&] { return call(selfTest, "isArchived", cid4, {}, 1).toBool(); },
                    8000),
          "自然退出：末页签关闭触发自动归档");
    check(waitUntil([&] { return processGone(exitPid); }, 8000),
          "自然退出：子进程消亡（资源回收，无残留）");
    QFile::remove(exitShellPath);

    QDir(qEnvironmentVariable("STEER_STATE_ROOT")).removeRecursively();
    qDebug().noquote() << (s_failures == 0 ? "SELFTEST OK" : "SELFTEST FAILED");
    return s_failures == 0 ? 0 : 1;
}


} // namespace SteerSelfTest
