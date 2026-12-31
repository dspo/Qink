#pragma once

#include <QtQml/qqmlregistration.h>

#include <QAbstractListModel>
#include <QByteArray>
#include <QHash>
#include <QList>
#include <QObject>
#include <QPointer>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QUrl>
#include <QVariantList>
#include <QVariantMap>
#include <QtQml/QJSEngine>
#include <QtQml/QQmlEngine>
#include <functional>

#include "PianoCatalogModels.h"
#include "PianoConversation.h"
#include "plugins/shell/SidecarChannel.h"
#include "plugins/shell/SidecarDeclarations.h"

class QTimer;

namespace steer::plugin {
class SidecarProcess;
}  // namespace steer::plugin

namespace steer::piano {

// Piano 子应用的进程装配层（docs/piano-host.md）：QML 单例，持有一个 piano
// sidecar 进程句柄（SidecarProcess headless 直驱形态），驱动会话频道与进程级
// 操作。职责只有四件：懒启动收尾（ready/exited/startFailed → 状态属性 + 全体
// 会话重附着）、进程级 op（/process 请求按自增 id 应答匹配、login.* / report
// 事件投影为信号）、会话频道装配（mint 地址 → getChannel → 传输注入 →
// channel.open → attach，入站帧 → handleFrame）、两张目录模型。
//
// 生命周期：懒启动归 SidecarRuntime（首帧触达才拉起）；进程退出后频道仍在表里
//（established 翻 false），下次请求重启进程并在 ready 后逐频道重发 channel.open
//（幂等 open 的重发面）→ conversation->attach(window)——崩溃/重启恢复路径。
// 关闭 sheet = 脱离：PianoConversation 按会话键存活到进程生命周期结束，重开
// sheet 与侧栏看到的是活状态。
class PianoLink : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 进程就绪（hello 握手 ok）。false 时命令仍可发（排队 + 懒启动）。
    Q_PROPERTY(bool ready READ ready NOTIFY readyChanged)
    // idle | starting | ready | failed：首帧前 idle，首帧触达即 starting，
    // 握手 ok 转 ready；exited（非 0 退出码）/ startFailed 转 failed。
    Q_PROPERTY(QString status READ status NOTIFY statusChanged)
    // failed / exited 的人话（未失败为空串）。
    Q_PROPERTY(QString statusError READ statusError NOTIFY statusErrorChanged)
    // conversations.list 行模型（CONSTANT：对象身份不变，内容经模型信号刷新）。
    Q_PROPERTY(steer::piano::PianoConversationListModel *conversations READ conversations CONSTANT)
    // models.list 扁平模型（CONSTANT 同上）。
    Q_PROPERTY(steer::piano::PianoModelModel *models READ models CONSTANT)
    // 最近一次握手的 hello 应答（进程退出不清，与 SidecarProcess 同口径）。
    Q_PROPERTY(QVariantMap helloReply READ helloReply NOTIFY helloReplyChanged)
    // models.list 应答的诊断报告（契约 §4 CatalogReport 原样：agentDir、auth/models.json/
    // settings.json 的路径与存在/可读/解析错误、有凭据的 provider）。目录为空时 QML 据
    // 此说出真实原因，而不是只报「没有可用模型」——前代 Thinking 死在授予 seam 静默
    // 返回空上，UI 却怪用户没配置
    Q_PROPERTY(QVariantMap modelsReport READ modelsReport NOTIFY modelsReportChanged)
    // login.providers 应答（契约 §4）：可登录 provider 清单——目录已注册者 + pi-ai
    // 内置目录（含未登录的内置 provider，如 opencode-go）。登录卡的 Provider 列表
    // 用它，未登录的 provider 也才有登录入口
    Q_PROPERTY(QVariantList loginProviders READ loginProviders NOTIFY loginProvidersChanged)
    // conversations.graph 应答（四期分叉 graph：{ nodes, edges }，信封键已剥）——
    // refreshGraph 请求后刷新，无请求前为空 map。
    Q_PROPERTY(QVariantMap forkGraph READ forkGraph NOTIFY forkGraphChanged)
    // usage.go 应答原样（{ available, reason?, rolling?, weekly?, monthly?, fetchedAt }，
    // 信封键已剥）——refreshGoUsage 请求后刷新，无请求前为空 map。
    Q_PROPERTY(QVariantMap goUsage READ goUsage NOTIFY goUsageChanged)

public:
    // QML 单例入口：经引擎 AppRegistry 单例查 appId "piano" 的声明；manifest
    // 未注册时也创建（status=failed + statusError，manifest 落地后自然恢复）。
    // 类**不可默认构造**（Qt 6 对可默认构造的 QML_SINGLETON 走默认构造、不调
    // create()——装配查找就永远不跑）；无声明形态经标签构造表达，create()
    // 是引擎唯一的实例化入口。
    static PianoLink *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);
    // 测试/工具直驱：显式声明（envOverride 指向夹具等）。
    explicit PianoLink(const plugin::SidecarDeclaration &decl, QObject *parent = nullptr);
    // 无声明形态的标签构造（类不可默认构造；create() 的 manifest 未注册分支用）
    struct UnregisteredTag {
        explicit UnregisteredTag() = default;
    };
    explicit PianoLink(UnregisteredTag, QObject *parent = nullptr);
    // 无声明形态（create() 查不到 manifest 时用）：无进程句柄，status=failed。

    [[nodiscard]] bool ready() const;
    [[nodiscard]] QString status() const;
    [[nodiscard]] QString statusError() const;
    [[nodiscard]] PianoConversationListModel *conversations();
    [[nodiscard]] PianoModelModel *models();
    [[nodiscard]] QVariantMap helloReply() const;
    [[nodiscard]] QVariantMap modelsReport() const;
    [[nodiscard]] QVariantList loginProviders() const;
    [[nodiscard]] QVariantMap forkGraph() const;
    [[nodiscard]] QVariantMap goUsage() const;

    // 会话频道装配：按宿主键取活会话（存在即返回，重开 sheet 同一对象），
    // 不存在则立即创建（key / cwd 就位）并开频道；channel.open 应答回来才
    // conversation->attach（第一条频道请求必须是 attach，契约 §5）。
    // workspaceRoot 为空 = 不带 cwd 附着（服务端 NotFound 即 commandFailed 面）。
    // conversationId 非空 = 把宿主键绑到既有会话（fork 进新 sheet / 重开历史）；
    // 空串 = 按 key 附着（不存在且有 cwd 则新建）
    Q_INVOKABLE steer::piano::PianoConversation *attach(const QString &key,
                                                        const QString &workspaceRoot,
                                                        const QString &conversationId = {});
    // 只读观察（子代理只读页签）：按 conversationId 附着既有会话，不把宿主键绑到
    // 它——attach 不带 key，服务端不写 piano.meta.key、不占键位，同一子会话可被
    // 多个只读页签附着，关闭重开也不会撞「会话已有异键」的 Conflict。slotKey 只是
    // 宿主侧槽位身份（频道装配 / 活会话复用按它索引），与协议 attach 的 key 无关。
    Q_INVOKABLE steer::piano::PianoConversation *attachObserved(const QString &slotKey,
                                                                const QString &conversationId);
    // /quit：发 abort {background:true} 并收尾槽位（关频道、摘 slot、删旧会话对象；
    // 历史保留在 durable，重开走 attach 新槽）。立即返回：页签可先关，清理解耦。
    // 重复调用/未知 key 幂等 no-op。
    Q_INVOKABLE void quitConversation(const QString &key);
    // 活会话查找（无则 nullptr）。
    Q_INVOKABLE steer::piano::PianoConversation *conversationForKey(const QString &key) const;
    // 已被会话占用的宿主键（conversations.list 摘要 + 活槽/终止槽）：宿主铸新
    // sheet id 时避开，保证不把 /new 键复用成旧会话的 piano.meta.key。
    Q_INVOKABLE QStringList conversationKeys() const;
    // 进程级目录刷新（conversations.list / models.list 应答重建模型）。
    Q_INVOKABLE void refreshConversations();
    Q_INVOKABLE void refreshModels();
    // 应用启动预热：不等打开 Piano sheet 就拉起 sidecar 并刷新目录/会话列表
    Q_INVOKABLE void warmUp();
    // 分叉 graph（四期）：conversations.graph { conversationId } 应答落 forkGraph
    //（{ nodes, edges }，沿 parent 边上溯到根再收全部后代）。
    Q_INVOKABLE void refreshGraph(const QString &conversationId);
    // opencode-go 用量面（四期）：usage.go {} 应答原样落 goUsage；非 2xx 侧
    // available:false + reason，无凭据/无 org 同形——失败也是合法载荷，不走
    // commandFailed。
    Q_INVOKABLE void refreshGoUsage();
    // 落盘（四期导出/看图器）：原子写（QSaveFile 同目录临时文件 + rename），
    // 自动建父目录；失败 emit commandFailed("saveFile", "Error", 原因) 并回 false，
    // 空路径直接拒。
    Q_INVOKABLE bool saveTextFile(const QString &path, const QString &text);
    // data:<mime>;base64,<...> 解码后同 saveTextFile 落盘；形状不对/解码失败同样
    // commandFailed + false。
    Q_INVOKABLE bool saveDataUrl(const QString &path, const QString &dataUrl);
    // /export 缺省落点：<cwd>/<yyyyMMdd-HHmm>-<slug>.md（标题空回落「无标题」；
    // slug 保留字母/数字/CJK，其余归一为「-」，40 字截断）。纯函数，不落盘。
    [[nodiscard]] Q_INVOKABLE QString exportPath(const QString &cwd, const QString &title) const;
    // 导出会话 Markdown 落盘：path 为空取 exportPath，非空原样当路径（剪贴板
    // 分支不在此——HostClipboard 是 GUI 单例，归 QML 一行）。目标已在场且未
    // overwrite → { ok:false, exists:true, path }（宿主二次确认后带 overwrite 重调）；
    // 成功 { ok:true, path }。
    [[nodiscard]] Q_INVOKABLE QVariantMap exportConversation(
        steer::piano::PianoConversation *conversation, const QString &path, bool overwrite = false);
    // 登录面（契约 §4）：start 后事件经 loginNotify / loginPrompt / loginDone
    // 到达；loginId 从事件取。成功落地的 login.done(ok) 之后自动刷新两张目录。
    Q_INVOKABLE void loginStart(const QString &provider, const QString &method);
    Q_INVOKABLE void loginAnswer(const QString &loginId, const QString &promptId,
                                 const QString &value);
    Q_INVOKABLE void loginCancel(const QString &loginId);
    Q_INVOKABLE void loginLogout(const QString &provider);
    // 主动停（app quit 路径；SidecarProcess::stop：清握手拉黑 + 关 stdin 宽限杀）。
    Q_INVOKABLE void shutdown();

