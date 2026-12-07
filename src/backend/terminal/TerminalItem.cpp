#include "TerminalItem.h"

#include "TerminalFont.h"
#include "TerminalRenderer.h"
#include "TerminalSession.h"

#include <QByteArray>
#include <QClipboard>
#include <QCoreApplication>
#include <QGuiApplication>
#include <QHoverEvent>
#include <QKeyEvent>
#include <QKeySequence>
#include <QMouseEvent>
#include <QQuickWindow>
#include <QWheelEvent>
#include <QWindow>
#include <QtWidgets/QApplication>

namespace {
#if defined(Q_OS_WIN)
constexpr char kFallbackShell[] = "cmd.exe";
#else
constexpr char kFallbackShell[] = "/bin/sh";
#endif

// 光标闪烁半周期（ms）。vt 只报「该不该闪」（blinking 位），节奏由渲染
// 侧自定：500ms 与主流终端一致（亮 500 灭 500）
constexpr int kCursorBlinkHalfMs = 500;

// resize trailing debounce 时长（§4.6 承诺的 ~80ms）：拖拽停手后 vt reflow
// 与 ConPTY 整屏重排才落一次
constexpr int kResizeDebounceMs = 80;

// 滚轮一档（angleDelta 120）对应的滚回行数，与 xterm 保守值一致
constexpr qreal kWheelLinesPerNotch = 3.0;
} // namespace

