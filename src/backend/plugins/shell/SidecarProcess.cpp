#include "SidecarProcess.h"
#include "boundary/qt_ownership.h"

#include "SidecarChannel.h"
#include "SidecarPlugin.h"
#include "host/EventBus.h"
#include "host/StateRoot.h"

#include <QDebug>
#include <QJsonDocument>
#include <QJsonObject>
#include <QMetaType>
#include <QPointer>
#include <QSet>
#include <QUuid>
#include <QQmlEngine>

namespace steer::plugin {

namespace {

// 宿主路由（框架路由，docs/subapp-framework.md §5.2）：频道 op 的词汇归本插件，
// 路由名沿用 SidecarSpec 缺省；这里单点定义，拼出站帧与识别队列里的 open 共用
constexpr char kHostRoute[] = "/host";

} // namespace
bool filterAccepts(const QJSValue &filter, const QString &text)
{
    if (!filter.isCallable())
        return true;
    const QJSValue verdict = filter.call(QJSValueList{QJSValue(text)});
    if (verdict.isError()) {
        qWarning().noquote() << "SidecarPlugin: filter 抛错，按不发处理："
                             << verdict.toString() << "text =" << text.left(80);
        return false;
    }
    return verdict.toBool();
}

QJSValue normalizeFilter(const QJSValue &filter, const char *who)
{
    if (filter.isCallable() || filter.isUndefined() || filter.isNull())
        return filter;
    qWarning() << who << ": filter 须为函数，忽略非函数值";
    return QJSValue();
}

SidecarProcess::SidecarProcess(const SidecarDeclaration &decl, const SidecarSpawnOptions &options,
                               SidecarPlugin *plugin, QObject *parent)
    : QObject(parent)
    , m_decl(decl)
    , m_plugin(plugin)
    , m_runtime(std::make_unique<steer::host::SidecarRuntime>(makeSpec(decl, options)))
{
    // 宿主自定键首次装配（冷启前 sendToChannel/sendHostOp 还会刷新）
    ensureHostEnv();
    connectRuntime();
}

SidecarProcess::SidecarProcess(const SidecarDeclaration &decl, QObject *parent)
    : SidecarProcess(decl, SidecarSpawnOptions{}, nullptr, parent)
{
}

SidecarProcess::~SidecarProcess()
{
    // 先解除全部活频道的关系：命令式建的子频道（父为本句柄）稍后在 ~QObject 的
    // deleteChildren 里析构，频道里的 QPointer 到那时已随 ~QObject 开头失效、注销
    // 本来就落空；这里显式 orphan() 是把「频道进入无进程态」提前到成员还活着时
    // 做，不靠 Qt 的析构次序兜底（QML 拥有的、比本句柄活得久的频道同理）
    const QList<SidecarChannel *> channels = liveChannels();
    for (SidecarChannel *channel : channels)
        channel->orphan();
    m_channels.clear();
    // runtime 在这里、成员还活着时收掉，不留给 ~QObject 的 deleteChildren：
    // 它的析构会走 stop()（运行中即 closeWriteChannel + waitForFinished →
    // finishProcess）。Qt 6.12 实测：~QObject 删子对象前已切断到本对象的连接，槽
    // 不会被调用；但这是 Qt 内部次序的恩惠，不是契约一一显式断连 + 删除让
    // 「析构即 stop、析构不发信号」不依赖它（shell_plugin_test 相位 14 钉住）
    m_runtime->disconnect(this);
    m_runtime.reset();
}

// 按声明 + 选项装配 SidecarSpec：程序路径候选（env 覆盖键 → bundle 候选 →
// 开发树产物）、控制路由、协议版本、分帧、登录环境、工作目录。宿主路由用
// spec 缺省 /host（框架路由，频道 op 的词汇归本插件）
steer::host::SidecarSpec SidecarProcess::makeSpec(const SidecarDeclaration &decl,
                                                  const SidecarSpawnOptions &options)
{
    steer::host::SidecarSpec spec;
    spec.envOverride = decl.envOverride;
    // bundle 候选相对 applicationDirPath：macOS 包 Contents/MacOS/Steer →
    // ../Helpers/<binary>；其余布局同目录（既有候选同款）
    spec.bundleCandidates = QStringList{QStringLiteral("../Helpers/") + decl.binary, decl.binary};
#ifdef STEER_SOURCE_DIR
    // 开发树产物（manifest distDir/binary 相对仓库根，编译期源码根拼接）：
    // 只在本机源码树存在时命中，用户机器上不存在即无害；bundle 候选排在前面
    spec.devPath = QStringLiteral(STEER_SOURCE_DIR) + u'/' + decl.distDir + u'/' + decl.binary;
#endif
    spec.argv = options.argv;
    spec.protocolVersion = decl.protocolVersion;
    spec.controlRoute = decl.controlRoute;
    spec.hostRoute = QString::fromLatin1(kHostRoute);
    spec.loginShellEnv = decl.loginShellEnv;
    spec.framing = decl.framing;
    spec.workingDir = options.workingDir;
    return spec;
}

void SidecarProcess::connectRuntime()
{
    // 属性面经 runtime 信号转发；数据面/宿主路由/收尾按插件词汇解释
    connect(m_runtime.get(), &steer::host::SidecarRuntime::ready, this, [this](const QVariantMap &helloReply) {
        m_helloReply = helloReply;
        emit ready(helloReply);
    });
    connect(m_runtime.get(), &steer::host::SidecarRuntime::runningChanged,
            this, &SidecarProcess::runningChanged);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::stderrTailChanged,
            this, &SidecarProcess::stderrTailChanged);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::appControlLine,
            this, &SidecarProcess::controlReceived);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::hostLine,
            this, &SidecarProcess::onHostLine);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::frameReceived,
            this, &SidecarProcess::onFrameReceived);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::exited,
            this, &SidecarProcess::onExited);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::startFailed,
            this, &SidecarProcess::onStartFailed);
    connect(m_runtime.get(), &steer::host::SidecarRuntime::pendingFramesDropped,
            this, &SidecarProcess::onPendingFramesDropped);
}

