#pragma once

#include <QColor>
#include <QElapsedTimer>
#include <QSet>
#include <QTimer>
#include <QtQuick/QQuickItem>
#include <memory>

#include "GlyphAtlas.h"
#include "TerminalFont.h"
#include "TerminalRenderer.h"
// TerminalKeyEvent（mapKeyEvent 的返回类型）随本头可见；本头此前只前向声明
// TerminalSession，mapKeyEvent 提为纯函数后需要完整类型
#include "TerminalSession.h"
#include "ui/TerminalLinks.h"
#include "ui/TerminalRowCache.h"
#include "ui/TerminalUx.h"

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
//   * QQuickItem 子类（GUI 线程，QML_ELEMENT，ItemHasContents），几何变化
//     按字形度量折算 cols/rows → session.resize + setCellPixelSize；
//     网格相对 item 边缘内缩 padding（#6：底色满幅、文字内缩，边缘字符
//     易点选）——折算/建帧/输入映射/IME 矩形四处共用同一 padding。
//   * 帧节拍（两相，线程纪律）：凡是帧内容可能变了的入口（session.frameReady、
//     闪烁相位、resize、padding/字体度量/DPR 变化、滚动、选区、preedit）
//     一律 refresh() = polish()；updatePolish() 在 GUI 线程跑 rebuildFrame()
//     （读 vt 快照 → shaping/光栅化进 GlyphAtlas → consumeFrame 消脏/同步
//     光标态/启停闪烁计时器/updateInputMethod），产出不可变帧 m_frame +
//     atlas 快照，末尾 update()；updatePaintNode 只把 m_frame 交给
//     TerminalFrameNode。屏幕恒等于「最近一次快照的函数」，不带跨帧差分
//     状态（漏一次同步就永久粘住的那类缺陷从结构上不存在）。
//     真实窗口下 updatePaintNode 是渲染线程（Qt 文档契约）——建帧与
//     QTimer/updateInputMethod 绝不走那条路，Debug 构建有线程断言。
//   * 隐藏即不建帧：refresh() 在 !isVisible() 时直接返回（后台页签的终端
//     持续输出不付 shaping/光栅化，也不叫醒窗口），ItemVisibleHasChanged
//     回到可见时无条件补建一帧。
//   * 拥有 GlyphAtlas（GUI 线程光栅化）与 TerminalSession（子对象）；渲染
//     线程只在 updatePaintNode（GUI 阻塞期）读 m_frame 与 atlas 快照，
//     其余时刻绝不触碰。渲染走公共 Scene Graph API（自定义 QSGMaterial，
//     GuiPrivate 归零，§6.3）。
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
//     物理 ⌃V / ⌃C 不会被误当成剪贴板快捷键（#11）；⌘V 遇图片-only 剪贴板
//     没有文本可粘——改投一对物理 ⌃V（TUI 的图片粘贴触发键是 control+v）。
//   * IME（§6.4）：ItemAcceptsInputMethod + ImCursorRectangle 返回光标 cell
//     相对 item 的矩形（候选框跟随终端光标）；inputMethodEvent 的 commit 串
//     走键盘同路径，preedit（组合中文本）在光标处 overlay 渲染、不进 vt。
//   * 鼠标：全按键 press/motion/release → session.sendMouse（TUI 跟踪模式
//     编码；无跟踪时编码器零输出，事件只吞掉不传播）+ session 选区手势
//     （仅左键：拖拽/双击词/三击行）；滚轮优先 wheel 编码（跟踪模式；
//     垂直 4/5，水平 6/7），垂直无跟踪落本地滚回、水平无跟踪零动作。
//     焦点：有效焦点（active focus + 窗口活动）变化沿上报 mode 1004
//     （CSI I / CSI O，session.sendFocus 按终端模式门住）；隐藏即交还键盘
//     焦点——Qt 文档明言不可见 item 继续收键并保留焦点，切容器后键击不得
//     落进看不见的 shell，回场聚焦跟随仍由 shown → forceActiveFocus 承担。
//   * 光标闪烁：vt 报 blinking 时 QTimer 500ms 半周期翻转，相位经
//     frameOptions 进建帧；击键重置相位（用户在看即常亮）。
//   * software 后备：自定义 QSGMaterial 在 QT_QUICK_BACKEND=software 下
//     不可渲染（§6.3）——检测到即置 softwareFallback 标记并告警；占位 UI
//     在 TerminalSheet 叠显（session 照常跑，lifecycle 不依赖渲染）。
class TerminalItem : public QQuickItem {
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
    Q_PROPERTY(QString ownerKey READ ownerKey WRITE setOwnerKey NOTIFY ownerKeyChanged)
    Q_PROPERTY(bool findOpen READ findOpen NOTIFY findOpenChanged)
    Q_PROPERTY(QString findQuery READ findQuery NOTIFY findQueryChanged)
    Q_PROPERTY(QString findCount READ findCount NOTIFY findCountChanged)
    Q_PROPERTY(bool findHasMatches READ findHasMatches NOTIFY findCountChanged)
    Q_PROPERTY(bool pasteDialogOpen READ pasteDialogOpen NOTIFY pasteDialogChanged)
    Q_PROPERTY(QString pastePreviewTitle READ pastePreviewTitle NOTIFY pasteDialogChanged)
    Q_PROPERTY(QString pastePreviewText READ pastePreviewText NOTIFY pasteDialogChanged)
    Q_PROPERTY(bool osc8DialogOpen READ osc8DialogOpen NOTIFY osc8DialogChanged)
    Q_PROPERTY(QString osc8Visible READ osc8Visible NOTIFY osc8DialogChanged)
    Q_PROPERTY(QString osc8Url READ osc8Url NOTIFY osc8DialogChanged)
    Q_PROPERTY(QString osc8Host READ osc8Host NOTIFY osc8DialogChanged)
    Q_PROPERTY(double scrollbarTotal READ scrollbarTotal NOTIFY scrollbarChanged)
    Q_PROPERTY(double scrollbarOffset READ scrollbarOffset NOTIFY scrollbarChanged)
    Q_PROPERTY(double scrollbarLen READ scrollbarLen NOTIFY scrollbarChanged)
    Q_PROPERTY(bool scrollbarAtBottom READ scrollbarAtBottom NOTIFY scrollbarChanged)
    Q_PROPERTY(bool darkTheme READ darkTheme NOTIFY themeChanged)
    Q_PROPERTY(bool contextMenuCanCopy READ contextMenuCanCopy NOTIFY contextMenuChanged)

public:
    explicit TerminalItem(QQuickItem *parent = nullptr);
    ~TerminalItem() override;

