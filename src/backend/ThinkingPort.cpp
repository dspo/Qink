#include "ThinkingPort.h"

#include <QCoreApplication>
#include <QDateTime>
#include <QJSValue>
#include <QJsonDocument>
#include <QMetaObject>
#include <QQmlEngine>
#include <QTimer>
#include <QVariantMap>

#include "MockAgent.h"
#include "boundary/qt_ownership.h"

namespace {

QString nowId(const QString &prefix) {
    return prefix + QString::number(QDateTime::currentMSecsSinceEpoch());
}

QString translated(const char *text) { return QCoreApplication::translate("ThinkingPort", text); }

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

ThinkingPort::ThinkingPort(QObject *parent) : QObject(parent) {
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
}

bool ThinkingPort::mockMode() const { return m_mockMode; }

QString ThinkingPort::sessionId() const { return m_session; }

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

void ThinkingPort::open(const QString &sessionId, const QString &workspaceRoot) {
    if (!m_mockMode) {
        invokeLink("open", sessionId, workspaceRoot);
        return;
    }
    close();
    setSession(sessionId.isNull() ? QString() : sessionId);
    m_scenario = QStringLiteral("tour");
    // P3-H：wave3h / todo-restore 为验收新场景（mock 时间线细节，契约 API 不变）
    static const QStringList kNames = {QStringLiteral("tour"),   QStringLiteral("stream"),
                                       QStringLiteral("stress"), QStringLiteral("long"),
                                       QStringLiteral("wave3h"), QStringLiteral("todo-restore")};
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
    stopPump();
    m_snapTimer->stop();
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
