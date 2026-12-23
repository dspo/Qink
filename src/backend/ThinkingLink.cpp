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

QString SessionJsonlPath(const QString &root, const QString &id) {
    return root + QLatin1String(kSessionsDir) + id + QLatin1String(".jsonl");
}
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
            {"images", o.value("images").toArray().toVariantList()},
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

// quotes（UI 篇 §10 schema 数组 [{text, comment, source{rowId, blockId, start, end},
// anchors?}]）随 user_message / send 原样注入业务（dispatch.ts 透传）；非数组不插字段。
void InsertQuotes(QJsonObject *cmd, const QVariant &quotes) {
    if (!quotes.canConvert<QVariantList>()) return;
    QJsonArray arr;
    for (const QVariant &q : quotes.toList()) arr.append(QJsonValue::fromVariant(q));
    cmd->insert("quotes", arr);
}

// images（issues-1222 #3）：[{type:"image", data:<base64>, mimeType}] 随 user_message /
// steer / follow_up / send 注入业务（dispatch.parseImages 形状守卫）；空/非数组不插字段——
// 无图命令 JSON 与既有逐字节一致（硬约束）。
void InsertImages(QJsonObject *cmd, const QVariant &images) {
    if (!images.canConvert<QVariantList>()) return;
    const QVariantList list = images.toList();
    if (list.isEmpty()) return;
    QJsonArray arr;
    for (const QVariant &img : list) arr.append(QJsonValue::fromVariant(img));
    cmd->insert("images", arr);
}

QJsonObject ParseCmd(const char *json) {
    return QJsonDocument::fromJson(QByteArray(json)).object();
}

QString CmdJson(const QJsonObject &cmd) {
    return QString::fromUtf8(QJsonDocument(cmd).toJson(QJsonDocument::Compact));
}

void CopyToClipboard(const QString &text) {
    if (QClipboard *clip = QGuiApplication::clipboard()) clip->setText(text, QClipboard::Clipboard);
}

}  // namespace

// ---- 每会话端点（real；契约见 ThinkingSession.h）----
// ThinkingLinkSession：ThinkingLink 的每会话端点。方法按 m_id 定位槽位投递——在哪个
// sheet 输入就进哪个会话。用户意图类命令（发送 / 立即发送 / 行级动作）在槽位已被
// 扫除（会话落定）时先同 id 重开（requireSlot：快照续写同一 JSONL），不再静默丢
// 消息；查询类命令无会话即 no-op（requestCommands 仍以本地清单应答，suggest 面的
// 待答回调不悬空）。信号全部由 ThinkingLink 在合帧 tick / 状态翻转时发到本端点。
// 三档真源（审批 / 访问 / 推理力度）是进程级：属性读 link 真源，切换经 link 广播
// 到全部在途会话并翻转各端点 NOTIFY。无 Q_OBJECT：信号与 Q_PROPERTY 全在基类，
// 虚函数经基类元对象动态分派。
class ThinkingLinkSession : public ThinkingSession {
public:
    ThinkingLinkSession(ThinkingLink *link, QString sessionId)
        : ThinkingSession(link), m_link(link), m_id(std::move(sessionId)) {}

    QString sessionId() const override { return m_id; }
    // workspaceRoot 随 attach 刷新（同 id 重开时 requireSlot 用）
    void setWorkspaceRoot(const QString &root) { m_root = root; }
    [[nodiscard]] const QString &workspaceRoot() const { return m_root; }
    // 开会失败文案（mkpath / 入口缺失 / StartEntry）：deliverAttached 取走并外发恰一次
    void setLinkError(const QString &message) { m_linkError = message; }
    QString takeLinkError() { return std::exchange(m_linkError, QString()); }
    QString approvalMode() const override { return m_link->m_approvalMode; }
    QString accessMode() const override { return m_link->m_accessMode; }
    QString effort() const override { return m_link->m_effort; }
    void setApprovalMode(const QString &mode) override { m_link->setApprovalMode(mode); }
    void setAccessMode(const QString &mode) override { m_link->setAccessMode(mode); }
    void setEffort(const QString &level) override { m_link->setEffort(level); }