    // ---- 渲染器协作 ----
    TerminalSession *session() const { return m_session; }
    GlyphAtlas *glyphAtlas() { return &m_atlas; }
    // 帧内容可能变了：请求在 GUI 线程（updatePolish）重建一帧。幂等可合并
    // ——同一帧内的多次请求只建一次；隐藏期间不建帧，重新可见时补建。
    // session.frameReady 等所有帧内容入口都走这里，不直接 update()
    //（单独 update() 只会让渲染线程再贴一遍旧帧）
    void refresh();
    // 最近一帧（rebuildFrame 产出；updatePaintNode 消费的同一份）。
    // GUI 线程只读访问（测试断言帧内容用；渲染线程只在 GUI 阻塞期读）
    const TerminalFrameData &frame() const { return m_frame; }
    // 完整一帧画完：消脏 + 用帧回传同步光标状态（ImCursorRectangle 定位、
    // 闪烁计时跟随 vt 的 blinking 模式）
    void consumeFrame(const TerminalFrameData &frame);
    // 建帧附加状态：preedit overlay + 闪烁相位（GUI 线程建帧时取）
    TerminalFrameOptions frameOptions() const;
    // 光标闪烁相位（blinking 光标「亮半周期」为 true）
    bool cursorBlinkOn() const { return m_cursorBlinkOn; }
    // 测试缝：缩短闲置常亮阈值，覆盖「隐藏跨闲置阈值回场」时序（0 恢复默认）
    void setCursorBlinkIdleMsForTest(uint64_t idleMs);
    // 测试缝：直接钉住闪烁相位（停表）——像素回归驱动 overlay 0↔N 几何往返
    void setCursorBlinkPhaseForTest(bool on);

