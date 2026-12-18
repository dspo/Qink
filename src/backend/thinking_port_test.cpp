// thinking_port_test：ThinkingPort.qml mock 后端迁入 C++ 后的契约回归。
// 覆盖 commands/files 立即应答、snapshot 定时投递、sendUser 40ms 合帧泵、
// abort 清场/失败态与 close 复位。纯 QCoreApplication + 事件循环。
#include <QCoreApplication>
#include <QDateTime>
#include <QEventLoop>
#include <QMetaObject>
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

int findEventIndex(const Capture &cap, const QString &type, const QString &state = QString()) {
    for (int i = static_cast<int>(cap.types.size()) - 1; i >= 0; --i) {
        if (cap.types.at(i) != type) continue;
        const QVariantMap payload = cap.payloads.at(i).toMap();
        if (!state.isEmpty() && payload.value(QStringLiteral("state")).toString() != state)
            continue;
        return i;
    }
    return -1;
}

bool waitForLoginState(ThinkingPort &port, const QString &state, int timeoutMs) {
    QEventLoop loop;
    bool found = false;
    void (ThinkingPort::*sig)(const QString &, const QVariant &) = &ThinkingPort::event;
    const QMetaObject::Connection conn =
        QObject::connect(&port, sig, &loop, [&](const QString &type, const QVariant &payload) {
            if (type == QLatin1String("login") &&
                payload.toMap().value(QStringLiteral("state")).toString() == state) {
                found = true;
                loop.quit();
            }
        });
    QTimer::singleShot(timeoutMs, &loop, &QEventLoop::quit);
    loop.exec();
    QObject::disconnect(conn);
    return found;
}

