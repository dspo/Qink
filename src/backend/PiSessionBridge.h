#pragma once

#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantMap>
#include <QtQml/qqml.h>

class PiSessionLink;

// 会话页与宿主之间的桥：一个 sheet 一座桥，桥即地址（docs/pi-harness-transport.md §3）。
// 页面经 QWebChannel（WebChannel.id 为 piSession）调 send() 发纯 Pi JSON 行，宿主
// 写后端管道时替它加 /sessions/<id> 前缀；回程宿主剥掉前缀，经 lineReceived() 原样
// 投回。页面发的、收的都是纯 Pi JSON——地址全在宿主侧的路由信封上。
// 必须 QML 可创建（QML_ELEMENT，不是单例）：QWebChannel 只能注册带 WebChannel.id
// 附加属性的对象，C++ 单例与上下文属性不能直接注册（docs/pi-harness-transport.md §3.3）。
class PiSessionBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT

    // Pi 会话 id（uuid，不含 session: 前缀）
    Q_PROPERTY(QString sessionId READ sessionId WRITE setSessionId NOTIFY sessionIdChanged)
    // 会话工作目录（~ 由 PiSessionLink 展开；空则回退状态根下 __chat__）
    Q_PROPERTY(QString cwd READ cwd WRITE setCwd NOTIFY cwdChanged)
    // 外壳主题是否为深色（sheet 绑 Theme.dark）：QWebChannel 把带 NOTIFY 的属性
    // 同步给页面，页面据此切换浅色与深色。不走 WebEngine 的 colorScheme 设置——
    // 本机 Qt WebEngine 6.140 的 QML WebEngineSettings 里没有这个属性
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)
    // 本桥的会话面是否只读（sheet 按地址派生：subsession kind 的桥为 true）：
    // 页面据此走只读形态，**不许自己解析地址**——「桥才是地址」（
    // docs/pi-harness-transport.md §3）的连带面。QWebChannel 同步给页面，
    // 与 dark 同款同步模式（带 NOTIFY 的属性，页面晚连上通道也读到现值）
    Q_PROPERTY(bool readOnly READ readOnly WRITE setReadOnly NOTIFY readOnlyChanged)
    // 会话标题（页面 → 宿主）：页面把会话名经 QWebChannel 写进来，sheet 上报给
    // 自己的 SheetHandle（docs/sheet-handle-protocol.md）。宿主不解析信纸——
    // 标题是页面主动报的元数据，盲透传纪律不破
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged)
    // 会话附着进度（宿主 → 页面，控制面 op:"progress" 的转发，协议 §4.2）：
    // { phase: "starting"|"models"|"resources", ...各阶段载荷 }。QWebChannel
    // 属性：页面晚连上通道也能读到现值；bootStateChanged 驱动增量。现值保留
    // 到下一次 attach 覆盖（warm 进程里 attach 早于页面连接，open ok 就清空
    // 会让页面永远读不到装载清单）；后端退出/open 失败时清空
    Q_PROPERTY(QVariantMap bootState READ bootState NOTIFY bootStateChanged)
    // 会话活态（宿主 → 页面，控制面 op:"activity" 的转发，协议 §4.2）：
    // { running, turnRunning, bashRunning, compacting, pendingUICount,
    //   pendingAskCount, subagentRunning, lastTurnFailed, lastErrorMessage?,
    //   lastActiveAt }。容器行画 running / unread / error 的运行时事实；
    // 与 bootState 同款 QWebChannel 属性（晚连也能读到现值），等值不重发
    Q_PROPERTY(QVariantMap activity READ activity NOTIFY activityChanged)

public:
    explicit PiSessionBridge(QObject *parent = nullptr);
    ~PiSessionBridge() override;

    QString sessionId() const { return m_sessionId; }
    void setSessionId(const QString &sessionId);
    QString cwd() const { return m_cwd; }
    void setCwd(const QString &cwd);
    bool dark() const { return m_dark; }
    void setDark(bool dark);
    bool readOnly() const { return m_readOnly; }
    void setReadOnly(bool readOnly);
    QString title() const { return m_title; }
    void setTitle(const QString &title);
    QVariantMap bootState() const { return m_bootState; }
    QVariantMap activity() const { return m_activity; }

    // 页面 → 宿主：发出前确保该会话已经 open 过（至少发过一次，必要时拉起进程）
    Q_INVOKABLE void send(const QString &jsonLine);

    // 页面每次加载成功由 sheet 调用：只复位「已发过 open」，不当场 open——
    // 后端在这条 open 上重放在途一轮的事件行并重发未决的界面请求，必须落在
    // 页面接上通道之后；加载成功瞬间的 open 会抢在通道就绪之前，重放会丢
    Q_INVOKABLE void pageLoaded();

    // 控制面的 open 应答 ok 为 false 时由 PiSessionLink 调用：复位「已发过 open」，
    // 再发 openFailed——这样页面重发命令时桥会重新 open
    void notifyOpenFailed(const QString &reason);

    // 附着进度（PiSessionLink 转发控制面 progress 行；宿主先盖 elapsedMs 与 id，
    // 这里只透传）。等值不重发：QWebChannel 属性写每条一次 IPC，省无谓往返
    void notifyBootProgress(const QVariantMap &state);
    // open ok 到达由 PiSessionLink 调用：会话就绪，播报退场
    void clearBootState();
    // 会话活态（PiSessionLink 转发控制面 activity 行）：等值不重发，同 bootState
    void notifyActivity(const QVariantMap &state);

signals:
    // 宿主 → 页面：去掉路由前缀的信纸（纯 Pi JSON 行）
    void lineReceived(const QString &jsonLine);
    // 后端进程退出/启动失败，页面把等待中的一轮标失败（宿主不为此产生协议消息）
    void backendExited(int exitCode);
    // 控制面 open 的应答 ok 为 false 时（应答归宿主、不投信纸），经此通知页面：
    // 页面把等待中的一轮标失败并提示重试（重试 = 页面重新发命令，桥会重新 open）
    void openFailed(const QString &reason);
    // 进程退出时启动队列里还有本会话未写出的命令：这些命令的应答永远不会来，
    // 页面据此把在途命令标失败（对应宿主侧的告警）
    void pendingDropped();
    // 附着进度变化（bootState 属性的 NOTIFY）
    void bootStateChanged();
    // 会话活态变化（activity 属性的 NOTIFY）
    void activityChanged();
    void sessionIdChanged();
    void cwdChanged();
    void darkChanged();
    void readOnlyChanged();
    void titleChanged();

private:
    void handleBackendExited(int exitCode);
    // 惰性取引擎创建的那个单例（构造时 context 还没挂上，取不到引擎）；
    // QPointer 持有——引擎销毁单例先于桥时，析构与回调都按空处理
    PiSessionLink *ensureLink();

    QPointer<PiSessionLink> m_link;
    QString m_sessionId;
    QString m_cwd;
    bool m_dark = false;
    bool m_readOnly = false;
    QString m_title;
    QVariantMap m_bootState; // 附着进度现值（notifyBootProgress 写入，open ok/失败清空）
    QVariantMap m_activity;  // 会话活态现值（notifyActivity 写入；后端退出不清，等下一次覆盖）
    bool m_attached = false;
    bool m_openSent = false; // 是否已对该会话发过 open（pageLoaded/backendExited/openFailed 复位）
};
