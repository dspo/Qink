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
//   8. close → 运行中等夹具 ack 才 closed()（等待期间 established 不变、本频道的帧照常
//      投递）；ack 经频道收口不再上 hostReceived、夹具 stderr 记录；命令式句柄 deleteLater；
//      关闭后向该地址的帧告警丢弃、管道不失步
//   9. openFailed：FIXTURE_CHANNEL_OPEN_FAIL=1 下 newChannel → openFailed("fixture")；
//      同句柄可再 establish（地址复用，不铸新）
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
//  15. establish 指定地址：先写 address 再 establish({cwd}) → channel.open 带该地址与 params；
//      opened 后再 establish() → 再收一条 channel.open，地址相同、params 复用
//  16. close 等 ack 带 params：close({graceMs}) → 夹具 stderr 记录；ack 前 closed==0、
//      established 仍 true；ack 后 closed==1、established=false
//  17. close 等待期间进程退出：夹具直接退出 → exited 先发、closed 后发
//  18. channel.state：state/stateData 到位、stateChanged 一次、stateReceived 一次且含
//      op/address；summary/lastActiveAt 可选字段到位、缺省时保持上次值；等值重发不发
//      stateChanged 但 stateReceived 照发
//  19. findChannel：未知地址 → nullptr 且不建句柄（再查仍 nullptr）；活频道 → 同一对象
//  20. mintAddress：uuid 形态（无花括号）、两次不同、findChannel(它) 为 nullptr
//  21. STEER_STATE_DIR 注入：夹具启动时把 STEER_STATE_DIR 打到 stderr；qputenv 后冷启 →
//      新值；改环境变量、stop、再写一帧冷启 → 再新值（每次冷启前重算）
//  22. 关闭中强制 close（graceMs 0）重发一次且只发一次（forceHook 的意图不能被
//      「关闭中」吞掉）；非关闭中频道的迟到 channel.close ack 被忽略
//  23. /host event op（issues-1208 issue_7）：活频道发 event → EventBus 收到信封
//      （appId=声明 id、address=活频道、name/summary/data 原样、time 盖戳），不进
//      hostReceived；address 非活频道 / 缺·非串·空串 name → 丢弃；不带/空串 address
//      → 信封无 address 键；自定义名照发；summary 非串·data 非 map 忽略；无总线
//      丢弃告警；permit("event") 经闸门
// 验证：ctest -R shell_plugin 或 ./build/shell_plugin_test
#include <QCoreApplication>
#include <QDateTime>
#include <QEventLoop>
#include <QJSEngine>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPointer>
#include <QRegularExpression>
#include <QTemporaryDir>
#include <QTimer>
#include <algorithm>

#include "host/EventBus.h"
#include "host/SidecarFraming.h"
#include "plugins/shell/SidecarChannel.h"
#include "plugins/shell/SidecarDeclarations.h"
#include "plugins/shell/SidecarPlugin.h"
#include "plugins/shell/SidecarProcess.h"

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
using steer::plugin::SidecarPlugin;
using steer::plugin::SidecarProcess;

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

ProcRecPtr watch(SidecarProcess *proc) {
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
    QObject::connect(proc, &SidecarProcess::exited, proc,
                     [rec](int code) { rec->exits.append(code); });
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
    // closed() 发出那一刻的 established 现值（命令式句柄随后 deleteLater，事后探不到）
    bool establishedAtClosed = true;
    QList<int> exits;
    QStringList startFails;
    int dropped = 0;
    int stateChanged = 0;
    QList<QVariantMap> states;  // stateReceived 原样
    QStringList order;          // 事件次序录制（exited / closed / stateChanged / stateReceived）
};
using ChanRecPtr = std::shared_ptr<ChanRec>;

ChanRecPtr watch(SidecarChannel *channel) {
    auto rec = std::make_shared<ChanRec>();
    QObject::connect(channel, &SidecarChannel::messageReceived, channel,
                     [rec](const QString &t) { rec->msgs.append(t); });
    QObject::connect(channel, &SidecarChannel::bytesReceived, channel,
                     [rec](const QByteArray &b) { rec->bytes.append(b); });
    QObject::connect(channel, &SidecarChannel::opened, channel, [rec] { ++rec->opened; });
    QObject::connect(channel, &SidecarChannel::openFailed, channel,
                     [rec](const QString &r) { rec->openFailed.append(r); });
    QObject::connect(channel, &SidecarChannel::closed, channel, [rec, channel] {
        ++rec->closed;
        rec->establishedAtClosed = channel->established();
        rec->order.append(QStringLiteral("closed"));
    });
    QObject::connect(channel, &SidecarChannel::exited, channel, [rec](int code) {
        rec->exits.append(code);
        rec->order.append(QStringLiteral("exited"));
    });
    QObject::connect(channel, &SidecarChannel::startFailed, channel,
                     [rec](const QString &r) { rec->startFails.append(r); });
    QObject::connect(channel, &SidecarChannel::pendingDropped, channel, [rec] { ++rec->dropped; });
    QObject::connect(channel, &SidecarChannel::stateChanged, channel, [rec] {
        ++rec->stateChanged;
        rec->order.append(QStringLiteral("stateChanged"));
    });
    QObject::connect(channel, &SidecarChannel::stateReceived, channel, [rec](const QVariantMap &m) {
        rec->states.append(m);
        rec->order.append(QStringLiteral("stateReceived"));
    });
    return rec;
}

