// ThinkingLink 实现（P0c）。头文件为架构注释主册，此处只留接线细节。
#include "ThinkingLink.h"
#include "boundary/qt_ownership.h"

#include "execworld/SteerExecutionWorld.h"
#include "harness/harness.h"
#include "harness/seam.h"

#include <QtConcurrent>
#include <QDir>
#include <QFileInfo>
#include <QFile>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QMetaObject>
#include <QUuid>
#include <QVector>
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

// P3-H queue 面板：{"items":[{id,lane,text,mode},...]} → QVariantList
//（坏 payload → 空清单，不外发垃圾）。
QVariantList queuePayloadToList(const std::string &payload) {
    const QJsonDocument doc = QJsonDocument::fromJson(
        QByteArray::fromRawData(payload.data(), static_cast<qsizetype>(payload.size())));
    if (!doc.isObject()) return {};
    QVariantList list;
    const QJsonArray items = doc.object().value("items").toArray();
    for (const QJsonValue &item : items) {
        const QJsonObject o = item.toObject();
        list.append(QVariantMap{
            {"id", o.value("id").toString()},
            {"lane", o.value("lane").toString()},
            {"text", o.value("text").toString()},
            {"mode", o.value("mode").toString()},
        });
    }
    return list;
}

// requestFiles 的池线程遍历（QtConcurrent）：与旧同步版同语义——递归 ListDir
//（限深/限数帽内），名含 query（大小写不敏感）子串命中。world 围栏线程安全
//（SteerExecutionWorld mutex；调用线程未绑定 → default root，见其头文件路由策略）。
QVariantList WalkFiles(SteerExecutionWorld *world, const QString &root, const QString &query) {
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
        const auto entries = world->ListDir(cur.path.toStdString());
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

// requestModels 的池线程读+解析（QtConcurrent）：经围栏读 Pi 配置（models.json +
// settings.json + auth.json），产出 ModelPicker 冻结契约清单 [{provider, id, name,
// contextWindow, reasoning, hasKey, current}]。api/baseUrl 过滤与缺省模型策略镜像
// 业务 pi-config.ts（同一策略口径：settings 命中 → 首有凭据 provider → 首 provider）。
// key 材料只判存在（hasKey），绝不进返回值/日志。
QVariantList ReadPiModels(SteerExecutionWorld *world, const QString &agentDir) {
    const QString base = agentDir + QLatin1Char('/');
    auto readJson = [world](const QString &path) -> QJsonDocument {
        const auto content = world->ReadFile(path.toStdString());
        if (!content.has_value()) return {};
        return QJsonDocument::fromJson(
            QByteArray::fromStdString(content.value()));
    };
    const QJsonDocument models = readJson(base + QStringLiteral("models.json"));
    if (!models.isObject()) return {};
    const QJsonObject providers = models.object().value("providers").toObject();
    if (providers.isEmpty()) return {};
    const QJsonObject auth = readJson(base + QStringLiteral("auth.json")).object();
    const QJsonObject settings = readJson(base + QStringLiteral("settings.json")).object();

    struct Row {
        QVariantMap item;
        bool hasKey;
    };
    QVector<Row> rows;
    QString firstKeyedProvider;
    QString firstProvider;
    for (auto it = providers.constBegin(); it != providers.constEnd(); ++it) {
        const QString providerId = it.key();
        const QJsonObject provider = it.value().toObject();
        // 与 pi-config.ts 同口径：三种标准 wire（anthropic-messages / openai-completions /
        // openai-responses）且带 baseUrl/models 的 custom providers（其它方言/覆盖面缺口由
        // model_source 事件如实上报）。
        const QString api = provider.value("api").toString();
        if (api != QStringLiteral("anthropic-messages")
            && api != QStringLiteral("openai-completions")
            && api != QStringLiteral("openai-responses")) {
            continue;
        }
        if (provider.value("baseUrl").toString().isEmpty()) continue;
        const QJsonArray modelDefs = provider.value("models").toArray();
        if (modelDefs.isEmpty()) continue;
        // 真实 Pi auth.json 形态 type:"api_key"（兼容别名 "api"）；只判存在不取值。
        const QString authType = auth.value(providerId).toObject().value("type").toString();
        const bool hasKey = (authType == QStringLiteral("api_key") || authType == QStringLiteral("api"))
                            && !auth.value(providerId).toObject().value("key").toString().isEmpty();
        if (firstProvider.isEmpty()) firstProvider = providerId;
        if (firstKeyedProvider.isEmpty() && hasKey) firstKeyedProvider = providerId;
        const QString providerName = provider.value("name").toString(providerId);
        for (const auto &defValue : modelDefs) {
            const QJsonObject def = defValue.toObject();
            const QString id = def.value("id").toString();
            if (id.isEmpty()) continue;
            rows.append({QVariantMap{
                             {"provider", providerId},
                             {"providerName", providerName},
                             {"id", id},
                             {"name", def.value("name").toString(id)},
                             {"contextWindow", def.value("contextWindow").toInt(128000)},
                             {"reasoning", def.value("reasoning").toBool(false)},
                             {"hasKey", hasKey},
                         },
                         hasKey});
        }
    }
    // current：settings.defaultProvider/defaultModel 命中 → 标注；否则首有凭据
    // provider 首模型 → 首行。与 pi-config.ts 缺省策略一致。
    const QString defProvider = settings.value("defaultProvider").toString();
    const QString defModel = settings.value("defaultModel").toString();
    QString currentKey =
        rows.isEmpty() ? QString()
                       : rows.first().item.value("provider").toString() + QLatin1Char('/')
                             + rows.first().item.value("id").toString();
    for (const Row &row : rows) {
        if (row.hasKey) {
            currentKey = row.item.value("provider").toString() + QLatin1Char('/')
                         + row.item.value("id").toString();
            break;
        }
    }
    if (!defProvider.isEmpty() && !defModel.isEmpty()) {
        const QString wanted = defProvider + QLatin1Char('/') + defModel;
        for (const Row &row : rows) {
            if (row.item.value("provider").toString() + QLatin1Char('/')
                    + row.item.value("id").toString()
                == wanted) {
                currentKey = wanted;
                break;
            }
        }
    }
    QVariantList list;
    list.reserve(rows.size());
    for (const Row &row : rows) {
        QVariantMap item = row.item;
        item.insert("current",
                    item.value("provider").toString() + QLatin1Char('/')
                            + item.value("id").toString()
                        == currentKey);
        list.append(item);
    }
    return list;
}

}  // namespace

