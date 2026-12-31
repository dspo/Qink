#include "PianoLink.h"

#include <QDateTime>
#include <QDebug>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QJsonDocument>
#include <QQmlEngine>
#include <QSaveFile>
#include <QTimer>
#include <utility>

#include "PianoDiff.h"
#include "PianoSidecarTransport.h"
#include "PianoWire.h"
#include "boundary/qt_ownership.h"
#include "host/AppRegistry.h"
#include "plugins/shell/SidecarChannel.h"
#include "plugins/shell/SidecarDeclarations.h"
#include "plugins/shell/SidecarProcess.h"

// PianoLink 实现：进程级 op 走 /process（自增 id 应答匹配），会话频道走
// mintAddress → getChannel → openChannel → attach（docs/piano-host.md）。
// 全部状态属性经等值守卫发 NOTIFY；模型重建走 begin/endResetModel。

namespace steer::piano {

constexpr char kPianoAppId[] = "piano";
constexpr char kProcessRoute[] = "/process";
// /quit 等待 abort ack / channel.close ack 的上限；超时只清理本地槽，不删 durable 历史。
constexpr int kQuitTimeoutMs = 5000;

namespace {

// 等值守卫：写前比较，变了才发 NOTIFY。
template <typename T>
bool assignIfChanged(T *member, const T &value) {
    if (*member == value) return false;
    *member = value;
    return true;
}

// 精确十进制 id 串 → 线上数值 id（与 PianoConversation 的 toWireId 同款；2^53 内
// qlonglong 直转无损）。
qlonglong toWireId(const QString &id) { return id.toLongLong(); }

// 应答帧剥协议信封键（op/id/ok），QML 属性拿纯载荷（forkGraph / goUsage / 回卷面）。
QVariantMap payloadOf(const QVariantMap &reply) {
    QVariantMap payload = reply;
    payload.remove(QStringLiteral("op"));
    payload.remove(QStringLiteral("id"));
    payload.remove(QStringLiteral("ok"));
    return payload;
}

// 原子写共面（saveTextFile / saveDataUrl）：QSaveFile 即「同目录临时文件 + rename」，
// 先建父目录。失败原因进 *reason（指针形式：规约禁止非 const 引用参数）。
bool writeFileAtomic(const QString &path, const QByteArray &bytes, QString *reason) {
    if (path.isEmpty()) {
        *reason = QStringLiteral("路径为空");
        return false;
    }
    const QDir parentDir = QFileInfo(path).dir();
    if (!parentDir.exists() && !QDir().mkpath(parentDir.absolutePath())) {
        *reason = QStringLiteral("父目录创建失败：%1").arg(parentDir.absolutePath());
        return false;
    }
    QSaveFile file(path);
    if (!file.open(QIODevice::WriteOnly)) {
        *reason = QStringLiteral("文件打不开：%1").arg(file.errorString());
        return false;
    }
    if (file.write(bytes) != bytes.size()) {
        *reason = QStringLiteral("写入失败：%1").arg(file.errorString());
        file.cancelWriting();
        return false;
    }
    if (!file.commit()) {
        *reason = QStringLiteral("落盘失败：%1").arg(file.errorString());
        return false;
    }
    return true;
}

}  // namespace

// ── PianoLink：构造与 QML 单例 ─────────────────────────────────────────

PianoLink *PianoLink::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    // 引擎 AppRegistry 单例懒取（SidecarPlugin::declarations 同款纪律）；manifest
    // 未注册时仍创建——status=failed 报给 QML，下一块落地 manifest 后恢复。
    Q_UNUSED(jsEngine)
    if (qmlEngine != nullptr) {
        auto *registry = qmlEngine->singletonInstance<steer::host::AppRegistry *>(
            QStringLiteral("Steer"), QStringLiteral("AppRegistry"));
        if (registry != nullptr) {
            const QList<plugin::SidecarDeclaration> declarations =
                plugin::parseSidecarDeclarations(registry->apps());
            for (const plugin::SidecarDeclaration &decl : declarations) {
                if (decl.appId == QLatin1String(kPianoAppId))
                    return boundary::qt::createQt<PianoLink>(decl);
            }
        }
    }
    qWarning().noquote() << "PianoLink: manifest 未注册 piano harness，"
                            "以 failed 态创建（等待 subapp manifest 落地）";
    return boundary::qt::createQt<PianoLink>(UnregisteredTag{});
}

PianoLink::PianoLink(const plugin::SidecarDeclaration &decl, QObject *parent)
    : QObject(parent),
      m_conversationListModel(boundary::qt::createQt<PianoConversationListModel>(this)),
      m_modelModel(boundary::qt::createQt<PianoModelModel>(this)),
      m_process(boundary::qt::createQt<plugin::SidecarProcess>(decl, this)) {
    connectProcess();
}