void SidecarProcess::setFilter(const QJSValue &filter)
{
    if (m_filter.strictlyEquals(filter))
        return;
    m_filter = normalizeFilter(filter, "SidecarProcess");
    emit filterChanged();
}

// —— 频道表 ——

// 惰性清理空槽并给活频道快照：QML 拥有的频道随时可能销毁，表里只留 QPointer
QList<SidecarChannel *> SidecarProcess::liveChannels()
{
    QList<SidecarChannel *> out;
    for (auto it = m_channels.begin(); it != m_channels.end();) {
        if (it.value().isNull())
            it = m_channels.erase(it);
        else {
            out.append(it.value().data());
            ++it;
        }
    }
    return out;
}

bool SidecarProcess::hasChannel(const QString &address)
{
    liveChannels();
    return m_channels.contains(address);
}

bool SidecarProcess::registerChannel(SidecarChannel *channel)
{
    liveChannels();
    const QString address = channel->address();
    if (address.isEmpty())
        return false;
    const QPointer<SidecarChannel> existing = m_channels.value(address);
    if (existing) {
        if (existing != channel) {
            qWarning().noquote() << "SidecarProcess: 频道地址重复登记，拒绝：appId ="
                                 << m_decl.appId << "address =" << address;
            return false;
        }
        return true; // 已是自己（幂等）
    }
    m_channels.insert(address, channel);
    return true;
}

void SidecarProcess::unregisterChannel(SidecarChannel *channel)
{
    const auto it = m_channels.constFind(channel->address());
    if (it != m_channels.constEnd() && it.value() == channel)
        m_channels.erase(it);
}

// —— 建频道 / 找频道 ——

SidecarChannel *SidecarProcess::newChannel(const QVariantMap &params)
{
    // 命令式建的频道归本句柄（QObject 父子所有权），close 后 deleteLater
    auto *channel = steer::boundary::qt::createQt<SidecarChannel>(this);
    channel->m_deleteOnClose = true;
    channel->setProcess(this);
    if (openChannel(channel, params).isEmpty()) {
        channel->deleteLater();
        return nullptr;
    }
    // 有引擎时显式声明 CppOwnership：父在 C++ 侧的对象不能被 GC 收走
    if (qmlEngine(this))
        QQmlEngine::setObjectOwnership(channel, QQmlEngine::CppOwnership);
    return channel;
}

