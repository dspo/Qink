#include "ThinkingPort.h"

#include <QCoreApplication>
#include <QDateTime>
#include <QJSValue>
#include <QJsonDocument>
#include <QMetaObject>
#include <QQmlEngine>
#include <QStringList>
#include <QTimer>
#include <QVariantMap>

#include "MockAgent.h"
#include "boundary/qt_ownership.h"

namespace {

QString nowId(const QString &prefix) {
    return prefix + QString::number(QDateTime::currentMSecsSinceEpoch());
}

QString translated(const char *text) { return QCoreApplication::translate("ThinkingPort", text); }

// input：输入模态（OpenCode 目录 modalities.input 同形；空 = 缺省，QML 侧视为纯文本）
QVariantMap modelItem(const char *provider, const char *providerName, const char *id,
                      const char *name, double contextWindow, bool reasoning, bool hasKey,
                      bool current, const QStringList &input = {}) {
    QVariantMap item{{QStringLiteral("provider"), QString::fromUtf8(provider)},
                     {QStringLiteral("providerName"), QString::fromUtf8(providerName)},
                     {QStringLiteral("id"), QString::fromUtf8(id)},
                     {QStringLiteral("name"), QString::fromUtf8(name)},
                     {QStringLiteral("contextWindow"), contextWindow},
                     {QStringLiteral("reasoning"), reasoning},
                     {QStringLiteral("hasKey"), hasKey},
                     {QStringLiteral("current"), current}};
    if (!input.isEmpty()) item.insert(QStringLiteral("input"), input);
    return item;
}

QString isoAfterSecs(const QDateTime &base, qint64 secs) {
    return base.addSecs(secs).toString(Qt::ISODate);
}

QString quotesJsonOf(const QVariant &quotes) {
    if (quotes.isValid() && !quotes.isNull()) {
        const QJsonDocument doc = QJsonDocument::fromVariant(quotes);
        if (doc.isArray() || doc.isObject())
            return QString::fromUtf8(doc.toJson(QJsonDocument::Compact).trimmed());
    }
    return QStringLiteral("[]");
}

}  // namespace

QObject *ThinkingPort::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<ThinkingPort>();
}

ThinkingPort::ThinkingPort(QObject *parent) : ThinkingSession(parent) {
    m_pump = steer::boundary::qt::createQt<QTimer>(this);
    m_pump->setInterval(16);
    connect(m_pump, &QTimer::timeout, this, &ThinkingPort::pumpTick);

    m_flushTimer = steer::boundary::qt::createQt<QTimer>(this);
    m_flushTimer->setInterval(40);
    connect(m_flushTimer, &QTimer::timeout, this, &ThinkingPort::flushPending);

    m_snapTimer = steer::boundary::qt::createQt<QTimer>(this);
    m_snapTimer->setSingleShot(true);
    m_snapTimer->setInterval(60);
    connect(m_snapTimer, &QTimer::timeout, this, [this]() {
        MockAgent agent;
        emit snapshotReady(m_session, agent.entries(m_scenario));
    });

    m_loginTimer = steer::boundary::qt::createQt<QTimer>(this);
    m_loginTimer->setSingleShot(true);
    m_loginTimer->setInterval(600);
    connect(m_loginTimer, &QTimer::timeout, this, [this]() {
        const QString provider = m_loginProvider;
        m_loginProvider.clear();
        if (provider.isEmpty()) return;
        emit event(QStringLiteral("login"),
                   QVariantMap{{QStringLiteral("state"), QStringLiteral("success")},
                               {QStringLiteral("provider"), provider},
                               {QStringLiteral("email"), QStringLiteral("dev@example.com")},
                               {QStringLiteral("orgName"), QStringLiteral("Example Org")}});
    });
}

bool ThinkingPort::mockMode() const { return m_mockMode; }

QString ThinkingPort::sessionId() const { return m_session; }

QString ThinkingPort::approvalMode() const { return m_approvalMode; }
QString ThinkingPort::accessMode() const { return m_accessMode; }
QString ThinkingPort::effort() const { return m_effort; }