QObject *ThinkingLink::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine) {
    // 单例所有权归 QML 引擎（QML 单例通例：jsEngine 持有，C++ 不自行管理）。
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return steer::boundary::qt::createQt<ThinkingLink>(nullptr);
}

ThinkingLink::ThinkingLink(QObject *parent) : QObject(parent) {
    m_tick = steer::boundary::qt::createQt<QTimer>(this);
    m_tick->setInterval(kFrameMs);
    connect(m_tick, &QTimer::timeout, this, &ThinkingLink::drainFrame);
    m_piAgentDir = resolvePiAgentDir();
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
    // 访问模式初值（sendWithMode 面）：STEER_THINKING_ACCESS=full 定 full，缺省/
    // 其他值一律 sandbox（缺省档零行为变化）；运行期切换走 setAccessMode（会话
    // 存活期经 set_access 命令 + world 围栏 toggle 即时生效）。
    m_accessMode = qEnvironmentVariable("STEER_THINKING_ACCESS") == QLatin1String("full")
                       ? QStringLiteral("full") : QStringLiteral("sandbox");
    // 推理力度初值（fix6）：缺省 off（business 缺省 = 不注入 thinking，零行为变化）。
    m_effort = QStringLiteral("off");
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

QString ThinkingLink::resolvePiAgentDir() {
    // Pi 配置目录（P3 泳道 K）：测试/特殊布局经 STEER_PI_AGENT_DIR 覆盖，缺省
    // ~/.pi/agent（Pi CLI 同款约定）。canonicalize 归围栏（SetReadOnlyRoots）。
    const QString env = qEnvironmentVariable("STEER_PI_AGENT_DIR");
    if (!env.isEmpty()) return env;
    const QString home = qEnvironmentVariable("HOME");
    return home.isEmpty() ? QString() : home + QStringLiteral("/.pi/agent");
}

void ThinkingLink::ensureWorld(const QString &workspaceRoot) {
    if (!m_world) {
        m_world = std::make_shared<SteerExecutionWorld>(workspaceRoot.toStdString());
        // 只读围栏根（P3 泳道 K）：Pi 配置目录读族放行（模型来源经围栏读）；写族
        // /Exec/Spawn cwd 不放行（SteerExecutionWorld.h SetReadOnlyRoots 语义）。
        if (!m_piAgentDir.isEmpty()) {
            m_world->SetReadOnlyRoots({m_piAgentDir.toStdString()});
        }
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
        closeSlot(slot);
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
    // 会话目录首建（真机审查：jsonl::Append 只 O_CREAT 不建父目录，CLI 路径有
    // mkpath 而链接路径没有——目录缺失时业务首条落盘即 fatal、转录空挂横幅）。
    // 评审 A2：失败发射必须在入槽/置 active 之后——否则 failed 随 unique_ptr
    // 析构蒸发、stateChanged 走空 active 分支，UI 失败横幅不可达（静默吞）。
    const QString sessionsDir = QFileInfo(slotPtr->jsonlPath).absolutePath();
    if (!QDir().mkpath(sessionsDir)) {
        slotPtr->failed = true;
        emit sessionEvent(QStringLiteral("link_error"),
                   QVariantMap{{"message",
                                QStringLiteral("sessions dir create failed: %1")
                                    .arg(sessionsDir)}});
        emitStateChanged();
        return;
    }
    emitStateChanged();

    // 断档 resync 面（方案 §11）：UI 重 open → 先给快照，再续跑同一 JSONL。
    emitSnapshot(slotPtr->id, slotPtr->jsonlPath);
    startSession(slotPtr);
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
        entries.reserve(static_cast<qsizetype>(rows.size()));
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

void ThinkingLink::injectPiConfig(std::map<std::string, std::string> *config) const {
    // Pi 模型来源（P3 泳道 K）：经围栏读三份配置原文注入 StartEntry config——业务
    // pi-config.ts（hand-roll，语义 informed by Pi SDK）解析为 cfg/routes/fallbacks。
    // 只读围栏保证写面拒绝；key 原文只走 config 通道，绝不 qDebug/事件透出。
    if (!m_world || m_piAgentDir.isEmpty()) return;
    const QString base = m_piAgentDir + QLatin1Char('/');
    const std::pair<const char *, QString> files[] = {
        {"piModelsJson", base + QStringLiteral("models.json")},
        {"piAuthJson", base + QStringLiteral("auth.json")},
        {"piSettingsJson", base + QStringLiteral("settings.json")},
    };
    for (const auto &[key, path] : files) {
        const auto content = m_world->ReadFile(path.toStdString());
        if (content.has_value() && !content->empty()) (*config)[key] = *content;
    }
}

void ThinkingLink::startSession(SessionSlot *slotPtr) {
    SessionSlot &slot = *slotPtr;
    if (!m_engine) return;
    const std::string entry = m_engine->entry_path();
    if (entry.empty() || !QFile::exists(QString::fromStdString(entry))) {
        emit sessionEvent(QStringLiteral("link_error"),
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
    // 访问模式二档（sendWithMode 面）：full = 围栏关 + 审批自动放行（业务 gate 经
    // cfg.access 定初值）；缺省 sandbox 零行为变化。真源为 m_accessMode（运行期
    // 可切换：已存活会话走 set_access 命令，新会话在此读成员拿当前值）。
    config["access"] = m_accessMode.toStdString();
    // 推理力度（fix6）：新会话带初值（缺省 off = 不注入 thinking，零行为变化）；
    // 已存活会话运行期走 set_effort 命令即时生效。
    config["reasoningEffort"] = m_effort.toStdString();
    // 审批模式（P3a，方案 §3.3）：STEER_THINKING_APPROVAL=ask 启用交互审批（业务
    // ApprovalGate 发 control_request 经 event 信号外发，approve 命令回流决策）；
    // 缺省 sandbox 围栏内自动放行（默认模式零行为变化）。open() 冻结契约签名不变。
    const QString approval = qEnvironmentVariable("STEER_THINKING_APPROVAL");
    if (!approval.isEmpty()) config["approval"] = approval.toStdString();
    // 模型来源（P3 泳道 K）：Pi 配置注入（读不到的文件不注入键——业务按「无 Pi
    // 来源」走 agent 缺省；损坏文件由 pi-config.ts 给 model_source 错误面，不崩）。
    injectPiConfig(&config);

    // sink（worker 线程回调，契约见 harness.h EventSink）：只抽取 delta 文本 + 入队 +
    // 一次 queued 唤醒，立即返回。JSON 抽取为小负载解析，符合「尽快返回」。
    harness::SessionOptions options;
    SessionSlot *sinkSlot = &slot;
    options.sink = [this, sinkSlot](std::string_view type, std::string_view payload) {
        const std::string t(type);
        const std::string p(payload);
        std::string text;
        if (t == "message_update" || t == "reasoning_update")
            text = extractDelta(p).toStdString();
        sinkSlot->frame.Push(t, std::move(text), std::move(p));
        bool expected = false;
        if (m_kickPending.compare_exchange_strong(expected, true)) {
            QMetaObject::invokeMethod(this, &ThinkingLink::drainFrame, Qt::QueuedConnection);
        }
    };

    slot.handle = m_engine->StartEntry(config, options);
    if (slot.handle == nullptr) {
        emit sessionEvent(QStringLiteral("link_error"),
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
            if (active && applyState(&slot, type, active, m_shown))
                emitStateChanged();
            if (type == QLatin1String("commands")) {
                // 业务广告命令回执（requestCommands 的 get_commands 应答，dispatch.ts
                // → agent.ts commands 事件）：与本地五条合并去重后补发 commandsReady。
                emitCommandsMerged(e.payload);
                continue;
            }
            if (type == QLatin1String("queue")) {
                // P3-H queue 面板（契约外运维面）：dispatch.ts 入队/改写/摘除与 agent.ts
                // drain 后推的待发快照 → queueReady(list)。仅 active 会话外发（多活
                // 会话语义同 event 信号；后台槽位静默，重绑定走 requestQueue 重拉）。
                if (active)
                    emit queueReady(queuePayloadToList(e.payload));
                continue;
            }
            if (active)
                emit sessionEvent(type, payloadToVariant(e.payload));
            // 非活跃槽位：状态已静默应用（busy/unread），事件不外发——落盘 JSONL
            // 权威，重绑定走快照（方案 §7 背压同源语义，头文件「多活会话」节）。
        }
        const quint64 dropped = slot.frame.dropped();
        if (active && dropped != slot.droppedReported) {
            // 背压计数告警（方案 §7）：增量一次性透出，UI 断档走 snapshot resync。
            emit sessionEvent(QStringLiteral("backpressure"),
                       QVariantMap{{"dropped",
                                    static_cast<qint64>(dropped - slot.droppedReported)},
                                   {"total", static_cast<qint64>(dropped)}});
            slot.droppedReported = dropped;
        }
    }
    sweepSettled();
}

bool ThinkingLink::applyState(SessionSlot *slotPtr, const QString &type, bool active, bool shown) {
    SessionSlot &slot = *slotPtr;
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
        // mkpath 失败槽（failed=true、handle=null）无业务落定信号，一并回收
        //（五轮评审 minor2：否则 activeSessions 永不归零）
        if ((slot->handle == nullptr && slot->failed)
                || (slot->handle != nullptr && slot->handle->entry_settled())) {
            closeSlot(slot);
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

void ThinkingLink::closeSlot(SessionSlot *slotPtr) {
    SessionSlot &slot = *slotPtr;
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

void ThinkingLink::sendWithMode(const QString &text, const QString &mode, const QVariant &quotes) {
    // 发送三模式（冻结契约）：{cmd:"send", text, quotes, mode} → 业务 dispatch——
    // interrupt（运行态 abort + 落定后新 turn；空闲态即新 turn）/ steer（运行态
    // steering 队列）/ queue（运行态 follow-up 队列；空闲态新 turn）。quotes 透传
    // 语义同 sendUser。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("send"));
    cmd.insert("text", text);
    cmd.insert("mode", mode);
    if (quotes.canConvert<QVariantList>()) {
        QJsonArray arr;
        for (const QVariant &q : quotes.toList())
            arr.append(QJsonValue::fromVariant(q));
        cmd.insert("quotes", arr);
    }
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::abort(const QString &reason) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("abort"));
    cmd.insert("reason", reason);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

// ---- P3-H queue 面板（契约外运维面）----

void ThinkingLink::requestQueue() {
    // 空闲态业务侧空清单照回（dispatch queue_list）→ 面板收拢；重绑定/换页重拉同此。
    pushCommand(QStringLiteral(R"({"cmd":"queue_list"})"));
}

void ThinkingLink::queueEdit(const QString &id, const QString &text) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("queue_edit"));
    cmd.insert("id", id);
    cmd.insert("text", text);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::queueRemove(const QString &id) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("queue_remove"));
    cmd.insert("id", id);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::queueSetMode(const QString &id, const QString &mode) {
    // 发送模式改写（冻结契约）：{cmd:"queue_set_mode", id, mode} → 业务 dispatch →
    // PendingMessageQueue.setQueuedMode（steer↔queue 迁移复用双队列实例）；改后
    // 业务推最新快照（queueReady 面板整表替换）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("queue_set_mode"));
    cmd.insert("id", id);
    cmd.insert("mode", mode);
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
    // 评审 B-4：空串 = 「全量副本」语义——不插字段，走业务缺省 leaf 全量副本
    //（插了空串 dispatch 会当显式截断点解析 → unknown_row，菜单项 100% 失败）
    if (!fromRowId.isEmpty())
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
    // 审批模式运行期切换（P3 泳道 J，方案 §3.3 ApprovalGate）：合法档 = ask/sandbox
    //（dispatch set_approval 校验同口径）。三档纪律统一（N-6，评审 B1 裁决，与
    // setAccessMode/setEffort 同口径）：非法入参严格 return 保持原值，不静默归一
    // 覆盖现值；同值幂等不重发命令。QML 调用面只传合法枚举（已核）。
    if (mode != QLatin1String("ask") && mode != QLatin1String("sandbox"))
        return;
    if (mode == m_approvalMode) return;
    m_approvalMode = mode;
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

void ThinkingLink::setAccessMode(const QString &mode) {
    // 访问模式二档运行期切换（sendWithMode 面）：合法档 = full/sandbox（dispatch
    // set_access 校验同口径）。三档纪律统一（N-6，评审 B1 裁决，与 setApprovalMode/
    // setEffort 同口径）：非法入参严格 return 保持原值，不静默归一覆盖现值；同值
    // 幂等不重发命令。QML 调用面只传合法枚举（已核）；业务 dispatch 侧另有严格校验。
    if (mode != QLatin1String("full") && mode != QLatin1String("sandbox"))
        return;
    if (mode == m_accessMode) return;
    m_accessMode = mode;
    emit accessModeChanged();
    // 围栏 toggle（宿主资产，直调世界）：sandbox = fence 开（现状）；full = fence 关
    //（读/写/Exec cwd 不再 workspace confinement——OS 权限仍为界，非 OS 沙箱）。
    // Pi 配置只读根在世界内部恒守（full 仍只读）；key/凭据面不受影响。
    if (m_world) m_world->SetFenceEnabled(mode != QLatin1String("full"));
    // 已存活会话运行期生效：PostCommand{cmd:"set_access", mode} → 业务 dispatch →
    // gate.setAccessFull（full 自动放行；切回 sandbox 恢复 approvalMode 节奏）。
    // 新 open 的会话经 startSession config["access"] 读同一成员拿当前值。无活跃
    // 会话时仅翻转真源（徽标即时联动，下个会话带初值）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_access"));
    cmd.insert("mode", m_accessMode);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::setEffort(const QString &level) {
    // 推理力度运行期切换（fix6）：合法档 = off/low/medium/high/max（业务 effort.ts
    // EFFORT_BUDGET 键同源；dispatch set_effort 严格校验同口径）。三档纪律统一
    //（N-6，评审 B1 裁决，与 setApprovalMode/setAccessMode 同口径）：非法入参严格
    // return 保持原值，不静默归一覆盖现值；同值幂等不重发命令。QML 调用面只传合法
    // 枚举（Composer effortMenu 五档 + effortLabels 白名单守卫，已核）。
    if (level != QLatin1String("off") && level != QLatin1String("low")
            && level != QLatin1String("medium") && level != QLatin1String("high")
            && level != QLatin1String("max"))
        return;
    if (level == m_effort) return;
    m_effort = level;
    emit effortChanged();
    // 已存活会话运行期生效：PostCommand{cmd:"set_effort", effort} → 业务 dispatch
    // → cfg.reasoningEffort 写回（buildBody 每请求现取，下一请求即生效）+ 
    // effort_changed 事件回流。新 open 的会话经 startSession config["reasoningEffort"]
    // 读同一成员拿当前值。无活跃会话时仅翻转真源（选择钮即时联动）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_effort"));
    cmd.insert("effort", m_effort);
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
        const QVariantList list = WalkFiles(world.get(), root, query);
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

void ThinkingLink::requestModels() {
    // 模型清单（P3 泳道 K）：围栏读 + 池线程解析，代际取消语义同 requestFiles。
    // open 前无 world → 临时世界以 Pi 配置目录为 root（不装 seam，纯围栏读）。
    const quint64 gen = ++m_modelsGen;
    const QString agentDir = m_piAgentDir;
    if (agentDir.isEmpty()) {
        emit modelsReady(QVariantList{});
        return;
    }
    std::shared_ptr<SteerExecutionWorld> world = m_world;
    if (!world) world = std::make_shared<SteerExecutionWorld>(agentDir.toStdString());
    (void)QtConcurrent::run([this, gen, world, agentDir]() {
        const QVariantList list = ReadPiModels(world.get(), agentDir);
        QMetaObject::invokeMethod(
            this,
            [this, gen, list]() {
                if (gen != m_modelsGen) return;
                emit modelsReady(list);
            },
            Qt::QueuedConnection);
    });
}

void ThinkingLink::setModel(const QString &provider, const QString &modelId) {
    // 模型切换（ModelPicker.select）：dispatch set_model → router-state 落盘 →
    // 下一 run restore 生效（sanctioned 缓存重置语义在业务既有路径）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_model"));
    cmd.insert("provider", provider);
    cmd.insert("model", modelId);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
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
        for (auto &entry : m_sessions) closeSlot(entry.second.get());  // 解线程绑定（表不留死键）
        m_sessions.clear();
        // 自然 drain：Engine::HotReload 原子切换入口 + 代际门控（方案 §8.2）；
        // 入口不可读时保持旧版本并 link_error（HotReload 返回 false）。
        if (!nextEntry.empty() && m_engine != nullptr) {
            if (!m_engine->HotReload(nextEntry, kReloadDrainTimeout)) {
                emit sessionEvent(QStringLiteral("link_error"),
                           QVariantMap{{"message",
                                        QStringLiteral("HotReload failed (entry: %1)")
                                            .arg(entryPath)}});
            }
        }
    }
    emitStateChanged();
}
