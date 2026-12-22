// ThinkingLink 实现（P0c）。头文件为架构注释主册，此处只留接线细节。
#include "ThinkingLink.h"

#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QFileInfo>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QJsonParseError>
#include <QMetaObject>
#include <QStringList>
#include <QSysInfo>
#include <QUuid>
#include <QVariantMap>
#include <QtConcurrent>
#include <algorithm>
#include <chrono>
#include <map>
#include <utility>
#include <vector>

#include "boundary/qt_ownership.h"
#include "execworld/SteerExecutionWorld.h"
#include "harness/harness.h"
#include "harness/seam.h"
#include "host/StateRoot.h"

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
#ifndef STEER_SOURCE_DIR
#define STEER_SOURCE_DIR ""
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

// 系统提示环境段（专业化改造 commit 3/3）：前导 '~' 展开（registry cwd 落盘可能是
// ~/.steer/__chat__ 简写；Workspaces::expandPath 同语义）。非 ~/ 形式原样返回。
QString ExpandTildePath(const QString &path) {
    if (path.isEmpty() || !path.startsWith(u'~')) return QDir::cleanPath(path);
    const QString home = qEnvironmentVariable("HOME");
    if (home.isEmpty()) return path;
    if (path.length() == 1) return QDir::cleanPath(home);
    if (path.at(1) == u'/') return QDir::cleanPath(home + path.mid(1));
    return path;
}

// 项目元数据（cfg projectRoot/projectDirs 数据源）：registry.json 的非 archived 容器按
// 落盘序取首个 cwd 匹配者 → projects.json membership 求归属项目 → roots 全量清单。
// 缺状态根/文件缺失/聊天容器（无 membership）/项目已软删/容器 cwd 不匹配 → 空 root =
// 无项目信息（cfg 键不注入，业务 environment 段相应行省略；JS 侧缺省零行为变化）。
struct ProjectMeta {
    QString root;
    QStringList dirs;
};

ProjectMeta ResolveProjectMeta(const QString &workspaceRoot) {
    const QString stateRoot = steer::host::stateRoot();
    if (stateRoot.isEmpty()) return {};
    const QJsonObject projects = [] {
        QFile f(QDir(steer::host::stateRoot()).filePath(QStringLiteral("projects.json")));
        if (!f.open(QIODevice::ReadOnly)) return QJsonObject{};
        return QJsonDocument::fromJson(f.readAll()).object();
    }();
    const QJsonObject registry = [] {
        QFile f(QDir(steer::host::stateRoot()).filePath(QStringLiteral("registry.json")));
        if (!f.open(QIODevice::ReadOnly)) return QJsonObject{};
        return QJsonDocument::fromJson(f.readAll()).object();
    }();
    const QString ws = ExpandTildePath(workspaceRoot);
    const QJsonObject membership = projects.value(QStringLiteral("membership")).toObject();
    QString projectId;
    const QJsonArray containers = registry.value(QStringLiteral("containers")).toArray();
    for (const auto &cv : containers) {
        const QJsonObject c = cv.toObject();
        if (c.value(QStringLiteral("archived")).toBool()) continue;
        if (ExpandTildePath(c.value(QStringLiteral("cwd")).toString()) != ws) continue;
        projectId = membership.value(c.value(QStringLiteral("id")).toString()).toString();
        break;
    }
    if (projectId.isEmpty()) return {};
    for (const auto &pv : projects.value(QStringLiteral("projects")).toArray()) {
        const QJsonObject p = pv.toObject();
        if (p.value(QStringLiteral("id")).toString() != projectId) continue;
        if (p.value(QStringLiteral("deleted")).toBool()) return {};
        QStringList roots;
        QString primary;
        const QJsonArray rootObjs = p.value(QStringLiteral("roots")).toArray();
        for (const auto &rv : rootObjs) {
            const QString path =
                ExpandTildePath(rv.toObject().value(QStringLiteral("path")).toString());
            if (path.isEmpty()) continue;
            roots.append(path);
            if (rv.toObject().value(QStringLiteral("primary")).toBool() || primary.isEmpty())
                primary = path;
        }
        // 旧单根文件（只有 path 字段，Zu 同源）：读侧兼容投影成单根 primary。
        if (roots.isEmpty()) {
            const QString legacy = ExpandTildePath(p.value(QStringLiteral("path")).toString());
            if (!legacy.isEmpty()) {
                roots.append(legacy);
                primary = legacy;
            }
        }
        if (primary.isEmpty()) return {};
        ProjectMeta meta;
        meta.root = primary;
        for (const QString &path : roots) {
            if (path != primary && !meta.dirs.contains(path)) meta.dirs.append(path);
        }
        return meta;
    }
    return {};
}