// 三档运维真源在 mock 会话上是本地镜像（只校验档位、同值不动）：Composer 徽标 /
// 选择钮经端点属性回读即时联动；real 模式 sheet 经 ThinkingLink 端点读真源。
void ThinkingPort::setAccessMode(const QString &mode) {
    if (!m_mockMode) {
        invokeLinkOne("setAccessMode", mode);
        return;
    }
    if ((mode != QLatin1String("full") && mode != QLatin1String("sandbox")) || mode == m_accessMode)
        return;
    m_accessMode = mode;
    emit accessModeChanged();
}

void ThinkingPort::setEffort(const QString &level) {
    if (!m_mockMode) {
        invokeLinkOne("setEffort", level);
        return;
    }
    static const QStringList kLevels = {QStringLiteral("off"), QStringLiteral("low"),
                                        QStringLiteral("medium"), QStringLiteral("high"),
                                        QStringLiteral("max")};
    if (!kLevels.contains(level) || level == m_effort) return;
    m_effort = level;
    emit effortChanged();
}

void ThinkingPort::setMockMode(bool mode) {
    if (m_mockMode == mode) return;
    m_mockMode = mode;
    emit mockModeChanged();
    if (!mode) (void)linkObject();
}

void ThinkingPort::setSession(const QString &session) {
    if (m_session == session) return;
    m_session = session;
    emit sessionIdChanged();
}

QObject *ThinkingPort::linkObject() {
    if (m_link) return m_link.data();
    QQmlEngine *engine = qmlEngine(this);
    if (!engine) return nullptr;
    const QJSValue value = engine->singletonInstance<QJSValue>(QStringLiteral("Steer"),
                                                               QStringLiteral("ThinkingLink"));
    QObject *obj = value.toQObject();
    if (!obj) return nullptr;
    m_link = obj;
    connect(obj, SIGNAL(sessionEvent(QString, QVariant)), this,
            SLOT(onLinkSessionEvent(QString, QVariant)));
    connect(obj, SIGNAL(snapshotReady(QString, QVariant)), this,
            SLOT(onLinkSnapshotReady(QString, QVariant)));
    connect(obj, SIGNAL(stateChanged(bool, bool, bool)), this,
            SLOT(onLinkStateChanged(bool, bool, bool)));
    connect(obj, SIGNAL(commandsReady(QVariantList)), this,
            SLOT(onLinkCommandsReady(QVariantList)));
    connect(obj, SIGNAL(filesReady(QString, QVariantList)), this,
            SLOT(onLinkFilesReady(QString, QVariantList)));
    return obj;
}

void ThinkingPort::invokeLink(const char *method, const QString &a0, const QString &a1) {
    QObject *link = linkObject();
    if (!link) return;
    QMetaObject::invokeMethod(link, method, Q_ARG(QString, a0), Q_ARG(QString, a1));
}

void ThinkingPort::invokeLinkOne(const char *method, const QString &a0) {
    QObject *link = linkObject();
    if (!link) return;
    QMetaObject::invokeMethod(link, method, Q_ARG(QString, a0));
}

void ThinkingPort::invokeLinkNoArg(const char *method) {
    QObject *link = linkObject();
    if (!link) return;
    QMetaObject::invokeMethod(link, method);
}

void ThinkingPort::onLinkSessionEvent(const QString &type, const QVariant &payload) {
    if (!m_mockMode) emit event(type, payload);
}
void ThinkingPort::onLinkSnapshotReady(const QString &sessionId, const QVariant &entries) {
    if (!m_mockMode) emit snapshotReady(sessionId, entries);
}
void ThinkingPort::onLinkStateChanged(bool busy, bool unread, bool failed) {
    if (!m_mockMode) emit stateChanged(busy, unread, failed);
}
void ThinkingPort::onLinkCommandsReady(const QVariantList &list) {
    if (!m_mockMode) emit commandsReady(list);
}
void ThinkingPort::onLinkFilesReady(const QString &query, const QVariantList &list) {
    if (!m_mockMode) emit filesReady(query, list);
}

