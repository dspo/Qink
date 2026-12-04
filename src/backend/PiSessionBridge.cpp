#include "PiSessionBridge.h"

#include "PiSessionLink.h"

#include <QQmlEngine>

PiSessionBridge::PiSessionBridge(QObject *parent)
    : QObject(parent)
{
}

PiSessionBridge::~PiSessionBridge()
{
    // m_link 是 QPointer：链路单例先于桥销毁时这里为空，判空后才注销
    //（单例没了路由表也不复存在，无需注销）
    if (m_attached && m_link)
        m_link->detachBridge(this);
}

// 引擎创建的 QML 单例是进程内唯一的链路（带默认构造的 QML_SINGLETON 不走
// create()，C++ 侧必须向引擎取同一实例——自己 new 会裂成两份链路、两个进程）
PiSessionLink *PiSessionBridge::ensureLink()
{
    if (!m_link && qmlEngine(this)) {
        m_link = qmlEngine(this)->singletonInstance<PiSessionLink *>(
            QStringLiteral("Steer"), QStringLiteral("PiSessionLink"));
        // 后端进程退出时转发给页面（信号不叫 event，避免与 QObject::event 重名）
        connect(m_link, &PiSessionLink::backendExited,
                this, &PiSessionBridge::handleBackendExited);
    }
    return m_link;
}

void PiSessionBridge::setSessionId(const QString &sessionId)
{
    if (m_sessionId == sessionId)
        return;
    PiSessionLink *link = ensureLink();
    if (!link)
        return;
    // 先附着后 open（登记时机早于 open，应答/事件不可能早于映射到达）
    if (m_attached && !m_sessionId.isEmpty())
        link->detachBridge(this);
    m_sessionId = sessionId;
    m_attached = link->attachBridge(m_sessionId, this);
    setOpenSent(false);
    emit sessionIdChanged();
}

void PiSessionBridge::setCwd(const QString &cwd)
{
    if (m_cwd == cwd)
        return;
    m_cwd = cwd;
    emit cwdChanged();
}

void PiSessionBridge::setDark(bool dark)
{
    if (m_dark == dark)
        return;
    m_dark = dark;
    emit darkChanged();
}

// 只读形态旗标：由 sheet 按地址派生（subsession → true），同步给页面。桥自己不
// 解析地址，也不据此拦命令——写面拒绝的权威在后端镜像通道（Q46），这里只是
// 把「这张页是查看器」告给页面
void PiSessionBridge::setReadOnly(bool readOnly)
{
    if (m_readOnly == readOnly)
        return;
    m_readOnly = readOnly;
    emit readOnlyChanged();
}

void PiSessionBridge::setTitle(const QString &title)
{
    if (m_title == title)
        return;
    m_title = title;
    emit titleChanged();
}

void PiSessionBridge::send(const QString &jsonLine)
{
    PiSessionLink *link = ensureLink();
    if (!link || m_sessionId.isEmpty() || jsonLine.isEmpty())
        return;
    // 视图已卸载（m_pageGone）时不再置位 openSent/触发 open：页面销毁后仍可能
    // 有在途的 QWebChannel invoke 落进事件队列（渲染进程 IPC 先于视图销毁排入），
    // 若任其置位，pageOpen 会在卸载复位后重新残留 stale true。命令本身照旧路由
    // ——那是活页面发出的真实意图（如隐藏前一刻提交的 prompt），不能丢；
    // 其应答投给已死的页面自然落空，重载后的首条命令会重新 open 并重放在途一轮
    if (!m_openSent && !m_pageGone) {
        setOpenSent(true);
        // 附着播报起点：进程冷启时，从这里到 open ok 之间是登录环境解析 +
        // 进程拉起（约 1.5 秒），页面先把「正在启动」画出来，progress 行
        // 逐阶段覆盖（协议 §4.2）；进程已在跑则 attach 很快，不值得闪一行
        if (!link->running())
            notifyBootProgress(QVariantMap { { "phase", QStringLiteral("starting") } });
        link->open(m_sessionId, m_cwd);
    }
    link->send(m_sessionId, jsonLine);
}

void PiSessionBridge::handleBackendExited(int exitCode)
{
    // 进程没了：下一条命令到达时按同一 id 重新 open（事件仍带原 id，路由不受影响）
    setOpenSent(false);
    clearBootState();
    emit backendExited(exitCode);
}

void PiSessionBridge::notifyOpenFailed(const QString &reason)
{
    // 这次建立没成：下一条命令到达时重新 open。不复位的话，重试的命令会被直接
    // 发到一个没打开的会话上，换回的永远是「会话未打开」
    setOpenSent(false);
    clearBootState();
    emit openFailed(reason);
}

void PiSessionBridge::notifyBootProgress(const QVariantMap &state)
{
    if (m_bootState == state)
        return;
    m_bootState = state;
    emit bootStateChanged();
}

void PiSessionBridge::clearBootState()
{
    if (m_bootState.isEmpty())
        return;
    m_bootState.clear();
    emit bootStateChanged();
}

void PiSessionBridge::notifyActivity(const QVariantMap &state)
{
    if (m_activity == state)
        return;
    m_activity = state;
    emit activityChanged();
}

void PiSessionBridge::pageLoaded()
{
    // 页面重载：把「已发过 open」复位，页面接上通道后的第一条命令再触发一次
    // open。后端在这条 open 上重放在途一轮的事件行（docs/pi-harness-transport.md
    // §3.1）——所以不能在加载成功时当场 open：那时页面多半还没连上 QWebChannel，
    // 重放的行会丢
    m_pageGone = false;
    setOpenSent(false);
}

void PiSessionBridge::pageUnloaded()
{
    // 视图卸载：桥常驻、页面已销毁，「已发过 open」随视图复位。不复位的话
    // pageOpen 残留 stale true——ask 跳转即时路把标记消费给不存在的页面，
    // 重载后的 open ok 补投落空；注意力 toast 也会挑中这座空桥。同时置
    // m_pageGone：销毁后落队的在途 invoke 不得重新置位 openSent（见 send）。
    // 切回时视图重建重载，pageLoaded 解除闸并再复位一次，首条命令重新 open
    m_pageGone = true;
    setOpenSent(false);
}

void PiSessionBridge::setOpenSent(bool open)
{
    if (m_openSent == open)
        return;
    m_openSent = open;
    emit pageOpenChanged();
}

void PiSessionBridge::notifyAttention(const QString &sessionId, const QString &title)
{
    // 纯转发：谁待答、叫什么名字由 ShellStore 裁决，桥不解析不持久化。
    // 页面没连上时信号自然落空（调用方按 pageOpen 挑桥，这里不另设闸）
    emit attentionRequested(sessionId, title);
}

void PiSessionBridge::requestAskJump()
{
    ++m_askJumpSeq;
    emit askJumpSeqChanged();
}
