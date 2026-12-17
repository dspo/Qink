#pragma once

// 视图侧终端会话（对齐 OpenCode `packages/desktop/crates/terminal` 的
// `TerminalSession` / worker）：每视图一个 worker 线程，持有 VtCore、连接
// 状态机、PaneSizing、快照发布 handoff、空闲压缩；通过 TerminalAuthority
// 直调 API（同进程，无 IPC）与权威层交互。
//
// 线程模型：
//   * GUI 线程：QML/事件、TerminalItem；调用本类公开方法（入 worker 命令队列
//     或从已发布快照读取）；消费 frameReady/started/exited/... 信号。
//   * worker 线程：VtCore feed/encode/selection/find/marks、attach/replay/
//     checkpoint 状态机、合并/发布、compress。
//   * 权威 actor 线程：PTY + 权威 VT + replay（见 authority/）。
//
// 保留旧版 Qt 门面 API（start/sendKey/selection/aspects）以便 TerminalItem/
// 现有集成平滑迁移；新增 snapshot()/peek()/generation()/status() 等为
// OpenCode 对齐后的主接口。

#include "../GhosttyVt.h"
#include "../Types.h"

#include <QByteArray>
#include <QObject>
#include <QPointF>
#include <QSizeF>
#include <QString>
#include <QStringList>
#include <QVariantMap>

#include <atomic>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <vector>

class TerminalAuthority;
class TerminalService;

class TerminalSession : public QObject
{
    Q_OBJECT

public:
    // 键盘事件的编码入参（TerminalItem::mapKeyEvent 产物；保留旧版字段）
    struct TerminalKeyEvent
    {
        GhosttyKeyAction action = GHOSTTY_KEY_ACTION_PRESS;
        GhosttyKey key = GHOSTTY_KEY_UNIDENTIFIED;
        GhosttyMods mods = 0;
        GhosttyMods consumedMods = 0;
        QByteArray utf8;
        uint32_t unshiftedCodepoint = 0;
        bool composing = false;
    };

    enum class MouseWheelFlow { Up, Down, Left, Right };

    // 发布/合并常量（对齐 OpenCode；测试直接断言同一份）
    static constexpr int kCoalesceBudgetMs = 2;
    static constexpr size_t kCoalesceMaxBytes = 256 * 1024;
    static constexpr int64_t kRenderHoldTimeoutMs = 1000;
    static constexpr int64_t kForegroundEchoWindowMs = 150;
    static constexpr int64_t kShownAgainMs = 50;
    static constexpr int64_t kShowWaitMs = 16;
    static constexpr int64_t kSizeDebounceMs = 100;

    explicit TerminalSession(QObject *parent = nullptr);
    ~TerminalSession() override;