// sheet 接线入口：mock 返回自身（单会话语境）；real 委派 ThinkingLink.attach 拿该
// 会话的专属端点（按名调用而非直接链接：thinking_port_test 不链 ThinkingLink）。
ThinkingSession *ThinkingPort::attach(const QString &sessionId, const QString &workspaceRoot) {
    if (m_mockMode) {
        // mock 时间线起播延后一轮事件循环：sheet 在 begin() 里赋值 root.session 后
        // Connections.target 才重估（Qt6 惰性求值），同步 open 的 busy=true /
        // context_usage 会在绑定落定前丢失。close() 推进代际，起播前已关则不起播。
        const quint64 gen = ++m_attachGen;
        QMetaObject::invokeMethod(
            this,
            [this, gen, sessionId, workspaceRoot] {
                if (gen == m_attachGen) open(sessionId, workspaceRoot);
            },
            Qt::QueuedConnection);
        return this;
    }
    QObject *link = linkObject();
    if (!link) return nullptr;
    ThinkingSession *endpoint = nullptr;
    QMetaObject::invokeMethod(link, "attach", Q_RETURN_ARG(ThinkingSession *, endpoint),
                              Q_ARG(QString, sessionId), Q_ARG(QString, workspaceRoot));
    return endpoint;
}

void ThinkingPort::open(const QString &sessionId, const QString &workspaceRoot) {
    if (!m_mockMode) {
        invokeLink("open", sessionId, workspaceRoot);
        return;
    }
    close();
    setSession(sessionId.isNull() ? QString() : sessionId);
    emit event(QStringLiteral("context_usage"),
               QVariantMap{{QStringLiteral("used"), 42000},
                           {QStringLiteral("window"), 200000},
                           {QStringLiteral("model"), QStringLiteral("glm-5.2")}});
    m_scenario = QStringLiteral("tour");
    // P3-H：wave3h 为验收新场景（mock 时间线细节，契约 API 不变）
    static const QStringList kNames = {QStringLiteral("tour"), QStringLiteral("stream"),
                                       QStringLiteral("stress"), QStringLiteral("long"),
                                       QStringLiteral("wave3h")};
    for (const QString &name : kNames) {
        if (m_session.contains(name)) {
            m_scenario = name;
            break;
        }
    }
    m_snapshotMode = m_session.contains(QStringLiteral("snapshot"));
    if (m_snapshotMode) {
        m_snapTimer->start();
        return;
    }
    m_t0 = QDateTime::currentMSecsSinceEpoch();
    MockAgent agent;
    m_tl = agent.timeline(m_scenario);
    m_tlIdx = 0;
    setBusy(true);
    startPump();
}

void ThinkingPort::sendUser(const QVariant &text, const QVariant &quotes) {
    const QString textValue = text.toString();
    if (!m_mockMode) {
        QObject *link = linkObject();
        if (!link) return;
        QMetaObject::invokeMethod(link, "sendUser", Q_ARG(QString, textValue),
                                  Q_ARG(QVariant, quotes));
        return;
    }
    if (textValue.trimmed() == QLatin1String("/login")) {
        requestLogin();
        return;
    }
    const QString quotesJson = quotesJsonOf(quotes);
    emit event(QStringLiteral("user"),
               QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("u"))},
                           {QStringLiteral("text"), textValue},
                           {QStringLiteral("quotesJson"), quotesJson}});
    if (m_busy) {
        emit event(
            QStringLiteral("note"),
            QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("nq"))},
                        {QStringLiteral("severity"), QStringLiteral("info")},
                        {QStringLiteral("text"),
                         translated("运行中的消息已按 pi 语义排入 follow-up 队列（mock）")}});
        return;
    }
    setBusy(true);
    m_t0 = QDateTime::currentMSecsSinceEpoch();
    MockAgent agent;
    m_tl = agent.replyTurn(textValue);
    m_tlIdx = 0;
    startPump();
}

