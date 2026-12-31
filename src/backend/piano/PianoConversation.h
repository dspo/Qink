#pragma once

#include <QtQml/qqmlregistration.h>

#include <QByteArray>
#include <QHash>
#include <QObject>
#include <QString>
#include <QUrl>
#include <QVariantList>
#include <QVariantMap>
#include <functional>

#include "PianoAskController.h"
#include "PianoEntryModel.h"
#include "PianoInboxModel.h"
#include "PianoTimeline.h"
#include "PianoToolCallModel.h"

// Piano 频道控制器（docs/piano-protocol.md §5–§6）：一条频道上一个会话的
// 协议端点。持有视图树（QVariantMap/QVariantList，数字保持 double），把 durable
// 状态投影为 Qt 模型与类型化属性；命令是「一命令一 op」的异步请求帧，应答按
// id 匹配，ok:false 转 commandFailed。传输经 PianoChannelTransport 注入（真实
// sidecar 实现在下一块；测试用录制 fake），本类不含进程装配。
//
// 回放（loadRecording / replayStep / replayAll）：piano-harness/mock 的录制是
// 真实协议服务的频道帧序列，宿主 QML 测试与台架直接吃它；回放模式下传输为
// 无操作汇，命令照常受理但不产生帧。

namespace steer::piano {

// 频道传输接口：控制器把单行 JSON 请求帧写到自己的频道地址上；帧路由（换行
// 分帧、地址前缀）由传输实现负责，控制器只见 payload。
class PianoChannelTransport {
public:
    virtual ~PianoChannelTransport() = default;
    virtual void sendChannelRequest(const QByteArray &payload) = 0;
};

class PianoConversation : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("PianoConversation 只能经 PianoLink 获取")

    // 生命周期：构造即待附着；attach(window) 发 attach，应答的 view 初始化树。
    Q_PROPERTY(bool attached READ attached NOTIFY attachedChanged)
    // 宿主铸造的稳定会话键（piano:<containerId>-<n>）：attach 按它附着或创建
    // （恢复描述符重放同一 id）；应答 conversation 可能回带，落回本属性。
    Q_PROPERTY(QString key READ key WRITE setKey NOTIFY keyChanged)
    // 会话 id（2^53 内精确十进制串）；创建方可后填，attach 应答亦回填（诊断用）。
    Q_PROPERTY(QString conversationId READ conversationId WRITE setConversationId NOTIFY
                   conversationIdChanged)
    // 视图会话记录不携带标题（piano.meta 不在视图挂载面）；经 setTitle 命令写。
    Q_PROPERTY(QString title READ title NOTIFY titleChanged)
    Q_PROPERTY(
        QString parentConversationId READ parentConversationId NOTIFY parentConversationIdChanged)
    // attach 前可设（按 key 创建时随请求携带）；附着后从 pi.agent.cwd 派生。
    Q_PROPERTY(QString cwd READ cwd WRITE setCwd NOTIFY cwdChanged)
    Q_PROPERTY(QString lastError READ lastError NOTIFY lastErrorChanged)

    Q_PROPERTY(steer::piano::PianoEntryModel *entries READ entries CONSTANT)
    Q_PROPERTY(steer::piano::PianoTimeline *timeline READ timeline CONSTANT)
    Q_PROPERTY(steer::piano::PianoToolCallModel *toolCalls READ toolCalls CONSTANT)
    Q_PROPERTY(steer::piano::PianoInboxModel *inbox READ inbox CONSTANT)
    Q_PROPERTY(steer::piano::PianoAskController *ask READ ask CONSTANT)

