#pragma once

#include "SidecarProcess.h"

#include <QByteArray>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantMap>
#include <QtQml/qqml.h>

namespace steer::plugin {

// 频道级句柄（qink-plugin-shell，issues-1210 issue_2 §2.2）：负责一条通道的
// 消息收发，地址由它携带——写出去时宿主加地址前缀，收进来只收属于本频道的
// 帧，其他频道与进程级公共频道都收不到（结构隔离）。地址是不透明字符串
//（QUuid 去括号；有的 sidecar 会用别的形态，如 Pi 的 subsession 地址），宿主
// 原样使用不解析。
//   - new 一步完成「生成地址 + 通知 sidecar 建立频道」：establish()（QML 声明
//     式）或 SidecarProcess::newChannel()（命令式）；sidecar 的应答经
//     opened()/openFailed() 回来。地址已写（调用方的地址在前、开频道在后，如
//     sheet 的会话 id）时 establish() 用它而不铸新地址；重发 channel.open 也走
//     establish()（幂等 open 的重发面：页面重载后重放在途一轮）；params 省略 =
//     复用上次 open 的参数。
//   - get 只找回不重建：attach()/address 属性写入，用于页面重载后继续原频道；
//     不通知 sidecar。
//   - close 发 channel.close、等 sidecar 的 ack 才注销并发 closed()（进程没跑
//     立即收口，不拉起；进程退出/启动失败也收口）；进程退出不自动重建频道
//    （established 转 false，exited 照发）。
//   - sidecar 可报告频道状态：state 是封闭词汇 loading / ready / running /
//     waiting / error，stateData 是随附的一份数据（对宿主不透明，晚连可读现值）；
//     整条通知经 stateReceived 原样再发一次。
// 所有权：命令式建的（newChannel/getChannel）父为进程句柄（CppOwnership），
// close() 后 deleteLater；QML 声明式建的归 QML（可作 WebChannel.id 注册给网页
// 前端），析构时从进程的频道表注销（表存 QPointer，惰性清理）
class SidecarChannel : public QObject {
    Q_OBJECT
    QML_ELEMENT

    // 所属进程句柄。换进程 = 从旧进程的频道表注销、按当前地址登记到新进程
    Q_PROPERTY(SidecarProcess *process READ process WRITE setProcess NOTIFY processChanged)
    // 频道地址。写入 = attach（找回不重建，不通知 sidecar；经 channel.get 闸门）；
    // 同一地址已被别的活频道占用时拒绝写入并告警（地址 1:1）
    Q_PROPERTY(QString address READ address WRITE setAddress NOTIFY addressChanged)
    // channel.open 应答 ok 之后为 true；openFailed / close / 进程退出转 false
    Q_PROPERTY(bool established READ established NOTIFY establishedChanged)
    // 本频道接收端过滤（filterAccepts 语义）
    Q_PROPERTY(QJSValue filter READ filter WRITE setFilter NOTIFY filterChanged)
    // sidecar 报告的频道状态（/host channel.state）：loading / ready / running /
    // waiting / error，封闭词汇；从未报告过为空。带 NOTIFY 的属性：页面晚连上
    // 通道也能读到现值
    Q_PROPERTY(QString state READ state NOTIFY stateChanged)
    // 最近一份状态随附数据（不透明，原样存）；从未报告过为空 map
    Q_PROPERTY(QVariantMap stateData READ stateData NOTIFY stateChanged)
    // sidecar 随状态给的框架级字段（可缺省）：最近一次活动时刻（epoch ms，0 = 未报）
    // 与一句话人话（终止询问对话框直接用）。都随最近一份 channel.state 更新
    Q_PROPERTY(qint64 lastActiveAt READ lastActiveAt NOTIFY stateChanged)
    Q_PROPERTY(QString stateSummary READ stateSummary NOTIFY stateChanged)

public:
    explicit SidecarChannel(QObject *parent = nullptr);
    ~SidecarChannel() override;

    // new：须先设 process，否则空串 + 告警。地址已写则用它（不铸新地址），未写
    // 才铸；登记、发 /host {"op":"channel.open","address":…,"params":<原样>}；
    // 返回地址，应答经 opened()/openFailed() 回来。params 省略（空）= 复用该
    // 频道上次 open 的参数。经权限闸门 op "channel.new"
    Q_INVOKABLE QString establish(const QVariantMap &params = {});

    // get：= 写 address 属性。经权限闸门 op "channel.get"
    Q_INVOKABLE void attach(const QString &address);

    // 向本频道写（宿主加地址前缀）：文本面 = UTF-8 编解码。经权限闸门 op "send"
    Q_INVOKABLE void send(const QString &text);
    Q_INVOKABLE void sendBytes(const QByteArray &bytes);