// ---- Qt::Key → 物理键位 + kitty 字面码点单表 ----
// GhosttyKey 是物理键位（W3C code 语义），unshiftedCodepoint 是 kitty CSI u
// 编码需要的无 shift 字面码点——两值必须同源（原先是两张手写表，漂移即静默
// 失效，review 收口并成一张按行维护）。键位按 US 布局主键位对齐（ghostty
// 同款语义）；表外回 UNIDENTIFIED / codepoint 0，平台文本兜底。修饰键行按
// 物理键位写（Key_Control=物理 ctrl / Key_Meta=物理 ⌘），macOS 的 ⌘/⌃ 位
// 交换在 mapKey 出口统一补偿（见函数内注释）
namespace {
struct QtKeyMapEntry
{
    Qt::Key qt;
    GhosttyKey key;
    uint32_t codepoint; // US 布局 unshifted 字面；0 = 功能键/修饰键/无字面
};

constexpr QtKeyMapEntry kQtKeyTable[] = {
    // 字母（unshifted = 小写字面）
    { Qt::Key_A, GHOSTTY_KEY_A, uint32_t('a') },
    { Qt::Key_B, GHOSTTY_KEY_B, uint32_t('b') },
    { Qt::Key_C, GHOSTTY_KEY_C, uint32_t('c') },
    { Qt::Key_D, GHOSTTY_KEY_D, uint32_t('d') },
    { Qt::Key_E, GHOSTTY_KEY_E, uint32_t('e') },
    { Qt::Key_F, GHOSTTY_KEY_F, uint32_t('f') },
    { Qt::Key_G, GHOSTTY_KEY_G, uint32_t('g') },
    { Qt::Key_H, GHOSTTY_KEY_H, uint32_t('h') },
    { Qt::Key_I, GHOSTTY_KEY_I, uint32_t('i') },
    { Qt::Key_J, GHOSTTY_KEY_J, uint32_t('j') },
    { Qt::Key_K, GHOSTTY_KEY_K, uint32_t('k') },
    { Qt::Key_L, GHOSTTY_KEY_L, uint32_t('l') },
    { Qt::Key_M, GHOSTTY_KEY_M, uint32_t('m') },
    { Qt::Key_N, GHOSTTY_KEY_N, uint32_t('n') },
    { Qt::Key_O, GHOSTTY_KEY_O, uint32_t('o') },
    { Qt::Key_P, GHOSTTY_KEY_P, uint32_t('p') },
    { Qt::Key_Q, GHOSTTY_KEY_Q, uint32_t('q') },
    { Qt::Key_R, GHOSTTY_KEY_R, uint32_t('r') },
    { Qt::Key_S, GHOSTTY_KEY_S, uint32_t('s') },
    { Qt::Key_T, GHOSTTY_KEY_T, uint32_t('t') },
    { Qt::Key_U, GHOSTTY_KEY_U, uint32_t('u') },
    { Qt::Key_V, GHOSTTY_KEY_V, uint32_t('v') },
    { Qt::Key_W, GHOSTTY_KEY_W, uint32_t('w') },
    { Qt::Key_X, GHOSTTY_KEY_X, uint32_t('x') },
    { Qt::Key_Y, GHOSTTY_KEY_Y, uint32_t('y') },
    { Qt::Key_Z, GHOSTTY_KEY_Z, uint32_t('z') },
    // 数字
    { Qt::Key_0, GHOSTTY_KEY_DIGIT_0, uint32_t('0') },
    { Qt::Key_1, GHOSTTY_KEY_DIGIT_1, uint32_t('1') },
    { Qt::Key_2, GHOSTTY_KEY_DIGIT_2, uint32_t('2') },
    { Qt::Key_3, GHOSTTY_KEY_DIGIT_3, uint32_t('3') },
    { Qt::Key_4, GHOSTTY_KEY_DIGIT_4, uint32_t('4') },
    { Qt::Key_5, GHOSTTY_KEY_DIGIT_5, uint32_t('5') },
    { Qt::Key_6, GHOSTTY_KEY_DIGIT_6, uint32_t('6') },
    { Qt::Key_7, GHOSTTY_KEY_DIGIT_7, uint32_t('7') },
    { Qt::Key_8, GHOSTTY_KEY_DIGIT_8, uint32_t('8') },
    { Qt::Key_9, GHOSTTY_KEY_DIGIT_9, uint32_t('9') },
    // 主区标点（US 布局 unshifted 字面）
    { Qt::Key_Minus, GHOSTTY_KEY_MINUS, uint32_t('-') },
    { Qt::Key_Equal, GHOSTTY_KEY_EQUAL, uint32_t('=') },
    { Qt::Key_BracketLeft, GHOSTTY_KEY_BRACKET_LEFT, uint32_t('[') },
    { Qt::Key_BracketRight, GHOSTTY_KEY_BRACKET_RIGHT, uint32_t(']') },
    { Qt::Key_Backslash, GHOSTTY_KEY_BACKSLASH, uint32_t('\\') },
    { Qt::Key_Semicolon, GHOSTTY_KEY_SEMICOLON, uint32_t(';') },
    { Qt::Key_Apostrophe, GHOSTTY_KEY_QUOTE, uint32_t('\'') },
    { Qt::Key_Comma, GHOSTTY_KEY_COMMA, uint32_t(',') },
    { Qt::Key_Period, GHOSTTY_KEY_PERIOD, uint32_t('.') },
    { Qt::Key_Slash, GHOSTTY_KEY_SLASH, uint32_t('/') },
    { Qt::Key_QuoteLeft, GHOSTTY_KEY_BACKQUOTE, uint32_t('`') },
    { Qt::Key_yen, GHOSTTY_KEY_INTL_YEN, 0xA5 },
    { Qt::Key_Space, GHOSTTY_KEY_SPACE, 0x20 },
    // 功能键（无字面）
    { Qt::Key_Tab, GHOSTTY_KEY_TAB, 0 },
    { Qt::Key_Backtab, GHOSTTY_KEY_TAB, 0 }, // shift+tab：逻辑键同 TAB，shift 由 mods 携带
    { Qt::Key_Enter, GHOSTTY_KEY_ENTER, 0 },
    { Qt::Key_Return, GHOSTTY_KEY_ENTER, 0 },
    { Qt::Key_Backspace, GHOSTTY_KEY_BACKSPACE, 0 },
    { Qt::Key_Escape, GHOSTTY_KEY_ESCAPE, 0 },
    { Qt::Key_Insert, GHOSTTY_KEY_INSERT, 0 },
    { Qt::Key_Delete, GHOSTTY_KEY_DELETE, 0 },
    { Qt::Key_Home, GHOSTTY_KEY_HOME, 0 },
    { Qt::Key_End, GHOSTTY_KEY_END, 0 },
    { Qt::Key_PageUp, GHOSTTY_KEY_PAGE_UP, 0 },
    { Qt::Key_PageDown, GHOSTTY_KEY_PAGE_DOWN, 0 },
    { Qt::Key_Left, GHOSTTY_KEY_ARROW_LEFT, 0 },
    { Qt::Key_Right, GHOSTTY_KEY_ARROW_RIGHT, 0 },
    { Qt::Key_Up, GHOSTTY_KEY_ARROW_UP, 0 },
    { Qt::Key_Down, GHOSTTY_KEY_ARROW_DOWN, 0 },
    { Qt::Key_F1, GHOSTTY_KEY_F1, 0 },
    { Qt::Key_F2, GHOSTTY_KEY_F2, 0 },
    { Qt::Key_F3, GHOSTTY_KEY_F3, 0 },
    { Qt::Key_F4, GHOSTTY_KEY_F4, 0 },
    { Qt::Key_F5, GHOSTTY_KEY_F5, 0 },
    { Qt::Key_F6, GHOSTTY_KEY_F6, 0 },
    { Qt::Key_F7, GHOSTTY_KEY_F7, 0 },
    { Qt::Key_F8, GHOSTTY_KEY_F8, 0 },
    { Qt::Key_F9, GHOSTTY_KEY_F9, 0 },
    { Qt::Key_F10, GHOSTTY_KEY_F10, 0 },
    { Qt::Key_F11, GHOSTTY_KEY_F11, 0 },
    { Qt::Key_F12, GHOSTTY_KEY_F12, 0 },
    { Qt::Key_Menu, GHOSTTY_KEY_CONTEXT_MENU, 0 },
    { Qt::Key_Help, GHOSTTY_KEY_HELP, 0 },
    { Qt::Key_CapsLock, GHOSTTY_KEY_CAPS_LOCK, 0 },
    { Qt::Key_NumLock, GHOSTTY_KEY_NUM_LOCK, 0 },
    // 修饰键（按物理键位写；macOS 交换在 mapKey 出口补偿）。小键盘数字/
    // 运算键在 Qt 里与主区同键（KeypadModifier 区分），一律走主区映射 +
    // 文本兜底；NUMPAD_* 物理键位要平台事件才有，v1 不追
    { Qt::Key_Shift, GHOSTTY_KEY_SHIFT_LEFT, 0 },
    { Qt::Key_Control, GHOSTTY_KEY_CONTROL_LEFT, 0 },
    { Qt::Key_Alt, GHOSTTY_KEY_ALT_LEFT, 0 },
    { Qt::Key_Meta, GHOSTTY_KEY_META_LEFT, 0 },
    { Qt::Key_Henkan, GHOSTTY_KEY_CONVERT, 0 },
    { Qt::Key_Muhenkan, GHOSTTY_KEY_NON_CONVERT, 0 },
};
} // namespace

