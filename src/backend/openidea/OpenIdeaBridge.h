#pragma once

#include <QObject>
#include <QPointer>
#include <QString>
#include <QVariantList>
#include <QVariantMap>
#include <QtQml/qqml.h>

class OpenIdeaLink;

// OpenIDEA 窗口与宿主之间的桥：一个窗口一座桥，桥即地址（同 PiSessionBridge 的
// 纪律，docs/pi-harness-transport.md §3）。页面 shim（openidea/glue/steerBridge.ts）
// 经 QWebChannel（WebChannel.id 为 openidea）：
//   - send() 发完整 JSON-RPC 消息，宿主原样写后端管道；回程经 messageReceived()
//     原样投回——宿主不解释 IDE 负载；
//   - 桌面专属服务（对话框/opener/窗口操作/启动载荷）经本桥的 Q_INVOKABLE 与
//     信号原生实现，页面 shim 把对应的 Tauri 命令路由到这里。
// 必须 QML 可创建（QML_ELEMENT，不是单例）：QWebChannel 只能注册带 WebChannel.id
// 附加属性的对象（docs/pi-harness-transport.md §3.3）。
class OpenIdeaBridge : public QObject {
    Q_OBJECT
    QML_ELEMENT

    // 窗口 label（路由地址，工厂创建时注入，形如 project-1）
    Q_PROPERTY(QString label READ label WRITE setLabel NOTIFY labelChanged)
    // 窗口标题（页面 → 宿主）：页面 shim 把 plugin:window|set_title 写进来，
    // QML 窗口绑自己的 title
    Q_PROPERTY(QString title READ title WRITE setTitle NOTIFY titleChanged)
    // 外壳主题是否深色（QML 绑 Theme.dark）：页面 shim 的 plugin:window|theme
    // 读它，OpenIDEA 据此选浅色/深色主题
    Q_PROPERTY(bool dark READ dark WRITE setDark NOTIFY darkChanged)
    // 宿主分配的窗口 slot：shim 用作 invoke/channel id 基址（跨窗唯一，B2）
    Q_PROPERTY(int windowSlot READ windowSlot NOTIFY windowSlotChanged)

public:
    explicit OpenIdeaBridge(QObject *parent = nullptr);
    ~OpenIdeaBridge() override;

    QString label() const { return m_label; }
    void setLabel(const QString &label);
    QString title() const { return m_title; }
    void setTitle(const QString &title);
    bool dark() const { return m_dark; }
    void setDark(bool dark);
    int windowSlot() const { return m_slot; }

    // 页面 → 后端：完整 JSON-RPC 消息（必要时拉起进程）
    Q_INVOKABLE void send(const QString &jsonLine);
    // 流式通道归属登记（见 OpenIdeaLink::registerChannel）
    Q_INVOKABLE void registerChannel(double channelId);

    // 启动载荷：页面 shim 的 window_take_launch 取走工厂存入的 {project, files, ...}
    // JSON 字符串返回（QWebChannel 的 QVariantMap 返回值路径实测丢内容，
    // QString 路径可靠；页面 shim JSON.parse）
    Q_INVOKABLE QString takeLaunch();
    // window_complete_launch：宿主侧无后续动作（载荷取即清），留接口供页面走完流程
    Q_INVOKABLE void completeLaunch();

    // ---- 桌面专属服务（页面 shim 路由 Tauri 命令到这里）----

    // 文件/文件夹选择（plugin:dialog|open/save）。**非模态异步**：静态 get* 函数
    // 的嵌套模态循环在 macOS 无父窗时会开不可见模态面板吞掉全部事件（整应用
    // 假死）。改 open() 非模态 + finished 经 dialogFinished 信号结算页面 Promise。
    // req 为页面侧请求 id（shim 铸），结果经信号回投
    Q_INVOKABLE void openFolderDialog(double req, const QString &title, const QString &defaultPath);
    Q_INVOKABLE void openFileDialog(double req, const QString &title, const QString &defaultPath,
                                    const QVariantList &filters, bool multiple);
    Q_INVOKABLE void saveFileDialog(double req, const QString &title, const QString &defaultPath,
                                    const QVariantList &filters);
    // plugin:dialog|message（ask/confirm 是它的包装）：result=true 表示点了 ok
    Q_INVOKABLE void messageBox(double req, const QString &title, const QString &message,
                                const QString &kind, const QString &okLabel,
                                const QString &cancelLabel);