    // ---- 冻结契约：方法面 ----
    void sendUser(const QVariant &text, const QVariant &quotes) override {
        const QString textValue = text.toString();
        if (textValue.trimmed() == QLatin1String("/login")) {
            requestLogin();  // `/login` 本地命令化：不产生 user 行/agent 轮
            return;
        }
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("user_message"));
        cmd.insert("text", textValue);
        InsertQuotes(&cmd, quotes);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void steer(const QString &text) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("steer"));
        cmd.insert("text", text);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    // ---- 带图发送面（issues-1222 #3 段一）：与上面四个冻结方法同槽位/同命令，仅多携
    // images 键（空数组 → 不插键，JSON 与无图版逐字节一致）。形状校验归业务
    // dispatch.parseImages（非法形状 → invalid_images 拒绝，不静默丢图）。
    void sendUserWithImages(const QVariant &text, const QVariant &quotes,
                            const QVariant &images) override {
        const QString textValue = text.toString();
        if (textValue.trimmed() == QLatin1String("/login")) {
            requestLogin();
            return;
        }
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("user_message"));
        cmd.insert("text", textValue);
        InsertQuotes(&cmd, quotes);
        InsertImages(&cmd, images);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void steerWithImages(const QString &text, const QVariant &images) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("steer"));
        cmd.insert("text", text);
        InsertImages(&cmd, images);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void followUpWithImages(const QString &text, const QVariant &images) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("follow_up"));
        cmd.insert("text", text);
        InsertImages(&cmd, images);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void sendWithModeWithImages(const QString &text, const QString &mode, const QVariant &quotes,
                                const QVariant &images) override {
        if (text.trimmed() == QLatin1String("/login")) {
            requestLogin();
            return;
        }
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("send"));
        cmd.insert("text", text);
        cmd.insert("mode", mode);
        InsertQuotes(&cmd, quotes);
        InsertImages(&cmd, images);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void followUp(const QString &text) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("follow_up"));
        cmd.insert("text", text);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    // 发送三模式：{cmd:"send", text, mode, quotes} → 业务 dispatch（interrupt = 运行态
    // abort + 落定后新 turn；steer = steering 队列；queue = follow-up 队列 / 空闲新 turn）。
    void sendWithMode(const QString &text, const QString &mode, const QVariant &quotes) override {
        if (text.trimmed() == QLatin1String("/login")) {
            requestLogin();
            return;
        }
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("send"));
        cmd.insert("text", text);
        cmd.insert("mode", mode);
        InsertQuotes(&cmd, quotes);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void abort(const QString &reason) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("abort"));
        cmd.insert("reason", reason);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    // 审批决策回流（P3a）：PostCommand{cmd:"approve", id, decision} → ApprovalGate.resolve。
    void approve(const QString &id, const QString &decision) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("approve"));
        cmd.insert("id", id);
        cmd.insert("decision", decision);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    // suggest `/` 源：缓存命中直发合并面（避免本地-only 先答的竞态）；未命中先发本地
    // 五条 + get_commands 到业务，回执经 ThinkingLink::emitCommandsMerged 合并补发。
    void requestCommands() override {
        if (!m_link->m_advertisedCommands.isEmpty()) {
            commandsReady(m_link->mergedCommands());
            return;
        }
        commandsReady(m_link->m_localCommands);
        m_link->pushCommand(m_link->slotById(m_id), ParseCmd(R"({"cmd":"get_commands"})"));
    }

    void requestFiles(const QString &query) override { m_link->requestFilesFor(this, query); }

    // 快照投递请求（sheet 在绑定落定后的下一轮事件循环调用；attach 自身不投递）
    void requestSnapshot() override { m_link->deliverAttached(m_id); }

    // 会话收尾：RequestAbort("sheet_close") + close 命令（业务响应后入口落定，槽位由
    // tick 扫除并停机回收 worker；恢复期以同一 sessionId 重 attach 走快照续跑）。
    void close() override { m_link->closeSession(m_link->slotById(m_id)); }

    // 强释兜底（SheetLifecycle.forceHook）：只回收本会话。
    void forceClose() override {
        if (auto *slot = m_link->slotById(m_id)) m_link->forceCloseSession(slot);
    }

    // 可见性注入：unread = 不可见期间轮次收尾；可见即清。
    void notifyShown(bool shown) override { m_link->notifySlot(m_link->slotById(m_id), shown); }

    // ---- queue 面板运维面（命令语义见 ThinkingLink.h）----
    void requestQueue() override {
        m_link->pushCommand(m_link->slotById(m_id), ParseCmd(R"({"cmd":"queue_list"})"));
    }

    void queueRemove(const QString &id) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("queue_remove"));
        cmd.insert("id", id);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void queueSetMode(const QString &id, const QString &mode) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("queue_set_mode"));
        cmd.insert("id", id);
        cmd.insert("mode", mode);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void queueReorder(const QString &id, const QString &beforeId) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("queue_reorder"));
        cmd.insert("id", id);
        if (!beforeId.isEmpty()) cmd.insert("beforeId", beforeId);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void queueClear() override {
        m_link->pushCommand(m_link->slotById(m_id), ParseCmd(R"({"cmd":"queue_clear"})"));
    }

    // 立即发送某条：运行态摘条目+打断+预约新 turn；空闲直发新 turn。
    void queueSendNow(const QString &id) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("queue_send_now"));
        cmd.insert("id", id);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    // ---- edit / retry / fork / rewind（回执语义见 ThinkingLink.h）----
    void editUserRow(const QString &rowId, const QString &newText) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("edit_user"));
        cmd.insert("rowId", rowId);
        cmd.insert("newText", newText);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void retryTurn(const QString &turnId) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("retry_turn"));
        cmd.insert("turnId", turnId);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void forkFromRow(const QString &fromRowId) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("fork_session"));
        // 空串 = 「全量副本」语义——不插字段（插了空串 dispatch 会当显式截断点解析）
        if (!fromRowId.isEmpty()) cmd.insert("fromRowId", fromRowId);
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    void rewindFiles(const QString &turnId, const QVariant &paths) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("rewind_files"));
        cmd.insert("turnId", turnId);
        if (paths.canConvert<QVariantList>()) {
            QJsonArray arr;
            for (const QVariant &p : paths.toList()) arr.append(QJsonValue::fromVariant(p));
            cmd.insert("paths", arr);
        }
        m_link->pushCommand(m_link->requireSlot(m_id, m_root), cmd);
    }

    // ---- 模型 / 登录 / 用量（回执经 event 信号外发；无会话 no-op）----
    void copyToClipboard(const QString &text) override { CopyToClipboard(text); }

    void requestModelsFor(const QString &source) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("get_models"));
        cmd.insert("source", source.isEmpty() ? QStringLiteral("thinking") : source);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void requestLogin() override {
        m_link->pushCommand(m_link->slotById(m_id), ParseCmd(R"({"cmd":"login"})"));
    }

    void loginSelect(const QString &provider) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("login_select"));
        cmd.insert("provider", provider);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void loginCancel() override {
        m_link->pushCommand(m_link->slotById(m_id), ParseCmd(R"({"cmd":"login_cancel"})"));
    }

    // key 只走命令通道，绝不日志/事件透出。
    void loginApiKey(const QString &provider, const QString &key) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("login_api_key"));
        cmd.insert("provider", provider);
        cmd.insert("key", key);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

    void requestUsage() override {
        m_link->pushCommand(m_link->slotById(m_id), ParseCmd(R"({"cmd":"get_usage"})"));
    }

    void setModel(const QString &provider, const QString &modelId) override {
        QJsonObject cmd;
        cmd.insert("cmd", QStringLiteral("set_model"));
        cmd.insert("provider", provider);
        cmd.insert("model", modelId);
        m_link->pushCommand(m_link->slotById(m_id), cmd);
    }