GhosttyKey TerminalItem::mapKey(Qt::Key key)
{
    for (const auto &entry : kQtKeyTable) {
        if (entry.qt != key)
            continue;
#if defined(Q_OS_MACOS)
        // macOS（#11 同源平台事实，Qt 源 qnsview_keys.mm:221-236 实证）：修饰
        // 键本体 Key 与修饰位随同一交换——物理 ⌃ 报 Key_Meta、物理 ⌘ 报
        // Key_Control。出口统一换回物理键位，修饰键本体事件（kitty
        // report_all 模式会编码）才 key/mods 一致
        if (entry.key == GHOSTTY_KEY_CONTROL_LEFT)
            return GHOSTTY_KEY_META_LEFT;
        if (entry.key == GHOSTTY_KEY_META_LEFT)
            return GHOSTTY_KEY_CONTROL_LEFT;
#endif
        return entry.key;
    }
    return GHOSTTY_KEY_UNIDENTIFIED;
}

GhosttyMods TerminalItem::mapModifiers(Qt::KeyboardModifiers modifiers)
{
    GhosttyMods mods = 0;
    if (modifiers & Qt::ShiftModifier)
        mods |= GHOSTTY_MODS_SHIFT;
#if defined(Q_OS_MACOS)
    // macOS（#11 同源平台事实）：Qt 默认交换物理 ⌘/⌃——⌘ 报 ControlModifier、
    // ⌃ 报 MetaModifier。GhosttyMods 是物理键位语义，必须换回来：不补偿则
    // 物理 ⌃ 组合被编成 SUPER（上游 legacy 编码在 macOS 对 SUPER 零输出，
    // readline 全家 ⌃A/⌃E/⌃C/⌃D 静默失效），物理 ⌘ 组合反而被编成 CTRL
    // （⌘D 发 0x04 EOF / ⌘Z 发 0x1A 等 C0 误码伤 shell）
    if (modifiers & Qt::ControlModifier)
        mods |= GHOSTTY_MODS_SUPER;
    if (modifiers & Qt::MetaModifier)
        mods |= GHOSTTY_MODS_CTRL;
#else
    if (modifiers & Qt::ControlModifier)
        mods |= GHOSTTY_MODS_CTRL;
    if (modifiers & Qt::MetaModifier)
        mods |= GHOSTTY_MODS_SUPER;
#endif
    if (modifiers & Qt::AltModifier)
        mods |= GHOSTTY_MODS_ALT;
    return mods;
}

// ---- unshifted codepoint：与 mapKey 同一张单表（见 kQtKeyTable 注释）----
uint32_t TerminalItem::unshiftedCodepoint(Qt::Key key)
{
    for (const auto &entry : kQtKeyTable)
        if (entry.qt == key)
            return entry.codepoint;
    return 0;
}

// ---- item ----

TerminalItem::TerminalItem(QQuickItem *parent)
    : QQuickItem(parent)
{
    // 渲染入口：updatePaintNode 产出 TerminalFrameNode（§6.1）
    setFlag(ItemHasContents, true);
    // IME：候选框跟随 + preedit overlay（inputMethodQuery/Event，§6.4）
    setFlag(ItemAcceptsInputMethod, true);
    setFocusPolicy(Qt::FocusPolicy(int(Qt::ClickFocus) | int(Qt::TabFocus)));
    setActiveFocusOnTab(true);
    setAcceptedMouseButtons(Qt::LeftButton); // 左键：点击获焦 + 选区手势 + 鼠标编码
    // TUI any-event 跟踪（vim/htop 的无按键移动上报）；有按键拖拽走
    // mouseMoveEvent，按下期间 Quick 不投 hover，不会双发
    setAcceptHoverEvents(true);

    m_session = new TerminalSession(this);
    // sheet 终止契约与自检探针的透传通道（exited 是 done() 的前置）
    connect(m_session, &TerminalSession::started, this, &TerminalItem::started);
    connect(m_session, &TerminalSession::exited, this, &TerminalItem::exited);
    connect(m_session, &TerminalSession::titleChanged, this, [this](const QString &title) {
        if (m_title == title)
            return;
        m_title = title;
        emit titleChanged();
    });
    connect(m_session, &TerminalSession::frameReady, this, &QQuickItem::update);
    // 应用层能力接线（§4.7 parity，PR6）：bell/通知直通，进度镜像属性后转发
    connect(m_session, &TerminalSession::bellReceived,
            this, &TerminalItem::bellReceived);
    connect(m_session, &TerminalSession::notificationReceived,
            this, &TerminalItem::notificationReceived);
    connect(m_session, &TerminalSession::progressChanged, this, [this] {
        m_progressState = m_session->progressState();
        m_progressPercent = m_session->progressPercent();
        emit progressChanged();
    });

    m_blinkTimer = new QTimer(this);
    m_blinkTimer->setInterval(kCursorBlinkHalfMs);
    connect(m_blinkTimer, &QTimer::timeout, this, [this] {
        m_cursorBlinkOn = !m_cursorBlinkOn;
        update();
    });

    // resize trailing debounce（§4.6）：连续拖拽只在停手 80ms 后落一次
    // session resize（vt reflow + ConPTY 整屏重排是真实成本，见文档）。
    // 首次定版不进这里（syncGridSize 的 m_gridApplied 闸立即生效），本表
    // 只服务后续的连续变化
    m_resizeDebounce = new QTimer(this);
    m_resizeDebounce->setSingleShot(true);
    m_resizeDebounce->setInterval(kResizeDebounceMs);
    connect(m_resizeDebounce, &QTimer::timeout, this, [this] {
        if (!m_session)
            return;
        m_session->resize(m_cols, m_rows);
        update();
    });

    // DPR 感知：window 就位（含 effectiveDevicePixelRatio）后重配字形度量；
    // 跨屏/显示缩放变化另行经 window::screenChanged 与
    // ItemDevicePixelRatioHasChanged 兜住（#8）。software 后备检测挂在
    // sceneGraph 初始化之后（graphicsApi 此时才定型）
    connect(this, &QQuickItem::windowChanged, this, [this](QQuickWindow *window) {
        if (!window)
            return;
        applyFontMetrics();
        checkSoftwareBackend();
        // 跨屏 DPR 变化（#8）：Qt::UniqueConnection 不支持 lambda 槽，这里
        // 每次换 window 只对新 window 建一条连接（windowChanged 语义），
        // applyFontMetrics 自带「度量未变即返回」去重
        connect(window, &QWindow::screenChanged, this, [this] { applyFontMetrics(); });
        connect(window, &QQuickWindow::sceneGraphInitialized, this,
                &TerminalItem::checkSoftwareBackend, Qt::UniqueConnection);
    });

    applyFontMetrics();
    syncGridSize();
}