signals:
    void readyChanged();
    void statusChanged();
    void statusErrorChanged();
    void helloReplyChanged();
    void modelsReportChanged();
    void loginProvidersChanged();
    void forkGraphChanged();
    void goUsageChanged();
    // 进程级 op 的 ok:false（与 PianoConversation::commandFailed 区分：
    // 这是 link 面——conversations/models/login 族）。
    void commandFailed(const QString &op, const QString &errorName, const QString &message);
    // login.notify 事件投影（pi-ai notify 原词映射：info/progress → message，
    // auth_url → url，device_code → userCode + verificationUri）。
    void loginNotify(const QString &loginId, const QString &type, const QString &message,
                     const QUrl &url, const QString &userCode, const QUrl &verificationUri);
    // login.prompt 事件投影（prompt 原词：type/message/options/defaultValue）。
    void loginPrompt(const QString &loginId, const QString &promptId, const QString &type,
                     const QString &message, const QVariantList &options,
                     const QString &defaultValue);
    // login.done 终态（error 仅 ok=false 携带；宿主自己 cancel 的无 done）。
    void loginDone(const QString &loginId, bool ok, const QString &error);
    // report 事件（HarnessOptions.onReport 原样转发）。
    void report(const QVariantMap &report);

private:
    // 一个活会话的频道装配（键 = 宿主会话键）：会话与频道随进程生命周期存活。
    struct ConversationSlot {
        quint64 slotId = 0;
        QString key;
        PianoConversation *conversation = nullptr;
        // QPointer：QPointer 防止 close() 后 SidecarChannel deleteLater 造成裸指针悬空。
        QPointer<plugin::SidecarChannel> channel;
        QVariantMap window;     // attach 窗口（重附着重放同一窗口）
        bool openSent = false;  // channel.open 在途/已开（退出即复位，防重复 open）
        // /quit 终止状态机：terminating 槽从 m_slots 移入 m_terminatingSlots，
        // 旧键可立即被重开的新槽占用；finalized 保证幂等收尾只走一次。
        bool terminating = false;
        bool finalized = false;
        bool channelCloseRequested = false;
        // 同 conversationId 旧槽尚未 finalize 时，新 attach 建的槽挂起等待该
        // 槽 id（finalize 后唤醒 openSlotChannel），返回新 conversation 对象。
        quint64 waitingForSlotId = 0;
        QTimer *quitTimer = nullptr;
    };
    // /process 在途应答：id → op + ok 应答续体（可为空）。
    struct PendingOp {
        QString op;
        std::function<void(const QVariantMap &reply)> onOk;
    };

    void connectProcess();
    [[nodiscard]] bool hasProcess() const { return m_process != nullptr; }
    void ensureStarting();
    int sendProcessRequest(const QString &op, const QVariantMap &body,
                           std::function<void(const QVariantMap &reply)> onOk);
    void refreshLoginProviders();
    void onControlReceived(const QVariantMap &msg);
    void onProcessEvent(const QVariantMap &msg);
    void onReady(const QVariantMap &helloReply);
    void onExited(int exitCode);
    void onStartFailed(const QString &reason);
    // 进程退出 / 启动失败时在途 /process 请求的续体永远不会被调用：逐条以
    // commandFailed 通知宿主后清空（不让条目跨重启累积）
    void failPending(const QString &reason);
    void markAllDetached();
    void openSlotChannel(const QString &key);
    void connectSlot(const QString &key);
    // 建槽共面（attach / attachObserved）：活槽按键命中则复用（频道没开就补开），
    // 否则新建会话 + 频道槽。bindHostKey = 把 key 写进会话（协议 attach 带 key）；
    // 只读观察不带——会话只持 conversationId
    [[nodiscard]] PianoConversation *attachSlot(const QString &key, const QString &workspaceRoot,
                                                const QString &conversationId, bool bindHostKey);
    [[nodiscard]] ConversationSlot *slotById(quint64 slotId);
    [[nodiscard]] quint64 terminatingSlotFor(const QString &key,
                                             const QString &conversationId) const;
    void finalizeSlot(quint64 slotId);
    void completeFinalizeSlot(quint64 slotId);
    void wakeWaiters(quint64 slotId);
    void onQuitTimeout(quint64 slotId);

    PianoConversationListModel *const m_conversationListModel;
    PianoModelModel *const m_modelModel;
    plugin::SidecarProcess *m_process = nullptr;
    QHash<QString, ConversationSlot> m_slots;
    QHash<quint64, ConversationSlot> m_terminatingSlots;
    QHash<QString, quint64> m_terminatingByConversation;
    QSet<QString> m_knownConversationKeys;
    quint64 m_nextSlotId = 1;
    QHash<int, PendingOp> m_pending;
    int m_nextRequestId = 1;

    bool m_ready = false;
    QString m_status = QStringLiteral("idle");
    QString m_statusError;
    QVariantMap m_helloReply;
    QVariantMap m_modelsReport;
    QVariantList m_loginProviders;
    QVariantMap m_forkGraph;
    QVariantMap m_goUsage;
};

}  // namespace steer::piano
