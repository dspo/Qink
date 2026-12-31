#include "TerminalItem.h"

#include <QByteArray>
#include <QClipboard>
#include <QCoreApplication>
#include <QCursor>
#include <QDesktopServices>
#include <QDir>
#include <QFileInfo>
#include <QGuiApplication>
#include <QHoverEvent>
#include <QKeyEvent>
#include <QKeySequence>
#include <QMimeData>
#include <QMouseEvent>
#include <QQuickWindow>
#include <QSysInfo>
#include <QThread>
#include <QUrl>
#include <QWheelEvent>
#include <QWindow>
#include <QtWidgets/QApplication>
#include <algorithm>
#include <chrono>
#include <utility>

#include "TerminalFont.h"
#include "TerminalRenderer.h"
#include "TerminalSession.h"
#include "boundary/ffi.h"
#include "boundary/qt_ownership.h"

namespace {
// trace 用：沿父链找 terminalSheet 的 sheetId（区分多 sheet 时帧归属）
QString traceSheetId(QQuickItem *item) {
    for (QQuickItem *p = item; p; p = p->parentItem()) {
        const QVariant v = p->property("sheetId");
        if (v.isValid()) return v.toString();
    }
    return QStringLiteral("-");
}
uint64_t steadyNowMs() {
    using std::chrono::duration_cast;
    using std::chrono::milliseconds;
    using std::chrono::steady_clock;
    return static_cast<uint64_t>(
        duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count());
}

std::shared_ptr<const TerminalSnapshot> latestPublishedSnapshot(
    const TerminalSession *session, const std::shared_ptr<const TerminalSnapshot> &fallback) {
    if (session) {
        if (auto snap = session->peek()) return snap;
    }
    return fallback;
}

bool snapshotHasSelection(const TerminalSnapshot *snap) {
    if (!snap) return false;
    for (const auto &row : snap->screen_rows) {
        if (!row) continue;
        for (const BgSpan &span : row->bg_spans)
            if (span.selected) return true;
        for (const RenderedCell &cell : row->cells)
            if (cell.selected) return true;
    }
    return false;
}

std::optional<std::string> snapshotSelectedText(const TerminalSnapshot *snap) {
    if (!snap) return std::nullopt;
    std::string out;
    bool any = false;
    for (const auto &row : snap->screen_rows) {
        if (!row) continue;
        bool rowAny = false;
        std::string line;
        for (const RenderedCell &cell : row->cells) {
            if (cell.selected) {
                rowAny = true;
                line += row->cellString(cell);
            } else if (rowAny) {
                line.push_back(' ');
            }
        }
        while (!line.empty() && line.back() == ' ') line.pop_back();
        if (!rowAny) continue;
        any = true;
        if (!out.empty()) out.push_back('\n');
        out += line;
    }
    return any ? std::optional<std::string>(out) : std::nullopt;
}

HyperlinkResolver snapshotLinkResolver(const std::shared_ptr<const TerminalSnapshot> &snap) {
    if (!snap) return {};
    return [snap](uint16_t col, uint16_t row) -> std::optional<std::string> {
        for (const HyperlinkRun &run : snap->hyperlinks) {
            if (run.row == row && col >= run.startCol && col < run.endCol) return run.url;
        }
        return std::nullopt;
    };
}

#if defined(Q_OS_WIN)
constexpr char kFallbackShell[] = "cmd.exe";
#else
constexpr char kFallbackShell[] = "/bin/sh";
#endif

// 光标闪烁半周期（ms）。vt 只报「该不该闪」（blinking 位），节奏由渲染
// 侧自定：500ms 与主流终端一致（亮 500 灭 500）
constexpr int kCursorBlinkHalfMs = 500;

// 滚轮一档（angleDelta 120）对应的滚回行数，与 xterm 保守值一致
constexpr qreal kWheelLinesPerNotch = 3.0;
}  // namespace

// ---- Qt::Key → 物理键位 + kitty 字面码点单表 ----
// GhosttyKey 是物理键位（W3C code 语义），unshiftedCodepoint 是 kitty CSI u
// 编码需要的无 shift 字面码点——两值必须同源（原先是两张手写表，漂移即静默
// 失效，review 收口并成一张按行维护）。键位按 US 布局主键位对齐（ghostty
// 同款语义）；表外回 UNIDENTIFIED / codepoint 0，平台文本兜底。修饰键行按
// 物理键位写（Key_Control=物理 ctrl / Key_Meta=物理 ⌘），macOS 的 ⌘/⌃ 位
// 交换在 mapKey 出口统一补偿（见函数内注释）
namespace {
struct QtKeyMapEntry {
    Qt::Key qt;
    GhosttyKey key;
    uint32_t codepoint;  // US 布局 unshifted 字面；0 = 功能键/修饰键/无字面
};

constexpr QtKeyMapEntry kQtKeyTable[] = {
    // 字母（unshifted = 小写字面）
    {Qt::Key_A, GHOSTTY_KEY_A, static_cast<uint32_t>('a')},
    {Qt::Key_B, GHOSTTY_KEY_B, static_cast<uint32_t>('b')},
    {Qt::Key_C, GHOSTTY_KEY_C, static_cast<uint32_t>('c')},
    {Qt::Key_D, GHOSTTY_KEY_D, static_cast<uint32_t>('d')},
    {Qt::Key_E, GHOSTTY_KEY_E, static_cast<uint32_t>('e')},
    {Qt::Key_F, GHOSTTY_KEY_F, static_cast<uint32_t>('f')},
    {Qt::Key_G, GHOSTTY_KEY_G, static_cast<uint32_t>('g')},
    {Qt::Key_H, GHOSTTY_KEY_H, static_cast<uint32_t>('h')},
    {Qt::Key_I, GHOSTTY_KEY_I, static_cast<uint32_t>('i')},
    {Qt::Key_J, GHOSTTY_KEY_J, static_cast<uint32_t>('j')},
    {Qt::Key_K, GHOSTTY_KEY_K, static_cast<uint32_t>('k')},
    {Qt::Key_L, GHOSTTY_KEY_L, static_cast<uint32_t>('l')},
    {Qt::Key_M, GHOSTTY_KEY_M, static_cast<uint32_t>('m')},
    {Qt::Key_N, GHOSTTY_KEY_N, static_cast<uint32_t>('n')},
    {Qt::Key_O, GHOSTTY_KEY_O, static_cast<uint32_t>('o')},
    {Qt::Key_P, GHOSTTY_KEY_P, static_cast<uint32_t>('p')},
    {Qt::Key_Q, GHOSTTY_KEY_Q, static_cast<uint32_t>('q')},
    {Qt::Key_R, GHOSTTY_KEY_R, static_cast<uint32_t>('r')},
    {Qt::Key_S, GHOSTTY_KEY_S, static_cast<uint32_t>('s')},
    {Qt::Key_T, GHOSTTY_KEY_T, static_cast<uint32_t>('t')},
    {Qt::Key_U, GHOSTTY_KEY_U, static_cast<uint32_t>('u')},
    {Qt::Key_V, GHOSTTY_KEY_V, static_cast<uint32_t>('v')},
    {Qt::Key_W, GHOSTTY_KEY_W, static_cast<uint32_t>('w')},
    {Qt::Key_X, GHOSTTY_KEY_X, static_cast<uint32_t>('x')},
    {Qt::Key_Y, GHOSTTY_KEY_Y, static_cast<uint32_t>('y')},
    {Qt::Key_Z, GHOSTTY_KEY_Z, static_cast<uint32_t>('z')},
    // 数字
    {Qt::Key_0, GHOSTTY_KEY_DIGIT_0, static_cast<uint32_t>('0')},
    {Qt::Key_1, GHOSTTY_KEY_DIGIT_1, static_cast<uint32_t>('1')},
    {Qt::Key_2, GHOSTTY_KEY_DIGIT_2, static_cast<uint32_t>('2')},
    {Qt::Key_3, GHOSTTY_KEY_DIGIT_3, static_cast<uint32_t>('3')},
    {Qt::Key_4, GHOSTTY_KEY_DIGIT_4, static_cast<uint32_t>('4')},
    {Qt::Key_5, GHOSTTY_KEY_DIGIT_5, static_cast<uint32_t>('5')},
    {Qt::Key_6, GHOSTTY_KEY_DIGIT_6, static_cast<uint32_t>('6')},
    {Qt::Key_7, GHOSTTY_KEY_DIGIT_7, static_cast<uint32_t>('7')},
    {Qt::Key_8, GHOSTTY_KEY_DIGIT_8, static_cast<uint32_t>('8')},
    {Qt::Key_9, GHOSTTY_KEY_DIGIT_9, static_cast<uint32_t>('9')},
    // 主区标点（US 布局 unshifted 字面）
    {Qt::Key_Minus, GHOSTTY_KEY_MINUS, static_cast<uint32_t>('-')},
    {Qt::Key_Equal, GHOSTTY_KEY_EQUAL, static_cast<uint32_t>('=')},
    {Qt::Key_BracketLeft, GHOSTTY_KEY_BRACKET_LEFT, static_cast<uint32_t>('[')},
    {Qt::Key_BracketRight, GHOSTTY_KEY_BRACKET_RIGHT, static_cast<uint32_t>(']')},
    {Qt::Key_Backslash, GHOSTTY_KEY_BACKSLASH, static_cast<uint32_t>('\\')},
    {Qt::Key_Semicolon, GHOSTTY_KEY_SEMICOLON, static_cast<uint32_t>(';')},
    {Qt::Key_Apostrophe, GHOSTTY_KEY_QUOTE, static_cast<uint32_t>('\'')},
    {Qt::Key_Comma, GHOSTTY_KEY_COMMA, static_cast<uint32_t>(',')},
    {Qt::Key_Period, GHOSTTY_KEY_PERIOD, static_cast<uint32_t>('.')},
    {Qt::Key_Slash, GHOSTTY_KEY_SLASH, static_cast<uint32_t>('/')},
    {Qt::Key_QuoteLeft, GHOSTTY_KEY_BACKQUOTE, static_cast<uint32_t>('`')},
    {Qt::Key_yen, GHOSTTY_KEY_INTL_YEN, 0xA5},
    {Qt::Key_Space, GHOSTTY_KEY_SPACE, 0x20},
    // 功能键（无字面）
    {Qt::Key_Tab, GHOSTTY_KEY_TAB, 0},
    {Qt::Key_Backtab, GHOSTTY_KEY_TAB, 0},  // shift+tab：逻辑键同 TAB，shift 由 mods 携带
    {Qt::Key_Enter, GHOSTTY_KEY_ENTER, 0},
    {Qt::Key_Return, GHOSTTY_KEY_ENTER, 0},
    {Qt::Key_Backspace, GHOSTTY_KEY_BACKSPACE, 0},
    {Qt::Key_Escape, GHOSTTY_KEY_ESCAPE, 0},
    {Qt::Key_Insert, GHOSTTY_KEY_INSERT, 0},
    {Qt::Key_Delete, GHOSTTY_KEY_DELETE, 0},
    {Qt::Key_Home, GHOSTTY_KEY_HOME, 0},
    {Qt::Key_End, GHOSTTY_KEY_END, 0},
    {Qt::Key_PageUp, GHOSTTY_KEY_PAGE_UP, 0},
    {Qt::Key_PageDown, GHOSTTY_KEY_PAGE_DOWN, 0},
    {Qt::Key_Left, GHOSTTY_KEY_ARROW_LEFT, 0},
    {Qt::Key_Right, GHOSTTY_KEY_ARROW_RIGHT, 0},
    {Qt::Key_Up, GHOSTTY_KEY_ARROW_UP, 0},
    {Qt::Key_Down, GHOSTTY_KEY_ARROW_DOWN, 0},
    {Qt::Key_F1, GHOSTTY_KEY_F1, 0},
    {Qt::Key_F2, GHOSTTY_KEY_F2, 0},
    {Qt::Key_F3, GHOSTTY_KEY_F3, 0},
    {Qt::Key_F4, GHOSTTY_KEY_F4, 0},
    {Qt::Key_F5, GHOSTTY_KEY_F5, 0},
    {Qt::Key_F6, GHOSTTY_KEY_F6, 0},
    {Qt::Key_F7, GHOSTTY_KEY_F7, 0},
    {Qt::Key_F8, GHOSTTY_KEY_F8, 0},
    {Qt::Key_F9, GHOSTTY_KEY_F9, 0},
    {Qt::Key_F10, GHOSTTY_KEY_F10, 0},
    {Qt::Key_F11, GHOSTTY_KEY_F11, 0},
    {Qt::Key_F12, GHOSTTY_KEY_F12, 0},
    {Qt::Key_F13, GHOSTTY_KEY_F13, 0},
    {Qt::Key_F14, GHOSTTY_KEY_F14, 0},
    {Qt::Key_F15, GHOSTTY_KEY_F15, 0},
    {Qt::Key_F16, GHOSTTY_KEY_F16, 0},
    {Qt::Key_F17, GHOSTTY_KEY_F17, 0},
    {Qt::Key_F18, GHOSTTY_KEY_F18, 0},
    {Qt::Key_F19, GHOSTTY_KEY_F19, 0},
    {Qt::Key_F20, GHOSTTY_KEY_F20, 0},
    {Qt::Key_F21, GHOSTTY_KEY_F21, 0},
    {Qt::Key_F22, GHOSTTY_KEY_F22, 0},
    {Qt::Key_F23, GHOSTTY_KEY_F23, 0},
    {Qt::Key_F24, GHOSTTY_KEY_F24, 0},
    {Qt::Key_F25, GHOSTTY_KEY_F25, 0},
    {Qt::Key_Print, GHOSTTY_KEY_PRINT_SCREEN, 0},
    {Qt::Key_ScrollLock, GHOSTTY_KEY_SCROLL_LOCK, 0},
    {Qt::Key_Pause, GHOSTTY_KEY_PAUSE, 0},
    {Qt::Key_Menu, GHOSTTY_KEY_CONTEXT_MENU, 0},
    {Qt::Key_Help, GHOSTTY_KEY_HELP, 0},
    {Qt::Key_CapsLock, GHOSTTY_KEY_CAPS_LOCK, 0},
    {Qt::Key_NumLock, GHOSTTY_KEY_NUM_LOCK, 0},
    // 修饰键（按物理键位写；macOS 交换在 mapKey 出口补偿）。AltGr 是物理
    // 右 Alt（Windows/Linux 的布局切换键；Windows 上按下时 Qt 同时置
    // Ctrl+Alt 修饰位），键位语义即 ALT_RIGHT
    {Qt::Key_Shift, GHOSTTY_KEY_SHIFT_LEFT, 0},
    {Qt::Key_Control, GHOSTTY_KEY_CONTROL_LEFT, 0},
    {Qt::Key_Alt, GHOSTTY_KEY_ALT_LEFT, 0},
    {Qt::Key_Meta, GHOSTTY_KEY_META_LEFT, 0},
    {Qt::Key_AltGr, GHOSTTY_KEY_ALT_RIGHT, 0},
    {Qt::Key_Henkan, GHOSTTY_KEY_CONVERT, 0},
    {Qt::Key_Muhenkan, GHOSTTY_KEY_NON_CONVERT, 0},
};

// 小键盘（KeypadModifier 区分主区同键位）：Qt 把小键盘数字/运算键报成主区
// 逻辑键 + KeypadModifier（macOS 连方向键也带该位——查表落空即回主区映射，
// 方向键不受影响）。legacy 模式下库把 keypad 键按非 keypad 等价键编码
//（kitty 规范 Legacy functional keys 一节），disambiguate 下按 NUMPAD 专属
// 号编码——表只负责把物理键位交对，编码形态由库按当前模式决定
struct QtKeypadMapEntry {
    Qt::Key qt;
    GhosttyKey key;
    uint32_t codepoint;  // 小键盘字面（与主区同字符）
};

constexpr QtKeypadMapEntry kQtKeypadTable[] = {
    {Qt::Key_0, GHOSTTY_KEY_NUMPAD_0, static_cast<uint32_t>('0')},
    {Qt::Key_1, GHOSTTY_KEY_NUMPAD_1, static_cast<uint32_t>('1')},
    {Qt::Key_2, GHOSTTY_KEY_NUMPAD_2, static_cast<uint32_t>('2')},
    {Qt::Key_3, GHOSTTY_KEY_NUMPAD_3, static_cast<uint32_t>('3')},
    {Qt::Key_4, GHOSTTY_KEY_NUMPAD_4, static_cast<uint32_t>('4')},
    {Qt::Key_5, GHOSTTY_KEY_NUMPAD_5, static_cast<uint32_t>('5')},
    {Qt::Key_6, GHOSTTY_KEY_NUMPAD_6, static_cast<uint32_t>('6')},
    {Qt::Key_7, GHOSTTY_KEY_NUMPAD_7, static_cast<uint32_t>('7')},
    {Qt::Key_8, GHOSTTY_KEY_NUMPAD_8, static_cast<uint32_t>('8')},
    {Qt::Key_9, GHOSTTY_KEY_NUMPAD_9, static_cast<uint32_t>('9')},
    {Qt::Key_Plus, GHOSTTY_KEY_NUMPAD_ADD, static_cast<uint32_t>('+')},
    {Qt::Key_Minus, GHOSTTY_KEY_NUMPAD_SUBTRACT, static_cast<uint32_t>('-')},
    {Qt::Key_Asterisk, GHOSTTY_KEY_NUMPAD_MULTIPLY, static_cast<uint32_t>('*')},
    {Qt::Key_Slash, GHOSTTY_KEY_NUMPAD_DIVIDE, static_cast<uint32_t>('/')},
    {Qt::Key_Period, GHOSTTY_KEY_NUMPAD_DECIMAL, static_cast<uint32_t>('.')},
    // 小键盘回车：Qt::Key_Enter 本就是小键盘位（Key_Return 是主区回车）；
    // 功能键无字面 codepoint（编码器按 kitty 功能键表推导）
    {Qt::Key_Enter, GHOSTTY_KEY_NUMPAD_ENTER, 0},
};
}  // namespace

