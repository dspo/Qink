// quickidea_server_test：IdeServerHost / IdeWindowSession 假 server headless
// 回归：握手校验（协议/命令缺失）、多 window 请求/事件/通道隔离、取消、
// 错误映射、崩溃失败/重启、最后窗口释放停进程。
#include <signal.h>

#include <QCoreApplication>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFileInfo>
#include <QJsonArray>
#include <QJsonObject>
#include <QJsonValue>
#include <QStringList>
#include <QTemporaryDir>
#include <QTimer>
#include <cerrno>
#include <cstdio>
#include <functional>
#include <memory>

#include "ide_server_host.h"
#include "ide_window_session.h"

using quickidea::IdeServerHost;
using quickidea::IdeWindowSession;
using quickidea::RpcResult;

namespace {

int s_failures = 0;

void check(bool ok, const QString &what) {
    if (ok) {
        qInfo().noquote() << "PASS" << what;
    } else {
        qWarning().noquote() << "FAIL" << what;
        ++s_failures;
    }
}

void pump(int ms) {
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
}

bool waitUntil(const std::function<bool()> &cond, int timeoutMs = 5000) {
    QElapsedTimer timer;
    timer.start();
    while (!cond() && timer.elapsed() < timeoutMs) {
        pump(20);
    }
    return cond();
}

struct CallResult {
    bool done = false;
    RpcResult result;
};

RpcResult call(IdeWindowSession *session, const QString &cmd, const QJsonObject &args = {},
               int timeoutMs = 5000, qint64 *requestId = nullptr) {
    auto holder = std::make_shared<CallResult>();
    const qint64 id = session->invoke(cmd, args, [holder](const RpcResult &result) {
        holder->result = result;
        holder->done = true;
    });
    if (requestId != nullptr) {
        *requestId = id;
    }
    waitUntil([holder]() { return holder->done; }, timeoutMs);
    return holder->result;
}

void setEnv(const QByteArray &name, const QByteArray &value) { qputenv(name.constData(), value); }
void clearEnv(const QByteArray &name) { qunsetenv(name.constData()); }

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    const QString fakePath = QString::fromUtf8(QUICKIDEA_FAKE_SERVER);
    check(QFileInfo::exists(fakePath), QStringLiteral("夹具：fake_server.py 存在"));
    QTemporaryDir tempDir;
    check(tempDir.isValid(), QStringLiteral("夹具：临时目录可用"));

    // 必需命令表覆盖 doc/fs/search/lsp/vcs
    const QStringList required = IdeServerHost::requiredCommands();
    check(required.contains(QStringLiteral("doc_open")) &&
              required.contains(QStringLiteral("search_start")) &&
              required.contains(QStringLiteral("lsp_completion")) &&
              required.contains(QStringLiteral("vcs_worktrees")) && required.size() >= 120,
          QStringLiteral("requiredCommands 覆盖 doc/fs/search/lsp/vcs 白名单"));

    // 1. 缺失命令 / 协议不符 / 可执行缺失 → Failed
    {
        IdeServerHost host;
        host.setServerHome(tempDir.filePath(QStringLiteral("home-missing")));
        host.setExecutableOverride(fakePath);
        setEnv("FAKE_MISSING", "doc_save");
        host.ensureStarted();
        waitUntil([&]() { return host.state() == IdeServerHost::State::Failed; }, 4000);
        clearEnv("FAKE_MISSING");
        check(host.state() == IdeServerHost::State::Failed &&
                  host.errorString().contains(QStringLiteral("doc_save")) &&
                  host.errorString().contains(QStringLiteral("缺少必需命令")),
              QStringLiteral("握手：FAKE_MISSING=doc_save → Failed 并列出缺失命令"));
    }
    {
        IdeServerHost host;
        host.setServerHome(tempDir.filePath(QStringLiteral("home-proto")));
        host.setExecutableOverride(fakePath);
        setEnv("FAKE_PROTOCOL", "3");
        host.ensureStarted();
        waitUntil([&]() { return host.state() == IdeServerHost::State::Failed; }, 4000);
        clearEnv("FAKE_PROTOCOL");
        check(host.state() == IdeServerHost::State::Failed &&
                  host.errorString().contains(QStringLiteral("协议版本不匹配")),
              QStringLiteral("握手：FAKE_PROTOCOL=3 → Failed 协议版本不匹配"));
    }
    {
        IdeServerHost host;
        host.setExecutableOverride(tempDir.filePath(QStringLiteral("no-such-binary")));
        host.ensureStarted();
        check(host.state() == IdeServerHost::State::Failed &&
                  host.errorString().contains(QStringLiteral("不存在")),
              QStringLiteral("启动：可执行不存在 → Failed 明确错误"));
    }