TerminalItem::~TerminalItem() = default;

void TerminalItem::consumeFrame(const TerminalFrameData &frame)
{
    m_session->markFrameConsumed();
    const int lastX = m_lastCursor.x;
    const int lastY = m_lastCursor.y;
    m_lastCursor = frame.cursor;
    // 闪烁模式跟随 vt（CSI ?12h / DECSCUSR blink 位）：开则起计时器并重置
    // 到亮半周期，关则常亮
    if (frame.cursor.blinking != m_cursorBlinking) {
        m_cursorBlinking = frame.cursor.blinking;
        m_cursorBlinkOn = true;
        if (m_cursorBlinking)
            m_blinkTimer->start();
        else
            m_blinkTimer->stop();
    }
    if (lastX != m_lastCursor.x || lastY != m_lastCursor.y)
        updateInputMethod(); // ImCursorRectangle 跟手（候选框重定位）
}

TerminalFrameOptions TerminalItem::frameOptions() const
{
    TerminalFrameOptions options;
    options.cursorBlinkOn = m_cursorBlinkOn;
    options.paddingPx = paddingPx(); // 建帧格原点 = item 左上角 + padding
    if (!m_preeditText.isEmpty()) {
        options.preedit.visible = true;
        // 锚定光标头格（光标停在宽字符尾格时块含头格，preedit 从块头起）
        options.preedit.cursorX =
            m_lastCursor.wideTail ? qMax(0, m_lastCursor.x - 1) : m_lastCursor.x;
        options.preedit.cursorY = m_lastCursor.y;
        options.preedit.text = m_preeditText;
    }
    return options;
}

void TerminalItem::setFontSize(qreal logicalPixelSize)
{
    if (logicalPixelSize <= 0 || qFuzzyCompare(logicalPixelSize, m_fontSize))
        return;
    m_fontSize = logicalPixelSize;
    emit fontSizeChanged();
    applyFontMetrics();
}

void TerminalItem::setPadding(qreal logicalPx)
{
    const qreal clamped = qMax(0.0, logicalPx);
    if (qFuzzyCompare(clamped, m_padding))
        return;
    m_padding = clamped;
    emit paddingChanged();
    syncGridSize(); // 可用网格区变了 → cols/rows 重折算
    update();
}

QSGNode *TerminalItem::updatePaintNode(QSGNode *oldNode, UpdatePaintNodeData *)
{
    auto *node = static_cast<TerminalFrameNode *>(oldNode);
    if (!node)
        node = new TerminalFrameNode;
    // 建帧（atlas 光栅化）与消脏都要求 GUI 线程私有窗口——updatePaintNode
    // 在 GUI 阻塞期执行，是唯一合法时机。帧为空（session 未就绪）时只画整幅背景
    TerminalFrameData frame;
    if (buildTerminalFrame(m_session->renderState(), &m_atlas, &frame, frameOptions()))
        consumeFrame(frame); // markFrameConsumed + 光标状态回传（ImCursorRectangle/闪烁）
    node->setFrame(frame, window(), &m_atlas, QSizeF(width(), height()));
    return node;
}

void TerminalItem::start(const QString &shellPath, const QString &cwd)
{
    m_pendingShellPath = shellPath;
    m_pendingCwd = cwd;
    m_startRequested = true;
    syncGridSize(); // 网格已就绪则立即起，否则挂起到首帧网格就位
}

void TerminalItem::terminate(int graceMs)
{
    if (m_session)
        m_session->terminate(graceMs);
}

qint64 TerminalItem::pid() const
{
    return m_session ? m_session->pid() : -1;
}

void TerminalItem::attentionBeep()
{
    // 系统提示音（bell 听觉半边，§4.7 parity）。QApplication::beep 依赖
    // Widgets 平台集成：headless 测试进程（纯 QGuiApplication/QCoreApplication）
    // 判空跳过，offscreen 平台无声——不给离屏自检埋响动
    if (qobject_cast<QApplication *>(QCoreApplication::instance()))
        QApplication::beep();
}