// 声明模板：控制路由是夹具的 /ctl，协议版本夹具缺省 7，登录环境关
SidecarDeclaration makeDecl(const QString &appId, bool singleton,
                            SidecarFraming framing = SidecarFraming::Newline) {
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

QList<SidecarDeclaration> testDeclarations() {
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
    SidecarDeclaration lpmissing =
        makeDecl(QStringLiteral("lpmissing"), false, SidecarFraming::LengthPrefix);
    lpmissing.envOverride = QStringLiteral("STEER_SHELL_PLUGIN_NEVER_SET");
    lpmissing.binary = QStringLiteral("no-such-sidecar-binary");
    decls.append(lpmissing);
    return decls;
}

// 夹具每次 channel.open 记一行 stderr（[fixture] channel.open address=…）：经进程句柄的
// stderrTail 计数，判 getChannel 不重发 open
qsizetype openCount(const QString &stderrTail) {
    return stderrTail.count(QStringLiteral("[fixture] channel.open"));
}

// 夹具启动时把 STEER_STATE_DIR 打到 stderr（[fixture-state-dir] <值>）：判注入随环境变
QString stateDirSeen(const QString &stderrTail) {
    static const QRegularExpression re(QStringLiteral("\\[fixture-state-dir\\] (.*)"));
    // 多次冷启取最后一次（stderrTail 是尾部拼接，最新一次启动在最后）
    QRegularExpressionMatchIterator matches = re.globalMatch(stderrTail);
    QString last;
    while (matches.hasNext()) last = matches.next().captured(1);
    return last;
}

// 进程已遇出（Unix：kill(pid, 0) 报 ESRCH）
bool processGone(qint64 pid) {
#ifdef Q_OS_UNIX
    return pid <= 0 || (::kill(static_cast<pid_t>(pid), 0) == -1 && errno == ESRCH);
#else
    return true;
#endif
}

}  // namespace