// queue 面板：{"items":[{id,lane,text,mode,quotes},...]} → QVariantList
//（坏 payload → 空清单，不外发垃圾；quotes 为入队冻结批注数组）。
QVariantList queuePayloadToList(const std::string &payload) {
    const QJsonDocument doc = QJsonDocument::fromJson(
        QByteArray::fromRawData(payload.data(), static_cast<qsizetype>(payload.size())));
    if (!doc.isObject()) return {};
    QVariantList list;
    const QJsonArray items = doc.object().value("items").toArray();
    for (const auto &item : items) {
        const QJsonObject o = item.toObject();
        list.append(QVariantMap{
            {"id", o.value("id").toString()},
            {"lane", o.value("lane").toString()},
            {"text", o.value("text").toString()},
            {"mode", o.value("mode").toString()},
            {"quotes", o.value("quotes").toArray().toVariantList()},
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
            if (isDir && cur.depth + 1 < kFilesMaxDepth) todo.push_back({full, cur.depth + 1});
            if (!needle.isEmpty() && !name.toLower().contains(needle)) continue;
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
    m_opencodeAuthDbPath = resolveOpencodeAuthDbPath();
    m_opencodeModelsCachePath = resolveOpencodeModelsCachePath();
    m_zuBinaryPath = resolveZuBinaryPath();
    // 凭证材料（env 注入）：只经 StartEntry config 通道进业务，绝不日志/事件透出。
    m_opencodeApiKey = qEnvironmentVariable("OPENCODE_API_KEY");
    m_opencodeAuthContent = qEnvironmentVariable("OPENCODE_AUTH_CONTENT");
    // 端点覆盖（测试隔离）：env 显式给出时注入 cfg（业务 opencode catalog 读
    // cfg.opencodeGoBase / cfg.opencodeZenBase）；生产不设 → 业务用缺省端点。
    m_opencodeGoBase = qEnvironmentVariable("STEER_OPENCODE_GO_BASE");
    m_opencodeZenBase = qEnvironmentVariable("STEER_OPENCODE_ZEN_BASE");
    // 本地五条内建（suggest `/` 源；契约「本地五条保留」——业务广告面合并归
    // emitCommandsMerged，见 requestCommands）。
    m_localCommands.append(
        QVariantMap{{"name", "compact"}, {"detail", QStringLiteral("压缩上下文")}});
    m_localCommands.append(QVariantMap{{"name", "model"}, {"detail", QStringLiteral("切换模型")}});
    m_localCommands.append(QVariantMap{{"name", "fork"}, {"detail", QStringLiteral("分叉会话")}});
    m_localCommands.append(
        QVariantMap{{"name", "rename"}, {"detail", QStringLiteral("重命名会话")}});
    m_localCommands.append(QVariantMap{{"name", "export"}, {"detail", QStringLiteral("导出转录")}});
    // 审批模式初值（P3 泳道 J）：STEER_THINKING_APPROVAL=ask 定初值，缺省/其他值
    // 一律 sandbox（与 startSession 旧 env 语义同口径）；运行期切换走
    // setApprovalMode（会话存活期经 set_approval 命令即时生效）。
    m_approvalMode = qEnvironmentVariable("STEER_THINKING_APPROVAL") == QLatin1String("ask")
                         ? QStringLiteral("ask")
                         : QStringLiteral("sandbox");
    // 访问模式初值（sendWithMode 面）：STEER_THINKING_ACCESS=full 定 full，缺省/
    // 其他值一律 sandbox（缺省档零行为变化）；运行期切换走 setAccessMode（会话
    // 存活期经 set_access 命令 + world 围栏 toggle 即时生效）。
    m_accessMode = qEnvironmentVariable("STEER_THINKING_ACCESS") == QLatin1String("full")
                       ? QStringLiteral("full")
                       : QStringLiteral("sandbox");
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
    QString env = qEnvironmentVariable("STEER_THINKING_ENTRY");
    if (!env.isEmpty()) return env;
    return QLatin1String(STEER_THINKING_BUSINESS_ENTRY);
}

QString ThinkingLink::resolvePiAgentDir() {
    // Pi 配置目录（P3 泳道 K）：测试/特殊布局经 STEER_PI_AGENT_DIR 覆盖，缺省
    // ~/.pi/agent（Pi CLI 同款约定）。canonicalize 归围栏（SetWriteProtectedRoots）。
    QString env = qEnvironmentVariable("STEER_PI_AGENT_DIR");
    if (!env.isEmpty()) return env;
    const QString home = qEnvironmentVariable("HOME");
    return home.isEmpty() ? QString() : home + QStringLiteral("/.pi/agent");
}

QString ThinkingLink::resolveOpencodeAuthDbPath() {
    // OpenCode 凭证库（SQLite）：环境覆盖 → XDG_DATA_HOME → ~/.local/share（macOS
    // 同此约定）。与 opencode CLI 同路径同名，凭证原生共享（读登入态、写刷新/登录）。
    QString env = qEnvironmentVariable("STEER_OPENCODE_DB_PATH");
    if (!env.isEmpty()) return env;
    const QString dataHome = qEnvironmentVariable("XDG_DATA_HOME");
    if (!dataHome.isEmpty())
        return QDir::cleanPath(dataHome + QStringLiteral("/opencode/opencode.db"));
    const QString home = qEnvironmentVariable("HOME");
    if (home.isEmpty()) return QString();
    return QDir::cleanPath(home + QStringLiteral("/.local/share/opencode/opencode.db"));
}

QString ThinkingLink::resolveOpencodeModelsCachePath() {
    // OpenCode 模型目录快照缓存：环境覆盖 → <stateRoot>/thinking/opencode-models.json。
    QString env = qEnvironmentVariable("STEER_OPENCODE_MODELS_CACHE");
    if (!env.isEmpty()) return env;
    const QString root = steer::host::stateRoot();
    if (root.isEmpty()) return QString();
    return QDir::cleanPath(root + QStringLiteral("/thinking/opencode-models.json"));
}

QString ThinkingLink::resolveZuBinaryPath() {
    // pi-harness CLI（zu）解析顺序同 SidecarRuntime::resolveBackendPath：env 覆盖 →
    // bundle 候选（相对 applicationDirPath）→ 开发树；env 覆盖原样采用，其余候选
    // 取第一个存在且可执行者。
    QString env = qEnvironmentVariable("STEER_ZU_BIN");
    if (!env.isEmpty()) return env;
    const QString appDir = QCoreApplication::applicationDirPath();
    QStringList candidates;
    candidates.append(QDir(appDir).filePath(QStringLiteral("../Helpers/zu")));
    candidates.append(QDir(appDir).filePath(QStringLiteral("zu")));
    const QString devDir = QStringLiteral(STEER_SOURCE_DIR);
    if (!devDir.isEmpty()) candidates.append(devDir + QStringLiteral("/pi-harness/dist/zu"));
    for (const QString &candidate : candidates) {
        const QFileInfo info(QDir::cleanPath(candidate));
        if (info.isFile() && info.isExecutable()) return info.absoluteFilePath();
    }
    return QString();
}

void ThinkingLink::ensureWorld(const QString &workspaceRoot) {
    if (!m_world) {
        m_world = std::make_shared<SteerExecutionWorld>(workspaceRoot.toStdString());
        // 写保护围栏根（P3 泳道 K）：Pi 配置目录写族/Exec/Spawn cwd 恒拒，不再
        // 放行 engine:fs 读（Pi 凭证经 engine:granted ro 独立能力面；SteerExecutionWorld.h
        // SetWriteProtectedRoots 语义）。
        if (!m_piAgentDir.isEmpty()) {
            m_world->SetWriteProtectedRoots({m_piAgentDir.toStdString()});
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
        emit sessionEvent(
            QStringLiteral("link_error"),
            QVariantMap{
                {"message", QStringLiteral("sessions dir create failed: %1").arg(sessionsDir)}});
        emit queueReady(QVariantList{});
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

void ThinkingLink::startSession(SessionSlot *slotPtr) {
    SessionSlot &slot = *slotPtr;
    if (!m_engine) return;
    const std::string entry = m_engine->entry_path();
    if (entry.empty() || !QFile::exists(QString::fromStdString(entry))) {
        emit sessionEvent(QStringLiteral("link_error"),
                          QVariantMap{{"message", QStringLiteral("thinking entry not found: %1")
                                                      .arg(QString::fromStdString(entry))}});
        emit queueReady(QVariantList{});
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
    // 系统提示环境段（专业化改造 commit 3/3）：platform / shell / 项目元数据。运行引擎
    //（QuickJS capabilities）无平台/宿主原语，按最小侵入走 config 通道由宿主下发；
    // 空值业务侧整行省略（cfg 可选字段，缺省零行为变化）。shell 读进程环境 SHELL（
    // Windows 无此变量 → 行省略）；项目元数据从 stateRoot 的 registry/projects.json
    // 解析（容器 cwd → membership → 项目 roots），解析不到（聊天容器/缺文件）不注入。
    config["platform"] =
        (QSysInfo::productType() + QLatin1Char('-') + QSysInfo::currentCpuArchitecture())
            .toStdString();
    const QString shellEnv = qEnvironmentVariable("SHELL");
    if (!shellEnv.isEmpty()) config["shell"] = shellEnv.toStdString();
    const ProjectMeta projectMeta = ResolveProjectMeta(slot.workspaceRoot);
    if (!projectMeta.root.isEmpty()) {
        config["projectRoot"] = projectMeta.root.toStdString();
        if (!projectMeta.dirs.isEmpty())
            config["projectDirs"] = projectMeta.dirs.join(QLatin1Char(',')).toStdString();
    }
    // 审批模式（P3a，方案 §3.3）：STEER_THINKING_APPROVAL=ask 启用交互审批（业务
    // ApprovalGate 发 control_request 经 event 信号外发，approve 命令回流决策）；
    // 缺省 sandbox 围栏内自动放行（默认模式零行为变化）。open() 冻结契约签名不变。
    const QString approval = qEnvironmentVariable("STEER_THINKING_APPROVAL");
    if (!approval.isEmpty()) config["approval"] = approval.toStdString();
    // 宿主路径配置（OpenCode 模型缓存 rw、Pi 配置目录 ro、zu CLI）；OpenCode 凭证
    // 走授予凭证库寻址名（opencodeAuthStore，库路径经 granted_stores 下发，与
    // opencode CLI 共享 SQLite credential 表）。空路径不注入（业务按缺省处理）。
    if (!m_opencodeAuthDbPath.isEmpty()) config["opencodeAuthStore"] = "opencode";
    if (!m_opencodeModelsCachePath.isEmpty())
        config["opencodeModelsCachePath"] = m_opencodeModelsCachePath.toStdString();
    if (!m_piAgentDir.isEmpty()) config["piAgentDir"] = m_piAgentDir.toStdString();
    if (!m_zuBinaryPath.isEmpty()) config["zuBinaryPath"] = m_zuBinaryPath.toStdString();
    // 凭证材料（env OPENCODE_API_KEY / OPENCODE_AUTH_CONTENT）：非空才注入，只走
    // config 通道，绝不日志/事件透出。
    if (!m_opencodeApiKey.isEmpty()) config["opencodeApiKey"] = m_opencodeApiKey.toStdString();
    if (!m_opencodeAuthContent.isEmpty())
        config["opencodeAuthContent"] = m_opencodeAuthContent.toStdString();
    // 端点覆盖（仅测试/特殊部署经 env 注入；不设则业务用缺省端点）。
    if (!m_opencodeGoBase.isEmpty()) config["opencodeGoBase"] = m_opencodeGoBase.toStdString();
    if (!m_opencodeZenBase.isEmpty()) config["opencodeZenBase"] = m_opencodeZenBase.toStdString();

    // sink（worker 线程回调，契约见 harness.h EventSink）：只抽取 delta 文本 + 入队 +
    // 一次 queued 唤醒，立即返回。JSON 抽取为小负载解析，符合「尽快返回」。
    harness::SessionOptions options;
    // 会话级宿主授予面（engine:granted 独立能力面）：OpenCode 凭证库（SQLite，
    // GrantedStore rw，与 opencode CLI 共享）与模型缓存文件授予 rw；Pi 配置四文件
    // 授予 ro（engine:fs 不因授予放行；目录写保护根仍由 SetWriteProtectedRoots 管）。
    // 只填非空路径。
    auto grant = [&options](const QString &path, harness::GrantedFile::Mode mode) {
        if (!path.isEmpty())
            options.granted_files.push_back(harness::GrantedFile{path.toStdString(), mode});
    };
    if (!m_opencodeAuthDbPath.isEmpty()) {
        options.granted_stores.push_back(
            harness::GrantedStore{"opencode", m_opencodeAuthDbPath.toStdString(),
                                  harness::GrantedStore::Mode::kReadWrite});
    }
    grant(m_opencodeModelsCachePath, harness::GrantedFile::Mode::kReadWrite);
    if (!m_piAgentDir.isEmpty()) {
        const QString base = m_piAgentDir + QLatin1Char('/');
        for (const char *name : {"models.json", "auth.json", "settings.json", "models-store.json"})
            grant(base + QLatin1String(name), harness::GrantedFile::Mode::kReadOnly);
    }
    SessionSlot *sinkSlot = &slot;
    options.sink = [this, sinkSlot](std::string_view type, std::string_view payload) {
        const std::string t(type);
        const std::string p(payload);
        std::string text;
        if (t == "message_update" || t == "reasoning_update") text = extractDelta(p).toStdString();
        sinkSlot->frame.Push(t, std::move(text), p);
        bool expected = false;
        if (m_kickPending.compare_exchange_strong(expected, true)) {
            QMetaObject::invokeMethod(this, &ThinkingLink::drainFrame, Qt::QueuedConnection);
        }
    };

    slot.handle = m_engine->StartEntry(config, options);
    if (slot.handle == nullptr) {
        emit sessionEvent(QStringLiteral("link_error"),
                          QVariantMap{{"message", QStringLiteral("StartEntry failed (entry: %1)")
                                                      .arg(QString::fromStdString(entry))}});
        emit queueReady(QVariantList{});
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
            if (active && applyState(&slot, type, active, m_shown)) emitStateChanged();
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
                if (active) emit queueReady(queuePayloadToList(e.payload));
                continue;
            }
            if (active) emit sessionEvent(type, payloadToVariant(e.payload));
            // 非活跃槽位：状态已静默应用（busy/unread），事件不外发——落盘 JSONL
            // 权威，重绑定走快照（方案 §7 背压同源语义，头文件「多活会话」节）。
        }
        const quint64 dropped = slot.frame.dropped();
        if (active && dropped != slot.droppedReported) {
            // 背压计数告警（方案 §7）：增量一次性透出，UI 断档走 snapshot resync。
            emit sessionEvent(
                QStringLiteral("backpressure"),
                QVariantMap{{"dropped", static_cast<qint64>(dropped - slot.droppedReported)},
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
    } else if (type == QLatin1String("error") || type == QLatin1String("fatal") ||
               type == QLatin1String("link_error")) {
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
        if ((slot->handle == nullptr && slot->failed) ||
            (slot->handle != nullptr && slot->handle->entry_settled())) {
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
    // 业务广告命令入缓存（跨会话静态清单；requestCommands 命中后不再走往返）。
    m_advertisedCommands.clear();
    const QVariantList items = map.value("items").toList();
    for (const QVariant &item : items) {
        const QVariantMap row = item.toMap();
        if (!row.value("name").toString().isEmpty()) m_advertisedCommands.append(row);
    }
    emit commandsReady(mergedCommands());
}

QVariantList ThinkingLink::mergedCommands() const {
    QVariantList merged = m_localCommands;
    QStringList localNames;
    for (const QVariant &c : merged) localNames << c.toMap().value("name").toString();
    for (const QVariant &item : m_advertisedCommands) {
        const QString name = item.toMap().value("name").toString();
        if (!name.isEmpty() && !localNames.contains(name)) {
            merged.append(item.toMap());
            localNames << name;
        }
    }
    return merged;
}

void ThinkingLink::copyToClipboard(const QString &text) {
    if (QClipboard *clip = QGuiApplication::clipboard()) clip->setText(text, QClipboard::Clipboard);
}

void ThinkingLink::pushCommand(const QString &json) {
    if (m_active != nullptr && m_active->handle != nullptr)
        m_active->handle->PostCommand(json.toStdString());
}

void ThinkingLink::sendUser(const QString &text, const QVariant &quotes) {
    if (text.trimmed() == QLatin1String("/login")) {
        // `/login` 本地命令化：不产生 user 行/agent 轮，直接拉业务登录表单。
        requestLogin();
        return;
    }
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("user_message"));
    cmd.insert("text", text);
    if (quotes.canConvert<QVariantList>()) {
        // UI 篇 §10 schema：[{text, comment, source{rowId, blockId, start, end}, anchors?}]
        // 原样随 user_message 注入，引用块 prompt 装配归业务（dispatch.ts 透传）。
        QJsonArray arr;
        for (const QVariant &q : quotes.toList()) arr.append(QJsonValue::fromVariant(q));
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
    // 语义同 sendUser。`/login` 同 sendUser 拦截为本地登录命令。
    if (text.trimmed() == QLatin1String("/login")) {
        requestLogin();
        return;
    }
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("send"));
    cmd.insert("text", text);
    cmd.insert("mode", mode);
    if (quotes.canConvert<QVariantList>()) {
        QJsonArray arr;
        for (const QVariant &q : quotes.toList()) arr.append(QJsonValue::fromVariant(q));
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

void ThinkingLink::queueReorder(const QString &id, const QString &beforeId) {
    // 同泳道重排：{cmd:"queue_reorder", id, beforeId?}；beforeId 空串不插字段 = 泳道尾。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("queue_reorder"));
    cmd.insert("id", id);
    if (!beforeId.isEmpty()) cmd.insert("beforeId", beforeId);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::queueClear() { pushCommand(QStringLiteral(R"({"cmd":"queue_clear"})")); }

void ThinkingLink::queueSendNow(const QString &id) {
    // 立即发送某条：运行态摘条目+打断+预约新 turn；空闲直发新 turn（业务 dispatch 原子）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("queue_send_now"));
    cmd.insert("id", id);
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
    if (!fromRowId.isEmpty()) cmd.insert("fromRowId", fromRowId);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::rewindFiles(const QString &turnId, const QVariant &paths) {
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("rewind_files"));
    cmd.insert("turnId", turnId);
    if (paths.canConvert<QVariantList>()) {
        // paths 过滤清单（null/空 = 检查点全量恢复；业务侧按围栏断言逐路径校验）。
        QJsonArray arr;
        for (const QVariant &p : paths.toList()) arr.append(QJsonValue::fromVariant(p));
        cmd.insert("paths", arr);
    }
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::requestCommands() {
    // 缓存命中：业务广告命令为静态清单，直发本地+业务合并面，不做 get_commands
    // 往返（避免本地-only 应答先答、合并应答被 suggest 源丢弃的竞态——登录等
    // 业务命令自此在首路应答就可见）。未命中走原路径：本地五条内建立即回（契约
    // 保留）+ get_commands 到业务，回执经 emitCommandsMerged 入缓存并合并补发。
    if (!m_advertisedCommands.isEmpty()) {
        emit commandsReady(mergedCommands());
        return;
    }
    emit commandsReady(m_localCommands);
    pushCommand(QStringLiteral(R"({"cmd":"get_commands"})"));
}

void ThinkingLink::setApprovalMode(const QString &mode) {
    // 审批模式运行期切换（P3 泳道 J，方案 §3.3 ApprovalGate）：合法档 = ask/sandbox
    //（dispatch set_approval 校验同口径）。三档纪律统一（N-6，评审 B1 裁决，与
    // setAccessMode/setEffort 同口径）：非法入参严格 return 保持原值，不静默归一
    // 覆盖现值；同值幂等不重发命令。QML 调用面只传合法枚举（已核）。
    if (mode != QLatin1String("ask") && mode != QLatin1String("sandbox")) return;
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
    if (mode != QLatin1String("full") && mode != QLatin1String("sandbox")) return;
    if (mode == m_accessMode) return;
    m_accessMode = mode;
    emit accessModeChanged();
    // 围栏 toggle（宿主资产，直调世界）：sandbox = fence 开（现状）；full = fence 关
    //（读/写/Exec cwd 不再 workspace confinement——OS 权限仍为界，非 OS 沙箱）。
    // Pi 配置写保护根在世界内部恒守（full 仍拒写）；key/凭据面不受影响。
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
    if (level != QLatin1String("off") && level != QLatin1String("low") &&
        level != QLatin1String("medium") && level != QLatin1String("high") &&
        level != QLatin1String("max"))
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

void ThinkingLink::requestModelsFor(const QString &source) {
    // 模型清单（OpenCode 缓存 + Pi 源）：{cmd:"get_models", source} → 业务
    // dispatch，回执经 models 事件（既有 sessionEvent 信号）外发。source 空缺省 thinking。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("get_models"));
    cmd.insert("source", source.isEmpty() ? QStringLiteral("thinking") : source);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::requestLogin() {
    // 登录表单入口：{cmd:"login"} → 业务 dispatch → login 事件（state=form）。
    pushCommand(QStringLiteral(R"({"cmd":"login"})"));
}

void ThinkingLink::loginSelect(const QString &provider) {
    // OpenCode device flow 起点：{cmd:"login_select", provider} → code/success/error 事件。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("login_select"));
    cmd.insert("provider", provider);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::loginCancel() {
    // 取消在途 device flow：{cmd:"login_cancel"} → cancelled 事件（如有在途）。
    pushCommand(QStringLiteral(R"({"cmd":"login_cancel"})"));
}

void ThinkingLink::loginApiKey(const QString &provider, const QString &key) {
    // API key 登录：{cmd:"login_api_key", provider, key} → 业务校验并落盘 auth.json +
    // 目录刷新；key 仅走命令通道，绝不日志/事件透出。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("login_api_key"));
    cmd.insert("provider", provider);
    cmd.insert("key", key);
    pushCommand(QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact)));
}

void ThinkingLink::requestUsage() {
    // Go 订阅用量：{cmd:"get_usage"} → opencode_usage 事件（既有 sessionEvent 信号）。
    pushCommand(QStringLiteral(R"({"cmd":"get_usage"})"));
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
    // 业务广告命令缓存随入口代际失效：热更新后的 agent.ts 可能变更静态清单
    //（requestCommands 缓存命中不再发 get_commands——旧清单会一直发到重启）。
    m_advertisedCommands.clear();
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
                emit sessionEvent(
                    QStringLiteral("link_error"),
                    QVariantMap{{"message",
                                 QStringLiteral("HotReload failed (entry: %1)").arg(entryPath)}});
            }
        }
    }
    emitStateChanged();
}