    // GUI 线程建帧剖析 + 帧时间预算（report-only / 诊断；见 docs/terminal-perf.md）。
    // totalNs 是 rebuildFrame 墙钟；atlasRasterNs/atlasMisses 来自 GlyphAtlas
    // 冷字形 shaping+光栅化；rowCacheRebuilds 是本帧重建行数。
    struct FrameProfile {
        qint64 totalNs = 0;
        qint64 snapshotNs = 0;
        qint64 buildNs = 0;
        qint64 atlasRasterNs = 0;
        quint64 atlasMisses = 0;
        quint64 rowCacheRebuilds = 0;
        qint64 budgetNs = 0;
        bool overBudget = false;
        bool atlasFullSnapshot = false;  // 本帧是否整幅下发 atlas 纹理
        quint64 atlasPatchCount = 0;     // 本帧增量补丁数量（0 = 无 atlas 变更）
        quint64 frames = 0;
        quint64 overBudgetFrames = 0;
    };
    static constexpr qint64 kFrameBudgetNs = 4'000'000;  // 4ms / GUI 建帧
    FrameProfile frameProfile() const { return m_frameProfile; }

    // 起 shell（启动防线）：网格达下限（kStartupMinCols×kStartupMinRows）才
    // 真正 spawn——全屏 TUI 在极小网格 spawn 会错初始化。item 尚无几何时
    // 折算出的网格是占位的 1×1，请求挂起等布局送来真实网格；达下限立即起
    //（正常路径无附加延迟）。几何已到但网格不足下限（极小分栏、布局动画
    // 中）：网格稳定 kStartupSettleMs 后按当前网格起；几何迟迟不到：
    // kStartupFallbackMs 到点按当前网格强起，页签不永远停在「启动中」。
    // 挂起期间重复调用只更新参数（计时以首个请求起算）；session 起跑后
    // 的调用忽略（一实例一起）
    Q_INVOKABLE void start(const QString &shellPath, const QString &cwd = {});

    // 启动防线的三个常量：测试与文档引用同一份（阈值不各写一遍）
    static constexpr int kStartupMinCols = 20;
    static constexpr int kStartupMinRows = 6;
    static constexpr int kStartupSettleMs = 150;
    static constexpr int kStartupFallbackMs = 2000;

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

    // ---- 交互叠加层 / 长尾（QML 消费）----
    Q_INVOKABLE void openFind();
    Q_INVOKABLE void closeFind();
    Q_INVOKABLE void setFindQuery(const QString &query);
    Q_INVOKABLE void findStep(bool older);
    Q_INVOKABLE void confirmPaste();
    Q_INVOKABLE void cancelPaste();
    Q_INVOKABLE void confirmOsc8();
    Q_INVOKABLE void cancelOsc8();
    Q_INVOKABLE void scrollToRow(int row);
    // 宿主外链策略钩子：QML 在 webLinkActivated 里决定内置浏览器/外部打开后
    // 兜底调用（QDesktopServices；校验 scheme/凭据，本函数可重复调用）
    Q_INVOKABLE void openWebLinkExternally(const QString &url);
    // QML 右键菜单（StyledMenu）动作入口：id 与 TerminalUx::buildContextMenu
    // 的 id 一致（copy/paste/select-all/find/clear）。菜单实体在 TerminalSheet.qml，
    // QML 菜单只负责弹出/条目呈现，全部动作语义留 C++（单一实现）。
    Q_INVOKABLE void invokeContextMenuAction(const QString &actionId);
    Q_INVOKABLE void applyHostTheme(bool dark, const QColor &fg, const QColor &bg,
                                    const QColor &cursor, const QColor &accent,
                                    const QColor &success, const QColor &danger);
    QString ownerKey() const { return m_ownerKey; }
    void setOwnerKey(const QString &key);
    bool findOpen() const { return m_findOpen; }
    QString findQuery() const { return m_findQuery; }
    QString findCount() const { return m_findCount; }
    bool findHasMatches() const { return m_findHasMatches; }
    bool pasteDialogOpen() const { return m_pasteDialogOpen; }
    QString pastePreviewTitle() const { return m_pastePreviewTitle; }
    QString pastePreviewText() const { return m_pastePreviewText; }
    bool osc8DialogOpen() const { return m_osc8DialogOpen; }
    QString osc8Visible() const { return m_osc8Visible; }
    QString osc8Url() const { return m_osc8Url; }
    QString osc8Host() const { return m_osc8Host; }
    double scrollbarTotal() const { return m_scrollTotal; }
    double scrollbarOffset() const { return m_scrollOffset; }
    double scrollbarLen() const { return m_scrollLen; }
    bool scrollbarAtBottom() const { return m_scrollAtBottom; }
    bool darkTheme() const { return m_darkTheme; }
    bool contextMenuCanCopy() const { return m_contextMenuCanCopy; }

