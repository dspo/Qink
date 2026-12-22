#pragma once

// ThinkingLink（P0c，接线方案 §2/§3.2/§5/§7/§11）：进程内 thinking 会话的 QML
// 单例链路，API 表面逐字符合冻结契约（ThinkingPort，UI 篇 §10）——总装时 UI 的
// mock 实现委派到本单例，API 不变。
//
//   信号：sessionEvent(type,payload) / snapshotReady(sessionId,entries) /
//         stateChanged(busy,unread,failed) / commandsReady(list) / filesReady(query,list)
//   方法：open(sessionId,workspaceRoot) / sendUser(text,quotes) / steer / followUp /
//         abort(reason) / approve(id,decision)（P3a 接线：PostCommand approve）/
//         requestCommands() / requestFiles(query) / close() / forceClose()
//   运维面（非契约，P0c）：reloadEntry(entryPath)——排空在途会话后 HotReload 切换
//         业务入口代际（方案 §8.2 双态 / harness HotReload drain 语义）。
//
// 线程模型（方案 §7）：EventSink 在 worker 线程同步回调 → 每会话独立
// FrameBuffer（mutex MPSC + 背压帽 4096）→ 主线程 40ms QTimer 合帧 → queued 信号
// 发射。sink 契约（harness.h ①②③）在 push 路径成立：只入队 + 一次 queued 唤醒。
//
// 多活会话（P0c，方案 §3）：map<sessionId, SessionSlot> 并存，一会话一专属
// Worker（harness StartSession 语义）。信号面无 sessionId 字段（冻结契约）——
// event/stateChanged/snapshotReady 只外发**活跃槽位**（最后 open 的会话，即当前
// sheet）；后台会话照常跑：事件进各自缓冲、主线程 tick 静默应用状态（busy/unread）
// 后丢弃（落盘 JSONL 权威；在途 delta 由 message_end 全文收敛，方案 §7 背压同源
// 语义）。重绑定（断档 resync / 换页返回）= 缓冲丢弃 + snapshotReady 重取。
//
// root 路由（P0c，kExecutionWorld 是进程级 seam）：多会话不同 workspaceRoot 的
// 围栏路由在 SteerExecutionWorld 内解决——fs/Spawn 按会话 Worker 线程绑定
//（BindThreadRoot，StartEntry 返回后登记；收尾解除），Exec 按 cwd 锚定，兜底
// default root = 最近一次 open（详见 SteerExecutionWorld.h 路由策略）。本层职责：
// open 时 SetWorkspaceRoot（default）+ StartEntry 后 BindThreadRoot（会话级）。
//
// 快照（方案 §6/§11）：open(既有 sessionId) 读 JSONL v3（<root>/.steer/thinking/
// sessions/<id>.jsonl）→ SnapshotEntriesOf（行序确定）→ snapshotReady；断档 resync =
// UI 重 open。blockId = rowId + ":" + seq 的「消息内块序」重建归 UI 归约器。
//
// requestFiles（P0c 异步化）：QtConcurrent 全局池递归遍历（限深 8、帽 200 不变），
// 结果 queued 回主线程；取消 = 代际取代（新 query ++gen，旧结果到达即弃）——
// 世界围栏对象按 shared_ptr 快照捕获，遍历线程安全（world 内部 mutex）。

#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>
#include <QtQmlIntegration/qqmlintegration.h>

#include <QJsonObject>
#include <QObject>
#include <QString>
#include <QTimer>
#include <QVariant>
#include <QVariantList>
#include <atomic>
#include <map>
#include <memory>
#include <string>

#include "ThinkingChannel.h"

namespace harness {
class Engine;
class SessionHandle;
}  // namespace harness
class SteerExecutionWorld;

class ThinkingLink : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