private:
    friend class ThinkingLink;
    ThinkingLink *m_link;
    const QString m_id;
    QString m_root;          // workspaceRoot（requireSlot 同 id 重开用；attach 时刷新）
    QString m_linkError;     // 待投递的开会失败文案（仅主线程访问）
    quint64 m_filesGen = 0;  // requestFiles 取消代际（仅主线程访问）
};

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
    // 遗留面：等价 attach（遗留目标随之切换），快照/三态**同步**投递（契约测试与
    // 自检探针依赖 open 返回即到）；不返回端点。
    const QString id = sessionId.isEmpty() ? mintSessionId() : sessionId;
    ThinkingLinkSession *endpoint = endpointFor(id);
    endpoint->setWorkspaceRoot(workspaceRoot);
    (void)openSlot(id, workspaceRoot, endpoint);
    deliverAttached(id);
}

ThinkingSession *ThinkingLink::attach(const QString &sessionId, const QString &workspaceRoot) {
    // 不投递快照/三态（见头文件「attach 自身不投递」）：sheet 在下一轮事件循环调
    // 端点 requestSnapshot() 同步投递；窗口内到达的实时帧照常外发（无帧被弃）。
    const QString id = sessionId.isEmpty() ? mintSessionId() : sessionId;
    ThinkingLinkSession *endpoint = endpointFor(id);
    endpoint->setWorkspaceRoot(workspaceRoot);
    (void)openSlot(id, workspaceRoot, endpoint);
    return endpoint;
}