    // 派生状态：每批 op 后从树上重读，等值守卫发 NOTIFY。
    Q_PROPERTY(bool busy READ busy NOTIFY busyChanged)
    Q_PROPERTY(bool streaming READ streaming NOTIFY streamingChanged)
    Q_PROPERTY(QString streamingText READ streamingText NOTIFY streamingTextChanged)
    Q_PROPERTY(QString streamingReasoning READ streamingReasoning NOTIFY streamingReasoningChanged)
    Q_PROPERTY(int generationAttempt READ generationAttempt NOTIFY generationAttemptChanged)
    Q_PROPERTY(QString runFailureReason READ runFailureReason NOTIFY runFailureReasonChanged)
    Q_PROPERTY(QString runFailureDetail READ runFailureDetail NOTIFY runFailureDetailChanged)
    Q_PROPERTY(bool compacting READ compacting NOTIFY compactingChanged)
    // 当前上下文占用（tokens）：pi.live.contextTokens 在场优先；否则取当前上下文
    //（最近上下文边界之后）最近一条有效 assistant usage——
    // totalTokens || input+output+cacheRead+cacheWrite（跳过 aborted/error/全零）。
    Q_PROPERTY(int contextTokens READ contextTokens NOTIFY contextTokensChanged)
    // pi.agent（AgentState 原词）：thinkingLevel 缺省 "off"（durable 的 Agent
    // 解析同款），maxTurns 缺省 0（未设上限）。
    Q_PROPERTY(QString modelProvider READ modelProvider NOTIFY modelProviderChanged)
    Q_PROPERTY(QString modelId READ modelId NOTIFY modelIdChanged)
    Q_PROPERTY(QString thinkingLevel READ thinkingLevel NOTIFY thinkingLevelChanged)
    Q_PROPERTY(int maxTurns READ maxTurns NOTIFY maxTurnsChanged)
    // pi.usage.models 各桶累计（Usage 原词；reasoning 为可选计数，缺省 0）。
    Q_PROPERTY(qlonglong inputTokens READ inputTokens NOTIFY inputTokensChanged)
    Q_PROPERTY(qlonglong outputTokens READ outputTokens NOTIFY outputTokensChanged)
    Q_PROPERTY(qlonglong cacheReadTokens READ cacheReadTokens NOTIFY cacheReadTokensChanged)
    Q_PROPERTY(qlonglong cacheWriteTokens READ cacheWriteTokens NOTIFY cacheWriteTokensChanged)
    Q_PROPERTY(qlonglong reasoningTokens READ reasoningTokens NOTIFY reasoningTokensChanged)
    Q_PROPERTY(double costUsd READ costUsd NOTIFY costUsdChanged)

    // 翻页：视图带 before 即有更早条目；loadEarlier 页无 next 即到底。
    Q_PROPERTY(bool canLoadEarlier READ canLoadEarlier NOTIFY canLoadEarlierChanged)
    Q_PROPERTY(int replayRemaining READ replayRemaining NOTIFY replayRemainingChanged)
    // 最新条目 id（十进制串）：回执卡判定「是否最后一行」的输入。
    Q_PROPERTY(QString latestEntryId READ latestEntryId NOTIFY latestEntryIdChanged)

public:
    explicit PianoConversation(QObject *parent = nullptr);

    // 非拥有注入：宿主/测试持有传输（真实 sidecar 传输下一块接入）。
    void setTransport(PianoChannelTransport *transport);

    [[nodiscard]] bool attached() const;
    [[nodiscard]] QString key() const;
    void setKey(const QString &key);
    [[nodiscard]] QString conversationId() const;
    void setConversationId(const QString &id);
    [[nodiscard]] QString title() const;
    [[nodiscard]] QString parentConversationId() const;
    [[nodiscard]] QString cwd() const;
    void setCwd(const QString &cwd);
    [[nodiscard]] QString lastError() const;
    [[nodiscard]] PianoEntryModel *entries();
    [[nodiscard]] PianoTimeline *timeline() const { return m_timeline; }
    [[nodiscard]] PianoToolCallModel *toolCalls();
    [[nodiscard]] PianoInboxModel *inbox();
    [[nodiscard]] PianoAskController *ask();
    [[nodiscard]] bool busy() const;
    [[nodiscard]] bool streaming() const;
    [[nodiscard]] QString streamingText() const;
    [[nodiscard]] QString streamingReasoning() const;
    [[nodiscard]] int generationAttempt() const;
    [[nodiscard]] QString runFailureReason() const;
    [[nodiscard]] QString runFailureDetail() const;
    [[nodiscard]] bool compacting() const;
    [[nodiscard]] int contextTokens() const;
    [[nodiscard]] QString modelProvider() const;
    [[nodiscard]] QString modelId() const;
    [[nodiscard]] QString thinkingLevel() const;
    [[nodiscard]] int maxTurns() const;
    [[nodiscard]] qlonglong inputTokens() const;
    [[nodiscard]] qlonglong outputTokens() const;
    [[nodiscard]] qlonglong cacheReadTokens() const;
    [[nodiscard]] qlonglong cacheWriteTokens() const;
    [[nodiscard]] qlonglong reasoningTokens() const;
    [[nodiscard]] double costUsd() const;
    [[nodiscard]] bool canLoadEarlier() const;
    [[nodiscard]] int replayRemaining() const;
    [[nodiscard]] QString latestEntryId() const { return m_latestEntryId; }