GhosttyKey TerminalItem::mapKey(Qt::Key key) {
    for (const auto &entry : kQtKeyTable) {
        if (entry.qt != key) continue;
#if defined(Q_OS_MACOS)
        // macOS（#11 同源平台事实，Qt 源 qnsview_keys.mm:221-236 实证）：修饰
        // 键本体 Key 与修饰位随同一交换——物理 ⌃ 报 Key_Meta、物理 ⌘ 报
        // Key_Control。出口统一换回物理键位，修饰键本体事件（kitty
        // report_all 模式会编码）才 key/mods 一致
        if (entry.key == GHOSTTY_KEY_CONTROL_LEFT) return GHOSTTY_KEY_META_LEFT;
        if (entry.key == GHOSTTY_KEY_META_LEFT) return GHOSTTY_KEY_CONTROL_LEFT;
#endif
        return entry.key;
    }
    return GHOSTTY_KEY_UNIDENTIFIED;
}

GhosttyMods TerminalItem::mapModifiers(Qt::KeyboardModifiers modifiers) {
    GhosttyMods mods = 0;
    if (modifiers & Qt::ShiftModifier) mods |= GHOSTTY_MODS_SHIFT;
#if defined(Q_OS_MACOS)
    // macOS（#11 同源平台事实）：Qt 默认交换物理 ⌘/⌃——⌘ 报 ControlModifier、
    // ⌃ 报 MetaModifier。GhosttyMods 是物理键位语义，必须换回来：不补偿则
    // 物理 ⌃ 组合被编成 SUPER（上游 legacy 编码在 macOS 对 SUPER 零输出，
    // readline 全家 ⌃A/⌃E/⌃C/⌃D 静默失效），物理 ⌘ 组合反而被编成 CTRL
    // （⌘D 发 0x04 EOF / ⌘Z 发 0x1A 等 C0 误码伤 shell）
    if (modifiers & Qt::ControlModifier) mods |= GHOSTTY_MODS_SUPER;
    if (modifiers & Qt::MetaModifier) mods |= GHOSTTY_MODS_CTRL;
#else
    if (modifiers & Qt::ControlModifier) mods |= GHOSTTY_MODS_CTRL;
    if (modifiers & Qt::MetaModifier) mods |= GHOSTTY_MODS_SUPER;
#endif
    if (modifiers & Qt::AltModifier) mods |= GHOSTTY_MODS_ALT;
    return mods;
}

// ---- unshifted codepoint：与 mapKey 同一张单表（见 kQtKeyTable 注释）----
uint32_t TerminalItem::unshiftedCodepoint(Qt::Key key) {
    for (const auto &entry : kQtKeyTable)
        if (entry.qt == key) return entry.codepoint;
    return 0;
}

// Qt 鼠标按钮 → 编码器按钮：左/中/右直映；Qt 的 back/forward 侧键落
// EIGHT/NINE（xterm SGR 协议按钮 8/9——FOUR/FIVE 已被垂直滚轮占用，
// SIX/SEVEN 是水平滚轮）。表外按钮回 UNKNOWN（motion 语义，零输出）
GhosttyMouseButton TerminalItem::mapMouseButton(Qt::MouseButton button) {
    switch (button) {
        case Qt::LeftButton:
            return GHOSTTY_MOUSE_BUTTON_LEFT;
        case Qt::RightButton:
            return GHOSTTY_MOUSE_BUTTON_RIGHT;
        case Qt::MiddleButton:
            return GHOSTTY_MOUSE_BUTTON_MIDDLE;
        case Qt::BackButton:
            return GHOSTTY_MOUSE_BUTTON_EIGHT;
        case Qt::ForwardButton:
            return GHOSTTY_MOUSE_BUTTON_NINE;
        default:
            return GHOSTTY_MOUSE_BUTTON_UNKNOWN;
    }
}

namespace {
// 文本是否「布局产生的正文」（非空且无 C0 控制符）。C0 形态的 text
//（macOS 物理 ⌃C 报 "\x03"、Linux Ctrl+X 报控制字节）不是文本输入，
// 不能据此判定修饰被消费——那些组合要照常走 ctrl 编码。C1 同理排除
//（vendored key/event.h 的 set_utf8 契约同款边界）
bool isProducedText(const QString &text) {
    if (text.isEmpty()) return false;
    return std::ranges::all_of(text,
                               [](QChar ch) { return ch.category() != QChar::Other_Control; });
}

// 文本首字符的码点（代理对合一；空串 0）——与 unshifted 码点比对用
uint32_t firstCodepoint(const QString &text) {
    const QStringView view(text);
    if (view.isEmpty()) return 0;
    const char16_t first = view.front().unicode();
    if (QChar::isHighSurrogate(first) && view.size() > 1 &&
        QChar::isLowSurrogate(view[1].unicode())) {
        return QChar::surrogateToUcs4(first, view[1].unicode());
    }
    return first;
}
}  // namespace

// ---- Qt 键事件 → 编码事件（纯函数；keypad 分流/文本消费判定都在这里，
// 事件处理器只投递）----
TerminalSession::TerminalKeyEvent TerminalItem::mapKeyEvent(GhosttyKeyAction action,
                                                            const QKeyEvent &event,
                                                            bool preeditActive) {
    TerminalSession::TerminalKeyEvent out;
    out.action = action;
    out.composing = preeditActive;
    const Qt::Key qtKey = static_cast<Qt::Key>(event.key());
    const Qt::KeyboardModifiers qtMods = event.modifiers();

    // 小键盘分流：KeypadModifier 在场的数字/运算/回车交
    // NUMPAD_* 物理键位；查表落空（方向键在 macOS 也带 KeypadModifier）
    // 回主区单表映射
    bool keypadHit = false;
    if (qtMods & Qt::KeypadModifier) {
        for (const auto &entry : kQtKeypadTable) {
            if (entry.qt == qtKey) {
                out.key = entry.key;
                out.unshiftedCodepoint = entry.codepoint;
                keypadHit = true;
                break;
            }
        }
    }
    if (out.key == GHOSTTY_KEY_UNIDENTIFIED) {
        out.key = mapKey(qtKey);
        out.unshiftedCodepoint = unshiftedCodepoint(qtKey);
    }
    out.mods = mapModifiers(qtMods);

    // 布局文本只在 press/repeat 带（release 走逻辑键推导，sendKeyEvent
    // 旧约定）；无键位又无文本的事件（纯布局热键等）由调用方过滤
    const QString layoutText = action == GHOSTTY_KEY_ACTION_RELEASE ? QString() : event.text();
    const bool producedText = !keypadHit && isProducedText(layoutText);
    if (!keypadHit) {
        out.utf8 = layoutText.toUtf8();
        if (!layoutText.isEmpty() && !producedText) {
            // C0/C1 控制字节形态的 text（macOS 物理 ⌃C 报 "\x03"）按 vendored
            // set_utf8 契约剥掉——库拿控制字节当 codepoint 会污染 legacy 编码
            //（探针实证：ctrl+c 带 "\x03" legacy → CSI 3;5u，SIGINT 变废码）；
            // 置空后编码器用逻辑键推导：legacy 0x03、kitty CSI 99;5u，两态正确
            out.utf8.clear();
        }
    }
    // keypad 键不带文本：文本是 NumLock 的产物，留着会让 kitty 模式把 KP_1
    // 回退成普通文本键（探针实证：NUMPAD_1 带 "1" → 0x31，与主区 1 不可分
    // ——小键盘物理键位的存在意义被吞掉）。不带文本时库按 key+codepoint
    // 编码：legacy 落非 keypad 等价（0x31 / 0x0D / '.'），disambiguate 落
    // kitty 专属号（CSI 57400u 等）。两形态都符合规范

    // 文本生成消费掉的修饰（kitty 规范「Text as code points」的 consumed
    // 语义：alt+a → 'å'——alt 被布局消费，不再上报）。消费掉的修饰在
    // TerminalSession::sendKey 边界从 mods 里掩掉
    if (producedText) {
#if defined(Q_OS_MACOS)
        // macOS Option 产字（Option+A → "å"）：Option 不是 Meta（编码器
        // 默认 macos-option-as-alt=false），文本原样上屏。无文本的 Option
        // 组合（Option+Left / Option+Backspace）不消费——shell 词移动必须
        // 照常拿到 ALT
        out.consumedMods |= out.mods & GHOSTTY_MODS_ALT;
#else
        // Windows/Linux 的 AltGr：GroupSwitch 显式在场的 AltGr，或 Ctrl+Alt
        // 与布局产物同来（Windows 默认把 AltGr 报成 Ctrl+Alt；德语
        // AltGr+Q → "@"）。无 GroupSwitch、无正文的 Ctrl+Alt 是真修饰组合，
        // 照常编码 ctrl+alt；平台上的裸 ALT 不消费（Alt+B/F 的词移动面）
        const bool altGr = (qtMods & Qt::GroupSwitchModifier) != 0 ||
                           ((out.mods & GHOSTTY_MODS_CTRL) && (out.mods & GHOSTTY_MODS_ALT));
        if (altGr) out.consumedMods |= out.mods & (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT);
#endif
        // Shift 只有「真把字符变了」才算被文本消费（Shift+A 的 "A"、
        // Option+Shift+A 的 "Å"）。Shift+Space 的文本与 unshifted 同字，
        // Shift 没被消费、照常上报：legacy 0x20、kitty disambiguate
        // CSI 32;2u——应用能绑 Shift+Space（与 kitty 一致）。不标消费的
        // 代价有探针实证：kitty disambiguate 下库把 Shift+A 编成
        // CSI 97;2u——开了 kitty 协议的 TUI 里大写字母和上档符号全打不出来。
        // 别的真修饰还在场时（⌃⇧A）不消费：Shift 是组合的一部分，编码器
        // 要带着它出 CSI 97;6u。先消费 ALT 再看剩下的是否只有 SHIFT，
        // Option+Shift+A（"Å"）因此两个修饰都消费、文本原样上屏
        if ((out.mods & ~out.consumedMods) == GHOSTTY_MODS_SHIFT &&
            firstCodepoint(layoutText) != out.unshiftedCodepoint)
            out.consumedMods |= GHOSTTY_MODS_SHIFT;
    }
    return out;
}