// 槽位就绪：在途会话重绑定（弃缓冲续跑）；已落定/不存在 → 新开槽（快照 + 重启
// 入口，append-only 续写同一 JSONL）。不投递快照/三态（时序归调用方：open /
// requireSlot 同步、attach 由 sheet 下一轮事件循环 requestSnapshot）。返回槽位（永非
// 空——mkpath/StartEntry 失败文案记在端点上，槽位置 failed 后由 tick 扫除）。
ThinkingLink::SessionSlot *ThinkingLink::openSlot(const QString &id, const QString &workspaceRoot,
                                                  ThinkingLinkSession *endpoint) {
    ensureWorld(workspaceRoot);
    if (auto it = m_sessions.find(id); it != m_sessions.end()) {
        SessionSlot *existing = it->second.get();
        const bool alive = existing->handle != nullptr && !existing->handle->entry_settled();
        if (alive) {
            // 重绑定（断档 resync）：在途会话不动。先弃缓冲（缓冲里的事件或已落盘
            // ——快照已含，或属在途 delta——由 message_end 全文收敛），续走实时帧。
            m_active = existing;
            (void)existing->frame.DrainCoalesced();
            m_tick->start();
            return existing;
        }
        // 已落定/未起会话：清槽重开（恢复演练路径）。
        closeSlot(existing);
        if (m_active == existing) m_active = nullptr;
        m_sessions.erase(it);
    }

    ensureEngine();
    auto slot = std::make_unique<SessionSlot>();
    slot->id = id;
    slot->workspaceRoot = workspaceRoot;
    slot->jsonlPath = SessionJsonlPath(workspaceRoot, id);
    slot->endpoint = endpoint;
    SessionSlot *slotPtr = slot.get();
    m_sessions.emplace(id, std::move(slot));
    m_active = slotPtr;
    // 会话目录首建（真机审查：jsonl::Append 只 O_CREAT 不建父目录，CLI 路径有
    // mkpath 而链接路径没有——目录缺失时业务首条落盘即 fatal、转录空挂横幅）。
    const QString sessionsDir = QFileInfo(slotPtr->jsonlPath).absolutePath();
    if (!QDir().mkpath(sessionsDir)) {
        slotPtr->failed = true;
        endpoint->setLinkError(QStringLiteral("sessions dir create failed: %1").arg(sessionsDir));
        m_tick->start();  // 失败槽由 tick 的 sweepSettled 回收（文案在端点上，投递不依赖槽位）
        return slotPtr;
    }
    startSession(slotPtr);
    m_tick->start();
    return slotPtr;
}

// 投递：快照（JSONL 现读）→ 链路错误（link_error 事件 + 空队列快照）→ 三态。同步
// 发射：open / requireSlot 在绑定早已落场的调用栈里，requestSnapshot 由 sheet 在
// 绑定落定后的下一轮事件循环调用。开会失败文案记在端点（失败槽可能已被扫除），
// 此处取走恰一次外发并补发 failed 三态；槽位在场的三态由槽位给。
void ThinkingLink::deliverAttached(const QString &id) {
    ThinkingLinkSession *endpoint = m_endpoints.contains(id) ? m_endpoints.at(id) : nullptr;
    if (endpoint == nullptr) return;
    SessionSlot *slot = slotById(id);
    const QString jsonlPath =
        slot != nullptr ? slot->jsonlPath : SessionJsonlPath(endpoint->workspaceRoot(), id);
    emitSnapshot(endpoint, id, jsonlPath);
    const QString linkError = endpoint->takeLinkError();
    if (!linkError.isEmpty()) {
        emit endpoint->event(QStringLiteral("link_error"), QVariantMap{{"message", linkError}});
        emit endpoint->queueReady(QVariantList{});
    }
    if (slot != nullptr)
        emitSlotState(slot);
    else if (!linkError.isEmpty())
        emit endpoint->stateChanged(false, false, true);
}

ThinkingLink::SessionSlot *ThinkingLink::slotById(const QString &sessionId) {
    const auto it = m_sessions.find(sessionId);
    return it != m_sessions.end() ? it->second.get() : nullptr;
}

ThinkingLink::SessionSlot *ThinkingLink::requireSlot(const QString &sessionId,
                                                     const QString &workspaceRoot) {
    if (SessionSlot *slot = slotById(sessionId); slot != nullptr) return slot;
    // 槽位已扫除（会话落定 / 强释后 sheet 仍在）：同 id 重开——快照续写同一 JSONL，
    // 入口重启后再投递命令（StartEntry 返回即 onCommand 已注册）。快照**同步**投递
    //（sheet 已在场上、绑定早已落定）：先于随后投递的命令，新 user 行不会既在快照
    // 又以实时事件到达（rowId 不同，归约器不会去重）。
    ThinkingLinkSession *endpoint = endpointFor(sessionId);
    endpoint->setWorkspaceRoot(workspaceRoot);
    (void)openSlot(sessionId, workspaceRoot, endpoint);
    deliverAttached(sessionId);
    return slotById(sessionId);
}