PianoLink::PianoLink(UnregisteredTag, QObject *parent)
    : QObject(parent),
      m_conversationListModel(boundary::qt::createQt<PianoConversationListModel>(this)),
      m_modelModel(boundary::qt::createQt<PianoModelModel>(this)) {
    // 无声明：不建进程句柄，直接报 failed（attach / 进程级 op 一律 commandFailed）。
    m_status = QStringLiteral("failed");
    m_statusError = QStringLiteral("未注册（manifest 缺 runtime 声明）");
}

bool PianoLink::ready() const { return m_ready; }
QString PianoLink::status() const { return m_status; }
QString PianoLink::statusError() const { return m_statusError; }
PianoConversationListModel *PianoLink::conversations() { return m_conversationListModel; }
PianoModelModel *PianoLink::models() { return m_modelModel; }
QVariantMap PianoLink::helloReply() const { return m_helloReply; }

QVariantMap PianoLink::modelsReport() const { return m_modelsReport; }
QVariantList PianoLink::loginProviders() const { return m_loginProviders; }

QVariantMap PianoLink::forkGraph() const { return m_forkGraph; }

QVariantMap PianoLink::goUsage() const { return m_goUsage; }

void PianoLink::connectProcess() {
    connect(m_process, &plugin::SidecarProcess::ready, this, &PianoLink::onReady);
    connect(m_process, &plugin::SidecarProcess::exited, this, &PianoLink::onExited);
    connect(m_process, &plugin::SidecarProcess::startFailed, this, &PianoLink::onStartFailed);
    connect(m_process, &plugin::SidecarProcess::controlReceived, this,
            &PianoLink::onControlReceived);
}

// ── 状态属性 ───────────────────────────────────────────────────────────

void PianoLink::ensureStarting() {
    // 首帧触达：idle / failed → starting（懒启动归 SidecarRuntime，这里只表态）。
    if (m_ready || !hasProcess()) return;
    if (m_status == QLatin1String("starting")) return;
    if (m_status != QLatin1String("idle") && m_status != QLatin1String("failed")) return;
    if (assignIfChanged(&m_status, QStringLiteral("starting"))) emit statusChanged();
}

int PianoLink::sendProcessRequest(const QString &op, const QVariantMap &body,
                                  std::function<void(const QVariantMap &reply)> onOk) {
    if (!hasProcess()) {
        emit commandFailed(op, QStringLiteral("Error"), m_statusError);
        return 0;
    }
    ensureStarting();
    const int id = m_nextRequestId++;
    QVariantMap frame = body;
    frame.insert(QStringLiteral("op"), op);
    frame.insert(QStringLiteral("id"), id);
    m_process->sendToChannel(QLatin1String(kProcessRoute),
                             QJsonDocument::fromVariant(frame).toJson(QJsonDocument::Compact));
    m_pending.insert(id, PendingOp{op, std::move(onOk)});
    return id;
}

// ── 进程级收尾（ready / exited / startFailed）──────────────────────────

void PianoLink::onReady(const QVariantMap &helloReply) {
    m_helloReply = helloReply;
    emit helloReplyChanged();
    if (assignIfChanged(&m_ready, true)) emit readyChanged();
    if (assignIfChanged(&m_status, QStringLiteral("ready"))) emit statusChanged();
    if (assignIfChanged(&m_statusError, QString())) emit statusErrorChanged();
    refreshModels();
    refreshConversations();
    // 崩溃/重启恢复：频道仍在表里（established 已随退出翻 false），逐频道重发
    // channel.open；应答的 opened() → conversation->attach(重放窗口)。
    for (auto it = m_slots.constBegin(); it != m_slots.constEnd(); ++it) openSlotChannel(it.key());
}

void PianoLink::markAllDetached() {
    // 视图数据保留（QML 画「已断开」），恢复附着时整树替换。open 在途标记一并
    // 复位：重启后的 ready 对全部槽位重发 channel.open。
    for (ConversationSlot &slot : m_slots) {
        slot.conversation->markDetached();
        slot.openSent = false;
    }
    // 终止中的槽也脱离（markDetached 会触发 pending quit 的 quitFinished，进而
    // finalizeSlot）；按 id 快照遍历，收尾会从 m_terminatingSlots 移除条目。
    const QList<quint64> terminatingIds = m_terminatingSlots.keys();
    for (quint64 slotId : terminatingIds) {
        if (ConversationSlot *slot = slotById(slotId)) {
            if (slot->conversation != nullptr) slot->conversation->markDetached();
        }
    }
    for (quint64 slotId : terminatingIds) {
        if (ConversationSlot *slot = slotById(slotId)) {
            if (!slot->terminating) continue;
            slot->channelCloseRequested = false;
            finalizeSlot(slotId);
        }
    }
}

