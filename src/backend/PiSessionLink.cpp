#include "PiSessionLink.h"

#include "PiSessionBridge.h"

#include <QCoreApplication>
#include <QDir>
#include <QJsonDocument>
#include <QJsonObject>
#include <QStandardPaths>
#include <QTimer>
#include <QUuid>

namespace {

// 期望的线协议版本，与 contracts/src/frame.ts 的 PROTOCOL_VERSION 对应
//（2 = 新增装载进度通知 op:"progress" 与 status 查询）
constexpr int kExpectedProtocolVersion = 2;
// status 查询的超时兜底：到点没应答按 busy 结算（failure-safe）。查询是本地
// 管道往返，正常毫秒级；须短于 drain 的声明窗口（2s），sheet 才来得及在窗口内
// 表态 askUser，不被编排侧当未表态强释
constexpr int kStatusTimeoutMs = 1500;

// 空闲活动状态（status 的零值）：进程没跑或会话休眠时用
QVariantMap idleStatus()
{
    return QVariantMap{
        {QLatin1String("ok"), true},
        {QLatin1String("running"), false},
        {QLatin1String("turnRunning"), false},
        {QLatin1String("bashRunning"), false},
        {QLatin1String("compacting"), false},
        {QLatin1String("pendingUICount"), 0},
        {QLatin1String("pendingAskCount"), 0},
        {QLatin1String("subagentRunning"), false},
    };
}

QString stateRoot()
{
    // 状态根：与 Workspaces 的 stateRoot() 同源（STEER_STATE_ROOT，缺省 ~/.steer）
    QString root = qEnvironmentVariable("STEER_STATE_ROOT");
    if (root.isEmpty()) {
        root = QDir(QStandardPaths::writableLocation(QStandardPaths::HomeLocation))
                   .filePath(".steer");
    }
    return root;
}

// ~/x → 家目录绝对路径（sheet 的容器 cwd 可能带 ~）
QString expandTilde(const QString &path)
{
    if (path == QLatin1String("~"))
        return QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
    if (path.startsWith(QLatin1String("~/"))) {
        return QStandardPaths::writableLocation(QStandardPaths::HomeLocation)
            + QStringView(path).mid(1);
    }
    return path;
}

} // namespace

PiSessionLink::PiSessionLink(QObject *parent)
    : QObject(parent)
{
    // pi 的 sidecar 声明（通用监管机制在 SidecarRuntime，行为逐条保持）：
    // 路径候选/覆盖键、控制路由、协议版本、工作目录与宿主自定键
    steer::host::SidecarSpec spec;
    spec.envOverride = QStringLiteral("STEER_PI_HARNESS");
    spec.bundleCandidates = QStringList{
        QStringLiteral("../Helpers/zu"),
        QStringLiteral("zu"),
    };
#ifdef STEER_PI_HARNESS_DEV_PATH
    spec.devPath = QString::fromUtf8(STEER_PI_HARNESS_DEV_PATH);
#endif
    spec.protocolVersion = kExpectedProtocolVersion;
    spec.controlRoute = QStringLiteral("/process");
    // argv 显式（无参数），不经 shell；工作目录显式指向家目录
    spec.workingDir = QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
    spec.hostEnv = piHostEnv();
    m_runtime = new steer::host::SidecarRuntime(spec, this);

    // 属性面经 runtime 信号转发（QML API 冻结）
    connect(m_runtime, &steer::host::SidecarRuntime::runningChanged,
            this, &PiSessionLink::runningChanged);
    connect(m_runtime, &steer::host::SidecarRuntime::stderrTailChanged,
            this, &PiSessionLink::stderrTailChanged);
    // pi 语义接线：就绪/数据面/控制面/退出/启动失败/队列作废
    connect(m_runtime, &steer::host::SidecarRuntime::ready,
            this, &PiSessionLink::onReady);
    connect(m_runtime, &steer::host::SidecarRuntime::lineReceived,
            this, &PiSessionLink::onLineReceived);
    connect(m_runtime, &steer::host::SidecarRuntime::appControlLine,
            this, &PiSessionLink::handleControlLine);
    connect(m_runtime, &steer::host::SidecarRuntime::exited,
            this, &PiSessionLink::onExited);
    connect(m_runtime, &steer::host::SidecarRuntime::startFailed,
            this, &PiSessionLink::onStartFailed);
    connect(m_runtime, &steer::host::SidecarRuntime::pendingFramesDropped,
            this, &PiSessionLink::onPendingFramesDropped);
}