public:
    // QML 单例入口（QML 单例通例：C++ 侧用同一实例须向引擎要，
    // 不要自行 new——否则两份 Engine、两套 worker 线程）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit ThinkingLink(QObject *parent = nullptr);
    ~ThinkingLink() override;

    ThinkingLink(const ThinkingLink &) = delete;
    ThinkingLink &operator=(const ThinkingLink &) = delete;

    // ---- 冻结契约：方法面 ----
    // sessionId 为空 = 新会话（铸 id 并落 JSONL）；非空 = 既有会话。会话已在途 →
    // 重绑定（resync：缓冲弃 + 快照重取，不重启入口）；已落定/不存在 → 快照 + 重启
    // 入口（恢复演练，append-only 续写同一 JSONL）。
    Q_INVOKABLE void open(const QString &sessionId, const QString &workspaceRoot);
    // quotes：UI 篇 §10 schema 数组 [{text, comment, source{rowId, blockId, start, end}, anchors?}]，
    // 随 user_message 原样注入业务（dispatch.ts 透传，引用块格式归业务装配）。
    Q_INVOKABLE void sendUser(const QString &text, const QVariant &quotes);
    Q_INVOKABLE void steer(const QString &text);
    Q_INVOKABLE void followUp(const QString &text);
    // 发送三模式（sendWithMode 面，冻结契约）：{cmd:"send", text, quotes, mode} →
    // 业务 dispatch——interrupt（运行态 abort + 落定后新 turn；空闲态即新 turn）/
    // steer（运行态 steering 队列）/ queue（运行态 follow-up 队列；空闲态新 turn）。
    Q_INVOKABLE void sendWithMode(const QString &text, const QString &mode, const QVariant &quotes);
    // 优雅中止：RequestAbort(reason)（分类透传业务 abort 守卫，aborted 事件恰一次）。
    Q_INVOKABLE void abort(const QString &reason);
    // ---- queue 面板（契约外运维面，冻结契约不因之改动）----
    // 待发消息（steering / follow-up 双泳道，业务只入队、安全边界 drain；活动队列 +
    // 会话级停靠架 parkedQueue）的观测/运维面：requestQueue 拉快照；queueRemove 按 id
    // 摘除；queueSetMode 改发送模式（steer↔queue，泳道迁移）；queueReorder 同泳道重排
    // （beforeId 缺省/空 = 泳道尾）；queueClear 清空；queueSendNow 立即发送（运行态
    // 打断接管、空闲直发新 turn）；queue_edit 已退役（编辑移回 UI 侧 appendDraft）。
    // 运行态操作 scope.pending、空闲操作 parkedQueue；业务 dispatch 在入队/摘除/
    // 迁移/重排/清空/drain/停靠/领取后主动推 {"type":"queue","items":[...]}，经
    // queueReady(list) 外发（active 会话；后台槽位静默）。items 元素：
    // {id, lane: "steering"|"follow_up", text, mode: "steer"|"queue", quotes: [...]}
    //（lane 序 = drain 序；quotes 为入队冻结批注）。
    Q_INVOKABLE void requestQueue();
    Q_INVOKABLE void queueRemove(const QString &id);
    // 发送模式改写（sendWithMode 面，冻结契约）：{cmd:"queue_set_mode", id, mode} →
    // 业务 dispatch → PendingMessageQueue.setQueuedMode（泳道迁移 + mode 改写）。
    Q_INVOKABLE void queueSetMode(const QString &id, const QString &mode);
    // 同泳道重排：{cmd:"queue_reorder", id, beforeId?}（beforeId 空 = 泳道尾；跨泳道拒绝）。
    Q_INVOKABLE void queueReorder(const QString &id, const QString &beforeId);
    // 清空全部待发：{cmd:"queue_clear"}（运行态活动队列 / 空闲停靠架）。
    Q_INVOKABLE void queueClear();
    // 立即发送某条：{cmd:"queue_send_now", id}（运行态摘条目+打断+新 turn；空闲直发新 turn）。
    Q_INVOKABLE void queueSendNow(const QString &id);
    // 审批决策回流（P3a，方案 §3.3）：UI 审批卡三态（allow/deny/allow_session）→
    // PostCommand{cmd:"approve", id, decision} → 业务 dispatch → ApprovalGate 结算
    // await 中的工具调用（control_request 事件经 sessionEvent 信号外发，payload 带 kind）。
    Q_INVOKABLE void approve(const QString &id, const QString &decision);
    // ---- edit/retry/fork/rewind（P3 泳道 I，运维面直调）----
    // ThinkingPort 冻结契约面无 edit 方法；四动作经本运维面直调（RowActions.qml
    // 文档化约定），命令经 PostCommand 进业务 dispatch edit 族（session.ts v3 树
    // append-only 分支语义：navigateTo 切支 + 重跑 / forkSession 新文件 / 检查点
    // 副本恢复，皆围栏内）。回执经既有 sessionEvent 信号外发（QML 冻结面仍叫
    // event，签名不改；payload 携 kind 语义同 control_request 惯例）：
    //   branch_cut{op,rowId|turnId,abandonedLeaf} —— edit/retry 切支落定（重跑轮次
    //     经既有 agent_start/turn_start/message_* 词汇自然回流）；
    //   session_forked{newSessionId,sourceSessionId,fromRowId,path} —— fork 回执携
    //     新会话 id，UI 决定是否 open(newSessionId)（本层不切活跃会话）；
    //   files_rewound{turnId,restored,skipped} —— 文件回卷清单。
    // 用户行编辑：rowId 为行模型冻结形状 "u<rowSeq>"/"a<rowSeq>"（回放确定性 id；
    // live 行 id 未 resync 前业务解析为 unknown_row，断档 resync 后可编辑）。
    Q_INVOKABLE void editUserRow(const QString &rowId, const QString &newText);
    // 轮重试：turnId 为轮定位（"2"/"T2"/"turn:2" 轮序，或轮内 user 行 rowId）。
    Q_INVOKABLE void retryTurn(const QString &turnId);
    // 会话分叉：fromRowId 为分支截断点行（空串 = 当前 leaf 全量副本）。
    Q_INVOKABLE void forkFromRow(const QString &fromRowId);
    // 文件回卷：turnId 轮定位；paths 为路径过滤数组（null/QVariantList 空 = 全量恢复）。
    Q_INVOKABLE void rewindFiles(const QString &turnId, const QVariant &paths);
    // suggest `/` 源：业务广告命令缓存命中时直发本地+业务合并面（业务广告集为
    // 静态清单，不做 get_commands 往返）；未命中先发本地五条（契约保留）+ get_commands
    // 到业务——回执（dispatch.ts get_commands → commands 事件）入缓存后与本地合并
    // 去重再发一次 commandsReady。
    Q_INVOKABLE void requestCommands();
    // 剪贴板写入（登录卡验证码复制等 UI 面）：QClipboard Clipboard 选区。
    Q_INVOKABLE void copyToClipboard(const QString &text);
    // suggest `@` 源：QtConcurrent 池按 active 会话 workspaceRoot 递归遍历（限深 8、
    // 帽 200），filesReady queued 回主线程；新 query 取代旧 query（代际取消）。
    Q_INVOKABLE void requestFiles(const QString &query);
    // ---- 模型/登录/用量来源（OpenCode Go + Pi，运维面非契约）----
    // 命令经 PostCommand 进业务 dispatch，结果由既有 sessionEvent 信号外发：
    //   requestModelsFor(source) → get_models（source 空 = "thinking"；"pi" 为 Pi 源）；
    //     回执 models{source,ok,items,error?}。
    //   requestLogin() → login（回执 login.state = form/code/success/error/cancelled）；
    //   loginSelect(provider) → login_select（OpenCode device flow）；
    //   loginCancel() → login_cancel；
    //   loginApiKey(provider, key) → login_api_key（key 只走命令通道，绝不日志/事件）；
    //   requestUsage() → get_usage（回执 opencode_usage）。
    Q_INVOKABLE void requestModelsFor(const QString &source);
    Q_INVOKABLE void requestLogin();
    Q_INVOKABLE void loginSelect(const QString &provider);
    Q_INVOKABLE void loginCancel();
    Q_INVOKABLE void loginApiKey(const QString &provider, const QString &key);
    Q_INVOKABLE void requestUsage();
    // 模型切换（ModelPicker.select 运维面）：PostCommand{cmd:"set_model",provider,model}
    // → 业务 dispatch set_model → router-state 落盘 → 下一 run restore 生效。
    Q_INVOKABLE void setModel(const QString &provider, const QString &modelId);
    // 会话收尾（active）：RequestAbort("sheet_close") + close 命令（业务响应后入口
    // 落定，slot 由 tick 扫除；恢复期以同一 sessionId 重 open 走快照续跑）。
    Q_INVOKABLE void close();
    // 强释兜底（SheetLifecycle.forceHook，宽限到点宿主调用）：Spawn 台账统一 kill
    // 进程组 + 全部会话 Engine 级停机回收（drain 超时强制取消，有界阻塞）。
    Q_INVOKABLE void forceClose();
    // 可见性注入（body 按 proj.shown 喂）：unread = 后台（不可见）期间 turn 收尾。
    Q_INVOKABLE void notifyShown(bool shown);
    // P0c 运维面：排空全部在途会话（abort + close 命令，逐会话有界 Wait；超时槽位
    // 走 Engine 级强释兜底）→ Engine::HotReload 切换入口代际；新 open 用新入口。
    Q_INVOKABLE void reloadEntry(const QString &entryPath);

    // ---- 审批模式面（P3 泳道 J，非契约区块）----
    // 审批模式（方案 §3.3 ApprovalGate）：sandbox 围栏内自动放行 / ask 逐次审批。
    // 真源在本成员（构造时读 STEER_THINKING_APPROVAL env 定初值，缺省 sandbox）：
    // 新 open 的会话经 startSession config["approval"] 下发初值；已存活会话经
    // setApprovalMode → PostCommand{cmd:"set_approval", mode} 运行期即时生效
    //（dispatch → ApprovalGate.setMode），UI 切换到会话生效零重启。
    Q_PROPERTY(QString approvalMode READ approvalMode WRITE setApprovalMode NOTIFY
                   approvalModeChanged FINAL)
    Q_INVOKABLE void setApprovalMode(const QString &mode);
    QString approvalMode() const { return m_approvalMode; }

    // ---- 访问模式面（sendWithMode 面，二档非契约区块）----
    // 访问模式（full / sandbox）：sandbox = 现状（workspace 围栏开 + ApprovalGate 按
    // approvalMode 审批）；full = 围栏关（SteerExecutionWorld::SetFenceEnabled(false)——
    // 读/写/Exec cwd 不再 workspace confinement，**OS 权限仍为界**，文档化非 OS
    // 沙箱）+ ApprovalGate 自动放行（业务侧 set_access → gate.setAccessFull）。
    // 真源在本成员（构造时读 STEER_THINKING_ACCESS env 定初值，缺省 sandbox）：新
    // open 的会话经 startSession config["access"] 下发初值；已存活会话经
    // setAccessMode → PostCommand{cmd:"set_access", mode} 运行期即时生效（世界围栏
    // toggle 与业务 gate 同拍）。key/凭据面不受 accessMode 影响；Pi 配置只读根在
    // full 模式仍只读（Pi 配置永不写）。
    Q_PROPERTY(
        QString accessMode READ accessMode WRITE setAccessMode NOTIFY accessModeChanged FINAL)
    Q_INVOKABLE void setAccessMode(const QString &mode);
    QString accessMode() const { return m_accessMode; }

    // ---- 推理力度面（fix6，非契约区块）----
    // reasoning effort（off / low / medium / high / max，业务 effort.ts EFFORT_BUDGET
    // 键同源）：缺省 off（business 缺省 = 不注入 thinking，零行为变化）。真源在本
    // 成员：新 open 的会话经 startSession config["reasoningEffort"] 下发初值；已存活
    // 会话经 setEffort → PostCommand{cmd:"set_effort", effort} 运行期即时生效
    //（dispatch 校验后写 cfg.reasoningEffort，buildBody 每请求现取）+ effort_changed
    // 事件回流（UI 徽标经 sessionEvent 信号镜像）。
    Q_PROPERTY(QString effort READ effort WRITE setEffort NOTIFY effortChanged FINAL)
    Q_INVOKABLE void setEffort(const QString &level);
    QString effort() const { return m_effort; }

    // ---- 冻结契约：信号面 ----
