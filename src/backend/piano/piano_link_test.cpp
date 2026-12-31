// piano_link_test：PianoLink 进程装配层 headless 回归（docs/piano-host.md）。
// 纯控制台 QCoreApplication，绝不打开 GUI。自写最小 piano sidecar
//（script/piano-test-fixture.mjs，与 pi 桩无关）经真实管道驱动：
//   1. 懒启动 + 握手：attach 即装配（key/cwd 就位）→ ready 负载字段
//      （protocolVersion=3 / pianoDurableVersion / pianoProtocol）→ status=ready
//   2. models.list / conversations.list 自动刷新：三行模型（credential 投影 /
//      supportsOauth）、两行会话（key 降序源原样）
//   3. 频道装配闭环：channel.open 应答 → conversation->attach → 罐头 attach
//      应答 → 录制流送（streamingText 推进、busy 转 idle、三条转录条目）
//   4. send 到达夹具（stderr op=submit 判据）
//   5. shutdown → exited(0)：ready 翻 false、会话 markDetached（attached 翻 false）
//   6. 下一条请求重启进程：ready 再到、同 key 重发 channel.open → attach（stderr
//      第二次出现 op=attach key=…），会话同对象恢复附着
// 验证：ctest -R piano_link 或 ./build/piano_link_test（逐条 PASS/FAIL，退出码非 0 即失败）
#include <QCoreApplication>
#include <QDateTime>
#include <QEventLoop>
#include <QFile>
#include <QPointer>
#include <QTemporaryDir>
#include <QTimer>
#include <algorithm>
#include <cstdio>
#include <functional>

#include "PianoLink.h"
#include "plugins/shell/SidecarDeclarations.h"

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
    return QStringLiteral(STEER_SOURCE_DIR) + QStringLiteral("/script/piano-test-fixture.mjs");
}

steer::plugin::SidecarDeclaration fixtureDecl() {
    steer::plugin::SidecarDeclaration decl;
    decl.appId = QStringLiteral("piano");
    decl.binary = QStringLiteral("piano-test-fixture.mjs");
    decl.distDir = QStringLiteral("script");
    decl.envOverride = QStringLiteral("STEER_PIANO_FIXTURE");
    decl.protocolVersion = 3;
    decl.controlRoute = QStringLiteral("/process");
    decl.loginShellEnv = false;  // 快路径；探针编排归 sidecar_runtime_test
    decl.singleton = true;
    return decl;
}

QModelIndex rowOf(const QAbstractItemModel *model, int row) { return model->index(row, 0); }

}  // namespace

