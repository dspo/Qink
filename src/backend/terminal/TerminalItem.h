#pragma once

#include <QtQuick/QQuickItem>

#include <QElapsedTimer>
#include <QTimer>

#include "GlyphAtlas.h"
#include "TerminalFont.h"
#include "TerminalRenderer.h"

// vendored key.h 同样漏了 extern "C" 包裹（TerminalSession.h 顶部注释同款
// 问题）——消费侧包装；若本类先于 TerminalSession.h 被包含，裸 include 会让
// 声明带 C++ 链接
extern "C" {
#include <ghostty/vt/key.h>
}

class QSGNode;
class QKeyEvent;
class QMouseEvent;
class QWheelEvent;
class TerminalSession;

// 集成终端渲染入口 item（PR4a 渲染核心 + PR4b 输入与视觉，
// docs/terminal-architecture.md §6/§6.4/§8）：
//   * QQuickItem 子类（GUI 线程，QML_ELEMENT，ItemHasContents），
//     updatePaintNode 在 GUI 阻塞期建帧 + 交给 TerminalFrameNode；几何变化
//     按字形度量折算 cols/rows → session.resize + setCellPixelSize；
//     session.frameReady → update()。网格相对 item 边缘内缩 padding（#6：
//     底色满幅、文字内缩，边缘字符易点选）——折算/建帧/输入映射/IME 矩形
//     四处共用同一 padding。
//   * 拥有 GlyphAtlas（GUI 线程光栅化）与 TerminalSession（子对象）；渲染
//     侧只在 updatePaintNode（GUI 阻塞期）经 renderState() 建帧 +
//     consumeFrame 消脏，其余时刻绝不触碰。渲染走公共 Scene Graph API
//     （自定义 QSGMaterial，GuiPrivate 归零，§6.3）。
//   * 键盘：KeyPress/KeyRelease → mapKey/mapModifiers → session.sendKey
//     （Qt::Key 是布局相关逻辑键，GhosttyKey 是物理键——单表 kQtKeyTable
//     覆盖 US 布局主键位 + unshifted 字面码点，表外 fallback UNIDENTIFIED
//     + 平台文本兜底）；修饰键（位与键本体）在 macOS 补偿 Qt 默认的 ⌘/⌃
//     位交换（Qt 源 qnsview_keys.mm 实证：物理 ⌘ 报 ControlModifier/
//     Key_Control、物理 ⌃ 报 MetaModifier/Key_Meta），GhosttyMods/GhosttyKey
//     恒为物理键位语义——物理 ⌃ 组合进 CTRL（readline ⌃A/⌃E/⌃C/⌃D 可用），
//     物理 ⌘ 进 SUPER（上游 legacy 编码对 SUPER 零输出，⌘ 组合不误编成 C0
//     控制字节）；unshifted codepoint 与 mapKey 同一张单表推导并全程透传，
//     供 kitty 协议 CSI u 编码（vt 应答 kitty 查询后 TUI 会开启协议，无
//     codepoint 时 ⌃字母在该模式下零输出）；剪贴板快捷路径按「Qt 平台
//     标准键」识别（macOS ⌘C/⌘V/⌘A，由 QKeySequence 封装 Qt 在 macOS 上
//     Ctrl/Cmd 的位交换；其余平台 Ctrl+Shift+C/V + Shift+Insert 粘贴别名），
//     物理 ⌃V / ⌃C 不会被误当成剪贴板快捷键（#11）。
//   * IME（§6.4）：ItemAcceptsInputMethod + ImCursorRectangle 返回光标 cell
//     相对 item 的矩形（候选框跟随终端光标）；inputMethodEvent 的 commit 串
//     走键盘同路径，preedit（组合中文本）在光标处 overlay 渲染、不进 vt。
//   * 鼠标：左键 press/motion/release → session.sendMouse（TUI 跟踪模式
//     编码）+ session 选区手势（拖拽/双击词/三击行）；滚轮优先 wheel 编码
//     （跟踪模式），无跟踪落本地滚回。
//   * 光标闪烁：vt 报 blinking 时 QTimer 500ms 半周期翻转，相位经
//     frameOptions 进建帧；击键重置相位（用户在看即常亮）。
//   * software 后备：自定义 QSGMaterial 在 QT_QUICK_BACKEND=software 下
//     不可渲染（§6.3）——检测到即置 softwareFallback 标记并告警；占位 UI
//     在 TerminalSheet 叠显（session 照常跑，lifecycle 不依赖渲染）。
class TerminalItem : public QQuickItem
{
    Q_OBJECT
    QML_ELEMENT