void spinEventLoop(int ms) {
    QEventLoop loop;
    QTimer::singleShot(ms, &loop, &QEventLoop::quit);
    loop.exec();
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

    // ---- 模型/登录/用量 mock 面 ----
    cap = Capture();
    attach(port, cap);
    port.requestModelsFor(QStringLiteral("thinking"));
    {
        const int idx = findEventIndex(cap, QStringLiteral("models"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        const QVariantList items = payload.value(QStringLiteral("items")).toList();
        bool hasCurrent = false;
        bool hasGo = false;
        for (const QVariant &item : items) {
            const QVariantMap map = item.toMap();
            if (map.value(QStringLiteral("provider")).toString() == QLatin1String("opencode-go")) {
                hasGo = true;
                if (map.value(QStringLiteral("current")).toBool()) hasCurrent = true;
            }
        }
        check(idx >= 0 &&
                  payload.value(QStringLiteral("source")).toString() == QLatin1String("thinking") &&
                  payload.value(QStringLiteral("ok")).toBool() && items.size() >= 3 && hasGo &&
                  hasCurrent,
              "requestModelsFor(thinking) emits fixture models with opencode-go current");
    }
    port.requestModelsFor(QStringLiteral("pi"));
    {
        const int idx = findEventIndex(cap, QStringLiteral("models"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        const QVariantList items = payload.value(QStringLiteral("items")).toList();
        bool anyCurrent = false;
        for (const QVariant &item : items) {
            if (item.toMap().value(QStringLiteral("current")).toBool()) anyCurrent = true;
        }
        check(payload.value(QStringLiteral("source")).toString() == QLatin1String("pi") &&
                  payload.value(QStringLiteral("ok")).toBool() && items.size() >= 2 && !anyCurrent,
              "requestModelsFor(pi) emits fixture models without current");
    }
    cap = Capture();
    attach(port, cap);
    port.requestLogin();
    {
        const int idx = findEventIndex(cap, QStringLiteral("login"), QStringLiteral("form"));
        const QVariantList providers =
            idx >= 0 ? cap.payloads.at(idx).toMap().value(QStringLiteral("providers")).toList()
                     : QVariantList{};
        check(idx >= 0 && providers.size() >= 2 &&
                  providers.at(0).toMap().value(QStringLiteral("id")).toString() ==
                      QLatin1String("opencode-go"),
              "requestLogin emits form with provider list");
    }
    cap = Capture();
    attach(port, cap);
    port.loginSelect(QStringLiteral("opencode-go"));
    {
        const int idx = findEventIndex(cap, QStringLiteral("login"), QStringLiteral("code"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        check(idx >= 0 &&
                  payload.value(QStringLiteral("provider")).toString() ==
                      QLatin1String("opencode-go") &&
                  payload.value(QStringLiteral("userCode")).toString() ==
                      QLatin1String("ABCD-1234") &&
                  payload.value(QStringLiteral("verificationUri"))
                      .toString()
                      .startsWith(QLatin1String("https://")) &&
                  payload.value(QStringLiteral("expiresAt")).toLongLong() >
                      QDateTime::currentMSecsSinceEpoch(),
              "loginSelect emits device code event");
        check(waitForLoginState(port, QStringLiteral("success"), 1500),
              "loginSelect schedules success event");
        const int sidx = findEventIndex(cap, QStringLiteral("login"), QStringLiteral("success"));
        const QVariantMap spayload = sidx >= 0 ? cap.payloads.at(sidx).toMap() : QVariantMap{};
        check(spayload.value(QStringLiteral("email")).toString() ==
                      QLatin1String("dev@example.com") &&
                  spayload.value(QStringLiteral("orgName")).toString() ==
                      QLatin1String("Example Org"),
              "mock login success carries email/orgName");
    }
    cap = Capture();
    attach(port, cap);
    port.loginApiKey(QStringLiteral("opencode-go"), QStringLiteral("sk-test"));
    check(findEventIndex(cap, QStringLiteral("login"), QStringLiteral("success")) >= 0,
          "loginApiKey non-empty emits success");
    cap = Capture();
    attach(port, cap);
    port.loginApiKey(QStringLiteral("opencode-go"), QString());
    {
        const int idx = findEventIndex(cap, QStringLiteral("login"), QStringLiteral("error"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        check(idx >= 0 &&
                  payload.value(QStringLiteral("error")).toString() == QLatin1String("empty_key"),
              "loginApiKey empty emits error empty_key");
    }
    cap = Capture();
    attach(port, cap);
    port.loginSelect(QStringLiteral("opencode"));
    port.loginCancel();
    {
        const int idx = findEventIndex(cap, QStringLiteral("login"), QStringLiteral("cancelled"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        spinEventLoop(750);
        check(
            idx >= 0 &&
                payload.value(QStringLiteral("provider")).toString() == QLatin1String("opencode") &&
                findEventIndex(cap, QStringLiteral("login"), QStringLiteral("success")) < 0,
            "loginCancel stops pending success timer and emits cancelled");
    }
    cap = Capture();
    attach(port, cap);
    port.requestUsage();
    {
        const int idx = findEventIndex(cap, QStringLiteral("opencode_usage"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        const QVariantMap usage = payload.value(QStringLiteral("usage")).toMap();
        const QVariantMap rolling = usage.value(QStringLiteral("rolling")).toMap();
        check(idx >= 0 && payload.value(QStringLiteral("ok")).toBool() &&
                  rolling.value(QStringLiteral("percent")).toInt() == 30 &&
                  usage.value(QStringLiteral("weekly"))
                          .toMap()
                          .value(QStringLiteral("percent"))
                          .toInt() == 50 &&
                  usage.value(QStringLiteral("monthly"))
                          .toMap()
                          .value(QStringLiteral("percent"))
                          .toInt() == 45 &&
                  QDateTime::fromString(rolling.value(QStringLiteral("resetsAt")).toString(),
                                        Qt::ISODate)
                      .isValid(),
              "requestUsage emits opencode_usage fixture with ISO resetsAt");
    }
    cap = Capture();
    attach(port, cap);
    port.open(QStringLiteral("mock-ctx"), QStringLiteral("/tmp"));
    {
        const int idx = findEventIndex(cap, QStringLiteral("context_usage"));
        const QVariantMap payload = idx >= 0 ? cap.payloads.at(idx).toMap() : QVariantMap{};
        check(idx >= 0 && payload.value(QStringLiteral("used")).toInt() == 42000 &&
                  payload.value(QStringLiteral("window")).toInt() == 200000 &&
                  payload.value(QStringLiteral("model")).toString() == QLatin1String("glm-5.2"),
              "mock open emits context_usage");
    }
    port.close();
    cap = Capture();
    attach(port, cap);
    port.sendUser(QVariant(QStringLiteral("/login")), QVariantList{});
    check(findEventIndex(cap, QStringLiteral("login"), QStringLiteral("form")) >= 0 &&
              findEventIndex(cap, QStringLiteral("user")) < 0,
          "sendUser('/login') routes to login form without user row");

    // ---- real 模式 link 转发回归：ThinkingLink::sessionEvent → onLinkSessionEvent → event ----
    {
        cap = Capture();
        attach(port, cap);
        port.setMockMode(false);
        check(!port.mockMode(), "forward.setup_mock_off");
        const QVariant switchedPayload =
            QVariantMap{{QStringLiteral("from"), QStringLiteral("bailian/glm-5.4")},
                        {QStringLiteral("to"), QStringLiteral("opencode-go/kimi-k3")}};
        const bool switchedOk = QMetaObject::invokeMethod(
            &port, "onLinkSessionEvent", Qt::DirectConnection,
            Q_ARG(QString, QStringLiteral("model_switched")), Q_ARG(QVariant, switchedPayload));
        const QVariant sourcePayload =
            QVariantMap{{QStringLiteral("provider"), QStringLiteral("bailian")}};
        const bool sourceOk = QMetaObject::invokeMethod(
            &port, "onLinkSessionEvent", Qt::DirectConnection,
            Q_ARG(QString, QStringLiteral("model_source")), Q_ARG(QVariant, sourcePayload));
        check(switchedOk && sourceOk, "forward.slot_invoked");
        const int swIdx = findEventIndex(cap, QStringLiteral("model_switched"));
        const int srcIdx = findEventIndex(cap, QStringLiteral("model_source"));
        check(swIdx >= 0 && srcIdx >= 0 &&
                  cap.payloads.at(swIdx).toMap().value(QStringLiteral("to")).toString() ==
                      QLatin1String("opencode-go/kimi-k3") &&
                  cap.payloads.at(srcIdx).toMap().value(QStringLiteral("provider")).toString() ==
                      QLatin1String("bailian"),
              "forward.session_event_to_port_event");
        // mockMode=true 时抑制 link 转发（mock 夹具独占 event 面）。
        cap = Capture();
        attach(port, cap);
        port.setMockMode(true);
        const QVariant suppressedPayload =
            QVariantMap{{QStringLiteral("to"), QStringLiteral("x/y")}};
        (void)QMetaObject::invokeMethod(&port, "onLinkSessionEvent", Qt::DirectConnection,
                                        Q_ARG(QString, QStringLiteral("model_switched")),
                                        Q_ARG(QVariant, suppressedPayload));
        check(cap.types.isEmpty(), "forward.suppressed_in_mock_mode");
    }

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