// ---- item ----

TerminalItem::TerminalItem(QQuickItem *parent) : QQuickItem(parent) {
    // 渲染入口：updatePaintNode 产出 TerminalFrameNode（§6.1）
    setFlag(ItemHasContents, true);
    // IME：候选框跟随 + preedit overlay（inputMethodQuery/Event，§6.4）
    setFlag(ItemAcceptsInputMethod, true);
    setFocusPolicy(
        Qt::FocusPolicy(static_cast<int>(Qt::ClickFocus) | static_cast<int>(Qt::TabFocus)));
    setActiveFocusOnTab(true);
    // 全按键：左键点击获焦 + 选区手势；中/右/侧键进 TUI 跟踪模式编码
    //（无跟踪时编码器零输出，事件吞掉不向上传播）
    setAcceptedMouseButtons(Qt::LeftButton | Qt::MiddleButton | Qt::RightButton | Qt::BackButton |
                            Qt::ForwardButton);
    // TUI any-event 跟踪（vim/htop 的无按键移动上报）；有按键拖拽走
    // mouseMoveEvent，按下期间 Quick 不投 hover，不会双发
    setAcceptHoverEvents(true);

    m_session = steer::boundary::qt::createQt<TerminalSession>(this);
    // sheet 终止契约与自检探针的透传通道（exited 是 done() 的前置）；failed
    // 是 spawn 失败的唯一告知面（started 永远不来），QML 落 startError 文案
    connect(m_session, &TerminalSession::started, this, &TerminalItem::started);
    connect(m_session, &TerminalSession::exited, this, &TerminalItem::exited);
    connect(m_session, &TerminalSession::failed, this, &TerminalItem::failed);
    connect(m_session, &TerminalSession::titleChanged, this, [this](const QString &title) {
        if (m_title == title) return;
        m_title = title;
        emit titleChanged();
    });
    // 帧内容入口一律走 refresh()（GUI 线程 polish 建帧），不直接 update()
    connect(m_session, &TerminalSession::frameReady, this, &TerminalItem::refresh);
    // 应用层能力接线（§4.7 parity，PR6）：bell/通知直通，进度镜像属性后转发
    connect(m_session, &TerminalSession::bellReceived, this, &TerminalItem::bellReceived);
    connect(m_session, &TerminalSession::notificationReceived, this,
            &TerminalItem::notificationReceived);
    connect(m_session, &TerminalSession::progressChanged, this, [this] {
        m_progressState = m_session->progressState();
        m_progressPercent = m_session->progressPercent();
        emit progressChanged();
    });

    m_blinkTimer = steer::boundary::qt::createQt<QTimer>(this);
    m_blinkTimer->setInterval(kCursorBlinkHalfMs);
    // objectName 是自检的回归探针（TERMINAL_SHEET 组）：真窗（threaded
    // render loop）下旧管线在渲染线程建帧，QTimer::start 报「Timers cannot
    // be started from another thread」、节拍器从未跑起来（光标常亮不闪）；
    // 本机化的断言只有真窗才区分，offscreen 两种管线都能过
    m_blinkTimer->setObjectName("terminalBlinkTimer");
    m_cursorBlink.restart(steadyNowMs());
    connect(m_blinkTimer, &QTimer::timeout, this, [this] {
        const uint64_t now = steadyNowMs();
        const bool on = m_cursorBlink.isLit(now);
        const bool changed = on != m_cursorBlinkOn;
        m_cursorBlinkOn = on;
        if (const auto next = m_cursorBlink.nextEdgeMs(now)) {
            m_blinkTimer->setInterval(
                static_cast<int>(qBound<uint64_t>(1, *next > now ? *next - now : 1, 60000ull)));
            m_blinkTimer->start();
        } else {
            m_blinkTimer->stop();  // 闲置 >= 60s：resting 常亮，无需再唤醒
        }
        if (changed) refresh();
    });

    // 拖选靠边自动滚动：每 50ms 滚 1 行并继续延伸选区（opencode poll_edge_scroll）
    m_edgeScrollTimer = steer::boundary::qt::createQt<QTimer>(this);
    m_edgeScrollTimer->setInterval(50);
    connect(m_edgeScrollTimer, &QTimer::timeout, this, [this] {
        if (!m_leftSelecting || m_edgeScrollDir == 0 || !m_session) return;
        m_session->scrollViewport(m_edgeScrollDir);
        const QPoint cell = viewportCellForEdge(m_edgeScrollDir);
        m_session->selectionDrag(cell.x(), cell.y(), 0, QPointF(), 0, 0);
        refresh();
    });

    // start 的网格下限兜底（kStartupFallbackMs）：请求挂起期间网格迟迟不达
    // 下限（窗口未就位/极小分屏），到点按当前网格强起；网格先达下限则
    // startPendingSession 提前消费并停表
    m_startSettle = steer::boundary::qt::createQt<QTimer>(this);
    m_startSettle->setSingleShot(true);
    m_startSettle->setInterval(kStartupSettleMs);
    connect(m_startSettle, &QTimer::timeout, this, [this] {
        if (m_startRequested) startPendingSession();
    });
    m_startFallback = steer::boundary::qt::createQt<QTimer>(this);
    m_startFallback->setSingleShot(true);
    m_startFallback->setInterval(kStartupFallbackMs);
    connect(m_startFallback, &QTimer::timeout, this, [this] {
        if (m_startRequested) startPendingSession();
    });

    // DPR 感知：window 就位（含 effectiveDevicePixelRatio）后重配字形度量；
    // 跨屏/显示缩放变化另行经 window::screenChanged 与
    // ItemDevicePixelRatioHasChanged 兜住（#8）。software 后备检测挂在
    // sceneGraph 初始化之后（graphicsApi 此时才定型）
    connect(this, &QQuickItem::windowChanged, this, [this](QQuickWindow *window) {
        if (!window) return;
        applyFontMetrics();
        checkSoftwareBackend();
        // 跨屏 DPR 变化（#8）：Qt::UniqueConnection 不支持 lambda 槽，这里
        // 每次换 window 只对新 window 建一条连接（windowChanged 语义），
        // applyFontMetrics 自带「度量未变即返回」去重
        connect(window, &QWindow::screenChanged, this, [this] { applyFontMetrics(); });
        // mode 1004 焦点上报的第二路：窗口活动态翻转（后台窗口里的终端
        // sheet 不得抢报 CSI I，见 updateFocusReporting）。窗口失活时 Qt
        // 保留 item 的 activeFocus，只靠 activeFocusChanged 探不到
        connect(window, &QWindow::activeChanged, this, &TerminalItem::updateFocusReporting);
        connect(window, &QQuickWindow::sceneGraphInitialized, this,
                &TerminalItem::checkSoftwareBackend, Qt::UniqueConnection);
    });

    applyFontMetrics();
    syncGridSize();
}

TerminalItem::~TerminalItem() = default;

// ---- 帧管线（两相）：refresh → polish → updatePolish 建帧（GUI 线程）→
// updatePaintNode 收帧（渲染线程）----

void TerminalItem::refresh() {
    // 隐藏不建帧：polish() 会顺带请求窗口出帧，后台页签的终端持续输出时
    // 不能让它每批输出都把窗口叫醒。积压的变更由 ItemVisibleHasChanged
    // 回场时的一次 polish 兜住（那一次无条件重建）
    if (!isVisible()) return;
    polish();
}

void TerminalItem::updatePolish() {
    QQuickItem::updatePolish();
    // polish 排队期间被隐藏：这一轮跳过，回场时补建
    if (!isVisible()) return;
    rebuildFrame();
    // 帧就绪才让渲染线程来取：单独的 update() 只会再贴一遍旧 m_frame
    update();
}

void TerminalItem::rebuildFrame() {
    // 结构护栏：vt 快照读取、atlas shaping/光栅化、QTimer 启停、
    // updateInputMethod 全是 GUI 线程私有事，本函数只许 updatePolish 进来
    const bool onGuiThread = QThread::currentThread() == thread();
    Q_ASSERT(onGuiThread);
    Q_UNUSED(onGuiThread);  // release 构建断言被编译掉

    const auto profileStart = std::chrono::steady_clock::now();
    qint64 snapshotNs = 0;
    const GlyphAtlas::Stats atlasBefore = m_atlas.stats();
    const size_t rowRebuildsBefore = m_rowCache.stats().rebuilds;

    // 上一帧的 atlas 位图/补丁句柄先放手：下面的光栅化要写 atlas，握着共享
    // 引用会让 QImage 写时复制把整幅 atlas 拷一遍
    m_atlasImage = QImage();
    m_atlasPatches.clear();
    TerminalFrameData frame;
    if (m_session) {
        const uint64_t gen = m_session->generation();
        if (!m_snap || gen != m_snapGen) {
            const auto snapStart = std::chrono::steady_clock::now();
            if (auto snap = m_session->snapshot()) {
                m_snap = std::move(snap);
                // 记取快照前读到的代次：若 fetch 期间 worker 又发布了新代，
                // 旧代次留待下一轮 polish 再取（绝不把旧快照标成新代次而长期
                // 跳过刷新——`generation()` 是发布后才自增的）。
                m_snapGen = gen;
            }
            snapshotNs += static_cast<qint64>(std::chrono::duration_cast<std::chrono::nanoseconds>(
                                                  std::chrono::steady_clock::now() - snapStart)
                                                  .count());
        }
        // 权威 canonical size 变化（CSI 8t/DECCOLM/peer control）→ 视图按新
        // 尺寸重建网格：cols/rows 属性跟随快照（不再用旧像素折算覆盖）。
        if (m_snap && m_sessionStartSent &&
            (std::cmp_not_equal(m_snap->cols, m_cols) ||
             std::cmp_not_equal(m_snap->rows, m_rows)) &&
            m_snap->cols > 0 && m_snap->rows > 0) {
            m_cols = m_snap->cols;
            m_rows = m_snap->rows;
            emit colsChanged();
            emit rowsChanged();
        }
    }
    updateOverlayState(m_snap.get());
    qint64 buildNs = 0;
    bool built = false;
    if (m_snap) {
        const auto buildStart = std::chrono::steady_clock::now();
        built =
            buildTerminalFrame(*m_snap, &m_atlas, &frame, frameOptions(), &m_rowCache, m_snapGen);
        buildNs = static_cast<qint64>(std::chrono::duration_cast<std::chrono::nanoseconds>(
                                          std::chrono::steady_clock::now() - buildStart)
                                          .count());
    }
    if (built) {
        if (qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE") &&
            (frame.cols != m_frame.cols || frame.rows != m_frame.rows)) {
            qDebug().noquote()
                << QStringLiteral("[term] frame grid %1x%2 -> %3x%4 dpr=%5 obj=%6 vis=%7 sheet=%8")
                       .arg(m_frame.cols)
                       .arg(m_frame.rows)
                       .arg(frame.cols)
                       .arg(frame.rows)
                       .arg(devicePixelRatio())
                       .arg(steer::boundary::ffi::pointerValue(this), 0, 16)
                       .arg(isVisible())
                       .arg(traceSheetId(this));
        }
        consumeFrame(frame);
        m_frame = std::move(frame);
    }
    // 帧为空（session 未就绪）时保留上一帧（或初始空帧 = 只画整幅背景）。
    // atlas 快照无论建帧成败都跟上：首帧/configure 重置/扩容/脏区过多 -> 整幅
    // 位图；其余版本变化 -> 仅裁脏子图增量上传（避免整幅纹理重建）。
    const quint64 atlasVer = m_atlas.version();
    if (atlasVer != m_atlasCapturedVersion) {
        const QSize atlasSize = m_atlas.image().size();
        const bool full = !m_atlasSentOnce || m_atlas.epoch() != m_atlasSentEpoch ||
                          atlasSize != m_atlasSentSize || atlasSize.isEmpty();
        if (full) {
            m_atlasImage = m_atlas.image();
            m_atlas.clearDirtyRegions();
            m_atlasSentOnce = !m_atlasImage.isNull();
            m_atlasSentEpoch = m_atlas.epoch();
            m_atlasSentSize = atlasSize;
            m_atlasPatches.clear();
        } else {
            const QList<GlyphAtlas::Region> regions = m_atlas.takeDirtyRegions();
            const QRect fullRect(QPoint(0, 0), atlasSize);
            if (regions.size() == 1 && regions[0].rect == fullRect) {
                m_atlasImage = m_atlas.image();
                m_atlasPatches.clear();
            } else {
                m_atlasPatches.reserve(regions.size());
                for (const GlyphAtlas::Region &region : regions) {
                    if (region.image.isNull() || region.rect.isEmpty()) continue;
                    TerminalAtlasPatch patch;
                    patch.rect = region.rect;
                    patch.image = region.image;
                    m_atlasPatches.append(std::move(patch));
                }
                if (m_atlasPatches.isEmpty()) m_atlasImage = m_atlas.image();
            }
        }
        m_atlasCapturedVersion = atlasVer;
    }
    m_atlasVersion = atlasVer;
    // 当帧的 DPR 随帧入库：updatePaintNode（渲染线程）只读成员，不回读窗口
    // 属性（devicePixelRatio 的回退分支会查 window）——与帧的格子尺寸同源
    m_frameDpr = devicePixelRatio();

    // 帧预算剖析（GUI 线程；report-only / 诊断）
    const GlyphAtlas::Stats atlasAfter = m_atlas.stats();
    FrameProfile profile = m_frameProfile;
    profile.totalNs = static_cast<qint64>(std::chrono::duration_cast<std::chrono::nanoseconds>(
                                              std::chrono::steady_clock::now() - profileStart)
                                              .count());
    profile.snapshotNs = snapshotNs;
    profile.buildNs = buildNs;
    profile.atlasRasterNs = static_cast<qint64>(atlasAfter.rasterNs - atlasBefore.rasterNs);
    profile.atlasMisses = atlasAfter.misses - atlasBefore.misses;
    profile.rowCacheRebuilds = m_rowCache.stats().rebuilds - rowRebuildsBefore;
    profile.atlasFullSnapshot = !m_atlasImage.isNull();
    profile.atlasPatchCount = static_cast<quint64>(m_atlasPatches.size());
    profile.budgetNs = kFrameBudgetNs;
    profile.overBudget = profile.totalNs > profile.budgetNs;
    profile.frames += 1;
    if (profile.overBudget) profile.overBudgetFrames += 1;
    m_frameProfile = profile;
    if (profile.overBudget && qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE")) {
        qWarning().noquote() << QStringLiteral(
                                    "[term] frame budget exceeded: total=%1us build=%2us "
                                    "raster=%3us misses=%4 budget=%5us")
                                    .arg(static_cast<double>(profile.totalNs) / 1000.0, 0, 'f', 1)
                                    .arg(static_cast<double>(profile.buildNs) / 1000.0, 0, 'f', 1)
                                    .arg(static_cast<double>(profile.atlasRasterNs) / 1000.0, 0,
                                         'f', 1)
                                    .arg(profile.atlasMisses)
                                    .arg(static_cast<double>(profile.budgetNs) / 1000.0, 0, 'f', 1);
    }
}