void TerminalItem::applyFontMetrics(qreal dprOverride)
{
    // 没有权威覆盖值时读窗口当前 DPR（windowChanged/screenChanged 路径）；
    // 读窗口而不读 devicePixelRatio()——后者返回的是「已生效 DPR」，会
    // 让屏幕 DPR 变化永远看不出差异
    const qreal windowDpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
    const qreal dpr = dprOverride > 0 ? dprOverride : (windowDpr > 0 ? windowDpr : 1.0);
    // windowChanged / screenChanged / ItemDevicePixelRatioHasChanged 会重叠
    // 触发：度量没变就不重置 atlas 缓存（configure 是全量清空）
    if (qFuzzyCompare(m_appliedDpr, dpr)
        && qFuzzyCompare(m_appliedFontSize, m_fontSize))
        return;
    m_appliedDpr = dpr;
    m_appliedFontSize = m_fontSize;

    // #8：内嵌 JetBrains Mono（family 回退 Menlo/monospace），字号逻辑像素；
    // 行高/基线全取 QFontMetrics，不猜 adjust-cell-height
    const QFont font = TerminalFont::create(m_fontSize);
    const int oldWidth = m_atlas.cellWidth();
    const int oldHeight = m_atlas.cellHeight();
    m_atlas.configure(font, dpr);
    if (oldWidth == m_atlas.cellWidth() && oldHeight == m_atlas.cellHeight())
        return;
    emit cellMetricsChanged();
    m_session->setCellPixelSize(m_atlas.cellWidth(), m_atlas.cellHeight());
    syncGridSize();
    update();
}

void TerminalItem::syncGridSize()
{
    if (m_atlas.cellWidth() <= 0 || m_atlas.cellHeight() <= 0)
        return;
    const qreal dpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
    // 可用网格区 = item 全区 − 两侧 padding（#6：文字内缩、底色满幅兜底）
    const qreal padPx = m_padding * dpr;
    const int cols = qMax(1, int((width() * dpr - 2 * padPx) / m_atlas.cellWidth()));
    const int rows = qMax(1, int((height() * dpr - 2 * padPx) / m_atlas.cellHeight()));
    if (cols != m_cols || rows != m_rows) {
        m_cols = cols;
        m_rows = rows;
        emit colsChanged();
        emit rowsChanged();
        m_session->setCellPixelSize(m_atlas.cellWidth(), m_atlas.cellHeight());
        if (!m_gridApplied) {
            // 首次定版立即生效（§4.6）：start/首帧必须按当前尺寸铸网格，
            // 不进 debounce——迟到 80ms 的首帧按旧值起、再重排一次是纯浪费
            m_gridApplied = true;
            m_session->resize(cols, rows);
            update();
        } else {
            // 后续变化一律 trailing debounce：连续拖拽每帧都落 vt reflow +
            // ConPTY 整屏重排是真实成本，停手 80ms 后落定一次（期间渲染器
            // 用旧格子数 + 新像素尺寸 letterbox/裁剪，不空等）
            m_resizeDebounce->start();
        }
    }
    if (m_startRequested && m_cols > 0 && m_rows > 0) {
        m_startRequested = false;
        const QByteArray shellEnv = qgetenv("SHELL");
        const QString shell = m_pendingShellPath.isEmpty()
            ? (shellEnv.isEmpty() ? QLatin1String(kFallbackShell)
                                  : QString::fromLocal8Bit(shellEnv))
            : m_pendingShellPath;
        m_session->start(shell, m_pendingCwd, {}, m_cols, m_rows);
    }
}

void TerminalItem::geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry)
{
    QQuickItem::geometryChange(newGeometry, oldGeometry);
    if (newGeometry.size() != oldGeometry.size())
        syncGridSize();
}

void TerminalItem::itemChange(ItemChange change, const ItemChangeData &value)
{
    QQuickItem::itemChange(change, value);
    // #8：窗口跨屏或系统显示缩放变化时 Qt 先更新 item 的 DPR 再发本变更；
    // 重配字形度量（像素字号 × 新 DPR、格子列行随度量重折算）。DPR 用
    // ItemChangeData::realValue（Qt 报告的权威值），不赌窗口属性已刷新
    if (change == ItemDevicePixelRatioHasChanged)
        applyFontMetrics(value.realValue);
}

void TerminalItem::checkSoftwareBackend()
{
    if (!window())
        return;
    // 自定义 QSGMaterial 在 software 后备下不可渲染（§6.3）：标记 + 告警，占位在
    // TerminalSheet 叠显（session 照常跑）。权威查询是 rendererInterface——
    // QQuickWindow::graphicsApi() 是静态预判，文档明言「不把 scene graph
    // 后端算进去」：QT_QUICK_BACKEND=software 下它仍报 Metal，靠它检测会把
    // software 后备误判成可用（PR5 自检实锤；SG 未初始化时 rendererInterface
    // 报 Unknown，初检保守落 false，sceneGraphInitialized 回调重判）
    const bool software = window()->rendererInterface()->graphicsApi()
        == QSGRendererInterface::GraphicsApi::Software;
    if (software)
        qWarning() << "TerminalItem: software 渲染后备，集成终端无法渲染（占位叠显）";
    if (software == m_softwareFallback)
        return;
    m_softwareFallback = software;
    emit softwareFallbackChanged();
}

