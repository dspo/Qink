// ThinkingLink 实现（P0c）。头文件为架构注释主册，此处只留接线细节。
#include "ThinkingLink.h"

#include "execworld/SteerExecutionWorld.h"
#include "harness/harness.h"
#include "harness/seam.h"

#include <QtConcurrent>
#include <QDir>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonParseError>
#include <QMetaObject>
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
// reloadEntry 的会话排空宽限（HotReload drain 语义，方案 §8.2；超时槽位强释兜底）。
constexpr auto kReloadDrainTimeout = std::chrono::milliseconds{500};

// 业务入口（business/agent.js）：开发态由 CMake 注入源树产物路径；可用环境变量
// STEER_THINKING_ENTRY 覆盖（交付态 .qbc 入口 = 环境变量指向编译产物，双态机制
// 经 EngineOptions::entry_path 配置，qbc::IsBytecodePath 按扩展名自动切 delivery）。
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

// requestFiles 的池线程遍历（QtConcurrent）：与旧同步版同语义——递归 ListDir
//（限深/限数帽内），名含 query（大小写不敏感）子串命中。world 围栏线程安全
//（SteerExecutionWorld mutex；调用线程未绑定 → default root，见其头文件路由策略）。
QVariantList WalkFiles(SteerExecutionWorld &world, const QString &root, const QString &query) {
    QVariantList list;
    struct Pending {
        QString path;
        int depth;
    };
    std::vector<Pending> todo{{root, 0}};
    const QString needle = query.toLower();
    while (!todo.empty() && list.size() < kFilesMaxEntries) {
        const Pending cur = todo.back();
        todo.pop_back();
        const auto entries = world.ListDir(cur.path.toStdString());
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
    return list;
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
    // 本地五条内建（suggest `/` 源；契约「本地五条保留」——业务广告面合并归
    // emitCommandsMerged，见 requestCommands）。
    m_localCommands.append(QVariantMap{{"name", "compact"}, {"detail", QStringLiteral("压缩上下文")}});
    m_localCommands.append(QVariantMap{{"name", "model"}, {"detail", QStringLiteral("切换模型")}});
    m_localCommands.append(QVariantMap{{"name", "fork"}, {"detail", QStringLiteral("分叉会话")}});
    m_localCommands.append(QVariantMap{{"name", "rename"}, {"detail", QStringLiteral("重命名会话")}});
    m_localCommands.append(QVariantMap{{"name", "export"}, {"detail", QStringLiteral("导出转录")}});
    // 审批模式初值（P3 泳道 J）：STEER_THINKING_APPROVAL=ask 定初值，缺省/其他值
    // 一律 sandbox（与 startSession 旧 env 语义同口径）；运行期切换走
    // setApprovalMode（会话存活期经 set_approval 命令即时生效）。
    m_approvalMode = qEnvironmentVariable("STEER_THINKING_APPROVAL") == QLatin1String("ask")
                         ? QStringLiteral("ask") : QStringLiteral("sandbox");
}

ThinkingLink::~ThinkingLink() {
    // 先停 tick，再停机回收 Engine（join 全部 worker，sink 不再回调），最后才析构
    // 槽位（FrameBuffer 不得在 sink 在途时销毁，teardown 竞态对齐 harness
    // tearing_down 语义）。
    m_tick->stop();
    m_active = nullptr;
    m_engine.reset();
    m_sessions.clear();
}

QString ThinkingLink::mintSessionId() const {
    return QUuid::createUuid().toString(QUuid::WithoutBraces);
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
    // default root 重定向（路由策略兜底）：换 sheet/open 时整体替换；会话级围栏
    // 由 BindThreadRoot 绑定表保证（见 SteerExecutionWorld.h 路由策略）。
    m_world->SetWorkspaceRoot(workspaceRoot.toStdString());
}

void ThinkingLink::ensureEngine() {
    if (m_engine) return;
    harness::EngineOptions options;
    options.drain_timeout = kForceDrainTimeout;
    // 入口在 Engine 创建时一次定版（双态：.js 开发态 / .qbc 交付态由扩展名决定，
    // harness qbc::IsBytecodePath 自动切 delivery）；运行期切换走 reloadEntry。
    options.entry_path = resolveEntryPath().toStdString();
    m_engine = std::make_unique<harness::Engine>(options);
}

void ThinkingLink::open(const QString &sessionId, const QString &workspaceRoot) {
    ensureWorld(workspaceRoot);

    const QString id = sessionId.isEmpty() ? mintSessionId() : sessionId;
    if (auto it = m_sessions.find(id); it != m_sessions.end()) {
        SessionSlot *slot = it->second.get();
        const bool alive = slot->handle != nullptr && !slot->handle->entry_settled();
        if (alive) {
            // 重绑定（断档 resync / 换页返回）：在途会话不动。先弃缓冲（事件对应行
            // 已落盘，或属在途 delta——由 message_end 全文收敛，方案 §7/§11），再给
            // 快照，续走实时帧。
            m_active = slot;
            (void)slot->frame.DrainCoalesced();
            emitSnapshot(slot->id, slot->jsonlPath);
            emitStateChanged();
            m_tick->start();
            return;
        }
        // 已落定/未起会话：清槽重开（恢复演练路径，append-only 续写同一 JSONL）。
        closeSlot(*slot);
        if (m_active == slot) m_active = nullptr;
        m_sessions.erase(it);
    }

    ensureEngine();
    auto slot = std::make_unique<SessionSlot>();
    slot->id = id;
    slot->workspaceRoot = workspaceRoot;
    slot->jsonlPath = workspaceRoot + QLatin1String(kSessionsDir) + id + QLatin1String(".jsonl");
    SessionSlot *slotPtr = slot.get();
    m_sessions.emplace(id, std::move(slot));
    m_active = slotPtr;
    slotPtr->unread = false;
    slotPtr->failed = false;
    emitStateChanged();

    // 断档 resync 面（方案 §11）：UI 重 open → 先给快照，再续跑同一 JSONL。
    emitSnapshot(slotPtr->id, slotPtr->jsonlPath);
    startSession(*slotPtr);
    m_tick->start();
    emitStateChanged();
}

void ThinkingLink::emitSnapshot(const QString &sessionId, const QString &jsonlPath) {
    QFile f(jsonlPath);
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

void ThinkingLink::startSession(SessionSlot &slot) {
    if (!m_engine) return;
    const std::string entry = m_engine->entry_path();
    if (entry.empty() || !QFile::exists(QString::fromStdString(entry))) {
        emit event(QStringLiteral("link_error"),
                   QVariantMap{{"message",
                                QStringLiteral("thinking entry not found: %1")
                                    .arg(QString::fromStdString(entry))}});
        slot.failed = true;
        emitStateChanged();
        return;
    }

    // interactive=1：business agent.js 顶层走可重入入口（P0b-2 §5）——onCommand
    // 接 dispatch routes，空闲 user_message 开新 turn，close 命令收尾。
    std::map<std::string, std::string> config;
    config["sessionPath"] = slot.jsonlPath.toStdString();
    config["cwd"] = slot.workspaceRoot.toStdString();
    config["interactive"] = "1";
    config["sessionId"] = slot.id.toStdString();
    // 审批模式（P3a，方案 §3.3）：ask 启用交互审批（业务 ApprovalGate 发
    // control_request 经 event 信号外发，approve 命令回流决策）；缺省 sandbox
    // 围栏内自动放行（默认模式零行为变化）。open() 冻结契约签名不变。真源为
    // m_approvalMode（P3 泳道 J 运行期可切换：已存活会话走 set_approval 命令，
    // 新会话在此读成员拿当前值）。
    config["approval"] = m_approvalMode.toStdString();

    // sink（worker 线程回调，契约见 harness.h EventSink）：只抽取 delta 文本 + 入队 +
    // 一次 queued 唤醒，立即返回。JSON 抽取为小负载解析，符合「尽快返回」。
    harness::SessionOptions options;
    SessionSlot *slotPtr = &slot;
    options.sink = [this, slotPtr](std::string_view type, std::string_view payload) {
        const std::string t(type);
        const std::string p(payload);
        std::string text;
        if (t == "message_update" || t == "reasoning_update")
            text = extractDelta(p).toStdString();
        slotPtr->frame.Push(t, std::move(text), std::move(p));
        bool expected = false;
        if (m_kickPending.compare_exchange_strong(expected, true)) {
            QMetaObject::invokeMethod(this, &ThinkingLink::drainFrame, Qt::QueuedConnection);
        }
    };

    slot.handle = m_engine->StartEntry(config, options);
    if (slot.handle == nullptr) {
        emit event(QStringLiteral("link_error"),
                   QVariantMap{{"message",
                                QStringLiteral("StartEntry failed (entry: %1)")
                                    .arg(QString::fromStdString(entry))}});
        slot.failed = true;
        emitStateChanged();
        return;
    }
    // 会话级 root 绑定（P0c 路由策略 1）：该会话 worker 线程的 fs/Spawn 围栏恒指
    // 本会话 workspaceRoot；default root 重定向不串扰（SteerExecutionWorld.h）。
    m_world->BindThreadRoot(slot.handle->worker_thread_id(), slot.workspaceRoot.toStdString());
}

void ThinkingLink::drainFrame() {
    m_kickPending = false;
    for (auto &entry : m_sessions) {
        SessionSlot &slot = *entry.second;
        const bool active = &slot == m_active;
        auto events = slot.frame.DrainCoalesced();
        for (auto &e : events) {
            const QString type = QString::fromStdString(e.type);
            // 活跃槽位的状态翻转即发 stateChanged（busy=agent_start..agent_end 的
            // 三态映射是冻结契约信号，UI 活态条/handle 靠它；mock 同语义——按翻转
            // 发行。总装发现补上：P0c 期 drainFrame 只静默应用，busy 翻转不出信号，
            // sheet 的 busy 面与 graceful drain 的 busy 落定全断）。后台槽位保持
            // 静默（头文件「多活会话」节）
            if (active && applyState(slot, type, active, m_shown))
                emitStateChanged();
            if (type == QLatin1String("commands")) {
                // 业务广告命令回执（requestCommands 的 get_commands 应答，dispatch.ts
                // → agent.ts commands 事件）：与本地五条合并去重后补发 commandsReady。
                emitCommandsMerged(e.payload);
                continue;
            }
            if (active)
                emit event(type, payloadToVariant(e.payload));
            // 非活跃槽位：状态已静默应用（busy/unread），事件不外发——落盘 JSONL
            // 权威，重绑定走快照（方案 §7 背压同源语义，头文件「多活会话」节）。
        }
        const quint64 dropped = slot.frame.dropped();
        if (active && dropped != slot.droppedReported) {
            // 背压计数告警（方案 §7）：增量一次性透出，UI 断档走 snapshot resync。
            emit event(QStringLiteral("backpressure"),
                       QVariantMap{{"dropped",
                                    static_cast<qint64>(dropped - slot.droppedReported)},
                                   {"total", static_cast<qint64>(dropped)}});
            slot.droppedReported = dropped;
        }
    }
    sweepSettled();
}

bool ThinkingLink::applyState(SessionSlot &slot, const QString &type, bool active, bool shown) {
    const bool busyBefore = slot.busy;
    const bool failedBefore = slot.failed;
    if (type == QLatin1String("agent_start")) {
        slot.busy = true;
        slot.failed = false;
    } else if (type == QLatin1String("agent_end")) {
        slot.busy = false;
        if (!active || !shown) slot.unread = true;  // 后台收尾：新动静待阅
    } else if (type == QLatin1String("aborted")) {
        slot.busy = false;  // 用户取消不算 failed（error/fatal 才是失败分类）
    } else if (type == QLatin1String("error") || type == QLatin1String("fatal")
               || type == QLatin1String("link_error")) {
        slot.busy = false;
        slot.failed = true;
    }
    return slot.busy != busyBefore || slot.failed != failedBefore;
}

void ThinkingLink::sweepSettled() {
    bool removedActive = false;
    for (auto it = m_sessions.begin(); it != m_sessions.end();) {
        SessionSlot *slot = it->second.get();
        // 落定后业务不再 emit（worker 线程 happens-before），槽位可安全回收；
        // 缓冲残尾已在本 tick 上文排空。
        if (slot->handle != nullptr && slot->handle->entry_settled()) {
            closeSlot(*slot);
            removedActive = removedActive || (slot == m_active);
            it = m_sessions.erase(it);
        } else {
            ++it;
        }
    }
    if (removedActive) {
        m_active = nullptr;
        emitStateChanged();
    }
    if (m_sessions.empty()) m_tick->stop();
}

void ThinkingLink::closeSlot(SessionSlot &slot) {
    if (m_world && slot.handle != nullptr)
        m_world->UnbindThreadRoot(slot.handle->worker_thread_id());
    slot.handle = nullptr;
}

void ThinkingLink::emitStateChanged() {
    if (m_active != nullptr)
        emit stateChanged(m_active->busy, m_active->unread, m_active->failed);
    else
        emit stateChanged(false, false, false);
}

void ThinkingLink::emitCommandsMerged(const std::string &payload) {
    const QJsonDocument doc = QJsonDocument::fromJson(
        QByteArray::fromRawData(payload.data(), static_cast<qsizetype>(payload.size())));
    const QVariantMap map = doc.isObject() ? doc.object().toVariantMap() : QVariantMap{};
    QVariantList merged = m_localCommands;
    QStringList localNames;
    for (const QVariant &c : merged)
        localNames << c.toMap().value("name").toString();
    const QVariantList items = map.value("items").toList();
    for (const QVariant &item : items) {
        const QString name = item.toMap().value("name").toString();
        if (!name.isEmpty() && !localNames.contains(name)) {
            merged.append(item.toMap());
            localNames << name;
        }
    }
    emit commandsReady(merged);
}

void ThinkingLink::pushCommand(const QString &json) {
    if (m_active != nullptr && m_active->handle != nullptr)
        m_active->handle->PostCommand(json.toStdString());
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
    // 审批决策回流（P3a，方案 §3.3）：PostCommand{cmd:"approve", id, decision} →
    // 业务 dispatch → ApprovalGate.resolve 结算 await 中的工具调用（fire-and-forget，
    // 未命中待决 id 由 dispatcher 以 unknown_request 应答面收敛，不悬空）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("approve"));
    cmd.insert("id", id);
    cmd.insert("decision", decision);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

// ---- edit/retry/fork/rewind（P3 泳道 I，运维面直调；方法面契约与回执语义见头文件）----

void ThinkingLink::editUserRow(const QString &rowId, const QString &newText) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("edit_user"));
    cmd.insert("rowId", rowId);
    cmd.insert("newText", newText);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::retryTurn(const QString &turnId) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("retry_turn"));
    cmd.insert("turnId", turnId);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::forkFromRow(const QString &fromRowId) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("fork_session"));
    cmd.insert("fromRowId", fromRowId);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::rewindFiles(const QString &turnId, const QVariant &paths) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("rewind_files"));
    cmd.insert("turnId", turnId);
    if (paths.canConvert<QVariantList>()) {
        // paths 过滤清单（null/空 = 检查点全量恢复；业务侧按围栏断言逐路径校验）。
        QJsonArray arr;
        for (const QVariant &p : paths.toList())
            arr.append(QJsonValue::fromVariant(p));
        cmd.insert("paths", arr);
    }
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::requestCommands() {
    // 本地五条内建立即回（契约保留）；业务广告命令面（get_commands 等价，P0c 起
    // dispatch.ts 接通）回执经 commands 事件 → emitCommandsMerged 合并补发。
    emit commandsReady(m_localCommands);
    pushCommand(QStringLiteral(R"({"cmd":"get_commands"})"));
}

