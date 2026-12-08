// sidecar_runtime_test：SidecarRuntime 通用 sidecar 监管 headless 回归
//（sub-app 框架 PR1 任务 2a，docs/subapp-framework.md §5.2/§11.4）。
// 纯控制台 QCoreApplication，绝不打开 GUI。自写最小假 sidecar
//（script/sidecar-test-fixture.mjs，与 pi 桩无关）经真实管道驱动：
//   1. 握手 ok（ready 负载）+ 就绪前排队按序写出（hello 必须是第一行）+
//      控制路由非 hello 行转发 + 无空格行 route=""/未知路由切分 + 控制行
//      解析失败丢弃不失步
//   2. 登录环境一次性异步探针编排（spec.loginShellEnv=true，/bin/sh 快探针；
//      机制本身的既有测试在 env_test，不动）
//   3. 握手版本不匹配：exited(-1) + 队列作废负载 + 按程序路径拉黑（再发不
//      重启，startFailed）+ 换路径可再试
//   4. 崩溃 exitCode=信号号（SIGSEGV=11，Qt 实测语义）
//   5. 整行/半行超限丢弃不失步（setMaxLineBytes 旋钮）
//   6. stderr 尾部 200 行持续读
//   7. stop 宽限到点杀进程组（同组孙进程一起收掉，Unix）
//   8. 启动不可用：找不到程序 startFailed / FailedToStart exited(-1)，
//      pendingFramesDropped 负载逐字
//   9. hostEnv 最后写不被应用环境盖掉 + workingDir/argv 显式装配
// 验证：ctest -R sidecar_runtime 或 ./build/sidecar_runtime_test
#include "SidecarRuntime.h"

#include <QCoreApplication>
#include <QDir>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTimer>

#ifdef Q_OS_UNIX
#include <errno.h>
#include <signal.h>
#include <unistd.h>
#endif

#include <cstdio>
#include <functional>

using steer::host::SidecarRuntime;
using steer::host::SidecarSpec;