signals:
    // Pi 事件词汇（§0 表），已合帧（40ms，delta 每 tick 每行单事件）；仅 active 会话。
    void sessionEvent(const QString &type, const QVariant &payload);
    // JSONL 回放快照（entries：解析后的行对象 + rowSeq；blockId 重建归 UI 归约器）。
    void snapshotReady(const QString &sessionId, const QVariant &entries);
    void stateChanged(bool busy, bool unread, bool failed);
    void commandsReady(const QVariantList &list);
    void filesReady(const QString &query, const QVariantList &list);
    // 审批模式翻转（P3 泳道 J，非契约区块）：UI 徽标/切换钮绑定此信号即时联动。
    void approvalModeChanged();
    // 访问模式翻转（sendWithMode 面，二档非契约区块）：UI 徽标/切换钮绑定即时联动。
    void accessModeChanged();
    // 推理力度翻转（fix6，非契约区块）：UI 选择钮绑定即时联动。
    void effortChanged();
    // P3-H queue 面板（契约外运维面）：待发消息快照（requestQueue 拉取 / dispatch
    // 入队·改写·摘除·drain 后推送；仅 active 会话）。非冻结契约——UI 面板专用。
    void queueReady(const QVariantList &list);

    // ---- 测试/诊断面（非契约）----