void ThinkingLink::setApprovalMode(const QString &mode) {
    // 审批模式运行期切换（P3 泳道 J，方案 §3.3 ApprovalGate）：非法值不静默归一
    // （与 dispatch set_approval 的校验同口径），保持原值；同值幂等不重发命令。
    const QString next = mode == QLatin1String("ask") ? QStringLiteral("ask")
                                                      : QStringLiteral("sandbox");
    if (next == m_approvalMode) return;
    m_approvalMode = next;
    emit approvalModeChanged();
    // 已存活会话运行期生效：PostCommand{cmd:"set_approval", mode} → 业务 dispatch
    // → ApprovalGate.setMode（allow_session 记忆跨切换保留）。新 open 的会话经
    // startSession config["approval"] 读同一成员拿当前值。无活跃会话时仅翻转
    // 真源（徽标即时联动，下个会话带初值）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_approval"));
    cmd.insert("mode", m_approvalMode);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::requestFiles(const QString &query) {
    const quint64 gen = ++m_filesGen;
    // active 会话 root（suggest `@` 源恒随当前 sheet；无会话 → 空清单照回）。
    const QString root = (m_active != nullptr) ? m_active->workspaceRoot : QString();
    if (!m_world || root.isEmpty()) {
        emit filesReady(query, QVariantList{});
        return;
    }
    // QtConcurrent 全局池（对齐 codespace 桥惯例：fs 任务不阻 GUI 线程）；world 以
    // shared_ptr 快照捕获（open 重定向/forceClose 皆不悬垂）；取消 = 代际取代。
    std::shared_ptr<SteerExecutionWorld> world = m_world;
    (void)QtConcurrent::run([this, gen, query, world, root]() {
        const QVariantList list = WalkFiles(*world, root, query);
        // 回主线程 queued；代际不符即弃（新 query 已取代，取消语义）。
        QMetaObject::invokeMethod(
            this,
            [this, gen, query, list]() {
                if (gen != m_filesGen) return;
                emit filesReady(query, list);
            },
            Qt::QueuedConnection);
    });
}

void ThinkingLink::close() {
    // 优雅收尾（方案 §5）：RequestAbort("sheet_close") → close 命令（业务响应后入口
    // 落定，tick 扫除槽位）。busy 不在此复位——以 aborted/agent_end 事件为准（真实
    // 落定）；恢复期以同一 sessionId 重 open 走快照续跑。
    if (m_active == nullptr) return;
    abort(QStringLiteral("sheet_close"));
    pushCommand(QStringLiteral(R"({"cmd":"close"})"));
}

void ThinkingLink::forceClose() {
    // 强释兜底（SheetLifecycle.forceHook）：Spawn 台账统一 kill 进程组（方案 §4/§5）
    // + 全部会话 Engine 级停机回收（drain 超时强制取消，有界阻塞 ≤ kForceDrainTimeout）。
    // 析构序：先停机（join 全部 worker，sink 不再回调），再弃槽位与绑定表。
    m_tick->stop();
    if (m_world) m_world->TerminateSpawns();
    m_active = nullptr;
    m_engine.reset();
    m_sessions.clear();
    if (m_world) m_world->UnbindAllThreadRoots();
    emitStateChanged();
}

void ThinkingLink::notifyShown(bool shown) {
    m_shown = shown;
    if (shown && m_active != nullptr && m_active->unread) {
        m_active->unread = false;
        emitStateChanged();
    }
}

void ThinkingLink::reloadEntry(const QString &entryPath) {
    // 方案 §8.2 双态 / harness HotReload drain 语义：在途 interactive 会话先 drain
    //（或超时强制）再切换入口代际。会话专属 Worker 不在 Engine 池内，drain 由本层
    // 编排：abort + close 命令 → 逐会话有界 Wait（kReloadDrainTimeout 内共享截止）；
    // 超时槽位走 Engine 级强释兜底（drain 超时强制取消，有界阻塞）。
    m_tick->stop();
    const auto deadline = std::chrono::steady_clock::now() + kReloadDrainTimeout;
    for (auto &entry : m_sessions) {
        SessionSlot &slot = *entry.second;
        if (slot.handle == nullptr) continue;
        slot.handle->RequestAbort("entry_reload");
        slot.handle->PostCommand(R"({"cmd":"close"})");
    }
    bool forced = false;
    for (auto &entry : m_sessions) {
        SessionSlot &slot = *entry.second;
        if (slot.handle == nullptr) continue;
        auto remain = std::chrono::duration_cast<std::chrono::milliseconds>(
            deadline - std::chrono::steady_clock::now());
        if (remain < std::chrono::milliseconds::zero()) remain = std::chrono::milliseconds::zero();
        if (!slot.handle->Wait(remain)) forced = true;
    }

    m_active = nullptr;
    const std::string nextEntry = entryPath.toStdString();
    if (forced) {
        // 强释兜底：Engine 级停机回收（join 全部 worker；sink 不再回调）→ 换新
        // Engine 装新入口。必须先停机再弃槽位（FrameBuffer 析构序，见头文件）。
        m_engine.reset();
        m_sessions.clear();
        if (m_world) m_world->UnbindAllThreadRoots();
        ensureEngine();
        if (!nextEntry.empty() && QFile::exists(QString::fromStdString(nextEntry)))
            m_engine->SetEntryPath(nextEntry);
    } else {
        for (auto &entry : m_sessions) closeSlot(*entry.second);  // 解线程绑定（表不留死键）
        m_sessions.clear();
        // 自然 drain：Engine::HotReload 原子切换入口 + 代际门控（方案 §8.2）；
        // 入口不可读时保持旧版本并 link_error（HotReload 返回 false）。
        if (!nextEntry.empty() && m_engine != nullptr) {
            if (!m_engine->HotReload(nextEntry, kReloadDrainTimeout)) {
                emit event(QStringLiteral("link_error"),
                           QVariantMap{{"message",
                                        QStringLiteral("HotReload failed (entry: %1)")
                                            .arg(entryPath)}});
            }
        }
    }
    emitStateChanged();
}