void TerminalItem::consumeFrame(const TerminalFrameData &frame) {
    const int lastX = m_lastCursor.x;
    const int lastY = m_lastCursor.y;
    m_lastCursor = frame.cursor;
    // 闪烁模式跟随 vt（CSI ?12h / DECSCUSR blink 位）：开则起计时器并重置
    // 到亮半周期，关则常亮
    if (frame.cursor.blinking != m_cursorBlinking) {
        m_cursorBlinking = frame.cursor.blinking;
        m_cursorBlink.restart(steadyNowMs());
        syncBlinkTimer();
    }
    if (lastX != m_lastCursor.x || lastY != m_lastCursor.y)
        updateInputMethod();  // ImCursorRectangle 跟手（候选框重定位）
}

TerminalFrameOptions TerminalItem::frameOptions() const {
    TerminalFrameOptions options;
    options.cursorBlinkOn = m_cursorBlinkOn;
    options.paddingPx = paddingPx();  // 建帧格原点 = item 左上角 + padding
    options.devicePixelRatio = devicePixelRatio();
    if (!m_preeditText.isEmpty()) {
        options.preedit.visible = true;
        // 锚定光标头格（光标停在宽字符尾格时块含头格，preedit 从块头起）
        options.preedit.cursorX =
            m_lastCursor.wideTail ? qMax(0, m_lastCursor.x - 1) : m_lastCursor.x;
        options.preedit.cursorY = m_lastCursor.y;
        options.preedit.text = m_preeditText;
        options.preedit.cursorPos =
            qBound(0, m_preeditCursor, static_cast<int>(m_preeditText.size()));
    }
    options.cursorFocused = hasActiveFocus() || !window();
    options.findAccent = m_darkTheme ? QColor(0x8b, 0x7c, 0xf6) : QColor(0x6d, 0x5a, 0xe0);
    if (m_snap) {
        for (const LinkRun &run : m_hoverRuns) {
            if (run.row >= m_snap->screen_rows.size() || !m_snap->screen_rows[run.row]) continue;
            QColor fg = QColor(m_snap->fg.r, m_snap->fg.g, m_snap->fg.b);
            const TerminalRow &row = *m_snap->screen_rows[run.row];
            if (run.startCol < row.cells.size()) {
                const Rgb c = row.cells[run.startCol].fg;
                fg = QColor(c.r, c.g, c.b);
            }
            TerminalFrameOptions::HoverLink hl;
            hl.row = run.row;
            hl.startCol = run.startCol;
            hl.endCol = run.endCol;
            hl.color = fg;
            options.hoverLinks.append(hl);
        }
    }
    return options;
}

void TerminalItem::setFontSize(qreal logicalPixelSize) {
    if (logicalPixelSize <= 0 || qFuzzyCompare(logicalPixelSize, m_fontSize)) return;
    m_fontSize = logicalPixelSize;
    emit fontSizeChanged();
    applyFontMetrics();
}

void TerminalItem::setPadding(qreal logicalPx) {
    const qreal clamped = qMax(0.0, logicalPx);
    if (qFuzzyCompare(clamped, m_padding)) return;
    m_padding = clamped;
    emit paddingChanged();
    syncGridSize();  // 可用网格区变了 → cols/rows 重折算
    refresh();       // 建帧格原点随 padding 平移
}

QSGNode *TerminalItem::updatePaintNode(QSGNode *oldNode, UpdatePaintNodeData *) {
    auto *node = static_cast<TerminalFrameNode *>(oldNode);
    if (!node) node = steer::boundary::qt::createQt<TerminalFrameNode>();
    // 只搬运不可变帧：m_frame 与 atlas 快照是 GUI 线程在 updatePolish 建好的
    //（GUI 此刻被阻塞，只读安全）。这里不读 vt 快照、不碰 atlas、不启停
    // 计时器——真实窗口下本函数在渲染线程（Qt 文档契约）。帧为空（session
    // 未就绪）时节点只画整幅背景
    node->setFrame(m_frame, window(), QSizeF(width(), height()), m_frameDpr, m_atlasImage,
                   m_atlasVersion, m_atlasPatches);
    return node;
}

void TerminalItem::start(const QString &shellPath, const QString &cwd) {
    // 已交给 session 的请求不接新参（session 契约一实例一起，重启由上层
    // 新建实例）；挂起中的重复调用只更新参数，兜底计时以首个请求起算
    if (m_sessionStartSent) return;
    m_pendingShellPath = shellPath;
    m_pendingCwd = cwd;
    m_startRequested = true;
    syncGridSize();  // 网格已达下限则立即起，否则挂起
    // 兜底只武装在挂起路径上：已放行（挂起被消费）不付 2s 延迟
    if (m_startRequested && !m_startFallback->isActive()) m_startFallback->start();
}

void TerminalItem::terminate(int graceMs) {
    if (m_session) m_session->terminate(graceMs);
}

qint64 TerminalItem::pid() const { return m_session ? m_session->pid() : -1; }

void TerminalItem::attentionBeep() {
    // 系统提示音（bell 听觉半边，§4.7 parity）。QApplication::beep 依赖
    // Widgets 平台集成：headless 测试进程（纯 QGuiApplication/QCoreApplication）
    // 判空跳过，offscreen 平台无声——不给离屏自检埋响动
    if (qobject_cast<QApplication *>(QCoreApplication::instance())) QApplication::beep();
}

void TerminalItem::applyFontMetrics(qreal dprOverride) {
    // 没有权威覆盖值时读窗口当前 DPR（windowChanged/screenChanged 路径）；
    // 读窗口而不读 devicePixelRatio()——后者返回的是「已生效 DPR」，会
    // 让屏幕 DPR 变化永远看不出差异
    const qreal windowDpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
    const qreal dpr = dprOverride > 0 ? dprOverride : (windowDpr > 0 ? windowDpr : 1.0);
    // windowChanged / screenChanged / ItemDevicePixelRatioHasChanged 会重叠
    // 触发：度量没变就不重置 atlas 缓存（configure 是全量清空）
    if (qFuzzyCompare(m_appliedDpr, dpr) && qFuzzyCompare(m_appliedFontSize, m_fontSize)) return;
    m_appliedDpr = dpr;
    m_appliedFontSize = m_fontSize;

    // #8：内嵌 JetBrains Mono（family 回退 Menlo/monospace），字号逻辑像素；
    // 行高/基线全取 QFontMetrics，不猜 adjust-cell-height
    const QFont font = TerminalFont::create(m_fontSize);
    const int oldWidth = m_atlas.cellWidth();
    const int oldHeight = m_atlas.cellHeight();
    m_atlas.configure(font, dpr);
    // 预热 ASCII 常/粗/斜体 + box-drawing/block，日常键入不触发 atlas 变更
    m_atlas.warmCommonGlyphs();
    m_atlas.resetStats();
    m_atlasCapturedVersion = 0;
    m_atlasSentOnce = false;
    m_atlasImage = QImage();
    m_atlasPatches.clear();
    if (oldWidth != m_atlas.cellWidth() || oldHeight != m_atlas.cellHeight()) {
        emit cellMetricsChanged();
        m_session->setCellPixelSize(m_atlas.cellWidth(), m_atlas.cellHeight());
        syncGridSize();
    }
    refresh();  // atlas 重配：旧 UV 整体作废，必须重建帧（含 DPR 变但度量相同）
}

void TerminalItem::syncGridSize() {
    if (m_atlas.cellWidth() <= 0 || m_atlas.cellHeight() <= 0) return;
    const qreal dpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
    // 可用网格区 = item 全区 − 两侧 padding（#6：文字内缩、底色满幅兜底）
    const qreal padPx = m_padding * dpr;
    const int cols = qMax(1, static_cast<int>((width() * dpr - 2 * padPx) / m_atlas.cellWidth()));
    const int rows = qMax(1, static_cast<int>((height() * dpr - 2 * padPx) / m_atlas.cellHeight()));
    // 诊断逃生舱（同 STEER_METRICS_DUMP 先例）：resize 链逐跳落日志，现场
    // 「屏随边缘平移 / 右缘擦除」一类问题靠它定位断在哪一跳
    if (qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE")) {
        qDebug().noquote() << QStringLiteral(
                                  "[term] syncGrid item=%1x%2 dpr=%3 cell=%4x%5 -> %6x%7 (was "
                                  "%8x%9) obj=%10 vis=%11 sheet=%12")
                                  .arg(width())
                                  .arg(height())
                                  .arg(dpr)
                                  .arg(m_atlas.cellWidth())
                                  .arg(m_atlas.cellHeight())
                                  .arg(cols)
                                  .arg(rows)
                                  .arg(m_cols)
                                  .arg(m_rows)
                                  .arg(steer::boundary::ffi::pointerValue(this), 0, 16)
                                  .arg(isVisible())
                                  .arg(traceSheetId(this));
    }
    if (cols != m_viewportCols || rows != m_viewportRows) {
        m_viewportCols = cols;
        m_viewportRows = rows;
        // 首帧权威快照到达前（启动期），视口折算网格就是当前网格：
        // cols/rows 属性跟随它供启动防线与启动参数使用；首帧快照到达后
        // 改由 rebuildFrame 跟随权威 canonical size（CSI 8t/peer resize）。
        if (!m_snap) {
            if (cols != m_cols) {
                m_cols = cols;
                emit colsChanged();
            }
            if (rows != m_rows) {
                m_rows = rows;
                emit rowsChanged();
            }
        }
        m_session->setCellPixelSize(m_atlas.cellWidth(), m_atlas.cellHeight());
        // 单一防抖层在 worker 侧（session::PaneSizing 100ms trailing；首次定版
        // 立即应用，continuous resize 只在停手 100ms 后落 authority/PTY）：
        // 本层不再叠加 80ms debounce（旧 v1 双层会把落定推到 ~180ms）。
        m_session->resize(cols, rows);
    }
    // 启动防线（start 请求挂起中）：网格达下限即起；几何已到但网格不足
    // 下限，等网格稳定 kStartupSettleMs 再按当前网格起（期间几何/网格一变
    // 就重进本函数重计）；几何未到（折算出的 1×1 只是占位）只等，上限归
    // m_startFallback
    if (m_startRequested) {
        if (cols >= kStartupMinCols && rows >= kStartupMinRows)
            startPendingSession();
        else if (width() > 0 && height() > 0)
            m_startSettle->start();
    }
}

// start 请求的落点（网格达下限 / 小网格稳定 / 兜底到点共用）：
// m_sessionStartSent 防重复（session 契约一实例一起）；网格用当前
// cols/rows——后两条路径允许小于下限（钳到 ≥1：度量未就位的 0 会被 session
// 判非法尺寸直接 failed）
void TerminalItem::startPendingSession() {
    if (!m_startRequested || m_sessionStartSent) return;
    m_startRequested = false;
    m_sessionStartSent = true;
    m_startSettle->stop();
    m_startFallback->stop();
    const QByteArray shellEnv = qgetenv("SHELL");
    const QString shell = m_pendingShellPath.isEmpty()
                              ? (shellEnv.isEmpty() ? QLatin1String(kFallbackShell)
                                                    : QString::fromLocal8Bit(shellEnv))
                              : m_pendingShellPath;
    m_startedIn = m_pendingCwd.isEmpty() ? QDir::currentPath() : m_pendingCwd;
    m_session->setOwnerKey(m_ownerKey);
    m_session->start(shell, m_pendingCwd, {}, (std::max)(1, m_viewportCols),
                     (std::max)(1, m_viewportRows));
}

