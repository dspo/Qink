// thinking_port_test：ThinkingPort.qml mock 后端迁入 C++ 后的契约回归。
// 覆盖 commands/files 立即应答、snapshot 定时投递、sendUser 40ms 合帧泵、
// abort 清场/失败态与 close 复位。纯 QCoreApplication + 事件循环。
#include <QCoreApplication>
#include <QEventLoop>
#include <QStringList>
#include <QTimer>
#include <QVariantList>
#include <QVariantMap>
#include <cstdio>

#include "ThinkingPort.h"

namespace {

int s_failures = 0;

void check(bool ok, const char *name) {
    std::printf("%s %s\n", ok ? "PASS" : "FAIL", name);
    if (!ok) ++s_failures;
}

struct Capture {
    QStringList types;
    QVariantList payloads;
    QVariantList snapshots;
    QString snapshotSession;
    QVariantList commands;
    QVariantList files;
    QList<bool> busyStates;
    QList<bool> failedStates;
};

void attach(ThinkingPort &port, Capture &cap) {
    QObject::disconnect(&port, nullptr, nullptr, nullptr);
    // ThinkingPort::event 与 QObject::event 重载并存（QML 冻结信号名 event）。
    void (ThinkingPort::*eventSignal)(const QString &, const QVariant &) = &ThinkingPort::event;
    QObject::connect(&port, eventSignal, [&cap](const QString &type, const QVariant &payload) {
        cap.types.append(type);
        cap.payloads.append(payload);
    });
    QObject::connect(&port, &ThinkingPort::snapshotReady,
                     [&cap](const QString &sessionId, const QVariant &entries) {
                         cap.snapshotSession = sessionId;
                         cap.snapshots = entries.toList();
                     });
    QObject::connect(&port, &ThinkingPort::commandsReady,
                     [&cap](const QVariantList &list) { cap.commands = list; });
    QObject::connect(&port, &ThinkingPort::filesReady,
                     [&cap](const QString &, const QVariantList &list) { cap.files = list; });
    QObject::connect(&port, &ThinkingPort::stateChanged, [&cap](bool busy, bool, bool failed) {
        cap.busyStates.append(busy);
        cap.failedStates.append(failed);
    });
}

}  // namespace

int main(int argc, char *argv[]) {
    QCoreApplication app(argc, argv);
    ThinkingPort port;
    Capture cap;
    attach(port, cap);

    check(port.mockMode() && port.property("mockMode").toBool(),
          "ThinkingPort defaults to mockMode");
    check(port.property("_session").toString().isEmpty(), "initial _session empty");

    // ---- commands / files：同步 mock 应答 ----
    port.requestCommands();
    QStringList commandNames;
    for (const QVariant &item : cap.commands)
        commandNames.append(item.toMap().value(QStringLiteral("name")).toString());
    check(commandNames == QStringList({QStringLiteral("model"), QStringLiteral("thinking"),
                                       QStringLiteral("compact"), QStringLiteral("rename")}),
          "requestCommands returns frozen four commands");

    port.requestFiles(QStringLiteral("thinking"));
    check(cap.files.size() == 4 &&
              cap.files.value(0).toMap().value(QStringLiteral("path")).toString() ==
                  QLatin1String("src/backend/ThinkingLink.h"),
          "requestFiles filters mock table case-insensitively");
    port.requestFiles(QString());
    check(cap.files.size() == 5, "requestFiles empty query lists all mock files");

    // ---- snapshot 模式：60ms 定时投递 entries ----
    port.open(QStringLiteral("session-snapshot"), QStringLiteral("/tmp"));
    QEventLoop snapLoop;
    QTimer::singleShot(400, &snapLoop, &QEventLoop::quit);
    QObject::connect(&port, &ThinkingPort::snapshotReady, &snapLoop, &QEventLoop::quit);
    snapLoop.exec();
    check(cap.snapshotSession == QLatin1String("session-snapshot") && cap.snapshots.size() == 167,
          "snapshot open delivers tour entries with session id");
    port.close();
    check(port.property("_session").toString().isEmpty(), "close clears _session");

    // ---- sendUser：user 即时事件 + 16/40ms 合帧泵 + busy true→false ----
    cap = Capture();
    attach(port, cap);
    bool sawBusyFalse = false;
    QEventLoop reachLoop;
    QObject::connect(&port, &ThinkingPort::stateChanged, &reachLoop, [&](bool busy, bool, bool) {
        if (!busy) {
            sawBusyFalse = true;
            reachLoop.quit();
        }
    });
    port.sendUser(QVariant(QStringLiteral("hello")),
                  QVariantList{QVariantMap{{QStringLiteral("text"), QStringLiteral("q")}}});
    QTimer::singleShot(2500, &reachLoop, &QEventLoop::quit);
    reachLoop.exec();
    check(sawBusyFalse, "sendUser turn reaches busy=false");
    check(cap.types.value(0) == QLatin1String("user") &&
              cap.payloads.value(0).toMap().value(QStringLiteral("quotesJson")).toString() ==
                  QStringLiteral("[{\"text\":\"q\"}]"),
          "sendUser emits user event with quotesJson first");
    check(cap.busyStates == QList<bool>({true, false}), "mock pump emits busy true then false");
    QString replyText;
    for (const QVariant &payload : cap.payloads) {
        const QVariantMap ae =
            payload.toMap().value(QStringLiteral("assistantMessageEvent")).toMap();
        if (ae.value(QStringLiteral("type")).toString() == QLatin1String("text_delta"))
            replyText += ae.value(QStringLiteral("delta")).toString();
    }
    check(replyText.contains(QStringLiteral("已收到你的消息（mock 应答）：hello")),
          "sendUser reply gated into message_update text_delta");
    check(cap.types.contains(QStringLiteral("message_start")) &&
              cap.types.contains(QStringLiteral("message_end")),
          "sendUser timeline emits message_start/end");

    // ---- abort：清场、失败态与 note ----
    cap = Capture();
    attach(port, cap);
    port.sendUser(QVariant(QStringLiteral("ping")), QVariant());
    port.abort(QStringLiteral("error"));
    check(!cap.types.isEmpty() && cap.types.last() == QLatin1String("note") &&
              cap.payloads.last().toMap().value(QStringLiteral("severity")).toString() ==
                  QLatin1String("warn") &&
              cap.payloads.last().toMap().value(QStringLiteral("text")).toString() ==
                  QStringLiteral("已中断（reason: error）"),
          "abort emits warn note");
    check(!cap.failedStates.isEmpty() && cap.failedStates.last(),
          "abort(error) marks failed state");
    port.close();
    check(port.property("_session").toString().isEmpty(), "close after abort resets session");

    // ---- mockMode property toggle ----
    bool modeChanged = false;
    QObject::connect(&port, &ThinkingPort::mockModeChanged, [&] { modeChanged = true; });
    port.setMockMode(false);
    check(!port.mockMode() && modeChanged && !port.property("mockMode").toBool(),
          "setMockMode(false) updates property and emits");
    port.setMockMode(true);
    check(port.mockMode(), "setMockMode(true) restores mock property");

    std::printf("%s\n", s_failures == 0 ? "ALL PASS" : "FAILURES");
    return s_failures == 0 ? 0 : 1;
}
