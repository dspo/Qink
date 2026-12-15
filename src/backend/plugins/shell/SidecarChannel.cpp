#include "SidecarChannel.h"

#include "SidecarProcess.h"

#include <QDebug>

namespace steer::plugin {

SidecarChannel::SidecarChannel(QObject *parent)
    : QObject(parent)
{
}

SidecarChannel::~SidecarChannel()
{
    // QML 拥有的声明式频道：销毁即注销。表里存的是 QPointer，不注销也不会
    // 误投，但留着空槽会让「同地址 1:1」把后来的 attach 误判成冲突
    if (m_process)
        unregister();
}

void SidecarChannel::setProcess(SidecarProcess *process)
{
    if (m_process.data() == process)
        return;
    if (m_process)
        unregister();
    m_process = process;
    if (m_process && !m_address.isEmpty())
        m_registered = m_process->registerChannel(this);
    emit processChanged();
}

void SidecarChannel::setAddress(const QString &address)
{
    if (m_address == address)
        return;
    // 写 = attach（找回不重建），与 attach() 同走 channel.get 闸门
    if (m_process && !m_process->permitted(QStringLiteral("channel.get"))) {
        qWarning() << "SidecarChannel: address 写入被权限闸门拒绝";
        return;
    }
    adoptAddress(address);
}

bool SidecarChannel::adoptAddress(const QString &address)
{
    if (address.isEmpty()) {
        // 与 getChannel("") / close() 同口径：空地址不是「解除附着」的意思（那是
        // close() 的事），静默接受会让 attach("") 无声地丢掉路由
        qWarning() << "SidecarChannel: 地址为空，拒绝（解除附着请用 close()）";
        return false;
    }
    if (address.contains(u' ')) {
        // 帧体按第一个空格切 address/payload，地址带空格就会被切坏
        qWarning().noquote() << "SidecarChannel: 地址不能含空格，拒绝：" << address;
        return false;
    }
    if (m_process && m_process->hasChannel(address)) {
        // 地址 1:1：另一个活频道还挂着这个地址（重复附着告警）
        qWarning().noquote() << "SidecarChannel: 地址已被别的活频道占用，拒绝：" << address;
        return false;
    }
    if (m_process)
        unregister();
    m_address = address;
    m_registered = false;
    // 新地址是新的建立：上次 open 的参数与关闭中标记不跨地址沿用
    m_openParams = QVariantMap();
    m_closing = false;
    m_forceSent = false;
    if (m_process && !m_address.isEmpty())
        m_registered = m_process->registerChannel(this);
    setEstablished(false);
    emit addressChanged();
    return true;
}

void SidecarChannel::attach(const QString &address)
{
    setAddress(address);
}

QString SidecarChannel::establish(const QVariantMap &params)
{
    if (!m_process) {
        qWarning() << "SidecarChannel: establish 须先设 process";
        return QString();
    }
    return m_process->openChannel(this, params);
}

void SidecarChannel::send(const QString &text)
{
    sendBytes(text.toUtf8());
}

void SidecarChannel::sendBytes(const QByteArray &bytes)
{
    if (!m_process || m_address.isEmpty() || !m_registered) {
        qWarning() << "SidecarChannel: send 频道未附着（无进程 / 无地址 / 未登记）";
        return;
    }
    m_process->sendToChannel(m_address, bytes);
}

void SidecarChannel::close(const QVariantMap &params)
{
    if (m_address.isEmpty()) {
        qWarning() << "SidecarChannel: close 频道未附着（无地址）";
        return;
    }
    if (m_closing) {
        // 关闭中：ack 未到 / 等进程事件收口。带 graceMs 0 的强制 close
        //（宽限到点宿主的 forceHook）重发一次 channel.close——「立即释放」的
        // 意图要送给 sidecar，不能被「关闭中」吞掉；其余重复 close 忽略
        if (params.contains(QLatin1String("graceMs"))
            && params.value(QLatin1String("graceMs")).toInt() == 0 && !m_forceSent) {
            m_forceSent = true;
            if (m_registered && m_process && m_process->running()
                && m_process->permitted(QStringLiteral("close"))) {
                m_process->sendHostOp(QStringLiteral("channel.close"), m_address, params);
                return;
            }
        }
        qWarning() << "SidecarChannel: close 关闭中，忽略重复 close";
        return;
    }
    m_closing = true;
    m_forceSent = false;
    if (!m_registered) {
        // 未登记（进程已析构 / 曾被拒绝登记）：无事可发，直接收口
        finishClose();
        return;
    }
    // 登记着就必有进程（registerChannel 的前提）：闸门在发之前问
    if (!m_process->permitted(QStringLiteral("close"))) {
        qWarning() << "SidecarChannel: close 被权限闸门拒绝";
        m_closing = false;
        return;
    }
    if (m_process->running()) {
        // 运行中：发 channel.close，等 sidecar 的 ack（onHostLine → finishClose）
        // 才注销并发 closed()——等待期间本频道的帧照常投递
        m_process->sendHostOp(QStringLiteral("channel.close"), m_address, params);
        return;
    }
    // 按需启动：不为「释放」把后端拉起来。正在启动（或登录环境解析推迟了启动）
    // 时把尚未发出的 open 摘掉——close 取消这次建立；两种情形都立即收口
    m_process->cancelQueuedChannelOpen(m_address);
    finishClose();
}

void SidecarChannel::setFilter(const QJSValue &filter)
{
    if (m_filter.strictlyEquals(filter))
        return;
    m_filter = normalizeFilter(filter, "SidecarChannel");
    emit filterChanged();
}

// —— SidecarProcess 的投递面 ——

void SidecarChannel::deliver(const QByteArray &payload)
{
    const QString text = QString::fromUtf8(payload);
    if (!filterAccepts(m_filter, text))
        return;
    emit bytesReceived(payload);
    emit messageReceived(text);
}

void SidecarChannel::notifyOpened()
{
    setEstablished(true);
    emit opened();
}

void SidecarChannel::notifyOpenFailed(const QString &reason)
{
    setEstablished(false);
    emit openFailed(reason);
}

void SidecarChannel::notifyExited(int exitCode)
{
    // 频道随进程消失：不自动重建（重建是调用方 new/establish 的事），established
    // 转 false 让 QML 据此画「已断开」；仍留在表里，重载后的 attach 找得回。
    // 关闭中（close 已发、ack 不会来了）：先 exited 再收口——closed 是最后回执
    setEstablished(false);
    emit exited(exitCode);
    if (m_closing)
        finishClose();
}

void SidecarChannel::notifyStartFailed(const QString &reason)
{
    // 同 notifyExited：先 startFailed 再收口
    emit startFailed(reason);
    if (m_closing)
        finishClose();
}

void SidecarChannel::notifyPendingDropped()
{
    emit pendingDropped();
}

void SidecarChannel::notifyState(const QVariantMap &msg)
{
    // 四个字段全比：任一有变化才发 stateChanged；stateReceived 总是发
    const QString state = msg.value(QLatin1String("state")).toString();
    const QVariantMap data = msg.value(QLatin1String("data")).toMap();
    // summary / lastActiveAt 可缺省：缺省保持上一次的值（「未报」只在从未报告过时
    // 为空 / 0），不清零——sidecar 后续的状态报告不一定每次都带
    const QString summary = msg.contains(QLatin1String("summary"))
        ? msg.value(QLatin1String("summary")).toString() : m_summary;
    const qint64 lastActiveAt = msg.contains(QLatin1String("lastActiveAt"))
        ? msg.value(QLatin1String("lastActiveAt")).toLongLong() : m_lastActiveAt;
    if (state != m_state || data != m_stateData || summary != m_summary
        || lastActiveAt != m_lastActiveAt) {
        m_state = state;
        m_stateData = data;
        m_summary = summary;
        m_lastActiveAt = lastActiveAt;
        emit stateChanged();
    }
    emit stateReceived(msg);
}

void SidecarChannel::finishClose()
{
    // close 的收口（三条路径共用）：注销、established 复位、closed()、命令式建的
    // deleteLater。m_closing 先清——closed() 的槽里若再 close() 不会被当重复忽略
    m_closing = false;
    m_forceSent = false;
    unregister();
    setEstablished(false);
    emit closed();
    if (m_deleteOnClose)
        deleteLater();
}

void SidecarChannel::orphan()
{
    m_process = nullptr;
    m_registered = false;
    m_established = false;
    m_closing = false;
    m_forceSent = false;
}

void SidecarChannel::unregister()
{
    if (m_process)
        m_process->unregisterChannel(this);
    m_registered = false;
}

void SidecarChannel::setEstablished(bool established)
{
    if (m_established == established)
        return;
    m_established = established;
    emit establishedChanged();
}

} // namespace steer::plugin
