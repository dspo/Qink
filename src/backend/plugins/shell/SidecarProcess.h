#pragma once

#include <QtQml/qqml.h>

#include <QHash>
#include <QJSValue>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantMap>
#include <memory>

#include "SidecarDeclarations.h"
#include "host/SidecarRuntime.h"

namespace steer::plugin {

class SidecarChannel;
class SidecarPlugin;

// 接收端过滤（SidecarProcess 与 SidecarChannel 的 filter 属性共用一个解释）：
// filter 非 callable（未设 / undefined / null）= 不过滤；callable 以**文本面**
// 为唯一实参调用（QML 没有 TextDecoder，字节面对 QML 不友好），返回假（含
// undefined）即该条不发——bytes 与 text 两个信号都不发；调用抛错按「不发」
// 处理并告警（过滤是接收端自己的选择，坏过滤器不该把消息硬塞给它）。它不
// 改变投递规则：消息仍按地址送达，一个句柄只收自己的（issue_2 §2.2）
bool filterAccepts(const QJSValue &filter, const QString &text);

// filter 属性写入时的规范化：callable 或空值原样收下；其余值视同未设并告警
//（否则每条消息都要再告警一次）。who 进告警文案
QJSValue normalizeFilter(const QJSValue &filter, const char *who);

// spawn 的逐实例选项（SidecarPlugin::spawn 的 options 校验后的形态）。声明里
// 没有这些——它们是「这一次启动」的事，不是应用的事
struct SidecarSpawnOptions {
    // 显式 argv（不经 shell）。manifest runtime 块未声明 argv，所以这就是全部
    // 参数；将来声明加 argv 时按「声明在前、选项追加在后」拼接
    QStringList argv;
    // 工作目录；空 = 不设置（沿用宿主当前目录）
    QString workingDir;
};

// 进程级句柄（qink-plugin-shell，issues-1210 issue_2 §2.1/§2.2）：一个 sidecar
// 进程的通信面。直接写 = 写公共频道（帧体地址为空）；带地址的帧按地址投给
// 频道级句柄（SidecarChannel），地址命中活频道只投该频道。进程生命周期与
// 通信句柄分离：单实例由 SidecarPlugin::instance 取得（父为插件，宿主监管），
// 多实例由 spawn 取得（无父，前端自管生命周期）。本类只组合
// steer::host::SidecarRuntime 并解释插件自己的路由词汇（/host 的
// channel.open 应答、帧体地址），不看负载内容（宪法 §3.2）。
// 入站路由：address 命中活频道 → 只投该频道；address "" → 本句柄公共频道
//（经 filter）；其余 → 告警丢弃，管道不失步。/host 行：op=="channel.open"
// → 按应答里的 address 找频道发 opened/openFailed；channel.close / channel.state
// 找活频道收口/转发；event（issues-1208 issue_7）过闸门 + 活频道校验后发布到宿主
// EventBus（不进 hostReceived）；其余原样 hostReceived。
// 队列作废（pendingFramesDropped）：unwrapFrame 还原帧体后按地址分发——命中
// 的频道各发一次 pendingDropped，其余（含空地址）本句柄发 pendingDropped。
// 头文件依赖方向：SidecarChannel.h 包含本头（它的 process 属性要完整类型），
// 本头只前置声明 SidecarChannel（表存 QPointer、返回裸指针，不需要完整类型）
class SidecarProcess : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_UNCREATABLE("sidecar processes are obtained through SidecarPlugin")

    Q_PROPERTY(QString appId READ appId CONSTANT)
    Q_PROPERTY(bool running READ running NOTIFY runningChanged)
    Q_PROPERTY(qint64 pid READ pid NOTIFY runningChanged)
    Q_PROPERTY(QString stderrTail READ stderrTail NOTIFY stderrTailChanged)
    // 最近一次握手的 hello 应答（进程就绪即有）。进程退出不清——绑定只认
    // ready，清了不通知反而留下过期值
    Q_PROPERTY(QVariantMap helloReply READ helloReply NOTIFY ready)
    // 公共频道接收端过滤（filterAccepts 语义）
    Q_PROPERTY(QJSValue filter READ filter WRITE setFilter NOTIFY filterChanged)

public:
    // 插件建句柄的形态（instance/spawn）：plugin 是权限闸门（permit）与声明
    // 来源；单实例 parent=插件、spawn parent=nullptr（有引擎时 JavaScriptOwnership）
    SidecarProcess(const SidecarDeclaration &decl, const SidecarSpawnOptions &options,
                   SidecarPlugin *plugin, QObject *parent = nullptr);
    // headless 直驱形态：无选项、无插件——无闸门可问等同放行（v1 本就全放行）
    explicit SidecarProcess(const SidecarDeclaration &decl, QObject *parent = nullptr);
    ~SidecarProcess() override;

    QString appId() const { return m_decl.appId; }
    const SidecarDeclaration &declaration() const { return m_decl; }
    bool running() const { return m_runtime->running(); }
    qint64 pid() const { return m_runtime->pid(); }
    QString stderrTail() const { return m_runtime->stderrTail(); }
    QVariantMap helloReply() const { return m_helloReply; }
    QJSValue filter() const { return m_filter; }
    void setFilter(const QJSValue &filter);