    Q_PROPERTY(int cols READ cols NOTIFY colsChanged)
    Q_PROPERTY(int rows READ rows NOTIFY rowsChanged)
    Q_PROPERTY(int cellWidth READ cellWidth NOTIFY cellMetricsChanged)
    Q_PROPERTY(int cellHeight READ cellHeight NOTIFY cellMetricsChanged)
    // 字号单位是逻辑像素（#8：Paper 有效值 13px，不是点制）；DPR 由渲染层
    // 折算设备像素，1×/2× 屏观感一致
    Q_PROPERTY(qreal fontSize READ fontSize WRITE setFontSize NOTIFY fontSizeChanged)
    // 网格相对 item 边缘的内缩（逻辑像素，DPR 感知折设备像素参与折算）：
    // 底色满幅延伸到边、文字内缩，边缘字符更易点选（#6）。默认 7px——
    // Theme 目前只有色彩/圆角/动效 token，没有 spacing 刻度，先落常量
    // kDefaultPadding，Theme 扩出 spacing 后 QML 侧可覆盖
    Q_PROPERTY(qreal padding READ padding WRITE setPadding NOTIFY paddingChanged)
    Q_PROPERTY(QString title READ title NOTIFY titleChanged)
    Q_PROPERTY(bool softwareFallback READ softwareFallback NOTIFY softwareFallbackChanged)
    // OSC 9;4 进度态（TerminalSession 直通，§4.7 parity）：0–4 = REMOVE/SET/
    // ERROR/INDETERMINATE/PAUSE（ConEmu 语义），percent -1（未给）…100；
    // 二者同时变化、共用 progressChanged 通知
    Q_PROPERTY(int progressState READ progressState NOTIFY progressChanged)
    Q_PROPERTY(int progressPercent READ progressPercent NOTIFY progressChanged)

public:
    explicit TerminalItem(QQuickItem *parent = nullptr);
    ~TerminalItem() override;

    // ---- 渲染器协作（synchronize 的 GUI 阻塞期调用）----
    TerminalSession *session() const { return m_session; }
    GlyphAtlas *glyphAtlas() { return &m_atlas; }
    // 完整一帧画完：消脏 + 用帧回传同步光标状态（ImCursorRectangle 定位、
    // 闪烁计时跟随 vt 的 blinking 模式）
    void consumeFrame(const TerminalFrameData &frame);
    // 建帧附加状态：preedit overlay + 闪烁相位（synchronize 期调用）
    TerminalFrameOptions frameOptions() const;
    // 光标闪烁相位（blinking 光标「亮半周期」为 true）
    bool cursorBlinkOn() const { return m_cursorBlinkOn; }