void TerminalItem::geometryChange(const QRectF &newGeometry, const QRectF &oldGeometry) {
    QQuickItem::geometryChange(newGeometry, oldGeometry);
    if (newGeometry.size() != oldGeometry.size()) syncGridSize();
}

void TerminalItem::itemChange(ItemChange change, const ItemChangeData &value) {
    QQuickItem::itemChange(change, value);
    // #8：窗口跨屏或系统显示缩放变化时 Qt 先更新 item 的 DPR 再发本变更；
    // 重配字形度量（像素字号 × 新 DPR、格子列行随度量重折算）。DPR 用
    // ItemChangeData::realValue（Qt 报告的权威值），不赌窗口属性已刷新
    if (change == ItemDevicePixelRatioHasChanged) {
        applyFontMetrics(value.realValue);
        return;
    }
    if (change == ItemActiveFocusHasChanged) {
        // mode 1004：active focus 沿（与窗口 activeChanged 两路汇合同一
        // 出口，变化才发）
        updateFocusReporting();
        return;
    }
    if (change == ItemVisibleHasChanged) {
        // 回场（切容器/切页签）：隐藏期间没建过帧，可见的第一帧就要补上
        //（polish 相位先于 sync，首帧不空屏、不闪旧帧）；闪烁节拍器随
        // 可见性启停
        syncBlinkTimer();
        if (value.boolValue) {
            polish();
        } else if (hasActiveFocus()) {
            // 隐藏即交还键盘焦点：Qt 文档（visible 属性）明言不可见 item
            // 继续收键盘事件并保留焦点——切容器后键击会落进看不见的 shell。
            // 交还触发 ItemActiveFocusHasChanged → updateFocusReporting，
            // mode 1004 的焦点离场照常上报；回场聚焦跟随仍由 shown →
            // forceActiveFocus（TerminalSheet onShownChanged）承担
            setFocus(false);
        }
    }
}

void TerminalItem::checkSoftwareBackend() {
    if (!window()) return;
    // 自定义 QSGMaterial 在 software 后备下不可渲染（§6.3）：标记 + 告警，占位在
    // TerminalSheet 叠显（session 照常跑）。权威查询是 rendererInterface——
    // QQuickWindow::graphicsApi() 是静态预判，文档明言「不把 scene graph
    // 后端算进去」：QT_QUICK_BACKEND=software 下它仍报 Metal，靠它检测会把
    // software 后备误判成可用（PR5 自检实锤；SG 未初始化时 rendererInterface
    // 报 Unknown，初检保守落 false，sceneGraphInitialized 回调重判）
    const bool software =
        window()->rendererInterface()->graphicsApi() == QSGRendererInterface::GraphicsApi::Software;
    if (software) qWarning() << "TerminalItem: software 渲染后备，集成终端无法渲染（占位叠显）";
    if (software == m_softwareFallback) return;
    m_softwareFallback = software;
    emit softwareFallbackChanged();
}

// ---- 几何折算（item 逻辑坐标 ↔ surface 设备像素 ↔ 格子）----

qreal TerminalItem::devicePixelRatio() const {
    // 已生效 DPR 优先（atlas/渲染目标/网格全部按它折算，鼠标/IME 映射
    // 必须同一坐标系）；尚未配置时退回窗口 DPR
    if (m_appliedDpr > 0) return m_appliedDpr;
    const qreal dpr = window() ? window()->effectiveDevicePixelRatio() : 1.0;
    return dpr > 0.0 ? dpr : 1.0;
}

QPointF TerminalItem::devicePos(const QPointF &itemPos) const {
    const qreal dpr = devicePixelRatio();
    return QPointF(itemPos.x() * dpr, itemPos.y() * dpr);
}

QSizeF TerminalItem::surfacePixelSize() const {
    const qreal dpr = devicePixelRatio();
    return QSizeF(width() * dpr, height() * dpr);
}

qreal TerminalItem::paddingPx() const { return m_padding * devicePixelRatio(); }

QPointF TerminalItem::gridDevicePos(const QPointF &itemPos) const {
    // item 设备像素 → 格原点坐标系（减 padding；padding 区落负值，消费侧
    // cellAt 钳回网格内）
    const qreal pad = paddingPx();
    return devicePos(itemPos) - QPointF(pad, pad);
}

QSizeF TerminalItem::gridSurfaceSize() const {
    // 格原点坐标系的视口尺寸（encoder/gesture 的坐标语义是「原点即格子
    // 原点」，见 TerminalSession::encodeMouse 注释）
    const qreal pad = paddingPx();
    const QSizeF surface = surfacePixelSize();
    return QSizeF(qMax<qreal>(0.0, surface.width() - 2 * pad),
                  qMax<qreal>(0.0, surface.height() - 2 * pad));
}

QSizeF TerminalItem::cellPixelSize() const {
    return QSizeF(m_atlas.cellWidth(), m_atlas.cellHeight());
}

QPoint TerminalItem::cellAt(const QPointF &itemPos) const {
    const QSizeF cell = cellPixelSize();
    if (cell.width() <= 0 || cell.height() <= 0) return QPoint(0, 0);
    const QPointF p = gridDevicePos(itemPos);
    return QPoint(qBound(0, static_cast<int>(p.x() / cell.width()), qMax(0, m_cols - 1)),
                  qBound(0, static_cast<int>(p.y() / cell.height()), qMax(0, m_rows - 1)));
}

void TerminalItem::restartCursorBlink() {
    if (!m_cursorBlinking || !isVisible()) return;
    // 击键即「用户在看」：重置相位锁定状态机到亮半周期（并解除 60s resting）
    const uint64_t now = steadyNowMs();
    m_cursorBlink.restart(now);
    const bool wasOn = m_cursorBlinkOn;
    m_cursorBlinkOn = true;
    m_blinkTimer->setInterval(kCursorBlinkHalfMs);
    m_blinkTimer->start();
    if (!wasOn) refresh();  // 光标正处在灭的半周期：立刻亮起，不等下一次计时翻转
}

void TerminalItem::setCursorBlinkIdleMsForTest(uint64_t idleMs) {
    m_cursorBlink.setIdleMs(idleMs);
    syncBlinkTimer();
}

void TerminalItem::setCursorBlinkPhaseForTest(bool on) {
    m_cursorBlinkPinnedForTest = true;
    m_blinkTimer->stop();
    m_cursorBlinkOn = on;
    refresh();
}

void TerminalItem::syncBlinkTimer() {
    if (m_cursorBlinkPinnedForTest) {
        if (m_blinkTimer->isActive()) m_blinkTimer->stop();
        return;
    }
    const uint64_t now = steadyNowMs();
    const bool need = m_cursorBlinking && isVisible() && !m_cursorBlink.resting(now);
    // 相位始终与此刻应呈状态对齐：隐藏/非闪烁/resting（闲置 >= 阈值）都应为亮；
    // 否则隐藏时冻结在灭半周期、回场 resting 分支不走同步会永久丢光标。
    const bool on = need ? m_cursorBlink.isLit(now) : true;
    if (on != m_cursorBlinkOn) {
        m_cursorBlinkOn = on;
        refresh();
    }
    if (need) {
        if (const auto next = m_cursorBlink.nextEdgeMs(now)) {
            m_blinkTimer->setInterval(
                static_cast<int>(qBound<uint64_t>(1, *next > now ? *next - now : 1, 60000ull)));
        } else {
            m_blinkTimer->setInterval(kCursorBlinkHalfMs);
        }
        m_blinkTimer->start();
    } else if (m_blinkTimer->isActive()) {
        m_blinkTimer->stop();
    }
}

// mode 1004 有效焦点：active focus 是 item 内的焦点事实，窗口
// 活动态是宿主事实——Qt 在窗口失活时保留 activeFocus（焦点链不动，恢复
// 激活直接续用），单查 hasActiveFocus 会让后台窗口里的终端在程序开了
// 1004 后继续抢报 CSI I/O。两路变化沿（activeFocusChanged /
// 窗口 activeChanged）都汇到本出口，变化才发
void TerminalItem::updateFocusReporting() {
    const bool focused = hasActiveFocus() && window() && window()->isActive();
    if (static_cast<int>(focused) == m_reportedFocus) return;
    m_reportedFocus = static_cast<int>(focused);
    if (m_session) m_session->sendFocus(focused);
}

// ---- 键盘 ----