// ---- 几何折算（item 逻辑坐标 ↔ surface 设备像素 ↔ 格子）----

qreal TerminalItem::devicePixelRatio() const
{
    // 已生效 DPR 优先（atlas/渲染目标/网格全部按它折算，鼠标/IME 映射
    // 必须同一坐标系）；尚未配置时退回窗口 DPR
    if (m_appliedDpr > 0)
        return m_appliedDpr;
    const qreal dpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
    return dpr > 0.0 ? dpr : 1.0;
}

QPointF TerminalItem::devicePos(const QPointF &itemPos) const
{
    const qreal dpr = devicePixelRatio();
    return QPointF(itemPos.x() * dpr, itemPos.y() * dpr);
}

QSizeF TerminalItem::surfacePixelSize() const
{
    const qreal dpr = devicePixelRatio();
    return QSizeF(width() * dpr, height() * dpr);
}

qreal TerminalItem::paddingPx() const
{
    return m_padding * devicePixelRatio();
}

QPointF TerminalItem::gridDevicePos(const QPointF &itemPos) const
{
    // item 设备像素 → 格原点坐标系（减 padding；padding 区落负值，消费侧
    // cellAt 钳回网格内）
    const qreal pad = paddingPx();
    return devicePos(itemPos) - QPointF(pad, pad);
}

QSizeF TerminalItem::gridSurfaceSize() const
{
    // 格原点坐标系的视口尺寸（encoder/gesture 的坐标语义是「原点即格子
    // 原点」，见 TerminalSession::encodeMouse 注释）
    const qreal pad = paddingPx();
    const QSizeF surface = surfacePixelSize();
    return QSizeF(qMax<qreal>(0.0, surface.width() - 2 * pad),
                  qMax<qreal>(0.0, surface.height() - 2 * pad));
}

QSizeF TerminalItem::cellPixelSize() const
{
    return QSizeF(m_atlas.cellWidth(), m_atlas.cellHeight());
}

QPoint TerminalItem::cellAt(const QPointF &itemPos) const
{
    const QSizeF cell = cellPixelSize();
    if (cell.width() <= 0 || cell.height() <= 0)
        return QPoint(0, 0);
    const QPointF p = gridDevicePos(itemPos);
    return QPoint(qBound(0, int(p.x() / cell.width()), qMax(0, m_cols - 1)),
                  qBound(0, int(p.y() / cell.height()), qMax(0, m_rows - 1)));
}

void TerminalItem::restartCursorBlink()
{
    if (!m_cursorBlinking)
        return;
    // 击键即「用户在看」：亮起并重新计时（半周期从现在起算）
    m_cursorBlinkOn = true;
    m_blinkTimer->start();
}

// ---- 键盘 ----

namespace {
bool isModifierKey(Qt::Key key)
{
    switch (key) {
    case Qt::Key_Shift:
    case Qt::Key_Control:
    case Qt::Key_Alt:
    case Qt::Key_Meta:
    case Qt::Key_AltGr:
    case Qt::Key_CapsLock:
    case Qt::Key_NumLock:
        return true;
    default:
        return false;
    }
}
} // namespace

TerminalItem::ClipboardShortcut TerminalItem::matchClipboardShortcut(const QKeyEvent &event)
{
#if defined(Q_OS_MACOS)
    // macOS（#11 根因）：Qt 默认交换物理 Ctrl/Cmd——物理 ⌘ 报
    // Qt::ControlModifier、物理 ⌃ 报 Qt::MetaModifier。按 MetaModifier 猜
    // ⌘ 会把 ⌘V 漏进普通编码（shell 回显 ^V）、把 ⌘C 编码成 Ctrl+C（有选区
    // 时实际发 SIGINT）。QKeySequence 标准键封装了这层平台映射：⌘C/⌘V/⌘A
    // 命中，物理 ⌃V/⌃C 不命中（⌃C 继续走普通编码送 SIGINT）。
    // 键名一并钉住：Qt 的 macOS 主题还给 Paste 挂了 Meta+Y 等别名，终端
    // 只接管「复制/粘贴/全选」三键本身
    if (event.key() == Qt::Key_C && event.matches(QKeySequence::Copy))
        return ClipboardShortcut::Copy;
    if (event.key() == Qt::Key_V && event.matches(QKeySequence::Paste))
        return ClipboardShortcut::Paste;
    if (event.key() == Qt::Key_A && event.matches(QKeySequence::SelectAll))
        return ClipboardShortcut::SelectAll;
#else
    // 非 macOS：Ctrl+C 是 SIGINT 不能吞，剪贴板走 Ctrl+Shift+C/V（显式
    // 匹配，避免 QKeySequence::Copy 在 X11/Wayland 上落到 Ctrl+C）
    const Qt::KeyboardModifiers mods = event.modifiers();
    const Qt::KeyboardModifiers ctrlShift =
        Qt::ControlModifier | Qt::ShiftModifier;
    if (mods == ctrlShift) {
        if (event.key() == Qt::Key_C)
            return ClipboardShortcut::Copy;
        if (event.key() == Qt::Key_V)
            return ClipboardShortcut::Paste;
    }
#endif
    // Shift+Insert：粘贴别名（三平台终端惯例；macOS 上 QKeySequence::Paste
    // 不含该绑定，需要显式兜住）
    if (event.key() == Qt::Key_Insert && event.modifiers() == Qt::ShiftModifier)
        return ClipboardShortcut::Paste;
    return ClipboardShortcut::None;
}

