// link_test：OpenIDEA sidecar 中继层 headless 回归（评审阻塞项 B3）。
// 纯控制台 QCoreApplication，绝不打开 GUI。无 QML 引擎环境下直接 new
// OpenIdeaLink 与 OpenIdeaBridge（构造与 attachBridge 均不碰引擎；桥的
// ensureLink/setLabel 需要 qmlEngine，headless 拿不到 link——绕过它们，
// 发送走 link->send(label, json)，与页面 shim 经桥 send 是同一条宿主链路）。
// 后端用桩 script/stub-openidea-server.mjs（Content-Length 帧 JSON-RPC 2.0，
// 协议 v4，形状同 build/openidea-src/crates/ide-host/src/rpc.rs），经
// setBackendOverride seam 注入「解释器 + 桩脚本」argv（seam 只被这里用，
// 不影响生产路径解析）。事件循环 + QTimer 看门狗驱动，逐条 PASS/FAIL，
// 任一失败退出码非 0。测试矩阵：
//   1. 分帧重组：STUB_FRAGMENT=1 桩每帧拆两次 write → 握手成功（协议 4）
//   2. 握手前排队：进程未起就 send → 握手后桩按序收到，echo 回显原样投回
//   3. 双窗应答路由（评审 B2 串台回归）：两窗并发 slow → 应答按 id 各回各窗
//   4. 通道路由：两窗各登记 301/302 + stream → chunk 只投对应窗，应答按 id 回
//   5. 事件路由：emit_event 定向只达目标窗；targetWindow=null 两窗都收
//   6. 未知 id 丢弃：桩应答未登记 id=999999 → 不崩溃、无桥收到、链路不失步
//   7. 优雅退出：stopBackend 关 stdin → 桩 exit 0（backendExited(0)）
#include "OpenIdeaBridge.h"

#include "OpenIdeaLink.h"

#include <QCoreApplication>
#include <QElapsedTimer>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <QTimer>
#include <QVariantMap>

#include <algorithm>
#include <cstdio>
#include <functional>
#include <vector>

namespace {

constexpr int kGlobalWatchdogMs = 240 * 1000;
constexpr int kPhaseWatchdogMs = 5 * 1000;  // 单相位兜底：超时即 FAIL
constexpr int kGhostGraceMs = 400;          // 未知应答后的静默观察窗

// 解释器：CMake find_program(bun) 注入的绝对路径优先；否则运行时 bun → node
QString resolveInterpreter()
{
#ifdef STEER_OPENIDEA_JS_INTERPRETER
    const QFileInfo fromCmake(QString::fromUtf8(STEER_OPENIDEA_JS_INTERPRETER));
    if (fromCmake.isFile() && fromCmake.isExecutable())
        return fromCmake.absoluteFilePath();
#endif
    for (const QLatin1String name : { QLatin1String("bun"), QLatin1String("node") }) {
        const QString found = QStandardPaths::findExecutable(name);
        if (!found.isEmpty())
            return found;
    }
    return QString();
}

QJsonObject objOf(const QString &json)
{
    return QJsonDocument::fromJson(json.toUtf8()).object();
}

qint64 idOf(const QJsonObject &obj)
{
    return static_cast<qint64>(obj.value(QLatin1String("id")).toDouble());
}

bool isReply(const QJsonObject &obj)
{
    return obj.contains(QLatin1String("result")) || obj.contains(QLatin1String("error"));
}

// 收到的应答 id 列表（到达顺序）
QList<qint64> replyIds(const QStringList &recv)
{
    QList<qint64> out;
    for (const QString &line : recv) {
        const QJsonObject obj = objOf(line);
        if (isReply(obj))
            out.append(idOf(obj));
    }
    return out;
}

// 首个匹配 id 的应答对象（没有则空对象）
QJsonObject findReply(const QStringList &recv, qint64 id)
{
    for (const QString &line : recv) {
        const QJsonObject obj = objOf(line);
        if (isReply(obj) && idOf(obj) == id)
            return obj;
    }
    return {};
}

// 收到的 channel 通知中 id==channelId 的 data 值（到达顺序）
QVariantList chunkData(const QStringList &recv, qint64 channelId)
{
    QVariantList out;
    for (const QString &line : recv) {
        const QJsonObject obj = objOf(line);
        if (obj.value(QLatin1String("method")) != QLatin1String("channel"))
            continue;
        const QJsonObject params = obj.value(QLatin1String("params")).toObject();
        if (static_cast<qint64>(params.value(QLatin1String("id")).toDouble()) == channelId)
            out.append(params.value(QLatin1String("data")).toVariant());
    }
    return out;
}

// 收到的 event 通知快照（window 为 JSON null → nullWindow，宿主广播语义）
struct EventHit {
    bool nullWindow = false;
    QString window;
    QString type;
};

QList<EventHit> eventsIn(const QStringList &recv)
{
    QList<EventHit> out;
    for (const QString &line : recv) {
        const QJsonObject obj = objOf(line);
        if (obj.value(QLatin1String("method")) != QLatin1String("event"))
            continue;
        const QJsonObject params = obj.value(QLatin1String("params")).toObject();
        EventHit hit;
        hit.nullWindow = params.value(QLatin1String("window")).isNull();
        hit.window = params.value(QLatin1String("window")).toString();
        hit.type = params.value(QLatin1String("event")).toObject()
                       .value(QLatin1String("type")).toString();
        out.append(hit);
    }
    return out;
}

// 页面 shim 形状的 invoke：完整 JSON-RPC 消息（id 基址本该由宿主分配的窗口
// slot 提供，测试直接用互不碰撞的字面 id——T3 断言的前提就是 id 全局唯一）
QString invokeJson(qint64 id, const QString &window, const QString &cmd,
                   const QVariantMap &args = QVariantMap())
{
    QJsonObject params{{QLatin1String("window"), window}, {QLatin1String("cmd"), cmd}};
    if (!args.isEmpty())
        params.insert(QLatin1String("args"), QJsonValue::fromVariant(args));
    return QString::fromUtf8(QJsonDocument(QJsonObject{
                                 {QLatin1String("jsonrpc"), QLatin1String("2.0")},
                                 {QLatin1String("id"), double(id)},
                                 {QLatin1String("method"), QLatin1String("invoke")},
                                 {QLatin1String("params"), params}})
                                 .toJson(QJsonDocument::Compact));
}

} // namespace

