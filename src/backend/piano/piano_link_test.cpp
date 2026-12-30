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
#include <QEventLoop>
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
        check(conversation->attached(), QStringLiteral("channel.open 应答后 conversation->attach"));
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

    qDebug().noquote() << (s_failures == 0 ? "PIANO_LINK_TEST OK" : "PIANO_LINK_TEST FAILED");
    return s_failures == 0 ? 0 : 1;
}