    // ---- 构造/启动入口 ----
    // 进程内权威 + 视图：ensure authority，再挂视图 worker。ownerKey 默认取
    // sheetId（TerminalItem 设置）；未设置时用本对象唯一串。
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd,
                           const QVariantMap &env, int cols, int rows,
                           const QStringList &args = {});

    // 测试夹具：无 PTY/authority，直接喂录制 VT 字节流（确定性渲染测试）。
    void startStream(const TerminalConfig &config = {}, const RestoreState &restore = {});
    static TerminalSession *spawnStream(const TerminalConfig &config, const RestoreState &restore,
                                        std::function<void()> wake, QObject *parent = nullptr);
    void feedStream(const QByteArray &bytes);

    // 挂到已有 authority（TerminalService::attachView / 测试）。
    void attachToAuthority(std::shared_ptr<TerminalAuthority> authority, TerminalId terminalId,
                           const TerminalConfig &config = {}, bool observer = false,
                           bool takeover = false, bool ownsServiceEntry = false,
                           const QString &attachmentId = {});

    void setOwnerKey(const QString &key);
    QString ownerKey() const { return m_ownerKey; }

    // 测试/诊断观测：开启后把 feed 进视图 VT 的原始 PTY 输出字节（GUI 线程）
    // 经 rawOutput 信号转出（默认关闭，零生产开销）。
    void setRawOutputTap(bool enabled);

    // ---- 新 API（OpenCode 语义）----
    std::shared_ptr<const TerminalSnapshot> snapshot(); // 读走 = 允许 worker 发布下一张
    std::shared_ptr<const TerminalSnapshot> peek() const; // 不消费
    uint64_t generation() const;
    SessionStatus status() const;
    bool revealed() const;
    int64_t cursorOffset() const;

    void write_bytes(const std::vector<uint8_t> &bytes);
    void send_key(const KeyInput &input);
    void send_mouse(const MouseInput &input);
    void paste(const std::string &text);
    void scroll(const ScrollOp &op);
    void select(const SelectionOp &op);
    void interact();
    void send_break();
    void find(std::optional<std::string> needle);
    void find_step(bool older);
    std::optional<std::string> hyperlink_at(int col, int row) const;
    std::optional<std::string> selected_text() const;
    std::optional<std::string> selected_html() const;
    void clear_scrollback();
    void setTheme(TerminalTheme theme);
    void request_reattach();
    std::vector<VtEvent> drain_events();

    // ---- 旧版 Qt 门面 API（TerminalItem/既有测试消费；语义保持）----
    Q_INVOKABLE void resize(int cols, int rows);
    void sendKey(const TerminalKeyEvent &event);
    void sendFocus(bool gained);
    void sendMouse(GhosttyMouseAction action, GhosttyMouseButton button,
                   GhosttyMods mods, const QPointF &surfacePos,
                   const QSizeF &surfaceSize, const QSizeF &cellSize);
    bool sendMouseWheel(bool up, GhosttyMods mods, const QPointF &surfacePos,
                        const QSizeF &surfaceSize, const QSizeF &cellSize);
    bool sendMouseWheel(MouseWheelFlow flow, GhosttyMods mods,
                        const QPointF &surfacePos, const QSizeF &surfaceSize,
                        const QSizeF &cellSize);
    Q_INVOKABLE void scrollViewport(int delta);
    Q_INVOKABLE bool hasSelection() const;
    Q_INVOKABLE QString selectionText() const;
    Q_INVOKABLE QString selectionHtml() const;
    Q_INVOKABLE void clearSelection();
    Q_INVOKABLE void selectWordAt(int col, int row);
    Q_INVOKABLE void selectLineAt(int col, int row);
    Q_INVOKABLE void selectAll();
    static GhosttyCodepoints wordBoundaryCodepoints();
    void selectionPress(int col, int row, qint64 timeMs, const QPointF &posPx);
    void selectionDrag(int col, int row, qint64 timeMs, const QPointF &posPx,
                       qreal surfaceWidthPx, qreal surfaceHeightPx);
    void selectionRelease(int col, int row);
    bool pasteText(const QString &text);
    void setCellPixelSize(int widthPx, int heightPx);
    GhosttyTerminalRaw terminalHandle() const;
    Q_INVOKABLE void terminate(int graceMs);
    qint64 pid() const;

    Q_INVOKABLE QString title() const { return m_title; }
    Q_INVOKABLE QString pwd() const { return m_pwd; }
    Q_INVOKABLE void write(const QByteArray &bytes);
    QString foreground() const { return m_foreground; }
    int progressState() const { return m_progressState; }
    int progressPercent() const { return m_progressPercent; }
    void setClipboardText(const QString &text);

    // 测试/调试：当前连接状态（字符串）
    QString connectionStateName() const;

signals:
    void started();
    void failed(const QString &reason);
    void bellReceived();
    void notificationReceived(const QString &title, const QString &body);
    void progressChanged();
    void titleChanged(const QString &title);
    void pwdChanged(const QString &pwd);
    void foregroundChanged(const QString &command);
    void frameReady();
    void exited(int code);
    void rawOutput(const QByteArray &bytes);

private:
    class Worker;
    friend class Worker;

    void deliverTitle(const QString &title);
    void deliverPwd(const QString &pwd);
    void deliverForeground(const QString &command);
    void deliverProgress(int state, int percent);
    void deliverStarted();
    void deliverFailed(const QString &reason);
    void deliverExited(int code);
    void deliverBell();
    void deliverNotification(const QString &title, const QString &body);
    void deliverFrameReady();
    void deliverConnection(const QString &name);
    void copyToClipboard(const QString &text, const QString &html, bool selectionOnly = false);

    QString m_ownerKey;
    QString m_title;
    QString m_pwd;
    QString m_foreground;
    int m_progressState = 0;
    int m_progressPercent = -1;
    QString m_connectionState;
    std::function<void()> m_externalWake;
    std::optional<TerminalTheme> m_pendingTheme;
    std::unique_ptr<Worker> m_worker;
    bool m_streamParentWake = false;
    std::atomic<bool> m_rawOutputTap { false };
    friend class Worker;
};