ThinkingLinkSession *ThinkingLink::endpointFor(const QString &sessionId) {
    if (const auto it = m_endpoints.find(sessionId); it != m_endpoints.end()) return it->second;
    // 端点归本单例所有（QObject 子对象）：槽位扫除后 sheet 仍持有有效指针，再
    // attach 同 id 复用；遗留面信号从端点转发（forwardLegacy）。
    auto *endpoint = steer::boundary::qt::createQt<ThinkingLinkSession>(this, sessionId);
    m_endpoints.emplace(sessionId, endpoint);
    forwardLegacy(endpoint);
    return endpoint;
}

bool ThinkingLink::isLegacyTarget(const ThinkingSession *endpoint) const {
    return m_active != nullptr && m_active->endpoint == endpoint;
}

void ThinkingLink::forwardLegacy(ThinkingSession *endpoint) {
    // 遗留面信号 = 遗留目标端点的同名信号转发（端点在本单例析构前常驻，裸指针安全）。
    // `event` 与 QObject::event 重载同名（QML 契约名）：取信号地址须消歧。
    void (ThinkingSession::*eventSignal)(const QString &, const QVariant &) =
        &ThinkingSession::event;
    connect(endpoint, eventSignal, this,
            [this, endpoint](const QString &type, const QVariant &payload) {
                if (isLegacyTarget(endpoint)) emit sessionEvent(type, payload);
            });
    connect(endpoint, &ThinkingSession::snapshotReady, this,
            [this, endpoint](const QString &sid, const QVariant &entries) {
                if (isLegacyTarget(endpoint)) emit snapshotReady(sid, entries);
            });
    connect(endpoint, &ThinkingSession::stateChanged, this,
            [this, endpoint](bool busy, bool unread, bool failed) {
                if (isLegacyTarget(endpoint)) emit stateChanged(busy, unread, failed);
            });
    connect(endpoint, &ThinkingSession::commandsReady, this,
            [this, endpoint](const QVariantList &list) {
                if (isLegacyTarget(endpoint)) emit commandsReady(list);
            });
    connect(endpoint, &ThinkingSession::filesReady, this,
            [this, endpoint](const QString &query, const QVariantList &list) {
                if (isLegacyTarget(endpoint)) emit filesReady(query, list);
            });
    connect(endpoint, &ThinkingSession::queueReady, this,
            [this, endpoint](const QVariantList &list) {
                if (isLegacyTarget(endpoint)) emit queueReady(list);
            });
}

void ThinkingLink::emitSlotState(SessionSlot *slot) {
    if (slot->endpoint != nullptr)
        emit slot->endpoint->stateChanged(slot->busy, slot->unread, slot->failed);
}

void ThinkingLink::emitSnapshot(ThinkingSession *endpoint, const QString &id,
                                const QString &jsonlPath) {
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
    emit endpoint->snapshotReady(id, entries);
}

void ThinkingLink::startSession(SessionSlot *slotPtr) {
    SessionSlot &slot = *slotPtr;
    if (!m_engine) return;
    const std::string entry = m_engine->entry_path();
    if (entry.empty() || !QFile::exists(QString::fromStdString(entry))) {
        // 失败文案只记端点：deliverAttached 是唯一发射点（open 同步 / 端点
        // requestSnapshot 各恰一次；attach 同步发射会在 sheet 绑定落定前丢失）。
        slot.failed = true;
        slot.endpoint->setLinkError(
            QStringLiteral("thinking entry not found: %1").arg(QString::fromStdString(entry)));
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
        slot.failed = true;
        slot.endpoint->setLinkError(
            QStringLiteral("StartEntry failed (entry: %1)").arg(QString::fromStdString(entry)));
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
        auto events = slot.frame.DrainCoalesced();
        for (auto &e : events) {
            const QString type = QString::fromStdString(e.type);
            // 状态三态翻转即发（busy = agent_start..agent_end 映射是冻结契约信号，
            // sheet 发送区三态 / handle 靠它；后台 sheet 同样收到——侧栏徽标跨容器正确）。
            if (applyState(&slot, type)) emitSlotState(&slot);
            if (type == QLatin1String("commands")) {
                // 业务广告命令回执（get_commands 应答）：合并去重后补发 commandsReady。
                emitCommandsMerged(slot.endpoint, e.payload);
                continue;
            }
            if (type == QLatin1String("queue")) {
                // P3-H queue 面板：dispatch 入队/改写/摘除与 drain 后推的待发快照。
                emit slot.endpoint->queueReady(queuePayloadToList(e.payload));
                continue;
            }
            emit slot.endpoint->event(type, payloadToVariant(e.payload));
        }
        const quint64 dropped = slot.frame.dropped();
        if (dropped != slot.droppedReported) {
            // 背压计数告警（方案 §7）：增量一次性透出，UI 断档走 snapshot resync。
            emit slot.endpoint->event(
                QStringLiteral("backpressure"),
                QVariantMap{{"dropped", static_cast<qint64>(dropped - slot.droppedReported)},
                            {"total", static_cast<qint64>(dropped)}});
            slot.droppedReported = dropped;
        }
    }
    sweepSettled();
}

