#pragma once

#include "host/SidecarRuntime.h"

#include <QHash>
#include <QMap>
#include <QObject>
#include <QPointer>
#include <QSet>
#include <QString>
#include <QVariantMap>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

class PiSessionBridge;

// Pi 会话后端（pi-harness sidecar）的进程级链路，进程内唯一：
//   - 通用 sidecar 进程监管（懒启动/排队/登录环境探针/hello 握手/分帧/
//     stderr 尾部/宽限杀进程组）组合 steer::host::SidecarRuntime（sub-app
//     框架 PR1，docs/subapp-framework.md §5.2）；本类只留 pi 语义——
//   - 出站给每行加路由前缀（会话行 /sessions/<id>，控制行 /process）后交
//     runtime 写 stdin，启动完成前到达的行先排队，启动后按序写出；
//   - 入站数据面行查「id → 桥」表把信纸原样投给对应 sheet 的桥，控制面行
//     解释 open/close/status/progress/activity 语义（controlReply/statusReply
//     信号暴露）。信封/信纸分层见 docs/pi-harness-protocol.md §2——宿主只认
//     路由里的 id，不解释 Pi 负载。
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
    void setMaxLineBytes(int bytes) { m_runtime->setMaxLineBytes(bytes); }

    // 路由表（会话与 sheet 一对一）：同一 id 重复附着视为错误并告警；
    // 桥销毁时经 detachBridge 自动注销（表里存 QPointer）
    bool attachBridge(const QString &sessionId, PiSessionBridge *bridge);
    void detachBridge(PiSessionBridge *bridge);

    // 诊断：按会话 id 查桥（自检与调试用）
    Q_INVOKABLE PiSessionBridge *bridgeFor(const QString &sessionId) const;

    bool running() const { return m_runtime->running(); }
    QString stderrTail() const { return m_runtime->stderrTail(); }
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
    void writeRouted(const QString &route, const QString &payload);
    void handleControlLine(const QVariantMap &obj);
    void dropQueuedOpens(const QString &sessionId);
    // runtime 契约信号的 pi 语义接线（组合面）
    void onReady(const QVariantMap &helloReply);
    void onLineReceived(const QString &route, const QString &letter);
    void onExited(int exitCode);
    void onStartFailed(const QString &reason);
    void onPendingFramesDropped(const QList<QByteArray> &frames);
    // 宿主自定键（最后写不被登录环境盖掉）：值随进程环境而变（自检/RESTORE
    // 经 qputenv 隔离状态根），每次冷启前刷新进 runtime spec
    QMap<QString, QString> piHostEnv() const;

    steer::host::SidecarRuntime *m_runtime = nullptr;
    QHash<QString, QPointer<PiSessionBridge>> m_bridges;
    // 待应答的 status 查询（按 id 去重）：应答或超时先到者结算并摘除
    QSet<QString> m_pendingStatus;
    QString m_piVersion;
    int m_protocolVersion = 0;
};