void PianoLink::failPending(const QString &reason) {
    // 先整表摘下再逐条通知：commandFailed 的宿主处理里若再发请求，不会被本次
    // 清算误伤
    const QHash<int, PendingOp> pending = std::exchange(m_pending, {});
    for (const PendingOp &op : pending) emit commandFailed(op.op, QStringLiteral("Error"), reason);
}

void PianoLink::onExited(int exitCode) {
    if (assignIfChanged(&m_ready, false)) emit readyChanged();
    markAllDetached();
    if (exitCode == 0) {
        // 主动停（shutdown / app quit）：回到 idle，不算失败。
        failPending(QStringLiteral("已停止"));
        if (assignIfChanged(&m_status, QStringLiteral("idle"))) emit statusChanged();
        if (assignIfChanged(&m_statusError, QString())) emit statusErrorChanged();
        return;
    }
    const QString reason = QStringLiteral("进程退出（code %1）").arg(exitCode);
    failPending(reason);
    if (assignIfChanged(&m_status, QStringLiteral("failed"))) emit statusChanged();
    if (assignIfChanged(&m_statusError, reason)) emit statusErrorChanged();
}

void PianoLink::onStartFailed(const QString &reason) {
    if (assignIfChanged(&m_ready, false)) emit readyChanged();
    markAllDetached();
    failPending(reason);
    if (assignIfChanged(&m_status, QStringLiteral("failed"))) emit statusChanged();
    if (assignIfChanged(&m_statusError, reason)) emit statusErrorChanged();
}

// ── /process 应答匹配与事件投影 ────────────────────────────────────────

void PianoLink::onControlReceived(const QVariantMap &msg) {
    if (msg.contains(QStringLiteral("event"))) {
        onProcessEvent(msg);
        return;
    }
    const QVariant idValue = msg.value(QStringLiteral("id"));
    if (!idValue.isValid()) return;
    auto it = m_pending.find(idValue.toInt());
    if (it == m_pending.end()) return;
    const PendingOp pending = std::move(it.value());
    m_pending.erase(it);
    if (!msg.value(QStringLiteral("ok")).toBool()) {
        const QVariantMap error = msg.value(QStringLiteral("error")).toMap();
        QString errorName = error.value(QStringLiteral("name")).toString();
        if (errorName.isEmpty()) errorName = QStringLiteral("Error");
        emit commandFailed(pending.op, errorName,
                           error.value(QStringLiteral("message")).toString());
        return;
    }
    if (pending.onOk) pending.onOk(msg);
}

void PianoLink::onProcessEvent(const QVariantMap &msg) {
    const QString event = msg.value(QStringLiteral("event")).toString();
    const QString loginId = msg.value(QStringLiteral("loginId")).toString();
    if (event == QLatin1String("login.notify")) {
        // pi-ai notify 原词映射（契约 §4）：负载键是 notify（事件名与负载同名
        // 在 JSON 上是重复键，sidecar 已改名）。
        const QVariantMap notify = msg.value(QStringLiteral("notify")).toMap();
        const QString type = notify.value(QStringLiteral("type")).toString();
        QString message;
        QUrl url;
        QString userCode;
        QUrl verificationUri;
        if (type == QLatin1String("auth_url")) {
            url = QUrl(notify.value(QStringLiteral("url")).toString());
        } else if (type == QLatin1String("device_code")) {
            userCode = notify.value(QStringLiteral("user_code")).toString();
            verificationUri = QUrl(notify.value(QStringLiteral("verification_uri")).toString());
        } else {
            message = notify.value(QStringLiteral("message")).toString();
        }
        emit loginNotify(loginId, type, message, url, userCode, verificationUri);
        return;
    }
    if (event == QLatin1String("login.prompt")) {
        const QVariantMap prompt = msg.value(QStringLiteral("prompt")).toMap();
        emit loginPrompt(loginId, msg.value(QStringLiteral("promptId")).toString(),
                         prompt.value(QStringLiteral("type")).toString(),
                         prompt.value(QStringLiteral("message")).toString(),
                         prompt.value(QStringLiteral("options")).toList(),
                         prompt.value(QStringLiteral("defaultValue")).toString());
        return;
    }
    if (event == QLatin1String("login.done")) {
        const bool ok = msg.value(QStringLiteral("ok")).toBool();
        QString error;
        if (!ok)
            error = msg.value(QStringLiteral("error"))
                        .toMap()
                        .value(QStringLiteral("message"))
                        .toString();
        emit loginDone(loginId, ok, error);
        if (ok) {
            // 凭据就位：模型目录（credential 字段）与会话列表刷新。
            refreshModels();
            refreshConversations();
        }
        return;
    }
    if (event == QLatin1String("report")) {
        emit report(msg.value(QStringLiteral("report")).toMap());
        return;
    }
    // 其余进程级事件不属于本面：忽略
}

