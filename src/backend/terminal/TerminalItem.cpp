#include "TerminalItem.h"

#include "TerminalRenderer.h"
#include "TerminalSession.h"

#include <QByteArray>
#include <QFontDatabase>
#include <QKeyEvent>
#include <QQuickWindow>

namespace {
#if defined(Q_OS_WIN)
constexpr char kFallbackShell[] = "cmd.exe";
#else
constexpr char kFallbackShell[] = "/bin/sh";
#endif
} // namespace

// ---- Qt::Key → GhosttyKey（物理键位）映射 ----
// Qt::Key 是布局相关逻辑键，GhosttyKey 是 W3C code 物理键——本表按 US 布局
// 主键位对齐（ghostty 同款语义）；表外键位回 UNIDENTIFIED，平台文本兜底。
GhosttyKey TerminalItem::mapKey(Qt::Key key)
{
    using K = Qt::Key;
    switch (key) {
    case K::Key_A: return GHOSTTY_KEY_A;
    case K::Key_B: return GHOSTTY_KEY_B;
    case K::Key_C: return GHOSTTY_KEY_C;
    case K::Key_D: return GHOSTTY_KEY_D;
    case K::Key_E: return GHOSTTY_KEY_E;
    case K::Key_F: return GHOSTTY_KEY_F;
    case K::Key_G: return GHOSTTY_KEY_G;
    case K::Key_H: return GHOSTTY_KEY_H;
    case K::Key_I: return GHOSTTY_KEY_I;
    case K::Key_J: return GHOSTTY_KEY_J;
    case K::Key_K: return GHOSTTY_KEY_K;
    case K::Key_L: return GHOSTTY_KEY_L;
    case K::Key_M: return GHOSTTY_KEY_M;
    case K::Key_N: return GHOSTTY_KEY_N;
    case K::Key_O: return GHOSTTY_KEY_O;
    case K::Key_P: return GHOSTTY_KEY_P;
    case K::Key_Q: return GHOSTTY_KEY_Q;
    case K::Key_R: return GHOSTTY_KEY_R;
    case K::Key_S: return GHOSTTY_KEY_S;
    case K::Key_T: return GHOSTTY_KEY_T;
    case K::Key_U: return GHOSTTY_KEY_U;
    case K::Key_V: return GHOSTTY_KEY_V;
    case K::Key_W: return GHOSTTY_KEY_W;
    case K::Key_X: return GHOSTTY_KEY_X;
    case K::Key_Y: return GHOSTTY_KEY_Y;
    case K::Key_Z: return GHOSTTY_KEY_Z;
    case K::Key_0: return GHOSTTY_KEY_DIGIT_0;
    case K::Key_1: return GHOSTTY_KEY_DIGIT_1;
    case K::Key_2: return GHOSTTY_KEY_DIGIT_2;
    case K::Key_3: return GHOSTTY_KEY_DIGIT_3;
    case K::Key_4: return GHOSTTY_KEY_DIGIT_4;
    case K::Key_5: return GHOSTTY_KEY_DIGIT_5;
    case K::Key_6: return GHOSTTY_KEY_DIGIT_6;
    case K::Key_7: return GHOSTTY_KEY_DIGIT_7;
    case K::Key_8: return GHOSTTY_KEY_DIGIT_8;
    case K::Key_9: return GHOSTTY_KEY_DIGIT_9;
    case K::Key_Minus: return GHOSTTY_KEY_MINUS;
    case K::Key_Equal: return GHOSTTY_KEY_EQUAL;
    case K::Key_BracketLeft: return GHOSTTY_KEY_BRACKET_LEFT;
    case K::Key_BracketRight: return GHOSTTY_KEY_BRACKET_RIGHT;
    case K::Key_Backslash: return GHOSTTY_KEY_BACKSLASH;
    case K::Key_Semicolon: return GHOSTTY_KEY_SEMICOLON;
    case K::Key_Apostrophe: return GHOSTTY_KEY_QUOTE;
    case K::Key_Comma: return GHOSTTY_KEY_COMMA;
    case K::Key_Period: return GHOSTTY_KEY_PERIOD;
    case K::Key_Slash: return GHOSTTY_KEY_SLASH;
    case K::Key_QuoteLeft: return GHOSTTY_KEY_BACKQUOTE;
    case K::Key_yen: return GHOSTTY_KEY_INTL_YEN;
    case K::Key_Space: return GHOSTTY_KEY_SPACE;
    case K::Key_Tab:
    case K::Key_Backtab: // shift+tab：逻辑键同为 TAB，shift 由 mods 携带
        return GHOSTTY_KEY_TAB;
    case K::Key_Enter:
    case K::Key_Return:
        return GHOSTTY_KEY_ENTER;
    case K::Key_Backspace: return GHOSTTY_KEY_BACKSPACE;
    case K::Key_Escape: return GHOSTTY_KEY_ESCAPE;
    case K::Key_Insert: return GHOSTTY_KEY_INSERT;
    case K::Key_Delete: return GHOSTTY_KEY_DELETE;
    case K::Key_Home: return GHOSTTY_KEY_HOME;
    case K::Key_End: return GHOSTTY_KEY_END;
    case K::Key_PageUp: return GHOSTTY_KEY_PAGE_UP;
    case K::Key_PageDown: return GHOSTTY_KEY_PAGE_DOWN;
    case K::Key_Left: return GHOSTTY_KEY_ARROW_LEFT;
    case K::Key_Right: return GHOSTTY_KEY_ARROW_RIGHT;
    case K::Key_Up: return GHOSTTY_KEY_ARROW_UP;
    case K::Key_Down: return GHOSTTY_KEY_ARROW_DOWN;
    case K::Key_F1: return GHOSTTY_KEY_F1;
    case K::Key_F2: return GHOSTTY_KEY_F2;
    case K::Key_F3: return GHOSTTY_KEY_F3;
    case K::Key_F4: return GHOSTTY_KEY_F4;
    case K::Key_F5: return GHOSTTY_KEY_F5;
    case K::Key_F6: return GHOSTTY_KEY_F6;
    case K::Key_F7: return GHOSTTY_KEY_F7;
    case K::Key_F8: return GHOSTTY_KEY_F8;
    case K::Key_F9: return GHOSTTY_KEY_F9;
    case K::Key_F10: return GHOSTTY_KEY_F10;
    case K::Key_F11: return GHOSTTY_KEY_F11;
    case K::Key_F12: return GHOSTTY_KEY_F12;
    case K::Key_Menu: return GHOSTTY_KEY_CONTEXT_MENU;
    case K::Key_Help: return GHOSTTY_KEY_HELP;
    case K::Key_CapsLock: return GHOSTTY_KEY_CAPS_LOCK;
    case K::Key_NumLock: return GHOSTTY_KEY_NUM_LOCK;
    // 小键盘数字/运算键在 Qt 里与主区同键（KeypadModifier 区分），PR4a 一律
    // 走主区映射 + 文本兜底；NUMPAD_* 物理键位要平台事件才有，v1 不追
    case K::Key_Shift: return GHOSTTY_KEY_SHIFT_LEFT;
    case K::Key_Control: return GHOSTTY_KEY_CONTROL_LEFT;
    case K::Key_Alt: return GHOSTTY_KEY_ALT_LEFT;
    case K::Key_Meta: return GHOSTTY_KEY_META_LEFT;
    case K::Key_Henkan: return GHOSTTY_KEY_CONVERT;
    case K::Key_Muhenkan: return GHOSTTY_KEY_NON_CONVERT;
    default:
        return GHOSTTY_KEY_UNIDENTIFIED;
    }
}

