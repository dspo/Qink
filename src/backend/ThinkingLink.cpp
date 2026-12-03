// ThinkingLink 实现（P0b-2）。头文件为架构注释主册，此处只留接线细节。
#include "ThinkingLink.h"

#include "execworld/SteerExecutionWorld.h"
#include "harness/harness.h"
#include "harness/seam.h"

#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QUuid>
#include <QVariantMap>

#include <algorithm>
#include <chrono>
#include <map>
#include <utility>
#include <vector>

namespace {

// 会话文件目录约定（方案 §6：Steer provider 围栏内的稳定路径；snapshot/resume 同键）。
constexpr char kSessionsDir[] = "/.steer/thinking/sessions/";
// 合帧 tick（方案 §7）：40ms，UI 篇 profiler 根因修正的后端半边。
constexpr int kFrameMs = 40;
// requestFiles 递归限深与条目帽（方案 §6 要求帽 200）。
constexpr int kFilesMaxDepth = 8;
constexpr int kFilesMaxEntries = 200;
// Engine 级停机回收的 drain 超时（forceClose 有界阻塞的上限；SessionHandle 析构
// 走 harness 回收语义：drain → 超时强制取消）。
constexpr auto kForceDrainTimeout = std::chrono::milliseconds{2000};

// 业务入口（business/agent.js）：开发态由 CMake 注入源树产物路径；可用环境变量
// STEER_THINKING_ENTRY 覆盖（交付态 .qbc 入口切换归 P0c 双态，见方案 §8.2）。
#ifndef STEER_THINKING_BUSINESS_ENTRY
#define STEER_THINKING_BUSINESS_ENTRY ""
#endif

QString extractDelta(const std::string &payload) {
    const QJsonDocument doc = QJsonDocument::fromJson(
        QByteArray::fromRawData(payload.data(), static_cast<qsizetype>(payload.size())));
    if (!doc.isObject()) return {};
    return doc.object().value("delta").toString();
}

QVariant payloadToVariant(const std::string &payload) {
    if (payload.empty()) return QVariantMap{};
    const QJsonDocument doc = QJsonDocument::fromJson(
        QByteArray::fromRawData(payload.data(), static_cast<qsizetype>(payload.size())));
    return doc.isObject() ? doc.object().toVariantMap() : QVariant{};
}

}  // namespace

QObject *ThinkingLink::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    // 单例所有权归 QML 引擎（PiSessionLink 同款：jsEngine 持有，C++ 不自行管理）。
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return new ThinkingLink(nullptr);
}

ThinkingLink::ThinkingLink(QObject *parent) : QObject(parent) {
    m_tick = new QTimer(this);
    m_tick->setInterval(kFrameMs);
    connect(m_tick, &QTimer::timeout, this, &ThinkingLink::drainFrame);
}

ThinkingLink::~ThinkingLink() {
    // 先停 tick，再停机回收 Engine（句柄随 Engine 析构统一回收：join + 释放 ctx，
    // drain 有界）。此后不会再有 sink 回调，m_frame 随成员逆序析构。
    m_tick->stop();
    m_handle = nullptr;
    m_engine.reset();
}

