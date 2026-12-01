#pragma once

#include <QByteArray>
#include <QHash>
#include <QObject>
#include <QPointer>
#include <QProcess>
#include <QString>
#include <QStringList>
#include <QVariantMap>
#include <QtQml/qqml.h>
#include <QtQml/qqmlengine.h>

class OpenIdeaBridge;

// OpenIDEA 后端（openidea-server --stdio sidecar）的进程级链路，进程内唯一：
//   - 懒启动单个后端子进程（QProcess，不经 shell，argv 与工作目录显式）；
//   - 线协议是上游远程开发的 JSON-RPC 2.0（Content-Length 帧，协议 v4，
//     见 openidea-src/crates/ide-host/src/rpc.rs）。宿主只做路由信封的浅解析
//     （请求 id、通知的 window/channel id），不解释 IDE 负载——盲透传纪律与
//     PiSessionLink 一致（docs/pi-harness-architecture.md）；
//   - 出站：页面经桥发来的完整 JSON-RPC 消息原样写 stdin。带 id 的请求记
//     「id → 窗口 label」（应答按 id 投回原窗口）；应答类消息（页面回复服务端
//     的 plugin_secret 等请求）直接写出；
//   - 入站：应答按 id 查表投桥；event/plugin 通知按 params.window 投桥
//     （window 为 null 时广播）；channel 通知按页面预先登记的 channel id 投桥；
//     服务端主动请求（无 window 归属）广播给所有桥，由页面 shim 应答；
//   - 启动后第一帧是 initialize 握手（版本不匹配按握手失败处理，本次运行不再
//     对该程序自动重启）；握手完成前到达的消息先排队。
// 生命周期：宿主只管「进程不在就拉起」；应用退出关 stdin 优雅结束（服务端自行
// 回收 LSP/PTY 子进程），超时杀进程组。登录 shell 环境由服务端自己继承
//（server.rs init_process_env），宿主不做环境探测。
class OpenIdeaLink : public QObject {
    Q_OBJECT
    QML_ELEMENT
    QML_SINGLETON

    // 后端进程是否在运行
    Q_PROPERTY(bool running READ running NOTIFY runningChanged)
    // 子进程 stderr 的尾部（诊断用，最多 200 行，日志全走 stderr）
    Q_PROPERTY(QString stderrTail READ stderrTail NOTIFY stderrTailChanged)
    // initialize 应答带回的服务端版本（未知时为空）
    Q_PROPERTY(QString serverVersion READ serverVersion NOTIFY serverVersionChanged)
    // initialize 应答带回的协议版本（未知时为 0）
    Q_PROPERTY(int protocolVersion READ protocolVersion NOTIFY serverVersionChanged)
    // OpenIDEA 前端产物是否已打进 qrc（未 fetch/构建时为 false，UI 入口据此隐藏）
    Q_PROPERTY(bool pageAvailable READ pageAvailable CONSTANT)
    // 系统 locale 的 BCP 47 名（profile httpAcceptLanguage 用；Qt.locale() 是
    // qmllint 误报源，改由 C++ 侧 QLocale::system() 提供）
    Q_PROPERTY(QString systemLocale READ systemLocale CONSTANT)
    // sidecar 程序是否可解析（dist 在而 sidecar 没构建时入口也应隐藏/窗口报错误态）
    Q_PROPERTY(bool serverAvailable READ serverAvailable NOTIFY serverAvailableChanged)
    // 开发/联调钩子：STEER_OPENIDEA_AUTO_OPEN=<目录> 时启动即开该项目的 OpenIDEA 窗口
    Q_PROPERTY(QString autoOpenPath READ autoOpenPath CONSTANT)
    // 联调钩子：STEER_OPENIDEA_PROBE_DIALOG=1 时窗口加载后经页面 JS 开一次文件夹
    // 对话框，验证非模态对话框不冻应用（结果进页面 console）
    Q_PROPERTY(bool probeDialog READ probeDialog CONSTANT)
    // 联调钩子：STEER_OPENIDEA_PROBE_JS=<js> 窗口加载 8s 后经页面执行（诊断用）
    Q_PROPERTY(QString probeJs READ probeJs CONSTANT)

public:
    // QML 单例入口（与 PiSessionLink 同约定：C++ 侧向引擎要同一实例，不要 new）
    static QObject *create(QQmlEngine *qmlEngine, QJSEngine *jsEngine);

    explicit OpenIdeaLink(QObject *parent = nullptr);
    ~OpenIdeaLink() override;

    // 数据面：把页面来的完整 JSON-RPC 消息写进 stdin（必要时拉起进程）
    Q_INVOKABLE void send(const QString &label, const QString &jsonLine);

    // 流式通道归属登记：页面创建 Channel 后、发出携带它的 invoke 前调用，
    // channel 通知按 id 投回本窗口。id 唯一性由 shim 侧窗口基址保证（见
    // windowSlot）；宿主对同 id 异窗碰撞另有防御告警
    Q_INVOKABLE void registerChannel(const QString &label, double channelId);