GhosttyMods TerminalItem::mapModifiers(Qt::KeyboardModifiers modifiers)
{
    GhosttyMods mods = 0;
    if (modifiers & Qt::ShiftModifier)
        mods |= GHOSTTY_MODS_SHIFT;
    if (modifiers & Qt::ControlModifier)
        mods |= GHOSTTY_MODS_CTRL;
    if (modifiers & Qt::AltModifier)
        mods |= GHOSTTY_MODS_ALT;
    if (modifiers & Qt::MetaModifier)
        mods |= GHOSTTY_MODS_SUPER;
    return mods;
}

// ---- item ----

TerminalItem::TerminalItem(QQuickItem *parent)
    : QQuickRhiItem(parent)
{
    // IME：接口先开（PR4b 完整接线 ImCursorRectangle/preedit，见头文件注释）
    setFlag(ItemAcceptsInputMethod, true);
    setFocusPolicy(Qt::FocusPolicy(int(Qt::ClickFocus) | int(Qt::TabFocus)));
    setActiveFocusOnTab(true);
    setAcceptedMouseButtons(Qt::LeftButton); // 点击获焦；鼠标编码 PR4b 接 sendMouse

    m_session = new TerminalSession(this);
    connect(m_session, &TerminalSession::titleChanged, this, [this](const QString &title) {
        if (m_title == title)
            return;
        m_title = title;
        emit titleChanged();
    });
    connect(m_session, &TerminalSession::frameReady, this, &QQuickItem::update);

    // DPR 感知：window 就位（含 effectiveDevicePixelRatio）后重配字形度量；
    // software 后备检测挂在 sceneGraph 初始化之后（graphicsApi 此时才定型）
    connect(this, &QQuickItem::windowChanged, this, [this](QQuickWindow *window) {
        if (!window)
            return;
        applyFontMetrics();
        checkSoftwareBackend();
        connect(window, &QQuickWindow::sceneGraphInitialized, this,
                &TerminalItem::checkSoftwareBackend, Qt::UniqueConnection);
    });

    applyFontMetrics();
    syncGridSize();
}