QString SidecarProcess::mintAddress() const
{
    // 纯铸造：不建频道、不发帧。调用方的地址要在建频道之前就定下来时用
    return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

QString SidecarProcess::openChannel(SidecarChannel *channel, const QVariantMap &params)
{
    if (!permitted(QStringLiteral("channel.new"))) {
        qWarning() << "SidecarProcess: channel.new 被权限闸门拒绝，appId =" << m_decl.appId;
        return QString();
    }
    // 地址已设（调用方的地址在前：sheet 的会话 id / mintAddress）则直接用，不铸新
    // 的——重发 channel.open（幂等 open 的重发面）也走这里，地址不变
    if (channel->address().isEmpty()) {
        if (!channel->adoptAddress(mintAddress()))
            return QString();
    }
    // 参数非空就记下（下次省略时复用），为空复用上次 open 的参数
    if (!params.isEmpty())
        channel->m_openParams = params;
    const QString address = channel->address();
    sendHostOp(QStringLiteral("channel.open"), address, channel->m_openParams);
    return address;
}

SidecarChannel *SidecarProcess::getChannel(const QString &address)
{
    if (address.isEmpty()) {
        qWarning() << "SidecarProcess: getChannel 缺地址";
        return nullptr;
    }
    if (!permitted(QStringLiteral("channel.get"))) {
        qWarning() << "SidecarProcess: channel.get 被权限闸门拒绝，appId =" << m_decl.appId;
        return nullptr;
    }
    const QList<SidecarChannel *> channels = liveChannels();
    for (SidecarChannel *channel : channels) {
        if (channel->address() == address)
            return channel; // 活频道原样返回（同一对象，同一组信号连接）
    }
    // 没有活频道：只建句柄登记，不通知 sidecar（找回不重建）
    auto *channel = steer::boundary::qt::createQt<SidecarChannel>(this);
    channel->m_deleteOnClose = true;
    channel->setProcess(this);
    if (!channel->adoptAddress(address)) {
        channel->deleteLater();
        return nullptr;
    }
    if (qmlEngine(this))
        QQmlEngine::setObjectOwnership(channel, QQmlEngine::CppOwnership);
    return channel;
}

// 只读查找：活频道或 nullptr，不建句柄（getChannel 会顺手建一个，与 sheet 声明
// 式持有的频道撞地址 1:1）。表里可能有已销毁频道的空槽，惰性清理后再查
SidecarChannel *SidecarProcess::findChannel(const QString &address) const
{
    // liveChannels() 会清理空槽，是写操作；const 面上只读遍历，空槽视同不存在
    const auto it = m_channels.constFind(address);
    if (it == m_channels.constEnd())
        return nullptr;
    return it.value().data();
}

// —— 出站 ——

void SidecarProcess::send(const QString &text)
{
    sendBytes(text.toUtf8());
}

void SidecarProcess::sendBytes(const QByteArray &bytes)
{
    sendToChannel(QString(), bytes);
}

void SidecarProcess::ensureHostEnv()
{
    // 宿主自定键：STEER_STATE_DIR 对全部 sidecar 是同一个约定（宿主状态根），
    // 值随进程环境而变（自检 qputenv 隔离）——每次冷启前重算，不缓存
    m_runtime->setHostEnv({{QStringLiteral("STEER_STATE_DIR"), steer::host::stateRoot()}});
}

void SidecarProcess::sendToChannel(const QString &address, const QByteArray &payload)
{
    if (!permitted(QStringLiteral("send"))) {
        qWarning() << "SidecarProcess: send 被权限闸门拒绝，appId =" << m_decl.appId;
        return;
    }
    // 进程没跑：这一帧会触发冷启，先刷新宿主自定键（runtime 起进程时读 spec）
    if (!m_runtime->running())
        ensureHostEnv();
    // 帧体 = address + ' ' + payload；address 空 = 公共频道（帧体以空格开头）
    m_runtime->sendFrame(address.toUtf8() + ' ' + payload);
}

void SidecarProcess::sendHostOp(const QString &op, const QString &address,
                                const QVariantMap &params)
{
    // 同 sendToChannel：/host 帧也会触发冷启，先刷新宿主自定键
    if (!m_runtime->running())
        ensureHostEnv();
    QJsonObject req{{QLatin1String("op"), op}, {QLatin1String("address"), address}};
    if (!params.isEmpty())
        req.insert(QLatin1String("params"), QJsonObject::fromVariantMap(params));
    m_runtime->sendFrame(QByteArrayLiteral(kHostRoute) + ' '
                         + QJsonDocument(req).toJson(QJsonDocument::Compact));
}

void SidecarProcess::cancelQueuedChannelOpen(const QString &address)
{
    m_runtime->removeQueuedFrames([this, &address](const QByteArray &wrapped) {
        const QByteArray body = m_runtime->unwrapFrame(wrapped);
        const qsizetype sp = body.indexOf(' ');
        if (sp < 0 || body.left(sp) != QByteArrayLiteral(kHostRoute))
            return false;
        const QJsonObject o = QJsonDocument::fromJson(body.mid(sp + 1)).object();
        return o.value(QLatin1String("op")) == QLatin1String("channel.open")
            && o.value(QLatin1String("address")) == address;
    });
}

void SidecarProcess::stop()
{
    if (!permitted(QStringLiteral("stop"))) {
        qWarning() << "SidecarProcess: stop 被权限闸门拒绝，appId =" << m_decl.appId;
        return;
    }
    // 主动停不算握手失败：清掉拉黑标记，之后允许再拉起（stop 语义）
    m_runtime->clearHandshakeBlacklist();
    m_runtime->stop();
}

bool SidecarProcess::permitted(const QString &op) const
{
    // 无插件（headless 直驱形态）：无闸门可问，等同放行——v1 本就全放行
    return !m_plugin || m_plugin->permit(op, m_decl.appId);
}

// —— 入站 ——

// 数据面帧（runtime 已按第一个空格切好 address/payload）：命中活频道只投该
// 频道；address 空 = 本句柄公共频道（经 filter）；其余告警丢弃，管道不失步
void SidecarProcess::onFrameReceived(const QString &address, const QByteArray &payload)
{
    if (address.isEmpty()) {
        const QString text = QString::fromUtf8(payload);
        if (!filterAccepts(m_filter, text))
            return;
        emit bytesReceived(payload);
        emit messageReceived(text);
        return;
    }
    const QList<SidecarChannel *> channels = liveChannels();
    for (SidecarChannel *channel : channels) {
        if (channel->address() == address) {
            channel->deliver(payload);
            return;
        }
    }
    qWarning().noquote() << "SidecarProcess: 丢弃未知地址的帧，appId =" << m_decl.appId
                         << "address =" << address;
}

// 宿主路由行：频道 op 的应答归宿主消费——channel.open 按 address 找频道发
// opened/openFailed；channel.close 是 ack，找到活频道即收口（finishClose），找不到
// 静默（forceHook 路径下 sheet 已销毁、ack 迟到是正常收尾，不告警），ok:false
// 告警一行但仍收口；channel.state 是 sidecar 的状态报告，找到活频道转发
// notifyState，找不到告警丢弃；event 是 sidecar → 宿主事件（issues-1208 issue_7
// §6.2）：过权限闸门、name 必填、address 必须是本进程活频道（结构性防冒名），
// 交给 SidecarPlugin::eventBus() 发布，不进 hostReceived。其余原样 hostReceived
//（如 echo 应答）
void SidecarProcess::onHostLine(const QVariantMap &msg)
{
    const QString op = msg.value(QLatin1String("op")).toString();
    const QString address = msg.value(QLatin1String("address")).toString();
    if (op == QLatin1String("channel.open")) {
        const QList<SidecarChannel *> channels = liveChannels();
        for (SidecarChannel *channel : channels) {
            if (channel->address() != address)
                continue;
            if (msg.value(QLatin1String("ok")).toBool())
                channel->notifyOpened();
            else
                channel->notifyOpenFailed(msg.value(QLatin1String("error")).toString());
            return;
        }
        qWarning().noquote() << "SidecarProcess: channel.open 应答无对应频道，丢弃，appId ="
                             << m_decl.appId << "address =" << address;
        return;
    }
    if (op == QLatin1String("channel.close")) {
        const QList<SidecarChannel *> channels = liveChannels();
        for (SidecarChannel *channel : channels) {
            if (channel->address() != address)
                continue;
            if (!msg.value(QLatin1String("ok")).toBool()) {
                // sidecar 没办成也收口：宿主侧的 close 是单向意图，不留着等它
                qWarning().noquote() << "SidecarProcess: channel.close 应答 ok:false，仍收口，appId ="
                                     << m_decl.appId << "address =" << address << "error ="
                                     << msg.value(QLatin1String("error")).toString();
            }
            // 只对关闭中的频道收口：关闭中重复 close 已重发、或强制 close 之后
            // ack 可能迟到/重复；同地址重新附着的新频道不该被旧 ack 注销
            if (channel->m_closing) {
                channel->finishClose();
            } else {
                qWarning().noquote() << "SidecarProcess: channel.close 应答无关闭中的频道，忽略，appId ="
                                     << m_decl.appId << "address =" << address;
            }
            return;
        }
        // 找不到活频道：ack 迟到（频道已随 sheet 销毁）是正常收尾，不告警
        return;
    }
    if (op == QLatin1String("channel.state")) {
        const QList<SidecarChannel *> channels = liveChannels();
        for (SidecarChannel *channel : channels) {
            if (channel->address() != address)
                continue;
            channel->notifyState(msg);
            return;
        }
        qWarning().noquote() << "SidecarProcess: channel.state 无对应频道，丢弃，appId ="
                             << m_decl.appId << "address =" << address;
        return;
    }
    if (op == QLatin1String("event")) {
        // sidecar → 宿主事件（design §6.2）：身份 appId 取声明（sidecar 报不了假
        // 身份）；address 若在场必须是非空字符串且属于本进程活频道（只能给自家频道
        // 署名），空串视同缺省；summary 非字符串 / data 非 map 忽略该键。不进
        // hostReceived。校验失败一律告警丢弃
        if (!permitted(QStringLiteral("event"))) {
            qWarning().noquote() << "SidecarProcess: event 被权限闸门拒绝，appId =" << m_decl.appId;
            return;
        }
        const QVariant nameValue = msg.value(QLatin1String("name"));
        if (nameValue.typeId() != QMetaType::QString || nameValue.toString().isEmpty()) {
            qWarning().noquote() << "SidecarProcess: 丢弃 event：name 缺失、非字符串或空串，appId ="
                                 << m_decl.appId;
            return;
        }
        const QString name = nameValue.toString();
        QString eventAddress;
        if (msg.contains(QLatin1String("address"))) {
            const QVariant addressValue = msg.value(QLatin1String("address"));
            if (addressValue.typeId() != QMetaType::QString) {
                qWarning().noquote() << "SidecarProcess: 丢弃 event：address 非字符串，appId ="
                                     << m_decl.appId;
                return;
            }
            eventAddress = addressValue.toString();
            if (!eventAddress.isEmpty() && !hasChannel(eventAddress)) {
                qWarning().noquote() << "SidecarProcess: 丢弃 event：address 非本进程活频道，appId ="
                                     << m_decl.appId << "address =" << eventAddress;
                return;
            }
        }
        QVariantMap options;
        if (!eventAddress.isEmpty())
            options.insert(QStringLiteral("address"), eventAddress);
        if (msg.contains(QLatin1String("summary"))) {
            const QVariant summary = msg.value(QLatin1String("summary"));
            if (summary.typeId() == QMetaType::QString)
                options.insert(QStringLiteral("summary"), summary);
        }
        if (msg.contains(QLatin1String("data"))) {
            const QVariant data = msg.value(QLatin1String("data"));
            if (data.typeId() == QMetaType::QVariantMap && !data.toMap().isEmpty())
                options.insert(QStringLiteral("data"), data);
        }
        steer::host::EventBus *bus = m_plugin ? m_plugin->eventBus() : nullptr;
        if (!bus) {
            qWarning().noquote() << "SidecarProcess: 丢弃 event：宿主 EventBus 不可得（未注入），appId ="
                                 << m_decl.appId;
            return;
        }
        bus->publish(m_decl.appId, name, options);
        return;
    }
    emit hostReceived(msg);
}

// 队列作废：已包装帧 → 帧体（unwrapFrame，分帧知识归分帧器）→ 按第一个空格取
// 地址。命中的频道各发一次 pendingDropped（一批里同一频道可能有多帧）；
// 其余（含空地址、无活频道的地址）本句柄发一次
void SidecarProcess::onPendingFramesDropped(const QList<QByteArray> &frames)
{
    if (frames.isEmpty())
        return;
    QSet<QString> notified;
    bool own = false;
    for (const QByteArray &wrapped : frames) {
        const QByteArray body = m_runtime->unwrapFrame(wrapped);
        const qsizetype sp = body.indexOf(' ');
        const QString address = sp < 0 ? QString() : QString::fromUtf8(body.left(sp));
        if (address.isEmpty()) {
            own = true;
            continue;
        }
        if (notified.contains(address))
            continue; // 同一批里该频道已通知过
        bool hit = false;
        const QList<SidecarChannel *> channels = liveChannels();
        for (SidecarChannel *channel : channels) {
            if (channel->address() == address) {
                channel->notifyPendingDropped();
                notified.insert(address);
                hit = true;
                break;
            }
        }
        if (!hit)
            own = true;
    }
    if (own)
        emit pendingDropped();
}

// 进程级事件：本句柄先发，再转发给全部活频道（QML 侧先做进程级收尾，频道级再跟）
void SidecarProcess::onExited(int exitCode)
{
    emit exited(exitCode);
    const QList<SidecarChannel *> channels = liveChannels();
    for (SidecarChannel *channel : channels)
        channel->notifyExited(exitCode);
}

void SidecarProcess::onStartFailed(const QString &reason)
{
    emit startFailed(reason);
    const QList<SidecarChannel *> channels = liveChannels();
    for (SidecarChannel *channel : channels)
        channel->notifyStartFailed(reason);
}

} // namespace steer::plugin