    // 2. 正常握手 + 多 window + 请求/事件/通道隔离 + 取消 + 错误映射
    {
        IdeServerHost host;
        host.setServerHome(tempDir.filePath(QStringLiteral("home-main")));
        host.setExecutableOverride(fakePath);
        host.ensureStarted();
        check(waitUntil([&]() { return host.state() == IdeServerHost::State::Ready; }, 5000),
              QStringLiteral("握手：fake server 就绪"));
        check(host.protocolVersion() == 2 && host.serverVersion() == QStringLiteral("0.9.9-fake") &&
                  host.commands().contains(QStringLiteral("vcs_worktrees")),
              QStringLiteral("握手：protocol=2 / version / commands 就绪"));

        auto *w1 = host.createSession(QStringLiteral("qi-w1"), &app);
        auto *w2 = host.createSession(QStringLiteral("qi-w2"), &app);
        check(host.windowCount() == 2 && w1->window() == QStringLiteral("qi-w1"),
              QStringLiteral("多 window：两个 session 登记"));

        struct EventRecord {
            QString window;
            QString type;
            QString value;
        };
        QVector<EventRecord> w1Events;
        QVector<EventRecord> w2Events;
        QObject::connect(
            w1, &IdeWindowSession::eventReceived, &app,
            [&w1Events](const QString &window, const QJsonObject &event) {
                w1Events.append({window, event.value(QStringLiteral("type")).toString(),
                                 event.value(QStringLiteral("value")).toString()});
            });
        QObject::connect(
            w2, &IdeWindowSession::eventReceived, &app,
            [&w2Events](const QString &window, const QJsonObject &event) {
                w2Events.append({window, event.value(QStringLiteral("type")).toString(),
                                 event.value(QStringLiteral("value")).toString()});
            });

        const RpcResult ping1 = call(w1, QStringLiteral("ping"));
        const RpcResult ping2 = call(w2, QStringLiteral("ping"));
        check(ping1.ok && ping1.result.toString() == QStringLiteral("pong") && ping2.ok &&
                  ping2.result.toString() == QStringLiteral("pong"),
              QStringLiteral("多 window：ping 请求各自成功"));

        const RpcResult echo1 =
            call(w1, QStringLiteral("echo"), QJsonObject{{QStringLiteral("v"), 1}});
        const RpcResult echo2 =
            call(w2, QStringLiteral("echo"), QJsonObject{{QStringLiteral("v"), 2}});
        check(echo1.ok && echo1.result.toObject().value(QStringLiteral("v")).toInt() == 1 &&
                  echo2.ok && echo2.result.toObject().value(QStringLiteral("v")).toInt() == 2,
              QStringLiteral("多 window：并发 echo 响应不串台"));

        check(call(w1, QStringLiteral("emit_window_event"),
                   QJsonObject{{QStringLiteral("type"), QStringLiteral("probe")},
                               {QStringLiteral("value"), QStringLiteral("w1-only")}})
                  .ok,
              QStringLiteral("事件：w1 emit_window_event 发起成功"));
        check(call(w2, QStringLiteral("emit_window_event"),
                   QJsonObject{{QStringLiteral("type"), QStringLiteral("probe")},
                               {QStringLiteral("value"), QStringLiteral("w2-only")}})
                  .ok,
              QStringLiteral("事件：w2 emit_window_event 发起成功"));
        pump(80);
        check(w1Events.size() == 1 && w1Events[0].value == QStringLiteral("w1-only") &&
                  w2Events.size() == 1 && w2Events[0].value == QStringLiteral("w2-only"),
              QStringLiteral("事件：按 window 路由隔离（w1/w2 各收自身事件）"));

        const RpcResult fail = call(w1, QStringLiteral("fail"));
        check(!fail.ok && fail.error.kind == QStringLiteral("invalidInput") &&
                  fail.error.message == QStringLiteral("boom"),
              QStringLiteral("错误映射：IdeError JSON kind/message 解析"));
        const RpcResult failPlain = call(w1, QStringLiteral("fail_plain"));
        check(!failPlain.ok && failPlain.error.code == -32602 &&
                  failPlain.error.message == QStringLiteral("bad params"),
              QStringLiteral("错误映射：普通 JSON-RPC error code/message"));

        // 取消：按上游契约用 args.request 值发 cancel_request{id}，服务端返回
        // cancelled 错误；信封请求 id 与取消契约无关。
        constexpr int kSlowRequestId = 424242;
        int slowCallbackCount = 0;
        RpcResult slowResult;
        const qint64 slowEnvelope = w1->invoke(
            QStringLiteral("slow"), QJsonObject{{QStringLiteral("request"), kSlowRequestId}},
            [&](const RpcResult &result) {
                ++slowCallbackCount;
                slowResult = result;
            });
        check(slowEnvelope > 0, QStringLiteral("取消：slow 请求发出"));
        pump(50);
        const RpcResult cancelResult = call(w1, QStringLiteral("cancel_request"),
                                            QJsonObject{{QStringLiteral("id"), kSlowRequestId}});
        check(cancelResult.ok, QStringLiteral("取消：cancel_request 以 args.request 值下发"));
        check(waitUntil([&]() { return slowCallbackCount > 0; }, 3000),
              QStringLiteral("取消：慢请求收到服务端 cancelled 响应"));
        check(slowCallbackCount == 1 && !slowResult.ok &&
                  slowResult.error.kind == QLatin1String("cancelled"),
              QStringLiteral("取消：按 request id 取消，收到 cancelled（信封 id 不相干）"));
        const RpcResult cancelIds = call(w1, QStringLiteral("fake_cancel_ids"));
        bool sawCancelId = false;
        bool sawEnvelopeId = false;
        for (const auto &value : cancelIds.result.toArray()) {
            if (static_cast<qint64>(value.toDouble()) == kSlowRequestId) {
                sawCancelId = true;
            }
            if (static_cast<qint64>(value.toDouble()) == slowEnvelope) {
                sawEnvelopeId = true;
            }
        }
        check(cancelIds.ok && sawCancelId && !sawEnvelopeId,
              QStringLiteral("取消：cancel_request 记录的是 args.request 而非 JSON-RPC 信封 id"));

        // 通道隔离与所有权
        int w1Ch = -1;
        int w2Ch = -1;
        int w1Data = 0;
        int w2Data = 0;
        w1Ch = w1->openChannel([&w1Data](const QJsonValue &) { ++w1Data; });
        w2Ch = w2->openChannel([&w2Data](const QJsonValue &) { ++w2Data; });
        check(w1Ch > 0 && w2Ch > 0 && w1Ch != w2Ch,
              QStringLiteral("通道：分配全局唯一 channel id"));
        const RpcResult stream1 =
            call(w1, QStringLiteral("stream"),
                 QJsonObject{{QStringLiteral("onEvent"), IdeWindowSession::channelArgument(w1Ch)}});
        const RpcResult stream2 =
            call(w2, QStringLiteral("stream"),
                 QJsonObject{{QStringLiteral("onEvent"), IdeWindowSession::channelArgument(w2Ch)}});
        check(stream1.ok && stream2.ok && w1Data == 3 && w2Data == 3,
              QStringLiteral("通道：两 window 各自流式收到 3 条 data"));
        w2->closeChannel(w1Ch);  // 非所有者关闭应无效
        w1Data = 0;
        const RpcResult stream3 =
            call(w1, QStringLiteral("stream"),
                 QJsonObject{{QStringLiteral("onEvent"), IdeWindowSession::channelArgument(w1Ch)}});
        check(stream3.ok && w1Data == 3,
              QStringLiteral("通道：非所有者 closeChannel 不影响其他 window 通道"));
        w1->closeChannel(w1Ch);
        w1Data = 0;
        const RpcResult stream4 =
            call(w1, QStringLiteral("stream"),
                 QJsonObject{{QStringLiteral("onEvent"), IdeWindowSession::channelArgument(w1Ch)}});
        check(stream4.ok && w1Data == 0, QStringLiteral("通道：所有者关闭后不再投递 data"));

        // 关闭一个 window 不影响另一个；最后 window 释放后停进程
        delete w2;
        check(host.windowCount() == 1 && call(w1, QStringLiteral("ping")).ok,
              QStringLiteral("window 关闭：w2 释放后 w1 仍可用"));
        delete w1;
        check(host.windowCount() == 0, QStringLiteral("window 关闭：window 登记清空"));
        check(waitUntil([&]() { return host.state() == IdeServerHost::State::Stopped; }, 3000),
              QStringLiteral("生命周期：最后一个 window 释放后 sidecar 停止"));
    }