void ThinkingPort::sendUserWithImages(const QVariant &text, const QVariant &quotes,
                                      const QVariant &images) {
    const QString textValue = text.toString();
    if (!m_mockMode) {
        QObject *link = linkObject();
        if (!link) return;
        QMetaObject::invokeMethod(link, "sendUserWithImages", Q_ARG(QString, textValue),
                                  Q_ARG(QVariant, quotes), Q_ARG(QVariant, images));
        return;
    }
    // mock：与无图版同时间线，user 事件多携 images（归一化后 base64 原样回显，
    // TranscriptStore 引用化后行快照 imagesJson 可供段二 QML 消费）。
    if (textValue.trimmed() == QLatin1String("/login")) {
        requestLogin();
        return;
    }
    emit event(QStringLiteral("user"),
               QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("u"))},
                           {QStringLiteral("text"), textValue},
                           {QStringLiteral("quotesJson"), quotesJsonOf(quotes)},
                           {QStringLiteral("images"), images.toList()}});
    if (m_busy) {
        emit event(
            QStringLiteral("note"),
            QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("nq"))},
                        {QStringLiteral("severity"), QStringLiteral("info")},
                        {QStringLiteral("text"),
                         translated("运行中的消息已按 pi 语义排入 follow-up 队列（mock）")}});
        return;
    }
    setBusy(true);
    m_t0 = QDateTime::currentMSecsSinceEpoch();
    MockAgent agent;
    m_tl = agent.replyTurn(textValue);
    m_tlIdx = 0;
    startPump();
}

void ThinkingPort::steer(const QString &text) {
    if (!m_mockMode) {
        invokeLinkOne("steer", text);
        return;
    }
    emit event(
        QStringLiteral("note"),
        QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("ns"))},
                    {QStringLiteral("severity"), QStringLiteral("info")},
                    {QStringLiteral("text"),
                     translated("steering 已入队，工具批落盘后注入（mock）：%1").arg(text)}});
}

void ThinkingPort::followUp(const QString &text) {
    if (!m_mockMode) {
        invokeLinkOne("followUp", text);
        return;
    }
    emit event(QStringLiteral("note"),
               QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("nf"))},
                           {QStringLiteral("severity"), QStringLiteral("info")},
                           {QStringLiteral("text"),
                            translated("follow-up 已入队，本轮结束后执行（mock）：%1").arg(text)}});
}

void ThinkingPort::abort(const QString &reason) {
    if (!m_mockMode) {
        invokeLinkOne("abort", reason);
        return;
    }
    stopPump();
    m_snapTimer->stop();
    dropPending();
    const QString effective = reason.isEmpty() ? QStringLiteral("user") : reason;
    emit event(
        QStringLiteral("note"),
        QVariantMap{{QStringLiteral("id"), nowId(QStringLiteral("na"))},
                    {QStringLiteral("severity"), QStringLiteral("warn")},
                    {QStringLiteral("text"), translated("已中断（reason: %1）").arg(effective)}});
    m_failed = reason == QLatin1String("error");
    setBusy(false);
}

void ThinkingPort::approve(const QString &id, const QString &decision) {
    if (!m_mockMode) {
        invokeLink("approve", id, decision);
        return;
    }
    // P3a 前无审批通道：围栏内自动放行（保留调用面，由 UI 徽标明示）。
}

void ThinkingPort::requestCommands() {
    if (!m_mockMode) {
        invokeLinkNoArg("requestCommands");
        return;
    }
    emit commandsReady(QVariantList{
        QVariantMap{{QStringLiteral("name"), QStringLiteral("model")},
                    {QStringLiteral("detail"), translated("切换模型")},
                    {QStringLiteral("args"), QString()}},
        QVariantMap{{QStringLiteral("name"), QStringLiteral("thinking")},
                    {QStringLiteral("detail"), translated("切换思考档位")},
                    {QStringLiteral("args"), QString()}},
        QVariantMap{{QStringLiteral("name"), QStringLiteral("compact")},
                    {QStringLiteral("detail"), translated("压缩上下文")},
                    {QStringLiteral("args"), QString()}},
        QVariantMap{{QStringLiteral("name"), QStringLiteral("rename")},
                    {QStringLiteral("detail"), translated("重命名会话")},
                    {QStringLiteral("args"), QStringLiteral("<name>")}},
    });
}

