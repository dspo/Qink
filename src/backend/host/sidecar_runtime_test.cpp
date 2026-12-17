// sidecar_runtime_test：SidecarRuntime 通用 sidecar 监管 headless 回归
//（sub-app 框架 PR1 任务 2a，docs/subapp-framework.md §5.2/§11.4）。
// 纯控制台 QCoreApplication，绝不打开 GUI。自写最小假 sidecar
//（script/sidecar-test-fixture.mjs，与 pi 桩无关）经真实管道驱动：
//   0. 分帧器纯逻辑（不起进程）：wrap → feed 逐字节/整块切帧一致、超限帧丢弃
//      不失步、reset 丢掉半帧（换行与长度前缀两种分帧各跑一遍）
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
//  10. 长度前缀分帧（spec.framing=LengthPrefix + FIXTURE_FRAMING）：握手、
//      sendFrame/frameReceived 往返逐字节（含空格/\n/NUL/非 UTF-8）、跨读重组、
//      超长帧丢弃不失步、宿主路由照常、作废负载是已包装帧（含帧头）
//  11. 宿主路由 /host：JSON 行 → hostLine；非法 JSON 告警丢弃不失步；不进
//      数据面；hostRoute 按 spec 声明
//  12. 换行分帧下 frameReceived 与 lineReceived 同帧同切分；只连字节面
//      （不连 lineReceived）照常到达
//  13. 未起跑时的 stop：探针在途 → 取消这次拉起（回调不再起进程）+ 排队帧
//      作废并通知；下一条新帧重新拉起，作废的帧不复活（Unix）
// 验证：ctest -R sidecar_runtime 或 ./build/sidecar_runtime_test
#include <QCoreApplication>
#include <QDir>
#include <QEventLoop>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QJsonObject>
#include <QTimer>

#include "SidecarFraming.h"
#include "SidecarRuntime.h"

#ifdef Q_OS_UNIX
#include <errno.h>
#include <signal.h>
#include <unistd.h>
#endif

#include <cstdio>
#include <functional>

using steer::host::SidecarFramer;
using steer::host::SidecarFraming;
using steer::host::SidecarRuntime;
using steer::host::SidecarSpec;

