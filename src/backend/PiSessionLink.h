#pragma once

#include <QByteArray>
#include <QHash>
#include <QMap>
#include <QObject>
#include <QPointer>
#include <QProcess>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

class PiSessionBridge;

// Pi 会话后端（pi-harness sidecar）的进程级链路，进程内唯一：
//   - 懒启动单个后端子进程（QProcess，不经 shell，argv 与工作目录显式）；
//   - 出站给每行加路由前缀（会话行 /sessions/<id>，控制行 /process）后写 stdin，
//     启动完成前到达的行先排队，启动后按序写出；
//   - 入站从 stdout 按行分帧（单行上限 32 MiB），按第一个空格切出路由：
//     控制行宿主自己处理（controlReply 信号暴露），会话行查「id → 桥」表把
//     信纸原样投给对应 sheet 的桥。信封/信纸分层见 docs/pi-harness-protocol.md
//     §2——宿主只认路由里的 id，不解释 Pi 负载。
// 生命周期（docs/pi-harness-process-model.md §3.2）：宿主只管「进程不在就拉起」；
// 会话休眠与进程退出由后端执行，宿主不设定时器，也不自动循环重启。
class PiSessionLink : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 后端进程是否在运行
    Q_PROPERTY(bool running READ running NOTIFY runningChanged)
    // 子进程 stderr 的尾部（诊断用，最多 200 行，日志全走 stderr）
    Q_PROPERTY(QString stderrTail READ stderrTail NOTIFY stderrTailChanged)
    // hello 应答带回的 Pi 版本（未知时为空）
    Q_PROPERTY(QString piVersion READ piVersion NOTIFY piVersionChanged)
    // hello 应答带回的协议版本（未知时为 0）
    Q_PROPERTY(int protocolVersion READ protocolVersion NOTIFY piVersionChanged)

public:
    // QML 单例入口。注意：本类带默认构造时引擎不经过 create() 直接实例化，
    // C++ 侧要用同一实例须向 QML 引擎要（QQmlEngine::singletonInstance），
    // 不要自行 new——否则会出现两份链路、两个后端进程。
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit PiSessionLink(QObject *parent = nullptr);
    ~PiSessionLink() override;

    // 铸新会话 id：uuid v4 去花括号（sheet id 形如 session:<uuid>）
    Q_INVOKABLE QString newSessionId();

    // 控制面（docs/pi-harness-protocol.md §4.2）：
    // open 幂等——已存在的会话不重建，后端会重发未决的界面请求；
    // close 立即释放——但只对运行中的进程发：按需启动原则下，不为
    // 「释放」把后端拉起来；进程没跑就无事可做，正在启动则把该会话
    // 排队的 open 摘掉（close 取消这次尚未发出的建立）。
    Q_INVOKABLE void open(const QString &sessionId, const QString &cwd);
    // close 释放会话。graceMs>0 且会话 busy 时后端走优雅路径（abort+级联子代理、
    // 宽限内等落定再释放），完成经 controlReply（op=="close"）回来；graceMs=0
    // 立即释放。只对运行中的进程发（按需启动原则，不为释放拉起后端）。
    Q_INVOKABLE void close(const QString &sessionId, int graceMs = 0);
    // 查询会话活动状态（终止裁决用，docs/sheet-termination-protocol.md）。
    // 应答经 statusReply 信号回来；进程没跑即空闲（不拉起）；超时按 busy
    // 兜底（failure-safe：宁可询问也不静默归档）。
    Q_INVOKABLE void status(const QString &sessionId);
    // 进程握手。每次拉起后端都会自动先写一行 hello（必须是写出的第一行，
    // 应答即「进程就绪」信号，版本不匹配按握手失败处理）；此方法供诊断/自检再发
    Q_INVOKABLE void hello();

    // 数据面：把页面来的纯 Pi JSON 行加上 /sessions/<id> 前缀写进 stdin
    Q_INVOKABLE void send(const QString &sessionId, const QString &jsonLine);

    // 诊断/测试：主动结束后端（关 stdin 优雅退出，超时杀进程组）
    Q_INVOKABLE void stopBackend();

    // 入站单行上限，默认 32 MiB（协议 §5）；仅自检/诊断调小用，非 Q_INVOKABLE
    void setMaxLineBytes(int bytes) { m_maxLineBytes = bytes; }

    // 路由表（会话与 sheet 一对一）：同一 id 重复附着视为错误并告警；
    // 桥销毁时经 detachBridge 自动注销（表里存 QPointer）
    bool attachBridge(const QString &sessionId, PiSessionBridge *bridge);
    void detachBridge(PiSessionBridge *bridge);

    // 诊断：按会话 id 查桥（自检与调试用）
    Q_INVOKABLE PiSessionBridge *bridgeFor(const QString &sessionId) const;

    bool running() const { return m_running; }
    QString stderrTail() const { return m_stderrTail.join(u'\n'); }
    QString piVersion() const { return m_piVersion; }
    int protocolVersion() const { return m_protocolVersion; }

