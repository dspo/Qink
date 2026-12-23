#pragma once

// ThinkingLink（P0c，接线方案 §2/§3.2/§5/§7/§11）：进程内 thinking 会话的 QML
// 单例链路。UI 的接线面是 **每会话端点**（ThinkingSession，契约见
// ThinkingSession.h）：sheet 经 ThinkingPort.attach(sessionId, workspaceRoot) 拿到
// 自己会话的端点并注入子件；端点的信号恒属本会话、方法恒投递本会话——多 sheet
// 常驻（SheetHost 跨容器 / 分屏并存）互不串台。
//
//   attach(sessionId, workspaceRoot) → ThinkingSession*：sessionId 空 = 铸新会话；
//   既有 id 在途 = 重绑定（不重启入口）；已落定/不存在 = 重启入口（恢复演练，
//   append-only 续写同一 JSONL）。attach 自身不投递快照——sheet 在 onCompleted 的
//   begin() 里 attach，子件 Connections.target 等绑定尚未重估（Qt6 惰性求值），同步
//   发射会整段错过；sheet 在下一轮事件循环调端点 requestSnapshot()（同步投递快照 →
//   link_error → 三态，早于 tick 的首批实时帧；窗口内无帧被弃）。用户命令走的
//   requireSlot 路径同步投递快照后再投命令（新 user 行不会既在快照又以实时事件
//   到达）。端点按 id 缓存、归本单例所有（sheet 关闭后仍持有有效指针，再 attach
//   同 id 复用）。
//   端点方法面：open 之外的冻结契约（sendUser / steer / followUp / sendWithMode /
//   abort / approve / requestCommands / requestFiles / close / forceClose /
//   notifyShown）+ 运维面（queue 族、edit/retry/fork/rewind、模型/登录/用量、
//   三档真源属性 approvalMode / accessMode / effort）。close/forceClose 只作用于
//   本会话（forceClose = abort + close 命令 → 有界 Wait → 超时 Engine::StopSession
//   单会话停机回收，不波及其他会话）。
//
// 线程模型（方案 §7）：EventSink 在 worker 线程同步回调 → 每会话独立
// FrameBuffer（mutex MPSC + 背压帽 4096）→ 主线程 40ms QTimer 合帧 → 端点信号
// 发射（主线程直连，UI 同线程）。sink 契约（harness.h ①②③）在 push 路径成立：
// 只入队 + 一次 queued 唤醒。
//
// 多活会话（P0c，方案 §3）：map<sessionId, SessionSlot> 并存，一会话一专属
// Worker（harness StartSession 语义）。每槽位的事件/状态/queue/files 全部外发到
// **自己的端点**——后台 sheet 照常收事件更新转录与 busy/unread/failed（侧栏徽标
// 跨容器正确）；unread 按槽位 shown 记（agent_end 时不可见 → unread）。
//
// 遗留面（契约原语，仅供自检探针 / 契约测试 / 台架观测；生产 QML 不消费）：
//   信号 sessionEvent(type,payload) / snapshotReady(sessionId,entries) /
//        stateChanged(busy,unread,failed) / commandsReady(list) / filesReady(query,list)
//   方法 open(sessionId,workspaceRoot) / sendUser(text,quotes) / steer / followUp /
//        abort(reason) / approve(id,decision) / requestCommands / requestFiles /
//        close / forceClose / notifyShown / queue 族 / edit 族 / 模型登录用量 / 三档
//   语义：全部绑定「遗留目标」= 最近一次 open/attach 的会话；信号由该会话端点转发。
//   遗留 forceClose 仍为全局强释（Engine 级停机，reloadEntry 析构路径同源）。
//   运维面（非契约，P0c）：reloadEntry(entryPath)——排空在途会话后 HotReload 切换
//        业务入口代际（方案 §8.2 双态 / harness HotReload drain 语义）。
//
// root 路由（P0c，kExecutionWorld 是进程级 seam）：多会话不同 workspaceRoot 的
// 围栏路由在 SteerExecutionWorld 内解决——fs/Spawn 按会话 Worker 线程绑定
//（BindThreadRoot，StartEntry 返回后登记；收尾解除），Exec 按 cwd 锚定，兜底
// default root = 最近一次 open（详见 SteerExecutionWorld.h 路由策略）。本层职责：
// open 时 SetWorkspaceRoot（default）+ StartEntry 后 BindThreadRoot（会话级）。
//
// 快照（方案 §6/§11）：open/attach 既有 sessionId 读 JSONL v3（<root>/.steer/
// thinking/sessions/<id>.jsonl）→ SnapshotEntriesOf（行序确定）→ 端点 snapshotReady。
// blockId = rowId + ":" + seq 的「消息内块序」重建归 UI 归约器。
//
// requestFiles（P0c 异步化）：QtConcurrent 全局池递归遍历（限深 8、帽 200 不变），
// 结果 queued 回主线程发到该会话端点；取消 = 槽位级代际取代（新 query ++gen，
// 旧结果到达即弃）——世界围栏对象按 shared_ptr 快照捕获，遍历线程安全（world
// 内部 mutex）。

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
#include "ThinkingSession.h"