int main(int argc, char **argv) {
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

    // 相位 23：宿主事件/事实面（EventBus）headless 注入（无引擎时单例不可得，
    // setEventBus 注入；本总线跨既有相位存活，既有相位不发 event op）
    steer::host::EventBus eventBus;
    QList<QVariantMap> busEvents;
    QObject::connect(&eventBus, &steer::host::EventBus::published, &eventBus,
                     [&busEvents](const QVariantMap &event) { busEvents.append(event); });

    SidecarPlugin plugin;
    plugin.setDeclarations(testDeclarations());
    plugin.setEventBus(&eventBus);
    ProcRecPtr srec;  // 单实例 "s" 的录制面（相位 1 建，跨相位存活到收尾）

    // ---- 1. instance 幂等 / spawn 被拒 / 公共频道 / stop 后懒重启 ----
    {
        SidecarProcess *a = plugin.instance(QStringLiteral("s"));
        SidecarProcess *b = plugin.instance(QStringLiteral("s"));
        check(a && a == b, QStringLiteral("instance 两次同一指针（进程内唯一）"));
        check(a->parent() == &plugin, QStringLiteral("单实例句柄父为插件"));
        check(plugin.pluginId() == QLatin1String("qink-plugin-shell") &&
                  a->appId() == QLatin1String("s"),
              QStringLiteral("pluginId / appId"));
        check(plugin.spawn(QStringLiteral("s")) == nullptr && !plugin.lastError().isEmpty(),
              QStringLiteral("spawn 单实例声明 → nullptr + lastError"));
        srec = watch(a);
        a->send(QStringLiteral("1 + 2"));
        check(waitUntil([&] { return srec->readyCount >= 1; }) &&
                  srec->hello.value(QLatin1String("op")).toString() == QLatin1String("hello") &&
                  srec->hello.value(QLatin1String("protocolVersion")).toInt() == 7 &&
                  a->helloReply() == srec->hello && a->running() && a->pid() > 0,
              QStringLiteral("握手 ok：ready/helloReply/running/pid"));
        check(waitUntil([&] { return srec->msgs.contains(QStringLiteral("1 + 2")); }),
              QStringLiteral("公共频道：send → messageReceived 逐字（夹具逐字节回显空地址帧）"));
        a->stop();
        check(waitUntil([&] { return !srec->exits.isEmpty(); }) && srec->exits.last() == 0 &&
                  !a->running(),
              QStringLiteral("stop → exited(0)"));
        check(plugin.instance(QStringLiteral("s")) == a,
              QStringLiteral("退出后 instance 仍是同一句柄"));
        const int exitsBefore = static_cast<int>(srec->exits.size());
        a->send(QStringLiteral("again"));
        check(waitUntil([&] { return srec->msgs.contains(QStringLiteral("again")); }) &&
                  srec->exits.size() == exitsBefore,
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
                  return r1->msgs.contains(QStringLiteral("one")) &&
                         r2->msgs.contains(QStringLiteral("two"));
              }) &&
                  !r1->msgs.contains(QStringLiteral("two")) &&
                  !r2->msgs.contains(QStringLiteral("one")),
              QStringLiteral("各自公共频道互不串"));
        check(plugin.instance(QStringLiteral("m")) == nullptr && !plugin.lastError().isEmpty(),
              QStringLiteral("instance 多实例声明 → nullptr + lastError"));
        p1->stop();
        p2->stop();
        check(waitUntil([&] { return !r1->exits.isEmpty() && !r2->exits.isEmpty(); }) &&
                  r1->exits.last() == 0 && r2->exits.last() == 0,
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
        const QByteArray bin = QByteArrayLiteral(" x ") + QByteArray::fromHex("00fffe80c3a9") +
                               QByteArrayLiteral(" y");
        p->sendBytes(bin);  // 就绪前到达：排队，就绪后按序写出
        p->send(QStringLiteral("1 + 2"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("1 + 2")); }),
              QStringLiteral("就绪前排队的 send 就绪后到达"));
        check(waitUntil([&] { return rec->bytes.contains(bin); }),
              QStringLiteral("sendBytes 含非 UTF-8 字节 → bytesReceived 逐字节相等"));
        const int bi = static_cast<int>(rec->bytes.indexOf(bin));
        check(bi == 0 && rec->msgs.size() == 2 && rec->msgs.at(bi) == QString::fromUtf8(bin),
              QStringLiteral("bytes 先发、text 后发（text = UTF-8 视图）"));
    }

    // ---- 5. newChannel → opened；频道收发与隔离 ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        SidecarChannel *ch = p->newChannel({{QStringLiteral("cwd"), QStringLiteral("/tmp")}});
        check(ch && !ch->address().isEmpty() && !ch->address().contains(u' ') &&
                  ch->process() == p.get() && ch->parent() == p.get(),
              QStringLiteral("newChannel：地址非空不含空格、process 指回句柄、父为句柄"));
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }) && ch->established(),
              QStringLiteral("夹具 ack → opened()、established"));
        check(p->stderrTail().contains(
                  QStringLiteral("[fixture] channel.open address=%1 params={\"cwd\":\"/tmp\"}")
                      .arg(ch->address())),
              QStringLiteral("params 原样到夹具"));
        ch->send(QStringLiteral("hi"));
        check(waitUntil([&] { return cr->msgs.contains(QStringLiteral("hi")); }) &&
                  cr->bytes.contains("hi"),
              QStringLiteral(
                  "频道 send → 夹具回显到同一地址 → 本频道 messageReceived/bytesReceived"));
        SidecarChannel *ch2 = p->newChannel();
        ChanRecPtr cr2 = watch(ch2);
        check(waitUntil([&] { return cr2->opened > 0; }), QStringLiteral("第二个频道 opened"));
        ch->send(QStringLiteral("only ch"));
        check(waitUntil([&] { return cr->msgs.contains(QStringLiteral("only ch")); }),
              QStringLiteral("本频道再收"));
        pump(300);
        check(cr->msgs.size() == 2 && cr2->msgs.isEmpty() && cr2->bytes.isEmpty() &&
                  rec->msgs.isEmpty() && rec->bytes.isEmpty(),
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
        delete ch;  // 频道对象销毁（QML 拥有的声明式频道析构走同一条注销路径）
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
        const QJSValue dropFilter =
            js.evaluate(QStringLiteral("(text) => !String(text).includes('drop')"));
        check(dropFilter.isCallable(), QStringLiteral("filter callable 就位"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        p->setFilter(dropFilter);
        p->send(QStringLiteral("keep this"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("keep this")); }),
              QStringLiteral("进程级 filter：放行的消息到达"));
        p->send(QStringLiteral("drop this"));
        pump(300);
        check(!rec->msgs.contains(QStringLiteral("drop this")) &&
                  !rec->bytes.contains("drop this") && rec->msgs.size() == 1,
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
        check(!cr->msgs.contains(QStringLiteral("drop me")) && !cr->bytes.contains("drop me") &&
                  cr->msgs.size() == 1,
              QStringLiteral("频道 filter：含 drop 的 payload 不发"));
        p->setFilter(QJSValue(42));
        p->send(QStringLiteral("drop now passes"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("drop now passes")); }),
              QStringLiteral("非函数 filter 视同未设（告警忽略）"));
    }

    // ---- 8. close 运行中等 ack 才 closed；等待期间帧照常投递；关闭后不失步 ----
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
        QPointer<SidecarChannel> closing = ch;
        ch->close();
        // 运行中：close 发出去后等 ack，closed() 不发、established 不动（等待期间仍
        // 是已建立的频道，sidecar 的收口状态帧照常投递）
        check(cr->closed == 0 && closing && closing->established(),
              QStringLiteral("close 后立即：closed==0、established 仍为 true（等 ack）"));
        check(waitUntil([&] {
                  return p->stderrTail().contains(
                      QStringLiteral("[fixture] channel.close address=%1").arg(addr));
              }),
              QStringLiteral("夹具收到 channel.close（stderr 记录）"));
        // stderr 行与 ack 几乎同时到达，顺序不定：这里只判「close 发出后 closed 不再
        // 同步发出」（上面已判），不在 stderr 与 ack 之间插 closed 断言
        // 夹具在 ack 之前向该地址补发一帧（关闭前已在途）：等待期间投递给本频道
        check(waitUntil([&] { return cr->closed == 1; }) && !cr->establishedAtClosed,
              QStringLiteral("ack 到达 → closed()==1、收口时 established=false"));
        // ack 不再上 hostReceived（归宿主消费：收口）
        pump(100);
        check(std::none_of(rec->host.cbegin(), rec->host.cend(),
                           [](const QVariantMap &m) {
                               return m.value(QLatin1String("op")).toString() ==
                                      QLatin1String("channel.close");
                           }),
              QStringLiteral("channel.close ack 不上 hostReceived（归宿主消费）"));
        check(cr->msgs.contains(QStringLiteral("{\"late\":\"frame-after-close\"}")) &&
                  cr->bytes.contains("{\"late\":\"frame-after-close\"}"),
              QStringLiteral("等待期间夹具补发的在途帧投给本频道（不再「不投给任何句柄」）"));
        check(waitUntil([&] { return closing.isNull(); }),
              QStringLiteral("命令式建的频道 close 后 deleteLater"));
        const int procMsgs = static_cast<int>(rec->msgs.size());
        const int procBytes = static_cast<int>(rec->bytes.size());
        const int otherMsgs = static_cast<int>(orr->msgs.size());
        const int otherBytes = static_cast<int>(orr->bytes.size());
        pump(400);
        check(rec->msgs.size() == procMsgs && rec->bytes.size() == procBytes &&
                  orr->msgs.size() == otherMsgs && orr->bytes.size() == otherBytes,
              QStringLiteral("在途帧只投本频道：进程级/其他频道都收不到"));
        // 已收口的地址：此后再向它写帧（sidecar 违规）告警丢弃、不失步
        p->send(QStringLiteral("after close"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("after close")); }),
              QStringLiteral("管道不失步"));
        const qsizetype opens = openCount(p->stderrTail());
        SidecarChannel *again = p->getChannel(addr);
        pump(200);
        check(again && again->address() == addr && !again->established() &&
                  openCount(p->stderrTail()) == opens,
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
        check(waitUntil([&] { return !cr->openFailed.isEmpty(); }) &&
                  cr->openFailed == QStringList{QStringLiteral("fixture")} && cr->opened == 0 &&
                  !ch->established(),
              QStringLiteral("FIXTURE_CHANNEL_OPEN_FAIL → openFailed(\"fixture\")、无 "
                             "opened、established=false"));
        check(waitUntil([&] { return rec->readyCount >= 1; }),
              QStringLiteral("open 失败不影响进程就绪（握手照常）"));
        // 夹具进程启动时已把 FAIL 读进自己的 env：改回要重启进程（新进程继承新 env）
        qunsetenv("FIXTURE_CHANNEL_OPEN_FAIL");
        p->stop();
        check(waitUntil([&] { return !rec->exits.isEmpty(); }) && rec->exits.last() == 0,
              QStringLiteral("相位 9：stop 干净退出"));
        // 同句柄再 establish：地址已设则复用（不铸新），懒重启的新进程 ack → opened
        const QString secondAddr = ch->establish();
        check(secondAddr == firstAddr && ch->address() == firstAddr &&
                  waitUntil([&] { return cr->opened > 0; }) && ch->established(),
              QStringLiteral(
                  "同句柄可再 establish：地址复用（重发面），懒重启的新进程 ack → opened"));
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
        check(waitUntil([&] { return rec->startFails.size() >= 1; }) && rec->dropped == 1 &&
                  rec->exits.isEmpty() && !p->running(),
              QStringLiteral("找不到程序：startFailed、作废的 open 落进程级 pendingDropped（/host "
                             "帧不是频道地址）、不发 exited"));
        ch->send(QStringLiteral("x"));
        check(
            waitUntil([&] { return cr->dropped == 1; }) && rec->dropped == 1 &&
                cr->startFails.size() == 1 && rec->startFails.size() == 2,
            QStringLiteral("频道 send 作废 → 频道 "
                           "pendingDropped（帧体地址命中，进程级不再发）；startFailed 传播到频道"));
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
        check(
            waitUntil([&] { return !bcr->exits.isEmpty(); }) && bcr->exits.last() == -1 &&
                brec->exits == bcr->exits && brec->dropped == 1 && bcr->dropped == 0 &&
                !bc->established(),
            QStringLiteral("FailedToStart：exited(-1) 传播到频道；启动队列里的 open 作废落进程级"));
        bc->send(QStringLiteral("z"));
        check(
            waitUntil([&] { return bcr->dropped == 1; }) && bcr->exits.size() == 2 &&
                bcr->exits.last() == -1,
            QStringLiteral("FailedToStart 后频道 send：作废落频道 pendingDropped + 再 exited(-1)"));
    }
    {
        // (c) 正常进程 stop → exited(0) 传播、established=false；进程没跑时 close 不拉起
        std::unique_ptr<SidecarProcess> n(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr nrec = watch(n.get());
        SidecarChannel *nc = n->newChannel();
        ChanRecPtr ncr = watch(nc);
        check(waitUntil([&] { return ncr->opened > 0; }),
              QStringLiteral("相位 10(c) 前置：opened"));
        n->stop();
        check(waitUntil([&] { return ncr->exits.size() == 1; }) && ncr->exits.last() == 0 &&
                  nrec->exits.size() == 1 && !nc->established(),
              QStringLiteral("stop → exited(0) 传播到频道、established=false"));
        const int startFailsBefore = static_cast<int>(nrec->startFails.size());
        nc->close();
        pump(300);
        check(ncr->closed == 1 && !n->running() && nrec->exits.size() == 1 &&
                  nrec->startFails.size() == startFailsBefore,
              QStringLiteral("进程没跑时 close：不拉起（无新 exited/startFailed），closed() 照发"));
    }

    // ---- 11. length-prefix 声明 + unwrap ----
    {
        // unwrap 是 wrap 的逆：队列作废分发按它还原帧体，两种分帧各验一次
        for (const SidecarFraming framing :
             {SidecarFraming::Newline, SidecarFraming::LengthPrefix}) {
            auto framer = SidecarFramer::create(framing, 1024);
            const QByteArray body =
                QByteArrayLiteral("/host {\"op\":\"channel.open\",\"address\":\"a\"}");
            check(framer->unwrap(framer->wrap(body)) == body,
                  QStringLiteral("unwrap(wrap(frame)) 逐字节可逆（%1）")
                      .arg(framing == SidecarFraming::Newline ? QStringLiteral("换行")
                                                              : QStringLiteral("长度前缀")));
        }
        qputenv("FIXTURE_FRAMING", QByteArrayLiteral("length-prefix"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("lp")));
        ProcRecPtr rec = watch(p.get());
        const QByteArray bin = QByteArrayLiteral("a\nb c") + QByteArray(1, '\0') +
                               QByteArray::fromHex("fffe80c3a9") + QByteArrayLiteral("\n\n end");
        p->sendBytes(bin);
        check(waitUntil([&] { return rec->bytes.contains(bin); }) &&
                  rec->msgs.contains(QString::fromUtf8(bin)),
              QStringLiteral("length-prefix：公共频道 bytes 逐字节相等（含 \\n/空格/NUL/非 "
                             "UTF-8），text = UTF-8 视图"));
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
        check(waitUntil([&] { return mrec->startFails.size() >= 1; }) && mrec->dropped == 1 &&
                  mcr->dropped == 0,
              QStringLiteral("length-prefix：作废的 open 落进程级（unwrap 去帧头后地址=/host）"));
        mc->send(QStringLiteral("q"));
        check(
            waitUntil([&] { return mcr->dropped == 1; }),
            QStringLiteral(
                "length-prefix：频道 send 作废落频道 pendingDropped（unwrapFrame 还原帧体地址）"));
        qunsetenv("FIXTURE_FRAMING");
    }

    // ---- 12. permit 恒 true ----
    check(plugin.permit(QStringLiteral("anything"), QStringLiteral("anyone")) &&
              plugin.permit(QStringLiteral("send"), QStringLiteral("s")) &&
              plugin.permit(QStringLiteral("channel.new"), QStringLiteral("m")),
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
        ])"))
                                      .array()
                                      .toVariantList();
        const QList<SidecarDeclaration> decls = steer::plugin::parseSidecarDeclarations(apps);
        check(decls.size() == 2 && decls.at(0).appId == QLatin1String("good") &&
                  decls.at(1).appId == QLatin1String("minimal"),
              QStringLiteral("只收合法 sidecar 声明：缺 binary/缺 singleton/framing "
                             "非法/版本非整数/bundle 形状错/非 sidecar/重复 id 都跳过"));
        const SidecarDeclaration g = decls.at(0);
        check(g.binary == QLatin1String("zu") && g.distDir == QLatin1String("pi-harness/dist") &&
                  g.envOverride == QLatin1String("STEER_PI_HARNESS") &&
                  g.controlRoute == QLatin1String("/process") && g.protocolVersion == 2 &&
                  !g.loginShellEnv && g.singleton && g.devOnly &&
                  g.framing == SidecarFraming::LengthPrefix &&
                  g.bundleFiles == QStringList{QStringLiteral("a.wasm")} &&
                  g.bundleDirs == QStringList{QStringLiteral("skills")},
              QStringLiteral("合法全字段逐字保留"));
        const SidecarDeclaration m = decls.at(1);
        check(m.controlRoute == QLatin1String("/process") && m.loginShellEnv && !m.singleton &&
                  !m.devOnly && m.framing == SidecarFraming::Newline && m.bundleFiles.isEmpty() &&
                  m.bundleDirs.isEmpty(),
              QStringLiteral("可选字段缺省：/process、登录环境开、换行分帧、空 bundle"));
        bool ok = false;
        check(steer::plugin::parseSidecarFraming(QStringLiteral("newline"), &ok) ==
                      SidecarFraming::Newline &&
                  ok &&
                  steer::plugin::parseSidecarFraming(QStringLiteral("length-prefix"), &ok) ==
                      SidecarFraming::LengthPrefix &&
                  ok,
              QStringLiteral("parseSidecarFraming：两个合法名"));
        check(steer::plugin::parseSidecarFraming(QStringLiteral("bogus"), &ok) ==
                      SidecarFraming::Newline &&
                  !ok &&
                  steer::plugin::parseSidecarFraming(QString(), &ok) == SidecarFraming::Newline &&
                  !ok,
              QStringLiteral("parseSidecarFraming：词汇表外（含空串）ok=false 回退换行"));
        // C++ 注入形态（int / bool / QStringList）照收
        QVariantMap injectedRuntime{
            {QStringLiteral("type"), QStringLiteral("sidecar")},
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
        check(injectedDecls.size() == 1 && injectedDecls.first().protocolVersion == 1 &&
                  injectedDecls.first().bundleFiles == QStringList{QStringLiteral("f")},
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
        p.reset();  // 运行中销毁：析构即 stop
        check(signalsDuringDtor == 0 && r->exits.isEmpty(),
              QStringLiteral("析构不发 exited / runningChanged / pendingDropped"));
        check(waitUntil([&] { return processGone(pid); }, 5000),
              QStringLiteral("析构即 stop：进程遇出（无残留）"));
        check(r->readyCount == 1 && r->msgs == QStringList{QStringLiteral("alive")},
              QStringLiteral("析构途中不重启进程（无第二次握手）"));
    }

    // ---- 15. establish 指定地址：地址在前、开频道在后；再 establish 复用地址与 params ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        // sheet 的形态：会话 id 先落盘，频道地址随之确定，再开频道
        const QString sheetId = QStringLiteral("captain/run-042");
        auto *ch = new SidecarChannel();  // QML 声明式同款：无父、自管
        ch->setProcess(p.get());
        ch->setAddress(sheetId);
        check(ch->address() == sheetId && p->findChannel(sheetId) == ch && !ch->established(),
              QStringLiteral("先写 address：登记到进程频道表、未 established"));
        ChanRecPtr cr = watch(ch);
        const QString got = ch->establish({{QStringLiteral("cwd"), QStringLiteral("/x")}});
        check(got == sheetId && ch->address() == sheetId,
              QStringLiteral("establish 返回已写的地址（不铸新）"));
        check(waitUntil([&] { return cr->opened > 0; }) && ch->established(),
              QStringLiteral("夹具 ack → opened"));
        check(p->stderrTail().contains(
                  QStringLiteral("[fixture] channel.open address=%1 params={\"cwd\":\"/x\"}")
                      .arg(sheetId)),
              QStringLiteral("channel.open 带该地址与 params"));
        // 再 establish（页面重载后重放在途一轮）：同地址、params 复用上次
        const qsizetype opens = openCount(p->stderrTail());
        const QString again = ch->establish();
        check(again == sheetId &&
                  waitUntil([&] { return openCount(p->stderrTail()) >= opens + 1; }) &&
                  cr->opened >= 2,
              QStringLiteral("再 establish()：夹具再收一条 channel.open、地址相同"));
        check(p->stderrTail().count(
                  QStringLiteral("[fixture] channel.open address=%1 params={\"cwd\":\"/x\"}")
                      .arg(sheetId)) == 2,
              QStringLiteral("params 复用上次（{cwd:/x}）"));
        ch->close();
        check(waitUntil([&] { return cr->closed == 1; }),
              QStringLiteral("收尾：close 等 ack 收口"));
        delete ch;
    }

    // ---- 16. close 等 ack 带 params ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 16 前置：opened"));
        ch->close({{QStringLiteral("graceMs"), 5}});
        check(cr->closed == 0 && ch->established(),
              QStringLiteral("close({graceMs:5}) 后立即：closed==0、established 仍 true"));
        // 夹具 stderr 记 params（与 ack 同时到达，顺序不定：只判记录本身，不在中间插 closed 断言）
        const QString addr16 = ch->address();
        check(waitUntil([&] {
                  return p->stderrTail().contains(
                      QStringLiteral("[fixture] channel.close address=%1 graceMs=5").arg(addr16));
              }),
              QStringLiteral("夹具 stderr 记录 channel.close graceMs=5（params 原样）"));
        check(waitUntil([&] { return cr->closed == 1; }) && !cr->establishedAtClosed,
              QStringLiteral("ack 后 closed==1、收口时 established=false"));
    }

    // ---- 17. close 等待期间进程退出：exited 先发、closed 后发 ----
    {
        // 夹具收到 channel.close 后直接退出（FIXTURE_CLOSE_EXIT=1），ack 不回
        qputenv("FIXTURE_CLOSE_EXIT", QByteArrayLiteral("1"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        QPointer<SidecarChannel> ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 17 前置：opened"));
        ch->close();
        check(waitUntil([&] { return !rec->exits.isEmpty(); }) &&
                  waitUntil([&] { return cr->closed == 1; }),
              QStringLiteral("夹具退出 → 进程 exited、频道 closed 收口"));
        check(cr->exits.size() == 1 &&
                  cr->order == QStringList{QStringLiteral("exited"), QStringLiteral("closed")},
              QStringLiteral("次序：先 exited 再 closed"));
        check(waitUntil([&] { return ch.isNull(); }), QStringLiteral("命令式句柄 deleteLater"));
        qunsetenv("FIXTURE_CLOSE_EXIT");
    }

    // ---- 18. channel.state：状态报告与可选 summary/lastActiveAt ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 18 前置：opened"));
        const QString addr = ch->address();
        check(ch->state().isEmpty() && ch->stateData().isEmpty() && ch->stateSummary().isEmpty() &&
                  ch->lastActiveAt() == 0,
              QStringLiteral("从未报告：state/summary 空、stateData 空、lastActiveAt=0"));
        // 状态报告探针：向本频道发 {"reportState":{…}}，夹具把内容作为 /host channel.state
        // 发回（地址 = 本频道）。data/summary/lastActiveAt 只在 withOptional 时带（可缺省字段）
        auto report = [&](const QString &state, const QVariantMap &data, const QString &summary,
                          qint64 lastActiveAt, bool withOptional) {
            QVariantMap reportState{{QStringLiteral("state"), state},
                                    {QStringLiteral("data"), data}};
            if (withOptional) {
                reportState.insert(QStringLiteral("summary"), summary);
                reportState.insert(QStringLiteral("lastActiveAt"), lastActiveAt);
            }
            ch->send(
                QString::fromUtf8(QJsonDocument::fromVariant(
                                      QVariantMap{{QStringLiteral("reportState"), reportState}})
                                      .toJson(QJsonDocument::Compact)));
        };
        report(QStringLiteral("running"), QVariantMap{{QStringLiteral("x"), 1}},
               QStringLiteral("Thinking"), 1700000000000LL, true);
        check(waitUntil([&] { return cr->states.size() == 1; }),
              QStringLiteral("夹具 channel.state → stateReceived 一次"));
        check(!cr->states.isEmpty() && ch->state() == QLatin1String("running") &&
                  ch->stateData() == QVariantMap{{QStringLiteral("x"), 1}} &&
                  ch->stateSummary() == QLatin1String("Thinking") &&
                  ch->lastActiveAt() == 1700000000000LL,
              QStringLiteral("state==running、stateData=={x:1}、summary/lastActiveAt 到位"));
        check(cr->stateChanged == 1 && cr->order == QStringList{QStringLiteral("stateChanged"),
                                                                QStringLiteral("stateReceived")},
              QStringLiteral("stateChanged 一次、先于 stateReceived"));
        check(!cr->states.isEmpty() &&
                  cr->states.first().value(QLatin1String("op")).toString() ==
                      QLatin1String("channel.state") &&
                  cr->states.first().value(QLatin1String("address")).toString() == addr,
              QStringLiteral("stateReceived 含 op/address（原样）"));
        // 缺省字段：不带 summary/lastActiveAt → 保持上次值
        report(QStringLiteral("waiting"), QVariantMap(), QString(), 0, false);
        check(waitUntil([&] { return cr->states.size() == 2; }) &&
                  ch->state() == QLatin1String("waiting") &&
                  ch->stateSummary() == QLatin1String("Thinking") &&
                  ch->lastActiveAt() == 1700000000000LL && cr->stateChanged == 2,
              QStringLiteral("不带 summary/lastActiveAt 的一条：state 更新、两属性保持上次值"));
        // 等值重发：不发 stateChanged，stateReceived 照发
        report(QStringLiteral("waiting"), QVariantMap(), QString(), 0, false);
        check(waitUntil([&] { return cr->states.size() == 3; }) && cr->stateChanged == 2,
              QStringLiteral("等值重发：stateChanged 不发、stateReceived 照发"));
        ch->close();
        check(waitUntil([&] { return cr->closed == 1; }), QStringLiteral("收尾：close"));
    }

    // ---- 19. findChannel：只读查找，不建句柄 ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 19 前置：opened"));
        check(p->findChannel(QStringLiteral("no-such-address")) == nullptr &&
                  p->findChannel(QStringLiteral("no-such-address")) == nullptr &&
                  p->findChannel(ch->address()) == ch && p->findChannel(QString()) == nullptr,
              QStringLiteral("findChannel：未知地址 nullptr 且不建（再查仍 "
                             "nullptr）、活频道同一对象、空地址 nullptr"));
        SidecarChannel *ch2 = p->newChannel();
        ChanRecPtr cr2 = watch(ch2);
        check(waitUntil([&] { return cr2->opened > 0; }),
              QStringLiteral("相位 19 前置：第二个 opened"));
        const QString addr2 = ch2->address();
        ch2->close();
        check(waitUntil([&] { return cr2->closed == 1; }) && p->findChannel(addr2) == nullptr,
              QStringLiteral("收口后 findChannel 不再命中（已注销）"));
        ch->close();
        check(waitUntil([&] { return cr->closed == 1; }), QStringLiteral("收尾"));
    }

    // ---- 20. mintAddress：uuid 去括号 ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        const QRegularExpression uuidRe(
            QStringLiteral("^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$"));
        const QString a = p->mintAddress();
        const QString b = p->mintAddress();
        check(uuidRe.match(a).hasMatch() && uuidRe.match(b).hasMatch() && a != b,
              QStringLiteral("mintAddress：uuid 形态（无花括号）、两次不同"));
        check(p->findChannel(a) == nullptr && !p->running(),
              QStringLiteral("mintAddress 不建频道、不发帧（进程未拉起）"));
    }

    // ---- 21. STEER_STATE_DIR 注入：随 STEER_STATE_ROOT 环境变量，每次冷启前重算 ----
    {
        QTemporaryDir tmp1;
        QTemporaryDir tmp2;
        check(tmp1.isValid() && tmp2.isValid(), QStringLiteral("相位 21 前置：临时目录"));
        const QString savedRoot = qEnvironmentVariable("STEER_STATE_ROOT");
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        qputenv("STEER_STATE_ROOT", tmp1.path().toUtf8());
        p->send(QStringLiteral("warm 1"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("warm 1")); }),
              QStringLiteral("冷启 1：就绪"));
        check(stateDirSeen(p->stderrTail()) == tmp1.path(),
              QStringLiteral("冷启 1：夹具启动时 STEER_STATE_DIR = <tmp1>"));
        qputenv("STEER_STATE_ROOT", tmp2.path().toUtf8());
        p->stop();
        check(waitUntil([&] { return !rec->exits.isEmpty(); }), QStringLiteral("stop"));
        p->send(QStringLiteral("warm 2"));
        check(waitUntil([&] { return rec->msgs.contains(QStringLiteral("warm 2")); }),
              QStringLiteral("冷启 2：就绪"));
        check(stateDirSeen(p->stderrTail()) == tmp2.path(),
              QStringLiteral("冷启 2：STEER_STATE_DIR 换成 <tmp2>（每次冷启前重算）"));
        // 运行中改环境变量不重启：注入只在下一次冷启生效（不偷换活进程的环境）
        qputenv("STEER_STATE_ROOT", tmp1.path().toUtf8());
        pump(200);
        check(p->running() && stateDirSeen(p->stderrTail()) == tmp2.path(),
              QStringLiteral("运行中改环境变量：活进程不变"));
        // 恢复：自检隔离不泄漏到后续相位
        if (savedRoot.isNull())
            qunsetenv("STEER_STATE_ROOT");
        else
            qputenv("STEER_STATE_ROOT", savedRoot.toUtf8());
    }

    // ---- 22. 关闭中强制 close 重发；非关闭中频道的迟到 close ack 被忽略 ----
    {
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 22 前置：opened"));
        const QString addr22 = ch->address();

        // 非关闭中频道收到 channel.close ack：忽略（不注销、不 closed、仍 established）
        ch->send(QStringLiteral(
                     "{\"reportHost\":{\"op\":\"channel.close\",\"address\":\"%1\",\"ok\":true}}")
                     .arg(addr22));
        pump(250);
        check(cr->closed == 0 && ch->established() && p->findChannel(addr22) == ch,
              QStringLiteral(
                  "非关闭中的 channel.close ack 被忽略（仍 established、未注销、closed 不发）"));

        // 优雅 close 之后宽限到点的强制 close（graceMs 0）：重发一次 channel.close。
        // 三条 close 在同一同步块发出（ack 未到、频道未注销，句柄仍活着）：ack 到会
        // finishClose + deleteLater，之后再碰 ch 就是悬空指针
        ch->close({{QStringLiteral("graceMs"), 5}});
        ch->close({{QStringLiteral("graceMs"), 0}});
        ch->close({{QStringLiteral("graceMs"), 0}});  // 再发一次：只重发一次
        check(waitUntil([&] {
                  return p->stderrTail().contains(
                      QStringLiteral("[fixture] channel.close address=%1 graceMs=0").arg(addr22));
              }),
              QStringLiteral("关闭中的 close({graceMs:0}) 重发一次（夹具收到 graceMs=0）"));
        pump(200);
        check(p->stderrTail().count(
                  QStringLiteral("[fixture] channel.close address=%1 graceMs=0").arg(addr22)) == 1,
              QStringLiteral("强制 close 只重发一次（后续重复 close 忽略）"));
        check(waitUntil([&] { return cr->closed == 1; }), QStringLiteral("收口：closed 恰好一次"));
    }

    // ---- 23. /host event op：sidecar 事件 → 宿主 EventBus ----
    {
        check(plugin.permit(QStringLiteral("event"), QStringLiteral("m")),
              QStringLiteral("permit(\"event\") 经权限闸门（v1 恒放行）"));
        std::unique_ptr<SidecarProcess> p(plugin.spawn(QStringLiteral("m")));
        ProcRecPtr rec = watch(p.get());
        SidecarChannel *ch = p->newChannel();
        ChanRecPtr cr = watch(ch);
        check(waitUntil([&] { return cr->opened > 0; }), QStringLiteral("相位 23 前置：opened"));
        const QString addr = ch->address();

        // 活频道发 reportHost：夹具把内容作为 /host 行发回（channel 数据面探针）
        auto sendChannelHost = [&](const QVariantMap &hostLine) {
            const QVariantMap payload{{QStringLiteral("reportHost"), hostLine}};
            ch->send(QString::fromUtf8(
                QJsonDocument::fromVariant(payload).toJson(QJsonDocument::Compact)));
        };
        // /ctl reporthost：夹具代发任意 /host 行（进程级/无地址事件探针）
        auto sendCtlHost = [&](const QVariantMap &hostLine) {
            const QVariantMap payload{{QStringLiteral("op"), QStringLiteral("reporthost")},
                                      {QStringLiteral("payload"), hostLine}};
            p->sendToChannel(QStringLiteral("/ctl"),
                             QJsonDocument::fromVariant(payload).toJson(QJsonDocument::Compact));
        };

        // (a) 活频道 event：信封字段齐备（appId=声明 id、address=活频道）、time 盖戳、
        //     进 EventBus 不进 hostReceived
        const qint64 before = QDateTime::currentMSecsSinceEpoch();
        const QVariantMap data{{QStringLiteral("k"), 1}};
        sendChannelHost(QVariantMap{
            {QStringLiteral("op"), QStringLiteral("event")},
            {QStringLiteral("address"), addr},
            {QStringLiteral("name"), QStringLiteral("steer.attention")},
            {QStringLiteral("summary"), QStringLiteral("等你确认")},
            {QStringLiteral("data"), data},
        });
        const bool gotEvent = waitUntil([&] { return busEvents.size() == 1; });
        const qint64 after = QDateTime::currentMSecsSinceEpoch();
        const QVariantMap ev = busEvents.value(0);
        const qint64 evTime = ev.value(QStringLiteral("time")).toLongLong();
        check(
            gotEvent && busEvents.size() == 1 &&
                ev.value(QStringLiteral("name")).toString() == QStringLiteral("steer.attention") &&
                ev.value(QStringLiteral("appId")).toString() == QStringLiteral("m") &&
                ev.value(QStringLiteral("address")).toString() == addr &&
                ev.value(QStringLiteral("summary")).toString() == QStringLiteral("等你确认") &&
                ev.value(QStringLiteral("data")).toMap() == data && evTime >= before &&
                evTime <= after && !ev.contains(QStringLiteral("sheetId")),
            QStringLiteral("活频道 /host event → EventBus 信封：appId=声明 "
                           "id、address=活频道、name/summary/data 原样、time 盖戳"));
        pump(150);
        check(std::none_of(rec->host.cbegin(), rec->host.cend(),
                           [](const QVariantMap &m) {
                               return m.value(QLatin1String("op")).toString() ==
                                      QLatin1String("event");
                           }),
              QStringLiteral("event op 不进 hostReceived"));

        // (b) address 非活频道 → 丢弃；不带 address + 自定义名（非 steer. 前缀）→ 照发且
        //     无 address 键、可选键全缺省；顺序屏障：后面跟一条有效事件，只有它到达
        const int n1 = static_cast<int>(busEvents.size());
        sendCtlHost(QVariantMap{
            {QStringLiteral("op"), QStringLiteral("event")},
            {QStringLiteral("address"), QStringLiteral("no-such-channel")},
            {QStringLiteral("name"), QStringLiteral("steer.attention")},
            {QStringLiteral("summary"), QStringLiteral("invalid address")},
        });
        sendCtlHost(QVariantMap{
            {QStringLiteral("op"), QStringLiteral("event")},
            {QStringLiteral("name"), QStringLiteral("my.custom")},
        });
        check(
            waitUntil([&] { return busEvents.size() == n1 + 1; }) &&
                busEvents.last().value(QStringLiteral("name")).toString() ==
                    QStringLiteral("my.custom") &&
                busEvents.last().value(QStringLiteral("appId")).toString() == QStringLiteral("m") &&
                !busEvents.last().contains(QStringLiteral("address")) &&
                !busEvents.last().contains(QStringLiteral("summary")) &&
                !busEvents.last().contains(QStringLiteral("data")) &&
                !busEvents.last().contains(QStringLiteral("sheetId")) &&
                busEvents.last().value(QStringLiteral("time")).toLongLong() > 0,
            QStringLiteral("address 非活频道 → 丢弃；不带 address + 自定义名照发（无 address "
                           "键、可选键缺省）"));

        // (c) 空串 address 视同缺省（信封无 address 键）
        const int n2 = static_cast<int>(busEvents.size());
        sendCtlHost(QVariantMap{
            {QStringLiteral("op"), QStringLiteral("event")},
            {QStringLiteral("address"), QString()},
            {QStringLiteral("name"), QStringLiteral("my.empty-address")},
        });
        check(waitUntil([&] { return busEvents.size() == n2 + 1; }) &&
                  busEvents.last().value(QStringLiteral("name")).toString() ==
                      QStringLiteral("my.empty-address") &&
                  !busEvents.last().contains(QStringLiteral("address")),
              QStringLiteral("address 空串视同缺省 → 信封无 address 键"));

        // (d) 缺 name / 空串 name / 非串 name → 丢弃（后跟有效事件做顺序屏障）
        const int n3 = static_cast<int>(busEvents.size());
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("address"), addr},
                                {QStringLiteral("summary"), QStringLiteral("no name")}});
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("name"), QString()}});
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("name"), 42}});
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("name"), QStringLiteral("my.after-bad-name")}});
        check(waitUntil([&] { return busEvents.size() == n3 + 1; }) &&
                  busEvents.last().value(QStringLiteral("name")).toString() ==
                      QStringLiteral("my.after-bad-name"),
              QStringLiteral("缺 name / 空串 name / 非串 name → 丢弃（只有后续有效事件到达）"));

        // (e) summary 非字符串 / data 非 map → 忽略该键（事件照发）
        const int n4 = static_cast<int>(busEvents.size());
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("name"), QStringLiteral("my.bad-fields")},
                                {QStringLiteral("summary"), 5},
                                {QStringLiteral("data"), QStringLiteral("not-a-map")}});
        check(waitUntil([&] { return busEvents.size() == n4 + 1; }) &&
                  busEvents.last().value(QStringLiteral("name")).toString() ==
                      QStringLiteral("my.bad-fields") &&
                  !busEvents.last().contains(QStringLiteral("summary")) &&
                  !busEvents.last().contains(QStringLiteral("data")),
              QStringLiteral("summary 非字符串 / data 非 map → 忽略该键（事件照发）"));

        // (f) 无总线（未注入）→ 告警丢弃；以 /host echo 作顺序屏障确认该行已被处理
        plugin.setEventBus(nullptr);
        const int n5 = static_cast<int>(busEvents.size());
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("name"), QStringLiteral("steer.workCompleted")}});
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("echo")},
                                {QStringLiteral("marker"), QStringLiteral("no-bus")}});
        check(
            waitUntil([&] {
                return std::any_of(rec->host.cbegin(), rec->host.cend(), [](const QVariantMap &m) {
                    return m.value(QLatin1String("op")).toString() == QLatin1String("echo") &&
                           m.value(QLatin1String("marker")).toString() == QLatin1String("no-bus");
                });
            }) &&
                busEvents.size() == n5,
            QStringLiteral("无总线（未注入）→ 丢弃告警（顺序屏障确认已被处理，总线无新事件）"));
        plugin.setEventBus(&eventBus);
        // (g) 恢复注入后再发 → 照常到达
        sendCtlHost(QVariantMap{{QStringLiteral("op"), QStringLiteral("event")},
                                {QStringLiteral("name"), QStringLiteral("my.after-restore")}});
        check(waitUntil([&] { return busEvents.size() == n5 + 1; }) &&
                  busEvents.last().value(QStringLiteral("name")).toString() ==
                      QStringLiteral("my.after-restore"),
              QStringLiteral("恢复总线注入后事件照常到达"));

        ch->close();
        check(waitUntil([&] { return cr->closed == 1; }), QStringLiteral("相位 23 收尾：close"));
    }

    // 收尾：单实例主动停一次（析构兜底之外再验一次 exited(0) 路径）
    if (SidecarProcess *s = plugin.instance(QStringLiteral("s"))) {
        s->stop();
        waitUntil([&] { return srec && !srec->exits.isEmpty(); });
    }

    qDebug().noquote() << (s_failures == 0 ? "SHELL_PLUGIN_TEST OK" : "SHELL_PLUGIN_TEST FAILED");
    return s_failures == 0 ? 0 : 1;
}