void ThinkingPort::requestFiles(const QString &query) {
    if (!m_mockMode) {
        QObject *link = linkObject();
        if (!link) return;
        QMetaObject::invokeMethod(link, "requestFiles", Q_ARG(QString, query));
        return;
    }
    static const QVariantList kAll = {
        QVariantMap{{QStringLiteral("path"), QStringLiteral("src/backend/ThinkingLink.h")},
                    {QStringLiteral("kind"), QStringLiteral("file")}},
        QVariantMap{{QStringLiteral("path"), QStringLiteral("src/backend/ThinkingLink.cpp")},
                    {QStringLiteral("kind"), QStringLiteral("file")}},
        QVariantMap{{QStringLiteral("path"), QStringLiteral("Steer/thinking/ThinkingSheet.qml")},
                    {QStringLiteral("kind"), QStringLiteral("file")}},
        QVariantMap{{QStringLiteral("path"), QStringLiteral("Steer/thinking")},
                    {QStringLiteral("kind"), QStringLiteral("dir")}},
        QVariantMap{{QStringLiteral("path"), QStringLiteral("docs/pi-harness-protocol.md")},
                    {QStringLiteral("kind"), QStringLiteral("file")}},
    };
    const QString q = query.toLower();
    QVariantList out;
    for (const QVariant &row : kAll) {
        if (q.isEmpty() ||
            row.toMap().value(QStringLiteral("path")).toString().toLower().contains(q))
            out.append(row);
    }
    emit filesReady(query, out);
}

void ThinkingPort::close() {
    if (!m_mockMode) {
        invokeLinkNoArg("close");
        return;
    }
    ++m_attachGen;  // 未起播的 attach 作废
    stopPump();
    m_snapTimer->stop();
    m_loginTimer->stop();
    m_loginProvider.clear();
    dropPending();
    m_tl.clear();
    m_tlIdx = 0;
    setSession(QString());
    m_scenario = QStringLiteral("tour");
    m_snapshotMode = false;
    m_failed = false;
    setBusy(false);
}

void ThinkingPort::forceClose() {
    if (!m_mockMode) {
        invokeLinkNoArg("forceClose");
        return;
    }
    close();
}

void ThinkingPort::setApprovalMode(const QString &mode) {
    if (!m_mockMode) {
        invokeLinkOne("setApprovalMode", mode);
        return;
    }
    if ((mode != QLatin1String("ask") && mode != QLatin1String("sandbox")) ||
        mode == m_approvalMode)
        return;
    m_approvalMode = mode;
    emit approvalModeChanged();
}

// ---- real 模式委派遗留目标的运维面（mock 期无语义：队列/行级动作由 sheet 本地镜像）----

void ThinkingPort::sendWithMode(const QString &text, const QString &mode, const QVariant &quotes) {
    if (!m_mockMode) {
        if (QObject *link = linkObject())
            QMetaObject::invokeMethod(link, "sendWithMode", Q_ARG(QString, text),
                                      Q_ARG(QString, mode), Q_ARG(QVariant, quotes));
        return;
    }
    // mock 分解（契约面语义）：steer → steer；queue → followUp；interrupt = abort +
    // sendUser（mock 时间线按新 turn 应答）。sheet 的 queue 面板镜像由 sheet 自持。
    if (text.trimmed() == QLatin1String("/login")) {
        requestLogin();
        return;
    }
    if (mode == QLatin1String("steer")) {
        steer(text);
    } else if (mode == QLatin1String("interrupt")) {
        abort(QStringLiteral("interrupt"));
        sendUser(text, quotes);
    } else {
        followUp(text);
    }
}

void ThinkingPort::notifyShown(bool shown) {
    if (!m_mockMode && linkObject())
        QMetaObject::invokeMethod(linkObject(), "notifyShown", Q_ARG(bool, shown));
}

void ThinkingPort::requestQueue() {
    if (!m_mockMode) invokeLinkNoArg("requestQueue");
}