    // 入站帧：应答（op + id + ok）按 id 匹配在途请求；事件（view / settled）
    // 应用到视图树或转发为信号。宿主传输回调里直接调用。
    Q_INVOKABLE void handleFrame(const QVariantMap &msg);

    // 附着：第一条频道请求必须是 attach（契约 §5）。
    Q_INVOKABLE void attach(const QVariantMap &window = {});

    // 进程断开（exited / startFailed）时由 PianoLink 调用：只翻转 attached 并清
    // 在途表——视图数据保留（QML 据此画「已断开」，恢复附着时整树替换）。
    void markDetached();

    // 会话摘要（契约 §5 ConversationSummary：attach / setTitle 应答与 conversations.list
    // 条目同形）：piano.meta 不在视图挂载面，标题只能从摘要来——attach / setTitle 应答
    // 与 PianoLink 的列表刷新三处同走这里。
    void applySummary(const QVariantMap &summary);

    // 提交族（submit op）：requestId 每次新铸 UUID。
    Q_INVOKABLE void send(const QString &text, const QVariantList &images = {});
    Q_INVOKABLE void steer(const QString &text, const QVariantList &images = {});
    Q_INVOKABLE void followUp(const QString &text, const QVariantList &images = {});
    // abort 的应答回来才发 submit（契约顺序）。
    Q_INVOKABLE void interruptAndSend(const QString &text, const QVariantList &images = {});
    Q_INVOKABLE void continueRun();

    Q_INVOKABLE void abort();
    // /quit：发 abort {background:true}，用独立请求 id + quitFinished 回报结果
    // （不能复用 Stop 的 commandFinished("abort")；Stop/interruptAndSend 也发 abort）。
    Q_INVOKABLE void quit();
    Q_INVOKABLE void compact(const QString &instructions = {});
    Q_INVOKABLE void reset(const QString &handoff = {});
    Q_INVOKABLE void forkFrom(const QString &entryId);
    // 重试 / 编辑重发（四期）：都走 fork 开新 sheet（fork 含 at 的历史），at 都是
    // 本轮首条 pi.user 条目（durable 的 at 必须是真实条目——第一轮之前无条目可用，
    // 所以编辑不能「从上一条分叉」）。retry：fork 后 continue；edit：fork 后
    // sidecar 先 reset 再 send 新文本（then: edit），模型上下文恰为「新文本起」。
    // 本轮首条由 QML 用 turnStartUserEntry 自取——「本轮」是客户端事实。
    Q_INVOKABLE void retryFrom(const QString &userEntryId);
    Q_INVOKABLE void editFrom(const QString &userEntryId, const QString &text);
    // 文件回卷（四期，前镜像）：rewind.list 问本轮改过哪些文件（含是否有前镜像），
    // rewind.apply 按路径恢复；errors 走 commandFailed。
    Q_INVOKABLE void rewindList(const QString &at);
    Q_INVOKABLE void rewindFiles(const QString &at, const QStringList &paths, bool force);
    // configure op（AgentChange 原词）。
    Q_INVOKABLE void setModel(const QString &provider, const QString &modelId);
    Q_INVOKABLE void setThinkingLevel(const QString &level);
    // 单次 configure 同时写 model 与 thinkingLevel（/model <route> [effort] 用）。
    Q_INVOKABLE void setModelAndThinking(const QString &provider, const QString &modelId,
                                         const QString &thinkingLevel);
    Q_INVOKABLE void setTitle(const QString &title);
    // inbox op（InboxEdit 一次一编辑）；id 为收箱行 submissionId 的十进制串。
    Q_INVOKABLE void queueRemove(const QString &id);
    Q_INVOKABLE void queueSetMode(const QString &id, const QString &mode);
    Q_INVOKABLE void queueMove(const QString &id, const QString &beforeId);
    // 暂存行「立即发送」：撤回该条后按忙闲——忙碌立即 interruptAndSend（abort
    // 应答后 submit，打断当前轮），空闲 send（排队条目的文本与图片一并重发；write/空内容忽略）。
    Q_INVOKABLE void sendNow(const QString &id);
    // entries op：以模型持有最老条目的 id 上界翻一页降序页，升序前置。
    Q_INVOKABLE void loadEarlier();