    // new：铸新地址、登记、发 channel.open；应答经频道的 opened()/openFailed()
    // 回来。频道父为本句柄（CppOwnership）。经权限闸门 op "channel.new"
    Q_INVOKABLE SidecarChannel *newChannel(const QVariantMap &params = {});

    // 纯铸造：uuid 去括号，不建频道、不发帧。调用方的地址要在建频道之前就定下来时
    // 用它（Pi 的会话 id 是 sheet 的持久身份，sheet id 落盘在前，开频道在后）
    Q_INVOKABLE QString mintAddress() const;

    // get：活频道原样返回；否则建句柄按地址登记，不通知 sidecar（找回不重建）。
    // 空地址 → nullptr。经权限闸门 op "channel.get"
    Q_INVOKABLE SidecarChannel *getChannel(const QString &address);

    // 只读查找：活频道或 nullptr，**不建句柄**（getChannel 会顺手建一个，与 sheet
    // 声明式持有的频道撞地址 1:1）。QML 绑定与自检探针用
    Q_INVOKABLE SidecarChannel *findChannel(const QString &address) const;

    // 公共频道（address ""）：帧体 = ' ' + 负载。文本面 = UTF-8 编解码。
    // 经权限闸门 op "send"
    Q_INVOKABLE void send(const QString &text);
    Q_INVOKABLE void sendBytes(const QByteArray &bytes);

    // 主动结束：清握手拉黑 + SidecarRuntime::stop（关 stdin → 宽限 → 杀进程组）。
    // 经权限闸门 op "stop"
    Q_INVOKABLE void stop();

    // 自检/诊断旋钮（非 QML 面）：入站单帧上限，转给分帧器
    void setMaxLineBytes(int bytes) { m_runtime->setMaxLineBytes(bytes); }

    // —— 频道面（SidecarChannel 经 friend 调用；不是 QML 面）——
    // 活频道是否占用该地址（惰性清理空槽后判）
    bool hasChannel(const QString &address);
    // 以 channel->address() 登记；已被别的活频道占用 → false（调用方不登记）
    bool registerChannel(SidecarChannel *channel);
    // 从表里摘掉自己（条目不是自己时不动——地址已被后来者登记的边界）
    void unregisterChannel(SidecarChannel *channel);
    // establish 的进程半边：地址已设则用它（调用方的地址在前、开频道在后的形态；
    // 重发 channel.open 也走这里——幂等 open 的重发面），未设才铸新地址；登记、
    // 发 channel.open。params 为空 = 复用该频道上次 open 的参数
    QString openChannel(SidecarChannel *channel, const QVariantMap &params);
    // 宿主自定键刷新：STEER_STATE_DIR（宿主的状态根，对全部 sidecar 的约定）值随
    // 进程环境而变（自检 qputenv 隔离），每次冷启前重算写进 runtime spec
    void ensureHostEnv();
    // 向指定地址写（帧体 = address + ' ' + 负载）；address 空 = 公共频道
    void sendToChannel(const QString &address, const QByteArray &payload);
    // /host JSON 行：{"op":op,"address":address[,"params":params]}（params 非空才带）
    void sendHostOp(const QString &op, const QString &address, const QVariantMap &params = {});
    // 从启动队列摘掉该地址尚未发出的 channel.open（close 取消建立）
    void cancelQueuedChannelOpen(const QString &address);
    // 权限闸门转发：SidecarPlugin::permit(op, appId)；无插件（headless 直驱）放行
    bool permitted(const QString &op) const;

signals:
    // hello 应答版本匹配（进程就绪）：SidecarRuntime::ready 原样
    void ready(const QVariantMap &helloReply);
    // 公共频道（address ""）的帧，经 filter：先 bytes 再 text
    void messageReceived(const QString &text);
    void bytesReceived(const QByteArray &bytes);
    // 应用控制路由的非 hello 行（原样）
    void controlReceived(const QVariantMap &msg);
    // 宿主路由行（channel.open 应答之外，原样；如 channel.close 的 ack）
    void hostReceived(const QVariantMap &msg);
    // 进程级事件：本句柄发一次，再转发给全部活频道（同名信号）
    void exited(int exitCode);
    void startFailed(const QString &reason);
    void pendingDropped();
    void runningChanged();
    void stderrTailChanged();
    void filterChanged();

private:
    // 按声明 + 选项装配 SidecarSpec（路径候选/覆盖键/控制路由/分帧/协议版本）
    static steer::host::SidecarSpec makeSpec(const SidecarDeclaration &decl,
                                             const SidecarSpawnOptions &options);
    void connectRuntime();
    QList<SidecarChannel *> liveChannels();
    void onFrameReceived(const QString &address, const QByteArray &payload);
    void onHostLine(const QVariantMap &msg);
    void onPendingFramesDropped(const QList<QByteArray> &frames);
    void onExited(int exitCode);
    void onStartFailed(const QString &reason);

    SidecarDeclaration m_decl;
    QPointer<SidecarPlugin> m_plugin;
    std::unique_ptr<steer::host::SidecarRuntime> m_runtime;
    // address → 频道（QPointer：QML 拥有的频道随时可能销毁，查找时惰性清理）
    QHash<QString, QPointer<SidecarChannel>> m_channels;
    QVariantMap m_helloReply;
    QJSValue m_filter;
};

}  // namespace steer::plugin
