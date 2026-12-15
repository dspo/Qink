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
//     opened()/openFailed() 回来。
//   - get 只找回不重建：attach()/address 属性写入，用于页面重载后继续原频道；
//     不通知 sidecar。
//   - close 发 channel.close、注销、closed()；进程退出不自动重建频道
//    （established 转 false，exited 照发）。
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

public:
    explicit SidecarChannel(QObject *parent = nullptr);
    ~SidecarChannel() override;

    // new：须先设 process，否则空串 + 告警。生成新地址（旧地址随之注销）、
    // 登记、发 /host {"op":"channel.open","address":…,"params":<原样>}；返回
    // 地址，应答经 opened()/openFailed() 回来。经权限闸门 op "channel.new"
    Q_INVOKABLE QString establish(const QVariantMap &params = {});

    // get：= 写 address 属性。经权限闸门 op "channel.get"
    Q_INVOKABLE void attach(const QString &address);

    // 向本频道写（宿主加地址前缀）：文本面 = UTF-8 编解码。经权限闸门 op "send"
    Q_INVOKABLE void send(const QString &text);
    Q_INVOKABLE void sendBytes(const QByteArray &bytes);

    // 释放频道：对运行中的进程发 /host {"op":"channel.close","address":…}；
    // 进程没跑不为「释放」把它拉起来（按需启动，PiSessionLink::close 同款），
    // 正在启动则把尚未发出的 open 摘掉。随后注销、closed()；命令式建的句柄
    // deleteLater。未附着（无地址 / 未登记）时告警返回。经权限闸门 op "close"
    Q_INVOKABLE void close();

    SidecarProcess *process() const { return m_process.data(); }
    void setProcess(SidecarProcess *process);
    QString address() const { return m_address; }
    void setAddress(const QString &address);
    bool established() const { return m_established; }
    QJSValue filter() const { return m_filter; }
    void setFilter(const QJSValue &filter);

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
    // close() 的同步回执
    void closed();
    // 进程级事件的频道转发（SidecarProcess 同名信号，每个频道各一份）
    void exited(int exitCode);
    void startFailed(const QString &reason);
    void pendingDropped();

private:
    friend class SidecarProcess;

    // —— SidecarProcess 的投递面（friend；不是 QML 面）——
    void deliver(const QByteArray &payload);
    void notifyOpened();
    void notifyOpenFailed(const QString &reason);
    void notifyExited(int exitCode);
    void notifyStartFailed(const QString &reason);
    void notifyPendingDropped();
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
    QJSValue m_filter;
};

} // namespace steer::plugin
