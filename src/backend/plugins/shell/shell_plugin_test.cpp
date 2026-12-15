// shell_plugin_test：qink-plugin-shell 插件本体 headless 回归（issues-1210 issue_2
// 任务 B，docs/subapp-framework.md 插件节）。纯控制台 QCoreApplication，绝不打开 GUI。
// 复用 sidecar_runtime_test 的假 sidecar（script/sidecar-test-fixture.mjs：channel.open/
// close 应答、频道地址回显）经真实管道驱动；声明经 SidecarPlugin::setDeclarations 注入
//（无引擎时 AppRegistry 不可得），envOverride 指向夹具、loginShellEnv=false 走快路径。
//   1. instance("s")（singleton）两次同指针、父为插件；spawn("s") → nullptr + lastError；
//      公共频道往返 + helloReply；stop → exited(0) 后 instance 仍同一句柄、再 send 懒重启
//   2. spawn("m")（非 singleton；devPath=STEER_SOURCE_DIR/script/<夹具> 解析）两次不同
//      对象、不同 pid、同时运行、无父；instance("m") → nullptr + lastError
//   3. 未知 id → nullptr + lastError；sidecarIds() 列出已声明 id；成功后 lastError 清空
//   4. 公共频道往返：send 文本逐字；sendBytes 含非 UTF-8 字节 → bytesReceived 逐字节
//      相等；就绪前排队的 send 就绪后到达；bytes 先发 text 后发
//   5. newChannel({cwd}) → 地址非空且不含空格；夹具 ack → opened()、established；params
//      原样到夹具（stderr 佐证）；本频道 send → 回显只到本频道；另一频道与进程级都收不到
//   6. getChannel(addr) 返回同一活频道；删掉频道对象后 getChannel 给新句柄、不重发
//      channel.open（stderr 计数）、再 send 仍收到回显
//   7. filter：频道 filter 丢弃含 "drop" 的 payload → bytes 与 text 都不发；进程级同理；
//      非函数 filter 视同未设
//   8. close() → 夹具收到 channel.close（hostReceived 收到 ack + stderr）、closed() 发出、
//      命令式句柄 deleteLater；夹具补发的在途帧不投给任何句柄，之后公共频道照常（不失步）
//   9. openFailed：FIXTURE_CHANNEL_OPEN_FAIL=1 下 newChannel → openFailed("fixture")；
//      同句柄可再 establish 换新地址
//  10. startFailed/pendingDropped/exited 传播到频道：找不到程序 → startFailed、作废的 open
//      落进程级、频道 send 作废落频道；FailedToStart → exited(-1) 传播；stop → exited(0)
//      传播、established=false；进程没跑时 close 不拉起
//  11. framing: LengthPrefix 声明（FIXTURE_FRAMING=length-prefix）：公共频道与频道往返含
//      \n、空格、NUL、非 UTF-8 的负载逐字节相等；unwrap：wrap → unwrap 两种分帧逐字节可逆，
//      作废帧按帧头还原后分发
//  12. permit("anything","anyone") 恒 true（三个不同 op）
//  13. parseSidecarDeclarations 正反例（缺字段跳过、framing 非法跳过、合法全字段保留、
//      非 sidecar 忽略、重复 id 先到先得、C++ 注入形态照收）+ parseSidecarFraming 词汇表
//  14. 运行中销毁（析构即 stop）：析构期不发 exited / runningChanged / pendingDropped，
//      进程退出无残留，不重启（runtime 在成员还活着时断连并收掉的析构次序回归）
// 验证：ctest -R shell_plugin 或 ./build/shell_plugin_test
#include "plugins/shell/SidecarChannel.h"
#include "plugins/shell/SidecarDeclarations.h"
#include "plugins/shell/SidecarPlugin.h"
#include "plugins/shell/SidecarProcess.h"
#include "host/SidecarFraming.h"

#include <QCoreApplication>
#include <QEventLoop>
#include <QJSEngine>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPointer>
#include <QTimer>

#ifdef Q_OS_UNIX
#include <errno.h>
#include <signal.h>
#endif

#include <functional>
#include <memory>

using steer::host::SidecarFramer;
using steer::host::SidecarFraming;
using steer::plugin::SidecarChannel;
using steer::plugin::SidecarDeclaration;
using steer::plugin::SidecarProcess;
using steer::plugin::SidecarPlugin;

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

// 信号录制面（shared_ptr：频道 deleteLater 后可能还有在途信号，录制面必须比对象活得久）
struct ProcRec {
    QVariantMap hello;
    int readyCount = 0;
    QStringList msgs;
    QList<QByteArray> bytes;
    QList<QVariantMap> control;
    QList<QVariantMap> host;
    QList<int> exits;
    QStringList startFails;
    int dropped = 0;
};
using ProcRecPtr = std::shared_ptr<ProcRec>;