    // 起 shell（cols/rows 就绪前调用会挂起到首帧网格就位后执行）
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd = {});

    // ---- sheet 集成接线（TerminalSheet 消费，PR5）----
    // 按 §4.4 销毁子进程（透传 session → Pty；graceMs=0 立即强释，契约的
    // forceHook 语义）。终止契约的编排见 Steer/TerminalSheet.qml
    Q_INVOKABLE void terminate(int graceMs);
    // 子进程 pid（诊断/自检：显式关闭优雅释放断言的锚；未起时 -1）
    Q_INVOKABLE qint64 pid() const;
    // 系统提示音（bell 的听觉半边，§4.7 parity；QApplication::beep）。
    // 无 QApplication 的进程（headless 纯 QGuiApplication/QCoreApplication
    // 测试）no-op，offscreen 平台无音频输出
    Q_INVOKABLE void attentionBeep();

    // IME 查询（QQuickItem 声明为 protected virtual，此处提为 public——
    // QQuickTextInput 同款先例；headless 测试直调断言 ImCursorRectangle）
    QVariant inputMethodQuery(Qt::InputMethodQuery query) const override;
    // IME 事件入口同上提为 public：headless 像素测试模拟 preedit 事件直调
    void inputMethodEvent(QInputMethodEvent *event) override;

    // ---- 属性 ----
    static constexpr qreal kDefaultPadding = 7.0; // 逻辑像素（见 Q_PROPERTY 注）
    int cols() const { return m_cols; }
    int rows() const { return m_rows; }
    int cellWidth() const { return m_atlas.cellWidth(); }
    int cellHeight() const { return m_atlas.cellHeight(); }
    qreal fontSize() const { return m_fontSize; }
    void setFontSize(qreal pointSize);
    qreal padding() const { return m_padding; }
    void setPadding(qreal logicalPx);
    QString title() const { return m_title; }
    bool softwareFallback() const { return m_softwareFallback; }
    int progressState() const { return m_progressState; }
    int progressPercent() const { return m_progressPercent; }

    // ---- Qt 键位 → GhosttyKey 映射（纯函数，headless 测试直接断言；两值
    // 同出一张 kQtKeyTable，防两表漂移）----
    static GhosttyKey mapKey(Qt::Key key);
    // macOS 补偿 Qt ⌘/⌃ 位交换（类注释键盘节；修饰键本体 Key 同换）；
    // 其余平台直映。GhosttyMods/GhosttyKey 全程物理键位语义
    static GhosttyMods mapModifiers(Qt::KeyboardModifiers modifiers);
    // kQtKeyTable 同表的 unshifted 字面 codepoint（kitty CSI u 用）；
    // 功能键/表外键位回 0（编码器走 kitty_entries 功能键表或照旧缺席）
    static uint32_t unshiftedCodepoint(Qt::Key key);

    // 剪贴板快捷键分类（#11；纯函数，headless 测试直接断言）：
    // macOS 走 QKeySequence 标准键（⌘C/⌘V/⌘A——Qt 在 macOS 上把物理 ⌘ 报成
    // Qt::ControlModifier、物理 ⌃ 报成 Qt::MetaModifier，靠 MetaModifier 猜
    // ⌘ 必然落空）；其余平台 Ctrl+Shift+C/V（Ctrl+C 必须继续送 SIGINT），
    // Shift+Insert 作粘贴别名（三平台）。
    enum class ClipboardShortcut {
        None,
        Copy,
        Paste,
        SelectAll,
    };
    static ClipboardShortcut matchClipboardShortcut(const QKeyEvent &event);

signals:
    void colsChanged();
    void rowsChanged();
    void cellMetricsChanged();
    void fontSizeChanged();
    void paddingChanged();
    void titleChanged();
    void softwareFallbackChanged();
    void progressChanged();
    // session 信号透传（QML 消费）：started 供 body 取 pid 探针 / 自检等起跑；
    // exited 是终止契约 done() 的前置（proceed → terminate → exited → done）；
    // bell/通知（§4.7 parity，payload 卫生已在 TerminalSession 做）由
    // TerminalSheet 落页签脉冲与品牌 tray 气泡
    void started();
    void exited(int code);
    void bellReceived();
    void notificationReceived(const QString &title, const QString &body);

protected:
    // 渲染帧入口（渲染线程、GUI 阻塞期）：建帧 + 消脏 + 交给 TerminalFrameNode
    QSGNode *updatePaintNode(QSGNode *oldNode, UpdatePaintNodeData *data) override;
    void geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry) override;
    void itemChange(ItemChange change, const ItemChangeData &value) override;
    void keyPressEvent(QKeyEvent *event) override;
    void keyReleaseEvent(QKeyEvent *event) override;
    void mousePressEvent(QMouseEvent *event) override;
    void mouseReleaseEvent(QMouseEvent *event) override;
    void mouseMoveEvent(QMouseEvent *event) override;
    void hoverMoveEvent(QHoverEvent *event) override;
    void wheelEvent(QWheelEvent *event) override;