QString ThinkingLink::mintSessionId() const {
    return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

QString ThinkingLink::sessionPathOf(const QString &sessionId) const {
    return m_workspaceRoot + QLatin1String(kSessionsDir) + sessionId + QLatin1String(".jsonl");
}

QString ThinkingLink::resolveEntryPath() const {
    const QString env = qEnvironmentVariable("STEER_THINKING_ENTRY");
    if (!env.isEmpty()) return env;
    return QLatin1String(STEER_THINKING_BUSINESS_ENTRY);
}

void ThinkingLink::ensureWorld(const QString &workspaceRoot) {
    if (!m_world) {
        m_world = std::make_shared<SteerExecutionWorld>(workspaceRoot.toStdString());
        // seam Install（方案 §4）：进程级一次（返回被替换 provider，首次为空）；
        // 诊断名由 kExecutionWorld 携带（"execution-world"）。
        harness::kExecutionWorld.Install(
            std::static_pointer_cast<harness::ExecutionWorld>(m_world));
        return;
    }
    // 会话级重定向（方案 §4 配置面）：换 sheet/换 workspace 时整体替换 root。
    m_world->SetWorkspaceRoot(workspaceRoot.toStdString());
}

void ThinkingLink::ensureEngine() {
    if (!m_engine) {
        harness::EngineOptions options;
        options.drain_timeout = kForceDrainTimeout;
        m_engine = std::make_unique<harness::Engine>(options);
    }
    const QString entry = resolveEntryPath();
    if (!entry.isEmpty() && QFile::exists(entry))
        m_engine->SetEntryPath(entry.toStdString());
}

void ThinkingLink::open(const QString &sessionId, const QString &workspaceRoot) {
    // 单活会话假设（P0b-2）：一条 Link 同时只服务一个 sheet；重 open（resync/恢复）
    // 前应先 close/forceClose（QML body 的生命周期保证）。多活会话归 P0c（多 sheet
    // 各占一个 SessionHandle/worker 线程，harness 侧已支持并发）。
    m_workspaceRoot = workspaceRoot;
    ensureWorld(workspaceRoot);

    m_sessionId = sessionId.isEmpty() ? mintSessionId() : sessionId;
    m_sessionPath = sessionPathOf(m_sessionId);
    m_unread = false;
    m_failed = false;
    emitStateChanged();

    // 断档 resync 面（方案 §11）：UI 重 open → 先给快照，再续跑同一 JSONL。
    emitSnapshot(m_sessionId);
    startSession(m_sessionId, workspaceRoot);
    m_tick->start();
}

void ThinkingLink::emitSnapshot(const QString &sessionId) {
    QFile f(m_sessionPath);
    QVariantList entries;
    if (f.open(QIODevice::ReadOnly)) {
        const QByteArray raw = f.readAll();
        const auto rows = steer::thinking::SnapshotEntriesOf(
            std::string(raw.constData(), static_cast<std::size_t>(raw.size())));
        entries.reserve(rows.size());
        for (const auto &row : rows) {
            const QJsonDocument doc = QJsonDocument::fromJson(
                QByteArray::fromRawData(row.line.data(), static_cast<qsizetype>(row.line.size())));
            QVariantMap e = doc.isObject() ? doc.object().toVariantMap() : QVariantMap{};
            e.insert("rowSeq", static_cast<qint64>(row.row_seq));
            entries.append(e);
        }
    }
    emit snapshotReady(sessionId, entries);
}

void ThinkingLink::startSession(const QString &sessionId, const QString &workspaceRoot) {
    if (!m_engine) return;
    const QString entry = resolveEntryPath();
    if (entry.isEmpty() || !QFile::exists(entry)) {
        emit event(QStringLiteral("link_error"),
                   QVariantMap{{"message", QStringLiteral("thinking entry not found: %1").arg(entry)}});
        m_failed = true;
        emitStateChanged();
        return;
    }

    // interactive=1：business agent.js 顶层走可重入入口（P0b-2 §5）——onCommand
    // 接 dispatch routes，空闲 user_message 开新 turn，close 命令收尾。
    std::map<std::string, std::string> config;
    config["sessionPath"] = m_sessionPath.toStdString();
    config["cwd"] = workspaceRoot.toStdString();
    config["interactive"] = "1";
    config["sessionId"] = sessionId.toStdString();

    // sink（worker 线程回调，契约见 harness.h EventSink）：只抽取 delta 文本 + 入队 +
    // 一次 queued 唤醒，立即返回。JSON 抽取为小负载解析，符合「尽快返回」。
    harness::SessionOptions options;
    harness::EventSink sink = [this](std::string_view type, std::string_view payload) {
        const std::string t(type);
        const std::string p(payload);
        std::string text;
        if (t == "message_update" || t == "reasoning_update")
            text = extractDelta(p).toStdString();
        m_frame.Push(t, std::move(text), std::move(p));
        bool expected = false;
        if (m_kickPending.compare_exchange_strong(expected, true)) {
            QMetaObject::invokeMethod(this, &ThinkingLink::drainFrame, Qt::QueuedConnection);
        }
    };

    m_handle = m_engine->StartEntry(config, options);
    if (m_handle == nullptr) {
        emit event(QStringLiteral("link_error"),
                   QVariantMap{{"message", QStringLiteral("StartEntry failed (entry: %1)").arg(entry)}});
        m_failed = true;
        emitStateChanged();
    }
}

void ThinkingLink::drainFrame() {
    m_kickPending = false;
    auto events = m_frame.DrainCoalesced();
    for (auto &e : events) {
        applyState(QString::fromStdString(e.type));
        emit event(QString::fromStdString(e.type), payloadToVariant(e.payload));
    }
    // 背压计数告警（方案 §7）：增量一次性透出，UI 断档走 snapshot resync。
    const quint64 dropped = m_frame.dropped();
    if (dropped != m_droppedReported) {
        emit event(QStringLiteral("backpressure"),
                   QVariantMap{{"dropped", static_cast<qint64>(dropped - m_droppedReported)},
                               {"total", static_cast<qint64>(dropped)}});
        m_droppedReported = dropped;
    }
}

void ThinkingLink::applyState(const QString &type) {
    if (type == QLatin1String("agent_start")) {
        m_busy = true;
        m_failed = false;
    } else if (type == QLatin1String("agent_end")) {
        m_busy = false;
        if (!m_shown) m_unread = true;  // 后台收尾：新动静待阅
    } else if (type == QLatin1String("aborted")) {
        m_busy = false;  // 用户取消不算 failed（error/fatal 才是失败分类）
    } else if (type == QLatin1String("error") || type == QLatin1String("fatal")
               || type == QLatin1String("link_error")) {
        m_busy = false;
        m_failed = true;
    }
}

void ThinkingLink::emitStateChanged() {
    emit stateChanged(m_busy, m_unread, m_failed);
}

void ThinkingLink::pushCommand(const QString &json) {
    if (m_handle != nullptr)
        m_handle->PostCommand(json.toStdString());
}

void ThinkingLink::sendUser(const QString &text, const QVariant &quotes) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("user_message"));
    cmd.insert("text", text);
    if (quotes.canConvert<QVariantList>()) {
        // UI 篇 §10 schema：[{text, comment, source{rowId, blockId, start, end}, anchors?}]
        // 原样随 user_message 注入，引用块 prompt 装配归业务（dispatch.ts 透传）。
        QJsonArray arr;
        for (const QVariant &q : quotes.toList())
            arr.append(QJsonValue::fromVariant(q));
        cmd.insert("quotes", arr);
    }
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::steer(const QString &text) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("steer"));
    cmd.insert("text", text);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::followUp(const QString &text) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("follow_up"));
    cmd.insert("text", text);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::abort(const QString &reason) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("abort"));
    cmd.insert("reason", reason);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::approve(const QString &id, const QString &decision) {
    // P3a 审批 control 通道（方案 §3.3）前的 no-op：围栏内自动放行，UI 明示徽标。
    Q_UNUSED(id)
    Q_UNUSED(decision)
}