public:
    // 在途会话数（测试等落定扫除用）。
    Q_INVOKABLE int activeSessions() const { return static_cast<int>(m_sessions.size()); }

private:
    // 一会话一槽位：独立句柄观察、独立帧缓冲、独立状态。handle 由 Engine 持有
    //（非拥有观察）；sink 回调线程安全全靠 frame.Push 与 kick 原子位。
    struct SessionSlot {
        QString id;
        QString workspaceRoot;
        QString jsonlPath;
        harness::SessionHandle *handle = nullptr;
        steer::thinking::FrameBuffer frame;
        bool busy = false;
        bool unread = false;
        bool failed = false;
        quint64 droppedReported = 0;  // 已告警的丢弃计数（背压只告警一次增量）
    };

    void ensureEngine();
    void ensureWorld(const QString &workspaceRoot);
    void startSession(SessionSlot *slot);
    // Pi 配置目录（P3 泳道 K）：STEER_PI_AGENT_DIR 覆盖，缺省 ~/.pi/agent。
    [[nodiscard]] static QString resolvePiAgentDir();
    // OpenCode 凭证库（SQLite，与 opencode CLI 原生共享）：STEER_OPENCODE_DB_PATH →
    // $XDG_DATA_HOME/opencode/opencode.db → ~/.local/share/opencode/opencode.db
    //（macOS 同此约定）。
    [[nodiscard]] static QString resolveOpencodeAuthDbPath();
    // OpenCode 模型目录缓存：STEER_OPENCODE_MODELS_CACHE →
    // <stateRoot>/thinking/opencode-models.json。
    [[nodiscard]] static QString resolveOpencodeModelsCachePath();
    // pi-harness CLI：STEER_ZU_BIN → bundle 候选（../Helpers/zu、zu）→ 开发树
    // pi-harness/dist/zu；取第一个存在且可执行者，找不到为空串。
    [[nodiscard]] static QString resolveZuBinaryPath();
    void emitSnapshot(const QString &sessionId, const QString &jsonlPath);
    void closeSlot(SessionSlot *slot);
    void sweepSettled();
    QString mintSessionId() const;
    QString resolveEntryPath() const;
    void pushCommand(const QString &json);
    void drainFrame();
    static bool applyState(SessionSlot *slot, const QString &type, bool active, bool shown);
    void emitStateChanged();
    void emitCommandsMerged(const std::string &payload);
    // 本地五条 + 业务广告命令缓存按名去重合并（本地优先）。
    [[nodiscard]] QVariantList mergedCommands() const;

    // 生命周期与析构序：Engine 停机回收（join 全部 worker，sink 不再回调）必须先于
    // 槽位析构（FrameBuffer 不得在 sink 在途时销毁）——forceClose/dtor 显式先
    // m_engine.reset() 再清 m_sessions；成员声明序（sessions 先于 engine）作双保险。
    QTimer *m_tick = nullptr;                // 40ms 合帧 tick（有会话即跑）
    std::atomic<bool> m_kickPending{false};  // queued 唤醒去重（sink 高频回调）
    std::map<QString, std::unique_ptr<SessionSlot>> m_sessions;
    SessionSlot *m_active = nullptr;  // 信号外发绑定（最后 open 的会话）
    std::unique_ptr<harness::Engine> m_engine;
    std::shared_ptr<SteerExecutionWorld> m_world;
    bool m_shown = true;
    quint64 m_filesGen = 0;             // requestFiles 取消代际（仅主线程访问）
    QString m_piAgentDir;               // Pi 配置目录（canonical 由围栏做）
    QString m_opencodeAuthDbPath;       // OpenCode 凭证库（GrantedStore rw，与 CLI 共享）
    QString m_opencodeModelsCachePath;  // OpenCode 模型缓存（engine:granted rw）
    QString m_zuBinaryPath;             // pi-harness CLI（zu models 清单源）
    // 凭证材料（env OPENCODE_API_KEY / OPENCODE_AUTH_CONTENT）：只经 StartEntry config
    // 通道进业务，绝不日志/事件透出。
    QString m_opencodeApiKey;
    QString m_opencodeAuthContent;
    // 端点覆盖（测试隔离用；STEER_OPENCODE_GO_BASE / STEER_OPENCODE_ZEN_BASE）。
    QString m_opencodeGoBase;
    QString m_opencodeZenBase;
    QVariantList m_localCommands;  // 本地五条内建（契约保留）
    // 业务广告命令缓存（get_commands 回执 items；静态清单跨会话复用，仅主线程）。
    QVariantList m_advertisedCommands;
    QString m_approvalMode;  // 审批模式真源（P3 泳道 J，仅主线程访问）
    QString m_accessMode;    // 访问模式真源（sendWithMode 面，仅主线程访问）
    QString m_effort;        // 推理力度真源（fix6，仅主线程访问）
};