// ── 进程级 invokables ──────────────────────────────────────────────────

void PianoLink::refreshConversations() {
    sendProcessRequest(QStringLiteral("conversations.list"), {}, [this](const QVariantMap &reply) {
        const QVariantList summaries = reply.value(QStringLiteral("conversations")).toList();
        m_conversationListModel->resetFromSummaries(summaries);
        // 列表是标题（piano.meta）的事实源：首条输入落定后的缺省标题只在摘要里，
        // 推给同键的活会话，sheet 的 title 随之更新（终止中槽已移出 m_slots，
        // 不再回写）。同时记录全部已有会话键，供宿主铸新 sheet id 避让。
        QSet<QString> knownKeys;
        for (const QVariant &item : summaries) {
            const QVariantMap summary = item.toMap();
            const QString key = summary.value(QStringLiteral("key")).toString();
            if (key.isEmpty()) continue;
            knownKeys.insert(key);
            if (const auto slotIt = m_slots.constFind(key); slotIt != m_slots.constEnd() &&
                                                            slotIt->conversation != nullptr &&
                                                            !slotIt->terminating) {
                slotIt->conversation->applySummary(summary);
            }
        }
        m_knownConversationKeys = knownKeys;
    });
}

void PianoLink::warmUp() {
    if (!hasProcess()) return;
    // 进程级请求会触发 SidecarRuntime 懒启动（排队 → hello 后 flush）；顺带把
    // 模型目录（含 login.providers）与会话列表预热好，首个 sheet 打开即 ready
    refreshModels();
    refreshConversations();
}

void PianoLink::refreshModels() {
    sendProcessRequest(QStringLiteral("models.list"), {}, [this](const QVariantMap &reply) {
        m_modelModel->resetFromProviders(reply.value(QStringLiteral("providers")).toList());
        if (assignIfChanged(&m_modelsReport, reply.value(QStringLiteral("report")).toMap()))
            emit modelsReportChanged();
    });
    refreshLoginProviders();
}

// 登录入口清单（契约 §4 login.providers）：与模型目录分开取——目录只收可用模型，
// 未登录的内置 provider（如 opencode-go）不在目录里，但登录卡必须列出它们的入口
void PianoLink::refreshLoginProviders() {
    sendProcessRequest(QStringLiteral("login.providers"), {}, [this](const QVariantMap &reply) {
        if (assignIfChanged(&m_loginProviders, reply.value(QStringLiteral("providers")).toList()))
            emit loginProvidersChanged();
    });
}

void PianoLink::refreshGraph(const QString &conversationId) {
    QVariantMap body;
    body.insert(QStringLiteral("conversationId"), toWireId(conversationId));
    sendProcessRequest(QStringLiteral("conversations.graph"), body,
                       [this](const QVariantMap &reply) {
                           if (assignIfChanged(&m_forkGraph, payloadOf(reply)))
                               emit forkGraphChanged();
                       });
}

void PianoLink::refreshGoUsage() {
    sendProcessRequest(QStringLiteral("usage.go"), {}, [this](const QVariantMap &reply) {
        if (assignIfChanged(&m_goUsage, payloadOf(reply))) emit goUsageChanged();
    });
}

bool PianoLink::saveTextFile(const QString &path, const QString &text) {
    QString reason;
    if (!writeFileAtomic(path, text.toUtf8(), &reason)) {
        emit commandFailed(QStringLiteral("saveFile"), QStringLiteral("Error"), reason);
        return false;
    }
    return true;
}

bool PianoLink::saveDataUrl(const QString &path, const QString &dataUrl) {
    // data:<mime>;base64,<payload>：仅收 base64 data URL（看图器的图片字节形态），
    // 形状不对 / 解码失败都拒绝——静默落半截字节比失败更难排查。
    const qsizetype marker = dataUrl.indexOf(QStringLiteral(";base64,"));
    QString reason;
    QByteArray bytes;
    if (!dataUrl.startsWith(QLatin1String("data:")) || marker < 0) {
        reason = QStringLiteral("dataUrl 不是 data:<mime>;base64,<...> 形状");
    } else {
        const QByteArray payload = dataUrl.mid(marker + 8).toLatin1();
        const QByteArray::FromBase64Result decoded = QByteArray::fromBase64Encoding(
            payload, QByteArray::Base64Encoding | QByteArray::AbortOnBase64DecodingErrors);
        if (!decoded)
            reason = QStringLiteral("base64 载荷解码失败");
        else
            bytes = *decoded;
    }
    if (!reason.isEmpty()) {
        emit commandFailed(QStringLiteral("saveFile"), QStringLiteral("Error"), reason);
        return false;
    }
    if (!writeFileAtomic(path, bytes, &reason)) {
        emit commandFailed(QStringLiteral("saveFile"), QStringLiteral("Error"), reason);
        return false;
    }
    return true;
}

