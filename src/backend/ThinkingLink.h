#pragma once

// ThinkingLink（P0b-2，接线方案 §2/§3.2/§5/§7/§11）：进程内 thinking 会话的 QML
// 单例链路，API 表面逐字符合冻结契约（ThinkingPort，UI 篇 §10）——总装时 UI 的
// mock 实现委派到本单例，API 不变。
//
//   信号：event(type,payload) / snapshotReady(sessionId,entries) /
//         stateChanged(busy,unread,failed) / commandsReady(list) / filesReady(query,list)
//   方法：open(sessionId,workspaceRoot) / sendUser(text,quotes) / steer / followUp /
//         abort(reason) / approve(id,decision)（P3a 前 no-op）/
//         requestCommands() / requestFiles(query) / close()
//
// 线程模型（方案 §7）：EventSink 在 worker 线程同步回调 → ThinkingChannel::FrameBuffer
//（mutex MPSC + 背压帽 4096）→ 主线程 40ms QTimer 合帧 → queued 信号发射。sink 契约
//（harness.h ①②③）在 push 路径成立：只入队 + 一次 queued 唤醒，立即返回。
//
// 会话驱动：harness::Engine::StartEntry 启动 business/agent.js（interactive=1 可重入
// 入口，P0b-2 §5），SessionHandle 句柄非拥有观察（Engine 持有）；命令注入走
// PostCommand → business dispatch（user_message/steer/follow_up/abort/close/approve）。
//
// 执行世界：首次 open 时 harness::seam::kExecutionWorld ← SteerExecutionWorld（诊断名
// "steer-workspace"，方案 §4）；后续 open 按会话 SetWorkspaceRoot 重定向。Spawn 台账
// 由 Provider 记录，forceClose 统一 kill 进程组。
//
// 快照（方案 §6/§11）：open(既有 sessionId) 读 JSONL v3（<root>/.steer/thinking/
// sessions/<id>.jsonl）→ SnapshotEntriesOf（行序确定）→ snapshotReady；断档 resync =
// UI 重 open。blockId = rowId + ":" + seq 的「消息内块序」重建归 UI 归约器。

#include "ThinkingChannel.h"

#include <QJsonObject>
#include <QObject>
#include <QTimer>
#include <QString>
#include <QVariant>
#include <QVariantList>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

#include <atomic>
#include <memory>
#include <string>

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
    // QML 单例入口（PiSessionLink 同款惯例：C++ 侧用同一实例须向引擎要，
    // 不要自行 new——否则两份 Engine、两套 worker 线程）。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit ThinkingLink(QObject *parent = nullptr);
    ~ThinkingLink() override;

    ThinkingLink(const ThinkingLink &) = delete;
    ThinkingLink &operator=(const ThinkingLink &) = delete;

    // ---- 冻结契约：方法面 ----
    // sessionId 为空 = 新会话（铸 id 并落 JSONL）；非空 = 既有会话（先发快照再续跑）。
    Q_INVOKABLE void open(const QString &sessionId, const QString &workspaceRoot);
    // quotes：UI 篇 §10 schema 数组 [{text, comment, source{rowId, blockId, start, end}, anchors?}]，
    // 随 user_message 原样注入业务（dispatch.ts 透传，引用块格式归业务装配）。
    Q_INVOKABLE void sendUser(const QString &text, const QVariant &quotes);
    Q_INVOKABLE void steer(const QString &text);
    Q_INVOKABLE void followUp(const QString &text);
    // 优雅中止：RequestAbort(reason)（分类透传业务 abort 守卫，aborted 事件恰一次）。
    Q_INVOKABLE void abort(const QString &reason);
    // P3a 审批通道前的 no-op（围栏内自动放行，UI 须明示徽标——不假装有人工审批）。
    Q_INVOKABLE void approve(const QString &id, const QString &decision);
    // suggest `/` 源：本地五条内建 + PostCommand get_commands（业务广告命令，P0b-2 期
    // 业务侧尚无该面，回执 unknown_cmd 无害——总装期对齐）。
    Q_INVOKABLE void requestCommands();
    // suggest `@` 源：kExecutionWorld ListDir 自 workspaceRoot 递归（限深 8、帽 200），
    // 名含 query（大小写不敏感）子串命中。
    Q_INVOKABLE void requestFiles(const QString &query);
    // 会话收尾：RequestAbort("sheet_close") + close 命令（业务响应后入口落定，
    // Wait/graceMs 归 QML 终止编排；恢复期以同一 sessionId 重 open 走快照续跑）。
    Q_INVOKABLE void close();
    // 强释兜底（SheetLifecycle.forceHook，宽限到点宿主调用）：Spawn 台账统一 kill
    // 进程组 + Engine 级停机回收（drain 超时强制取消，harness 回收语义，有界阻塞）。
    Q_INVOKABLE void forceClose();
    // 可见性注入（body 按 proj.shown 喂）：unread = 后台（不可见）期间 turn 收尾。
    Q_INVOKABLE void notifyShown(bool shown);

    // ---- 冻结契约：信号面 ----
signals:
    // Pi 事件词汇（§0 表），已合帧（40ms，delta 每 tick 每行单事件）。
    void event(const QString &type, const QVariant &payload);
    // JSONL 回放快照（entries：解析后的行对象 + rowSeq；blockId 重建归 UI 归约器）。
    void snapshotReady(const QString &sessionId, const QVariant &entries);
    void stateChanged(bool busy, bool unread, bool failed);
    void commandsReady(const QVariantList &list);
    void filesReady(const QString &query, const QVariantList &list);

private:
    void ensureEngine();
    void ensureWorld(const QString &workspaceRoot);
    void startSession(const QString &sessionId, const QString &workspaceRoot);
    void emitSnapshot(const QString &sessionId);
    QString sessionPathOf(const QString &sessionId) const;
    QString mintSessionId() const;
    QString resolveEntryPath() const;
    void pushCommand(const QString &json);
    void drainFrame();
    void applyState(const QString &type);
    void emitStateChanged();

    // 帧缓冲（先于 engine 声明：析构逆序——engine 先停机回收，sink 不再回调后
    // frame 才随对象析构，teardown 竞态对齐 harness tearing_down 语义）。
    steer::thinking::FrameBuffer m_frame;
    std::unique_ptr<harness::Engine> m_engine;
    harness::SessionHandle *m_handle = nullptr;  // Engine 持有所有权，非拥有观察
    std::shared_ptr<SteerExecutionWorld> m_world;
    QTimer *m_tick = nullptr;                    // 40ms 合帧 tick（open 启动，close 停）
    std::atomic<bool> m_kickPending{false};      // queued 唤醒去重（sink 高频回调）
    QString m_sessionId;
    QString m_sessionPath;
    QString m_workspaceRoot;
    bool m_busy = false;
    bool m_unread = false;
    bool m_failed = false;
    bool m_shown = true;
    quint64 m_droppedReported = 0;               // 已告警的丢弃计数（背压只告警一次增量）
};