    // 3. 崩溃 → Failed，全部 pending 失败；restart 后恢复
    {
        IdeServerHost host;
        host.setServerHome(tempDir.filePath(QStringLiteral("home-crash")));
        host.setExecutableOverride(fakePath);
        host.ensureStarted();
        check(waitUntil([&]() { return host.state() == IdeServerHost::State::Ready; }, 5000),
              QStringLiteral("崩溃夹具：fake server 就绪"));
        auto *w = host.createSession(QStringLiteral("qi-crash"), &app);
        const RpcResult crash = call(w, QStringLiteral("crash"));
        check(!crash.ok && crash.error.kind == QStringLiteral("unavailable"),
              QStringLiteral("崩溃：在途请求以 unavailable 结束"));
        check(waitUntil([&]() { return host.state() == IdeServerHost::State::Failed; }, 3000) &&
                  host.errorString().contains(QStringLiteral("意外退出")),
              QStringLiteral("崩溃：host 进入 Failed 并给出退出原因"));
        host.restart();
        check(waitUntil([&]() { return host.state() == IdeServerHost::State::Ready; }, 5000),
              QStringLiteral("崩溃恢复：restart 重新握手就绪"));
        check(call(w, QStringLiteral("ping")).ok,
              QStringLiteral("崩溃恢复：既有 window 在新进程上继续可用"));
    }

    // 4. 销毁 host 停进程不残留
    {
        qint64 pid = 0;
        {
            IdeServerHost host;
            host.setServerHome(tempDir.filePath(QStringLiteral("home-dtor")));
            host.setExecutableOverride(fakePath);
            host.ensureStarted();
            check(waitUntil([&]() { return host.state() == IdeServerHost::State::Ready; }, 5000),
                  QStringLiteral("析构夹具：fake server 就绪"));
            host.createSession(QStringLiteral("qi-dtor"), &app);
            pid = host.processId();
        }
        bool stopped = pid <= 0;
        if (pid > 0) {
            stopped = waitUntil(
                [pid]() { return kill(static_cast<pid_t>(pid), 0) != 0 && errno == ESRCH; }, 3000);
        }
        check(stopped, QStringLiteral("析构：含活动 window 的 host 销毁后 sidecar 进程退出"));
    }

    qInfo().noquote() << (s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
