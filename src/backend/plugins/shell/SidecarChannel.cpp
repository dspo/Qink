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
        // 地址 1:1：另一个活频道还挂着这个地址（PiSessionLink 同 id 重复附着同款告警）
        qWarning().noquote() << "SidecarChannel: 地址已被别的活频道占用，拒绝：" << address;
        return false;
    }
    if (m_process)
        unregister();
    m_address = address;
    m_registered = false;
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

void SidecarChannel::close()
{
    if (m_address.isEmpty()) {
        qWarning() << "SidecarChannel: close 频道未附着（无地址）";
        return;
    }
    if (m_registered) {
        // 登记着就必有进程（registerChannel 的前提）
        if (!m_process->permitted(QStringLiteral("close"))) {
            qWarning() << "SidecarChannel: close 被权限闸门拒绝";
            return;
        }
        if (m_process->running()) {
            m_process->sendHostOp(QStringLiteral("channel.close"), m_address);
        } else {
            // 按需启动：不为「释放」把后端拉起来。正在启动（或登录环境解析
            // 推迟了启动）时把尚未发出的 open 摘掉——close 取消这次建立
            m_process->cancelQueuedChannelOpen(m_address);
        }
        unregister();
    }
    // 未登记（进程已析构 / 曾被拒绝登记）：无事可发，只给回执
    setEstablished(false);
    emit closed();
    if (m_deleteOnClose)
        deleteLater();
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
    // 转 false 让 QML 据此画「已断开」；仍留在表里，重载后的 attach 找得回
    setEstablished(false);
    emit exited(exitCode);
}

void SidecarChannel::notifyStartFailed(const QString &reason)
{
    emit startFailed(reason);
}

void SidecarChannel::notifyPendingDropped()
{
    emit pendingDropped();
}

void SidecarChannel::orphan()
{
    m_process = nullptr;
    m_registered = false;
    m_established = false;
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