QString PianoLink::exportPath(const QString &cwd, const QString &title) const {
    const QString stamp = QDateTime::currentDateTime().toString(QStringLiteral("yyyyMMdd-HHmm"));
    return QDir(cwd).filePath(stamp + QLatin1Char('-') + steer::piano::pianoExportSlug(title) +
                              QStringLiteral(".md"));
}

QVariantMap PianoLink::exportConversation(PianoConversation *conversation, const QString &path,
                                          const bool overwrite) {
    QVariantMap out{{QStringLiteral("ok"), false}, {QStringLiteral("path"), QString()}};
    if (conversation == nullptr) {
        emit commandFailed(QStringLiteral("export"), QStringLiteral("Error"),
                           QStringLiteral("会话未附着"));
        return out;
    }
    const QString target =
        path.isEmpty() ? exportPath(conversation->cwd(), conversation->title()) : path;
    out.insert(QStringLiteral("path"), target);
    // 用户手输的目标已在场：不静默覆盖——回 exists:true 让宿主二次确认后带 overwrite 重调
    //（缺省落点带时间戳，撞名概率可忽略，但同样受此守卫）
    if (!overwrite && QFileInfo::exists(target)) {
        out.insert(QStringLiteral("exists"), true);
        return out;
    }
    QString reason;
    if (writeFileAtomic(target, conversation->exportMarkdown().toUtf8(), &reason)) {
        out.insert(QStringLiteral("ok"), true);
    } else {
        emit commandFailed(QStringLiteral("saveFile"), QStringLiteral("Error"), reason);
    }
    return out;
}

void PianoLink::loginStart(const QString &provider, const QString &method) {
    QVariantMap body;
    body.insert(QStringLiteral("provider"), provider);
    body.insert(QStringLiteral("method"), method);
    sendProcessRequest(QStringLiteral("login.start"), body, {});
}

void PianoLink::loginAnswer(const QString &loginId, const QString &promptId, const QString &value) {
    QVariantMap body;
    body.insert(QStringLiteral("loginId"), loginId);
    body.insert(QStringLiteral("promptId"), promptId);
    body.insert(QStringLiteral("value"), value);
    sendProcessRequest(QStringLiteral("login.answer"), body, {});
}

void PianoLink::loginCancel(const QString &loginId) {
    QVariantMap body;
    body.insert(QStringLiteral("loginId"), loginId);
    sendProcessRequest(QStringLiteral("login.cancel"), body, {});
}

void PianoLink::loginLogout(const QString &provider) {
    QVariantMap body;
    body.insert(QStringLiteral("provider"), provider);
    sendProcessRequest(QStringLiteral("login.logout"), body,
                       [this](const QVariantMap &) { refreshModels(); });
}

void PianoLink::shutdown() {
    if (!hasProcess()) return;
    m_process->stop();
}

// ── 会话频道装配 ───────────────────────────────────────────────────────

PianoConversation *PianoLink::conversationForKey(const QString &key) const {
    const auto it = m_slots.constFind(key);
    return it == m_slots.constEnd() ? nullptr : it->conversation;
}

QStringList PianoLink::conversationKeys() const {
    QStringList keys;
    QSet<QString> seen;
    const auto add = [&keys, &seen](const QString &key) {
        if (key.isEmpty() || seen.contains(key)) return;
        seen.insert(key);
        keys.append(key);
    };
    for (const QString &key : m_knownConversationKeys) add(key);
    for (auto it = m_slots.constBegin(); it != m_slots.constEnd(); ++it) add(it.key());
    for (auto it = m_terminatingSlots.constBegin(); it != m_terminatingSlots.constEnd(); ++it) {
        add(it->key);
        if (it->conversation != nullptr) add(it->conversation->key());
    }
    return keys;
}

PianoLink::ConversationSlot *PianoLink::slotById(const quint64 slotId) {
    for (auto it = m_slots.begin(); it != m_slots.end(); ++it) {
        if (it->slotId == slotId) return &it.value();
    }
    const auto terminating = m_terminatingSlots.find(slotId);
    return terminating == m_terminatingSlots.end() ? nullptr : &terminating.value();
}