    // 导出（四期）：对三模型当前行的纯函数投影——`# 标题` + 元数据行 + 逐条目
    // Markdown（用户/助手/工具围栏/系统引注）；无 I/O。
    [[nodiscard]] Q_INVOKABLE QString exportMarkdown() const;
    // 「本轮」边界（纯函数 over 条目模型，id 十进制串按数值比较）：
    // turnStartUserEntry = ≤ entryId 的最大 pi.user 条目（本轮首条；retry / edit /
    // rewind 的 at）。无命中回空串。
    [[nodiscard]] Q_INVOKABLE QString turnStartUserEntry(const QString &entryId) const;

    // 录制回放（piano-harness/mock 形状）：回放模式下传输无操作、命令受理不产帧。
    Q_INVOKABLE bool loadRecording(const QUrl &file);
    Q_INVOKABLE void replayStep();
    Q_INVOKABLE void replayAll();

signals:
    void attachedChanged();
    // submit 被 durable 受理后回传 submissionId（暂存批注按 wire 文本精确绑定用）。
    void inputAccepted(const QString &submissionId, const QString &text, const QString &whenBusy);
    void keyChanged();
    void conversationIdChanged();
    void titleChanged();
    void parentConversationIdChanged();
    void cwdChanged();
    void lastErrorChanged();
    void busyChanged();
    void streamingChanged();
    void streamingTextChanged();
    void streamingReasoningChanged();
    void generationAttemptChanged();
    void runFailureReasonChanged();
    void runFailureDetailChanged();
    void compactingChanged();
    void contextTokensChanged();
    void modelProviderChanged();
    void modelIdChanged();
    void thinkingLevelChanged();
    void maxTurnsChanged();
    void inputTokensChanged();
    void outputTokensChanged();
    void cacheReadTokensChanged();
    void cacheWriteTokensChanged();
    void reasoningTokensChanged();
    void costUsdChanged();
    void canLoadEarlierChanged();
    void replayRemainingChanged();
    void latestEntryIdChanged();

    // 提交落定（契约 §6 settled 事件原样转发；reason 仅 unanswered 携带）。
    void settled(const QString &submissionId, const QString &status, const QString &reason);
    // ok:false 应答：op 名 + durable 错误类名（宿主按名字分支，不解析 message）。
    void commandFailed(const QString &op, const QString &errorName, const QString &message);
    void commandFinished(const QString &op);
    // quit() 专用 ack（按它发出的 abort 请求 id 匹配；attach 前排队失败/断线也回报）。
    void quitFinished(bool ok, const QString &errorName, const QString &message);
    // fork 应答：新会话的数值 id（十进制串）与标题——宿主据此开新 sheet 并以
    // attach { key, conversationId } 绑定
    void forked(const QString &conversationId, const QString &title);
    // 回卷面（四期）：rewind.list / rewind.apply 应答投影；at 原样带回调用串，
    // files 为 [{path, hasPreImage, currentChanged}]，result 为
    // { restored: string[], skipped: [{path, reason}] }（信封键已剥）。
    void rewindListReply(const QString &at, const QVariantList &files);
    void rewindApplied(const QString &at, const QVariantMap &result);

private:
    // 在途请求登记：id → ok/error 应答续体（可为空；handleFrame 同步调用）。
    using ReplyContinuation = std::function<void(const QVariantMap &reply)>;
    struct PendingReply {
        ReplyContinuation onOk;
        ReplyContinuation onError;
    };