namespace {
bool isModifierKey(Qt::Key key) {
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

#if defined(Q_OS_MACOS)
// 物理 ⌃V 的合成事件（⌘V 图片转发的编码源）。macOS 的物理 ⌃ 报
// MetaModifier（mapModifiers 同源平台事实），⌘V 事件本身（SUPER+V）直接
// 投会被标成 SUPER 而失去 ⌃V 语义，必须换事件重投
QKeyEvent physicalCtrlV(QEvent::Type type) { return QKeyEvent(type, Qt::Key_V, Qt::MetaModifier); }
#endif
}  // namespace

TerminalItem::ClipboardShortcut TerminalItem::matchClipboardShortcut(const QKeyEvent &event) {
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
    const Qt::KeyboardModifiers ctrlShift = Qt::ControlModifier | Qt::ShiftModifier;
    if (mods == ctrlShift) {
        if (event.key() == Qt::Key_C) return ClipboardShortcut::Copy;
        if (event.key() == Qt::Key_V) return ClipboardShortcut::Paste;
    }
#endif
    // Shift+Insert：粘贴别名（三平台终端惯例；macOS 上 QKeySequence::Paste
    // 不含该绑定，需要显式兜住）
    if (event.key() == Qt::Key_Insert && event.modifiers() == Qt::ShiftModifier)
        return ClipboardShortcut::Paste;
    return ClipboardShortcut::None;
}

void TerminalItem::keyPressEvent(QKeyEvent *event) {
    if (!m_session) {
        event->accept();
        return;
    }
    const Qt::KeyboardModifiers mods = event->modifiers();
    const bool shift = mods & Qt::ShiftModifier;
    const bool alt = mods & Qt::AltModifier;
    // Qt macOS 把物理 ⌘ 报成 ControlModifier（旧 mapModifiers 同源平台事实），
    // 因此 primary(⌘/Ctrl) 统一查 ControlModifier。
    const bool primary = mods & Qt::ControlModifier;
    const Qt::Key key = static_cast<Qt::Key>(event->key());
    const bool altScreen = m_snap && m_snap->alt_screen;

    // 模态确认框（粘贴保护 / OSC 8 防伪）：键盘模态——Esc 取消，其余按键
    // 全部吞掉，绝不落到 shell（弹层不抢 QML 焦点时的兜底）。
    if (m_pasteDialogOpen || m_osc8DialogOpen) {
        if (key == Qt::Key_Escape) {
            if (m_pasteDialogOpen)
                cancelPaste();
            else
                cancelOsc8();
        }
        event->accept();
        return;
    }
    if (m_findOpen && key == Qt::Key_Escape) {
        closeFind();
        event->accept();
        return;
    }

    // Find：primary+F 打开（alt screen 下普通 F 留给程序，用 primary+Shift+F）；
    // primary+G / ⇧primary+G 步进（更旧 / 更新）
    if (primary && key == Qt::Key_F) {
        if (TerminalUx::FindBar::openAllowed(altScreen, shift, primary)) {
            openFind();
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        }
    }
    if (m_findOpen && primary && key == Qt::Key_G) {
        findStep(!shift);
        m_consumedKeys.insert(event->key());
        event->accept();
        return;
    }

    // Kill line（⌘Backspace；非 mac 不绑）：走 key encoder 的 KeyInput
    // (cmd+Backspace)，由 VtCore::encodeKey 统一映射 0x15（与 opencode
    // encode_key 的 cmd+Backspace 专路一致），不绕过编码器边界。
#if defined(Q_OS_MACOS)
    if (key == Qt::Key_Backspace && primary && !alt) {
        KeyInput kill = KeyInput::press(GHOSTTY_KEY_BACKSPACE);
        kill.cmd = true;
        m_session->send_key(kill);
        restartCursorBlink();
        m_consumedKeys.insert(event->key());
        event->accept();
        return;
    }
#endif

    // 键盘滚动：Shift+PageUp/PageDown/Home/End
    if (shift && !primary && !alt) {
        const int page = qMax((m_snap ? static_cast<int>(m_snap->rows) : m_rows) - 2, 1);
        if (key == Qt::Key_PageUp) {
            m_session->scrollViewport(-page);
            refresh();
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        }
        if (key == Qt::Key_PageDown) {
            m_session->scrollViewport(page);
            refresh();
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        }
        if (key == Qt::Key_Home) {
            m_session->scroll(ScrollOp::top());
            refresh();
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        }
        if (key == Qt::Key_End) {
            m_session->scroll(ScrollOp::bottom());
            refresh();
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        }
    }

    // 提示符跳转：primary+Up/Down（alt screen 禁用；依赖 OSC133 marks/ghostty prompt）
    if (primary && !alt && !shift && !altScreen && (key == Qt::Key_Up || key == Qt::Key_Down)) {
        m_session->scroll(ScrollOp::prompt(key == Qt::Key_Up ? -1 : 1));
        refresh();
        m_consumedKeys.insert(event->key());
        event->accept();
        return;
    }

    // Shift+方向键微调选区（已有选区时 Nudge；无选区照常送程序）
    const auto selectionSnap = latestPublishedSnapshot(m_session, m_snap);
    if (shift && !primary && !alt && snapshotHasSelection(selectionSnap.get()) &&
        (key == Qt::Key_Left || key == Qt::Key_Right || key == Qt::Key_Up || key == Qt::Key_Down)) {
        const int16_t dx = static_cast<int16_t>(key == Qt::Key_Left    ? -1
                                                : key == Qt::Key_Right ? 1
                                                                       : 0);
        const int16_t dy = static_cast<int16_t>(key == Qt::Key_Up     ? -1
                                                : key == Qt::Key_Down ? 1
                                                                      : 0);
        m_session->select(SelectionOp::nudge(dx, dy));
        restartCursorBlink();
        refresh();
        m_consumedKeys.insert(event->key());
        event->accept();
        return;
    }

    // Shift+Enter（kitty flags==0）：发 ESC CR 并回底（多行输入工具语义）
    if (shift && !primary && !alt && (key == Qt::Key_Return || key == Qt::Key_Enter) &&
        (!m_snap || m_snap->kitty_keyboard_flags == 0)) {
        m_session->write_bytes({0x1b, '\r'});
        m_session->scroll(ScrollOp::bottom());
        restartCursorBlink();
        refresh();
        m_consumedKeys.insert(event->key());
        event->accept();
        return;
    }

    // 剪贴板快捷路径（#11）：macOS ⌘C/⌘V/⌘A，其余平台 Ctrl+Shift+C/V +
    // Shift+Insert。复制只在有选区时接管；macOS ⌘C 无选区按约定回落
    // Ctrl+C（SIGINT）；非 macOS 的 Ctrl+Shift+C 无选区是合法终端输入
    const ClipboardShortcut shortcut = matchClipboardShortcut(*event);
    switch (shortcut) {
        case ClipboardShortcut::Copy:
            // 复制是显式用户动作（低频）：保留同步确认，避免选区刚建立、快照尚未
            // 发布的窗口误判成无选区而把 ⌘C 变成 SIGINT。
            if (m_session->hasSelection()) {
                // 富文本复制：同时写 plain + html（S3）
                QString text = m_session->selectionText();
                const QString html = m_session->selectionHtml();
                if (QGuiApplication::clipboard()) {
                    if (!html.isEmpty()) {
                        auto *mime = steer::boundary::qt::createQt<QMimeData>();
                        mime->setText(text);
                        mime->setHtml(html);
                        QGuiApplication::clipboard()->setMimeData(mime);
                    } else {
                        QGuiApplication::clipboard()->setText(text);
                    }
                }
                restartCursorBlink();
                m_consumedShortcut = shortcut;
                m_consumedKeys.insert(event->key());
                event->accept();
                return;
            }
#if defined(Q_OS_MACOS)
            resetView();
            m_session->sendKey({.action = GHOSTTY_KEY_ACTION_PRESS,
                                .key = GHOSTTY_KEY_C,
                                .mods = GHOSTTY_MODS_CTRL,
                                .utf8 = {},
                                .unshiftedCodepoint = unshiftedCodepoint(Qt::Key_C)});
            restartCursorBlink();
            m_consumedShortcut = shortcut;
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
#else
            break;
#endif
        case ClipboardShortcut::Paste: {
            QClipboard *clipboard = QGuiApplication::clipboard();
            const QString clipboardText = clipboard ? clipboard->text() : QString();
#if defined(Q_OS_MACOS)
            const QMimeData *mime =
                clipboardText.isEmpty() && clipboard ? clipboard->mimeData() : nullptr;
            if (mime && mime->hasImage()) {
                QKeyEvent ctrlVPress = physicalCtrlV(QEvent::KeyPress);
                QKeyEvent ctrlVRelease = physicalCtrlV(QEvent::KeyRelease);
                resetView();
                sendKeyEvent(GHOSTTY_KEY_ACTION_PRESS, &ctrlVPress);
                sendKeyEvent(GHOSTTY_KEY_ACTION_RELEASE, &ctrlVRelease);
                restartCursorBlink();
                m_consumedShortcut = shortcut;
                m_consumedKeys.insert(event->key());
                event->accept();
                return;
            }
#endif
            if (!clipboardText.isEmpty()) pasteFromClipboard();
            restartCursorBlink();
            m_consumedShortcut = shortcut;
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        }
        case ClipboardShortcut::SelectAll:
            m_session->selectAll();
            refresh();
            restartCursorBlink();
            m_consumedShortcut = shortcut;
            m_consumedKeys.insert(event->key());
            event->accept();
            return;
        case ClipboardShortcut::None:
            break;
    }

    m_consumedShortcut = ClipboardShortcut::None;
    // 普通击键：清选区 + 若滚离底部则回底（reset_view，S10）
    if (!isModifierKey(key)) resetView();
    restartCursorBlink();
    sendKeyEvent(event->isAutoRepeat() ? GHOSTTY_KEY_ACTION_REPEAT : GHOSTTY_KEY_ACTION_PRESS,
                 event);
    event->accept();
}

void TerminalItem::keyReleaseEvent(QKeyEvent *event) {
    if (m_pasteDialogOpen || m_osc8DialogOpen) {
        event->accept();
        return;
    }
    if (m_consumedKeys.remove(event->key())) {
        event->accept();
        return;
    }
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

void TerminalItem::sendKeyEvent(GhosttyKeyAction action, QKeyEvent *event) {
    if (!m_session) return;
    // 映射决策全在纯函数（keypad 分流/修饰/文本消费）；无键位又无文本的
    // 事件（纯布局热键等）不投递。preedit（IME 组合）活动期间的事件打
    // composing 标，由 sendKey 在边界拒收：那些键属于输入法通道，编码进
    // Pty 会双份输入（shell 同时收到组合确认与裸按键）；commit 文本走
    // inputMethodEvent 的键盘同路径（不带 composing 标），不受影响
    const TerminalSession::TerminalKeyEvent key =
        mapKeyEvent(action, *event, /*preeditActive=*/!m_preeditText.isEmpty());
    if (key.key == GHOSTTY_KEY_UNIDENTIFIED && key.utf8.isEmpty()) return;
    m_session->sendKey(key);
}

// ---- 鼠标 / 滚轮（sendMouse 编码 + 选区手势，PR4b）----
// 全按键进编码：左/中/右/侧键 press/release 走 TUI 跟踪模式
// 编码（同一格原点坐标与 padding 折算；无跟踪时编码器零输出，事件只吞掉
// 不传播）；选区手势保持左键专属

void TerminalItem::mousePressEvent(QMouseEvent *event) {
    if (m_pasteDialogOpen || m_osc8DialogOpen) {
        event->accept();
        return;
    }
    forceActiveFocus();  // 点击获焦（焦点策略语义的显式兜底；全按键一致）
    if (!m_session) {
        event->accept();
        return;
    }
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const Qt::KeyboardModifiers mods = event->modifiers();
    const bool shift = mods & Qt::ShiftModifier;
    const bool primary = mods & Qt::ControlModifier;
    const bool alt = mods & Qt::AltModifier;
    const GhosttyMouseButton button = mapMouseButton(event->button());

    // 右键：程序读鼠标且未按 Shift → 交给程序；否则弹本地上下文菜单（S1）
    if (button == GHOSTTY_MOUSE_BUTTON_RIGHT) {
        const bool tracking = m_snap && m_snap->mouse_tracking;
        if (TerminalUx::shouldShowContextMenu(tracking, shift)) {
            showContextMenu(pos);
            event->accept();
            return;
        }
        m_session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, button, mapModifiers(mods), device,
                             gridSurfaceSize(), cellPixelSize());
        m_pressedMouseButton = event->button();
        event->accept();
        return;
    }
    if (button != GHOSTTY_MOUSE_BUTTON_LEFT) {
        if (button != GHOSTTY_MOUSE_BUTTON_UNKNOWN) {
            m_session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, button, mapModifiers(mods), device,
                                 gridSurfaceSize(), cellPixelSize());
            m_pressedMouseButton = event->button();
        }
        event->accept();
        return;
    }

    const QPoint cell = cellAt(pos);
    // Shift+click 扩展选区（S4；不是链接点击时）
    const auto selectionSnap = latestPublishedSnapshot(m_session, m_snap);
    if (shift && !primary && !alt && snapshotHasSelection(selectionSnap.get())) {
        const bool url = m_snap && TerminalLinks::isUrlAt(*m_snap, static_cast<uint16_t>(cell.x()),
                                                          static_cast<uint16_t>(cell.y()),
                                                          snapshotLinkResolver(m_snap));
        if (!url) {
            m_session->select(SelectionOp::extend(GridPoint::viewport(
                static_cast<uint16_t>(cell.x()), static_cast<uint16_t>(cell.y()))));
            restartCursorBlink();
            refresh();
            event->accept();
            return;
        }
    }
    // 链接点击：primary(⌘/Ctrl) 或 Shift+URL/OSC8（file 引用 Shift 不打开）
    if (primary || shift) {
        if (followLinkAt(cell, mods)) {
            event->accept();
            return;
        }
    }

    m_session->interact();
    // TUI 跟踪模式编码（跟踪关闭时编码器零输出，静默无害）；坐标一律
    // 格原点系（减 padding）
    if (!shift) {
        m_session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, button, mapModifiers(mods), device,
                             gridSurfaceSize(), cellPixelSize());
        m_pressedMouseButton = event->button();
    }
    // 选区手势：press 建锚点（同一位置连击由手势识别为双击词/三击行）。
    resetView();
    m_session->selectionPress(cell.x(), cell.y(), static_cast<qint64>(event->timestamp()), device);
    m_leftSelecting = true;
    m_dragCell = cell;
    m_edgeScrollDir = 0;
    refresh();
    event->accept();
}

void TerminalItem::mouseReleaseEvent(QMouseEvent *event) {
    if (m_pasteDialogOpen || m_osc8DialogOpen) {
        event->accept();
        return;
    }
    if (!m_session) {
        event->accept();
        return;
    }
    if (m_edgeScrollTimer) m_edgeScrollTimer->stop();
    m_edgeScrollDir = 0;
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const GhosttyMouseButton button = mapMouseButton(event->button());
    if (button == GHOSTTY_MOUSE_BUTTON_LEFT) {
        if (m_pressedMouseButton == Qt::LeftButton) {
            m_session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, button,
                                 mapModifiers(event->modifiers()), device, gridSurfaceSize(),
                                 cellPixelSize());
            m_pressedMouseButton = Qt::NoButton;
        }
        if (m_leftSelecting) {
            const QPoint cell = cellAt(pos);
            m_session->selectionRelease(cell.x(), cell.y());
            m_leftSelecting = false;
        }
        event->accept();
        return;
    }
    if (button != GHOSTTY_MOUSE_BUTTON_UNKNOWN && m_pressedMouseButton == event->button()) {
        m_session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, button, mapModifiers(event->modifiers()),
                             device, gridSurfaceSize(), cellPixelSize());
        m_pressedMouseButton = Qt::NoButton;
    }
    event->accept();
}

void TerminalItem::mouseMoveEvent(QMouseEvent *event) {
    if (m_pasteDialogOpen || m_osc8DialogOpen) {
        event->accept();
        return;
    }
    if (!m_session) {
        event->accept();
        return;
    }
    const Qt::MouseButtons dragButtons =
        Qt::LeftButton | Qt::MiddleButton | Qt::RightButton | Qt::BackButton | Qt::ForwardButton;
    if (!(event->buttons() & dragButtons)) {
        event->accept();
        return;
    }
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const QSizeF surface = gridSurfaceSize();
    if (m_pressedMouseButton != Qt::NoButton) {
        m_session->sendMouse(GHOSTTY_MOUSE_ACTION_MOTION, GHOSTTY_MOUSE_BUTTON_UNKNOWN,
                             mapModifiers(event->modifiers()), device, surface, cellPixelSize());
    }
    if ((event->buttons() & Qt::LeftButton) && m_leftSelecting) {
        const QPoint cell = cellAt(pos);
        m_dragCell = cell;
        m_session->selectionDrag(cell.x(), cell.y(), static_cast<qint64>(event->timestamp()),
                                 device, surface.width(), surface.height());
        // 靠边自动滚动（S7）：指针在网格上下 padding 外时启动 50ms 定时器
        const qreal pad = m_padding * devicePixelRatio();
        int dir = 0;
        if (pos.y() < m_padding)
            dir = -1;
        else if (pos.y() > height() - m_padding)
            dir = 1;
        if (dir != 0) {
            m_edgeScrollDir = dir;
            if (m_edgeScrollTimer && !m_edgeScrollTimer->isActive()) m_edgeScrollTimer->start();
        } else {
            m_edgeScrollDir = 0;
            if (m_edgeScrollTimer) m_edgeScrollTimer->stop();
        }
        (void)pad;
        refresh();
    }
    event->accept();
}

void TerminalItem::hoverMoveEvent(QHoverEvent *event) {
    if (!m_session) {
        event->accept();
        return;
    }
    const Qt::KeyboardModifiers mods = event->modifiers();
    const bool tracking = m_snap && m_snap->mouse_tracking;
    if (tracking && !(mods & Qt::ShiftModifier)) {
        // TUI any-event 跟踪：无按键移动也上报（格原点系，减 padding）。
        // 上报不吞掉链接提示：TUI（如 opencode 开启鼠标模式）里的 URL /
        // OSC 8 仍保留 hover 下划线反馈（光标手型仍只随 primary/shift）。
        m_session->sendMouse(GHOSTTY_MOUSE_ACTION_MOTION, GHOSTTY_MOUSE_BUTTON_UNKNOWN,
                             mapModifiers(mods), gridDevicePos(event->position()),
                             gridSurfaceSize(), cellPixelSize());
    }
    updateHover(event->position(), mods);
    event->accept();
}