bool ThinkingLink::applyState(SessionSlot *slotPtr, const QString &type) {
    SessionSlot &slot = *slotPtr;
    const bool busyBefore = slot.busy;
    const bool failedBefore = slot.failed;
    const bool unreadBefore = slot.unread;
    if (type == QLatin1String("agent_start")) {
        slot.busy = true;
        slot.failed = false;
    } else if (type == QLatin1String("agent_end")) {
        slot.busy = false;
        if (!slot.shown) slot.unread = true;  // 后台收尾：新动静待阅
    } else if (type == QLatin1String("aborted")) {
        slot.busy = false;  // 用户取消不算 failed（error/fatal 才是失败分类）
    } else if (type == QLatin1String("error") || type == QLatin1String("fatal") ||
               type == QLatin1String("link_error")) {
        slot.busy = false;
        slot.failed = true;
    }
    return slot.busy != busyBefore || slot.failed != failedBefore || slot.unread != unreadBefore;
}

void ThinkingLink::sweepSettled() {
    bool removedActive = false;
    for (auto it = m_sessions.begin(); it != m_sessions.end();) {
        SessionSlot *slot = it->second.get();
        // 落定后业务不再 emit（worker 线程 happens-before），槽位可安全回收（停机回收
        // 该会话专属 worker：join + 释放 QuickJS runtime，SpawnedProcess 随 finalizer
        // Kill）；缓冲残尾已在本 tick 上文排空。mkpath 失败槽（handle=null、failed）
        // 无业务落定信号，一并回收（否则 activeSessions 永不归零）。
        if (slot->handle == nullptr || slot->handle->entry_settled()) {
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
    if (slot.handle == nullptr) return;
    if (m_world) m_world->UnbindThreadRoot(slot.handle->worker_thread_id());
    // 单会话停机回收（Engine::StopSession）：worker join + runtime 释放；落定会话的
    // 线程与 QuickJS 堆不再常驻到 Engine 析构。
    if (m_engine) m_engine->StopSession(slot.handle);
    slot.handle = nullptr;
}

void ThinkingLink::emitStateChanged() {
    // 遗留面：遗留目标的三态（目标切空时发 false 三态）。
    if (m_active != nullptr)
        emit stateChanged(m_active->busy, m_active->unread, m_active->failed);
    else
        emit stateChanged(false, false, false);
}

void ThinkingLink::emitCommandsMerged(ThinkingSession *endpoint, const std::string &payload) {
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
    emit endpoint->commandsReady(mergedCommands());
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

// ---- 槽位级原语（端点调用）----

void ThinkingLink::pushCommand(SessionSlot *slot, const QJsonObject &cmd) {
    if (slot != nullptr && slot->handle != nullptr)
        slot->handle->PostCommand(CmdJson(cmd).toStdString());
}

void ThinkingLink::closeSession(SessionSlot *slot) {
    // 优雅收尾（方案 §5）：RequestAbort("sheet_close") → close 命令（业务响应后入口
    // 落定，tick 扫除槽位）。busy 不在此复位——以 aborted/agent_end 事件为准。
    if (slot == nullptr || slot->handle == nullptr) return;
    (void)slot->handle->RequestAbort("sheet_close");
    pushCommand(slot, ParseCmd(R"({"cmd":"close"})"));
}

void ThinkingLink::forceCloseSession(SessionSlot *slot) {
    // 强释兜底（SheetLifecycle.forceHook）：abort + close 命令 → 有界等待落定
    //（UI 线程阻塞上限 kForceDrainTimeout，与 Engine 级强释同界）→ 超时由 closeSlot
    // 的单会话停机回收兜底（worker join + runtime 释放；SpawnedProcess 随 finalizer
    // Kill）。只回收本会话，其他会话不受影响。
    if (slot->handle != nullptr) {
        (void)slot->handle->RequestAbort("sheet_close");
        pushCommand(slot, ParseCmd(R"({"cmd":"close"})"));
        (void)slot->handle->Wait(kForceDrainTimeout);
    }
    closeSlot(slot);
    const bool wasBusy = slot->busy;
    slot->busy = false;
    if (wasBusy) emitSlotState(slot);
    if (m_active == slot) {
        m_active = nullptr;
        emitStateChanged();
    }
    m_sessions.erase(slot->id);
    if (m_sessions.empty()) m_tick->stop();
}

void ThinkingLink::notifySlot(SessionSlot *slot, bool shown) {
    if (slot == nullptr) return;
    slot->shown = shown;
    if (shown && slot->unread) {
        slot->unread = false;
        emitSlotState(slot);
    }
}

void ThinkingLink::requestFilesFor(ThinkingLinkSession *endpoint, const QString &query) {
    const quint64 gen = ++endpoint->m_filesGen;
    // 会话 root（suggest `@` 源恒随本会话 workspaceRoot）；无会话 → 空清单照回。
    const SessionSlot *slot = slotById(endpoint->sessionId());
    const QString root = slot != nullptr ? slot->workspaceRoot : QString();
    if (!m_world || root.isEmpty()) {
        emit endpoint->filesReady(query, QVariantList{});
        return;
    }
    // QtConcurrent 全局池（对齐 codespace 桥惯例：fs 任务不阻 GUI 线程）；world 以
    // shared_ptr 快照捕获（open 重定向/forceClose 皆不悬垂）；取消 = 代际取代。
    std::shared_ptr<SteerExecutionWorld> world = m_world;
    (void)QtConcurrent::run([this, endpoint, gen, query, world, root]() {
        const QVariantList list = WalkFiles(world.get(), root, query);
        // 回主线程 queued；代际不符即弃（新 query 已取代，取消语义）。
        QMetaObject::invokeMethod(
            this,
            [endpoint, gen, query, list]() {
                if (gen != endpoint->m_filesGen) return;
                emit endpoint->filesReady(query, list);
            },
            Qt::QueuedConnection);
    });
}

// ---- 遗留面：冻结契约原语（绑定遗留目标 = 最近一次 open/attach 的会话）----
// 全部委派遗留目标端点；无遗留目标时 no-op（requestCommands / requestFiles 仍以
// 本地 / 空清单应答，契约「无会话照回」不变）。

ThinkingSession *ThinkingLink::legacyEndpoint() const {
    return m_active != nullptr ? m_active->endpoint : nullptr;
}

void ThinkingLink::copyToClipboard(const QString &text) { CopyToClipboard(text); }

void ThinkingLink::sendUser(const QString &text, const QVariant &quotes) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->sendUser(text, quotes);
}

void ThinkingLink::steer(const QString &text) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->steer(text);
}

void ThinkingLink::followUp(const QString &text) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->followUp(text);
}