namespace {

int s_failures = 0;

void check(bool ok, const QString &what) {
    if (ok) {
        qDebug().noquote() << "PASS" << what;
    } else {
        qDebug().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

void pump(int ms) {
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
}

bool waitUntil(const std::function<bool()> &cond, int timeoutMs = 10000) {
    for (int waited = 0; waited < timeoutMs; waited += 20) {
        if (cond()) return true;
        pump(20);
    }
    return cond();
}

QString fixturePath() {
    return QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/script/sidecar-test-fixture.mjs");
}

// 信号录制面：每个相位挂一份新 runtime
typedef QPair<QString, QByteArray> Frame;
struct Recorder {
    QList<QVariantMap> ready;
    QList<QPair<QString, QString>> lines;  // 文本面 lineReceived
    QList<Frame> frames;                   // 字节面 frameReceived
    QList<QVariantMap> control;
    QList<QVariantMap> host;  // 宿主路由 hostLine
    QList<int> exits;
    QStringList startFails;
    QList<QList<QByteArray>> dropped;

    // textFace=false：故意不连 lineReceived（字节面消费者），验证字节面不依赖
    // 文本面的连接
    void attach(SidecarRuntime *rt, bool textFace = true) {
        QObject::connect(rt, &SidecarRuntime::ready, rt,
                         [this](const QVariantMap &m) { ready.append(m); });
        if (textFace) {
            QObject::connect(rt, &SidecarRuntime::lineReceived, rt,
                             [this](const QString &r, const QString &l) { lines.append({r, l}); });
        }
        QObject::connect(rt, &SidecarRuntime::frameReceived, rt,
                         [this](const QString &a, const QByteArray &p) { frames.append({a, p}); });
        QObject::connect(rt, &SidecarRuntime::appControlLine, rt,
                         [this](const QVariantMap &m) { control.append(m); });
        QObject::connect(rt, &SidecarRuntime::hostLine, rt,
                         [this](const QVariantMap &m) { host.append(m); });
        QObject::connect(rt, &SidecarRuntime::exited, rt, [this](int code) { exits.append(code); });
        QObject::connect(rt, &SidecarRuntime::startFailed, rt,
                         [this](const QString &r) { startFails.append(r); });
        QObject::connect(rt, &SidecarRuntime::pendingFramesDropped, rt,
                         [this](const QList<QByteArray> &f) { dropped.append(f); });
    }
};

SidecarSpec baseSpec() {
    SidecarSpec spec;
    spec.envOverride = QStringLiteral("STEER_SIDECAR_FIXTURE");
    spec.bundleCandidates = QStringList{};  // 测试只走 env 覆盖，不赌构建目录布局
    spec.protocolVersion = 7;
    spec.controlRoute = QStringLiteral("/ctl");
    spec.loginShellEnv = false;  // 多数相位走快路径；探针编排单独一个相位
    spec.workingDir = QDir::tempPath();
    return spec;
}

bool hasMarker(const Recorder &rec, const QString &marker) {
    for (const auto &pair : rec.lines) {
        const QJsonObject o = QJsonDocument::fromJson(pair.second.toUtf8()).object();
        if (o.value(QLatin1String("marker")).toString() == marker) return true;
    }
    return false;
}

bool hasControlOp(const Recorder &rec, const QString &op) {
    for (const QVariantMap &m : rec.control)
        if (m.value(QLatin1String("op")).toString() == op) return true;
    return false;
}

int echoIndex(const Recorder &rec, int n) {
    for (int i = 0; i < rec.lines.size(); ++i) {
        const QJsonObject o = QJsonDocument::fromJson(rec.lines.at(i).second.toUtf8()).object();
        if (o.value(QLatin1String("echo")).toObject().value(QLatin1String("n")).toInt() == n)
            return i;
    }
    return -1;
}

// 等就绪并断言 hello 应答负载（各相位公共前置）。懒启动：先发一行诊断
// hello 触发拉起（Link::hello() 同款语义），否则无命令到达进程永远不起
bool waitReady(SidecarRuntime &rt, Recorder &rec) {
    rt.sendLine(QStringLiteral("/ctl {\"op\":\"hello\"}"));
    const bool ok = waitUntil([&] { return !rec.ready.isEmpty(); });
    if (ok) {
        const QVariantMap m = rec.ready.first();
        check(m.value(QLatin1String("op")).toString() == QLatin1String("hello") &&
                  m.value(QLatin1String("ok")).toBool() &&
                  m.value(QLatin1String("piVersion")).toString() == QLatin1String("fixture-1.0") &&
                  m.value(QLatin1String("protocolVersion")).toInt() == 7,
              QStringLiteral("ready 负载：hello ok + piVersion + protocolVersion"));
        check(rt.running() && rt.pid() > 0, QStringLiteral("running()/pid() 访问器"));
    }
    return ok;
}

void stopAndExpectZero(SidecarRuntime &rt, Recorder &rec, const QString &phase) {
    rt.stop();
    check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == 0 && !rt.running(),
          phase + QStringLiteral("：stop 关 stdin 干净退出（exitCode=0）"));
}

// 字节面：首个命中地址的帧下标（无则 -1）
int frameIndex(const Recorder &rec, const QString &address) {
    for (int i = 0; i < rec.frames.size(); ++i)
        if (rec.frames.at(i).first == address) return i;
    return -1;
}

bool hasFrameAddress(const Recorder &rec, const QString &address) {
    return frameIndex(rec, address) >= 0;
}

// 分帧器纯逻辑：wrap 出的字节流喂回去，逐字节与整块两种喂法切出的帧体一致
void checkFramerRoundTrip(SidecarFraming framing, const QString &name) {
    // 空帧体 / 二进制（NUL 与非法 UTF-8）/ 前导空格 / 超限帧（上限 512）夹在
    // 中间 / 紧随的正常帧。换行分帧的帧体不能含 \n，长度前缀可以——后者多带
    // 一个含 \n 的帧体验证负载不分帧
    QList<QByteArray> expected{
        QByteArrayLiteral("/a {\"x\":1}"),
        QByteArray(),
        QByteArray::fromHex("00fffe80c3a9"),
    };
    if (framing == SidecarFraming::LengthPrefix) expected.append(QByteArrayLiteral("nl\ninside\n"));
    expected.append(QByteArrayLiteral("tail"));

    auto framer = SidecarFramer::create(framing, 512);
    QByteArray stream;
    for (int i = 0; i < expected.size(); ++i) {
        if (i == 2) stream += framer->wrap(QByteArray(600, 'q'));  // 超限帧：只丢它
        stream += framer->wrap(expected.at(i));
    }

    QList<QByteArray> out;
    for (char c : std::as_const(stream)) framer->feed(QByteArray(1, c), &out);
    check(out == expected, name + QStringLiteral("：逐字节喂入，超限帧丢弃、其余帧体逐字节一致"));

    out.clear();
    framer = SidecarFramer::create(framing, 512);
    framer->feed(stream, &out);
    check(out == expected, name + QStringLiteral("：整块喂入与逐字节一致"));

    // reset：半帧在缓冲时复位，残留不带到下一段
    out.clear();
    auto framer4 = SidecarFramer::create(framing, 512);
    const QByteArray half = framer4->wrap(QByteArrayLiteral("stale half"));
    framer4->feed(half.left(half.size() - 1), &out);
    framer4->reset();
    framer4->feed(framer4->wrap(QByteArrayLiteral("after reset")), &out);
    check(out == QList<QByteArray>{QByteArrayLiteral("after reset")},
          name + QStringLiteral("：reset 丢掉缓冲中的半帧"));
}

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    // 看门狗：任何相位挂死都不至于无限等
    QTimer::singleShot(180 * 1000, &app, [] {
        qWarning() << "sidecar_runtime_test: 看门狗到点，强制退出";
        QCoreApplication::exit(2);
    });

    qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    qputenv("STEER_SIDECAR_FIXTURE", fixturePath().toUtf8());
    qunsetenv("FIXTURE_PROTOCOL_VERSION");
    qunsetenv("FIXTURE_FRAMING");

    // ---- 0. 分帧器纯逻辑（不起进程；换行与长度前缀各跑一遍）----
    checkFramerRoundTrip(SidecarFraming::Newline, QStringLiteral("换行分帧"));
    checkFramerRoundTrip(SidecarFraming::LengthPrefix, QStringLiteral("长度前缀分帧"));
    {
        // 长度前缀的超限在帧头就判定：帧头声明 600 B（上限 512）→ 整帧按计数跳过，
        // 分两次到也不失步；帧体一字不缓冲
        auto framer = SidecarFramer::create(SidecarFraming::LengthPrefix, 512);
        const QByteArray big =
            framer->wrap(QByteArray(600, 'q')) + framer->wrap(QByteArrayLiteral("next"));
        QList<QByteArray> out;
        framer->feed(big.left(4 + 100), &out);  // 帧头 + 帧体前 100 B
        framer->feed(big.mid(4 + 100), &out);   // 余部 + 下一帧
        check(out == QList<QByteArray>{QByteArrayLiteral("next")},
              QStringLiteral("长度前缀分帧：超限帧分批到达按计数跳完，紧跟的帧照常切出"));
    }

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
        check(rt.stderrTail().contains(QStringLiteral("[fixture] first=/ctl {\"op\":\"hello\"}")),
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
                      if (pair.first == QLatin1String("/other") &&
                          pair.second.contains(QLatin1String("unknown-route")))
                          return true;
                  return false;
              }),
              QStringLiteral("未知路由：按第一个空格切 route/letter 盲转发"));

        const int controlBefore = static_cast<int>(rec.control.size());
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
        rt.sendLine(QStringLiteral("/data {\"n\":3}"));  // 探针在途时到达：照旧排队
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
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == -1 &&
                  !rt.running() && rec.ready.isEmpty(),
              QStringLiteral("版本不匹配：exited(-1)，不发 ready，进程关停"));
        // 启动前排队的帧在 started 时已按序 flush（hello 之后）；hello 应答
        // 晚于 started，故版本不匹配收尾时队列已空——不发 pendingFramesDropped
        //（与抽取前 finishProcess→invalidateQueue 的空队列早退语义一致）
        check(rec.dropped.isEmpty(),
              QStringLiteral("版本不匹配：队列已在启动时 flush，收尾无作废帧"));

        rt.sendLine(QStringLiteral("/data {\"n\":5}"));
        check(waitUntil([&] { return !rec.startFails.isEmpty(); }) && !rt.running() &&
                  rt.pid() == 0 && rec.exits.size() == 1,
              QStringLiteral("拉黑后再发命令：startFailed，不自动重启"));
        check(rec.dropped.size() == 1 &&
                  rec.dropped.last() == QList<QByteArray>{QByteArrayLiteral("/data {\"n\":5}\n")},
              QStringLiteral("拉黑路径的队列作废负载逐字"));

        // 换程序路径（env 指向夹具的另一份拷贝）：允许再试
        const QString copy = QDir::tempPath() + QStringLiteral("/sidecar-test-fixture-copy-%1.mjs")
                                                    .arg(QCoreApplication::applicationPid());
        QFile::remove(copy);
        check(QFile::copy(fixturePath(), copy), QStringLiteral("夹具拷贝就位"));
        QFile::setPermissions(
            copy, QFile::permissions(copy) | QFile::ExeOwner | QFile::ExeGroup | QFile::ExeOther);
        qputenv("STEER_SIDECAR_FIXTURE", copy.toUtf8());
        qunsetenv("FIXTURE_PROTOCOL_VERSION");
        rt.sendLine(QStringLiteral("/data {\"n\":6}"));
        check(waitReady(rt, rec), QStringLiteral("换路径后允许再试：握手 ok"));
        check(waitUntil([&] { return echoIndex(rec, 6) >= 0; }),
              QStringLiteral("换路径后命令写出"));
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
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == SIGSEGV &&
                  !rt.running(),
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
            if (pair.second.contains(QLatin1String("yyyy"))) leaked = true;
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
        check(tail.size() == 200 && tail.last() == QLatin1String("[fixture] flood-249") &&
                  rt.stderrTail().contains(QLatin1String("[fixture] flood-50")) &&
                  !rt.stderrTail().contains(QLatin1String("[fixture] flood-49")),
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
            if (line.startsWith(prefix)) grandchild = line.mid(prefix.size()).toLongLong();
        }
        check(grandchild > 0, QStringLiteral("孙进程 pid 已报告"));
        rt.stop();
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == SIGKILL &&
                  !rt.running(),
              QStringLiteral("宽限到点杀进程组：exited=SIGKILL(9)"));
        const bool grandchildGone = waitUntil(
            [&] { return ::kill(static_cast<pid_t>(grandchild), 0) == -1 && errno == ESRCH; },
            3000);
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
        check(waitUntil([&] { return rec.startFails.size() == 2; }) && rec.exits.isEmpty() &&
                  !rt.running(),
              QStringLiteral("找不到程序：每条命令各 startFailed 一次，不发 exited"));
        check(rec.dropped.size() == 2 &&
                  rec.dropped.at(0) == QList<QByteArray>{QByteArrayLiteral("/data {\"n\":7}\n")} &&
                  rec.dropped.at(1) ==
                      QList<QByteArray>{QByteArrayLiteral("/ctl {\"op\":\"ping\"}\n")},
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
        check(waitUntil([&] { return !rec.exits.isEmpty(); }) && rec.exits.last() == -1 &&
                  !rt.running(),
              QStringLiteral("FailedToStart：exited(-1)，不自动循环重启"));
        check(!rec.dropped.isEmpty() &&
                  rec.dropped.last() == QList<QByteArray>{QByteArrayLiteral("/data {\"n\":8}\n"),
                                                          QByteArrayLiteral("/data {\"n\":9}\n")},
              QStringLiteral("FailedToStart：启动队列整批作废，负载逐字"));
        qputenv("STEER_SIDECAR_FIXTURE", fixturePath().toUtf8());
    }

    // ---- 9. hostEnv 最后写 + workingDir/argv 显式装配 ----
    {
        qputenv("STEER_SIDECAR_HOSTKEY", QByteArrayLiteral("app-value"));
        qputenv("STEER_SIDECAR_APPKEY", QByteArrayLiteral("app-only"));
        const QString workDir =
            QDir::tempPath() +
            QStringLiteral("/sidecar-test-workdir-%1").arg(QCoreApplication::applicationPid());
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
        check(tail.contains(QStringLiteral("[fixture-env] STEER_SIDECAR_HOSTKEY=host-wins")) &&
                  !tail.contains(QStringLiteral("STEER_SIDECAR_HOSTKEY=app-value")),
              QStringLiteral("hostEnv 最后写：不被应用继承环境盖掉"));
        check(tail.contains(QStringLiteral("[fixture-env] STEER_SIDECAR_APPKEY=app-only")),
              QStringLiteral("应用继承环境照常到达"));
        // macOS 的 TMPDIR 带 /var → /private/var 符号链接，node 的 cwd 报
        // 解析后的规范路径——按规范路径比对
        check(tail.contains(
                  QStringLiteral("[fixture] cwd=%1").arg(QFileInfo(workDir).canonicalFilePath())),
              QStringLiteral("workingDir 显式装配"));
        check(tail.contains(QStringLiteral("--fixture-flag")),
              QStringLiteral("argv 显式装配（不经 shell）"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 9"));
        QDir(workDir).removeRecursively();
        qunsetenv("STEER_SIDECAR_HOSTKEY");
        qunsetenv("STEER_SIDECAR_APPKEY");
    }

    // ---- 10. 长度前缀分帧：握手 + 字节面往返 + 跨读重组 + 超长帧丢弃不失步 ----
    {
        qputenv("FIXTURE_FRAMING", QByteArrayLiteral("length-prefix"));
        SidecarSpec spec = baseSpec();
        spec.framing = SidecarFraming::LengthPrefix;
        SidecarRuntime rt(spec);
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("长度前缀分帧：握手 ok（hello 按声明分帧写出）"));
        check(rt.stderrTail().contains(QStringLiteral("[fixture] first=/ctl {\"op\":\"hello\"}")),
              QStringLiteral("长度前缀分帧：hello 是写出的第一帧"));

        // 负载含空格 / 制表 / \n / \r / NUL / 非法 UTF-8 / 合法多字节：逐字节相等
        const QByteArray payload = QByteArrayLiteral("sp ace\ttab nl\nnext cr\r nul") +
                                   QByteArray(1, '\0') + QByteArrayLiteral(" end ") +
                                   QByteArray::fromHex("fffe80c3a9e4bda0");
        rt.sendFrame(QByteArrayLiteral("/bin/echo ") + payload);
        check(waitUntil([&] { return frameIndex(rec, QStringLiteral("/bin/echo")) >= 0; }) &&
                  rec.frames.at(frameIndex(rec, QStringLiteral("/bin/echo"))).second == payload,
              QStringLiteral("字节面往返：address 按第一个空格切出，payload 逐字节相等"));

        // 公共频道（address 为空：帧体以空格开头）
        rt.sendFrame(QByteArrayLiteral(" public hello"));
        check(waitUntil([&] { return hasFrameAddress(rec, QString()); }) &&
                  rec.frames.at(frameIndex(rec, QString())) ==
                      Frame{QString(), QByteArrayLiteral("public hello")},
              QStringLiteral("公共频道：address 为空、payload 为空格后的负载"));

        // 跨读重组：夹具把一帧拆两次写（帧头 + 前段，30ms 后余部）
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"splitframe\"}"));
        check(waitUntil([&] { return hasFrameAddress(rec, QStringLiteral("/bin/split")); }) &&
                  rec.frames.at(frameIndex(rec, QStringLiteral("/bin/split"))) ==
                      Frame{QStringLiteral("/bin/split"),
                            QByteArrayLiteral("written in two parts\nwith a newline")},
              QStringLiteral("跨读重组：帧头与帧体分批到达，负载含 \\n 逐字节还原"));

        // 超长帧：上限 512，2 KiB 帧分两次写到 → 丢整帧且不失步
        rt.setMaxLineBytes(512);
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"bigsplit\"}"));
        check(waitUntil([&] { return hasFrameAddress(rec, QStringLiteral("/bin/after")); }),
              QStringLiteral("超长帧分批到达：紧跟的正常帧照常到达（不失步）"));
        check(!hasFrameAddress(rec, QStringLiteral("/bin/big")),
              QStringLiteral("超长帧（2 KiB > 512 B）被丢弃"));
        bool leaked = false;
        for (const Frame &f : std::as_const(rec.frames))
            if (f.first.startsWith(QLatin1Char('x')) || f.second.startsWith(QByteArray(64, 'x')))
                leaked = true;
        check(!leaked, QStringLiteral("超长帧余部不漏进分发"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"ping\"}"));
        check(waitUntil([&] { return hasControlOp(rec, "pong"); }),
              QStringLiteral("超限丢弃后管道不失步"));
        rt.setMaxLineBytes(32 * 1024 * 1024);

        // 宿主路由与分帧无关
        rt.sendLine(QStringLiteral("/host {\"op\":\"echo\",\"seq\":1}"));
        check(waitUntil([&] { return !rec.host.isEmpty(); }) &&
                  rec.host.last().value(QLatin1String("op")).toString() == QLatin1String("echo") &&
                  rec.host.last().value(QLatin1String("ok")).toBool() &&
                  rec.host.last().value(QLatin1String("seq")).toInt() == 1,
              QStringLiteral("长度前缀分帧：宿主路由行 JSON 解析后经 hostLine 转发"));
        check(rec.frames.size() == 4 && !hasFrameAddress(rec, QStringLiteral("/host")),
              QStringLiteral("宿主路由不进数据面（字节面只收到 4 帧：echo/public/split/after）"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 10"));
        qunsetenv("FIXTURE_FRAMING");

        // 队列作废负载是已包装帧：长度前缀下 = 4 字节大端帧头 + 帧体
        qputenv("STEER_SIDECAR_FIXTURE", QByteArrayLiteral(""));
        SidecarRuntime queued(spec);
        Recorder qrec;
        qrec.attach(&queued);
        queued.sendFrame(QByteArrayLiteral("/data x"));
        check(waitUntil([&] { return qrec.startFails.size() == 1; }) &&
                  qrec.dropped ==
                      QList<QList<QByteArray>>{QList<QByteArray>{QByteArray::fromHex("00000007") +
                                                                 QByteArrayLiteral("/data x")}},
              QStringLiteral("长度前缀分帧：作废负载是已包装帧（帧头 + 帧体）"));
        qputenv("STEER_SIDECAR_FIXTURE", fixturePath().toUtf8());
    }

    // ---- 11. 宿主路由 /host：JSON 行 → hostLine；非法 JSON 告警丢弃不失步 ----
    {
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 11 前置：就绪"));
        rt.sendLine(QStringLiteral("/host {\"op\":\"echo\",\"seq\":1}"));
        check(waitUntil([&] { return rec.host.size() == 1; }) &&
                  rec.host.last().value(QLatin1String("op")).toString() == QLatin1String("echo") &&
                  rec.host.last().value(QLatin1String("ok")).toBool() &&
                  rec.host.last().value(QLatin1String("seq")).toInt() == 1,
              QStringLiteral("宿主路由行：JSON 载荷经 hostLine 转发"));
        const int controlBefore = static_cast<int>(rec.control.size());
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"badhost\"}"));
        pump(400);
        check(rec.host.size() == 1 && rec.control.size() == controlBefore,
              QStringLiteral("宿主路由非法 JSON：告警丢弃，不发 hostLine"));
        check(!hasFrameAddress(rec, QStringLiteral("/host")),
              QStringLiteral("宿主路由不进数据面（frameReceived/lineReceived 都收不到）"));
        rt.sendLine(QStringLiteral("/host {\"op\":\"echo\"}"));
        check(waitUntil([&] { return rec.host.size() == 2; }),
              QStringLiteral("非法宿主行之后管道不失步"));
        check(rec.control.size() == controlBefore,
              QStringLiteral("宿主路由不进控制面（appControlLine 收不到）"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 11"));

        // hostRoute 按 spec 声明：自定义路由命中、缺省 /host 退回数据面
        SidecarSpec spec = baseSpec();
        spec.hostRoute = QStringLiteral("/framework");
        SidecarRuntime custom(spec);
        Recorder crec;
        crec.attach(&custom);
        check(waitReady(custom, crec), QStringLiteral("自定义宿主路由：握手 ok"));
        custom.sendLine(QStringLiteral("/host {\"op\":\"echo\"}"));
        check(waitUntil([&] { return hasFrameAddress(crec, QStringLiteral("/host")); }) &&
                  crec.frames.last().second == QByteArrayLiteral("{\"op\":\"echo\",\"ok\":true}") &&
                  crec.host.isEmpty(),
              QStringLiteral("自定义宿主路由：/host 退回数据面（夹具原样应答），不发 hostLine"));
        stopAndExpectZero(custom, crec, QStringLiteral("相位 11（自定义路由）"));
    }

    // ---- 12. 换行分帧：字节面与文本面同帧同切分；只连字节面照常到达 ----
    {
        SidecarRuntime rt(baseSpec());
        Recorder rec;
        rec.attach(&rt);
        check(waitReady(rt, rec), QStringLiteral("相位 12 前置：就绪"));
        rt.sendLine(QStringLiteral("/data {\"n\":1}"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"nospace\"}"));
        rt.sendLine(QStringLiteral("/ctl {\"op\":\"unknownroute\"}"));
        check(waitUntil([&] { return rec.frames.size() >= 3; }) &&
                  rec.frames ==
                      QList<Frame>{
                          Frame{QStringLiteral("/data"), QByteArrayLiteral("{\"echo\":{\"n\":1}}")},
                          Frame{QString(), QByteArrayLiteral("bareline")},
                          Frame{QStringLiteral("/other"),
                                QByteArrayLiteral("{\"marker\":\"unknown-route\"}")}},
              QStringLiteral(
                  "字节面：按第一个空格切 address/payload；无空格帧 address 为空、payload 为整帧"));
        bool same = rec.lines.size() == rec.frames.size();
        for (int i = 0; same && i < rec.frames.size(); ++i)
            same = rec.lines.at(i).first == rec.frames.at(i).first &&
                   rec.lines.at(i).second == QString::fromUtf8(rec.frames.at(i).second);
        check(same, QStringLiteral("文本面与字节面同帧同切分（route=address、letter=payload）"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 12"));

        SidecarRuntime bytesOnly(baseSpec());
        Recorder brec;
        brec.attach(&bytesOnly, /*textFace=*/false);
        check(waitReady(bytesOnly, brec), QStringLiteral("仅连字节面：握手 ok"));
        bytesOnly.sendLine(QStringLiteral("/data {\"n\":2}"));
        check(waitUntil([&] { return hasFrameAddress(brec, QStringLiteral("/data")); }) &&
                  brec.frames.last().second == QByteArrayLiteral("{\"echo\":{\"n\":2}}"),
              QStringLiteral("不连 lineReceived：字节面照常到达"));
        stopAndExpectZero(bytesOnly, brec, QStringLiteral("相位 12（仅字节面）"));
    }

    // ---- 13. 未起跑时的 stop：探针在途取消拉起 + 队列作废；新帧再拉起 ----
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
        rt.sendLine(QStringLiteral("/data {\"n\":13}"));  // 触发探针（在途，进程未起）
        rt.stop();                                        // 未起跑：取消这次拉起
        check(waitUntil([&] { return !rec.dropped.isEmpty(); }) &&
                  rec.dropped.last() == QList<QByteArray>{QByteArrayLiteral("/data {\"n\":13}\n")},
              QStringLiteral("探针在途 stop：排队帧作废并通知，负载逐字"));
        // 探针回调最迟在此前后到达：不得拉起
        pump(800);
        check(!rt.running() && rt.pid() == 0 && rec.ready.isEmpty() && rec.exits.isEmpty(),
              QStringLiteral("探针在途 stop：回调不再拉起（不发 ready / exited）"));
        rt.sendLine(QStringLiteral("/data {\"n\":14}"));
        check(waitReady(rt, rec) && waitUntil([&] { return echoIndex(rec, 14) >= 0; }),
              QStringLiteral("stop 后的下一条帧重新拉起并写出"));
        check(echoIndex(rec, 13) == -1, QStringLiteral("作废的帧不复活"));
        stopAndExpectZero(rt, rec, QStringLiteral("相位 13"));
        if (shellBefore.isEmpty())
            qunsetenv("SHELL");
        else
            qputenv("SHELL", shellBefore);
        qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    }
#endif

    qDebug().noquote() << (s_failures == 0 ? "SIDECAR_RUNTIME_TEST OK"
                                           : "SIDECAR_RUNTIME_TEST FAILED");
    return s_failures == 0 ? 0 : 1;
}