// 带默认构造的 QML_SINGLETON，引擎不经过 create() 直接实例化（与引擎自身
// 行为一致）；C++ 侧取单例须向 QML 引擎要，不要 new 第二份
QObject *PiSessionLink::create(QQmlEngine *qmlEngine, QJSEngine *jsEngine)
{
    Q_UNUSED(qmlEngine)
    Q_UNUSED(jsEngine)
    return new PiSessionLink();
}

QString PiSessionLink::newSessionId()
{
    return QUuid::createUuid().toString(QUuid::WithoutBraces);
}

// 宿主自定的两个目录键（STEER_PI_AGENT_DIR 供测试隔离）：值由本类算好填进
// spec，通用层不知道状态根。随进程环境而变——自检 P 组 unset 回默认、R 组
// qputenv 隔离到临时目录，都发生在单例构造之后，故每次冷启前刷新
QMap<QString, QString> PiSessionLink::piHostEnv() const
{
    const QString home = QStandardPaths::writableLocation(QStandardPaths::HomeLocation);
    const QString piAgentDir = qEnvironmentVariable("STEER_PI_AGENT_DIR");
    return QMap<QString, QString>{
        {QStringLiteral("STEER_STATE_DIR"), stateRoot()},
        {QStringLiteral("PI_CODING_AGENT_DIR"),
         piAgentDir.isEmpty() ? QDir(home).filePath(QLatin1String(".pi/agent"))
                              : piAgentDir},
    };
}

void PiSessionLink::writeRouted(const QString &route, const QString &payload)
{
    // 冷启前刷新宿主自定键（运行中无需：下次冷启必再经此处）
    if (!m_runtime->running())
        m_runtime->setHostEnv(piHostEnv());
    m_runtime->sendLine(route + u' ' + payload);
}

void PiSessionLink::hello()
{
    writeRouted(QLatin1String("/process"), QStringLiteral("{\"op\":\"hello\"}"));
}

void PiSessionLink::open(const QString &sessionId, const QString &cwd)
{
    if (sessionId.isEmpty()) {
        qWarning() << "PiSessionLink: open 缺会话 id";
        return;
    }
    QString dir = expandTilde(cwd.trimmed());
    if (dir.isEmpty())
        dir = QDir(stateRoot()).filePath(QLatin1String("__chat__"));
    const QJsonObject req{{QLatin1String("op"), QLatin1String("open")},
                          {QLatin1String("id"), sessionId},
                          {QLatin1String("cwd"), dir}};
    writeRouted(QLatin1String("/process"),
                QString::fromUtf8(QJsonDocument(req).toJson(QJsonDocument::Compact)));
}

void PiSessionLink::close(const QString &sessionId, int graceMs)
{
    if (sessionId.isEmpty()) {
        qWarning() << "PiSessionLink: close 缺会话 id";
        return;
    }
    if (!m_runtime->running()) {
        // 按需启动：不为「释放」把后端拉起来。进程没跑就无事可做；
        // 正在启动（或登录环境解析推迟了启动）时把该会话排队的 open 摘掉——
        // close 取消这次尚未发出的建立
        dropQueuedOpens(sessionId);
        // 进程没跑即会话不在跑：回一条 close ok，终止 drain 的 sheet 据此 done
        //（否则懒启动竞态下 sheet 等不到应答，drain 卡死）
        emit controlReply(QVariantMap{{QLatin1String("op"), QLatin1String("close")},
                                      {QLatin1String("id"), sessionId},
                                      {QLatin1String("ok"), true}});
        return;
    }
    QJsonObject req{{QLatin1String("op"), QLatin1String("close")},
                    {QLatin1String("id"), sessionId}};
    if (graceMs > 0)
        req.insert(QLatin1String("graceMs"), graceMs);
    writeRouted(QLatin1String("/process"),
                QString::fromUtf8(QJsonDocument(req).toJson(QJsonDocument::Compact)));
}

void PiSessionLink::status(const QString &sessionId)
{
    if (sessionId.isEmpty()) {
        qWarning() << "PiSessionLink: status 缺会话 id";
        return;
    }
    if (!m_runtime->running()) {
        // 进程没跑就没有会话在跑：直接回空闲，不为查询拉起后端
        emit statusReply(sessionId, idleStatus());
        return;
    }
    if (m_pendingStatus.contains(sessionId))
        return; // 同一 id 已有在途查询，等它结算
    m_pendingStatus.insert(sessionId);
    const QJsonObject req{{QLatin1String("op"), QLatin1String("status")},
                          {QLatin1String("id"), sessionId}};
    writeRouted(QLatin1String("/process"),
                QString::fromUtf8(QJsonDocument(req).toJson(QJsonDocument::Compact)));
    // failure-safe 兜底：到点没应答就按 busy 结算（宁可询问也不静默归档）
    QTimer::singleShot(kStatusTimeoutMs, this, [this, sessionId]() {
        if (m_pendingStatus.remove(sessionId)) {
            qWarning() << "PiSessionLink: status 超时，按 busy 兜底，id =" << sessionId;
            QVariantMap busy = idleStatus();
            busy.insert(QLatin1String("ok"), false);
            busy.insert(QLatin1String("running"), true);
            busy.insert(QLatin1String("error"), QLatin1String("status timeout"));
            emit statusReply(sessionId, busy);
        }
    });
}