    // IME 查询（QQuickItem 声明为 protected virtual，此处提为 public——
    // QQuickTextInput 同款先例；headless 测试直调断言 ImCursorRectangle）
    QVariant inputMethodQuery(Qt::InputMethodQuery query) const override;
    // IME 事件入口同上提为 public：headless 像素测试模拟 preedit 事件直调
    void inputMethodEvent(QInputMethodEvent *event) override;

    // ---- 属性 ----
    static constexpr qreal kDefaultPadding = 7.0;  // 逻辑像素（见 Q_PROPERTY 注）
    int cols() const { return m_cols; }
    int rows() const { return m_rows; }
    int cellWidth() const { return m_atlas.cellWidth(); }
    int cellHeight() const { return m_atlas.cellHeight(); }
    qreal fontSize() const { return m_fontSize; }
    void setFontSize(qreal logicalPixelSize);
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

    // Qt 键事件 → 编码事件（纯函数，headless 测试直接断言）：keypad 分流
    // （KeypadModifier → NUMPAD_* 物理键位）、修饰映射、文本消费判定
    // （AltGr/Option 产文本时置 consumedMods）全部集中在这里，事件处理器
    // 只投递。preeditActive：IME 组合期间到达的事件打 composing 标（守卫
    // 的数据面）。release 事件不带布局文本（与 sendKeyEvent 旧约定一致）
    static TerminalSession::TerminalKeyEvent mapKeyEvent(GhosttyKeyAction action,
                                                         const QKeyEvent &event,
                                                         bool preeditActive = false);

    // Qt 鼠标按钮 → 编码器按钮（mouse/event.h 语义：FOUR/FIVE 已被垂直
    // 滚轮占用，侧键 back/forward 落 EIGHT/NINE；纯函数，headless 测试
    // 直接断言）
    static GhosttyMouseButton mapMouseButton(Qt::MouseButton button);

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
    // failed 是 spawn 失败的唯一告知面（壳路径不存在等，started 永远不来）
    // ——没有它失败页签的占位停在「启动中」，QML 落 startError 文案；
    // bell/通知（§4.7 parity，payload 卫生已在 TerminalSession 做）由
    // TerminalSheet 落页签脉冲与品牌 tray 气泡
    void started();
    void exited(int code);
    void failed(const QString &reason);
    void bellReceived();
    void notificationReceived(const QString &title, const QString &body);
    void findOpenChanged();
    void findQueryChanged();
    void findCountChanged();
    void pasteDialogChanged();
    void osc8DialogChanged();
    void scrollbarChanged();
    void themeChanged();
    void ownerKeyChanged();
    void contextMenuChanged();
    // 右键菜单请求（item 局部逻辑坐标）：QML 侧 StyledMenu.popup(term, x, y)
    void contextMenuRequested(qreal x, qreal y);
    // 网页链接激活（shift 保留 Shift+点击语义）：QML 宿主策略在这里接管
    // （当前默认外部浏览器，可切 ShellStore.openBrowserWithUrl 内置浏览器）
    void webLinkActivated(const QString &url, bool shift);

protected:
    // polish 相位（GUI 线程，先于 sync）：建帧 + 末尾 update()。帧内容入口
    // 一律 refresh() → polish()，这里才碰 vt 快照/atlas/计时器/IME
    void updatePolish() override;
    // 渲染帧入口（渲染线程、GUI 阻塞期）：只把 m_frame 交给 TerminalFrameNode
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
    void syncGridSize();  // 几何 × 字形度量 → cols/rows → session resize
    // start 请求的落点（网格达下限 / 兜底到点共用）：防重复 + 停兜底表 +
    // session.start（网格用当前 cols/rows，兜底路径允许小于下限）
    void startPendingSession();
    // 建帧（只许 updatePolish 在 GUI 线程调）：读 vt 快照 → shaping/光栅化
    // → consumeFrame → 帧与 atlas 快照入库。session 未就绪时保留上一帧
    void rebuildFrame();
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
    // 击键重置闪烁相位（亮起并重新计时）
    void restartCursorBlink();
    // 闪烁节拍器启停收敛：只在「vt 要求闪烁 + item 可见」时跑（隐藏期不
    // 建帧，相位无需推进）。blinking 模式或可见性变化沿各调一次
    void syncBlinkTimer();
    // 有效焦点变化沿（mode 1004 上报）：item 持 active focus 且窗口活动。
    // activeFocusChanged 与窗口 activeChanged 两路都汇到这里，变化才发
    // session.sendFocus
    void updateFocusReporting();
    void pasteFromClipboard();
    void resetView();
    void updateHover(const QPointF &itemPos, Qt::KeyboardModifiers mods);
    void clearHover();
    bool followLinkAt(const QPoint &cell, Qt::KeyboardModifiers mods);
    void openLinkTarget(const LinkTarget &target, bool shift);
    void openWebLink(const QString &url, bool shift);
    void openLocalLink(const QString &href);
    void showContextMenu(const QPointF &itemPos);
    void updateOverlayState(const TerminalSnapshot *snap);
    QPoint viewportCellForEdge(int dir) const;