TerminalItem::~TerminalItem() = default;

void TerminalItem::consumeFrame()
{
    m_session->markFrameConsumed();
}

void TerminalItem::setFontSize(qreal pointSize)
{
    if (pointSize <= 0 || qFuzzyCompare(pointSize, m_fontSize))
        return;
    m_fontSize = pointSize;
    emit fontSizeChanged();
    applyFontMetrics();
}

QQuickRhiItemRenderer *TerminalItem::createRenderer()
{
    return new TerminalRenderer();
}

void TerminalItem::start(const QString &shellPath, const QString &cwd)
{
    m_pendingShellPath = shellPath;
    m_pendingCwd = cwd;
    m_startRequested = true;
    syncGridSize(); // 网格已就绪则立即起，否则挂起到首帧网格就位
}

void TerminalItem::applyFontMetrics()
{
    QFont font = QFontDatabase::systemFont(QFontDatabase::FixedFont);
    font.setPointSizeF(m_fontSize);
    const qreal dpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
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
    const int cols = qMax(1, int(width() * dpr / m_atlas.cellWidth()));
    const int rows = qMax(1, int(height() * dpr / m_atlas.cellHeight()));
    if (cols != m_cols || rows != m_rows) {
        m_cols = cols;
        m_rows = rows;
        emit colsChanged();
        emit rowsChanged();
        m_session->setCellPixelSize(m_atlas.cellWidth(), m_atlas.cellHeight());
        m_session->resize(cols, rows);
        update();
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
    QQuickRhiItem::geometryChange(newGeometry, oldGeometry);
    if (newGeometry.size() != oldGeometry.size())
        syncGridSize();
}

void TerminalItem::checkSoftwareBackend()
{
    if (!window())
        return;
    // QQuickRhiItem 在 software 后备下不工作（§6.3）：标记 + 告警，
    // 占位 UI 由 PR5 的 Sheet 集成落
    const bool software = window()->graphicsApi() == QSGRendererInterface::GraphicsApi::Software;
    if (software)
        qWarning() << "TerminalItem: software 渲染后备，集成终端无法渲染（PR5 落占位）";
    if (software == m_softwareFallback)
        return;
    m_softwareFallback = software;
    emit softwareFallbackChanged();
}

// ---- 键盘 ----

void TerminalItem::keyPressEvent(QKeyEvent *event)
{
    sendKeyEvent(event->isAutoRepeat() ? GHOSTTY_KEY_ACTION_REPEAT : GHOSTTY_KEY_ACTION_PRESS,
                 event);
    event->accept();
}

void TerminalItem::keyReleaseEvent(QKeyEvent *event)
{
    sendKeyEvent(GHOSTTY_KEY_ACTION_RELEASE, event);
    event->accept();
}

void TerminalItem::sendKeyEvent(GhosttyKeyAction action, QKeyEvent *event)
{
    if (!m_session)
        return;
    const GhosttyKey key = mapKey(static_cast<Qt::Key>(event->key()));
    const GhosttyMods mods = mapModifiers(event->modifiers());
    // 布局文本只在 press/repeat 带（release 走逻辑键推导）；无键位又无文本
    // 的事件（纯布局热键等）不投递
    const QByteArray utf8 = action == GHOSTTY_KEY_ACTION_RELEASE
        ? QByteArray()
        : event->text().toUtf8();
    if (key == GHOSTTY_KEY_UNIDENTIFIED && utf8.isEmpty())
        return;
    m_session->sendKey(action, key, mods, utf8);
}

// ---- IME 接口预留（PR4b 完整实现，§6.4）----

QVariant TerminalItem::inputMethodQuery(Qt::InputMethodQuery query) const
{
    switch (query) {
    case Qt::ImEnabled:
        return true;
    case Qt::ImHints:
        return int(Qt::ImhNone);
    // TODO(PR4b): ImCursorRectangle 返回当前光标 cell 相对 item 的矩形，
    // 候选框跟随终端光标；preedit 光标位置同期落地
    default:
        return QQuickRhiItem::inputMethodQuery(query);
    }
}

void TerminalItem::inputMethodEvent(QInputMethodEvent *event)
{
    // TODO(PR4b): preedit（组合中文本）在光标处 overlay 渲染，不进 vt 状态。
    // PR4a 最小可用：commit 串直接经键盘同路径写 Pty（文本事件由
    // ghostty_key_encoder 按 utf8 文本编码），保证 CJK commit 先能落屏
    if (!event->commitString().isEmpty()) {
        const QByteArray utf8 = event->commitString().toUtf8();
        if (m_session && !utf8.isEmpty())
            m_session->sendKey(GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_UNIDENTIFIED, 0, utf8);
    }
    event->accept();
}