void ThinkingLink::sendWithMode(const QString &text, const QString &mode, const QVariant &quotes) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->sendWithMode(text, mode, quotes);
}

void ThinkingLink::abort(const QString &reason) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->abort(reason);
}

// ---- P3-H queue 面板（契约外运维面）----

void ThinkingLink::requestQueue() {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->requestQueue();
}

void ThinkingLink::queueRemove(const QString &id) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->queueRemove(id);
}

void ThinkingLink::queueSetMode(const QString &id, const QString &mode) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->queueSetMode(id, mode);
}

void ThinkingLink::queueReorder(const QString &id, const QString &beforeId) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->queueReorder(id, beforeId);
}

void ThinkingLink::queueClear() {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->queueClear();
}

void ThinkingLink::queueSendNow(const QString &id) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->queueSendNow(id);
}

void ThinkingLink::approve(const QString &id, const QString &decision) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->approve(id, decision);
}

// ---- edit/retry/fork/rewind（P3 泳道 I，运维面直调；回执语义见头文件）----

void ThinkingLink::editUserRow(const QString &rowId, const QString &newText) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->editUserRow(rowId, newText);
}

void ThinkingLink::retryTurn(const QString &turnId) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->retryTurn(turnId);
}

void ThinkingLink::forkFromRow(const QString &fromRowId) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->forkFromRow(fromRowId);
}

void ThinkingLink::rewindFiles(const QString &turnId, const QVariant &paths) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->rewindFiles(turnId, paths);
}

void ThinkingLink::requestCommands() {
    if (legacyEndpoint() != nullptr)
        legacyEndpoint()->requestCommands();
    else
        emit commandsReady(mergedCommands());
}