ProcRecPtr watch(SidecarProcess *proc)
{
    auto rec = std::make_shared<ProcRec>();
    QObject::connect(proc, &SidecarProcess::ready, proc, [rec](const QVariantMap &m) {
        rec->hello = m;
        ++rec->readyCount;
    });
    QObject::connect(proc, &SidecarProcess::messageReceived, proc,
                     [rec](const QString &t) { rec->msgs.append(t); });
    QObject::connect(proc, &SidecarProcess::bytesReceived, proc,
                     [rec](const QByteArray &b) { rec->bytes.append(b); });
    QObject::connect(proc, &SidecarProcess::controlReceived, proc,
                     [rec](const QVariantMap &m) { rec->control.append(m); });
    QObject::connect(proc, &SidecarProcess::hostReceived, proc,
                     [rec](const QVariantMap &m) { rec->host.append(m); });
    QObject::connect(proc, &SidecarProcess::exited, proc, [rec](int code) { rec->exits.append(code); });
    QObject::connect(proc, &SidecarProcess::startFailed, proc,
                     [rec](const QString &r) { rec->startFails.append(r); });
    QObject::connect(proc, &SidecarProcess::pendingDropped, proc, [rec] { ++rec->dropped; });
    return rec;
}

struct ChanRec {
    QStringList msgs;
    QList<QByteArray> bytes;
    int opened = 0;
    QStringList openFailed;
    int closed = 0;
    QList<int> exits;
    QStringList startFails;
    int dropped = 0;
};
using ChanRecPtr = std::shared_ptr<ChanRec>;

ChanRecPtr watch(SidecarChannel *channel)
{
    auto rec = std::make_shared<ChanRec>();
    QObject::connect(channel, &SidecarChannel::messageReceived, channel,
                     [rec](const QString &t) { rec->msgs.append(t); });
    QObject::connect(channel, &SidecarChannel::bytesReceived, channel,
                     [rec](const QByteArray &b) { rec->bytes.append(b); });
    QObject::connect(channel, &SidecarChannel::opened, channel, [rec] { ++rec->opened; });
    QObject::connect(channel, &SidecarChannel::openFailed, channel,
                     [rec](const QString &r) { rec->openFailed.append(r); });
    QObject::connect(channel, &SidecarChannel::closed, channel, [rec] { ++rec->closed; });
    QObject::connect(channel, &SidecarChannel::exited, channel,
                     [rec](int code) { rec->exits.append(code); });
    QObject::connect(channel, &SidecarChannel::startFailed, channel,
                     [rec](const QString &r) { rec->startFails.append(r); });
    QObject::connect(channel, &SidecarChannel::pendingDropped, channel, [rec] { ++rec->dropped; });
    return rec;
}

// 声明模板：控制路由是夹具的 /ctl，协议版本夹具缺省 7，登录环境关
SidecarDeclaration makeDecl(const QString &appId, bool singleton,
                            SidecarFraming framing = SidecarFraming::Newline)
{
    SidecarDeclaration decl;
    decl.appId = appId;
    decl.binary = QStringLiteral("fixture");
    decl.distDir = QStringLiteral("no-such-dir");
    decl.envOverride = QStringLiteral("STEER_SHELL_PLUGIN_FIXTURE");
    decl.controlRoute = QStringLiteral("/ctl");
    decl.protocolVersion = 7;
    decl.loginShellEnv = false;
    decl.singleton = singleton;
    decl.framing = framing;
    return decl;
}

QList<SidecarDeclaration> testDeclarations()
{
    QList<SidecarDeclaration> decls;
    decls.append(makeDecl(QStringLiteral("s"), true));
    // "m"：覆盖键从不设置 → 只能经开发树候选解析（STEER_SOURCE_DIR/script/夹具）
    SidecarDeclaration m = makeDecl(QStringLiteral("m"), false);
    m.envOverride = QStringLiteral("STEER_SHELL_PLUGIN_NEVER_SET");
    m.binary = QStringLiteral("sidecar-test-fixture.mjs");
    m.distDir = QStringLiteral("script");
    decls.append(m);
    // "missing"：覆盖键不设、候选不存在 → 找不到程序（startFailed，不发 exited）
    SidecarDeclaration missing = makeDecl(QStringLiteral("missing"), false);
    missing.envOverride = QStringLiteral("STEER_SHELL_PLUGIN_NEVER_SET");
    missing.binary = QStringLiteral("no-such-sidecar-binary");
    decls.append(missing);
    // "badpath"：覆盖键指向不存在的程序（路径不检查存在性）→ FailedToStart → exited(-1)
    SidecarDeclaration badpath = makeDecl(QStringLiteral("badpath"), false);
    badpath.envOverride = QStringLiteral("STEER_SHELL_PLUGIN_BAD");
    badpath.binary = QStringLiteral("no-such-sidecar-binary");
    decls.append(badpath);
    decls.append(makeDecl(QStringLiteral("lp"), false, SidecarFraming::LengthPrefix));
    SidecarDeclaration lpmissing = makeDecl(QStringLiteral("lpmissing"), false, SidecarFraming::LengthPrefix);
    lpmissing.envOverride = QStringLiteral("STEER_SHELL_PLUGIN_NEVER_SET");
    lpmissing.binary = QStringLiteral("no-such-sidecar-binary");
    decls.append(lpmissing);
    return decls;
}