namespace {

int s_failures = 0;

void check(bool ok, const QString &what)
{
    if (ok) {
        qDebug().noquote() << "PASS" << what;
    } else {
        qDebug().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

void pump(int ms)
{
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
}

bool waitUntil(const std::function<bool()> &cond, int timeoutMs = 10000)
{
    for (int waited = 0; waited < timeoutMs; waited += 20) {
        if (cond())
            return true;
        pump(20);
    }
    return cond();
}

QString fixturePath()
{
    return QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/script/sidecar-test-fixture.mjs");
}

// 信号录制面：每个相位挂一份新 runtime
struct Recorder {
    QList<QVariantMap> ready;
    QList<QPair<QString, QString>> lines;
    QList<QVariantMap> control;
    QList<int> exits;
    QStringList startFails;
    QList<QList<QByteArray>> dropped;

    void attach(SidecarRuntime *rt)
    {
        QObject::connect(rt, &SidecarRuntime::ready, rt,
                         [this](const QVariantMap &m) { ready.append(m); });
        QObject::connect(rt, &SidecarRuntime::lineReceived, rt,
                         [this](const QString &r, const QString &l) { lines.append({r, l}); });
        QObject::connect(rt, &SidecarRuntime::appControlLine, rt,
                         [this](const QVariantMap &m) { control.append(m); });
        QObject::connect(rt, &SidecarRuntime::exited, rt,
                         [this](int code) { exits.append(code); });
        QObject::connect(rt, &SidecarRuntime::startFailed, rt,
                         [this](const QString &r) { startFails.append(r); });
        QObject::connect(rt, &SidecarRuntime::pendingFramesDropped, rt,
                         [this](const QList<QByteArray> &f) { dropped.append(f); });
    }
};

SidecarSpec baseSpec()
{
    SidecarSpec spec;
    spec.envOverride = QStringLiteral("STEER_SIDECAR_FIXTURE");
    spec.bundleCandidates = QStringList{}; // 测试只走 env 覆盖，不赌构建目录布局
    spec.protocolVersion = 7;
    spec.controlRoute = QStringLiteral("/ctl");
    spec.loginShellEnv = false; // 多数相位走快路径；探针编排单独一个相位
    spec.workingDir = QDir::tempPath();
    return spec;
}

bool hasMarker(const Recorder &rec, const QString &marker)
{
    for (const auto &pair : rec.lines) {
        const QJsonObject o = QJsonDocument::fromJson(pair.second.toUtf8()).object();
        if (o.value(QLatin1String("marker")).toString() == marker)
            return true;
    }
    return false;
}

bool hasControlOp(const Recorder &rec, const QString &op)
{
    for (const QVariantMap &m : rec.control)
        if (m.value(QLatin1String("op")).toString() == op)
            return true;
    return false;
}

int echoIndex(const Recorder &rec, int n)
{
    for (int i = 0; i < rec.lines.size(); ++i) {
        const QJsonObject o = QJsonDocument::fromJson(rec.lines.at(i).second.toUtf8()).object();
        if (o.value(QLatin1String("echo")).toObject().value(QLatin1String("n")).toInt() == n)
            return i;
    }
    return -1;
}

// 等就绪并断言 hello 应答负载（各相位公共前置）。懒启动：先发一行诊断
// hello 触发拉起（Link::hello() 同款语义），否则无命令到达进程永远不起
bool waitReady(SidecarRuntime &rt, Recorder &rec)
{
    rt.sendLine(QStringLiteral("/ctl {\"op\":\"hello\"}"));
    const bool ok = waitUntil([&] { return !rec.ready.isEmpty(); });
    if (ok) {
        const QVariantMap m = rec.ready.first();
        check(m.value(QLatin1String("op")).toString() == QLatin1String("hello")
                  && m.value(QLatin1String("ok")).toBool()
                  && m.value(QLatin1String("piVersion")).toString() == QLatin1String("fixture-1.0")
                  && m.value(QLatin1String("protocolVersion")).toInt() == 7,
              QStringLiteral("ready 负载：hello ok + piVersion + protocolVersion"));
        check(rt.running() && rt.pid() > 0, QStringLiteral("running()/pid() 访问器"));
    }
    return ok;
}

void stopAndExpectZero(SidecarRuntime &rt, Recorder &rec, const QString &phase)
{
    rt.stop();
    check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == 0
              && !rt.running(),
          phase + QStringLiteral("：stop 关 stdin 干净退出（exitCode=0）"));
}

} // namespace

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    // 看门狗：任何相位挂死都不至于无限等
    QTimer::singleShot(180 * 1000, &app, [] {
        qWarning() << "sidecar_runtime_test: 看门狗到点，强制退出";
        QCoreApplication::exit(2);
    });

    qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    qputenv("STEER_SIDECAR_FIXTURE", fixturePath().toUtf8());
    qunsetenv("FIXTURE_PROTOCOL_VERSION");