void TerminalItem::wheelEvent(QWheelEvent *event) {
    if (m_pasteDialogOpen || m_osc8DialogOpen) {
        event->accept();
        return;
    }
    if (!m_session) {
        event->accept();
        return;
    }
    const QPoint angle = event->angleDelta();
    const QPointF device = gridDevicePos(event->position());
    const QSizeF surface = gridSurfaceSize();
    const Qt::KeyboardModifiers mods = event->modifiers();
    const bool shift = mods & Qt::ShiftModifier;
    const bool altScreen = m_snap && m_snap->alt_screen;

    // 横向滚轮：tracking 且未按 Shift → button 6/7 press+release 对编码；
    // 无跟踪/Shift 旁路 → 无动作
    if (angle.y() == 0 && angle.x() != 0) {
        if (!shift) {
            const TerminalSession::MouseWheelFlow flow =
                angle.x() > 0 ? TerminalSession::MouseWheelFlow::Right
                              : TerminalSession::MouseWheelFlow::Left;
            m_session->sendMouseWheel(flow, mapModifiers(mods), device, surface, cellPixelSize());
        }
        event->accept();
        return;
    }
    const int angleY = angle.y();
    const QPoint pixel = event->pixelDelta();
    const qreal cellH = qMax<qreal>(cellPixelSize().height(), 4.0);
    int lines = 0;
    if (!pixel.isNull() && pixel.y() != 0) {
        // 精确滚动按像素累积（S12）：step = cell_h，余数留下次
        const qreal step = qMax<qreal>(cellH, 4.0);
        m_scrollRemainder += static_cast<qreal>(-pixel.y());
        lines = static_cast<int>(m_scrollRemainder / step);
        m_scrollRemainder -= static_cast<qreal>(lines) * step;
    } else {
        if (angleY == 0) {
            event->accept();
            return;
        }
        m_scrollRemainder += -static_cast<qreal>(angleY) / 120.0 * kWheelLinesPerNotch;
        lines = static_cast<int>(m_scrollRemainder);
        if (lines != 0) m_scrollRemainder -= static_cast<qreal>(lines);
    }

    // 优先 TUI 跟踪模式（Shift 旁路，S11/S15）
    if (!shift) {
        if (m_session->sendMouseWheel(angleY > 0 || (lines < 0), mapModifiers(mods), device,
                                      surface, cellPixelSize())) {
            // 转发给 TUI 的滚轮结束本地选区（不清也无害；worker 侧命令顺序
            // 保证随后的选区查询看到清除结果），无需先同步回查选区。
            m_session->clearSelection();
            refresh();
            event->accept();
            return;
        }
    }
    if (lines == 0) {
        event->accept();
        return;
    }
    // alt screen 且无 tracking（或 Shift 旁路）：xterm alt-scroll 语义发箭头
    if (altScreen) {
        const KeyInput key =
            KeyInput::press(lines < 0 ? GHOSTTY_KEY_ARROW_UP : GHOSTTY_KEY_ARROW_DOWN);
        const int count = qMin(qAbs(lines), 50);
        for (int i = 0; i < count; ++i) m_session->send_key(key);
        event->accept();
        return;
    }
    // 本地滚回：lines 符号已是「负=向上」（与旧实现/scrollViewport 同号）
    m_session->scrollViewport(lines);
    refresh();
    event->accept();
}

// ---- IME（§6.4：候选框跟随光标 + preedit overlay）----

QVariant TerminalItem::inputMethodQuery(Qt::InputMethodQuery query) const {
    switch (query) {
        case Qt::ImEnabled:
            return true;
        case Qt::ImHints:
            // 终端输入：关自动大写与输入联想替换（shell 命令行不是文本编辑框）
            return static_cast<int>(Qt::ImhNoAutoUppercase | Qt::ImhNoPredictiveText);
        case Qt::ImCursorRectangle: {
            // 候选框跟随终端光标：光标 cell × 格子设备像素，折回 item 逻辑坐标
            //（Qt Quick 契约：inputMethodQuery 返回 item 本地坐标，场景变换由
            // 画布统一处理）；加 padding 偏移与渲染格原点对齐（候选框贴住光标格）
            if (!m_lastCursor.inViewport || m_atlas.cellWidth() <= 0 || m_atlas.cellHeight() <= 0)
                return QRectF();
            const qreal dpr = devicePixelRatio();
            const qreal cw = static_cast<qreal>(m_atlas.cellWidth()) / dpr;
            const qreal ch = static_cast<qreal>(m_atlas.cellHeight()) / dpr;
            // 宽字符尾格锚定头格（光标块含头格，候选框对齐块头）
            const int x = m_lastCursor.wideTail ? qMax(0, m_lastCursor.x - 1) : m_lastCursor.x;
            return QRectF(m_padding + x * cw, m_padding + m_lastCursor.y * ch, cw, ch);
        }
        default:
            return QQuickItem::inputMethodQuery(query);
    }
}

void TerminalItem::inputMethodEvent(QInputMethodEvent *event) {
    // commit 串经键盘同路径写 Pty（文本事件由 ghostty_key_encoder 按 utf8
    // 文本编码）；preedit（组合中文本）留在 item 侧 overlay 渲染、不进 vt
    // 状态——preedit 变化触发重绘（synchronize 经 frameOptions 读到）
    if (!event->commitString().isEmpty()) {
        const QByteArray utf8 = event->commitString().toUtf8();
        if (m_session && !utf8.isEmpty()) {
            const auto selectionSnap = latestPublishedSnapshot(m_session, m_snap);
            const bool hadSelection = snapshotHasSelection(selectionSnap.get());
            m_session->clearSelection();
            if (hadSelection) refresh();  // 选区高亮退出
            // commit 串无键位（纯文本事件）：UNIDENTIFIED + utf8，编码器按
            // utf8 文本编码
            m_session->sendKey({.action = GHOSTTY_KEY_ACTION_PRESS,
                                .key = GHOSTTY_KEY_UNIDENTIFIED,
                                .utf8 = utf8});
            restartCursorBlink();
        }
    }
    const QString newPreedit = event->preeditString();
    int newCursor = static_cast<int>(newPreedit.size());
    for (const QInputMethodEvent::Attribute &attr : event->attributes()) {
        if (attr.type == QInputMethodEvent::Cursor && attr.length > 0) {
            newCursor = attr.start;
            break;
        }
    }
    newCursor = qBound(0, newCursor, static_cast<int>(newPreedit.size()));
    if (m_preeditText != newPreedit || m_preeditCursor != newCursor) {
        m_preeditText = newPreedit;
        m_preeditCursor = m_preeditText.isEmpty() ? 0 : newCursor;
        refresh();  // preedit overlay 是帧的一部分（frameOptions）
    }
    event->accept();
}

// ======================= UI 长尾实现 =======================

void TerminalItem::setOwnerKey(const QString &key) {
    if (m_ownerKey == key) return;
    m_ownerKey = key;
    if (m_session) m_session->setOwnerKey(key);
    emit ownerKeyChanged();
}

void TerminalItem::updateOverlayState(const TerminalSnapshot *snap) {
    if (!snap) return;
    const double total = static_cast<double>(snap->scrollbar.total);
    const double offset = static_cast<double>(snap->scrollbar.offset);
    const double len = static_cast<double>(snap->scrollbar.len);
    const bool atBottom = snap->scrollbar.at_bottom;
    if (total != m_scrollTotal || offset != m_scrollOffset || len != m_scrollLen ||
        atBottom != m_scrollAtBottom) {
        m_scrollTotal = total;
        m_scrollOffset = offset;
        m_scrollLen = len;
        m_scrollAtBottom = atBottom;
        emit scrollbarChanged();
    }
    QString count;
    bool has = false;
    if (snap->find) {
        count = QString::fromStdString(TerminalUx::FindBar::countText(&*snap->find));
        has = snap->find->total > 0;
    } else if (m_findOpen && !m_findQuery.isEmpty()) {
        count = QStringLiteral("0/0");
    }
    if (count != m_findCount || has != m_findHasMatches) {
        m_findCount = count;
        m_findHasMatches = has;
        emit findCountChanged();
    }
}

void TerminalItem::openFind() {
    if (!m_session) return;
    if (m_findOpen) {
        // 已打开：聚焦/全选由 QML 负责；这里仅刷新
        return;
    }
    m_findOpen = true;
    emit findOpenChanged();
    std::optional<std::string> prefill;
    {
        const uint64_t gen = m_session->generation();
        auto snap = latestPublishedSnapshot(m_session, m_snap);
        if (!m_snap && snap) {
            m_snap = snap;
            // 与 rebuildFrame 同口径：记取快照前读到的代次，fetch 期间若又有
            // 新发布，下一轮 polish 会再取一次，不把旧快照标成新代次。
            m_snapGen = gen;
        }
        if (auto sel = snapshotSelectedText(snap.get())) prefill = sel;
    }
    if (auto q = TerminalUx::FindBar::prefillQuery(prefill)) {
        const QString query = QString::fromStdString(*q);
        m_findQuery = query;
        m_findCount.clear();
        m_findHasMatches = false;
        m_session->find(q);
        emit findQueryChanged();
        emit findCountChanged();
    }
    refresh();
}

void TerminalItem::closeFind() {
    if (!m_findOpen && m_findQuery.isEmpty()) return;
    m_findOpen = false;
    m_findQuery.clear();
    m_findCount.clear();
    m_findHasMatches = false;
    if (m_session) m_session->find(std::nullopt);
    emit findOpenChanged();
    emit findQueryChanged();
    emit findCountChanged();
    refresh();
    if (isVisible()) forceActiveFocus();
}

void TerminalItem::setFindQuery(const QString &query) {
    if (m_findQuery == query) return;
    m_findQuery = query;
    emit findQueryChanged();
    if (!m_session) return;
    if (query.isEmpty()) {
        m_session->find(std::nullopt);
        m_findCount.clear();
        m_findHasMatches = false;
        emit findCountChanged();
    } else {
        m_session->find(query.toStdString());
    }
    refresh();
}

void TerminalItem::findStep(bool older) {
    if (!m_session || !m_findOpen) return;
    m_session->find_step(older);
    refresh();
}

void TerminalItem::pasteFromClipboard() {
    if (!m_session) return;
    QClipboard *clipboard = QGuiApplication::clipboard();
    if (!clipboard) return;
    const QString text = clipboard->text();
    if (text.isEmpty()) return;
    const bool bracketed = m_snap && m_snap->bracketed_paste;
    const auto judged = TerminalUx::PasteGuard::judge(text.toStdString(), bracketed);
    resetView();
    if (judged.decision == TerminalUx::PasteJudge::Decision::Send) {
        m_session->paste(judged.text);
        restartCursorBlink();
        refresh();
        return;
    }
    m_pendingPasteText = text;
    const auto preview = TerminalUx::PasteGuard::preview(text.toStdString());
    m_pastePreviewTitle = preview.totalLines <= 1
                              ? QStringLiteral("粘贴命令？")
                              : QStringLiteral("粘贴 %1 行？").arg(preview.totalLines);
    QString previewText;
    for (size_t i = 0; i < preview.lines.size(); ++i) {
        if (i) previewText += QLatin1Char('\n');
        previewText += QString::fromStdString(preview.lines[i]);
    }
    if (preview.moreLines) {
        const size_t remaining = preview.totalLines > preview.lines.size()
                                     ? preview.totalLines - preview.lines.size()
                                     : 0;
        previewText += QStringLiteral("\n… (+%1…)").arg(remaining);
    }
    m_pastePreviewText = previewText;
    m_pasteDialogOpen = true;
    emit pasteDialogChanged();
}

void TerminalItem::confirmPaste() {
    if (!m_pasteDialogOpen) return;
    const QString text = QString::fromStdString(
        TerminalUx::PasteGuard::withoutLastBreak(m_pendingPasteText.toStdString()));
    m_pasteDialogOpen = false;
    m_pendingPasteText.clear();
    m_pastePreviewText.clear();
    m_pastePreviewTitle.clear();
    emit pasteDialogChanged();
    if (m_session && !text.isEmpty()) {
        resetView();
        m_session->paste(text.toStdString());
        restartCursorBlink();
        refresh();
    }
}

void TerminalItem::cancelPaste() {
    if (!m_pasteDialogOpen) return;
    m_pasteDialogOpen = false;
    m_pendingPasteText.clear();
    m_pastePreviewText.clear();
    m_pastePreviewTitle.clear();
    emit pasteDialogChanged();
    if (isVisible()) forceActiveFocus();
}

bool TerminalItem::followLinkAt(const QPoint &cell, Qt::KeyboardModifiers mods) {
    if (!m_session) return false;
    std::shared_ptr<const TerminalSnapshot> snap;
    const uint64_t gen = m_session->generation();
    if (m_snap && gen == m_snapGen) {
        snap = m_snap;
    } else if (auto fresh = m_session->snapshot()) {
        snap = fresh;
        m_snap = fresh;
        m_snapGen = gen;
    }
    if (!snap) return false;
    const auto target =
        TerminalLinks::at(*snap, static_cast<uint16_t>(cell.x()), static_cast<uint16_t>(cell.y()),
                          snapshotLinkResolver(snap));
    if (!target) return false;
    const bool primary = mods & Qt::ControlModifier;
    const bool shift = mods & Qt::ShiftModifier;
    // file 引用 Shift-only 不打开（Shift 只对 URL/OSC8 生效）
    if (target->kind == LinkTarget::Kind::File && shift && !primary) return true;
    openLinkTarget(*target, shift);
    return true;
}