void ThinkingLink::requestCommands() {
    QVariantList list;
    // 本地五条内建（suggest `/` 源；与业务会话广告命令的等价面对齐归总装期）。
    list.append(QVariantMap{{"name", "compact"}, {"detail", QStringLiteral("压缩上下文")}});
    list.append(QVariantMap{{"name", "model"}, {"detail", QStringLiteral("切换模型")}});
    list.append(QVariantMap{{"name", "fork"}, {"detail", QStringLiteral("分叉会话")}});
    list.append(QVariantMap{{"name", "rename"}, {"detail", QStringLiteral("重命名会话")}});
    list.append(QVariantMap{{"name", "export"}, {"detail", QStringLiteral("导出转录")}});
    emit commandsReady(list);
    // 业务广告命令（get_commands 等价面）：P0b-2 期业务尚无该面，分发回 unknown_cmd
    // 无害；总装期接上后回执经 event 通道补发。
    pushCommand(QStringLiteral(R"({"cmd":"get_commands"})"));
}

void ThinkingLink::requestFiles(const QString &query) {
    QVariantList list;
    if (m_world && !m_workspaceRoot.isEmpty()) {
        // 递归 ListDir（限深/限数帽内同步走；帽 200 保 GUI 线程有界——异步化留 P0c）。
        struct Pending {
            QString path;
            int depth;
        };
        std::vector<Pending> todo{{m_workspaceRoot, 0}};
        const QString needle = query.toLower();
        while (!todo.empty() && list.size() < kFilesMaxEntries) {
            const Pending cur = todo.back();
            todo.pop_back();
            const auto entries = m_world->ListDir(cur.path.toStdString());
            if (!entries.has_value()) continue;
            for (const auto &de : entries.value()) {
                if (list.size() >= kFilesMaxEntries) break;
                const QString name = QString::fromStdString(de.name);
                const QString full = cur.path + QLatin1Char('/') + name;
                const bool isDir = de.info.is_dir;
                if (isDir && cur.depth + 1 < kFilesMaxDepth)
                    todo.push_back({full, cur.depth + 1});
                if (!needle.isEmpty() && !name.toLower().contains(needle))
                    continue;
                list.append(QVariantMap{
                    {"path", full},
                    {"kind", isDir ? QStringLiteral("dir") : QStringLiteral("file")},
                });
            }
        }
    }
    emit filesReady(query, list);
}

void ThinkingLink::close() {
    // 优雅收尾（方案 §5）：RequestAbort("sheet_close") → close 命令（业务响应后入口
    // 落定）。宽限等待归 QML 终止编排；busy 不在此复位——以 aborted/agent_end 事件
    // 为准（真实落定），harness 会话文件已由业务落盘，恢复走快照。
    m_tick->stop();
    abort(QStringLiteral("sheet_close"));
    pushCommand(QStringLiteral(R"({"cmd":"close"})"));
}

void ThinkingLink::forceClose() {
    // 强释兜底（SheetLifecycle.forceHook）：Spawn 台账统一 kill 进程组（方案 §4/§5）
    // + Engine 级停机回收（drain 超时强制取消，有界阻塞 ≤ kForceDrainTimeout）。
    m_tick->stop();
    if (m_world) m_world->TerminateSpawns();
    m_handle = nullptr;
    m_engine.reset();
    m_busy = false;
    emitStateChanged();
}

void ThinkingLink::notifyShown(bool shown) {
    m_shown = shown;
    if (shown) {
        if (m_unread) {
            m_unread = false;
            emitStateChanged();
        }
    }
}