namespace harness {
class Engine;
class SessionHandle;
}  // namespace harness
class SteerExecutionWorld;
class ThinkingLinkSession;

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

    // ---- 每会话端点（UI 唯一接线面；语义见头文件架构注释）----
    Q_INVOKABLE ThinkingSession *attach(const QString &sessionId, const QString &workspaceRoot);

    // ---- 遗留面：冻结契约原语（绑定遗留目标 = 最近一次 open/attach 的会话）----
    // sessionId 为空 = 新会话（铸 id 并落 JSONL）；非空 = 既有会话。会话已在途 →
    // 重绑定（resync：快照重取，不重启入口）；已落定/不存在 → 快照 + 重启入口
    //（恢复演练，append-only 续写同一 JSONL）。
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
    // {id, lane: "steering"|"follow_up", text, mode: "steer"|"queue", quotes: [...],
    //  images: [{type:"image",data,mimeType}]}（issues-1222 #3：入队冻结图片随快照透传，
    //  无图条目 images 恒为 []）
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
    // 遗留目标 id（测试探针：最近一次 open/attach 的会话；无 = 空串）。
    Q_INVOKABLE QString legacyTargetId() const { return m_active ? m_active->id : QString(); }

private:
    friend class ThinkingLinkSession;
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
        bool shown = true;            // sheet 可见性（notifyShown 注入；unread 判据）
        quint64 droppedReported = 0;  // 已告警的丢弃计数（背压只告警一次增量）
        quint64 filesGen = 0;         // requestFiles 取消代际（仅主线程访问）
        // 本会话端点（归本单例所有，按 id 缓存）；开会失败文案记在端点上——失败槽会被
        // tick 扫除，端点常驻到投递（open 同步 / requestSnapshot）时恰一次外发
        ThinkingLinkSession *endpoint = nullptr;
    };

    void ensureEngine();
    void ensureWorld(const QString &workspaceRoot);
    void startSession(SessionSlot *slot);
    // 槽位查找 / 端点缓存（attach 幂等；端点常驻到单例析构）
    [[nodiscard]] SessionSlot *slotById(const QString &sessionId);
    // 槽位已扫除（会话落定/强释后 sheet 仍在）时同 id 重开再返回槽位
    SessionSlot *requireSlot(const QString &sessionId, const QString &workspaceRoot);
    [[nodiscard]] ThinkingLinkSession *endpointFor(const QString &sessionId);
    [[nodiscard]] ThinkingSession *legacyEndpoint() const;
    [[nodiscard]] bool isLegacyTarget(const ThinkingSession *endpoint) const;
    // 槽位级外发：状态三态（busy/unread/failed 翻转即发）、快照、合并命令清单
    void emitSlotState(SessionSlot *slot);
    void emitSnapshot(ThinkingSession *endpoint, const QString &id, const QString &jsonlPath);
    // 槽位就绪（open / attach / requireSlot 共用）+ 投递（快照 → link_error → 三态，
    // 同步发射：open / requireSlot / 端点 requestSnapshot；attach 自身不投递）
    SessionSlot *openSlot(const QString &id, const QString &workspaceRoot,
                          ThinkingLinkSession *endpoint);
    void deliverAttached(const QString &id);
    void emitCommandsMerged(ThinkingSession *endpoint, const std::string &payload);
    // 命令投递（slot 空 / 已落定 = no-op）/ 三档广播到全部在途会话
    void pushCommand(SessionSlot *slot, const QJsonObject &cmd);
    void broadcast(const QJsonObject &cmd);
    // 会话收尾（按槽位）：close = abort + close 命令；force = 有界 Wait 后单会话停机回收
    void closeSession(SessionSlot *slot);
    void forceCloseSession(SessionSlot *slot);
    // 可见性 / requestFiles 槽位级实现（root 取槽位 workspaceRoot；端点级代际取消）
    void notifySlot(SessionSlot *slot, bool shown);
    void requestFilesFor(ThinkingLinkSession *endpoint, const QString &query);
    // 端点信号 → 遗留面信号转发（仅遗留目标的端点）
    void forwardLegacy(ThinkingSession *endpoint);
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
    void closeSlot(SessionSlot *slot);
    void sweepSettled();
    QString mintSessionId() const;
    QString resolveEntryPath() const;
    void drainFrame();
    static bool applyState(SessionSlot *slot, const QString &type);
    void emitStateChanged();
    // 本地五条 + 业务广告命令缓存按名去重合并（本地优先）。
    [[nodiscard]] QVariantList mergedCommands() const;

    // 生命周期与析构序：Engine 停机回收（join 全部 worker，sink 不再回调）必须先于
    // 槽位析构（FrameBuffer 不得在 sink 在途时销毁）——forceClose/dtor 显式先
    // m_engine.reset() 再清 m_sessions；成员声明序（sessions 先于 engine）作双保险。
    QTimer *m_tick = nullptr;                // 40ms 合帧 tick（有会话即跑）
    std::atomic<bool> m_kickPending{false};  // queued 唤醒去重（sink 高频回调）
    std::map<QString, std::unique_ptr<SessionSlot>> m_sessions;
    SessionSlot *m_active = nullptr;  // 遗留目标（最后 open/attach 的会话；遗留面绑定）
    // 端点缓存（QObject 子对象，归本单例所有；按 id 幂等，会话槽位扫除后仍常驻）
    std::map<QString, ThinkingLinkSession *> m_endpoints;
    std::unique_ptr<harness::Engine> m_engine;
    std::shared_ptr<SteerExecutionWorld> m_world;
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