// 从启动队列里摘掉该会话的 open 帧（帧形如「/process {json}\n」，控制帧数量少，逐帧解析）
void PiSessionLink::dropQueuedOpens(const QString &sessionId)
{
    m_runtime->removeQueuedFrames([&sessionId](const QByteArray &frame) {
        const int sp = frame.indexOf(' ');
        if (sp < 0)
            return false;
        const QJsonObject o = QJsonDocument::fromJson(frame.mid(sp + 1)).object();
        return o.value(QLatin1String("op")).toString() == QLatin1String("open")
            && o.value(QLatin1String("id")).toString() == sessionId;
    });
}

// 诊断/测试：主动结束后端（应用退出的 aboutToQuit 归 runtime）。
// 主动停不算握手失败：清掉标记，之后允许再拉起
void PiSessionLink::stopBackend()
{
    m_runtime->clearHandshakeBlacklist();
    m_runtime->stop();
}

void PiSessionLink::send(const QString &sessionId, const QString &jsonLine)
{
    if (sessionId.isEmpty() || jsonLine.isEmpty()) {
        qWarning() << "PiSessionLink: send 缺 id 或负载";
        return;
    }
    writeRouted(QLatin1String("/sessions/") + sessionId, jsonLine);
}

// 数据面路由（runtime 已按第一个空格切好 route/letter；无空格行 route=""
// letter=整行）：/sessions/ 查桥投递，其余落 default 桥（协议 §5）
void PiSessionLink::onLineReceived(const QString &route, const QString &letter)
{
    if (route.startsWith(QLatin1String("/sessions/"))) {
        const QString id = route.mid(qstrlen("/sessions/"));
        // 惰性清理：顺带摘掉已销毁桥的空槽
        for (auto it = m_bridges.begin(); it != m_bridges.end();) {
            if (it.value().isNull())
                it = m_bridges.erase(it);
            else
                ++it;
        }
        const QPointer<PiSessionBridge> bridge = m_bridges.value(id);
        if (!bridge) {
            // 查不到 id（未注册/已释放）：记日志丢弃，不能让管道失步
            qWarning().noquote() << "PiSessionLink: 丢弃未知会话行，id =" << id;
            return;
        }
        emit bridge->lineReceived(letter);
        return;
    }

    // 无路由前缀的行按协议落到默认会话 default（协议 §5）；未知路由同样落
    // default（letter 语义保持：有前缀取负载，无前缀整行）
    const QPointer<PiSessionBridge> bridge = m_bridges.value(QLatin1String("default"));
    if (!bridge) {
        qWarning().noquote() << "PiSessionLink: 丢弃无路由行（default 无桥）："
                             << letter.left(80);
        return;
    }
    emit bridge->lineReceived(letter);
}

// hello 应答（runtime 校验版本匹配后发 ready）：暴露 Pi 版本/协议版本，
// controlReply 照发（自检录制面）
void PiSessionLink::onReady(const QVariantMap &helloReply)
{
    m_piVersion = helloReply.value(QLatin1String("piVersion")).toString();
    m_protocolVersion = helloReply.value(QLatin1String("protocolVersion")).toInt();
    emit piVersionChanged();
    emit controlReply(helloReply);
}

// 进程退出统一收尾的 pi 半边：清版本暴露 + backendExited 投给所有仍挂着的桥
void PiSessionLink::onExited(int exitCode)
{
    m_piVersion.clear();
    m_protocolVersion = 0;
    emit piVersionChanged();
    emit backendExited(exitCode);
}

// 启动不可用（找不到程序/握手失败拉黑中）：backendExited(-1)。每条到达的
// 命令都会再走一遍——页面每次都得到「这一轮失败」的通知，队列不积压
void PiSessionLink::onStartFailed(const QString &reason)
{
    Q_UNUSED(reason)
    emit backendExited(-1);
}