// 夹具每次 channel.open 记一行 stderr（[fixture] channel.open address=…）：经进程句柄的
// stderrTail 计数，判 getChannel 不重发 open
qsizetype openCount(const QString &stderrTail)
{
    return stderrTail.count(QStringLiteral("[fixture] channel.open"));
}

// 进程已遇出（Unix：kill(pid, 0) 报 ESRCH）
bool processGone(qint64 pid)
{
#ifdef Q_OS_UNIX
    return pid <= 0 || (::kill(static_cast<pid_t>(pid), 0) == -1 && errno == ESRCH);
#else
    return true;
#endif
}

} // namespace

int main(int argc, char **argv)
{
    QCoreApplication app(argc, argv);
    // 看门狗：任何相位挂死都不至于无限等
    QTimer::singleShot(180 * 1000, &app, [] {
        qWarning() << "shell_plugin_test: 看门狗到点，强制退出";
        QCoreApplication::exit(2);
    });

    qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    qputenv("STEER_SHELL_PLUGIN_FIXTURE", fixturePath().toUtf8());
    qputenv("STEER_SHELL_PLUGIN_BAD", QByteArrayLiteral("/nonexistent/sidecar-test/zu"));
    qunsetenv("FIXTURE_FRAMING");
    qunsetenv("FIXTURE_CHANNEL_OPEN_FAIL");

    SidecarPlugin plugin;
    plugin.setDeclarations(testDeclarations());
    ProcRecPtr srec; // 单实例 "s" 的录制面（相位 1 建，跨相位存活到收尾）

    // ---- 1. instance 幂等 / spawn 被拒 / 公共频道 / stop 后懒重启 ----
    {
        SidecarProcess *a = plugin.instance(QStringLiteral("s"));
        SidecarProcess *b = plugin.instance(QStringLiteral("s"));
        check(a && a == b, QStringLiteral("instance 两次同一指针（进程内唯一）"));
        check(a->parent() == &plugin, QStringLiteral("单实例句柄父为插件"));
        check(plugin.pluginId() == QLatin1String("qink-plugin-shell") && a->appId() == QLatin1String("s"),
              QStringLiteral("pluginId / appId"));
        check(plugin.spawn(QStringLiteral("s")) == nullptr && !plugin.lastError().isEmpty(),
              QStringLiteral("spawn 单实例声明 → nullptr + lastError"));
        srec = watch(a);
        a->send(QStringLiteral("1 + 2"));
        check(waitUntil([&] { return srec->readyCount >= 1; })
                  && srec->hello.value(QLatin1String("op")).toString() == QLatin1String("hello")
                  && srec->hello.value(QLatin1String("protocolVersion")).toInt() == 7
                  && a->helloReply() == srec->hello && a->running() && a->pid() > 0,
              QStringLiteral("握手 ok：ready/helloReply/running/pid"));
        check(waitUntil([&] { return srec->msgs.contains(QStringLiteral("1 + 2")); }),
              QStringLiteral("公共频道：send → messageReceived 逐字（夹具逐字节回显空地址帧）"));
        a->stop();
        check(waitUntil([&] { return !srec->exits.isEmpty(); }) && srec->exits.last() == 0
                  && !a->running(),
              QStringLiteral("stop → exited(0)"));
        check(plugin.instance(QStringLiteral("s")) == a,
              QStringLiteral("退出后 instance 仍是同一句柄"));
        const int exitsBefore = srec->exits.size();
        a->send(QStringLiteral("again"));
        check(waitUntil([&] { return srec->msgs.contains(QStringLiteral("again")); })
                  && srec->exits.size() == exitsBefore,
              QStringLiteral("再 send 懒重启并送达（主动停不拉黑）"));
    }

    // ---- 2. spawn 两次不同对象 / 不同 pid / 同时运行 / instance 被拒 ----
    {
        std::unique_ptr<SidecarProcess> p1(plugin.spawn(QStringLiteral("m")));
        std::unique_ptr<SidecarProcess> p2(plugin.spawn(QStringLiteral("m")));
        check(p1 && p2 && p1 != p2 && !p1->parent() && !p2->parent(),
              QStringLiteral("spawn 两次不同对象、无父"));
        ProcRecPtr r1 = watch(p1.get());
        ProcRecPtr r2 = watch(p2.get());
        p1->send(QStringLiteral("one"));
        p2->send(QStringLiteral("two"));
        check(waitUntil([&] { return r1->readyCount >= 1 && r2->readyCount >= 1; }),
              QStringLiteral("两个实例同时就绪（devPath 按 STEER_SOURCE_DIR 解析夹具）"));
        check(p1->pid() != p2->pid() && p1->running() && p2->running(),
              QStringLiteral("不同 pid、同时运行"));
        check(waitUntil([&] {
                  return r1->msgs.contains(QStringLiteral("one"))
                      && r2->msgs.contains(QStringLiteral("two"));
              })
                  && !r1->msgs.contains(QStringLiteral("two"))
                  && !r2->msgs.contains(QStringLiteral("one")),
              QStringLiteral("各自公共频道互不串"));
        check(plugin.instance(QStringLiteral("m")) == nullptr && !plugin.lastError().isEmpty(),
              QStringLiteral("instance 多实例声明 → nullptr + lastError"));
        p1->stop();
        p2->stop();
        check(waitUntil([&] { return !r1->exits.isEmpty() && !r2->exits.isEmpty(); })
                  && r1->exits.last() == 0 && r2->exits.last() == 0,
              QStringLiteral("stop 各自 exited(0)"));
    }

    // ---- 3. 未知 id / sidecarIds / lastError 清空 ----
    {
        check(plugin.spawn(QStringLiteral("nope")) == nullptr && !plugin.lastError().isEmpty(),
              QStringLiteral("spawn 未知 id → nullptr + lastError"));
        check(plugin.instance(QStringLiteral("nope")) == nullptr && !plugin.lastError().isEmpty(),
              QStringLiteral("instance 未知 id → nullptr + lastError"));
        check(plugin.sidecarIds() == QStringList{"s", "m", "missing", "badpath", "lp", "lpmissing"},
              QStringLiteral("sidecarIds 列出已声明 id（声明序）"));
        SidecarProcess *s = plugin.instance(QStringLiteral("s"));
        check(s && plugin.lastError().isEmpty(), QStringLiteral("成功后 lastError 清空"));
    }

    // ---- 4. 公共频道往返：text + bytes（含非 UTF-8）----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        const QByteArray bin = QByteArrayLiteral(" x ") + QByteArray::fromHex("00fffe80c3a9")
            + QByteArrayLiteral(" y");
        p->sendBytes(bin); // 就绪前到达：排队，就绪后按序写出
        p->send(QStringLiteral("1 + 2"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("1 + 2")); }),
              QStringLiteral("就绪前排队的 send 就绪后到达"));
        check(waitUntil([&] { return rec->bytes.contains(bin); }),
              QStringLiteral("sendBytes 含非 UTF-8 字节 → bytesReceived 逐字节相等"));
        const int bi = rec->bytes.indexOf(bin);
        check(bi == 0 && rec->msgs.size() == 2 && rec->msgs.at(bi) == QString::fromUtf8(bin),
              QStringLiteral("bytes 先发、text 后发（text = UTF-8 视图）"));
    }

    // ---- 5. newChannel → opened；频道收发与隔离 ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        SidecarChannel *ch = p->newChannel({{QStringLiteral("cwd"), QStringLiteral("/tmp")}});
        check(ch && !ch->address().isEmpty() && !ch->address().contains(u' ')
                  && ch->process() == p.get() && ch->parent() == p.get(),
              QStringLiteral("newChannel：地址非空不含空格、process 指回句柄、父为句柄"));
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }) && ch->established(),
              QStringLiteral("夹具 ack → opened()、established"));
        check(p->stderrTail().contains(
                  QStringLiteral("[fixture] channel.open address=%1 params={\"cwd\":\"/tmp\"}")
                      .arg(ch->address())),
              QStringLiteral("params 原样到夹具"));
        ch->send(QStringLiteral("hi"));
        check(waitUntil([&] { return cr->msgs.contains(QStringLiteral("hi")); })
                  && cr->bytes.contains("hi"),
              QStringLiteral("频道 send → 夹具回显到同一地址 → 本频道 messageReceived/bytesReceived"));
        SidecarChannel *ch2 = p->newChannel();
        ChanRecPtr cr2 = watch(ch2);
        check(waitUntil([&] { return cr2->opened > 0; }), QStringLiteral("第二个频道 opened"));
        ch->send(QStringLiteral("only ch"));
        check(waitUntil([&] { return cr->msgs.contains(QStringLiteral("only ch")); }),
              QStringLiteral("本频道再收"));
        pump(300);
        check(cr->msgs.size() == 2 && cr2->msgs.isEmpty() && cr2->bytes.isEmpty()
                  && rec->msgs.isEmpty() && rec->bytes.isEmpty(),
              QStringLiteral("隔离：另一频道与进程级都收不到"));
    }

    // ---- 6. getChannel：同一活频道；频道销毁后找回不重发 open ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 6 前置：opened"));
        const QString addr = ch->address();
        const qsizetype opens = openCount(p->stderrTail());
        check(p->getChannel(addr) == ch, QStringLiteral("getChannel 返回同一活频道"));
        check(p->getChannel(QString()) == nullptr, QStringLiteral("getChannel 空地址 → nullptr"));
        QPointer<SidecarChannel> dying = ch;
        delete ch; // 频道对象销毁（QML 拥有的声明式频道析构走同一条注销路径）
        check(dying.isNull(), QStringLiteral("频道对象已销毁"));
        SidecarChannel *ch2 = p->getChannel(addr);
        check(ch2 && ch2 != dying.data() && ch2->address() == addr && !ch2->established(),
              QStringLiteral("销毁后 getChannel 给新句柄（同地址、未 established）"));
        ChanRecPtr cr2 = watch(ch2);
        pump(300);
        check(openCount(p->stderrTail()) == opens,
              QStringLiteral("getChannel 不重发 channel.open（夹具 stderr 计数不变）"));
        ch2->send(QStringLiteral("hi again"));
        check(waitUntil([&] { return cr2->msgs.contains(QStringLiteral("hi again")); }),
              QStringLiteral("新句柄 send 仍收到回显（sidecar 侧频道未重建，地址仍有效）"));
    }

    // ---- 7. filter：频道级与进程级 ----
    {
        QJSEngine js;
        const QJSValue dropFilter = js.evaluate(QStringLiteral("(text) => !String(text).includes('drop')"));
        check(dropFilter.isCallable(), QStringLiteral("filter callable 就位"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        p->setFilter(dropFilter);
        p->send(QStringLiteral("keep this"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("keep this")); }),
              QStringLiteral("进程级 filter：放行的消息到达"));
        p->send(QStringLiteral("drop this"));
        pump(300);
        check(!rec->msgs.contains(QStringLiteral("drop this"))
                  && !rec->bytes.contains("drop this") && rec->msgs.size() == 1,
              QStringLiteral("进程级 filter：含 drop 的 payload bytes 与 text 都不发"));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 7 前置：opened"));
        ch->setFilter(dropFilter);
        ch->send(QStringLiteral("keep me"));
        check(waitUntil([&] { return cr->msgs.contains(QStringLiteral("keep me")); }),
              QStringLiteral("频道 filter：放行的消息到达"));
        ch->send(QStringLiteral("drop me"));
        pump(300);
        check(!cr->msgs.contains(QStringLiteral("drop me")) && !cr->bytes.contains("drop me")
                  && cr->msgs.size() == 1,
              QStringLiteral("频道 filter：含 drop 的 payload 不发"));
        p->setFilter(QJSValue(42));
        p->send(QStringLiteral("drop now passes"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("drop now passes")); }),
              QStringLiteral("非函数 filter 视同未设（告警忽略）"));
    }

    // ---- 8. close → closed + 夹具 ack；在途帧不投给任何句柄且不失步 ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        SidecarChannel *other = p->newChannel();
        ChanRecPtr orr = watch(other);
        check(waitUntil([&] { return cr->opened > 0 && orr->opened > 0; }),
              QStringLiteral("相位 8 前置：两个频道 opened"));
        const QString addr = ch->address();
        const int hostBefore = rec->host.size();
        QPointer<SidecarChannel> closing = ch;
        ch->close();
        check(cr->closed == 1 && closing && !closing->established(),
              QStringLiteral("close 同步发 closed()、established=false"));
        check(waitUntil([&] { return rec->host.size() > hostBefore; })
                  && rec->host.last().value(QLatin1String("op")).toString()
                      == QLatin1String("channel.close")
                  && rec->host.last().value(QLatin1String("ok")).toBool()
                  && rec->host.last().value(QLatin1String("address")).toString() == addr,
              QStringLiteral("close → 夹具 channel.close ack 经 hostReceived"));
        check(p->stderrTail().contains(
                  QStringLiteral("[fixture] channel.close address=%1").arg(addr)),
              QStringLiteral("夹具 stderr 记录 channel.close"));
        check(waitUntil([&] { return closing.isNull(); }),
              QStringLiteral("命令式建的频道 close 后 deleteLater"));
        const int procMsgs = rec->msgs.size();
        const int procBytes = rec->bytes.size();
        const int otherMsgs = orr->msgs.size();
        const int otherBytes = orr->bytes.size();
        pump(400); // 夹具在 close 后补发的一帧（关闭前已在途）此时已到
        check(rec->msgs.size() == procMsgs && rec->bytes.size() == procBytes
                  && orr->msgs.size() == otherMsgs && orr->bytes.size() == otherBytes,
              QStringLiteral("关闭后向该地址的帧不投给任何句柄（进程级/其他频道都收不到）"));
        p->send(QStringLiteral("after close"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("after close")); }),
              QStringLiteral("告警丢弃后管道不失步"));
        const qsizetype opens = openCount(p->stderrTail());
        SidecarChannel *again = p->getChannel(addr);
        pump(200);
        check(again && again->address() == addr && !again->established()
                  && openCount(p->stderrTail()) == opens,
              QStringLiteral("已关闭地址 getChannel：新句柄、不重发 open"));
        again->close();
        pump(200);
    }

    // ---- 9. openFailed ----
    {
        qputenv("FIXTURE_CHANNEL_OPEN_FAIL", QByteArrayLiteral("1"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        const QString firstAddr = ch->address();
        check(waitUntil([&] { return !cr->openFailed.isEmpty(); })
                  && cr->openFailed == QStringList{QStringLiteral("fixture")}
                  && cr->opened == 0 && !ch->established(),
              QStringLiteral("FIXTURE_CHANNEL_OPEN_FAIL → openFailed(\"fixture\")、无 opened、established=false"));
        check(waitUntil([&] { return rec->readyCount >= 1; }),
              QStringLiteral("open 失败不影响进程就绪（握手照常）"));
        // 夹具进程启动时已把 FAIL 读进自己的 env：改回要重启进程（新进程继承新 env）
        qunsetenv("FIXTURE_CHANNEL_OPEN_FAIL");
        p->stop();
        check(waitUntil([&] { return !rec->exits.isEmpty(); }) && rec->exits.last() == 0,
              QStringLiteral("相位 9：stop 干净退出"));
        const QString secondAddr = ch->establish();
        check(secondAddr != firstAddr && ch->address() == secondAddr
                  && waitUntil([&] { return cr->opened > 0; }) && ch->established(),
              QStringLiteral("同句柄可再 establish：换新地址，懒重启的新进程 ack → opened"));
    }

    // ---- 10. startFailed / pendingDropped / exited 传播到频道 ----
    {
        // (a) 找不到程序：startFailed（不发 exited）；作废的 open 是 /host 帧 → 进程级；
        //     频道自己的 send 作废 → 频道 pendingDropped
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("missing")));
        ProcRecPtr rec = watch(p.get());
        SidecarChannel *ch = p->newChannel();
        // 找不到程序是同步判定的：open 帧在 newChannel 返回前就已作废 + startFailed，
        // 频道的录制面挂上后只能看到之后的事件（进程级录制面先挂，看得到全部）
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return rec->startFails.size() >= 1; }) && rec->dropped == 1
                  && rec->exits.isEmpty() && !p->running(),
              QStringLiteral("找不到程序：startFailed、作废的 open 落进程级 pendingDropped（/host 帧不是频道地址）、不发 exited"));
        ch->send(QStringLiteral("x"));
        check(waitUntil([&] { return cr->dropped == 1; }) && rec->dropped == 1
                  && cr->startFails.size() == 1 && rec->startFails.size() == 2,
              QStringLiteral("频道 send 作废 → 频道 pendingDropped（帧体地址命中，进程级不再发）；startFailed 传播到频道"));
        p->send(QStringLiteral("y"));
        check(waitUntil([&] { return rec->dropped == 2; }) && cr->dropped == 1,
              QStringLiteral("公共频道 send 作废 → 进程级 pendingDropped"));
        check(!p->running() && p->pid() == 0, QStringLiteral("进程始终未运行"));
    }
    {
        // (b) FailedToStart：exited(-1) 传播；启动队列里的 open 作废落进程级
        std::unique_ptr<SidecarProcess> b(plugin.spawn(QStringLiteral("badpath")));
        ProcRecPtr brec = watch(b.get());
        SidecarChannel *bc = b->newChannel();
        ChanRecPtr bcr = watch(bc);
        check(waitUntil([&] { return !bcr->exits.isEmpty(); }) && bcr->exits.last() == -1
                  && brec->exits == bcr->exits && brec->dropped == 1 && bcr->dropped == 0
                  && !bc->established(),
              QStringLiteral("FailedToStart：exited(-1) 传播到频道；启动队列里的 open 作废落进程级"));
        bc->send(QStringLiteral("z"));
        check(waitUntil([&] { return bcr->dropped == 1; }) && bcr->exits.size() == 2
                  && bcr->exits.last() == -1,
              QStringLiteral("FailedToStart 后频道 send：作废落频道 pendingDropped + 再 exited(-1)"));
    }
    {
        // (c) 正常进程 stop → exited(0) 传播、established=false；进程没跑时 close 不拉起
        std::unique_ptr<SidecarProcess> n(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr nrec = watch(n.get());
        SidecarChannel *nc = n->newChannel();
        ChanRecPtr ncr = watch(nc);
        check(waitUntil([&] { return ncr->opened > 0; }), QStringLiteral("相位 10(c) 前置：opened"));
        n->stop();
        check(waitUntil([&] { return ncr->exits.size() == 1; }) && ncr->exits.last() == 0
                  && nrec->exits.size() == 1 && !nc->established(),
              QStringLiteral("stop → exited(0) 传播到频道、established=false"));
        const int startFailsBefore = nrec->startFails.size();
        nc->close();
        pump(300);
        check(ncr->closed == 1 && !n->running() && nrec->exits.size() == 1
                  && nrec->startFails.size() == startFailsBefore,
              QStringLiteral("进程没跑时 close：不拉起（无新 exited/startFailed），closed() 照发"));
    }

    // ---- 11. length-prefix 声明 + unwrap ----
    {
        // unwrap 是 wrap 的逆：队列作废分发按它还原帧体，两种分帧各验一次
        for (const SidecarFraming framing : {SidecarFraming::Newline, SidecarFraming::LengthPrefix}) {
            auto framer = SidecarFramer::create(framing, 1024);
            const QByteArray body = QByteArrayLiteral("/host {\"op\":\"channel.open\",\"address\":\"a\"}");
            check(framer->unwrap(framer->wrap(body)) == body,
                  QStringLiteral("unwrap(wrap(frame)) 逐字节可逆（%1）")
                      .arg(framing == SidecarFraming::Newline ? QStringLiteral("换行")
                                                               : QStringLiteral("长度前缀")));
        }
        qputenv("FIXTURE_FRAMING", QByteArrayLiteral("length-prefix"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("lp")));
        ProcRecPtr rec = watch(p.get());
        const QByteArray bin = QByteArrayLiteral("a\nb c") + QByteArray(1, '\0')
            + QByteArray::fromHex("fffe80c3a9") + QByteArrayLiteral("\n\n end");
        p->sendBytes(bin);
        check(waitUntil([&] { return rec->bytes.contains(bin); })
                  && rec->msgs.contains(QString::fromUtf8(bin)),
              QStringLiteral("length-prefix：公共频道 bytes 逐字节相等（含 \\n/空格/NUL/非 UTF-8），text = UTF-8 视图"));
        p->send(QStringLiteral("x\ny"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("x\ny")); }),
              QStringLiteral("length-prefix：send 含 \\n 的文本逐字"));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }),
              QStringLiteral("length-prefix：channel.open 握手照常"));
        ch->sendBytes(bin);
        check(waitUntil([&] { return cr->bytes.contains(bin); }),
              QStringLiteral("length-prefix：频道 bytes 逐字节相等"));
        ch->send(QStringLiteral("l1\nl2"));
        check(waitUntil([&] { return cr->msgs.contains(QStringLiteral("l1\nl2")); }),
              QStringLiteral("length-prefix：频道 send 含 \\n 逐字"));

        std::unique_ptr<SidecarProcess> m(plugin.spawn(QStringLiteral("lpmissing")));
        ProcRecPtr mrec = watch(m.get());
        SidecarChannel *mc = m->newChannel();
        ChanRecPtr mcr = watch(mc);
        check(waitUntil([&] { return mrec->startFails.size() >= 1; }) && mrec->dropped == 1
                  && mcr->dropped == 0,
              QStringLiteral("length-prefix：作废的 open 落进程级（unwrap 去帧头后地址=/host）"));
        mc->send(QStringLiteral("q"));
        check(waitUntil([&] { return mcr->dropped == 1; }),
              QStringLiteral("length-prefix：频道 send 作废落频道 pendingDropped（unwrapFrame 还原帧体地址）"));
        qunsetenv("FIXTURE_FRAMING");
    }

    // ---- 12. permit 恒 true ----
    check(plugin.permit(QStringLiteral("anything"), QStringLiteral("anyone"))
              && plugin.permit(QStringLiteral("send"), QStringLiteral("s"))
              && plugin.permit(QStringLiteral("channel.new"), QStringLiteral("m")),
          QStringLiteral("permit 恒 true（三个不同 op）"));

    // ---- 13. parseSidecarDeclarations 正反例 ----
    {
        const QVariantList apps = QJsonDocument::fromJson(QByteArray(R"([
          {"id":"good","runtime":{"type":"sidecar","binary":"zu","distDir":"pi-harness/dist",
             "envOverride":"STEER_PI_HARNESS","protocolVersion":2,"controlRoute":"/process",
             "loginShellEnv":false,"singleton":true,"framing":"length-prefix","devOnly":true,
             "bundle":{"files":["a.wasm"],"dirs":["skills"]}}},
          {"id":"nobinary","runtime":{"type":"sidecar","distDir":"x","envOverride":"E","protocolVersion":1,"singleton":true}},
          {"id":"badframing","runtime":{"type":"sidecar","binary":"b","distDir":"x","envOverride":"E","protocolVersion":1,"singleton":true,"framing":"bogus"}},
          {"id":"nosingleton","runtime":{"type":"sidecar","binary":"b","distDir":"x","envOverride":"E","protocolVersion":1}},
          {"id":"badversion","runtime":{"type":"sidecar","binary":"b","distDir":"x","envOverride":"E","protocolVersion":1.5,"singleton":true}},
          {"id":"badbundle","runtime":{"type":"sidecar","binary":"b","distDir":"x","envOverride":"E","protocolVersion":1,"singleton":true,"bundle":{"files":[1]}}},
          {"id":"native","runtime":{"type":"native"}},
          {"id":"noruntime","surfaces":[]},
          {"id":"good","runtime":{"type":"sidecar","binary":"dup","distDir":"x","envOverride":"E","protocolVersion":1,"singleton":false}},
          {"id":"minimal","runtime":{"type":"sidecar","binary":"m","distDir":"d","envOverride":"ENV","protocolVersion":1,"singleton":false}}
        ])")).array().toVariantList();
        const QList<SidecarDeclaration> decls = steer::plugin::parseSidecarDeclarations(apps);
        check(decls.size() == 2 && decls.at(0).appId == QLatin1String("good")
                  && decls.at(1).appId == QLatin1String("minimal"),
              QStringLiteral("只收合法 sidecar 声明：缺 binary/缺 singleton/framing 非法/版本非整数/bundle 形状错/非 sidecar/重复 id 都跳过"));
        const SidecarDeclaration g = decls.at(0);
        check(g.binary == QLatin1String("zu") && g.distDir == QLatin1String("pi-harness/dist")
                  && g.envOverride == QLatin1String("STEER_PI_HARNESS")
                  && g.controlRoute == QLatin1String("/process") && g.protocolVersion == 2
                  && !g.loginShellEnv && g.singleton && g.devOnly
                  && g.framing == SidecarFraming::LengthPrefix
                  && g.bundleFiles == QStringList{QStringLiteral("a.wasm")}
                  && g.bundleDirs == QStringList{QStringLiteral("skills")},
              QStringLiteral("合法全字段逐字保留"));
        const SidecarDeclaration m = decls.at(1);
        check(m.controlRoute == QLatin1String("/process") && m.loginShellEnv && !m.singleton
                  && !m.devOnly && m.framing == SidecarFraming::Newline
                  && m.bundleFiles.isEmpty() && m.bundleDirs.isEmpty(),
              QStringLiteral("可选字段缺省：/process、登录环境开、换行分帧、空 bundle"));
        bool ok = false;
        check(steer::plugin::parseSidecarFraming(QStringLiteral("newline"), &ok) == SidecarFraming::Newline
                  && ok
                  && steer::plugin::parseSidecarFraming(QStringLiteral("length-prefix"), &ok)
                      == SidecarFraming::LengthPrefix
                  && ok,
              QStringLiteral("parseSidecarFraming：两个合法名"));
        check(steer::plugin::parseSidecarFraming(QStringLiteral("bogus"), &ok) == SidecarFraming::Newline
                  && !ok
                  && steer::plugin::parseSidecarFraming(QString(), &ok) == SidecarFraming::Newline
                  && !ok,
              QStringLiteral("parseSidecarFraming：词汇表外（含空串）ok=false 回退换行"));
        // C++ 注入形态（int / bool / QStringList）照收
        QVariantMap injectedRuntime{{QStringLiteral("type"), QStringLiteral("sidecar")},
                                    {QStringLiteral("binary"), QStringLiteral("b")},
                                    {QStringLiteral("distDir"), QStringLiteral("d")},
                                    {QStringLiteral("envOverride"), QStringLiteral("E")},
                                    {QStringLiteral("protocolVersion"), 1},
                                    {QStringLiteral("singleton"), true},
                                    {QStringLiteral("bundle"),
                                     QVariantMap{{QStringLiteral("files"), QStringList{QStringLiteral("f")}}}}};
        const QVariantMap injectedApp{{QStringLiteral("id"), QStringLiteral("x")},
                                      {QStringLiteral("runtime"), injectedRuntime}};
        const QList<SidecarDeclaration> injectedDecls =
            steer::plugin::parseSidecarDeclarations(QVariantList{injectedApp});
        check(injectedDecls.size() == 1 && injectedDecls.first().protocolVersion == 1
                  && injectedDecls.first().bundleFiles == QStringList{QStringLiteral("f")},
              QStringLiteral("C++ 注入形态（int/bool/QStringList）照收"));
    }

    // ---- 14. 运行中销毁：析构不发信号、不重启进程（析构次序回归）----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr r = watch(p.get());
        p->send(QStringLiteral("alive"));
        check(waitUntil([&] { return r->readyCount >= 1; }) && p->running(),
              QStringLiteral("相位 14 前置：就绪"));
        const qint64 pid = p->pid();
        // 析构期不得发任何进程级信号（契约，不依赖 Qt 删子对象前切断连接的内部次序）：
        // runtime 在成员还活着时被断连并收掉
        int signalsDuringDtor = 0;
        QObject::connect(p.get(), &SidecarProcess::exited, p.get(),
                         [&signalsDuringDtor](int) { ++signalsDuringDtor; });
        QObject::connect(p.get(), &SidecarProcess::runningChanged, p.get(),
                         [&signalsDuringDtor] { ++signalsDuringDtor; });
        QObject::connect(p.get(), &SidecarProcess::pendingDropped, p.get(),
                         [&signalsDuringDtor] { ++signalsDuringDtor; });
        p.reset(); // 运行中销毁：析构即 stop
        check(signalsDuringDtor == 0 && r->exits.isEmpty(),
              QStringLiteral("析构不发 exited / runningChanged / pendingDropped"));
        check(waitUntil([&] { return processGone(pid); }, 5000),
              QStringLiteral("析构即 stop：进程遇出（无残留）"));
        check(r->readyCount == 1 && r->msgs == QStringList{QStringLiteral("alive")},
              QStringLiteral("析构途中不重启进程（无第二次握手）"));
    }

    // 收尾：单实例主动停一次（析构兜底之外再验一次 exited(0) 路径）
    if (SidecarProcess *s = plugin.instance(QStringLiteral("s"))) {
        s->stop();
        waitUntil([&] { return srec && !srec->exits.isEmpty(); });
    }

    qDebug().noquote() << (s_failures == 0 ? "SHELL_PLUGIN_TEST OK" : "SHELL_PLUGIN_TEST FAILED");
    return s_failures == 0 ? 0 : 1;
}