    GlyphAtlas m_atlas;
    TerminalSession *m_session = nullptr;  // 子对象：析构由 QObject 层收尸
    QString m_title;
    // OSC 9;4 进度态镜像（progressChanged 时从 session 取，QML 直读）
    int m_progressState = 0;                             // REMOVE
    int m_progressPercent = -1;                          // 未给百分比
    qreal m_fontSize = TerminalFont::kDefaultPixelSize;  // 逻辑像素（#8：Paper 13px）
    qreal m_padding = kDefaultPadding;                   // 逻辑像素（渲染/折算时按 DPR 转设备像素）
    // 最近一次 applyFontMetrics 实际生效的 (DPR, 字号)：windowChanged /
    // screenChanged / ItemDevicePixelRatioHasChanged 可能重复触发，度量未变
    // 时不重置 atlas 缓存
    qreal m_appliedDpr = -1.0;
    qreal m_appliedFontSize = -1.0;
    int m_cols = 0;
    int m_rows = 0;
    // 视口几何 × 字形度量折算出的网格尺寸：只用于判断是否要把新尺寸下发给
    // session，不能拿 m_cols/m_rows 去重——后者会跟随权威快照回写（含程序化
    // CSI 8t resize / 其他 controller），拿它去重会在视口拖回快照尺寸时漏发，
    // 让先前的 pending 尺寸迟到生效，造成 PTY 宽与视口不一致。
    int m_viewportCols = 0;
    int m_viewportRows = 0;
    bool m_softwareFallback = false;
    // 剪贴板快捷键的 press 归属（#11）：press 被快捷键路径吞掉时记下分类，
    // release 对称吞掉，避免半截 key-up 进编码器；非 macOS 的
    // Ctrl+Shift+C 无选区会回落普通编码（记 None），其 release 也照常投递
    ClipboardShortcut m_consumedShortcut = ClipboardShortcut::None;
    // 已上报的有效焦点（mode 1004，sendFocus 的去重面）。-1 = 尚未上报过
    //（首次不落盘的 false 也照报，让程序拿到确定的初始态）；窗口失活时
    // Qt 保留 activeFocus，必须连窗口 isActive 一并判定（后台窗口里的
    // 终端 sheet 不得抢报 CSI I）
    int m_reportedFocus = -1;
    // start 前网格未就绪的挂起参数（QML Component.onCompleted 早于布局时）
    QString m_pendingShellPath;
    QString m_pendingCwd;
    bool m_startRequested = false;
    // 启动防线的两只单发计时器（到点都走 startPendingSession）：
    // m_startSettle——几何已到但网格不足下限，网格稳定 kStartupSettleMs 就
    // 按当前（小）网格起，极小分栏不必白等兜底期；网格/几何一变即重计。
    // m_startFallback——请求挂起的硬上限 kStartupFallbackMs，几何迟迟不
    // 到也按当前网格强起
    QTimer *m_startSettle = nullptr;
    QTimer *m_startFallback = nullptr;
    // 请求已交给 session（含异步环境探针在途）：后续 start() 不再接新参
    //（session 契约一实例一起，重启由上层新建实例）
    bool m_sessionStartSent = false;