void PianoLink::connectSlot(const QString &key) {
    // 建槽时接好全部线（含 closed）：SidecarChannel::close() 在未登记/进程不在
    // 时可能同步发 closed()，必须建槽即连接而不是 close 前才连。全部 lambda 用
    // 稳定 slotId 找槽（槽会在 m_slots / m_terminatingSlots 间移动，同 key 也
    // 可能很快被重开的新槽复用）。
    const auto it = m_slots.constFind(key);
    if (it == m_slots.constEnd()) return;
    const quint64 slotId = it->slotId;
    plugin::SidecarChannel *channel = it->channel.data();
    if (channel != nullptr) {
        connect(channel, &plugin::SidecarChannel::opened, this, [this, slotId] {
            ConversationSlot *slot = slotById(slotId);
            if (slot == nullptr || slot->terminating || slot->waitingForSlotId != 0) return;
            slot->conversation->attach(slot->window);
        });
        connect(channel, &plugin::SidecarChannel::openFailed, this,
                [this, slotId](const QString &reason) {
                    ConversationSlot *slot = slotById(slotId);
                    if (slot == nullptr || slot->terminating) return;
                    slot->openSent = false;
                    emit commandFailed(QStringLiteral("channel.open"), QStringLiteral("Error"),
                                       reason);
                });
        connect(channel, &plugin::SidecarChannel::bytesReceived, this,
                [this, slotId](const QByteArray &payload) {
                    ConversationSlot *slot = slotById(slotId);
                    if (slot == nullptr) return;
                    const auto parsed = parseJsonPayload(payload);
                    if (!parsed.has_value()) {
                        qWarning().noquote()
                            << "PianoLink: 频道帧解析失败，丢弃：key =" << slot->key;
                        return;
                    }
                    slot->conversation->handleFrame(parsed->toMap());
                });
        connect(channel, &plugin::SidecarChannel::closed, this, [this, slotId] {
            ConversationSlot *slot = slotById(slotId);
            if (slot == nullptr) return;
            slot->channel = nullptr;
            if (slot->terminating) completeFinalizeSlot(slotId);
        });
    }
    PianoConversation *conversation = it->conversation;
    // 活会话 → 列表行刷新（settled / 改标题 / 派生属性变化）；终止中槽不再回写。
    connect(conversation, &PianoConversation::busyChanged, this, [this, slotId] {
        ConversationSlot *slot = slotById(slotId);
        if (slot != nullptr && !slot->terminating)
            m_conversationListModel->applyConversation(*slot->conversation);
    });
    connect(conversation, &PianoConversation::settled, this, [this, slotId] {
        ConversationSlot *slot = slotById(slotId);
        if (slot != nullptr && !slot->terminating)
            m_conversationListModel->applyConversation(*slot->conversation);
    });
    connect(conversation, &PianoConversation::commandFinished, this,
            [this, slotId](const QString &op) {
                if (op != QLatin1String("setTitle")) return;
                ConversationSlot *slot = slotById(slotId);
                if (slot != nullptr && !slot->terminating)
                    m_conversationListModel->applyConversation(*slot->conversation);
            });
    connect(conversation, &PianoConversation::commandFailed, this,
            [this, slotId](const QString &op, const QString &errorName, const QString &message) {
                if (op != QLatin1String("abort")) return;
                ConversationSlot *slot = slotById(slotId);
                if (slot == nullptr || !slot->terminating) return;
                qWarning().noquote()
                    << "PianoLink: /quit abort 失败，仍收尾：" << errorName << message;
                finalizeSlot(slotId);
            });
    connect(conversation, &PianoConversation::quitFinished, this,
            [this, slotId](bool ok, const QString &errorName, const QString &message) {
                ConversationSlot *slot = slotById(slotId);
                if (slot == nullptr || !slot->terminating) return;
                if (!ok) {
                    qWarning().noquote()
                        << "PianoLink: /quit abort 未成功，仍收尾：" << errorName << message;
                }
                finalizeSlot(slotId);
            });
    // attach 应答回填 conversationId 后补登记终止索引（quit 时尚未 attached 的槽）。
    connect(conversation, &PianoConversation::conversationIdChanged, this, [this, slotId] {
        ConversationSlot *slot = slotById(slotId);
        if (slot == nullptr || !slot->terminating || slot->conversation == nullptr) return;
        const QString conversationId = slot->conversation->conversationId();
        if (!conversationId.isEmpty()) m_terminatingByConversation.insert(conversationId, slotId);
    });
}