    // plugin:opener|open_url：只放行 http/https/mailto（同 ShellBridge 的白名单）
    Q_INVOKABLE void openExternal(const QString &url);
    // plugin:opener|open_path：用系统默认应用打开本地文件
    Q_INVOKABLE void openFile(const QString &path);
    // plugin:opener|reveal_item_in_dir：在系统文件管理器里定位
    Q_INVOKABLE void revealInFolder(const QString &path);
    // plugin:path|resolve_directory(Home)：本地家目录（sidecar 与宿主同机）
    Q_INVOKABLE QString homeDir();

    // 窗口操作（plugin:window|* 等）：桥发信号，QML 窗口执行。
    // 拖拽/缩放不走 startSystemMove/startSystemResize：macOS 上它们要在原生
    // 鼠标事件上下文里调用，经 QWebChannel IPC 到达时必失效（本仓库 TitleBar.qml
    // 同款结论）。改由页面 shim 合成拖拽会话，把屏幕坐标增量递进来应用几何
    Q_INVOKABLE void windowMoveBy(int dx, int dy);
    Q_INVOKABLE void windowResizeBy(int edges, int dx, int dy);
    Q_INVOKABLE void windowMinimize();
    Q_INVOKABLE void windowToggleMaximize();
    Q_INVOKABLE void windowFocus();
    // plugin:window|close：经 closeRequested 给页面把关机会（未保存守卫），
    // 页面放行后调 destroy；没有监听者时 shim 直接调 windowDestroy
    Q_INVOKABLE void windowClose();
    // plugin:window|destroy：强制关窗（页面已完成守卫）
    Q_INVOKABLE void windowDestroy();
    // window_open_project(inNew) / window_new：请工厂另开一扇窗（空路径 = 欢迎页）
    Q_INVOKABLE void openProjectWindow(const QString &path);
    // 首启对齐标记转发（真值在 Link 单例的状态目录文件）
    Q_INVOKABLE bool alignedMarkerTaken();
    Q_INVOKABLE void setAlignedMarker();
    // window_close_context 的 host 真值（CloseContext 形状见上游 bindings）
    Q_INVOKABLE QVariantMap closeContext();
    // 原生菜单栏条目 → 页面动作注册表（executeAction）
    Q_INVOKABLE void runAction(const QString &id);
    // app_quit：转 quitRequested，QML 走与关主窗同源的 prepareQuit 优雅路径
    Q_INVOKABLE void quitApp();

signals:
    // 对话框结算（req → 结果）：文件夹/保存为 QString（空=取消），多选文件为
    // QVariantList，message 为 bool
    void dialogFinished(double req, const QVariant &result);
    // 后端 → 页面：原样的 JSON-RPC 消息
    void messageReceived(const QString &jsonLine);
    // 后端进程退出/启动失败
    void backendExited(int exitCode);

    // 窗口操作请求（QML 窗口连接执行）
    void moveByRequested(int dx, int dy);
    void resizeByRequested(int edges, int dx, int dy);
    void minimizeRequested();
    void toggleMaximizeRequested();
    void focusRequested();
    // 关窗请求：页面 shim 派发 tauri://close-requested，守卫放行后 windowDestroy
    void closeRequested();
    void destroyRequested();
    // 新窗口请求：QML 侧转 OpenIdeaWindows.openProject
    void openProjectRequested(const QString &path);
    // 原生菜单条目请求：shim 转页面 executeAction
    void actionRequested(const QString &id);
    // app_quit 请求：QML 走 ShellStore.prepareQuit 同源优雅退出
    void quitRequested();
    void windowSlotChanged();

    void labelChanged();
    void titleChanged();
    void darkChanged();

private:
    OpenIdeaLink *ensureLink();
    void handleBackendExited(int exitCode);

    QPointer<OpenIdeaLink> m_link;
    QString m_label;
    QString m_title;
    bool m_dark = false;
    int m_slot = -1;
    bool m_attached = false;
};