void ThinkingPort::queueRemove(const QString &id) {
    if (!m_mockMode) invokeLinkOne("queueRemove", id);
}

void ThinkingPort::queueSetMode(const QString &id, const QString &mode) {
    if (!m_mockMode) invokeLink("queueSetMode", id, mode);
}

void ThinkingPort::queueReorder(const QString &id, const QString &beforeId) {
    if (!m_mockMode) invokeLink("queueReorder", id, beforeId);
}

void ThinkingPort::queueClear() {
    if (!m_mockMode) invokeLinkNoArg("queueClear");
}

void ThinkingPort::queueSendNow(const QString &id) {
    if (!m_mockMode) invokeLinkOne("queueSendNow", id);
}

void ThinkingPort::editUserRow(const QString &rowId, const QString &newText) {
    if (!m_mockMode) invokeLink("editUserRow", rowId, newText);
}

void ThinkingPort::retryTurn(const QString &turnId) {
    if (!m_mockMode) invokeLinkOne("retryTurn", turnId);
}

void ThinkingPort::forkFromRow(const QString &fromRowId) {
    if (!m_mockMode) invokeLinkOne("forkFromRow", fromRowId);
}

void ThinkingPort::rewindFiles(const QString &turnId, const QVariant &paths) {
    if (m_mockMode || !linkObject()) return;
    QMetaObject::invokeMethod(linkObject(), "rewindFiles", Q_ARG(QString, turnId),
                              Q_ARG(QVariant, paths));
}

void ThinkingPort::setModel(const QString &provider, const QString &modelId) {
    if (!m_mockMode) invokeLink("setModel", provider, modelId);
}

void ThinkingPort::requestModelsFor(const QString &source) {
    if (!m_mockMode) {
        invokeLinkOne("requestModelsFor", source);
        return;
    }
    const QString src = source.trimmed().isEmpty() ? QStringLiteral("thinking") : source.trimmed();
    if (src == QLatin1String("pi")) {
        emit event(QStringLiteral("models"),
                   QVariantMap{
                       {QStringLiteral("source"), QStringLiteral("pi")},
                       {QStringLiteral("ok"), true},
                       {QStringLiteral("items"),
                        QVariantList{
                            modelItem("bailian", "Bailian", "glm-5.4", "GLM-5.4", 128000, false,
                                      true, false),
                            modelItem("anthropic", "Anthropic", "claude-fable-5", "Claude Fable 5",
                                      200000, true, true, false,
                                      {QStringLiteral("text"), QStringLiteral("image")}),
                            modelItem("openai", "OpenAI", "gpt-5.4", "GPT-5.4", 128000, true, false,
                                      false, {QStringLiteral("text")}),
                        }},
                   });
        return;
    }
    if (src == QLatin1String("thinking")) {
        emit event(QStringLiteral("models"),
                   QVariantMap{
                       {QStringLiteral("source"), QStringLiteral("thinking")},
                       {QStringLiteral("ok"), true},
                       {QStringLiteral("items"),
                        QVariantList{
                            modelItem("opencode-go", "OpenCode Go", "glm-5.2", "GLM-5.2", 200000,
                                      true, true, true),
                            modelItem("opencode-go", "OpenCode Go", "kimi-k3", "Kimi K3", 256000,
                                      true, true, false),
                            modelItem("opencode", "OpenCode Zen", "claude-sonnet-4",
                                      "Claude Sonnet 4", 200000, true, true, false,
                                      {QStringLiteral("text"), QStringLiteral("image")}),
                        }},
                   });
        return;
    }
    emit event(QStringLiteral("models"),
               QVariantMap{{QStringLiteral("source"), src},
                           {QStringLiteral("ok"), false},
                           {QStringLiteral("items"), QVariantList{}},
                           {QStringLiteral("error"), QStringLiteral("unknown_source")}});
}

void ThinkingPort::copyToClipboard(const QString &text) {
    // real 模式委派 ThinkingLink；mock 模式无宿主剪贴板面，no-op（UI 短态自持）。
    if (!m_mockMode) invokeLinkOne("copyToClipboard", text);
}