int main(int argc, char **argv) {
    QCoreApplication app(argc, argv);
    // 看门狗：任何相位挂死都不至于无限等
    QTimer::singleShot(120 * 1000, &app, [] {
        qWarning() << "piano_link_test: 看门狗到点，强制退出";
        QCoreApplication::exit(2);
    });

    qputenv("STEER_PI_NO_LOGIN_ENV", QByteArrayLiteral("1"));
    qputenv("STEER_PIANO_FIXTURE", fixturePath().toUtf8());
    // 夹具按 STEER_SOURCE_DIR 找录制素材（piano-harness/mock/chat.json）。
    qputenv("STEER_SOURCE_DIR", QByteArrayLiteral(STEER_SOURCE_DIR));
    qunsetenv("FIXTURE_FAIL_OPS");
    qunsetenv("FIXTURE_DROP_OPS");
    qunsetenv("FIXTURE_ABORT_DELAY_MS");

    QTemporaryDir fixtureLogDir;
    const QString fixtureLogPath = fixtureLogDir.filePath(QStringLiteral("fixture.log"));
    qputenv("FIXTURE_LOG_FILE", fixtureLogPath.toUtf8());
    const auto readFixtureLog = [&]() {
        QFile file(fixtureLogPath);
        if (!file.open(QIODevice::ReadOnly)) return QString();
        return QString::fromUtf8(file.readAll());
    };
    const auto clearFixtureLog = [&]() {
        QFile file(fixtureLogPath);
        if (file.open(QIODevice::WriteOnly | QIODevice::Truncate)) file.close();
    };

    const steer::plugin::SidecarDeclaration decl = fixtureDecl();
    steer::piano::PianoLink link(decl);

    // ---- 1. attach 装配 + 懒启动 + 握手字段 ----
    check(!link.ready() && link.status() == QLatin1String("idle"),
          QStringLiteral("构造即 idle 未就绪"));
    steer::piano::PianoConversation *conversation =
        link.attach(QStringLiteral("piano:test-1"), QStringLiteral("/tmp/piano-ws"));
    check(conversation != nullptr && conversation->key() == QLatin1String("piano:test-1") &&
              conversation->cwd() == QLatin1String("/tmp/piano-ws"),
          QStringLiteral("attach：会话对象立即创建，key/cwd 就位"));
    check(link.conversationForKey(QStringLiteral("piano:test-1")) == conversation,
          QStringLiteral("conversationForKey 按键返回同一对象"));
    const bool readyOk =
        waitUntil([&] { return link.ready() && link.status() == QLatin1String("ready"); });
    check(readyOk, QStringLiteral("懒启动 + 握手：ready 且 status=ready"));
    if (readyOk) {
        const QVariantMap hello = link.helloReply();
        check(hello.value(QLatin1String("protocolVersion")).toInt() == 3 &&
                  hello.value(QLatin1String("pianoDurableVersion")).toString() ==
                      QLatin1String("fixture") &&
                  hello.value(QLatin1String("pianoProtocol")).toInt() == 3,
              QStringLiteral("hello 负载：protocolVersion / pianoDurableVersion / pianoProtocol"));
        check(waitUntil([&] { return conversation->attached(); }, 5000),
              QStringLiteral("channel.open 应答后 conversation->attach"));
    }

    // ---- 2. 目录模型自动刷新 ----
    check(waitUntil([&] { return link.models()->count() == 3; }),
          QStringLiteral("models.list 自动刷新：两 provider 展平三行"));
    const QAbstractItemModel *models = link.models();
    using MRole = steer::piano::PianoModelModel::Role;
    const QModelIndex faux1 = rowOf(models, 0);
    check(faux1.data(static_cast<int>(MRole::ProviderRole)).toString() == QLatin1String("faux") &&
              faux1.data(static_cast<int>(MRole::ProviderNameRole)).toString() ==
                  QLatin1String("Faux Provider") &&
              faux1.data(static_cast<int>(MRole::ModelIdRole)).toString() ==
                  QLatin1String("faux-1") &&
              faux1.data(static_cast<int>(MRole::ModelNameRole)).toString() ==
                  QLatin1String("Faux One"),
          QStringLiteral("models 行 0：provider/name/modelId/modelName"));
    check(faux1.data(static_cast<int>(MRole::ContextWindowRole)).toInt() == 128000 &&
              faux1.data(static_cast<int>(MRole::MaxTokensRole)).toInt() == 8192 &&
              !faux1.data(static_cast<int>(MRole::ReasoningRole)).toBool() &&
              faux1.data(static_cast<int>(MRole::CredentialTypeRole)).toString() ==
                  QLatin1String("api_key") &&
              faux1.data(static_cast<int>(MRole::SupportsOauthRole)).toBool(),
          QStringLiteral("models 行 0：窗口/上限/reasoning/credential 投影"));
    const QModelIndex faux2 = rowOf(models, 1);
    check(faux2.data(static_cast<int>(MRole::ReasoningRole)).toBool(),
          QStringLiteral("models 行 1：reasoning=true"));

    // ---- 2b. 登录入口清单（login.providers）：未登录的内置 provider 也有入口 ----
    check(waitUntil([&] { return link.loginProviders().size() == 3; }),
          QStringLiteral("login.providers 自动刷新：两个目录 provider + 一个未登录内置 provider"));
    const auto hasAuth = [](const QVariant &authValue, const QString &method) {
        const QVariantList methods = authValue.toList();
        return std::any_of(methods.cbegin(), methods.cend(),
                           [&method](const QVariant &entry) { return entry.toString() == method; });
    };
    bool loginFauxCredentialed = false;
    bool loginOpenCodeGoListed = false;
    for (const QVariant &value : link.loginProviders()) {
        const QVariantMap provider = value.toMap();
        const QString id = provider.value(QStringLiteral("id")).toString();
        if (id == QLatin1String("faux")) {
            loginFauxCredentialed = provider.value(QStringLiteral("credential"))
                                        .toMap()
                                        .value(QStringLiteral("type"))
                                        .toString() == QLatin1String("api_key");
        } else if (id == QLatin1String("opencode-go")) {
            loginOpenCodeGoListed =
                !provider.contains(QStringLiteral("credential")) &&
                hasAuth(provider.value(QStringLiteral("auth")), QStringLiteral("api_key"));
        }
    }
    check(loginFauxCredentialed && loginOpenCodeGoListed,
          QStringLiteral(
              "loginProviders：有凭据者带 credential 投影 + 未登录内置 provider 无凭据但列出"));
    const QModelIndex keyonly = rowOf(models, 2);
    check(keyonly.data(static_cast<int>(MRole::CredentialTypeRole)).toString().isEmpty() &&
              !keyonly.data(static_cast<int>(MRole::SupportsOauthRole)).toBool(),
          QStringLiteral("models 行 2：无凭据 provider 的 credentialType 空、无 oauth"));

    check(waitUntil([&] { return link.conversations()->count() == 2; }),
          QStringLiteral("conversations.list 自动刷新：两行"));
    const QAbstractItemModel *conversations = link.conversations();
    using CRole = steer::piano::PianoConversationListModel::Role;
    const QModelIndex alpha = rowOf(conversations, 0);
    check(
        alpha.data(static_cast<int>(CRole::ConversationKeyRole)).toString() ==
                QLatin1String("piano:alpha") &&
            alpha.data(static_cast<int>(CRole::ConversationIdRole)).toString() ==
                QLatin1String("2") &&
            alpha.data(static_cast<int>(CRole::TitleRole)).toString() ==
                QStringLiteral("夹具会话甲") &&
            alpha.data(static_cast<int>(CRole::CwdRole)).toString() ==
                QLatin1String("/tmp/fixture-ws-a") &&
            !alpha.data(static_cast<int>(CRole::BusyRole)).toBool() &&
            alpha.data(static_cast<int>(CRole::ModelProviderRole)).toString() ==
                QLatin1String("faux") &&
            alpha.data(static_cast<int>(CRole::ModelIdRole)).toString() == QLatin1String("faux-1"),
        QStringLiteral("conversations 行 0：七角色就位"));
    check(rowOf(conversations, 1)
              .data(static_cast<int>(CRole::ConversationKeyRole))
              .toString()
              .isEmpty(),
          QStringLiteral("conversations 行 1：无键会话 key 为空"));
    check(link.conversationKeys().contains(QStringLiteral("piano:alpha")),
          QStringLiteral("conversationKeys：包含 conversations.list 已有会话键（铸新 id 避让）"));

    // ---- 3. 频道闭环：attach 应答 + 录制流送 ----
    bool busySeen = false;
    int streamingTicks = 0;
    QObject::connect(conversation, &steer::piano::PianoConversation::busyChanged, &app, [&] {
        if (conversation->busy()) busySeen = true;
    });
    QObject::connect(conversation, &steer::piano::PianoConversation::streamingTextChanged, &app,
                     [&] { ++streamingTicks; });
    check(waitUntil([&] { return conversation->busy(); }),
          QStringLiteral("录制流送：run 在场即 busy"));
    check(waitUntil([&] { return streamingTicks >= 1; }),
          QStringLiteral("录制流送：streamingText 有推进"));
    check(waitUntil([&] {
              return !conversation->busy() && !conversation->streaming() &&
                     conversation->entries()->count() == 3;
          }),
          QStringLiteral("录制流送：收尾 idle 且三条转录条目"));

    // ---- 4. send 到达夹具（submit 应答按 id 回到频道 = 传输双向往返）----
    bool submitFinished = false;
    QObject::connect(conversation, &steer::piano::PianoConversation::commandFinished, &app,
                     [&](const QString &op) {
                         if (op == QLatin1String("submit")) submitFinished = true;
                     });
    conversation->send(QStringLiteral("夹具探针"), {});
    check(waitUntil([&] { return submitFinished; }),
          QStringLiteral("send 到达夹具：submit 应答按 id 回到频道"));

    // ---- 5. shutdown → exited：ready 翻 false、会话脱离 ----
    link.shutdown();
    check(waitUntil([&] { return !link.ready(); }), QStringLiteral("shutdown：ready 翻 false"));
    check(waitUntil([&] { return !conversation->attached(); }),
          QStringLiteral("进程退出：会话 markDetached（attached 翻 false，视图保留）"));
    check(conversation->entries()->count() == 3, QStringLiteral("脱离后视图数据保留"));
    check(link.status() == QLatin1String("idle"),
          QStringLiteral("干净退出（exitCode=0）：status 回 idle"));

    // ---- 6. 下一条请求重启：重附着 ----
    link.refreshConversations();
    check(waitUntil([&] { return link.ready() && link.status() == QLatin1String("ready"); }),
          QStringLiteral("下一条请求：进程重启并握手"));
    check(waitUntil([&] { return conversation->attached(); }),
          QStringLiteral("重启恢复：ready 后重发 channel.open → attach"));
    check(link.conversationForKey(QStringLiteral("piano:test-1")) == conversation,
          QStringLiteral("重启后会话对象同键复用"));

    // ---- 7. /quit（attached）：abort{background:true} → channel.close → 槽释放 ----
    {
        qunsetenv("FIXTURE_FAIL_OPS");
        qunsetenv("FIXTURE_DROP_OPS");
        qputenv("FIXTURE_ABORT_DELAY_MS", "200");
        steer::piano::PianoLink quitLink(decl);
        steer::piano::PianoConversation *conv =
            quitLink.attach(QStringLiteral("piano:q1"), QStringLiteral("/tmp/q1"));
        check(waitUntil([&] { return quitLink.ready() && conv != nullptr && conv->attached(); }),
              QStringLiteral("quit(attached)：先附着"));
        QPointer<steer::piano::PianoConversation> guard(conv);
        clearFixtureLog();
        quitLink.quitConversation(QStringLiteral("piano:q1"));
        quitLink.quitConversation(QStringLiteral("piano:q1"));      // 重复 quit 幂等
        quitLink.quitConversation(QStringLiteral("piano:不存在"));  // 未知 key 幂等
        check(quitLink.conversationForKey(QStringLiteral("piano:q1")) == nullptr,
              QStringLiteral("quit：slot 立即移出活表（页签可先关）"));
        pump(60);
        check(!guard.isNull(), QStringLiteral("quit：abort ack 前旧会话对象仍存活（清理解耦）"));
        check(waitUntil([&] { return guard.isNull(); }, 4000),
              QStringLiteral("quit：abort ack → channel.close ack → 旧会话对象最终释放"));
        const QString log = readFixtureLog();
        const qsizetype abortIdx = log.indexOf(QStringLiteral("op=abort"));
        const qsizetype closeIdx = log.indexOf(QStringLiteral("channel.close"));
        check(log.contains(QStringLiteral("background=true")),
              QStringLiteral("quit：夹具收到 abort background=true"));
        check(abortIdx >= 0 && closeIdx > abortIdx,
              QStringLiteral("quit：先 abort ack 再 channel.close"));
        check(log.count(QStringLiteral("op=abort")) == 1,
              QStringLiteral("quit：重复调用不发第二次 abort"));
        quitLink.shutdown();
        pump(150);
        qunsetenv("FIXTURE_ABORT_DELAY_MS");
    }

    // ---- 8. /quit 后立即重开同会话：新槽排队到旧槽 finalize，再 open/attach ----
    {
        qunsetenv("FIXTURE_FAIL_OPS");
        qunsetenv("FIXTURE_DROP_OPS");
        qputenv("FIXTURE_ABORT_DELAY_MS", "400");
        steer::piano::PianoLink reopenLink(decl);
        steer::piano::PianoConversation *oldConv = reopenLink.attach(
            QStringLiteral("piano:q2"), QStringLiteral("/tmp/q2"), QStringLiteral("2"));
        check(waitUntil(
                  [&] { return reopenLink.ready() && oldConv != nullptr && oldConv->attached(); }),
              QStringLiteral("quit 重开：旧槽先附着"));
        QPointer<steer::piano::PianoConversation> oldGuard(oldConv);
        clearFixtureLog();
        reopenLink.quitConversation(QStringLiteral("piano:q2"));
        steer::piano::PianoConversation *newConv = reopenLink.attach(
            QStringLiteral("piano:q2"), QStringLiteral("/tmp/q2"), QStringLiteral("2"));
        check(newConv != nullptr && newConv != oldConv,
              QStringLiteral("quit 重开：立即返回新会话对象（不是旧槽对象）"));
        check(reopenLink.conversationForKey(QStringLiteral("piano:q2")) == newConv,
              QStringLiteral("quit 重开：同 key 指向新槽"));
        check(!newConv->attached(), QStringLiteral("quit 重开：旧槽 finalize 前新槽挂起不 attach"));
        check(waitUntil([&] { return oldGuard.isNull(); }, 5000),
              QStringLiteral("quit 重开：旧槽 finalize 完成"));
        check(waitUntil([&] { return newConv->attached(); }, 5000),
              QStringLiteral("quit 重开：旧槽 finalize 后新槽 open/attach 成功"));
        const QString log = readFixtureLog();
        const qsizetype abortIdx = log.indexOf(QStringLiteral("op=abort"));
        const qsizetype closeIdx = log.indexOf(QStringLiteral("channel.close"));
        const qsizetype openIdx = log.indexOf(QStringLiteral("channel.open"));
        const qsizetype attachIdx = log.indexOf(QStringLiteral("op=attach"));
        check(abortIdx >= 0 && closeIdx > abortIdx && openIdx > closeIdx && attachIdx > openIdx,
              QStringLiteral("quit 重开：顺序 abort → channel.close → channel.open → attach"));
        reopenLink.shutdown();
        pump(150);
        qunsetenv("FIXTURE_ABORT_DELAY_MS");
    }

    // ---- 9. /quit abort 失败：统一 finalize（不挂死）----
    {
        qunsetenv("FIXTURE_ABORT_DELAY_MS");
        qunsetenv("FIXTURE_DROP_OPS");
        qputenv("FIXTURE_FAIL_OPS", "abort");
        steer::piano::PianoLink failLink(decl);
        steer::piano::PianoConversation *conv =
            failLink.attach(QStringLiteral("piano:q3"), QStringLiteral("/tmp/q3"));
        check(waitUntil([&] { return failLink.ready() && conv != nullptr && conv->attached(); }),
              QStringLiteral("quit abort 失败：先附着"));
        QPointer<steer::piano::PianoConversation> guard(conv);
        clearFixtureLog();
        failLink.quitConversation(QStringLiteral("piano:q3"));
        check(waitUntil([&] { return guard.isNull(); }, 4000),
              QStringLiteral("quit abort 失败：仍完成收尾释放旧会话"));
        check(failLink.conversationForKey(QStringLiteral("piano:q3")) == nullptr,
              QStringLiteral("quit abort 失败：槽已摘除"));
        const QString log = readFixtureLog();
        check(log.contains(QStringLiteral("op=abort")) &&
                  log.contains(QStringLiteral("background=true")) &&
                  log.contains(QStringLiteral("channel.close")),
              QStringLiteral("quit abort 失败：仍发 background abort 并关频道"));
        failLink.shutdown();
        pump(150);
        qunsetenv("FIXTURE_FAIL_OPS");
    }

    // ---- 10. /quit 在 idle（无进程）：直接本地收尾，不发 abort/channel.close ----
    {
        qunsetenv("FIXTURE_FAIL_OPS");
        qunsetenv("FIXTURE_ABORT_DELAY_MS");
        qunsetenv("FIXTURE_DROP_OPS");
        steer::piano::PianoLink idleLink(decl);
        steer::piano::PianoConversation *conv =
            idleLink.attach(QStringLiteral("piano:q4"), QStringLiteral("/tmp/q4"));
        check(waitUntil([&] { return idleLink.ready() && conv != nullptr && conv->attached(); }),
              QStringLiteral("quit idle：先附着"));
        QPointer<steer::piano::PianoConversation> guard(conv);
        idleLink.shutdown();
        check(waitUntil(
                  [&] { return !idleLink.ready() && idleLink.status() == QLatin1String("idle"); },
                  5000),
              QStringLiteral("quit idle：先 shutdown 到 idle"));
        clearFixtureLog();
        idleLink.quitConversation(QStringLiteral("piano:q4"));
        check(idleLink.conversationForKey(QStringLiteral("piano:q4")) == nullptr,
              QStringLiteral("quit idle：slot 立即移出"));
        check(waitUntil([&] { return guard.isNull(); }, 2000),
              QStringLiteral("quit idle：直接本地收尾释放会话"));
        const QString log = readFixtureLog();
        check(!log.contains(QStringLiteral("op=abort")) &&
                  !log.contains(QStringLiteral("channel.close")),
              QStringLiteral("quit idle：无进程时不发 abort/channel.close"));
    }

    // ---- 11. /quit 启动中（attach 尚未完成）：直接收尾不挂死 ----
    {
        qunsetenv("FIXTURE_FAIL_OPS");
        qunsetenv("FIXTURE_ABORT_DELAY_MS");
        qunsetenv("FIXTURE_DROP_OPS");
        steer::piano::PianoLink startLink(decl);
        steer::piano::PianoConversation *conv =
            startLink.attach(QStringLiteral("piano:q5"), QStringLiteral("/tmp/q5"));
        QPointer<steer::piano::PianoConversation> guard(conv);
        startLink.quitConversation(QStringLiteral("piano:q5"));
        check(startLink.conversationForKey(QStringLiteral("piano:q5")) == nullptr,
              QStringLiteral("quit 启动中：slot 立即移出"));
        check(waitUntil([&] { return guard.isNull(); }, 4000),
              QStringLiteral("quit 启动中：直接收尾释放会话"));
        startLink.shutdown();
        pump(200);
    }

    // ---- 12. /quit 超时：abort 无应答，5s 后强制收尾（仅清本地槽，不删历史）----
    {
        qunsetenv("FIXTURE_FAIL_OPS");
        qunsetenv("FIXTURE_ABORT_DELAY_MS");
        qputenv("FIXTURE_DROP_OPS", "abort");
        steer::piano::PianoLink timeoutLink(decl);
        steer::piano::PianoConversation *conv =
            timeoutLink.attach(QStringLiteral("piano:q6"), QStringLiteral("/tmp/q6"));
        check(waitUntil([&] { return timeoutLink.ready() && conv != nullptr && conv->attached(); }),
              QStringLiteral("quit 超时：先附着"));
        QPointer<steer::piano::PianoConversation> guard(conv);
        clearFixtureLog();
        const qint64 started = QDateTime::currentMSecsSinceEpoch();
        timeoutLink.quitConversation(QStringLiteral("piano:q6"));
        const bool released = waitUntil([&] { return guard.isNull(); }, 9000);
        const qint64 elapsed = QDateTime::currentMSecsSinceEpoch() - started;
        check(released, QStringLiteral("quit 超时：5s 后强制收尾释放会话"));
        check(elapsed >= 4500, QStringLiteral("quit 超时：确有有界等待（未过早放弃）"));
        const QString log = readFixtureLog();
        check(log.contains(QStringLiteral("op=abort")) &&
                  log.contains(QStringLiteral("background=true")),
              QStringLiteral("quit 超时：先发过 background abort"));
        timeoutLink.shutdown();
        pump(150);
        qunsetenv("FIXTURE_DROP_OPS");
    }

    qDebug().noquote() << (s_failures == 0 ? "PIANO_LINK_TEST OK" : "PIANO_LINK_TEST FAILED");
    return s_failures == 0 ? 0 : 1;
}
