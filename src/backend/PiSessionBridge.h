#pragma once

#include <QObject>
#include <QPointer>
#include <QString>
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

public:
    explicit PiSessionBridge(QObject *parent = nullptr);
    ~PiSessionBridge() override;

    QString sessionId() const { return m_sessionId; }
    void setSessionId(const QString &sessionId);
    QString cwd() const { return m_cwd; }
    void setCwd(const QString &cwd);

    // 页面 → 宿主：发出前确保该会话已经 open 过（至少发过一次，必要时拉起进程）
    Q_INVOKABLE void send(const QString &jsonLine);

    // 控制面的 open 应答 ok 为 false 时由 PiSessionLink 调用：复位「已发过 open」，
    // 再发 openFailed——这样页面重发命令时桥会重新 open
    void notifyOpenFailed(const QString &reason);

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
    void sessionIdChanged();
    void cwdChanged();

private:
    void handleBackendExited(int exitCode);
    // 惰性取引擎创建的那个单例（构造时 context 还没挂上，取不到引擎）；
    // QPointer 持有——引擎销毁单例先于桥时，析构与回调都按空处理
    PiSessionLink *ensureLink();

    QPointer<PiSessionLink> m_link;
    QString m_sessionId;
    QString m_cwd;
    bool m_attached = false;
    bool m_openSent = false; // 本轮进程生命周期内是否已对该会话发过 open
};