// ---- 三档真源（进程级；切换广播到全部在途会话 + 翻转各端点 NOTIFY）----

void ThinkingLink::broadcast(const QJsonObject &cmd) {
    for (auto &entry : m_sessions) pushCommand(entry.second.get(), cmd);
}

void ThinkingLink::setApprovalMode(const QString &mode) {
    // 合法档 = ask/sandbox（dispatch set_approval 校验同口径）；非法入参严格 return
    // 保持原值；同值幂等不重发命令。
    if (mode != QLatin1String("ask") && mode != QLatin1String("sandbox")) return;
    if (mode == m_approvalMode) return;
    m_approvalMode = mode;
    emit approvalModeChanged();
    for (const auto &entry : m_endpoints) emit entry.second->approvalModeChanged();
    // 已存活会话运行期生效（ApprovalGate.setMode）；新会话经 startSession config 读真源。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_approval"));
    cmd.insert("mode", m_approvalMode);
    broadcast(cmd);
}

void ThinkingLink::setAccessMode(const QString &mode) {
    // 合法档 = full/sandbox；围栏 toggle（宿主资产，直调世界）：sandbox = fence 开；
    // full = fence 关（OS 权限仍为界，非 OS 沙箱；Pi 配置写保护根恒守）。
    if (mode != QLatin1String("full") && mode != QLatin1String("sandbox")) return;
    if (mode == m_accessMode) return;
    m_accessMode = mode;
    emit accessModeChanged();
    for (const auto &entry : m_endpoints) emit entry.second->accessModeChanged();
    if (m_world) m_world->SetFenceEnabled(mode != QLatin1String("full"));
    // 已存活会话运行期生效（gate.setAccessFull）；新会话经 startSession config 读真源。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_access"));
    cmd.insert("mode", m_accessMode);
    broadcast(cmd);
}

void ThinkingLink::setEffort(const QString &level) {
    // 合法档 = off/low/medium/high/max（business effort.ts EFFORT_BUDGET 键同源）。
    if (level != QLatin1String("off") && level != QLatin1String("low") &&
        level != QLatin1String("medium") && level != QLatin1String("high") &&
        level != QLatin1String("max"))
        return;
    if (level == m_effort) return;
    m_effort = level;
    emit effortChanged();
    for (const auto &entry : m_endpoints) emit entry.second->effortChanged();
    // 已存活会话运行期生效（cfg.reasoningEffort 写回 + effort_changed 事件回流）。
    QJsonObject cmd;
    cmd.insert("cmd", QStringLiteral("set_effort"));
    cmd.insert("effort", m_effort);
    broadcast(cmd);
}

void ThinkingLink::requestFiles(const QString &query) {
    if (legacyEndpoint() != nullptr)
        legacyEndpoint()->requestFiles(query);
    else
        emit filesReady(query, QVariantList{});
}

// ---- 模型/登录/用量来源（回执经端点 event 信号外发）----

void ThinkingLink::requestModelsFor(const QString &source) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->requestModelsFor(source);
}

void ThinkingLink::requestLogin() {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->requestLogin();
}

void ThinkingLink::loginSelect(const QString &provider) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->loginSelect(provider);
}

void ThinkingLink::loginCancel() {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->loginCancel();
}

void ThinkingLink::loginApiKey(const QString &provider, const QString &key) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->loginApiKey(provider, key);
}

void ThinkingLink::requestUsage() {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->requestUsage();
}

void ThinkingLink::setModel(const QString &provider, const QString &modelId) {
    if (legacyEndpoint() != nullptr) legacyEndpoint()->setModel(provider, modelId);
}

void ThinkingLink::close() {
    // 遗留面：收尾遗留目标（端点 close 只作用于本会话）。
    closeSession(m_active);
}

void ThinkingLink::forceClose() {
    // 遗留全局强释：Spawn 台账统一 kill + 全部会话 Engine 级停机回收（drain 超时
    // 强制取消，有界阻塞 ≤ kForceDrainTimeout）。析构序：先停机（join 全部 worker，
    // sink 不再回调），再弃槽位与绑定表。sheet 走端点 forceClose（单会话）。
    m_tick->stop();
    if (m_world) m_world->TerminateSpawns();
    m_active = nullptr;
    m_engine.reset();
    m_sessions.clear();
    if (m_world) m_world->UnbindAllThreadRoots();
    emitStateChanged();
}

void ThinkingLink::notifyShown(bool shown) {
    // 遗留面：只作用于遗留目标（端点 notifyShown 按会话）。
    notifySlot(m_active, shown);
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