    // 窗口启动载荷（宿主侧元数据，不是协议负载）：工厂创建窗口时存入，
    // 页面 shim 的 window_take_launch 经桥取走（取即清）
    Q_INVOKABLE void setLaunch(const QString &label, const QVariantMap &launch);
    Q_INVOKABLE QVariantMap takeLaunch(const QString &label);

    // 窗口计数与 quit 态（工厂维护）：window_close_context 的 host 真值
    Q_PROPERTY(int openWindowCount READ openWindowCount WRITE setOpenWindowCount NOTIFY openWindowCountChanged)
    Q_PROPERTY(bool quitting READ quitting WRITE setQuitting NOTIFY quittingChanged)
    // sidecar 状态目录（首启对齐标记按它键控：localStorage 在 WebEngine profile，
    // 不随 STEER_STATE_ROOT 重置，标记必须跟 settings 同生命周期）
    Q_PROPERTY(QString serverHome READ serverHome CONSTANT)
    // 首启对齐标记：存 sidecar 状态目录内文件（随 state 重置）；localStorage 在
    // WebEngine profile 跨 state 共享，曾致重复运行同路径 state 时对齐被跳过
    Q_INVOKABLE bool alignedMarkerTaken();
    Q_INVOKABLE void setAlignedMarker();
    // 诊断/测试：主动结束后端（关 stdin 优雅退出，超时杀进程组）
    Q_INVOKABLE void stopBackend();
    // 窗口错误态重试：清握手失败标记，下一条 send 重新拉起
    Q_INVOKABLE void retryBackend();

    // 路由表（窗口与桥一对一）：同一 label 重复附着视为错误并告警；
    // 桥销毁时经 detachBridge 自动注销（表里存 QPointer）。
    // 返回宿主分配的窗口 slot（>=0）：shim 用它做 id 基址，保证跨窗口
    // invoke/channel id 全局唯一（回程帧只有 id，无第二维度可纠错）；
    // 附着失败返回 -1
    int attachBridge(const QString &label, OpenIdeaBridge *bridge);
    void detachBridge(OpenIdeaBridge *bridge);

    // headless 回归 seam（link_test）： override 后端程序与 argv，绕过
    // resolveBackendPath 的 bundle/dev 路径解析；不影响生产路径
    void setBackendOverride(const QString &program, const QStringList &args);

    bool running() const { return m_running; }
    QString stderrTail() const { return m_stderrTail.join(u'\n'); }
    QString serverVersion() const { return m_serverVersion; }
    int protocolVersion() const { return m_protocolVersion; }
    bool pageAvailable() const;
    bool serverAvailable() const { return !resolveBackendPath().isEmpty(); }
    QString systemLocale() const;
    QString autoOpenPath() const { return qEnvironmentVariable("STEER_OPENIDEA_AUTO_OPEN"); }
    bool probeDialog() const { return qEnvironmentVariableIntValue("STEER_OPENIDEA_PROBE_DIALOG") == 1; }
    int openWindowCount() const { return m_openWindowCount; }
    void setOpenWindowCount(int n);
    bool quitting() const { return m_quitting; }
    QString serverHome() const;
    void setQuitting(bool q);
    QString probeJs() const { return qEnvironmentVariable("STEER_OPENIDEA_PROBE_JS"); }

signals:
    void runningChanged();
    void serverAvailableChanged();
    void openWindowCountChanged();
    void quittingChanged();
    void stderrTailChanged();
    void serverVersionChanged();
    // 后端进程退出或异常（exitCode 约定同 PiSessionLink：0 正常；大于 0 是
    // 退出码或信号号；-1 启动失败或握手失败）；投给所有仍挂着的桥
    void backendExited(int exitCode);

private:
    void ensureProcess();
    void startBackend(const QString &program);
    void writeFrame(const QByteArray &payload);
    void dispatchMessage(const QByteArray &frame);
    void handleInitializeReply(const QJsonObject &obj);
    void invalidateQueue();
    void failStartup(int exitCode);
    QString resolveBackendPath() const;
    void finishProcess(int exitCode);
    void shutdown();

    QProcess *m_proc = nullptr;
    bool m_running = false;
    bool m_handshakeDone = false;
    int m_maxFrameBytes = 32 * 1024 * 1024; // 单帧上限，默认 32 MiB
    QByteArray m_outBuf;                    // stdout 分帧缓冲
    QList<QByteArray> m_outQueue;           // 握手完成前到达的待写帧
    QHash<QString, QPointer<OpenIdeaBridge>> m_bridges;
    QHash<QString, int> m_slots;            // label → 窗口 slot（id 基址用）
    int m_nextSlot = 0;
    int m_openWindowCount = 0;
    bool m_quitting = false;
    QHash<qint64, QString> m_pending;       // 客户端请求 id → 窗口 label
    QHash<qint64, QString> m_channels;      // 流式通道 id → 窗口 label
    QString m_overrideProgram;              // headless seam
    QStringList m_overrideArgs;
    QVariantMap m_launches;                 // label → 启动载荷（取即清）
    QStringList m_stderrTail;
    QString m_serverVersion;
    int m_protocolVersion = 0;
    QString m_handshakeFailedPath;
    qint64 m_nextRequestId = 1;             // 宿主自己的请求 id（initialize）
    qint64 m_initializeId = 0;
};