void TerminalItem::keyPressEvent(QKeyEvent *event)
{
    // 剪贴板快捷路径（#11）：macOS ⌘C/⌘V/⌘A，其余平台 Ctrl+Shift+C/V +
    // Shift+Insert。复制只在有选区时接管；macOS ⌘C 无选区按约定回落
    // Ctrl+C（SIGINT）；非 macOS 的 Ctrl+Shift+C 无选区是合法终端输入
    const ClipboardShortcut shortcut = matchClipboardShortcut(*event);
    switch (shortcut) {
    case ClipboardShortcut::Copy:
        if (m_session->hasSelection()) {
            // 有选区：复制选区文本（复制后选区保留，主流终端语义）
            QGuiApplication::clipboard()->setText(m_session->selectionText());
            restartCursorBlink();
            m_consumedShortcut = shortcut;
            event->accept();
            return;
        }
#if defined(Q_OS_MACOS)
        // ⌘C 无选区：发 Ctrl+C（SIGINT），不把 super+c 传给程序（主流
        // macOS 终端同款）。codepoint 一并带上：kitty 协议开启的 TUI
        // （helix/fish 等）里 ⌃C 按 CSI 99;5u 编码，缺 cp 即零输出静默
        m_session->sendKey(GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_C,
                           GHOSTTY_MODS_CTRL, {}, unshiftedCodepoint(Qt::Key_C));
        restartCursorBlink();
        m_consumedShortcut = shortcut;
        event->accept();
        return;
#else
        // 非 macOS：Ctrl+Shift+C 无选区不接管，回落普通编码
        break;
#endif
    case ClipboardShortcut::Paste: {
        const QString clipboard = QGuiApplication::clipboard()->text();
        if (!clipboard.isEmpty())
            m_session->pasteText(clipboard);
        restartCursorBlink();
        m_consumedShortcut = shortcut;
        event->accept();
        return;
    }
    case ClipboardShortcut::SelectAll:
        m_session->selectAll();
        restartCursorBlink();
        m_consumedShortcut = shortcut;
        event->accept();
        return;
    case ClipboardShortcut::None:
        break;
    }

    m_consumedShortcut = ClipboardShortcut::None;
    // 普通击键清选区（主流终端语义）；纯修饰键不清——组合键里的修饰键
    // 按下不该把刚选好的内容擦掉
    if (!isModifierKey(static_cast<Qt::Key>(event->key())))
        m_session->clearSelection();
    restartCursorBlink();
    sendKeyEvent(event->isAutoRepeat() ? GHOSTTY_KEY_ACTION_REPEAT : GHOSTTY_KEY_ACTION_PRESS,
                 event);
    event->accept();
}

void TerminalItem::keyReleaseEvent(QKeyEvent *event)
{
    // 快捷键 release 与 press 对称吞掉（#11）：press 被剪贴板路径吃掉的键
    // 不能再把 release 半截送进编码器（TUI 会看到按下/抬起不配对）。只在
    // 「本次 press 确实被吞」时拦截——非 macOS 的 Ctrl+Shift+C 无选区走了
    // 普通编码，它的 release 也必须照常投递
    const ClipboardShortcut shortcut = matchClipboardShortcut(*event);
    if (shortcut != ClipboardShortcut::None && shortcut == m_consumedShortcut) {
        m_consumedShortcut = ClipboardShortcut::None;
        event->accept();
        return;
    }
    m_consumedShortcut = ClipboardShortcut::None;
    sendKeyEvent(GHOSTTY_KEY_ACTION_RELEASE, event);
    event->accept();
}

void TerminalItem::sendKeyEvent(GhosttyKeyAction action, QKeyEvent *event)
{
    if (!m_session)
        return;
    const Qt::Key qtKey = static_cast<Qt::Key>(event->key());
    const GhosttyKey key = mapKey(qtKey);
    const GhosttyMods mods = mapModifiers(event->modifiers());
    // 布局文本只在 press/repeat 带（release 走逻辑键推导）；无键位又无文本
    // 的事件（纯布局热键等）不投递。unshifted codepoint 两侧都带：kitty
    // report_events 模式下 release 也按 CSI u 编码，同样需要字面值
    const QByteArray utf8 = action == GHOSTTY_KEY_ACTION_RELEASE
        ? QByteArray()
        : event->text().toUtf8();
    if (key == GHOSTTY_KEY_UNIDENTIFIED && utf8.isEmpty())
        return;
    m_session->sendKey(action, key, mods, utf8, unshiftedCodepoint(qtKey));
}

// ---- 鼠标 / 滚轮（sendMouse 编码 + 选区手势，PR4b）----

void TerminalItem::mousePressEvent(QMouseEvent *event)
{
    if (event->button() != Qt::LeftButton) {
        event->accept();
        return;
    }
    forceActiveFocus(); // 左键点击获焦（焦点策略语义的显式兜底）
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const QPoint cell = cellAt(pos);
    // TUI 跟踪模式编码（跟踪关闭时编码器零输出，静默无害）；坐标一律
    // 格原点系（减 padding）
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, GHOSTTY_MOUSE_BUTTON_LEFT,
                         mapModifiers(event->modifiers()), device,
                         gridSurfaceSize(), cellPixelSize());
    // 选区手势：press 建锚点（同一位置连击由手势识别为双击词/三击行）
    m_session->selectionPress(cell.x(), cell.y(), qint64(event->timestamp()), device);
    event->accept();
}

