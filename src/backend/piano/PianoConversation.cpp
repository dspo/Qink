#include "PianoConversation.h"

#include <QDateTime>
#include <QDebug>
#include <QFile>
#include <QJsonDocument>
#include <QSet>
#include <QStringList>
#include <QUuid>
#include <QVariant>
#include <algorithm>
#include <limits>
#include <ranges>
#include <utility>

#include "PianoDiff.h"
#include "PianoWire.h"
#include "boundary/qt_ownership.h"

// Piano 频道控制器实现（docs/piano-protocol.md §5–§6）。命令一命令一 op；
// 应答按 id 匹配；每批视图变化后模型 sync + 派生属性重读（等值守卫发 NOTIFY）。

namespace steer::piano {
namespace {

// 等值守卫：写前比较，变了才发 NOTIFY。
template <typename T>
bool assignIfChanged(T *member, const T &value) {
    if (*member == value) return false;
    *member = value;
    return true;
}

// 精确十进制 id 串 → 线上数值 id（2^53 内整数串，qlonglong 直转无损）。
qlonglong toWireId(const QString &id) { return id.toLongLong(); }

// generation.message.content 的流式半成品：text 块拼接为 streamingText，
// thinking 块拼接为 streamingReasoning（串 content 视作纯文本）。
void collectStreamingContent(const QVariant &content, QString *text, QString *reasoning) {
    if (content.typeId() == QMetaType::QString) {
        *text = content.toString();
        return;
    }
    const QVariantList blocks = content.toList();
    for (const QVariant &blockValue : blocks) {
        const QVariantMap block = blockValue.toMap();
        const QString type = block.value(QStringLiteral("type")).toString();
        if (type == QLatin1String("text")) {
            if (!text->isEmpty()) text->append(QLatin1Char('\n'));
            text->append(block.value(QStringLiteral("text")).toString());
        } else if (type == QLatin1String("thinking")) {
            if (!reasoning->isEmpty()) reasoning->append(QLatin1Char('\n'));
            reasoning->append(block.value(QStringLiteral("thinking")).toString());
        }
    }
}

// pi.usage.models 各桶的可选计数字段求和（Usage 原词；缺失桶/字段计 0）。
qlonglong sumUsageField(const QVariantMap &usage, const QString &field) {
    qlonglong total = 0;
    const QVariantList buckets = usage.value(QStringLiteral("models")).toMap().values();
    for (const QVariant &bucketValue : buckets) {
        const QVariant value = bucketValue.toMap().value(field);
        if (value.isValid()) total += static_cast<qlonglong>(value.toDouble());
    }
    return total;
}

qlonglong usageCount(const QVariantMap &usage, const QString &field) {
    const double value = usage.value(field).toDouble();
    return value > 0.0 ? static_cast<qlonglong>(value) : 0;
}

// 单条 usage 描述的上下文占用：pi calculateContextTokens 口径
// totalTokens || input+output+cacheRead+cacheWrite。
qlonglong contextTokensOfUsage(const QVariantMap &usage) {
    if (usage.isEmpty()) return 0;
    const qlonglong total =
        static_cast<qlonglong>(usage.value(QStringLiteral("totalTokens")).toDouble());
    if (total > 0) return total;
    return usageCount(usage, QStringLiteral("input")) +
           usageCount(usage, QStringLiteral("output")) +
           usageCount(usage, QStringLiteral("cacheRead")) +
           usageCount(usage, QStringLiteral("cacheWrite"));
}

// 当前上下文占用：从最新条目倒扫，跳过 aborted/error/无有效 usage；遇到上下文
// 边界（reset/compaction/head/edits）即停（新上下文尚无回复 → 0）。
int latestContextTokens(const PianoEntryModel &entries) {
    const QList<PianoEntryModel::Row> &rows = entries.rows();
    for (const PianoEntryModel::Row &row : std::views::reverse(rows)) {
        if (row.contextBoundary) return 0;
        if (row.role != QLatin1String("assistant")) continue;
        if (row.stopReason == QLatin1String("aborted") || row.stopReason == QLatin1String("error"))
            continue;
        const qlonglong tokens =
            contextTokensOfUsage(row.message.value(QStringLiteral("usage")).toMap());
        if (tokens > 0)
            return static_cast<int>(std::min<qlonglong>(tokens, std::numeric_limits<int>::max()));
    }
    return 0;
}

double sumUsageCost(const QVariantMap &usage) {
    double total = 0.0;
    const QVariantList buckets = usage.value(QStringLiteral("models")).toMap().values();
    for (const QVariant &bucketValue : buckets)
        total += bucketValue.toMap()
                     .value(QStringLiteral("cost"))
                     .toMap()
                     .value(QStringLiteral("total"))
                     .toDouble();
    return total;
}

// 导出面的小件（exportMarkdown 专用，纯函数）。
QString truncated(const QString &text, qsizetype maxChars) {
    if (text.size() <= maxChars) return text;
    return text.left(maxChars) + QStringLiteral("…");
}

QString compactJson(const QVariant &value) {
    return QString::fromUtf8(QJsonDocument::fromVariant(value).toJson(QJsonDocument::Compact));
}

// user 消息 content 里的 image 块数（导出只给 `*[图片 ×N]*` 计数）。
int countImageBlocks(const QVariant &content) {
    if (content.typeId() != QMetaType::QVariantList) return 0;
    int count = 0;
    for (const QVariant &blockValue : content.toList()) {
        if (blockValue.toMap().value(QStringLiteral("type")).toString() == QLatin1String("image"))
            ++count;
    }
    return count;
}

}  // namespace

PianoConversation::PianoConversation(QObject *parent)
    : QObject(parent),
      m_entries(boundary::qt::createQt<PianoEntryModel>(this)),
      m_timeline(boundary::qt::createQt<PianoTimeline>(this)),
      m_toolCalls(boundary::qt::createQt<PianoToolCallModel>(this)),
      m_inbox(boundary::qt::createQt<PianoInboxModel>(this)),
      m_ask(boundary::qt::createQt<PianoAskController>(this)) {
    connect(m_ask, &PianoAskController::submitRequested, this,
            [this](const QString &callId, const QVariantList &answers) {
                answerAskRequest(callId,
                                 QVariantMap{{QStringLiteral("action"), QStringLiteral("accept")},
                                             {QStringLiteral("answers"), answers}});
            });
    connect(m_ask, &PianoAskController::cancelRequested, this, [this](const QString &callId) {
        answerAskRequest(callId, QVariantMap{{QStringLiteral("action"), QStringLiteral("cancel")}});
    });
}

void PianoConversation::setTransport(PianoChannelTransport *transport) { m_transport = transport; }

bool PianoConversation::attached() const { return m_attached; }

QString PianoConversation::key() const { return m_key; }

void PianoConversation::setKey(const QString &key) {
    if (assignIfChanged(&m_key, key)) emit keyChanged();
}

QString PianoConversation::conversationId() const { return m_conversationId; }

void PianoConversation::setConversationId(const QString &id) {
    if (assignIfChanged(&m_conversationId, id)) emit conversationIdChanged();
}

QString PianoConversation::title() const { return m_title; }
QString PianoConversation::parentConversationId() const { return m_parentConversationId; }
QString PianoConversation::cwd() const { return m_cwd; }

void PianoConversation::setCwd(const QString &cwd) {
    if (assignIfChanged(&m_cwd, cwd)) emit cwdChanged();
}

QString PianoConversation::lastError() const { return m_lastError; }
PianoEntryModel *PianoConversation::entries() { return m_entries; }
PianoToolCallModel *PianoConversation::toolCalls() { return m_toolCalls; }
PianoInboxModel *PianoConversation::inbox() { return m_inbox; }
PianoAskController *PianoConversation::ask() { return m_ask; }
bool PianoConversation::busy() const { return m_busy; }
bool PianoConversation::streaming() const { return m_streaming; }
QString PianoConversation::streamingText() const { return m_streamingText; }
QString PianoConversation::streamingReasoning() const { return m_streamingReasoning; }
int PianoConversation::generationAttempt() const { return m_generationAttempt; }
QString PianoConversation::runFailureReason() const { return m_runFailureReason; }
QString PianoConversation::runFailureDetail() const { return m_runFailureDetail; }
bool PianoConversation::compacting() const { return m_compacting; }
int PianoConversation::contextTokens() const { return m_contextTokens; }
QString PianoConversation::modelProvider() const { return m_modelProvider; }
QString PianoConversation::modelId() const { return m_modelId; }
QString PianoConversation::thinkingLevel() const { return m_thinkingLevel; }
int PianoConversation::maxTurns() const { return m_maxTurns; }
qlonglong PianoConversation::inputTokens() const { return m_inputTokens; }
qlonglong PianoConversation::outputTokens() const { return m_outputTokens; }
qlonglong PianoConversation::cacheReadTokens() const { return m_cacheReadTokens; }
qlonglong PianoConversation::cacheWriteTokens() const { return m_cacheWriteTokens; }
qlonglong PianoConversation::reasoningTokens() const { return m_reasoningTokens; }
double PianoConversation::costUsd() const { return m_costUsd; }
bool PianoConversation::canLoadEarlier() const { return m_canLoadEarlier; }
int PianoConversation::replayRemaining() const {
    return static_cast<int>(m_replayEvents.size()) - m_replayCursor;
}

// ── 帧路由 ──────────────────────────────────────────────────────────────

void PianoConversation::handleFrame(const QVariantMap &msg) {
    if (msg.contains(QStringLiteral("event"))) {
        const QString event = msg.value(QStringLiteral("event")).toString();
        if (event == QLatin1String("view")) {
            if (msg.contains(QStringLiteral("value"))) {
                m_view = msg.value(QStringLiteral("value"));
                refreshAfterBatch(true);
            } else if (msg.contains(QStringLiteral("ops"))) {
                QVariantList ops = msg.value(QStringLiteral("ops")).toList();
                const auto applied = applyOps(&m_view, ops);
                if (applied.has_value()) {
                    refreshAfterBatch(false);
                } else {
                    // 坏 op 批次（未知动词 / 载荷异常 / 路径越界）之后本地视图与服务端
                    // 永久分叉：留日志可查、lastError 可诊，不静默丢弃
                    const QString detail =
                        QStringLiteral("%1 at op %2/%3 path=%4")
                            .arg(QLatin1String(pianoWireErrorName(applied.error().code)))
                            .arg(applied.error().opIndex)
                            .arg(ops.size())
                            .arg(QString::fromUtf8(QJsonDocument::fromVariant(applied.error().path)
                                                       .toJson(QJsonDocument::Compact)));
                    qWarning().noquote()
                        << "PianoConversation: view ops 应用失败，本地视图可能与服务端分叉："
                        << detail;
                    setLastError(QStringLiteral("视图更新应用失败：%1").arg(detail));
                }
            }
            return;
        }
        if (event == QLatin1String("settled")) {
            emit settled(pianoIdToString(msg.value(QStringLiteral("submissionId")).toDouble()),
                         msg.value(QStringLiteral("status")).toString(),
                         msg.value(QStringLiteral("reason")).toString());
        }
        if (event == QLatin1String("ask")) {
            m_ask->setPending(msg.value(QStringLiteral("pending")).toMap());
        }
        return;  // 其余事件名不属于频道面：忽略
    }

    const QVariant idValue = msg.value(QStringLiteral("id"));
    if (!idValue.isValid()) return;
    auto it = m_pending.find(idValue.toInt());
    if (it == m_pending.end()) return;
    PendingReply pending = std::move(it.value());
    m_pending.erase(it);
    const QString op = msg.value(QStringLiteral("op")).toString();
    if (!msg.value(QStringLiteral("ok")).toBool()) {
        if (op == QLatin1String("entries")) m_fetchingEarlier = false;
        const QVariantMap error = msg.value(QStringLiteral("error")).toMap();
        QString errorName = error.value(QStringLiteral("name")).toString();
        if (errorName.isEmpty()) errorName = QStringLiteral("Error");
        const QString message = error.value(QStringLiteral("message")).toString();
        if (op == QLatin1String("attach")) m_attaching = false;
        if (op == QLatin1String("ask.answer")) {
            const QString failed = std::exchange(m_answeringAskCallId, QString());
            if (m_ask->callId() == failed) m_ask->setSubmitting(false);
        }
        setLastError(message);
        emit commandFailed(op, errorName, message);
        if (op == QLatin1String("attach")) rejectPreAttachQueue(message);
        if (pending.onError) pending.onError(msg);
        return;
    }
    if (pending.onOk) pending.onOk(msg);
    emit commandFinished(op);
}

// ── 请求发送 ────────────────────────────────────────────────────────────

int PianoConversation::sendRequest(const QString &op, const QVariantMap &body,
                                   ReplyContinuation onOk, ReplyContinuation onError) {
    if (!m_replayMode && op != QLatin1String("attach") && !m_attached) {
        // 契约 §5：频道第一条请求必须是 attach。attach 尚未完成（启动/重连间隙、
        // 用户点模型/思考档等）时先排队，attach 成功应答后按序补发——不能直接
        // 发出去吃「频道尚未 attach：第一条请求必须是 attach」的失败
        m_preAttachQueue.append(QueuedRequest{op, body, std::move(onOk), std::move(onError)});
        return 0;
    }
    const int id = m_nextRequestId++;
    QVariantMap frame = body;
    frame.insert(QStringLiteral("op"), op);
    frame.insert(QStringLiteral("id"), id);
    // 回放模式：命令受理但不产帧（传输为无操作汇）。
    if (!m_replayMode && m_transport != nullptr)
        m_transport->sendChannelRequest(
            QJsonDocument::fromVariant(frame).toJson(QJsonDocument::Compact));
    // 在途登记无条件进行：ok:false 的失败面（commandFailed）与重复应答消音
    // 都依赖它，续体可为空。
    m_pending.insert(id, PendingReply{std::move(onOk), std::move(onError)});
    return id;
}

void PianoConversation::answerAskRequest(const QString &callId, const QVariantMap &response) {
    QVariantMap body;
    body.insert(QStringLiteral("callId"), callId);
    body.insert(QStringLiteral("response"), response);
    m_answeringAskCallId = callId;
    sendRequest(QStringLiteral("ask.answer"), body, [this, callId](const QVariantMap &reply) {
        if (m_answeringAskCallId == callId) m_answeringAskCallId.clear();
        if (m_ask->callId() == callId && !reply.value(QStringLiteral("delivered")).toBool())
            m_ask->setSubmitting(false);
    });
}

void PianoConversation::submitInput(const QString &text, const QVariantList &images,
                                    const QString &whenBusy) {
    QVariantMap draft;
    draft.insert(QStringLiteral("type"), QStringLiteral("input"));
    draft.insert(QStringLiteral("content"), text);
    if (!whenBusy.isEmpty()) draft.insert(QStringLiteral("whenBusy"), whenBusy);
    const QString requestId = QUuid::createUuid().toString(QUuid::WithoutBraces);
    draft.insert(QStringLiteral("requestId"), requestId);
    if (!images.isEmpty()) draft.insert(QStringLiteral("images"), images);
    QVariantMap body;
    body.insert(QStringLiteral("submission"), draft);
    body.insert(QStringLiteral("requestId"), requestId);
    sendRequest(QStringLiteral("submit"), body, [this, text, whenBusy](const QVariantMap &reply) {
        const QVariantMap submission = reply.value(QStringLiteral("submission")).toMap();
        const QString id = pianoIdToString(submission.value(QStringLiteral("id")).toDouble());
        if (!id.isEmpty()) emit inputAccepted(id, text, whenBusy);
    });
}

// ── 生命周期 ────────────────────────────────────────────────────────────

void PianoConversation::resetForAttach() {
    m_timeline->clearMemory();
    m_answeringAskCallId.clear();
    m_ask->setPending({});
    m_pending.clear();
    m_earlierPages.clear();
    m_entries->setEarlier({});
    m_view.clear();
}

void PianoConversation::attach(const QVariantMap &window) {
    if (m_attached || m_attaching) return;
    QVariantMap body;
    if (!m_key.isEmpty()) {
        // 宿主铸造的稳定键：附着既有会话或按 cwd 创建（恢复描述符重放同一 id）。
        body.insert(QStringLiteral("key"), m_key);
        if (!m_cwd.isEmpty()) body.insert(QStringLiteral("cwd"), m_cwd);
        // 同给 conversationId：把键绑到既有会话（fork 进新 sheet / 重开历史）；
        // 服务端对已有异键的会话应 Conflict
        if (!m_conversationId.isEmpty())
            body.insert(QStringLiteral("conversationId"), toWireId(m_conversationId));
    } else if (!m_conversationId.isEmpty()) {
        body.insert(QStringLiteral("conversationId"), toWireId(m_conversationId));
    } else {
        setLastError(QStringLiteral("attach 需要 key 或 conversationId"));
        emit commandFailed(QStringLiteral("attach"), QStringLiteral("Error"),
                           QStringLiteral("key 与 conversationId 均未设置"));
        return;
    }
    if (!window.isEmpty()) body.insert(QStringLiteral("window"), window);
    m_attaching = true;
    sendRequest(QStringLiteral("attach"), body, [this](const QVariantMap &reply) {
        m_attaching = false;
        resetForAttach();
        m_view = reply.value(QStringLiteral("view"));
        const QVariantMap conversation = reply.value(QStringLiteral("conversation")).toMap();
        const QString replyKey = conversation.value(QStringLiteral("key")).toString();
        if (!replyKey.isEmpty()) setKey(replyKey);
        const QString replyId =
            pianoIdToString(conversation.value(QStringLiteral("id")).toDouble());
        if (!replyId.isEmpty() && replyId != m_conversationId) setConversationId(replyId);
        m_attached = true;
        emit attachedChanged();
        applySummary(reply.value(QStringLiteral("summary")).toMap());
        m_ask->setPending(
            reply.value(QStringLiteral("ask")).toMap().value(QStringLiteral("pending")).toMap());
        refreshAfterBatch(true);
        flushPreAttachQueue();
    });
}

void PianoConversation::flushPreAttachQueue() {
    QList<QueuedRequest> queue = std::exchange(m_preAttachQueue, {});
    for (QueuedRequest &request : queue)
        sendRequest(request.op, request.body, std::move(request.onOk), std::move(request.onError));
}

void PianoConversation::rejectPreAttachQueue(const QString &reason) {
    const auto queued = std::exchange(m_preAttachQueue, {});
    const QVariantMap synthetic{
        {QStringLiteral("ok"), false},
        {QStringLiteral("error"),
         QVariantMap{{QStringLiteral("name"), QStringLiteral("NotAttached")},
                     {QStringLiteral("message"), reason}}}};
    for (const auto &request : queued) {
        if (request.op == QLatin1String("ask.answer")) {
            m_answeringAskCallId.clear();
            m_ask->setSubmitting(false);
        }
        emit commandFailed(request.op, QStringLiteral("NotAttached"), reason);
        if (request.onError) request.onError(synthetic);
    }
}

void PianoConversation::markDetached() {
    rejectPreAttachQueue(QStringLiteral("会话已断开"));
    m_fetchingEarlier = false;
    const QHash<int, PendingReply> pending = std::exchange(m_pending, {});
    m_answeringAskCallId.clear();
    m_ask->setSubmitting(false);
    m_attaching = false;  // 在途 attach 的应答不会再到
    if (assignIfChanged(&m_attached, false)) emit attachedChanged();
    if (pending.isEmpty()) return;
    const QVariantMap synthetic{
        {QStringLiteral("ok"), false},
        {QStringLiteral("error"),
         QVariantMap{{QStringLiteral("name"), QStringLiteral("Detached")},
                     {QStringLiteral("message"), QStringLiteral("会话已断开")}}}};
    for (const PendingReply &entry : pending) {
        if (entry.onError) entry.onError(synthetic);
    }
}

void PianoConversation::resolveQuit(const bool ok, const QString &errorName,
                                    const QString &message) {
    if (!m_quitPending) return;
    m_quitPending = false;
    emit quitFinished(ok, errorName, message);
}

void PianoConversation::applySummary(const QVariantMap &summary) {
    const QString title = summary.value(QStringLiteral("title")).toString();
    // 服务端摘要的标题恒非空（piano.meta 标题，缺省首条用户输入截断）；空串只在
    // 摘要 malformed 时出现，不覆盖已有标题
    if (!title.isEmpty() && assignIfChanged(&m_title, title)) emit titleChanged();
    // 视图 pi.agent.cwd 是 cwd 的事实源；摘要只在此前无值时补位（如录制回放）
    const QString cwd = summary.value(QStringLiteral("cwd")).toString();
    if (m_cwd.isEmpty() && !cwd.isEmpty()) {
        m_cwd = cwd;
        emit cwdChanged();
    }
}

// ── 提交族 ──────────────────────────────────────────────────────────────

void PianoConversation::send(const QString &text, const QVariantList &images) {
    submitInput(text, images, {});
}

void PianoConversation::steer(const QString &text, const QVariantList &images) {
    submitInput(text, images, QStringLiteral("steer"));
}

void PianoConversation::followUp(const QString &text, const QVariantList &images) {
    submitInput(text, images, QStringLiteral("followUp"));
}

void PianoConversation::interruptAndSend(const QString &text, const QVariantList &images) {
    // abort 的应答回来才发 submit（契约顺序；链上天然不乱序）。
    sendRequest(QStringLiteral("abort"), {},
                [this, text, images](const QVariantMap &) { submitInput(text, images, {}); });
}

void PianoConversation::continueRun() {
    const QString requestId = QUuid::createUuid().toString(QUuid::WithoutBraces);
    QVariantMap draft;
    draft.insert(QStringLiteral("type"), QStringLiteral("continue"));
    draft.insert(QStringLiteral("requestId"), requestId);
    QVariantMap body;
    body.insert(QStringLiteral("submission"), draft);
    body.insert(QStringLiteral("requestId"), requestId);
    sendRequest(QStringLiteral("submit"), body, {});
}

// ── 其余命令 ────────────────────────────────────────────────────────────

void PianoConversation::abort() { sendRequest(QStringLiteral("abort"), {}, {}); }

void PianoConversation::quit() {
    if (m_quitPending) return;
    m_quitPending = true;
    QVariantMap body;
    body.insert(QStringLiteral("background"), true);
    sendRequest(
        QStringLiteral("abort"), body,
        [this](const QVariantMap &) { resolveQuit(true, QString(), QString()); },
        [this](const QVariantMap &reply) {
            const QVariantMap error = reply.value(QStringLiteral("error")).toMap();
            QString errorName = error.value(QStringLiteral("name")).toString();
            if (errorName.isEmpty()) errorName = QStringLiteral("Error");
            resolveQuit(false, errorName, error.value(QStringLiteral("message")).toString());
        });
}

void PianoConversation::compact(const QString &instructions) {
    QVariantMap body;
    if (!instructions.isEmpty()) body.insert(QStringLiteral("instructions"), instructions);
    sendRequest(QStringLiteral("compact"), body, {});
}

void PianoConversation::reset(const QString &handoff) {
    QVariantMap body;
    if (!handoff.isEmpty()) body.insert(QStringLiteral("handoff"), handoff);
    sendRequest(QStringLiteral("reset"), body, {});
}

void PianoConversation::forkFrom(const QString &entryId) { forkWithOptions(entryId, {}); }

void PianoConversation::retryFrom(const QString &userEntryId) {
    // fork 的 at 含该条目（durable 语义）：从本轮首条 pi.user 分叉即重跑本轮，
    // 分叉后立即 continue 提交（reason 随 piano.meta.forkOrigin 落档）。
    forkWithOptions(
        userEntryId,
        QVariantMap{{QStringLiteral("reason"), QStringLiteral("retry")},
                    {QStringLiteral("then"),
                     QVariantMap{{QStringLiteral("type"), QStringLiteral("continue")}}}});
}

void PianoConversation::editFrom(const QString &userEntryId, const QString &text) {
    // 从本轮首条 pi.user（含）分叉，sidecar 在新会话上 reset 后 send 新文本：模型
    // 上下文恰为「新文本起」（durable 的 at 须是真实条目，第一轮之前无条目）。
    forkWithOptions(userEntryId,
                    QVariantMap{{QStringLiteral("reason"), QStringLiteral("edit")},
                                {QStringLiteral("then"),
                                 QVariantMap{{QStringLiteral("type"), QStringLiteral("edit")},
                                             {QStringLiteral("text"), text}}}});
}

void PianoConversation::forkWithOptions(const QString &entryId, const QVariantMap &options) {
    QVariantMap body;
    body.insert(QStringLiteral("at"), toWireId(entryId));
    if (!options.isEmpty()) body.insert(QStringLiteral("options"), options);
    // 应答 conversation（ConversationSummary）：新会话无键（piano.meta fork:"initial"
    // 起空白），宿主在新 sheet 里以 attach { key, conversationId } 绑定——所以把
    // 数值 id 回传给 QML。三个 fork 入口共用这一投影。
    sendRequest(QStringLiteral("fork"), body, [this](const QVariantMap &reply) {
        const QVariantMap summary = reply.value(QStringLiteral("conversation")).toMap();
        const QString forkedId = pianoIdToString(summary.value(QStringLiteral("id")).toDouble());
        if (!forkedId.isEmpty())
            emit forked(forkedId, summary.value(QStringLiteral("title")).toString());
        // then 提交失败（fork 已提交）：新 sheet 照常开，这里把失败原因经既有错误通道
        // 提示出去（否则用户开到的是闲置分叉会话而不知道为什么）
        const QString thenError = reply.value(QStringLiteral("thenError")).toString();
        if (!thenError.isEmpty())
            emit commandFailed(QStringLiteral("fork-then"), QStringLiteral("Error"),
                               QStringLiteral("已分叉到新会话，但自动提交失败：") + thenError);
    });
}

void PianoConversation::rewindList(const QString &at) {
    QVariantMap body;
    body.insert(QStringLiteral("at"), toWireId(at));
    // files：[{path, hasPreImage, currentChanged}]（前镜像面，sidecar 的
    // piano-rewind 扩展维护）；at 原样带回调用串方便 QML 逐请求对账。
    sendRequest(QStringLiteral("rewind.list"), body, [this, at](const QVariantMap &reply) {
        emit rewindListReply(at, reply.value(QStringLiteral("files")).toList());
    });
}

void PianoConversation::rewindFiles(const QString &at, const QStringList &paths, const bool force) {
    QVariantMap body;
    body.insert(QStringLiteral("at"), toWireId(at));
    QVariantList wirePaths;
    wirePaths.reserve(paths.size());
    for (const QString &path : paths) wirePaths.append(path);
    body.insert(QStringLiteral("paths"), wirePaths);
    body.insert(QStringLiteral("force"), force);
    // result：{ restored, skipped }（信封键剥掉，QML 拿纯载荷）；路径在轮后又被改
    // 且未 force 的进 skipped（reason "changedAfterTurn"，sidecar 判定）。
    sendRequest(QStringLiteral("rewind.apply"), body, [this, at](const QVariantMap &reply) {
        QVariantMap result = reply;
        result.remove(QStringLiteral("op"));
        result.remove(QStringLiteral("id"));
        result.remove(QStringLiteral("ok"));
        emit rewindApplied(at, result);
    });
}

QString PianoConversation::turnStartUserEntry(const QString &entryId) const {
    return adjacentUserEntry(entryId);
}

QString PianoConversation::adjacentUserEntry(const QString &entryId) const {
    const qlonglong target = entryId.toLongLong();
    QString best;
    qlonglong bestId = 0;
    for (int row = 0; row < m_entries->rowCount(); ++row) {
        const QString id = m_entries->index(row, 0)
                               .data(static_cast<int>(PianoEntryModel::Role::EntryIdRole))
                               .toString();
        const QString kind = m_entries->index(row, 0)
                                 .data(static_cast<int>(PianoEntryModel::Role::KindRole))
                                 .toString();
        if (kind != QLatin1String("pi.user")) continue;
        const qlonglong value = id.toLongLong();
        if (value > target) continue;
        if (best.isEmpty() || value > bestId) {
            best = id;
            bestId = value;
        }
    }
    return best;
}

void PianoConversation::setModel(const QString &provider, const QString &modelId) {
    QVariantMap body;
    body.insert(
        QStringLiteral("change"),
        QVariantMap{{QStringLiteral("model"), QVariantMap{{QStringLiteral("provider"), provider},
                                                          {QStringLiteral("modelId"), modelId}}}});
    sendRequest(QStringLiteral("configure"), body, {});
}

void PianoConversation::setThinkingLevel(const QString &level) {
    QVariantMap body;
    body.insert(QStringLiteral("change"), QVariantMap{{QStringLiteral("thinkingLevel"), level}});
    sendRequest(QStringLiteral("configure"), body, {});
}

void PianoConversation::setModelAndThinking(const QString &provider, const QString &modelId,
                                            const QString &thinkingLevel) {
    QVariantMap change{
        {QStringLiteral("model"), QVariantMap{{QStringLiteral("provider"), provider},
                                              {QStringLiteral("modelId"), modelId}}}};
    if (!thinkingLevel.isEmpty()) change.insert(QStringLiteral("thinkingLevel"), thinkingLevel);
    sendRequest(QStringLiteral("configure"), QVariantMap{{QStringLiteral("change"), change}}, {});
}

void PianoConversation::setTitle(const QString &title) {
    QVariantMap body;
    body.insert(QStringLiteral("title"), title);
    // 应答带新摘要（标题已在 piano.meta 生效），标题属性随之更新
    sendRequest(QStringLiteral("setTitle"), body, [this](const QVariantMap &reply) {
        applySummary(reply.value(QStringLiteral("summary")).toMap());
    });
}

void PianoConversation::queueRemove(const QString &id) {
    QVariantMap body;
    body.insert(QStringLiteral("edits"),
                QVariantList{QVariantMap{{QStringLiteral("op"), QStringLiteral("remove")},
                                         {QStringLiteral("id"), toWireId(id)}}});
    sendRequest(QStringLiteral("inbox"), body, {});
}

void PianoConversation::queueSetMode(const QString &id, const QString &mode) {
    QVariantMap body;
    body.insert(QStringLiteral("edits"),
                QVariantList{QVariantMap{{QStringLiteral("op"), QStringLiteral("setMode")},
                                         {QStringLiteral("id"), toWireId(id)},
                                         {QStringLiteral("mode"), mode}}});
    sendRequest(QStringLiteral("inbox"), body, {});
}

void PianoConversation::queueMove(const QString &id, const QString &beforeId) {
    QVariantMap body;
    body.insert(QStringLiteral("edits"),
                QVariantList{QVariantMap{{QStringLiteral("op"), QStringLiteral("move")},
                                         {QStringLiteral("id"), toWireId(id)},
                                         {QStringLiteral("beforeId"), toWireId(beforeId)}}});
    sendRequest(QStringLiteral("inbox"), body, {});
}

void PianoConversation::sendNow(const QString &id) {
    if (m_inbox->modeOf(id) == QLatin1String("write")) return;
    const QString text = m_inbox->textOf(id);
    const QVariantList images = m_inbox->imagesOf(id);
    if (text.isEmpty() && images.isEmpty()) return;
    queueRemove(id);
    if (m_busy)
        interruptAndSend(text, images);
    else
        send(text, images);
}

void PianoConversation::loadEarlier() {
    if (!m_canLoadEarlier || m_fetchingEarlier || m_replayMode) return;
    const QVariantList window = m_view.toMap().value(QStringLiteral("entries")).toList();
    qlonglong oldest = 0;
    if (!m_earlierPages.isEmpty()) {
        oldest = static_cast<qlonglong>(
            m_earlierPages.first().toMap().value(QStringLiteral("id")).toDouble());
    } else if (!window.isEmpty()) {
        oldest =
            static_cast<qlonglong>(window.first().toMap().value(QStringLiteral("id")).toDouble());
    } else {
        return;
    }
    QVariantMap body;
    body.insert(QStringLiteral("query"),
                QVariantMap{{QStringLiteral("maxEntryId"), oldest - 1},
                            {QStringLiteral("order"), QStringLiteral("descending")}});
    body.insert(QStringLiteral("limit"), 50);
    m_fetchingEarlier = true;
    sendRequest(QStringLiteral("entries"), body,
                [this, epoch = m_pageEpoch](const QVariantMap &reply) {
                    if (epoch != m_pageEpoch) return;
                    m_fetchingEarlier = false;
                    const QVariantList items = reply.value(QStringLiteral("items")).toList();
                    QVariantList page;  // 降序页 → 升序前置
                    page.reserve(items.size());
                    for (qsizetype i = items.size(); i > 0; --i) page.append(items.at(i - 1));
                    QVariantList earlier = page;
                    for (const QVariant &entry : m_earlierPages) earlier.append(entry);
                    m_earlierPages = earlier;
                    refreshAfterBatch(false);
                    const bool hasMore = !items.isEmpty() && reply.contains(QStringLiteral("next"));
                    if (assignIfChanged(&m_canLoadEarlier, hasMore)) emit canLoadEarlierChanged();
                });
}

// ── 录制回放 ────────────────────────────────────────────────────────────

bool PianoConversation::loadRecording(const QUrl &file) {
    // 本地文件用原生路径；测试 qrc 资源转
    // ":/…"——QFile 不认 qrc URL 的 toLocalFile()（空串）
    const QString path = file.isLocalFile() ? file.toLocalFile()
                                            : (file.scheme() == QLatin1String("qrc")
                                                   ? QStringLiteral(":") + file.path()
                                                   : file.toString());
    QFile recordingFile(path);
    if (!recordingFile.open(QIODevice::ReadOnly)) {
        setLastError(QStringLiteral("录制文件打不开：%1").arg(path));
        return false;
    }
    const auto parsed = parseJsonPayload(recordingFile.readAll());
    if (!parsed.has_value()) {
        setLastError(QStringLiteral("录制文件不是合法 JSON"));
        return false;
    }
    const QVariantMap recording = parsed->toMap();
    m_replayMode = true;
    m_replayEvents = recording.value(QStringLiteral("events")).toList();
    m_replayCursor = 0;
    resetForAttach();
    const QVariantMap attach = recording.value(QStringLiteral("attach")).toMap();
    m_view = attach.value(QStringLiteral("view"));
    setConversationId(pianoIdToString(m_view.toMap()
                                          .value(QStringLiteral("conversation"))
                                          .toMap()
                                          .value(QStringLiteral("id"))
                                          .toDouble()));
    m_attached = true;
    emit attachedChanged();
    applySummary(attach.value(QStringLiteral("summary")).toMap());
    m_ask->setPending(
        attach.value(QStringLiteral("ask")).toMap().value(QStringLiteral("pending")).toMap());
    refreshAfterBatch(true);
    emit replayRemainingChanged();
    return true;
}

void PianoConversation::replayStep() {
    if (m_replayCursor >= m_replayEvents.size()) return;
    handleFrame(m_replayEvents.at(m_replayCursor).toMap());
    ++m_replayCursor;
    emit replayRemainingChanged();
}

void PianoConversation::replayAll() {
    while (m_replayCursor < m_replayEvents.size()) replayStep();
}

// ── 导出（纯函数 over 三模型）───────────────────────────────────────────

QString PianoConversation::exportMarkdown() const {
    const QString heading = m_title.isEmpty() ? QStringLiteral("无标题会话") : m_title;
    QString out = QStringLiteral("# ") + heading + QStringLiteral("\n\n");
    // 元数据行（模型/目录缺省时省行——导出如实，不造空值）。
    if (!m_modelProvider.isEmpty() || !m_modelId.isEmpty())
        out += QStringLiteral("- 模型：") + m_modelProvider + QLatin1Char('/') + m_modelId +
               QLatin1Char('\n');
    if (!m_cwd.isEmpty()) out += QStringLiteral("- 目录：") + m_cwd + QLatin1Char('\n');
    out += QStringLiteral("- 导出时间：") +
           QDateTime::currentDateTime().toString(QStringLiteral("yyyy-MM-dd HH:mm")) +
           QStringLiteral("\n\n");

    QString body;
    const auto append = [&body](const QString &block) {
        if (!body.isEmpty()) body += QStringLiteral("\n\n");
        body += block;
    };
    for (int row = 0; row < m_entries->rowCount(); ++row) {
        const QModelIndex idx = m_entries->index(row, 0);
        const QString kind = idx.data(static_cast<int>(PianoEntryModel::Role::KindRole)).toString();
        const QString text = idx.data(static_cast<int>(PianoEntryModel::Role::TextRole)).toString();

        if (kind == QLatin1String("pi.user")) {
            // 用户段：文本 + 图片计数（图片字节不进导出，data URL 太重）。
            const QVariant message = idx.data(static_cast<int>(PianoEntryModel::Role::MessageRole));
            const int images = countImageBlocks(message.toMap().value(QStringLiteral("content")));
            QString block = QStringLiteral("**用户**\n\n") + text;
            if (images > 0) block += QStringLiteral("\n\n*[图片 ×%1]*").arg(images);
            append(block);
            continue;
        }
        if (kind == QLatin1String("pi.assistant")) {
            // 助手段：文本 + 本条目发起的工具调用围栏（结果经 toolCalls 模型按
            // callId join；tool-result 条目本身不再渲染）。
            QStringList parts;
            if (!text.isEmpty()) parts.append(QStringLiteral("**助手**\n\n") + text);
            const QVariantList calls =
                idx.data(static_cast<int>(PianoEntryModel::Role::ToolCallsRole)).toList();
            for (const QVariant &callValue : calls) {
                const QVariantMap call = callValue.toMap();
                QString fence = QStringLiteral("```text\n[工具] ");
                fence += call.value(QStringLiteral("name")).toString();
                const QString args = compactJson(call.value(QStringLiteral("arguments")));
                if (!args.isEmpty()) fence += QLatin1Char(' ') + truncated(args, 500);
                fence += QLatin1Char('\n');
                const QString callId = call.value(QStringLiteral("callId")).toString();
                const int callRow = m_toolCalls->rowOf(callId);
                if (callRow >= 0) {
                    const QString result = m_toolCalls->rowAt(callRow).resultText;
                    if (!result.isEmpty()) fence += truncated(result, 2000) + QLatin1Char('\n');
                }
                fence += QStringLiteral("```");
                parts.append(fence);
            }
            if (!parts.isEmpty()) append(parts.join(QStringLiteral("\n\n")));
            continue;
        }
        if (kind == QLatin1String("pi.tool-result")) continue;  // 结果已并入助手围栏
        // 其余（pi.reset / pi.compaction / 未知）：系统引注；reset 的 handoff 以
        // user 消息随条目携带，作为引注续行。
        QString quote = QStringLiteral("> [系统] ") + kind;
        if (!text.isEmpty()) quote += QStringLiteral("\n> ") + text;
        append(quote);
    }
    if (!body.isEmpty()) out += body + QLatin1Char('\n');
    return out;
}

// ── 派生刷新 ────────────────────────────────────────────────────────────

void PianoConversation::refreshAfterBatch(bool rootReplaced) {
    const QVariantMap view = m_view.toMap();
    const QVariantList window = view.value(QStringLiteral("entries")).toList();
    const QVariantList previousWindow = m_entries->window();
    if (rootReplaced) {
        ++m_pageEpoch;
        m_fetchingEarlier = false;
        m_toolWindow.clear();
        // 整树替换（attach / 窗口重置）：历史可能被改写，丢弃翻页前置页，
        // 翻页位按新视图的 before 重置。
        m_earlierPages.clear();
        if (assignIfChanged(&m_canLoadEarlier, view.contains(QStringLiteral("before"))))
            emit canLoadEarlierChanged();
    } else if (!previousWindow.isEmpty() && !window.isEmpty()) {
        // 实时追加使窗口前沿滑动时，把离开窗口的旧条目留作本地前置页，
        // 不从转录里丢失；后续翻页仍从 m_earlierPages 的最老 id 向前接续。
        QSet<QString> newIds;
        for (const QVariant &entry : window)
            newIds.insert(pianoIdToString(entry.toMap().value(QStringLiteral("id")).toDouble()));
        const double firstNew = window.first().toMap().value(QStringLiteral("id")).toDouble();
        for (const QVariant &entry : previousWindow) {
            const double id = entry.toMap().value(QStringLiteral("id")).toDouble();
            if (id < firstNew && !newIds.contains(pianoIdToString(id)))
                m_earlierPages.append(entry);
        }
    }
    m_entries->sync(window, m_earlierPages);
    // 转录最后一行（跳过不自成行的 pi.tool-result）：供回执卡判断「是否最后一行」。
    QString latest;
    for (int row = m_entries->count() - 1; row >= 0; --row) {
        const QModelIndex idx = m_entries->index(row, 0);
        if (idx.data(static_cast<int>(PianoEntryModel::Role::KindRole)).toString() ==
            QLatin1String("pi.tool-result"))
            continue;
        latest = idx.data(static_cast<int>(PianoEntryModel::Role::EntryIdRole)).toString();
        break;
    }
    if (assignIfChanged(&m_latestEntryId, latest)) emit latestEntryIdChanged();
    const QVariantMap docs = view.value(QStringLiteral("docs")).toMap();
    const QVariantMap live = docs.value(QStringLiteral("pi.live")).toMap();
    if (m_earlierPages.isEmpty()) {
        m_toolCalls->rebuild(window, live);
    } else {
        if (m_toolRevision != m_entries->revision()) {
            m_toolWindow = m_earlierPages + window;
            m_toolRevision = m_entries->revision();
        }
        m_toolCalls->rebuild(m_toolWindow, live);
    }
    m_timeline->sync(*m_entries, live);
    m_inbox->sync(
        docs.value(QStringLiteral("pi.inbox")).toMap().value(QStringLiteral("items")).toList());
    refreshDerived();
}

void PianoConversation::refreshDerived() {
    const QVariantMap view = m_view.toMap();
    const QVariantMap conversation = view.value(QStringLiteral("conversation")).toMap();
    const QVariantMap docs = view.value(QStringLiteral("docs")).toMap();
    const QVariantMap live = docs.value(QStringLiteral("pi.live")).toMap();
    const QVariantMap agent = docs.value(QStringLiteral("pi.agent")).toMap();
    const QVariantMap usage = docs.value(QStringLiteral("pi.usage")).toMap();

    // 标题不在视图里（ConversationRecord 无 title；piano.meta 不挂载），见 applySummary
    const QVariant parent = conversation.value(QStringLiteral("parent"))
                                .toMap()
                                .value(QStringLiteral("conversationId"));
    const QString parentConversationId =
        parent.isValid() ? pianoIdToString(parent.toDouble()) : QString();
    if (assignIfChanged(&m_parentConversationId, parentConversationId))
        emit parentConversationIdChanged();
    if (assignIfChanged(&m_cwd, agent.value(QStringLiteral("cwd")).toString())) emit cwdChanged();

    if (assignIfChanged(&m_busy, live.contains(QStringLiteral("run")))) emit busyChanged();

    const QVariantMap generation = live.value(QStringLiteral("generation")).toMap();
    if (assignIfChanged(&m_streaming, live.contains(QStringLiteral("generation"))))
        emit streamingChanged();
    QString streamingText;
    QString streamingReasoning;
    collectStreamingContent(
        generation.value(QStringLiteral("message")).toMap().value(QStringLiteral("content")),
        &streamingText, &streamingReasoning);
    if (assignIfChanged(&m_streamingText, streamingText)) emit streamingTextChanged();
    if (assignIfChanged(&m_streamingReasoning, streamingReasoning))
        emit streamingReasoningChanged();
    if (assignIfChanged(&m_generationAttempt, generation.value(QStringLiteral("attempt")).toInt()))
        emit generationAttemptChanged();

    const QVariantMap runFailure = live.value(QStringLiteral("runFailure")).toMap();
    if (assignIfChanged(&m_runFailureReason, runFailure.value(QStringLiteral("reason")).toString()))
        emit runFailureReasonChanged();
    if (assignIfChanged(&m_runFailureDetail, runFailure.value(QStringLiteral("detail")).toString()))
        emit runFailureDetailChanged();

    if (assignIfChanged(&m_compacting,
                        !live.value(QStringLiteral("compactions")).toList().isEmpty()))
        emit compactingChanged();
    const int contextTokens = live.contains(QStringLiteral("contextTokens"))
                                  ? live.value(QStringLiteral("contextTokens")).toInt()
                                  : latestContextTokens(*m_entries);
    if (assignIfChanged(&m_contextTokens, contextTokens)) emit contextTokensChanged();

    const QVariantMap model = agent.value(QStringLiteral("model")).toMap();
    if (assignIfChanged(&m_modelProvider, model.value(QStringLiteral("provider")).toString()))
        emit modelProviderChanged();
    if (assignIfChanged(&m_modelId, model.value(QStringLiteral("modelId")).toString()))
        emit modelIdChanged();
    const QString thinkingLevel = agent.contains(QStringLiteral("thinkingLevel"))
                                      ? agent.value(QStringLiteral("thinkingLevel")).toString()
                                      : QStringLiteral("off");
    if (assignIfChanged(&m_thinkingLevel, thinkingLevel)) emit thinkingLevelChanged();
    if (assignIfChanged(&m_maxTurns, agent.value(QStringLiteral("maxTurns")).toInt()))
        emit maxTurnsChanged();

    if (assignIfChanged(&m_inputTokens, sumUsageField(usage, QStringLiteral("input"))))
        emit inputTokensChanged();
    if (assignIfChanged(&m_outputTokens, sumUsageField(usage, QStringLiteral("output"))))
        emit outputTokensChanged();
    if (assignIfChanged(&m_cacheReadTokens, sumUsageField(usage, QStringLiteral("cacheRead"))))
        emit cacheReadTokensChanged();
    if (assignIfChanged(&m_cacheWriteTokens, sumUsageField(usage, QStringLiteral("cacheWrite"))))
        emit cacheWriteTokensChanged();
    if (assignIfChanged(&m_reasoningTokens, sumUsageField(usage, QStringLiteral("reasoning"))))
        emit reasoningTokensChanged();
    if (assignIfChanged(&m_costUsd, sumUsageCost(usage))) emit costUsdChanged();
}

void PianoConversation::setLastError(const QString &message) {
    if (assignIfChanged(&m_lastError, message)) emit lastErrorChanged();
}

}  // namespace steer::piano