// 裸 QObject（无 Q_OBJECT：只用 lambda connect，不声明信号槽），相位串行推进
// （先例：terminal/session_test.cpp 的 Runner）
class Runner : public QObject {
public:
    explicit Runner(const QString &interpreter, const QString &stubPath)
        : m_interpreter(interpreter), m_stubPath(stubPath)
    {
        m_phases = {
            std::function<void()>([this] { phaseFragmentHandshake(); }),
            [this] { phaseQueueBeforeHandshake(); },
            [this] { phaseTwoWindowRouting(); },
            [this] { phaseChannelRouting(); },
            [this] { phaseEventRouting(); },
            [this] { phaseUnknownIdDrop(); },
            [this] { phaseGracefulExit(); },
        };

        std::fprintf(stdout,
            "link_test: OpenIDEA 中继层 headless 回归开始（QCoreApplication 无 GUI，"
            "interpreter=%s stub=%s）\n",
            m_interpreter.toUtf8().constData(), m_stubPath.toUtf8().constData());
        std::fflush(stdout);
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    int failures = 0;

private:
    // ---- 相位脚手架 ----
    void beginPhase(const char *name, int timeoutMs)
    {
        m_name = name;
        m_phaseDone = false;
        m_step = 0;
        m_elapsed.start();
        QTimer::singleShot(timeoutMs, this, [this] {
            if (!m_phaseDone)
                fail(QStringLiteral("超时（单相位看门狗）recvA=%1 recvB=%2 exits=%3")
                         .arg(m_rig.recvA.size())
                         .arg(m_rig.recvB.size())
                         .arg(m_exitCodes.size()));
        });
    }

    void pass(const QString &detail)
    {
        if (m_phaseDone)
            return;
        m_phaseDone = true;
        std::fprintf(stdout, "[PASS] %s — %s（%lld ms）\n", m_name,
                     detail.toUtf8().constData(), m_elapsed.elapsed());
        std::fflush(stdout);
        settleRig();
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void fail(const QString &detail)
    {
        if (m_phaseDone)
            return;
        m_phaseDone = true;
        ++failures;
        std::fprintf(stdout, "[FAIL] %s — %s\n", m_name, detail.toUtf8().constData());
        std::fflush(stdout);
        settleRig();
        QTimer::singleShot(0, this, [this] { runNext(); });
    }

    void runNext()
    {
        if (m_index >= m_phases.size()) {
            std::fprintf(stdout, "RESULT: %d/%d PASS\n",
                         int(m_phases.size()) - failures, int(m_phases.size()));
            std::fflush(stdout);
            QCoreApplication::exit(failures == 0 ? 0 : 1);
            return;
        }
        m_phases.at(m_index++)();
    }

    // ---- rig：每相位一套全新 link（路由表/队列/握手态互不污染）+ 两桥两窗 ----
    struct Rig {
        OpenIdeaLink *link = nullptr;
        OpenIdeaBridge *a = nullptr; // label "w-a"
        OpenIdeaBridge *b = nullptr; // label "w-b"
        QStringList recvA;
        QStringList recvB;
    };

    bool buildRig(bool fragment)
    {
        if (m_interpreter.isEmpty() || !QFileInfo::exists(m_stubPath))
            return false;
        if (fragment)
            qputenv("STUB_FRAGMENT", "1");
        m_rig = {};
        m_rig.link = new OpenIdeaLink(this);
        // seam：绕过 bundle/dev 路径解析，argv = [解释器, 桩脚本]（桩读
        // --stdio 语义无关参数，宿主首帧 initialize 与生产完全同链路）
        m_rig.link->setBackendOverride(m_interpreter, { m_stubPath });
        m_rig.a = new OpenIdeaBridge(this);
        m_rig.b = new OpenIdeaBridge(this);
        const int slotA = m_rig.link->attachBridge(QStringLiteral("w-a"), m_rig.a);
        const int slotB = m_rig.link->attachBridge(QStringLiteral("w-b"), m_rig.b);
        connect(m_rig.a, &OpenIdeaBridge::messageReceived, this,
                [this](const QString &json) { m_rig.recvA.append(json); });
        connect(m_rig.b, &OpenIdeaBridge::messageReceived, this,
                [this](const QString &json) { m_rig.recvB.append(json); });
        connect(m_rig.link, &OpenIdeaLink::backendExited, this,
                [this](int code) { m_exitCodes.append(code); });
        return slotA >= 0 && slotB >= 0;
    }

    // 相位收尾：优雅停桩（关 stdin，桩 EOF 即退），对象延后销毁。
    // stopBackend 阻塞至进程退出（桩立刻退），watchdog 之外的有界等待
    void settleRig()
    {
        qunsetenv("STUB_FRAGMENT");
        if (m_rig.link) {
            m_rig.link->stopBackend();
            m_rig.link->deleteLater();
        }
        if (m_rig.a)
            m_rig.a->deleteLater();
        if (m_rig.b)
            m_rig.b->deleteLater();
        m_rig = {};
        m_exitCodes.clear();
    }

    // 轮询推进：cond 满足即结算 judge（judge 只跑一次）；超时由相位看门狗 FAIL
    void pollUntil(std::function<bool()> cond, std::function<void()> judge)
    {
        auto *poll = new QTimer(this);
        connect(poll, &QTimer::timeout, this, [this, poll, cond, judge] {
            if (m_phaseDone) {
                poll->stop();
                poll->deleteLater();
                return;
            }
            if (cond()) {
                poll->stop();
                poll->deleteLater();
                judge();
            }
        });
        poll->start(20);
    }

    // ---- 测试矩阵 ----

    // 1. 分帧重组：STUB_FRAGMENT=1（每帧拆 header+前半体 / 后半体 两次 write，
    //    间隔 10ms）→ 宿主必须攒半帧重组。断言握手成功（serverVersion=stub-0、
    //    protocolVersion==4）且 commands 应答数组完整——两个方向的帧边界都没破
    void phaseFragmentHandshake()
    {
        beginPhase("1. 分帧重组（STUB_FRAGMENT=1 握手）", kPhaseWatchdogMs);
        if (!buildRig(true)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        // commands 请求：进程未起 → 排队，握手完成后按序写出（宿主首帧仍是 initialize）
        const QString req = QString::fromUtf8(QJsonDocument(QJsonObject{
            {QLatin1String("jsonrpc"), QLatin1String("2.0")},
            {QLatin1String("id"), 990.0},
            {QLatin1String("method"), QLatin1String("commands")}})
                                              .toJson(QJsonDocument::Compact));
        m_rig.link->send(QStringLiteral("w-a"), req);
        pollUntil([this] {
            return m_rig.link->protocolVersion() == 4 && !findReply(m_rig.recvA, 990).isEmpty();
        }, [this] {
            QStringList names;
            const QJsonArray commands =
                findReply(m_rig.recvA, 990).value(QLatin1String("result")).toArray();
            for (const QJsonValue &v : commands)
                names.append(v.toString());
            const bool ok = m_rig.link->protocolVersion() == 4
                && m_rig.link->serverVersion() == QStringLiteral("stub-0")
                && names.size() == 4 && names.contains(QStringLiteral("echo"))
                && names.contains(QStringLiteral("stream"))
                && names.contains(QStringLiteral("emit_event"))
                && names.contains(QStringLiteral("slow"));
            if (ok)
                pass(QStringLiteral("握手 serverVersion=stub-0 protocol=4，commands 应答"
                       " [%1] 完整——分帧（header+半体/半体）重组无损")
                         .arg(names.join(u',')));
            else
                fail(QStringLiteral("握手不完整 serverVersion=%1 protocol=%2 commands=%3")
                         .arg(m_rig.link->serverVersion())
                         .arg(m_rig.link->protocolVersion())
                         .arg(names.join(u',')));
        });
    }

    // 2. 握手前排队：构造即连发两条（进程未起，writeFrame 排队 + 拉起进程）
    //    → 不崩溃，握手完成后桩按序收到，echo 回显经桥投回原窗且逐字段无损
    void phaseQueueBeforeHandshake()
    {
        beginPhase("2. 握手前排队", kPhaseWatchdogMs);
        if (!buildRig(false)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(11, QStringLiteral("w-a"), QStringLiteral("echo"),
                QVariantMap{{QStringLiteral("payload"), QStringLiteral("queued-first")}}));
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(12, QStringLiteral("w-a"), QStringLiteral("echo"),
                QVariantMap{{QStringLiteral("payload"), QStringLiteral("queued-second")}}));
        pollUntil([this] {
            return !findReply(m_rig.recvA, 11).isEmpty()
                && !findReply(m_rig.recvA, 12).isEmpty();
        }, [this] {
            const QJsonObject res11 =
                findReply(m_rig.recvA, 11).value(QLatin1String("result")).toObject();
            const QJsonObject res12 =
                findReply(m_rig.recvA, 12).value(QLatin1String("result")).toObject();
            const bool ok = replyIds(m_rig.recvA) == QList<qint64>{ 11, 12 }
                && res11.value(QLatin1String("cmd")).toString() == QLatin1String("echo")
                && res11.value(QLatin1String("window")).toString() == QLatin1String("w-a")
                && res11.value(QLatin1String("args")).toObject()
                       .value(QLatin1String("payload")).toString()
                    == QLatin1String("queued-first")
                && res12.value(QLatin1String("args")).toObject()
                       .value(QLatin1String("payload")).toString()
                    == QLatin1String("queued-second");
            if (ok)
                pass(QStringLiteral("启动前 2 条排队消息握手后按序（11→12）投回 w-a，"
                       "cmd/window/args 回显无损，无崩溃"));
            else
                fail(QStringLiteral("排队投递异常 ids=%1 r11=%2 r12=%3")
                         .arg([this] {
                             QStringList s;
                             for (qint64 id : replyIds(m_rig.recvA))
                                 s.append(QString::number(id));
                             return s.join(u',');
                         }())
                         .arg(QString::fromUtf8(QJsonDocument(res11).toJson(QJsonDocument::Compact)))
                         .arg(QString::fromUtf8(QJsonDocument(res12).toJson(QJsonDocument::Compact))));
        });
    }

    // 3. 双窗应答路由（评审 B2 串台回归）：两窗同时各发一条 slow（桩 300ms 后
    //    才应答，应答落地时两条都在飞）→ id 101 只回 w-a、202 只回 w-b，
    //    result.window 各自正确
    void phaseTwoWindowRouting()
    {
        beginPhase("3. 双窗应答路由（B2 串台回归）", kPhaseWatchdogMs);
        if (!buildRig(false)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(101, QStringLiteral("w-a"), QStringLiteral("slow")));
        m_rig.link->send(QStringLiteral("w-b"),
            invokeJson(202, QStringLiteral("w-b"), QStringLiteral("slow")));
        pollUntil([this] {
            return !findReply(m_rig.recvA, 101).isEmpty()
                && !findReply(m_rig.recvB, 202).isEmpty();
        }, [this] {
            const QJsonObject res101 =
                findReply(m_rig.recvA, 101).value(QLatin1String("result")).toObject();
            const QJsonObject res202 =
                findReply(m_rig.recvB, 202).value(QLatin1String("result")).toObject();
            const bool ok = replyIds(m_rig.recvA) == QList<qint64>{ 101 }
                && replyIds(m_rig.recvB) == QList<qint64>{ 202 }
                && res101.value(QLatin1String("window")).toString() == QLatin1String("w-a")
                && res202.value(QLatin1String("window")).toString() == QLatin1String("w-b");
            if (ok)
                pass(QStringLiteral("在飞并发：w-a 只收 101（window=w-a）、w-b 只收 202"
                       "（window=w-b），无串台"));
            else
                fail(QStringLiteral("应答串台或丢失 idsA=%1 idsB=%2")
                         .arg([this] {
                             QStringList s;
                             for (qint64 id : replyIds(m_rig.recvA))
                                 s.append(QString::number(id));
                             return s.join(u',');
                         }())
                         .arg([this] {
                             QStringList s;
                             for (qint64 id : replyIds(m_rig.recvB))
                                 s.append(QString::number(id));
                             return s.join(u',');
                         }()));
        });
    }

    // 4. 通道路由：两窗各登记流式通道 301/302，各自发 stream（$channel 指向
    //    自己的通道）→ chunk-1/chunk-2 只投对应窗（跨窗零投递），stream 应答
    //    另按请求 id 回原窗
    void phaseChannelRouting()
    {
        beginPhase("4. 通道路由", kPhaseWatchdogMs);
        if (!buildRig(false)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        m_rig.link->registerChannel(QStringLiteral("w-a"), 301);
        m_rig.link->registerChannel(QStringLiteral("w-b"), 302);
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(41, QStringLiteral("w-a"), QStringLiteral("stream"),
                QVariantMap{{QStringLiteral("onOutput"),
                    QVariantMap{{QStringLiteral("$channel"), 301.0}}}}));
        m_rig.link->send(QStringLiteral("w-b"),
            invokeJson(42, QStringLiteral("w-b"), QStringLiteral("stream"),
                QVariantMap{{QStringLiteral("onOutput"),
                    QVariantMap{{QStringLiteral("$channel"), 302.0}}}}));
        pollUntil([this] {
            return chunkData(m_rig.recvA, 301).size() == 2
                && chunkData(m_rig.recvB, 302).size() == 2
                && !findReply(m_rig.recvA, 41).isEmpty()
                && !findReply(m_rig.recvB, 42).isEmpty();
        }, [this] {
            const bool ok = chunkData(m_rig.recvA, 301)
                    == QVariantList { QStringLiteral("chunk-1"), QStringLiteral("chunk-2") }
                && chunkData(m_rig.recvB, 302)
                    == QVariantList { QStringLiteral("chunk-1"), QStringLiteral("chunk-2") }
                && chunkData(m_rig.recvA, 302).isEmpty()
                && chunkData(m_rig.recvB, 301).isEmpty()
                && replyIds(m_rig.recvA) == QList<qint64>{ 41 }
                && replyIds(m_rig.recvB) == QList<qint64>{ 42 };
            if (ok)
                pass(QStringLiteral("chunk-1/chunk-2 各自只投登记窗（301→w-a，302→w-b），"
                       "stream 应答按 id 回原窗，无跨窗投递"));
            else
                fail(QStringLiteral("通道投递异常 A301=%1 A302=%2 B302=%3 B301=%4 idsA=%5 idsB=%6")
                         .arg(chunkData(m_rig.recvA, 301).size())
                         .arg(chunkData(m_rig.recvA, 302).size())
                         .arg(chunkData(m_rig.recvB, 302).size())
                         .arg(chunkData(m_rig.recvB, 301).size())
                         .arg(replyIds(m_rig.recvA).size())
                         .arg(replyIds(m_rig.recvB).size()));
        });
    }

    // 5. 事件路由：w-a 发 emit_event(targetWindow="w-b") → 只 w-b 收到
    //   （w-a 零事件）；再发 targetWindow=null → params.window=null → 两窗
    //    都收（广播）。两次应答始终按 id 回发起窗 w-a
    void phaseEventRouting()
    {
        beginPhase("5. 事件路由", kPhaseWatchdogMs);
        if (!buildRig(false)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(51, QStringLiteral("w-a"), QStringLiteral("emit_event"),
                QVariantMap{{QStringLiteral("targetWindow"), QStringLiteral("w-b")}}));
        auto *poll = new QTimer(this);
        connect(poll, &QTimer::timeout, this, [this, poll] {
            if (m_phaseDone) {
                poll->stop();
                poll->deleteLater();
                return;
            }
            const QList<EventHit> hitsA = eventsIn(m_rig.recvA);
            const QList<EventHit> hitsB = eventsIn(m_rig.recvB);
            if (m_step == 0 && hitsB.size() == 1
                && hitsB.first().window == QStringLiteral("w-b")
                && hitsB.first().type == QStringLiteral("FsChanged") && hitsA.isEmpty()) {
                m_step = 1;
                // 定向已证；显式 null → stub window=null → 宿主广播
                m_rig.link->send(QStringLiteral("w-a"),
                    invokeJson(52, QStringLiteral("w-a"), QStringLiteral("emit_event"),
                        QVariantMap{{QStringLiteral("targetWindow"), QVariant()}}));
            } else if (m_step == 1 && hitsB.size() == 2 && hitsB.last().nullWindow
                && hitsA.size() == 1 && hitsA.first().nullWindow) {
                poll->stop();
                poll->deleteLater();
                judgeEventRouting(hitsA, hitsB);
            }
        });
        poll->start(20);
    }

    void judgeEventRouting(const QList<EventHit> &hitsA, const QList<EventHit> &hitsB)
    {
        const bool typesOk = std::all_of(hitsA.cbegin(), hitsA.cend(),
                                  [](const EventHit &h) { return h.type == QStringLiteral("FsChanged"); })
            && std::all_of(hitsB.cbegin(), hitsB.cend(),
                [](const EventHit &h) { return h.type == QStringLiteral("FsChanged"); });
        const bool ok = typesOk
            && hitsB.first().window == QStringLiteral("w-b") && !hitsB.first().nullWindow
            && hitsB.last().nullWindow && hitsA.first().nullWindow
            && replyIds(m_rig.recvA) == QList<qint64>{ 51, 52 }
            && replyIds(m_rig.recvB).isEmpty();
        if (ok)
            pass(QStringLiteral("定向事件只达 w-b（w-a 零事件）；null 广播两窗都收；"
                   "应答 51/52 按 id 回发起窗 w-a"));
        else
            fail(QStringLiteral("事件路由异常 hitsA=%1 hitsB=%2 idsA=%3 idsB=%4")
                     .arg(hitsA.size())
                     .arg(hitsB.size())
                     .arg(replyIds(m_rig.recvA).size())
                     .arg(replyIds(m_rig.recvB).size()));
    }

    // 6. 未知 id 丢弃：先 echo 证链路活，再发 ghost_reply（桩应答从未登记的
    //    id=999999）→ 观察窗内无任何桥收到 999999；随后的 echo 仍通，证明
    //    帧流未被带偏（不失步）、进程不被打断
    void phaseUnknownIdDrop()
    {
        beginPhase("6. 未知 id 丢弃", kPhaseWatchdogMs);
        if (!buildRig(false)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(61, QStringLiteral("w-a"), QStringLiteral("echo"),
                QVariantMap{{QStringLiteral("phase"), QStringLiteral("pre-ghost")}}));
        pollUntil([this] { return !findReply(m_rig.recvA, 61).isEmpty(); }, [this] {
            m_rig.link->send(QStringLiteral("w-a"),
                invokeJson(62, QStringLiteral("w-a"), QStringLiteral("ghost_reply")));
            QTimer::singleShot(kGhostGraceMs, this, [this] {
                if (!m_phaseDone)
                    m_rig.link->send(QStringLiteral("w-a"),
                        invokeJson(63, QStringLiteral("w-a"), QStringLiteral("echo"),
                            QVariantMap{{QStringLiteral("phase"), QStringLiteral("post-ghost")}}));
            });
            pollUntil([this] { return !findReply(m_rig.recvA, 63).isEmpty(); }, [this] {
                const QList<qint64> idsA = replyIds(m_rig.recvA);
                const bool ghostLeaked = idsA.contains(999999)
                    || replyIds(m_rig.recvB).contains(999999);
                const bool ok = !ghostLeaked && idsA.contains(61) && idsA.contains(63)
                    && m_rig.recvB.isEmpty() && m_rig.link->running();
                if (ok)
                    pass(QStringLiteral("未登记 id=999999 被静默丢弃（无桥收到、不崩溃），"
                           "其后 echo 仍按序投回——帧流不失步，进程存活"));
                else
                    fail(QStringLiteral("未知应答处理异常 idsA=%1 ghostLeaked=%2 recvB=%3 running=%4")
                             .arg(idsA.size())
                             .arg(ghostLeaked ? 1 : 0)
                             .arg(m_rig.recvB.size())
                             .arg(m_rig.link->running() ? 1 : 0));
            });
        });
    }

    // 7. 优雅退出：握手完成后 stopBackend()（关 stdin）→ 桩读 EOF 即退，
    //    backendExited(0) 同步送达、running 翻 false、握手态清零。
    //    生产语义同应用退出：服务端自行回收子资源，宿主超时兜底杀进程组
    void phaseGracefulExit()
    {
        beginPhase("7. 优雅退出", kPhaseWatchdogMs);
        if (!buildRig(false)) {
            fail(QStringLiteral("rig 构建失败（interpreter=%1 stub=%2）")
                     .arg(m_interpreter, m_stubPath));
            return;
        }
        m_rig.link->send(QStringLiteral("w-a"),
            invokeJson(71, QStringLiteral("w-a"), QStringLiteral("echo")));
        pollUntil([this] { return !findReply(m_rig.recvA, 71).isEmpty(); }, [this] {
            // stopBackend 阻塞等待进程退出；finished → finishProcess →
            // backendExited 在等待期间同步送达，返回后即可断言
            m_rig.link->stopBackend();
            const int exitCode = m_exitCodes.isEmpty() ? -999 : m_exitCodes.last();
            const bool ok = exitCode == 0 && !m_rig.link->running()
                && m_rig.link->protocolVersion() == 0
                && m_rig.link->serverVersion().isEmpty();
            if (ok)
                pass(QStringLiteral("stopBackend 关 stdin → 桩 exit 0（backendExited(0)），"
                       "running=false，握手态清零"));
            else
                fail(QStringLiteral("退出异常 exitCode=%1 running=%2 protocol=%3 serverVersion=%4")
                         .arg(exitCode)
                         .arg(m_rig.link->running() ? 1 : 0)
                         .arg(m_rig.link->protocolVersion())
                         .arg(m_rig.link->serverVersion()));
        });
    }

    // ---- 状态 ----
    std::vector<std::function<void()>> m_phases;
    size_t m_index = 0;
    const char *m_name = "";
    bool m_phaseDone = false;
    int m_step = 0; // 事件路由相位的两段推进
    QElapsedTimer m_elapsed;
    const QString m_interpreter;
    const QString m_stubPath;
    Rig m_rig;
    QList<int> m_exitCodes;
};

int main(int argc, char *argv[])
{
    QCoreApplication app(argc, argv);

#ifdef STEER_OPENIDEA_STUB_PATH
    const QString stubPath = QStringLiteral(STEER_OPENIDEA_STUB_PATH);
#else
    const QString stubPath;
#endif
    const QString interpreter = resolveInterpreter();

    // 前置条件不满足直接失败退出（解释器与桩是全部用例的载体）
    if (interpreter.isEmpty() || !QFileInfo::exists(stubPath)) {
        std::fprintf(stdout,
            "[FAIL] link_test 前置条件不满足：解释器（bun/node）=%s 桩=%s"
            "（STEER_OPENIDEA_STUB_PATH 由 CMake 注入）\n",
            interpreter.isEmpty() ? "<未找到>" : interpreter.toUtf8().constData(),
            stubPath.isEmpty() ? "<未定义>" : stubPath.toUtf8().constData());
        std::fflush(stdout);
        return 1;
    }

    Runner runner(interpreter, stubPath);

    // 全局看门狗：任何相位卡死都判失败并退出非 0
    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::fprintf(stdout, "[FAIL] 全局看门狗超时（%d ms），有相位卡死\n", kGlobalWatchdogMs);
        std::fflush(stdout);
        QCoreApplication::exit(1);
    });

    return app.exec();
}