    int sendRequest(const QString &op, const QVariantMap &body, ReplyContinuation onOk,
                    ReplyContinuation onError = {});
    // attach 完成前到达的命令（契约 §5：频道首条请求必须是 attach）：先排队，
    // attach 成功应答后按序补发（启动/重连间隙里用户点模型/思考档等不报错）
    struct QueuedRequest {
        QString op;
        QVariantMap body;
        ReplyContinuation onOk;
        ReplyContinuation onError;
    };
    void resolveQuit(bool ok, const QString &errorName, const QString &message);
    bool m_quitPending = false;
    void flushPreAttachQueue();
    void rejectPreAttachQueue(const QString &reason);
    void submitInput(const QString &text, const QVariantList &images, const QString &whenBusy);
    void answerAskRequest(const QString &callId, const QVariantMap &response);
    // fork 共面（forkFrom / retryFrom / editFrom 三入口同走；options 缺省无键，
    // 服务端 reason 缺省 "fork"）。应答续体共用 forked 投影。
    void forkWithOptions(const QString &entryId, const QVariantMap &options);
    // 「本轮」边界共面：id ≤ entryId 的最大 pi.user 条目 id（十进制串数值比较）。
    [[nodiscard]] QString adjacentUserEntry(const QString &entryId) const;
    // 每批视图变化（attach / view 事件）后重投影：模型 sync + 派生属性重读。
    // rootReplaced（attach / 整值 view 事件）时丢弃翻页前置页并按 before 重置翻页位。
    void refreshAfterBatch(bool rootReplaced);
    void refreshDerived();
    void resetForAttach();
    void setLastError(const QString &message);

    PianoChannelTransport *m_transport = nullptr;
    PianoEntryModel *const m_entries;
    PianoTimeline *const m_timeline;
    quint64 m_toolRevision = 0;
    QVariantList m_toolWindow;
    PianoToolCallModel *const m_toolCalls;
    PianoInboxModel *const m_inbox;
    PianoAskController *const m_ask;

    QVariant m_view;  // ConversationView：conversation / entries / before? / docs（map 形）
    QHash<int, PendingReply> m_pending;
    QList<QueuedRequest> m_preAttachQueue;
    int m_nextRequestId = 1;

    // 翻页状态：前置页（升序）+ 是否可能还有更早（视图 before / 页 next）。
    QVariantList m_earlierPages;
    bool m_fetchingEarlier = false;
    quint64 m_pageEpoch = 0;
    bool m_canLoadEarlier = false;

    // 回放状态。
    bool m_replayMode = false;
    QVariantList m_replayEvents;
    int m_replayCursor = 0;

    QString m_conversationId;
    QString m_lastError;

    // 派生属性现值（等值守卫的对比侧）。
    bool m_attached = false;
    // attach 在途：请求已发、应答未到——重入直接返回（第二条 attach 会被服务端以
    // 「频道已 attach」拒绝，宿主白收一个 commandFailed）；应答 / 失败 / 脱离复位
    bool m_attaching = false;
    QString m_key;
    QString m_title;
    QString m_parentConversationId;
    QString m_cwd;
    bool m_busy = false;
    bool m_streaming = false;
    QString m_streamingText;
    QString m_streamingReasoning;
    int m_generationAttempt = 0;
    QString m_runFailureReason;
    QString m_runFailureDetail;
    bool m_compacting = false;
    int m_contextTokens = 0;
    QString m_modelProvider;
    QString m_modelId;
    QString m_thinkingLevel;
    int m_maxTurns = 0;
    qlonglong m_inputTokens = 0;
    qlonglong m_outputTokens = 0;
    qlonglong m_cacheReadTokens = 0;
    qlonglong m_cacheWriteTokens = 0;
    qlonglong m_reasoningTokens = 0;
    double m_costUsd = 0.0;
    QString m_latestEntryId;
    QString m_answeringAskCallId;
};

}  // namespace steer::piano