void PianoLink::openSlotChannel(const QString &key) {
    if (!hasProcess()) return;
    auto it = m_slots.find(key);
    if (it == m_slots.end() || it->channel == nullptr) return;
    // 终止中/等待旧槽 finalize 的新槽都不开频道（旧槽的 quit/频道清理先落地）。
    if (it->terminating || it->waitingForSlotId != 0) return;
    // established：频道开着；openSent：open 已发、应答在途（排队/启动中同款）。
    // 两者都挡重复 open——懒启动排队的 open 与 ready 后的重发是同一条在途。
    if (it->channel->established() || it->openSent) return;
    ensureStarting();
    // 幂等 open 的重发面：地址已写（首建时 mint）则 openChannel 不再铸新地址。
    m_process->openChannel(it->channel.data(), {});
    it->openSent = true;
}

PianoConversation *PianoLink::attach(const QString &key, const QString &workspaceRoot,
                                     const QString &conversationId) {
    if (key.isEmpty()) {
        emit commandFailed(QStringLiteral("attach"), QStringLiteral("Error"),
                           QStringLiteral("会话键为空"));
        return nullptr;
    }
    return attachSlot(key, workspaceRoot, conversationId, true);
}

PianoConversation *PianoLink::attachObserved(const QString &slotKey,
                                             const QString &conversationId) {
    if (slotKey.isEmpty() || conversationId.isEmpty()) {
        emit commandFailed(QStringLiteral("attach"), QStringLiteral("Error"),
                           QStringLiteral("只读附着需要槽位键与 conversationId"));
        return nullptr;
    }
    return attachSlot(slotKey, {}, conversationId, false);
}

quint64 PianoLink::terminatingSlotFor(const QString &key, const QString &conversationId) const {
    if (!conversationId.isEmpty()) {
        const auto byConversation = m_terminatingByConversation.constFind(conversationId);
        if (byConversation != m_terminatingByConversation.constEnd() &&
            m_terminatingSlots.contains(byConversation.value())) {
            return byConversation.value();
        }
    }
    // attach 应答前 conversationId 可能尚未知；同宿主键的终止槽也视为等待对象。
    for (auto it = m_terminatingSlots.constBegin(); it != m_terminatingSlots.constEnd(); ++it) {
        if (it->key == key) return it.key();
    }
    return 0;
}

void PianoLink::quitConversation(const QString &key) {
    auto it = m_slots.find(key);
    if (it == m_slots.end()) return;  // 未知 / 已在终止中：幂等 no-op
    ConversationSlot slot = it.value();
    m_slots.erase(it);
    slot.terminating = true;
    slot.finalized = false;
    slot.channelCloseRequested = false;
    const quint64 slotId = slot.slotId;
    if (slot.conversation != nullptr && !slot.conversation->conversationId().isEmpty())
        m_terminatingByConversation.insert(slot.conversation->conversationId(), slotId);
    QTimer *timer = boundary::qt::createQt<QTimer>(this);
    timer->setSingleShot(true);
    connect(timer, &QTimer::timeout, this, [this, slotId] { onQuitTimeout(slotId); });
    slot.quitTimer = timer;
    m_terminatingSlots.insert(slotId, slot);
    timer->start(kQuitTimeoutMs);

    // 没实际打开过频道（等待旧槽 finalize 或进程未跑）或进程不在：无内存 shell
    // 可停，直接本地收尾（不发 abort；channel 若从未 open 仅本地 deleteLater）。
    const bool openAttempted =
        slot.openSent && slot.waitingForSlotId == 0 && slot.conversation != nullptr;
    if (!openAttempted || !hasProcess() || !m_process->running()) {
        finalizeSlot(slotId);
        return;
    }
    // attached 或 attaching 中（quit 请求会进 pre-attach queue，attach 成功后补发
    // abort {background:true}）；应答按独立请求 id 回 quitFinished。
    slot.conversation->quit();
}

void PianoLink::finalizeSlot(const quint64 slotId) {
    ConversationSlot *slot = slotById(slotId);
    if (slot == nullptr || slot->finalized || slot->channelCloseRequested) return;
    slot->channelCloseRequested = true;
    plugin::SidecarChannel *channel = slot->channel.data();
    slot->channel = nullptr;
    if (channel == nullptr) {
        completeFinalizeSlot(slotId);
        return;
    }
    if (!slot->openSent) {
        // 频道从未 open：不向 sidecar 发 channel.close，直接本地销毁（析构会注销）。
        channel->deleteLater();
        completeFinalizeSlot(slotId);
        return;
    }
    // close() 可能同步发出 closed()（进程不在/未登记），closed 槽会走
    // completeFinalizeSlot；异步 ack 则等它，超时由 quitTimer 兜底。
    channel->close();
}