    // ---- 帧管线（GUI 线程产出，渲染线程只在 updatePaintNode 读）----
    std::shared_ptr<const TerminalSnapshot> m_snap;  // 最近读取的 view session 快照
    uint64_t m_snapGen = 0;
    int m_preeditCursor = 0;
    TerminalFrameData m_frame;                   // 最近一帧（rebuildFrame 产出）
    TerminalRowCache m_rowCache;                 // 4 级行缓存（GUI 线程，rebuildFrame 消费）
    QImage m_atlasImage;                         // 整幅 atlas 快照（首帧/重置/扩容时非空）
    QVector<TerminalAtlasPatch> m_atlasPatches;  // 增量脏子图（其余帧）
    quint64 m_atlasVersion = 0;                  // m_atlasImage/m_atlasPatches 的 atlas 代数
    quint64 m_atlasCapturedVersion = 0;          // 上次向渲染侧捕获的 atlas 版本
    quint64 m_atlasSentEpoch = 0;                // 上次整幅下发时的 atlas epoch
    QSize m_atlasSentSize;                       // 上次整幅下发时的 atlas 尺寸
    bool m_atlasSentOnce = false;                // 是否已下发过整幅纹理
    qreal m_frameDpr = 1.0;                      // 建帧当刻的 DPR（渲染线程只读它，不查窗口）
    FrameProfile m_frameProfile;

    // ---- PR4b：IME / 光标闪烁 / 滚动累计 ----
    QString m_preeditText;                    // 组合中文本（overlay 渲染源，不进 vt）
    TerminalFrameData::Cursor m_lastCursor;   // consumeFrame 从帧快照同步
    bool m_cursorBlinking = false;            // vt 报的 blinking 模式（计时器开关）
    bool m_cursorBlinkOn = true;              // 当前相位（true = 亮半周期）
    bool m_cursorBlinkPinnedForTest = false;  // 测试缝钉住相位：syncBlinkTimer 不再改写
    TerminalUx::CursorBlink m_cursorBlink;    // 相位锁定闪烁状态机（60s 闲置常亮）
    QTimer *m_blinkTimer = nullptr;           // 500ms 半周期翻转
    qreal m_scrollRemainder = 0.0;            // 滚轮角度余数（trackpad 细粒度累计成整行）

    // ---- UI 长尾/叠加层状态 ----
    QString m_ownerKey;
    QString m_startedIn;
    bool m_findOpen = false;
    QString m_findQuery;
    QString m_findCount;
    bool m_findHasMatches = false;
    bool m_pasteDialogOpen = false;
    QString m_pastePreviewTitle;
    QString m_pastePreviewText;
    QString m_pendingPasteText;
    bool m_osc8DialogOpen = false;
    bool m_contextMenuCanCopy = false;
    QString m_osc8Visible;
    QString m_osc8Url;
    QString m_osc8Host;
    std::optional<LinkTarget> m_pendingOsc8Target;
    bool m_pendingOsc8Shift = false;
    double m_scrollTotal = 0;
    double m_scrollOffset = 0;
    double m_scrollLen = 0;
    bool m_scrollAtBottom = true;
    bool m_hostThemeApplied = false;
    bool m_darkTheme = true;
    TerminalLinks::HoverSpanCache m_hoverCache;
    int m_hoverCol = -1;
    int m_hoverRow = -1;
    bool m_hoverFollow = false;
    std::vector<LinkRun> m_hoverRuns;
    QTimer *m_edgeScrollTimer = nullptr;
    int m_edgeScrollDir = 0;
    bool m_leftSelecting = false;
    QPoint m_dragCell;
    bool m_pointerCursor = false;
    Qt::MouseButton m_pressedMouseButton = Qt::NoButton;
    QSet<int> m_consumedKeys;
};