void ThinkingPort::requestLogin() {
    if (!m_mockMode) {
        invokeLinkNoArg("requestLogin");
        return;
    }
    m_loginTimer->stop();
    m_loginProvider.clear();
    emit event(QStringLiteral("login"),
               QVariantMap{
                   {QStringLiteral("state"), QStringLiteral("form")},
                   {QStringLiteral("providers"),
                    QVariantList{
                        QVariantMap{{QStringLiteral("id"), QStringLiteral("opencode-go")},
                                    {QStringLiteral("label"), QStringLiteral("OpenCode Go")},
                                    {QStringLiteral("authed"), false}},
                        QVariantMap{{QStringLiteral("id"), QStringLiteral("opencode")},
                                    {QStringLiteral("label"), QStringLiteral("OpenCode Zen")},
                                    {QStringLiteral("authed"), false}},
                    }},
               });
}

void ThinkingPort::loginSelect(const QString &provider) {
    if (!m_mockMode) {
        invokeLinkOne("loginSelect", provider);
        return;
    }
    const QString selected =
        provider.trimmed().isEmpty() ? QStringLiteral("opencode-go") : provider;
    m_loginProvider = selected;
    m_loginTimer->start();
    emit event(QStringLiteral("login"),
               QVariantMap{
                   {QStringLiteral("state"), QStringLiteral("code")},
                   {QStringLiteral("provider"), selected},
                   {QStringLiteral("userCode"), QStringLiteral("ABCD-1234")},
                   {QStringLiteral("verificationUri"),
                    QStringLiteral("https://console.opencode.ai/device")},
                   {QStringLiteral("expiresAt"), QDateTime::currentMSecsSinceEpoch() + 300000},
               });
}

void ThinkingPort::loginCancel() {
    if (!m_mockMode) {
        invokeLinkNoArg("loginCancel");
        return;
    }
    const QString provider =
        m_loginProvider.isEmpty() ? QStringLiteral("opencode-go") : m_loginProvider;
    m_loginTimer->stop();
    m_loginProvider.clear();
    emit event(QStringLiteral("login"),
               QVariantMap{{QStringLiteral("state"), QStringLiteral("cancelled")},
                           {QStringLiteral("provider"), provider}});
}

void ThinkingPort::loginApiKey(const QString &provider, const QString &key) {
    if (!m_mockMode) {
        invokeLink("loginApiKey", provider, key);
        return;
    }
    m_loginTimer->stop();
    m_loginProvider.clear();
    if (key.trimmed().isEmpty()) {
        emit event(QStringLiteral("login"),
                   QVariantMap{{QStringLiteral("state"), QStringLiteral("error")},
                               {QStringLiteral("provider"), provider},
                               {QStringLiteral("error"), QStringLiteral("empty_key")}});
        return;
    }
    emit event(QStringLiteral("login"),
               QVariantMap{{QStringLiteral("state"), QStringLiteral("success")},
                           {QStringLiteral("provider"), provider}});
}

void ThinkingPort::requestUsage() {
    if (!m_mockMode) {
        invokeLinkNoArg("requestUsage");
        return;
    }
    const QDateTime now = QDateTime::currentDateTimeUtc();
    emit event(
        QStringLiteral("opencode_usage"),
        QVariantMap{
            {QStringLiteral("ok"), true},
            {QStringLiteral("usage"),
             QVariantMap{
                 {QStringLiteral("rolling"),
                  QVariantMap{{QStringLiteral("status"), QStringLiteral("ok")},
                              {QStringLiteral("percent"), 30},
                              {QStringLiteral("resetsAt"), isoAfterSecs(now, 2LL * 3600)}}},
                 {QStringLiteral("weekly"),
                  QVariantMap{{QStringLiteral("status"), QStringLiteral("ok")},
                              {QStringLiteral("percent"), 50},
                              {QStringLiteral("resetsAt"), isoAfterSecs(now, 2LL * 86400)}}},
                 {QStringLiteral("monthly"),
                  QVariantMap{{QStringLiteral("status"), QStringLiteral("ok")},
                              {QStringLiteral("percent"), 45},
                              {QStringLiteral("resetsAt"), isoAfterSecs(now, 20LL * 86400)}}}}},
        });
}