    // ---- 1. 握手 ok + 就绪前排队按序写出 + 控制面转发 + 切分边界 ----
    {
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        // 就绪前到达：排队，启动后写在 hello 之后按序 flush
        rt.sendLine(QStringLiteral("/data {\"n\":1}"));
        rt.sendLine(QStringLiteral("/data {\"n\":2}"));
        check(waitReady(rt, rec), QStringLiteral("握手 ok：ready 发出"));
        check(waitUntil([&] { return echoIndex(rec, 1) >= 0 && echoIndex(rec, 2) >= 0; }),
              QStringLiteral("就绪前排队的两行都写出"));
        check(echoIndex(rec, 1) < echoIndex(rec, 2), QStringLiteral("排队按序写出（n1 先于 n2）"));
        check(rt.stderrTail().contains(
                  QStringLiteral("[fixture] first=/ctl {\"op\":\"hello\"}")),
              QStringLiteral("hello 是写出的第一行"));

        rt.sendLine(QStringLiteral("/ctl {\"op\":\"ping\"}"));
        check(waitUntil([&] { return hasControlOp(rec, "pong"); }),
              QStringLiteral("控制路由非 hello 行经 appControlLine 转发"));

        rt.sendLine(QStringLiteral("/ctl {\"op\":\"nospace\"}"));
        check(waitUntil([&] {
                  for (const auto &pair : rec.lines)
                      if (pair.first.isEmpty() && pair.second == QLatin1String("bareline"))
                          return true;
                  return false;
              }),
              QStringLiteral("无空格行：route=\"\" letter=整行"));

        rt.sendLine(QStringLiteral("/ctl {\"op\":\"unknownroute\"}"));
        check(waitUntil([&] {
                  for (const auto &pair : rec.lines)
                      if (pair.first == QLatin1String("/other")
                          && pair.second.contains(QLatin1String("unknown-route")))
                          return true;
                  return false;
              }),
              QStringLiteral("未知路由：按第一个空格切 route/letter 盲转发"));

        const int controlBefore = rec.control.size();
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"badcontrol\"}"));
        pump(400);
        check(rec.control.size() == controlBefore,
              QStringLiteral("控制行 JSON 解析失败：告警丢弃，不发 appControlLine"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"ping\"}"));
        check(waitUntil([&] { return rec.control.size() > controlBefore; }),
              QStringLiteral("解析失败后管道不失步"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 1"));
    }

    // ---- 2. 登录环境一次性异步探针编排（/bin/sh 快探针）----
#ifdef Q_OS_UNIX
    {
        const QByteArray shellBefore = qgetenv("SHELL");
        qunsetenv("STEER_PI_NO_LOGIN_ENV");
        qputenv("SHELL", QByteArrayLiteral("/bin/sh"));
        SidecarSpec spec = baseSpec();
        spec.loginShellEnv = true;
        SidecarRuntime rt(spec);
        Recorder rec;
        rec.attach(&rt);
        rt.sendLine(QStringLiteral("/data {\"n\":3}")); // 探针在途时到达：照旧排队
        check(waitReady(rt, rec), QStringLiteral("登录环境探针完成后拉起并握手"));
        check(waitUntil([&] { return echoIndex(rec, 3) >= 0; }),
              QStringLiteral("探针期间排队的行就绪后写出"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 2"));
        if (shellBefore.isEmpty())
            qunsetenv("SHELL");
        else
            qputenv("SHELL", shellBefore);
        qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    }
#endif

    // ---- 3. 版本不匹配拉黑 + 换路径可再试 ----
    {
        qputenv("FIXTURE_PROTOCOL_VERSION", QByteArrayLiteral("8"));
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        rt.sendLine(QStringLiteral("/data {\"n\":4}"));
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == -1
                  && !rt.running() && rec.ready.isEmpty(),
              QStringLiteral("版本不匹配：exited(-1)，不发 ready，进程关停"));
        // 启动前排队的帧在 started 时已按序 flush（hello 之后）；hello 应答
        // 晚于 started，故版本不匹配收尾时队列已空——不发 pendingFramesDropped
        //（与抽取前 finishProcess→invalidateQueue 的空队列早退语义一致）
        check(rec.dropped.isEmpty(),
              QStringLiteral("版本不匹配：队列已在启动时 flush，收尾无作废帧"));

        rt.sendLine(QStringLiteral("/data {\"n\":5}"));
        check(waitUntil([&] { return !rec.startFails.isEmpty(); }) && !rt.running()
                  && rt.pid() == 0 && rec.exits.size() == 1,
              QStringLiteral("拉黑后再发命令：startFailed，不自动重启"));
        check(rec.dropped.size() == 1 && rec.dropped.last() == QList<QByteArray>{
                  QByteArrayLiteral("/data {\"n\":5}\n")},
              QStringLiteral("拉黑路径的队列作废负载逐字"));

        // 换程序路径（env 指向夹具的另一份拷贝）：允许再试
        const QString copy = QDir::tempPath()
            + QStringLiteral("/sidecar-test-fixture-copy-%1.mjs").arg(QCoreApplication::applicationPid());
        QFile::remove(copy);
        check(QFile::copy(fixturePath(), copy), QStringLiteral("夹具拷贝就位"));
        QFile::setPermissions(copy, QFile::permissions(copy) | QFile::ExeOwner | QFile::ExeGroup | QFile::ExeOther);
        qputenv("STEER_SIDECAR_FIXTURE", copy.toUtf8());
        qunsetenv("FIXTURE_PROTOCOL_VERSION");
        rt.sendLine(QStringLiteral("/data {\"n\":6}"));
        check(waitReady(rt, rec), QStringLiteral("换路径后允许再试：握手 ok"));
        check(waitUntil([&] { return echoIndex(rec, 6) >= 0; }), QStringLiteral("换路径后命令写出"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 3"));
        QFile::remove(copy);
        qputenv("STEER_SIDECAR_FIXTURE", fixturePath().toUtf8());
    }

    // ---- 4. 崩溃 exitCode=信号号 ----
#ifdef Q_OS_UNIX
    {
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 4 前置：就绪"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"crash\"}"));
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == SIGSEGV
                  && !rt.running(),
              QStringLiteral("崩溃：exitCode=信号号（SIGSEGV=11）"));
    }
#endif

    // ---- 5. 整行/半行超限丢弃不失步 ----
    {
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 5 前置：就绪"));
        rt.setMaxLineBytes(512);
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"huge\"}"));
        check(waitUntil([&] { return hasMarker(rec, "after-huge"); }),
              QStringLiteral("整行超限：紧随的正常行照常到达"));
        check(!hasMarker(rec, "huge"), QStringLiteral("整行超限：大行被丢弃"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"halfhuge\"}"));
        check(waitUntil([&] { return hasMarker(rec, "after-half"); }),
              QStringLiteral("半行超限：丢到下一换行为止，正常行照常到达"));
        bool leaked = false;
        for (const auto &pair : rec.lines)
            if (pair.second.contains(QLatin1String("yyyy")))
                leaked = true;
        check(!leaked, QStringLiteral("半行超限：余部不漏进分发"));
        rt.setMaxLineBytes(32 * 1024 * 1024);
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"ping\"}"));
        check(waitUntil([&] { return hasControlOp(rec, "pong"); }),
              QStringLiteral("超限丢弃后管道不失步"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 5"));
    }

    // ---- 6. stderr 尾部 200 行 ----
    {
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 6 前置：就绪"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"stderrflood\"}"));
        check(waitUntil([&] { return hasControlOp(rec, "flooded"); }),
              QStringLiteral("stderr 洪泛后控制应答仍到达（持续读不阻塞）"));
        const QStringList tail = rt.stderrTail().split(u'\n');
        check(tail.size() == 200 && tail.last() == QLatin1String("[fixture] flood-249")
                  && rt.stderrTail().contains(QLatin1String("[fixture] flood-50"))
                  && !rt.stderrTail().contains(QLatin1String("[fixture] flood-49")),
              QStringLiteral("stderr 只留尾部 200 行（flood-50..249）"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 6"));
    }

    // ---- 7. stop 宽限到点杀进程组（同组孙进程一起收掉）----
#ifdef Q_OS_UNIX
    {
        SidecarSpec spec = baseSpec();
        spec.quitWaitMs = 400;
        SidecarRuntime rt(spec);
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 7 前置：就绪"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"hang\"}"));
        check(waitUntil([&] { return hasControlOp(rec, "hanging"); }),
              QStringLiteral("hang 模式就位（忽略 stdin 关闭）"));
        qint64 grandchild = 0;
        for (const QString &line : rt.stderrTail().split(u'\n')) {
            const QString prefix = QStringLiteral("[fixture] grandchild=");
            if (line.startsWith(prefix))
                grandchild = line.mid(prefix.size()).toLongLong();
        }
        check(grandchild > 0, QStringLiteral("孙进程 pid 已报告"));
        rt.stop();
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == SIGKILL
                  && !rt.running(),
              QStringLiteral("宽限到点杀进程组：exited=SIGKILL(9)"));
        const bool grandchildGone = waitUntil([&] {
            return ::kill(static_cast<pid_t>(grandchild), 0) == -1 && errno == ESRCH;
        }, 3000);
        check(grandchildGone, QStringLiteral("同组孙进程一起被收掉（无残留）"));
    }
