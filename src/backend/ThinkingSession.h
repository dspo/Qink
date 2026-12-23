#pragma once

#include <QtQml/qqmlregistration.h>

#include <QObject>
#include <QString>
#include <QVariant>
#include <QVariantList>

// ThinkingSession：thinking 会话端点——一张 sheet ↔ 一个会话的专属表面（信号 +
// 方法），由 ThinkingPort.attach(sessionId, workspaceRoot) 交到 sheet 手里，sheet
// 再注入给自己的子件（Composer / TranscriptView / RowActions / ToolCard /
// SuggestTriggers）。子件只跟注入的端点说话，不碰任何单例：
//   · 信号（冻结契约五信号 + queueReady 运维面）恒属本会话——多 sheet 常驻
//     （SheetHost 跨容器 / 分屏并存）时不会把别的会话的事件收进自己的转录；
//   · 方法恒投递到本会话——在哪个 sheet 输入就进哪个会话的 JSONL / workspace，
//     与「最近谁 open 过」无关（此前「单活跃槽位」模型的串台根因：事件广播到
//     全部 sheet、命令投给最后 open 的会话）。
// 实现：ThinkingPort（mock 单会话——台架 / qmltest 语境下 attach 返回自身）与
// ThinkingLink 的每会话端点（real，经 ThinkingPort.attach 委派）。本类只定义契约
// 与缺省 no-op 实现（mock 期未实现的运维面亦走缺省，见 ThinkingSession.cpp）；
// QML 侧不可实例化。
class ThinkingSession : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("ThinkingSession 只能经 ThinkingPort.attach 获取")

    Q_PROPERTY(QString sessionId READ sessionId NOTIFY sessionIdChanged)
    // 测试/诊断探针别名（原 QML 内部 `_session`；空串 = 未开）
    Q_PROPERTY(QString _session READ sessionId NOTIFY sessionIdChanged)
    Q_PROPERTY(bool mockMode READ mockMode WRITE setMockMode NOTIFY mockModeChanged)
    // ---- 三档运维真源（审批 / 访问 / 推理力度；语义见 ThinkingLink.h 对应节）----
    Q_PROPERTY(QString approvalMode READ approvalMode NOTIFY approvalModeChanged FINAL)
    Q_PROPERTY(
        QString accessMode READ accessMode WRITE setAccessMode NOTIFY accessModeChanged FINAL)
    Q_PROPERTY(QString effort READ effort WRITE setEffort NOTIFY effortChanged FINAL)