void TerminalItem::openWebLink(const QString &url, bool shift) {
    const std::string raw = url.trimmed().toStdString();
    if (TerminalLinks::isHttpWithCredentials(raw)) return;  // 带凭据 URL 拒绝交给系统浏览器
    const QUrl target(url.trimmed(), QUrl::StrictMode);
    if (!target.isValid()) return;
    const QString scheme = target.scheme().toLower();
    if (scheme != QLatin1String("http") && scheme != QLatin1String("https")) return;
    // 宿主策略交由 QML（TerminalSheet Connections）：当前默认外部浏览器，
    // shift 原样透传，保留非 Shift 切内置 WebEngine sheet 的接入点。
    emit webLinkActivated(target.toString(), shift);
}

void TerminalItem::openWebLinkExternally(const QString &url) {
    const std::string raw = url.trimmed().toStdString();
    if (TerminalLinks::isHttpWithCredentials(raw)) return;
    const QUrl target(url.trimmed(), QUrl::StrictMode);
    if (!target.isValid()) return;
    const QString scheme = target.scheme().toLower();
    if (scheme != QLatin1String("http") && scheme != QLatin1String("https")) return;
    QDesktopServices::openUrl(target);
}

void TerminalItem::openLocalLink(const QString &href) {
    const QString trimmed = href.trimmed();
    if (trimmed.isEmpty()) return;
    const std::string raw = trimmed.toStdString();
    for (char ch : raw) {
        const auto c = static_cast<unsigned char>(ch);
        if (c < 0x20 || c == 0x7F) return;
    }
    const QString lower = trimmed.toLower();
    if (lower.startsWith(QLatin1String("http://")) || lower.startsWith(QLatin1String("https://"))) {
        openWebLink(trimmed, false);
        return;
    }
    if (lower.startsWith(QLatin1String("javascript:")) || lower.startsWith(QLatin1String("data:")))
        return;
    QString path;
    if (lower.startsWith(QLatin1String("file:"))) {
        if (TerminalLinks::isRawUncHref(raw)) return;
        const QUrl url(trimmed, QUrl::StrictMode);
        if (!url.isValid() || !url.isLocalFile()) return;
        path = url.toLocalFile();
    } else {
        if (trimmed.startsWith(QLatin1String("//")) || trimmed.startsWith(QLatin1String("\\\\")))
            return;
        path = trimmed;
    }
    // 解析路径末尾的 :line:col / :line 行号，打开时指向文件本体
    const qsizetype slash = path.lastIndexOf(QLatin1Char('/'));
    const qsizetype colon = path.lastIndexOf(QLatin1Char(':'));
    if (colon > slash + 1) {
        bool digits = true;
        const QString tail = path.mid(colon + 1);
        int i = 0;
        for (const QChar ch : tail) {
            if (ch == QLatin1Char(':') && i > 0) {
                // 允许 line:col
            } else if (!ch.isDigit()) {
                digits = false;
                break;
            }
            ++i;
        }
        if (digits && !tail.isEmpty()) {
            // 如果是第二段 line:col，找到前一个冒号
            const qsizetype prev = path.lastIndexOf(QLatin1Char(':'), colon - 1);
            if (prev > slash && path.mid(prev + 1, colon - prev - 1).toInt() >= 0) {
                // 检查 prev 后全数字
                bool digits2 = true;
                for (const QChar ch : path.mid(prev + 1, colon - prev - 1)) {
                    if (!ch.isDigit()) {
                        digits2 = false;
                        break;
                    }
                }
                if (digits2)
                    path = path.left(prev);
                else
                    path = path.left(colon);
            } else {
                path = path.left(colon);
            }
        }
    }
    if (path.isEmpty()) return;
    QDesktopServices::openUrl(QUrl::fromLocalFile(path));
}

void TerminalItem::openLinkTarget(const LinkTarget &target, bool shift) {
    if (target.kind == LinkTarget::Kind::Osc8) {
        const std::string raw = target.url;
        if (TerminalLinks::isHttpWithCredentials(raw) || TerminalLinks::isRawUncHref(raw)) {
            if (TerminalLinks::isRawUncHref(raw)) {
                openLocalLink(QString::fromStdString(raw));
            } else {
                // 带凭据 URL：走系统浏览器前已被 openWebLink 拒绝，这里静默
            }
            return;
        }
        if (TerminalLinks::osc8NeedsConfirm(target.visible, raw)) {
            m_pendingOsc8Target = target;
            m_pendingOsc8Shift = shift;
            m_osc8Visible = QString::fromStdString(target.visible);
            m_osc8Url = QString::fromStdString(raw);
            const Osc8Display disp = TerminalLinks::formatOsc8Target(raw);
            QString host = QString::fromStdString(disp.hostPrefix + disp.host + disp.hostSuffix);
            if (host.isEmpty()) host = QString::fromStdString(raw);
            m_osc8Host = host;
            m_osc8DialogOpen = true;
            emit osc8DialogChanged();
            return;
        }
        const QString url = QString::fromStdString(raw).trimmed();
        if (url.toLower().startsWith(QLatin1String("file:")))
            openLocalLink(url);
        else
            openWebLink(url, shift);
        return;
    }
    if (target.kind == LinkTarget::Kind::Url) {
        const QString url = QString::fromStdString(target.url);
        if (url.toLower().startsWith(QLatin1String("file:")))
            openLocalLink(url);
        else
            openWebLink(url, shift);
        return;
    }
    // File reference：按终端 shell cwd（OSC 7）或启动目录解析为绝对路径
    std::string folder =
        m_startedIn.isEmpty() ? QDir::currentPath().toStdString() : m_startedIn.toStdString();
    if (m_snap)
        folder = TerminalLinks::shellFolder(*m_snap, folder, true,
                                            QSysInfo::machineHostName().toStdString());
    const std::string resolved = TerminalLinks::resolveFilePath(target, folder);
    openLocalLink(QString::fromStdString(resolved));
}

void TerminalItem::confirmOsc8() {
    if (!m_osc8DialogOpen) return;
    m_osc8DialogOpen = false;
    const auto target = m_pendingOsc8Target;
    const bool shift = m_pendingOsc8Shift;
    m_pendingOsc8Target.reset();
    m_osc8Visible.clear();
    m_osc8Url.clear();
    m_osc8Host.clear();
    emit osc8DialogChanged();
    if (!target) return;
    const QString url = QString::fromStdString(target->url).trimmed();
    if (TerminalLinks::isHttpWithCredentials(target->url)) return;
    if (TerminalLinks::isRawUncHref(target->url) ||
        url.toLower().startsWith(QLatin1String("file:"))) {
        openLocalLink(url);
    } else {
        openWebLink(url, shift);
    }
    if (isVisible()) forceActiveFocus();
}

void TerminalItem::cancelOsc8() {
    if (!m_osc8DialogOpen) return;
    m_osc8DialogOpen = false;
    m_pendingOsc8Target.reset();
    m_osc8Visible.clear();
    m_osc8Url.clear();
    m_osc8Host.clear();
    emit osc8DialogChanged();
    if (isVisible()) forceActiveFocus();
}

void TerminalItem::scrollToRow(int row) {
    if (!m_session) return;
    m_session->scroll(ScrollOp::row(static_cast<size_t>(std::max(row, 0))));
    refresh();
}

void TerminalItem::applyHostTheme(bool dark, const QColor &fg, const QColor &bg,
                                  const QColor &cursor, const QColor &accent, const QColor &success,
                                  const QColor &danger) {
    auto toRgb = [](const QColor &c) {
        return Rgb{static_cast<uint8_t>(qBound(0, c.red(), 255)),
                   static_cast<uint8_t>(qBound(0, c.green(), 255)),
                   static_cast<uint8_t>(qBound(0, c.blue(), 255))};
    };
    const TerminalTheme theme = TerminalTheme::fromPal(
        dark, toRgb(fg), toRgb(bg), toRgb(cursor), toRgb(accent), toRgb(success), toRgb(danger));
    m_darkTheme = dark;
    m_hostThemeApplied = true;
    if (m_session) m_session->setTheme(theme);
    emit themeChanged();
    refresh();
}

void TerminalItem::resetView() {
    if (!m_session) return;
    bool changed = false;
    const auto selectionSnap = latestPublishedSnapshot(m_session, m_snap);
    if (snapshotHasSelection(selectionSnap.get())) {
        m_session->clearSelection();
        changed = true;
    }
    if (m_snap && !m_snap->scrollbar.at_bottom) {
        m_session->scroll(ScrollOp::bottom());
        changed = true;
    }
    if (changed) refresh();
}

void TerminalItem::updateHover(const QPointF &itemPos, Qt::KeyboardModifiers mods) {
    if (!m_session || !m_snap) {
        clearHover();
        return;
    }
    const bool alt = mods & Qt::AltModifier;
    if (alt) {
        clearHover();
        return;
    }
    const QPoint cell = cellAt(itemPos);
    const uint16_t col =
        static_cast<uint16_t>(qBound(0, cell.x(), qMax(0, static_cast<int>(m_snap->cols) - 1)));
    const uint16_t row =
        static_cast<uint16_t>(qBound(0, cell.y(), qMax(0, static_cast<int>(m_snap->rows) - 1)));
    // 廉价拒绝：普通空白/标点格（非 OSC8 超链接格）不可能是链接起始，直接
    // 跳过缓存 key 构造与逻辑行扫描——mouse tracking 高频移动主路径零分配。
    const TerminalRow *hoverRow =
        row < m_snap->screen_rows.size() ? m_snap->screen_rows[row].get() : nullptr;
    const bool hyperlinked = hoverRow && col < hoverRow->cells.size() &&
                             hoverRow->cells[col].flags.contains(CellFlags::Hyperlink);
    if (!hyperlinked && TerminalLinks::cellIsPlainStop(*m_snap, col, row)) {
        clearHover();
        return;
    }
    const bool primary = mods & Qt::ControlModifier;
    const bool shift = mods & Qt::ShiftModifier;
    const auto resolver = snapshotLinkResolver(m_snap);
    const std::vector<LinkRun> runs = m_hoverCache.spans(*m_snap, col, row, resolver);
    if (runs.empty()) {
        clearHover();
        return;
    }
    const bool follow = primary || (shift && TerminalLinks::isUrlAt(*m_snap, col, row, resolver));
    // 同一链接内横向移动：runs 相同，下划线无需重建帧（指针形状单独跟随）
    const bool changed = m_hoverFollow != follow || m_hoverRuns != runs;
    m_hoverCol = col;
    m_hoverRow = row;
    m_hoverFollow = follow;
    m_hoverRuns = runs;
    const bool wantPointer = follow;
    if (wantPointer != m_pointerCursor) {
        m_pointerCursor = wantPointer;
        if (wantPointer)
            setCursor(QCursor(Qt::PointingHandCursor));
        else
            setCursor(QCursor(Qt::IBeamCursor));
    }
    if (changed) refresh();
}

void TerminalItem::clearHover() {
    if (m_hoverCol == -1 && m_hoverRuns.empty() && !m_pointerCursor) return;
    m_hoverCol = -1;
    m_hoverRow = -1;
    m_hoverFollow = false;
    m_hoverRuns.clear();
    if (m_pointerCursor) {
        m_pointerCursor = false;
        unsetCursor();
    }
    refresh();
}

void TerminalItem::showContextMenu(const QPointF &itemPos) {
    // 菜单壳在 QML（Steer/TerminalSheet.qml 的 StyledMenu，拒绝 Qt Widgets 的
    // QMenu 路线）：C++ 只按当前快照决定 Copy 可用性并把点击坐标交给 QML 弹出。
    const auto menuSnap = latestPublishedSnapshot(m_session, m_snap);
    const bool canCopy = m_session && snapshotHasSelection(menuSnap.get());
    if (m_contextMenuCanCopy != canCopy) {
        m_contextMenuCanCopy = canCopy;
        emit contextMenuChanged();
    }
    emit contextMenuRequested(itemPos.x(), itemPos.y());
}

void TerminalItem::invokeContextMenuAction(const QString &actionId) {
    if (!m_session) return;
    if (actionId == QLatin1String("copy")) {
        if (!m_session->hasSelection()) return;
        const QString text = m_session->selectionText();
        const QString html = m_session->selectionHtml();
        if (QGuiApplication::clipboard()) {
            if (!html.isEmpty()) {
                auto *mime = steer::boundary::qt::createQt<QMimeData>();
                mime->setText(text);
                mime->setHtml(html);
                QGuiApplication::clipboard()->setMimeData(mime);
            } else {
                QGuiApplication::clipboard()->setText(text);
            }
        }
    } else if (actionId == QLatin1String("paste")) {
        pasteFromClipboard();
    } else if (actionId == QLatin1String("select-all")) {
        m_session->selectAll();
        refresh();
    } else if (actionId == QLatin1String("find")) {
        openFind();
    } else if (actionId == QLatin1String("clear")) {
        m_session->clear_scrollback();
        refresh();
    }
}

QPoint TerminalItem::viewportCellForEdge(int dir) const {
    const int rows = m_snap ? qMax(1, static_cast<int>(m_snap->rows)) : qMax(1, m_rows);
    const int x = qBound(0, m_dragCell.x(), qMax(0, m_cols - 1));
    const int y = dir < 0 ? 0 : rows - 1;
    return QPoint(x, y);
}