    // 释放频道：对运行中的进程发 /host {"op":"channel.close","address":…
    // ,"params":<原样>}，**等 sidecar 的 ack 才注销并发 closed()**（后事办完
    // 的凭据；等待期间本频道的帧照常投递，如释放时的收口状态）；进程没跑不为
    // 「释放」把它拉起来（按需启动），启动中则把尚未发出的 open 摘掉，两种
    // 情形都立即收口；进程退出/启动失败也收口。关闭中的重复 close 忽略——
    // 例外是带 graceMs 0 的强制 close（宽限到点宿主的 forceHook）：重发一次
    // channel.close，把「立即释放」的意图送给 sidecar。未附着（无地址 / 未登记）
    // 时告警返回。经权限闸门 op "close"
    Q_INVOKABLE void close(const QVariantMap &params = {});

    SidecarProcess *process() const { return m_process.data(); }
    void setProcess(SidecarProcess *process);
    QString address() const { return m_address; }
    void setAddress(const QString &address);
    bool established() const { return m_established; }
    QJSValue filter() const { return m_filter; }
    void setFilter(const QJSValue &filter);
    QString state() const { return m_state; }
    QVariantMap stateData() const { return m_stateData; }
    qint64 lastActiveAt() const { return m_lastActiveAt; }
    QString stateSummary() const { return m_summary; }

signals:
    void processChanged();
    void addressChanged();
    void establishedChanged();
    void filterChanged();
    // 本频道的帧（经 filter）：先 bytes 再 text（两者是同一帧的两个面）
    void messageReceived(const QString &text);
    void bytesReceived(const QByteArray &bytes);
    // channel.open 应答
    void opened();
    void openFailed(const QString &reason);
    // close() 的收口回执（sidecar ack / 进程没跑 / 进程退出 / 启动失败之后）
    void closed();
    // 进程级事件的频道转发（SidecarProcess 同名信号，每个频道各一份）
    void exited(int exitCode);
    void startFailed(const QString &reason);
    void pendingDropped();
    // sidecar 报告频道状态：state / stateData 两个属性的 NOTIFY，先于 stateReceived
    void stateChanged();
    // 整条 /host channel.state 通知原样（含 op/address），stateChanged 之后发
    void stateReceived(const QVariantMap &msg);

private:
    friend class SidecarProcess;

    // —— SidecarProcess 的投递面（friend；不是 QML 面）——
    void deliver(const QByteArray &payload);
    void notifyOpened();
    void notifyOpenFailed(const QString &reason);
    void notifyExited(int exitCode);
    void notifyStartFailed(const QString &reason);
    void notifyPendingDropped();
    void notifyState(const QVariantMap &msg);
    // close 的收口：注销、established 复位、closed()、命令式建的 deleteLater。
    // 调用方：close() 的两条立即路径、channel.close ack、exited / startFailed
    void finishClose();
    // 进程句柄析构时：解除关系但不注销（频道表随进程一起没了）。子频道稍后在
    // ~QObject 的 deleteChildren 里析构，那时频道里的 QPointer 已随 ~QObject
    // 开头失效，注销本来就落空；这里显式解除是把「进入无进程态」提前到进程句柄
    // 成员还活着时做（QML 拥有的、比进程活得久的频道同理）
    void orphan();

    // 设地址并登记到当前进程（旧地址先注销，established 复位）。地址为空（与
    // getChannel("") / close() 同口径，解除附着是 close() 的事）、含空格（帧体
    // 按第一个空格切）或已被别的活频道占用 → 拒绝，返回 false，原地址不动
    bool adoptAddress(const QString &address);
    // 从进程的频道表摘掉自己；无进程/未登记时无事
    void unregister();
    void setEstablished(bool established);

    QPointer<SidecarProcess> m_process;
    QString m_address;
    bool m_registered = false;       // 当前地址已在进程的频道表里
    bool m_established = false;
    bool m_deleteOnClose = false;    // 命令式建的（父为进程句柄）：close 后 deleteLater
    bool m_closing = false;          // close 已发、等 ack（或等进程事件收口）
    bool m_forceSent = false;        // 关闭中已重发过 graceMs 0 的强制 close（只发一次）
    QVariantMap m_openParams;        // 上次 channel.open 的参数（establish 省略参数时复用）
    QString m_state;                 // sidecar 最近报告的状态（封闭词汇）
    QVariantMap m_stateData;         // 最近一份状态随附数据（不透明）
    qint64 m_lastActiveAt = 0;       // 随状态报告的最近活动时刻（未报为 0）
    QString m_summary;               // 随状态报告的人话（可空）
    QJSValue m_filter;
};

} // namespace steer::plugin