signals:
    void runningChanged();
    void stderrTailChanged();
    void piVersionChanged();
    // 后端进程退出或异常（exitCode 约定：0 正常退出；大于 0 是后端自己的退出码，
    // 或终止它的信号号——本机 Qt 6.12 实测 SIGSEGV 报 11、SIGKILL 报 9；
    // -1 启动失败或握手失败）；投给所有仍挂着的桥
    void backendExited(int exitCode);
    // /process 应答，归宿主自己处理，不投给任何 sheet：
    // { op, ok, id?, piVersion?, protocolVersion?, error? }
    void controlReply(const QVariantMap &reply);
    // status 应答（终止裁决用）：{ ok, running, turnRunning, bashRunning,
    // compacting, pendingUICount, pendingAskCount, subagentRunning, summary? }。
    // 超时/失败时 running=true（failure-safe）。按 sessionId 过滤归属。
    void statusReply(const QString &sessionId, const QVariantMap &status);

private:
    void ensureProcess();
    void startEnvProbe();
    void startBackend(const QString &program);
    void writeRouted(const QString &route, const QString &payload);
    void dispatchLine(const QString &line);
    void handleControlLine(const QString &paper);
    void dropQueuedOpens(const QString &sessionId);
    void invalidateQueue();
    void failStartup(int exitCode);
    QByteArray helloFrame() const;
    QString resolveBackendPath() const;
    void finishProcess(int exitCode);
    void shutdown();

    QProcess *m_proc = nullptr;
    bool m_running = false;
    bool m_discarding = false;       // 超长半行的余部丢弃中（到换行为止）
    int m_maxLineBytes = 32 * 1024 * 1024; // 单行上限，默认 32 MiB（协议 §5）
    QByteArray m_outBuf;             // stdout 分帧缓冲
    QList<QByteArray> m_outQueue;    // 启动完成前到达的待写行（含路由前缀）
    QHash<QString, QPointer<PiSessionBridge>> m_bridges;
    // 待应答的 status 查询（按 id 去重）：应答或超时先到者结算并摘除
    QSet<QString> m_pendingStatus;
    QStringList m_stderrTail;
    QString m_piVersion;
    int m_protocolVersion = 0;
    // 握手版本不匹配的后端程序路径：本次运行不再对它自动重启（避免每条
    // 命令重启一次）；换了程序路径（env 指向别的后端）则允许再试
    QString m_handshakeFailedPath;
    // 登录 shell 环境（macOS / Linux）：异步解析（GUI 线程不阻塞），完成或
    // 超时后再拉起后端；解析机制在共享 helper LoginShellEnv（与集成终端共用），
    // 这里只存结果。startBackend 把它盖在后端的继承环境上。变量值可能带凭据，
    // 不要打印它
    bool m_envProbePending = false; // 探测在途：挡住探测期间的重复启动
    bool m_envProbed = false;
    QMap<QString, QString> m_probedEnv;
};