// 队列作废：里面的命令再也发不出去了——按 /sessions/ 前缀解析受影响的会话，
// 告警 + 逐会话通知桥（页面把未决命令标失败）。信封解析归本类（runtime 只
// 交原始帧）
void PiSessionLink::onPendingFramesDropped(const QList<QByteArray> &frames)
{
    if (frames.isEmpty())
        return;
    QStringList affected;
    for (const QByteArray &frame : frames) {
        const int sp = frame.indexOf(' ');
        if (sp <= 0)
            continue;
        const QString route = QString::fromUtf8(frame.left(sp));
        if (route.startsWith(QLatin1String("/sessions/"))
            && !affected.contains(route.mid(qstrlen("/sessions/"))))
            affected.append(route.mid(qstrlen("/sessions/")));
    }
    qWarning().noquote() << "PiSessionLink: " << frames.size()
                         << "条未写出的命令作废（涉及会话：" << affected.join(u", ") << "）";
    for (const QString &id : std::as_const(affected)) {
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            emit bridge->pendingDropped();
    }
}

// 控制面（runtime 已 JSON 解析并拦掉 hello）：progress/activity/open 失败/
// status 语义逐字保持，controlReply 全量照发
void PiSessionLink::handleControlLine(const QVariantMap &obj)
{
    const QString op = obj.value(QLatin1String("op")).toString();
    if (op == QLatin1String("progress")) {
        // 附着进度（协议 §4.2）：宿主消费后转发——progress 是通知不是应答，
        // 不投信纸，按 id 投给对应桥的 bootState，页面据此在加载屏画播报清单。
        // 唤醒重附着的进度照发：转录已就绪的页面无处渲染它，自然静默
        const QString id = obj.value(QLatin1String("id")).toString();
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            bridge->notifyBootProgress(obj);
    } else if (op == QLatin1String("activity")) {
        // 容器行活态（协议 §4.2）：通知而非应答，不投信纸。按 id 投给对应桥的
        // activity 属性，页面据此画 running / unread / error；transport 级失败
        // 由既有的 backendExited/openFailed 信号表达，不走这条通道
        const QString id = obj.value(QLatin1String("id")).toString();
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            bridge->notifyActivity(obj);
    } else if (op == QLatin1String("open") && !obj.value(QLatin1String("ok")).toBool()) {
        // open 失败（如 Pi 首条消息前不落盘、附着空会话失败）：控制应答归宿主、
        // 不投信纸，故经对应桥的 openFailed 信号通知页面（而非合成 Pi 失败应答），
        // 页面据此把等待中的一轮标失败并提示重试。
        // open **成功**时 bootState 不清空：warm 进程里 attach（几十毫秒）远早于
        // 页面连上 QWebChannel（约 1 秒），清空了页面就读不到本次装载的清单，
        // 横幅明细永远空白。保留最近一次装载的阶段，下一次 attach 自然覆盖，
        // 页面晚连/切页签重连都拿得到（协议 §4.2）
        const QString id = obj.value(QLatin1String("id")).toString();
        qWarning().noquote() << "PiSessionLink: open 失败，id =" << id
                             << "error =" << obj.value(QLatin1String("error")).toString();
        if (const QPointer<PiSessionBridge> bridge = m_bridges.value(id))
            bridge->notifyOpenFailed(obj.value(QLatin1String("error")).toString());
    } else if (op == QLatin1String("status")) {
        // status 应答：摘除在途标记（超时兜底随之失效），经 statusReply 投给
        // 查询的 sheet。controlReply 照发，供自检录制
        const QString id = obj.value(QLatin1String("id")).toString();
        if (m_pendingStatus.remove(id))
            emit statusReply(id, obj);
    }
    emit controlReply(obj);
}

bool PiSessionLink::attachBridge(const QString &sessionId, PiSessionBridge *bridge)
{
    if (sessionId.isEmpty() || !bridge)
        return false;
    const QPointer<PiSessionBridge> existing = m_bridges.value(sessionId);
    if (existing && existing != bridge) {
        // 同一个 id 重复附着（1:1 约束）视为错误
        qWarning().noquote() << "PiSessionLink: 会话 id 重复附着，id =" << sessionId;
        return false;
    }
    m_bridges.insert(sessionId, bridge);
    return true;
}

void PiSessionLink::detachBridge(PiSessionBridge *bridge)
{
    if (!bridge)
        return;
    for (auto it = m_bridges.begin(); it != m_bridges.end();) {
        if (it.value() == bridge)
            it = m_bridges.erase(it);
        else
            ++it;
    }
}

PiSessionBridge *PiSessionLink::bridgeFor(const QString &sessionId) const
{
    return m_bridges.value(sessionId).data();
}