#endif

    // ---- 8. 启动不可用：startFailed / FailedToStart 与作废负载 ----
    {
        // (a) 找不到程序（env 覆盖为空、无候选）：startFailed，不走 exited
        qputenv("STEER_SIDECAR_FIXTURE", QByteArrayLiteral(""));
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        rt.sendLine(QStringLiteral("/data {\"n\":7}"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"ping\"}"));
        check(waitUntil([&] { return rec.startFails.size() == 2; }) && rec.exits.isEmpty()
                  && !rt.running(),
              QStringLiteral("找不到程序：每条命令各 startFailed 一次，不发 exited"));
        check(rec.dropped.size() == 2
                  && rec.dropped.at(0) == QList<QByteArray>{QByteArrayLiteral("/data {\"n\":7}\n")}
                  && rec.dropped.at(1) == QList<QByteArray>{QByteArrayLiteral("/ctl {\"op\":\"ping\"}\n")},
              QStringLiteral("找不到程序：逐次作废负载逐字，队列不积压"));
    }
    {
        // (b) 程序路径存在性不检查（env 覆盖原样用）→ FailedToStart → exited(-1)
        qputenv("STEER_SIDECAR_FIXTURE", QByteArrayLiteral("/nonexistent/sidecar-test/zu"));
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        rt.sendLine(QStringLiteral("/data {\"n\":8}"));
        rt.sendLine(QStringLiteral("/data {\"n\":9}"));
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == -1
                  && !rt.running(),
              QStringLiteral("FailedToStart：exited(-1)，不自动循环重启"));
        check(!rec.dropped.isEmpty()
                  && rec.dropped.last() == QList<QByteArray>{
                      QByteArrayLiteral("/data {\"n\":8}\n"), QByteArrayLiteral("/data {\"n\":9}\n")},
              QStringLiteral("FailedToStart：启动队列整批作废，负载逐字"));
        qputenv("STEER_SIDECAR_FIXTURE", fixturePath().toUtf8());
    }

    // ---- 9. hostEnv 最后写 + workingDir/argv 显式装配 ----
    {
        qputenv("STEER_SIDECAR_HOSTKEY", QByteArrayLiteral("app-value"));
        qputenv("STEER_SIDECAR_APPKEY", QByteArrayLiteral("app-only"));
        const QString workDir = QDir::tempPath()
            + QStringLiteral("/sidecar-test-workdir-%1").arg(QCoreApplication::applicationPid());
        QDir().mkpath(workDir);
        SidecarSpec spec = baseSpec();
        spec.workingDir = workDir;
        spec.argv = QStringList{QStringLiteral("--fixture-flag")};
        spec.hostEnv = QMap<QString, QString>{
            {QStringLiteral("STEER_SIDECAR_HOSTKEY"), QStringLiteral("host-wins")},
        };
        SidecarRuntime rt(spec);
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 9 前置：就绪"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"envreport\"}"));
        check(waitUntil([&] { return hasControlOp(rec, "reported"); }),
              QStringLiteral("envreport 应答到达"));
        const QString tail = rt.stderrTail();
        check(tail.contains(QStringLiteral("[fixture-env] STEER_SIDECAR_HOSTKEY=host-wins"))
                  && !tail.contains(QStringLiteral("STEER_SIDECAR_HOSTKEY=app-value")),
              QStringLiteral("hostEnv 最后写：不被应用继承环境盖掉"));
        check(tail.contains(QStringLiteral("[fixture-env] STEER_SIDECAR_APPKEY=app-only")),
              QStringLiteral("应用继承环境照常到达"));
        // macOS 的 TMPDIR 带 /var → /private/var 符号链接，node 的 cwd 报
        // 解析后的规范路径——按规范路径比对
        check(tail.contains(QStringLiteral("[fixture] cwd=%1")
                                .arg(QFileInfo(workDir).canonicalFilePath())),
              QStringLiteral("workingDir 显式装配"));
        check(tail.contains(QStringLiteral("--fixture-flag")),
              QStringLiteral("argv 显式装配（不经 shell）"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 9"));
        QDir(workDir).removeRecursively();
        qunsetenv("STEER_SIDECAR_HOSTKEY");
        qunsetenv("STEER_SIDECAR_APPKEY");
    }

    qDebug().noquote() << (s_failures == 0 ? "SIDECAR_RUNTIME_TEST OK" : "SIDECAR_RUNTIME_TEST FAILED");
    return s_failures == 0 ? 0 : 1;
}