void TerminalItem::mouseReleaseEvent(QMouseEvent *event)
{
    if (event->button() != Qt::LeftButton) {
        event->accept();
        return;
    }
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const QPoint cell = cellAt(pos);
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, GHOSTTY_MOUSE_BUTTON_LEFT,
                         mapModifiers(event->modifiers()), device,
                         gridSurfaceSize(), cellPixelSize());
    m_session->selectionRelease(cell.x(), cell.y());
    event->accept();
}

void TerminalItem::mouseMoveEvent(QMouseEvent *event)
{
    if (!(event->buttons() & Qt::LeftButton)) {
        event->accept();
        return;
    }
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const QPoint cell = cellAt(pos);
    const QSizeF surface = gridSurfaceSize();
    // 拖拽 motion：按键状态由 ANY_BUTTON_PRESSED 携带（press 已置位）
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_MOTION, GHOSTTY_MOUSE_BUTTON_UNKNOWN,
                         mapModifiers(event->modifiers()), device, surface,
                         cellPixelSize());
    m_session->selectionDrag(cell.x(), cell.y(), qint64(event->timestamp()), device,
                             surface.width(), surface.height());
    event->accept();
}

void TerminalItem::hoverMoveEvent(QHoverEvent *event)
{
    // TUI any-event 跟踪：无按键移动也上报（格原点系，减 padding）
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_MOTION, GHOSTTY_MOUSE_BUTTON_UNKNOWN,
                         mapModifiers(event->modifiers()), gridDevicePos(event->position()),
                         gridSurfaceSize(), cellPixelSize());
    event->accept();
}

void TerminalItem::wheelEvent(QWheelEvent *event)
{
    const int angleY = event->angleDelta().y();
    if (angleY == 0) {
        event->accept();
        return;
    }
    // 优先 TUI 跟踪模式（wheel → button 4/5 的 press+release 对）；编码
    // 零输出（tracking NONE）才落本地滚回
    if (m_session->sendMouseWheel(angleY > 0, mapModifiers(event->modifiers()),
                                  gridDevicePos(event->position()), gridSurfaceSize(),
                                  cellPixelSize())) {
        event->accept();
        return;
    }
    // 本地滚回：一档滚轮（angleDelta 120）≈ 3 行；trackpad 细粒度角度累计
    // 成整行再滚（余数留下次）。scrollViewport 语义：负值向上
    m_scrollRemainder += -qreal(angleY) / 120.0 * kWheelLinesPerNotch;
    const int rows = int(m_scrollRemainder); // 截断向零，两向对称
    if (rows != 0) {
        m_scrollRemainder -= qreal(rows);
        m_session->scrollViewport(rows);
        update(); // 滚动多半 dirty=FALSE，frameReady 不代劳，主动重画
    }
    event->accept();
}

// ---- IME（§6.4：候选框跟随光标 + preedit overlay）----

QVariant TerminalItem::inputMethodQuery(Qt::InputMethodQuery query) const
{
    switch (query) {
    case Qt::ImEnabled:
        return true;
    case Qt::ImHints:
        // 终端输入：关自动大写与输入联想替换（shell 命令行不是文本编辑框）
        return int(Qt::ImhNoAutoUppercase | Qt::ImhNoPredictiveText);
    case Qt::ImCursorRectangle: {
        // 候选框跟随终端光标：光标 cell × 格子设备像素，折回 item 逻辑坐标
        //（Qt Quick 契约：inputMethodQuery 返回 item 本地坐标，场景变换由
        // 画布统一处理）；加 padding 偏移与渲染格原点对齐（候选框贴住光标格）
        if (!m_lastCursor.inViewport || m_atlas.cellWidth() <= 0
            || m_atlas.cellHeight() <= 0)
            return QRectF();
        const qreal dpr = devicePixelRatio();
        const qreal cw = qreal(m_atlas.cellWidth()) / dpr;
        const qreal ch = qreal(m_atlas.cellHeight()) / dpr;
        // 宽字符尾格锚定头格（光标块含头格，候选框对齐块头）
        const int x =
            m_lastCursor.wideTail ? qMax(0, m_lastCursor.x - 1) : m_lastCursor.x;
        return QRectF(m_padding + x * cw, m_padding + m_lastCursor.y * ch, cw, ch);
    }
    default:
        return QQuickItem::inputMethodQuery(query);
    }
}

void TerminalItem::inputMethodEvent(QInputMethodEvent *event)
{
    // commit 串经键盘同路径写 Pty（文本事件由 ghostty_key_encoder 按 utf8
    // 文本编码）；preedit（组合中文本）留在 item 侧 overlay 渲染、不进 vt
    // 状态——preedit 变化触发重绘（synchronize 经 frameOptions 读到）
    if (!event->commitString().isEmpty()) {
        const QByteArray utf8 = event->commitString().toUtf8();
        if (m_session && !utf8.isEmpty()) {
            m_session->clearSelection();
            m_session->sendKey(GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_UNIDENTIFIED, 0,
                               utf8);
            restartCursorBlink();
        }
    }
    if (m_preeditText != event->preeditString()) {
        m_preeditText = event->preeditString();
        update();
    }
    event->accept();
}