public:
    // QML 信号名为 event(type,payload)（QML onEvent）；引入基类 QEvent 入口避免
    // -Woverloaded-virtual 隐藏告警（QML 信号面仍只暴露契约两参 event）。
    using QObject::event;

    ~ThinkingSession() override = default;
    ThinkingSession(const ThinkingSession &) = delete;
    ThinkingSession &operator=(const ThinkingSession &) = delete;

    virtual QString sessionId() const { return {}; }
    virtual bool mockMode() const { return false; }
    virtual void setMockMode(bool) {}
    virtual QString approvalMode() const { return {}; }
    virtual QString accessMode() const { return {}; }
    virtual QString effort() const { return {}; }

    // ---- 冻结契约：方法面 ----
    Q_INVOKABLE virtual void sendUser(const QVariant &, const QVariant &);
    Q_INVOKABLE virtual void steer(const QString &);
    Q_INVOKABLE virtual void followUp(const QString &);
    // 发送三模式（sendWithMode 面）：mode = "interrupt"|"steer"|"queue"。
    Q_INVOKABLE virtual void sendWithMode(const QString &, const QString &, const QVariant &);
    // ---- 带图发送面（issues-1222 #3 段一）：上面四个冻结签名零改动，图片走 *WithImages
    // 新方法——images = [{type:"image", data:<base64>, mimeType}]（QVariantList），与业务
    // dispatch 的 images 字段同形；空数组等价无图版本。缺省实现委托无图版本（mock /
    // 只关心文本的子类零改动）；real 端点（ThinkingLinkSession）拼 JSON 携 images 键。
    Q_INVOKABLE virtual void sendUserWithImages(const QVariant &text, const QVariant &quotes,
                                                const QVariant &images);
    Q_INVOKABLE virtual void steerWithImages(const QString &text, const QVariant &images);
    Q_INVOKABLE virtual void followUpWithImages(const QString &text, const QVariant &images);
    Q_INVOKABLE virtual void sendWithModeWithImages(const QString &text, const QString &mode,
                                                    const QVariant &quotes, const QVariant &images);
    Q_INVOKABLE virtual void abort(const QString &);
    Q_INVOKABLE virtual void approve(const QString &, const QString &);
    Q_INVOKABLE virtual void requestCommands();
    Q_INVOKABLE virtual void requestFiles(const QString &);
    Q_INVOKABLE virtual void close();
    // 快照投递请求（同步发射 snapshotReady → link_error → stateChanged）：sheet 在
    // 拿到端点、子件绑定落定后的下一轮事件循环调用一次（attach 自身不投递，见
    // ThinkingLink.h）。mock 端点无快照面（open 已起播时间线）：no-op。
    Q_INVOKABLE virtual void requestSnapshot();
    // 强释兜底（SheetLifecycle.forceHook）：只回收本会话，不波及其他会话。
    Q_INVOKABLE virtual void forceClose();
    // 可见性注入（sheet 按 shown 喂）：unread = 不可见期间轮次收尾。
    Q_INVOKABLE virtual void notifyShown(bool);

    // ---- queue 面板运维面（契约外；items 元素形状见 ThinkingLink.h）----
    Q_INVOKABLE virtual void requestQueue();
    Q_INVOKABLE virtual void queueRemove(const QString &);
    Q_INVOKABLE virtual void queueSetMode(const QString &, const QString &);
    Q_INVOKABLE virtual void queueReorder(const QString &, const QString &);
    Q_INVOKABLE virtual void queueClear();
    Q_INVOKABLE virtual void queueSendNow(const QString &);

    // ---- edit / retry / fork / rewind（行级动作面，回执经 event 信号外发）----
    Q_INVOKABLE virtual void editUserRow(const QString &, const QString &);
    Q_INVOKABLE virtual void retryTurn(const QString &);
    Q_INVOKABLE virtual void forkFromRow(const QString &);
    Q_INVOKABLE virtual void rewindFiles(const QString &, const QVariant &);

    // ---- 模型 / 登录 / 用量 / 三档运维面（回执经 event 信号外发）----
    Q_INVOKABLE virtual void copyToClipboard(const QString &);
    Q_INVOKABLE virtual void requestModelsFor(const QString &);
    Q_INVOKABLE virtual void requestLogin();
    Q_INVOKABLE virtual void loginSelect(const QString &);
    Q_INVOKABLE virtual void loginCancel();
    Q_INVOKABLE virtual void loginApiKey(const QString &, const QString &);
    Q_INVOKABLE virtual void requestUsage();
    Q_INVOKABLE virtual void setModel(const QString &, const QString &);
    Q_INVOKABLE virtual void setApprovalMode(const QString &);
    Q_INVOKABLE virtual void setAccessMode(const QString &);
    Q_INVOKABLE virtual void setEffort(const QString &);

signals:
    void sessionIdChanged();
    void mockModeChanged();
    // Pi 事件词汇（接线方案 §0 表），已合帧（40ms，delta 每 tick 每行单事件）。
    void event(const QString &type, const QVariant &payload);
    // JSONL 回放快照（entries：解析后的行对象 + rowSeq；blockId 重建归 UI 归约器）。
    void snapshotReady(const QString &sessionId, const QVariant &entries);
    void stateChanged(bool busy, bool unread, bool failed);
    void commandsReady(const QVariantList &list);
    void filesReady(const QString &query, const QVariantList &list);
    // 待发消息快照（requestQueue 拉取 / dispatch 入队·改写·摘除·drain 后推送）。
    void queueReady(const QVariantList &list);
    // 三档运维真源翻转：UI 徽标 / 选择钮绑定即时联动。
    void approvalModeChanged();
    void accessModeChanged();
    void effortChanged();

protected:
    explicit ThinkingSession(QObject *parent = nullptr) : QObject(parent) {}
};