void ThinkingPort::startPump() {
    m_pump->start();
    m_flushTimer->start();
}

void ThinkingPort::stopPump() {
    m_pump->stop();
    m_flushTimer->stop();
}

void ThinkingPort::dropPending() {
    m_hasPendMsg = false;
    m_pendText.clear();
    m_pendThink.clear();
    m_pendTools.clear();
}

void ThinkingPort::setBusy(bool busy) {
    m_busy = busy;
    if (m_busy == m_lastBusy && m_failed == m_lastFailed) return;
    m_lastBusy = m_busy;
    m_lastFailed = m_failed;
    emit stateChanged(m_busy, false, m_failed);
}

void ThinkingPort::pumpTick() {
    const double now = static_cast<double>(QDateTime::currentMSecsSinceEpoch() - m_t0);
    while (m_tlIdx < m_tl.size() &&
           m_tl.at(m_tlIdx).toMap().value(QStringLiteral("at")).toDouble() <= now) {
        bufferEvent(m_tl.at(m_tlIdx).toMap().value(QStringLiteral("ev")).toMap());
        ++m_tlIdx;
    }
    if (m_tlIdx >= m_tl.size()) {
        flushPending();
        m_tl.clear();
        setBusy(false);
        stopPump();
    }
}

void ThinkingPort::bufferEvent(const QVariantMap &ev) {
    const QString type = ev.value(QStringLiteral("type")).toString();
    if (type == QLatin1String("message_update")) {
        const QVariantMap ae = ev.value(QStringLiteral("assistantMessageEvent")).toMap();
        if (!m_hasPendMsg) {
            m_hasPendMsg = true;
            m_pendText.clear();
            m_pendThink.clear();
        }
        const QString aeType = ae.value(QStringLiteral("type")).toString();
        if (aeType == QLatin1String("text_delta"))
            m_pendText += ae.value(QStringLiteral("delta")).toString();
        else if (aeType == QLatin1String("thinking_delta"))
            m_pendThink += ae.value(QStringLiteral("delta")).toString();
        return;
    }
    if (type == QLatin1String("tool_execution_update")) {
        const QString id = ev.value(QStringLiteral("toolCallId")).toString();
        const QString delta = ev.value(QStringLiteral("delta")).toString();
        bool found = false;
        for (auto &entry : m_pendTools) {
            if (entry.first == id) {
                entry.second += delta;
                found = true;
                break;
            }
        }
        if (!found) m_pendTools.append({id, delta});
        return;
    }
    flushPending();
    emit event(type, ev);
}

void ThinkingPort::flushPending() {
    if (m_hasPendMsg) {
        const QString text = m_pendText;
        const QString thinking = m_pendThink;
        m_hasPendMsg = false;
        m_pendText.clear();
        m_pendThink.clear();
        if (!text.isEmpty()) {
            QVariantMap ae{{QStringLiteral("type"), QStringLiteral("text_delta")},
                           {QStringLiteral("delta"), text}};
            if (!thinking.isEmpty()) ae.insert(QStringLiteral("thinkingDelta"), thinking);
            emit event(QStringLiteral("message_update"),
                       QVariantMap{{QStringLiteral("assistantMessageEvent"), ae}});
        } else if (!thinking.isEmpty()) {
            emit event(
                QStringLiteral("message_update"),
                QVariantMap{{QStringLiteral("assistantMessageEvent"),
                             QVariantMap{{QStringLiteral("type"), QStringLiteral("thinking_delta")},
                                         {QStringLiteral("delta"), thinking}}}});
        }
    }
    const QList<QPair<QString, QString>> tools = m_pendTools;
    m_pendTools.clear();
    for (const auto &entry : tools) {
        if (entry.second.isEmpty()) continue;
        emit event(QStringLiteral("tool_execution_update"),
                   QVariantMap{{QStringLiteral("toolCallId"), entry.first},
                               {QStringLiteral("delta"), entry.second}});
    }
}