private:
    // atlas.configure（含 DPR 折算）。dprOverride 供
    // ItemDevicePixelRatioHasChanged 传入 Qt 报告的新 DPR（窗口属性可能
    // 尚未刷新）；其余调用点按 window()->effectiveDevicePixelRatio() 取
    void applyFontMetrics(qreal dprOverride = -1.0);
    void syncGridSize();      // 几何 × 字形度量 → cols/rows → session resize
    void sendKeyEvent(GhosttyKeyAction action, QKeyEvent *event);
    void checkSoftwareBackend();
    // item 逻辑坐标 → surface 设备像素（鼠标/滚轮事件的编码坐标系）
    qreal devicePixelRatio() const;
    QPointF devicePos(const QPointF &itemPos) const;
    QSizeF surfacePixelSize() const;
    // padding 折设备像素；grid* 系把 item 坐标平移进格原点坐标系（网格
    // 相对 item 边缘内缩 padding，鼠标/选区手势/滚轮编码都用格原点坐标）
    qreal paddingPx() const;
    QPointF gridDevicePos(const QPointF &itemPos) const;
    QSizeF gridSurfaceSize() const;
    QSizeF cellPixelSize() const;
    // item 逻辑坐标 → viewport 格坐标（越界钳到网格内）
    QPoint cellAt(const QPointF &itemPos) const;
    void restartCursorBlink(); // 击键重置闪烁相位（亮起并重新计时）

    GlyphAtlas m_atlas;
    TerminalSession *m_session = nullptr; // 子对象：析构由 QObject 层收尸
    QString m_title;
    // OSC 9;4 进度态镜像（progressChanged 时从 session 取，QML 直读）
    int m_progressState = 0;    // REMOVE
    int m_progressPercent = -1; // 未给百分比
    qreal m_fontSize = TerminalFont::kDefaultPixelSize; // 逻辑像素（#8：Paper 13px）
    qreal m_padding = kDefaultPadding; // 逻辑像素（渲染/折算时按 DPR 转设备像素）
    // 最近一次 applyFontMetrics 实际生效的 (DPR, 字号)：windowChanged /
    // screenChanged / ItemDevicePixelRatioHasChanged 可能重复触发，度量未变
    // 时不重置 atlas 缓存
    qreal m_appliedDpr = -1.0;
    qreal m_appliedFontSize = -1.0;
    int m_cols = 0;
    int m_rows = 0;
    bool m_softwareFallback = false;
    // 剪贴板快捷键的 press 归属（#11）：press 被快捷键路径吞掉时记下分类，
    // release 对称吞掉，避免半截 key-up 进编码器；非 macOS 的
    // Ctrl+Shift+C 无选区会回落普通编码（记 None），其 release 也照常投递
    ClipboardShortcut m_consumedShortcut = ClipboardShortcut::None;
    // start 前网格未就绪的挂起参数（QML Component.onCompleted 早于布局时）
    QString m_pendingShellPath;
    QString m_pendingCwd;
    bool m_startRequested = false;

    // ---- PR4b：IME / 光标闪烁 / 滚动累计 ----
    QString m_preeditText; // 组合中文本（overlay 渲染源，不进 vt）
    TerminalFrameData::Cursor m_lastCursor; // consumeFrame 从帧快照同步
    bool m_cursorBlinking = false; // vt 报的 blinking 模式（计时器开关）
    bool m_cursorBlinkOn = true;   // 当前相位（true = 亮半周期）
    QTimer *m_blinkTimer = nullptr; // 500ms 半周期翻转
    qreal m_scrollRemainder = 0.0;  // 滚轮角度余数（trackpad 细粒度累计成整行）

    // ---- resize trailing debounce（§4.6）----
    QTimer *m_resizeDebounce = nullptr; // 80ms trailing（停手才落 session resize）
    bool m_gridApplied = false; // 首次定版闸：true 前的 resize 立即生效（首帧尺寸不错）
};