void PianoLink::completeFinalizeSlot(const quint64 slotId) {
    ConversationSlot *slot = slotById(slotId);
    if (slot == nullptr || slot->finalized) return;
    slot->finalized = true;
    const QString key = slot->key;
    PianoConversation *conversation = slot->conversation;
    QTimer *timer = slot->quitTimer;
    slot->quitTimer = nullptr;
    slot->channel = nullptr;
    if (timer != nullptr) {
        timer->stop();
        timer->deleteLater();
    }
    const auto active = m_slots.find(key);
    if (active != m_slots.end() && active->slotId == slotId) m_slots.erase(active);
    m_terminatingSlots.remove(slotId);
    for (auto term = m_terminatingByConversation.begin();
         term != m_terminatingByConversation.end();) {
        if (term.value() == slotId)
            term = m_terminatingByConversation.erase(term);
        else
            ++term;
    }
    wakeWaiters(slotId);
    if (conversation != nullptr) {
        conversation->markDetached();
        conversation->deleteLater();
    }
    // 仅在有活进程时刷新列表（避免收尾动作触发侧车重启）。
    if (m_ready) refreshConversations();
}

void PianoLink::wakeWaiters(const quint64 slotId) {
    QStringList keysToOpen;
    for (auto it = m_slots.begin(); it != m_slots.end(); ++it) {
        if (it->waitingForSlotId != slotId) continue;
        it->waitingForSlotId = 0;
        keysToOpen.append(it.key());
    }
    for (const QString &key : keysToOpen) openSlotChannel(key);
}

void PianoLink::onQuitTimeout(const quint64 slotId) {
    ConversationSlot *slot = slotById(slotId);
    if (slot == nullptr || !slot->terminating || slot->finalized) return;
    qWarning().noquote() << "PianoLink: /quit 超时（5s），强制收尾槽位：" << slot->key;
    const bool openSent = slot->openSent;
    const bool closeRequested = slot->channelCloseRequested;
    plugin::SidecarChannel *channel = slot->channel.data();
    if (!closeRequested) {
        slot->channelCloseRequested = true;
        slot->channel = nullptr;
        if (channel != nullptr) {
            if (openSent)
                channel->close();
            else
                channel->deleteLater();
        }
    }
    // 超时不等待 channel.close ack；本地槽/会话/频道引用先摘除（channel 稍后自行
    // deleteLater；closed 回调找不到槽位即忽略）。
    completeFinalizeSlot(slotId);
}

PianoConversation *PianoLink::attachSlot(const QString &key, const QString &workspaceRoot,
                                         const QString &conversationId, const bool bindHostKey) {
    if (const auto it = m_slots.constFind(key); it != m_slots.constEnd()) {
        // 活会话原样返回（重开 sheet / 侧栏同一对象）；频道没开（进程重启中、
        // open 失败）就重发 open，开着的直接补 attach（attached 时是 no-op）。
        if (it->channel != nullptr && it->channel->established())
            it->conversation->attach(it->window);
        else
            openSlotChannel(key);
        return it->conversation;
    }
    if (!hasProcess()) {
        emit commandFailed(QStringLiteral("attach"), QStringLiteral("Error"), m_statusError);
        return nullptr;
    }
    ConversationSlot slot;
    slot.slotId = m_nextSlotId++;
    slot.key = key;
    slot.conversation = boundary::qt::createQt<PianoConversation>(this);
    if (bindHostKey) slot.conversation->setKey(key);
    if (!workspaceRoot.isEmpty()) slot.conversation->setCwd(workspaceRoot);
    // fork 进新 sheet / 从列表重开历史：宿主键绑定到既有会话（契约 §5 attach 同给
    // key + conversationId）；活会话按键命中时忽略该参数
    if (!conversationId.isEmpty()) slot.conversation->setConversationId(conversationId);
    const QString address = m_process->mintAddress();
    slot.channel = m_process->getChannel(address);
    if (slot.channel == nullptr) {
        emit commandFailed(QStringLiteral("attach"), QStringLiteral("Error"),
                           QStringLiteral("频道句柄创建失败：%1").arg(address));
        slot.conversation->deleteLater();
        return nullptr;
    }
    // 传输 parent 到会话上：会话析构时传输随之消失，链上无悬挂。
    slot.conversation->setTransport(
        boundary::qt::createQt<PianoSidecarTransport>(m_process, address, slot.conversation));
    // 同 conversationId（或同 key）的旧槽仍在 /quit 终止中：新槽先挂起，等旧槽
    // finalize 后再 open/attach（避免与旧槽的频道/键冲突；新会话对象可先返回给 QML）。
    slot.waitingForSlotId = terminatingSlotFor(key, conversationId);
    PianoConversation *created = slot.conversation;
    m_slots.insert(key, slot);
    connectSlot(key);
    if (slot.waitingForSlotId == 0) openSlotChannel(key);
    return created;
}

}  // namespace steer::piano
