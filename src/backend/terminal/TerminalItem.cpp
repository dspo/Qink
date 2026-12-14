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
#include <QMimeData>
#include <QMouseEvent>
#include <QQuickWindow>
#include <QThread>
#include <QWheelEvent>
#include <QWindow>
#include <QtWidgets/QApplication>

#include <algorithm>

namespace {
// trace 用：沿父链找 terminalSheet 的 sheetId（区分多 sheet 时帧归属）
QString traceSheetId(QQuickItem *item)
{
    for (QQuickItem *p = item; p; p = p->parentItem()) {
        const QVariant v = p->property("sheetId");
        if (v.isValid())
            return v.toString();
    }
    return QStringLiteral("-");
}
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
    { Qt::Key_F13, GHOSTTY_KEY_F13, 0 },
    { Qt::Key_F14, GHOSTTY_KEY_F14, 0 },
    { Qt::Key_F15, GHOSTTY_KEY_F15, 0 },
    { Qt::Key_F16, GHOSTTY_KEY_F16, 0 },
    { Qt::Key_F17, GHOSTTY_KEY_F17, 0 },
    { Qt::Key_F18, GHOSTTY_KEY_F18, 0 },
    { Qt::Key_F19, GHOSTTY_KEY_F19, 0 },
    { Qt::Key_F20, GHOSTTY_KEY_F20, 0 },
    { Qt::Key_F21, GHOSTTY_KEY_F21, 0 },
    { Qt::Key_F22, GHOSTTY_KEY_F22, 0 },
    { Qt::Key_F23, GHOSTTY_KEY_F23, 0 },
    { Qt::Key_F24, GHOSTTY_KEY_F24, 0 },
    { Qt::Key_F25, GHOSTTY_KEY_F25, 0 },
    { Qt::Key_Print, GHOSTTY_KEY_PRINT_SCREEN, 0 },
    { Qt::Key_ScrollLock, GHOSTTY_KEY_SCROLL_LOCK, 0 },
    { Qt::Key_Pause, GHOSTTY_KEY_PAUSE, 0 },
    { Qt::Key_Menu, GHOSTTY_KEY_CONTEXT_MENU, 0 },
    { Qt::Key_Help, GHOSTTY_KEY_HELP, 0 },
    { Qt::Key_CapsLock, GHOSTTY_KEY_CAPS_LOCK, 0 },
    { Qt::Key_NumLock, GHOSTTY_KEY_NUM_LOCK, 0 },
    // 修饰键（按物理键位写；macOS 交换在 mapKey 出口补偿）。AltGr 是物理
    // 右 Alt（Windows/Linux 的布局切换键；Windows 上按下时 Qt 同时置
    // Ctrl+Alt 修饰位），键位语义即 ALT_RIGHT
    { Qt::Key_Shift, GHOSTTY_KEY_SHIFT_LEFT, 0 },
    { Qt::Key_Control, GHOSTTY_KEY_CONTROL_LEFT, 0 },
    { Qt::Key_Alt, GHOSTTY_KEY_ALT_LEFT, 0 },
    { Qt::Key_Meta, GHOSTTY_KEY_META_LEFT, 0 },
    { Qt::Key_AltGr, GHOSTTY_KEY_ALT_RIGHT, 0 },
    { Qt::Key_Henkan, GHOSTTY_KEY_CONVERT, 0 },
    { Qt::Key_Muhenkan, GHOSTTY_KEY_NON_CONVERT, 0 },
};

// 小键盘（KeypadModifier 区分主区同键位）：Qt 把小键盘数字/运算键报成主区
// 逻辑键 + KeypadModifier（macOS 连方向键也带该位——查表落空即回主区映射，
// 方向键不受影响）。legacy 模式下库把 keypad 键按非 keypad 等价键编码
//（kitty 规范 Legacy functional keys 一节），disambiguate 下按 NUMPAD 专属
// 号编码——表只负责把物理键位交对，编码形态由库按当前模式决定
struct QtKeypadMapEntry
{
    Qt::Key qt;
    GhosttyKey key;
    uint32_t codepoint; // 小键盘字面（与主区同字符）
};

constexpr QtKeypadMapEntry kQtKeypadTable[] = {
    { Qt::Key_0, GHOSTTY_KEY_NUMPAD_0, uint32_t('0') },
    { Qt::Key_1, GHOSTTY_KEY_NUMPAD_1, uint32_t('1') },
    { Qt::Key_2, GHOSTTY_KEY_NUMPAD_2, uint32_t('2') },
    { Qt::Key_3, GHOSTTY_KEY_NUMPAD_3, uint32_t('3') },
    { Qt::Key_4, GHOSTTY_KEY_NUMPAD_4, uint32_t('4') },
    { Qt::Key_5, GHOSTTY_KEY_NUMPAD_5, uint32_t('5') },
    { Qt::Key_6, GHOSTTY_KEY_NUMPAD_6, uint32_t('6') },
    { Qt::Key_7, GHOSTTY_KEY_NUMPAD_7, uint32_t('7') },
    { Qt::Key_8, GHOSTTY_KEY_NUMPAD_8, uint32_t('8') },
    { Qt::Key_9, GHOSTTY_KEY_NUMPAD_9, uint32_t('9') },
    { Qt::Key_Plus, GHOSTTY_KEY_NUMPAD_ADD, uint32_t('+') },
    { Qt::Key_Minus, GHOSTTY_KEY_NUMPAD_SUBTRACT, uint32_t('-') },
    { Qt::Key_Asterisk, GHOSTTY_KEY_NUMPAD_MULTIPLY, uint32_t('*') },
    { Qt::Key_Slash, GHOSTTY_KEY_NUMPAD_DIVIDE, uint32_t('/') },
    { Qt::Key_Period, GHOSTTY_KEY_NUMPAD_DECIMAL, uint32_t('.') },
    // 小键盘回车：Qt::Key_Enter 本就是小键盘位（Key_Return 是主区回车）；
    // 功能键无字面 codepoint（编码器按 kitty 功能键表推导）
    { Qt::Key_Enter, GHOSTTY_KEY_NUMPAD_ENTER, 0 },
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

// Qt 鼠标按钮 → 编码器按钮：左/中/右直映；Qt 的 back/forward 侧键落
// EIGHT/NINE（xterm SGR 协议按钮 8/9——FOUR/FIVE 已被垂直滚轮占用，
// SIX/SEVEN 是水平滚轮）。表外按钮回 UNKNOWN（motion 语义，零输出）
GhosttyMouseButton TerminalItem::mapMouseButton(Qt::MouseButton button)
{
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
bool isProducedText(const QString &text)
{
    if (text.isEmpty())
        return false;
    for (const QChar &ch : text) {
        if (ch.category() == QChar::Other_Control)
            return false;
    }
    return true;
}

// 文本首字符的码点（代理对合一；空串 0）——与 unshifted 码点比对用
uint32_t firstCodepoint(const QString &text)
{
    const QStringView view(text);
    if (view.isEmpty())
        return 0;
    const char16_t first = view.front().unicode();
    if (QChar::isHighSurrogate(first) && view.size() > 1
            && QChar::isLowSurrogate(view[1].unicode())) {
        return QChar::surrogateToUcs4(first, view[1].unicode());
    }
    return first;
}
} // namespace

// ---- Qt 键事件 → 编码事件（纯函数；keypad 分流/文本消费判定都在这里，
// 事件处理器只投递）----
TerminalSession::TerminalKeyEvent TerminalItem::mapKeyEvent(
    GhosttyKeyAction action, const QKeyEvent &event, bool preeditActive)
{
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
    const QString layoutText =
        action == GHOSTTY_KEY_ACTION_RELEASE ? QString() : event.text();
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
        const bool altGr = (qtMods & Qt::GroupSwitchModifier) != 0
            || ((out.mods & GHOSTTY_MODS_CTRL) && (out.mods & GHOSTTY_MODS_ALT));
        if (altGr)
            out.consumedMods |= out.mods & (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT);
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
        if ((out.mods & ~out.consumedMods) == GHOSTTY_MODS_SHIFT
                && firstCodepoint(layoutText) != out.unshiftedCodepoint)
            out.consumedMods |= GHOSTTY_MODS_SHIFT;
    }
    return out;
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
    // 全按键：左键点击获焦 + 选区手势；中/右/侧键进 TUI 跟踪模式编码
    //（无跟踪时编码器零输出，事件吞掉不向上传播）
    setAcceptedMouseButtons(Qt::LeftButton | Qt::MiddleButton | Qt::RightButton
                            | Qt::BackButton | Qt::ForwardButton);
    // TUI any-event 跟踪（vim/htop 的无按键移动上报）；有按键拖拽走
    // mouseMoveEvent，按下期间 Quick 不投 hover，不会双发
    setAcceptHoverEvents(true);

    m_session = new TerminalSession(this);
    // sheet 终止契约与自检探针的透传通道（exited 是 done() 的前置）；failed
    // 是 spawn 失败的唯一告知面（started 永远不来），QML 落 startError 文案
    connect(m_session, &TerminalSession::started, this, &TerminalItem::started);
    connect(m_session, &TerminalSession::exited, this, &TerminalItem::exited);
    connect(m_session, &TerminalSession::failed, this, &TerminalItem::failed);
    connect(m_session, &TerminalSession::titleChanged, this, [this](const QString &title) {
        if (m_title == title)
            return;
        m_title = title;
        emit titleChanged();
    });
    // 帧内容入口一律走 refresh()（GUI 线程 polish 建帧），不直接 update()
    connect(m_session, &TerminalSession::frameReady, this, &TerminalItem::refresh);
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
    // objectName 是自检的回归探针（TERMINAL_SHEET 组）：真窗（threaded
    // render loop）下旧管线在渲染线程建帧，QTimer::start 报「Timers cannot
    // be started from another thread」、节拍器从未跑起来（光标常亮不闪）；
    // 本机化的断言只有真窗才区分，offscreen 两种管线都能过
    m_blinkTimer->setObjectName("terminalBlinkTimer");
    connect(m_blinkTimer, &QTimer::timeout, this, [this] {
        m_cursorBlinkOn = !m_cursorBlinkOn;
        refresh();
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
        if (qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE")) {
            qDebug().noquote() << QStringLiteral("[term] debounce resize -> %1x%2 obj=%3 vis=%4 sheet=%5")
                .arg(m_cols).arg(m_rows)
                .arg(reinterpret_cast<quintptr>(this), 0, 16).arg(isVisible())
            .arg(traceSheetId(this));
        }
        m_session->resize(m_cols, m_rows);
        refresh();
    });

    // start 的网格下限兜底（kStartupFallbackMs）：请求挂起期间网格迟迟不达
    // 下限（窗口未就位/极小分屏），到点按当前网格强起；网格先达下限则
    // startPendingSession 提前消费并停表
    m_startSettle = new QTimer(this);
    m_startSettle->setSingleShot(true);
    m_startSettle->setInterval(kStartupSettleMs);
    connect(m_startSettle, &QTimer::timeout, this, [this] {
        if (m_startRequested)
            startPendingSession();
    });
    m_startFallback = new QTimer(this);
    m_startFallback->setSingleShot(true);
    m_startFallback->setInterval(kStartupFallbackMs);
    connect(m_startFallback, &QTimer::timeout, this, [this] {
        if (m_startRequested)
            startPendingSession();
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
        // mode 1004 焦点上报的第二路：窗口活动态翻转（后台窗口里的终端
        // sheet 不得抢报 CSI I，见 updateFocusReporting）。窗口失活时 Qt
        // 保留 item 的 activeFocus，只靠 activeFocusChanged 探不到
        connect(window, &QWindow::activeChanged, this,
                &TerminalItem::updateFocusReporting);
        connect(window, &QQuickWindow::sceneGraphInitialized, this,
                &TerminalItem::checkSoftwareBackend, Qt::UniqueConnection);
    });

    applyFontMetrics();
    syncGridSize();
}

TerminalItem::~TerminalItem() = default;

// ---- 帧管线（两相）：refresh → polish → updatePolish 建帧（GUI 线程）→
// updatePaintNode 收帧（渲染线程）----

void TerminalItem::refresh()
{
    // 隐藏不建帧：polish() 会顺带请求窗口出帧，后台页签的终端持续输出时
    // 不能让它每批输出都把窗口叫醒。积压的变更由 ItemVisibleHasChanged
    // 回场时的一次 polish 兜住（那一次无条件重建）
    if (!isVisible())
        return;
    polish();
}

void TerminalItem::updatePolish()
{
    QQuickItem::updatePolish();
    // polish 排队期间被隐藏：这一轮跳过，回场时补建
    if (!isVisible())
        return;
    rebuildFrame();
    // 帧就绪才让渲染线程来取：单独的 update() 只会再贴一遍旧 m_frame
    update();
}

void TerminalItem::rebuildFrame()
{
    // 结构护栏：vt 快照读取、atlas shaping/光栅化、QTimer 启停、
    // updateInputMethod 全是 GUI 线程私有事，本函数只许 updatePolish 进来
    const bool onGuiThread = QThread::currentThread() == thread();
    Q_ASSERT(onGuiThread);
    Q_UNUSED(onGuiThread); // release 构建断言被编译掉

    // 上一帧的 atlas 位图句柄先放手：下面的光栅化要写 atlas，握着共享引用
    // 会让 QImage 写时复制把整幅 atlas 拷一遍
    m_atlasImage = QImage();
    TerminalFrameData frame;
    if (buildTerminalFrame(m_session->renderState(), &m_atlas, &frame, frameOptions())) {
        if (qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE")
            && (frame.cols != m_frame.cols || frame.rows != m_frame.rows)) {
            qDebug().noquote() << QStringLiteral("[term] frame grid %1x%2 -> %3x%4 dpr=%5 obj=%6 vis=%7 sheet=%8")
                .arg(m_frame.cols).arg(m_frame.rows).arg(frame.cols).arg(frame.rows)
                .arg(devicePixelRatio())
                .arg(reinterpret_cast<quintptr>(this), 0, 16).arg(isVisible())
            .arg(traceSheetId(this));
        }
        consumeFrame(frame);
        m_frame = frame;
    }
    // 帧为空（session 未就绪）时保留上一帧（或初始空帧 = 只画整幅背景）。
    // atlas 快照无论建帧成败都重新取：configure 重置后旧 UV 整体作废，
    // 下一帧一定重建，纹理必须先跟上
    m_atlasImage = m_atlas.image();
    m_atlasVersion = m_atlas.version();
    // 当帧的 DPR 随帧入库：updatePaintNode（渲染线程）只读成员，不回读窗口
    // 属性（devicePixelRatio 的回退分支会查 window）——与帧的格子尺寸同源
    m_frameDpr = devicePixelRatio();
}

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
        syncBlinkTimer();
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
    refresh();      // 建帧格原点随 padding 平移
}

QSGNode *TerminalItem::updatePaintNode(QSGNode *oldNode, UpdatePaintNodeData *)
{
    auto *node = static_cast<TerminalFrameNode *>(oldNode);
    if (!node)
        node = new TerminalFrameNode;
    // 只搬运不可变帧：m_frame 与 atlas 快照是 GUI 线程在 updatePolish 建好的
    //（GUI 此刻被阻塞，只读安全）。这里不读 vt 快照、不碰 atlas、不启停
    // 计时器——真实窗口下本函数在渲染线程（Qt 文档契约）。帧为空（session
    // 未就绪）时节点只画整幅背景
    node->setFrame(m_frame, window(), QSizeF(width(), height()), m_frameDpr,
                   m_atlasImage, m_atlasVersion);
    return node;
}

void TerminalItem::start(const QString &shellPath, const QString &cwd)
{
    // 已交给 session 的请求不接新参（session 契约一实例一起，重启由上层
    // 新建实例）；挂起中的重复调用只更新参数，兜底计时以首个请求起算
    if (m_sessionStartSent)
        return;
    m_pendingShellPath = shellPath;
    m_pendingCwd = cwd;
    m_startRequested = true;
    syncGridSize(); // 网格已达下限则立即起，否则挂起
    // 兜底只武装在挂起路径上：已放行（挂起被消费）不付 2s 延迟
    if (m_startRequested && !m_startFallback->isActive())
        m_startFallback->start();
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
    refresh(); // atlas 重配：旧 UV 整体作废，必须重建帧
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
    // 诊断逃生舱（同 STEER_METRICS_DUMP 先例）：resize 链逐跳落日志，现场
    // 「屏随边缘平移 / 右缘擦除」一类问题靠它定位断在哪一跳
    if (qEnvironmentVariableIsSet("STEER_TERMINAL_TRACE")) {
        qDebug().noquote() << QStringLiteral("[term] syncGrid item=%1x%2 dpr=%3 cell=%4x%5 -> %6x%7 (was %8x%9) obj=%10 vis=%11 sheet=%12")
            .arg(width()).arg(height()).arg(dpr)
            .arg(m_atlas.cellWidth()).arg(m_atlas.cellHeight())
            .arg(cols).arg(rows).arg(m_cols).arg(m_rows)
            .arg(reinterpret_cast<quintptr>(this), 0, 16).arg(isVisible())
            .arg(traceSheetId(this));
    }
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
            refresh();
        } else {
            // 后续变化一律 trailing debounce：连续拖拽每帧都落 vt reflow +
            // ConPTY 整屏重排是真实成本，停手 80ms 后落定一次（期间渲染器
            // 用旧格子数 + 新像素尺寸 letterbox/裁剪，不空等）
            m_resizeDebounce->start();
        }
    }
    // 启动防线（start 请求挂起中）：网格达下限即起；几何已到但网格不足
    // 下限，等网格稳定 kStartupSettleMs 再按当前网格起（期间几何/网格一变
    // 就重进本函数重计）；几何未到（折算出的 1×1 只是占位）只等，上限归
    // m_startFallback
    if (m_startRequested) {
        if (m_cols >= kStartupMinCols && m_rows >= kStartupMinRows)
            startPendingSession();
        else if (width() > 0 && height() > 0)
            m_startSettle->start();
    }
}

// start 请求的落点（网格达下限 / 小网格稳定 / 兜底到点共用）：
// m_sessionStartSent 防重复（session 契约一实例一起）；网格用当前
// cols/rows——后两条路径允许小于下限（钳到 ≥1：度量未就位的 0 会被 session
// 判非法尺寸直接 failed）
void TerminalItem::startPendingSession()
{
    if (!m_startRequested || m_sessionStartSent)
        return;
    m_startRequested = false;
    m_sessionStartSent = true;
    m_startSettle->stop();
    m_startFallback->stop();
    const QByteArray shellEnv = qgetenv("SHELL");
    const QString shell = m_pendingShellPath.isEmpty()
        ? (shellEnv.isEmpty() ? QLatin1String(kFallbackShell)
                              : QString::fromLocal8Bit(shellEnv))
        : m_pendingShellPath;
    m_session->start(shell, m_pendingCwd, {}, (std::max)(1, m_cols),
        (std::max)(1, m_rows));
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
    if (!m_cursorBlinking || !isVisible())
        return;
    // 击键即「用户在看」：亮起并重新计时（半周期从现在起算）
    const bool wasOn = m_cursorBlinkOn;
    m_cursorBlinkOn = true;
    m_blinkTimer->start();
    if (!wasOn)
        refresh(); // 光标正处在灭的半周期：立刻亮起，不等下一次计时翻转
}

void TerminalItem::syncBlinkTimer()
{
    const bool need = m_cursorBlinking && isVisible();
    if (need && !m_blinkTimer->isActive())
        m_blinkTimer->start();
    else if (!need && m_blinkTimer->isActive())
        m_blinkTimer->stop();
}

// mode 1004 有效焦点：active focus 是 item 内的焦点事实，窗口
// 活动态是宿主事实——Qt 在窗口失活时保留 activeFocus（焦点链不动，恢复
// 激活直接续用），单查 hasActiveFocus 会让后台窗口里的终端在程序开了
// 1004 后继续抢报 CSI I/O。两路变化沿（activeFocusChanged /
// 窗口 activeChanged）都汇到本出口，变化才发
void TerminalItem::updateFocusReporting()
{
    const bool focused =
        hasActiveFocus() && window() && window()->isActive();
    if (int(focused) == m_reportedFocus)
        return;
    m_reportedFocus = int(focused);
    if (m_session)
        m_session->sendFocus(focused);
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

#if defined(Q_OS_MACOS)
// 物理 ⌃V 的合成事件（⌘V 图片转发的编码源）。macOS 的物理 ⌃ 报
// MetaModifier（mapModifiers 同源平台事实），⌘V 事件本身（SUPER+V）直接
// 投会被标成 SUPER 而失去 ⌃V 语义，必须换事件重投
QKeyEvent physicalCtrlV(QEvent::Type type)
{
    return QKeyEvent(type, Qt::Key_V, Qt::MetaModifier);
}
#endif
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
        m_session->sendKey({ .action = GHOSTTY_KEY_ACTION_PRESS,
            .key = GHOSTTY_KEY_C,
            .mods = GHOSTTY_MODS_CTRL,
            .unshiftedCodepoint = unshiftedCodepoint(Qt::Key_C) });
        restartCursorBlink();
        m_consumedShortcut = shortcut;
        event->accept();
        return;
#else
        // 非 macOS：Ctrl+Shift+C 无选区不接管，回落普通编码
        break;
#endif
    case ClipboardShortcut::Paste: {
        QClipboard *clipboard = QGuiApplication::clipboard();
        const QString clipboardText = clipboard->text();
#if defined(Q_OS_MACOS)
        // 图片-only 剪贴板（无文本有图）：没有文本可粘，改投一对物理 ⌃V
        //（press+release 成对、同次 ⌘V 内发完）——Claude Code 一类 TUI 的
        // 图片粘贴触发键是 control+v（⌘V 不触发；kitty 协议下编码
        // CSI 118;5u，legacy 0x16）。⌘V 自身的 release 走下方的
        // m_consumedShortcut 记账对称吞掉，不必另记转发态
        const QMimeData *mime = clipboardText.isEmpty() ? clipboard->mimeData()
                                                        : nullptr;
        if (mime && mime->hasImage()) {
            QKeyEvent ctrlVPress = physicalCtrlV(QEvent::KeyPress);
            QKeyEvent ctrlVRelease = physicalCtrlV(QEvent::KeyRelease);
            sendKeyEvent(GHOSTTY_KEY_ACTION_PRESS, &ctrlVPress);
            sendKeyEvent(GHOSTTY_KEY_ACTION_RELEASE, &ctrlVRelease);
            restartCursorBlink();
            m_consumedShortcut = shortcut;
            event->accept();
            return;
        }
#endif
        if (!clipboardText.isEmpty())
            m_session->pasteText(clipboardText);
        restartCursorBlink();
        m_consumedShortcut = shortcut;
        event->accept();
        return;
    }
    case ClipboardShortcut::SelectAll:
        m_session->selectAll();
        refresh(); // 选区高亮（frameReady 不代劳：选区不弄脏 vt 格子）
        restartCursorBlink();
        m_consumedShortcut = shortcut;
        event->accept();
        return;
    case ClipboardShortcut::None:
        break;
    }

    m_consumedShortcut = ClipboardShortcut::None;
    // 普通击键清选区（主流终端语义）；纯修饰键不清——组合键里的修饰键
    // 按下不该把刚选好的内容擦掉。有选区才清（清空操作本身要刷一次快照）
    if (!isModifierKey(static_cast<Qt::Key>(event->key())) && m_session->hasSelection()) {
        m_session->clearSelection();
        refresh(); // 选区高亮退出
    }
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
    // 映射决策全在纯函数（keypad 分流/修饰/文本消费）；无键位又无文本的
    // 事件（纯布局热键等）不投递。preedit（IME 组合）活动期间的事件打
    // composing 标，由 sendKey 在边界拒收：那些键属于输入法通道，编码进
    // Pty 会双份输入（shell 同时收到组合确认与裸按键）；commit 文本走
    // inputMethodEvent 的键盘同路径（不带 composing 标），不受影响
    const TerminalSession::TerminalKeyEvent key =
        mapKeyEvent(action, *event, /*preeditActive=*/!m_preeditText.isEmpty());
    if (key.key == GHOSTTY_KEY_UNIDENTIFIED && key.utf8.isEmpty())
        return;
    m_session->sendKey(key);
}

// ---- 鼠标 / 滚轮（sendMouse 编码 + 选区手势，PR4b）----
// 全按键进编码：左/中/右/侧键 press/release 走 TUI 跟踪模式
// 编码（同一格原点坐标与 padding 折算；无跟踪时编码器零输出，事件只吞掉
// 不传播）；选区手势保持左键专属

void TerminalItem::mousePressEvent(QMouseEvent *event)
{
    forceActiveFocus(); // 点击获焦（焦点策略语义的显式兜底；全按键一致）
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const GhosttyMouseButton button = mapMouseButton(event->button());
    if (button != GHOSTTY_MOUSE_BUTTON_LEFT) {
        // 非左键：只编码（中/右/侧键），不做选区手势
        if (button != GHOSTTY_MOUSE_BUTTON_UNKNOWN) {
            m_session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, button,
                                 mapModifiers(event->modifiers()), device,
                                 gridSurfaceSize(), cellPixelSize());
        }
        event->accept();
        return;
    }
    const QPoint cell = cellAt(pos);
    // TUI 跟踪模式编码（跟踪关闭时编码器零输出，静默无害）；坐标一律
    // 格原点系（减 padding）
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, button,
                         mapModifiers(event->modifiers()), device,
                         gridSurfaceSize(), cellPixelSize());
    // 选区手势：press 建锚点（同一位置连击由手势识别为双击词/三击行）。
    // 选区不弄脏 vt 格子（frameReady 不代劳），帧内容变了要自己请求重建
    m_session->selectionPress(cell.x(), cell.y(), qint64(event->timestamp()), device);
    refresh();
    event->accept();
}

void TerminalItem::mouseReleaseEvent(QMouseEvent *event)
{
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const GhosttyMouseButton button = mapMouseButton(event->button());
    if (button != GHOSTTY_MOUSE_BUTTON_LEFT) {
        if (button != GHOSTTY_MOUSE_BUTTON_UNKNOWN) {
            m_session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, button,
                                 mapModifiers(event->modifiers()), device,
                                 gridSurfaceSize(), cellPixelSize());
        }
        event->accept();
        return;
    }
    const QPoint cell = cellAt(pos);
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, button,
                         mapModifiers(event->modifiers()), device,
                         gridSurfaceSize(), cellPixelSize());
    m_session->selectionRelease(cell.x(), cell.y());
    event->accept();
}

void TerminalItem::mouseMoveEvent(QMouseEvent *event)
{
    const Qt::MouseButtons dragButtons = Qt::LeftButton | Qt::MiddleButton
        | Qt::RightButton | Qt::BackButton | Qt::ForwardButton;
    if (!(event->buttons() & dragButtons)) {
        event->accept();
        return;
    }
    const QPointF pos = event->position();
    const QPointF device = gridDevicePos(pos);
    const QSizeF surface = gridSurfaceSize();
    // 拖拽 motion：按键状态由 ANY_BUTTON_PRESSED 携带（press 已计入）
    m_session->sendMouse(GHOSTTY_MOUSE_ACTION_MOTION, GHOSTTY_MOUSE_BUTTON_UNKNOWN,
                         mapModifiers(event->modifiers()), device, surface,
                         cellPixelSize());
    // 选区拖拽仍是左键专属（中/右键拖拽只上报 motion）
    if (event->buttons() & Qt::LeftButton) {
        const QPoint cell = cellAt(pos);
        m_session->selectionDrag(cell.x(), cell.y(), qint64(event->timestamp()),
                                 device, surface.width(), surface.height());
        refresh(); // 选区高亮变了（frameReady 不代劳，见 mousePressEvent）
    }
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
    const QPoint angle = event->angleDelta();
    const QPointF device = gridDevicePos(event->position());
    const QSizeF surface = gridSurfaceSize();
    // 水平滚轮（angleX 主导的合成滚轮也落这里——垂直优先，两轴都非零时
    // 走下面的垂直分支）：跟踪模式 → button 6/7 press+release 对编码写
    // Pty；无跟踪时零动作（无本地横向滚回），事件照常消费
    if (angle.y() == 0 && angle.x() != 0) {
        const TerminalSession::MouseWheelFlow flow =
            angle.x() > 0 ? TerminalSession::MouseWheelFlow::Right
                          : TerminalSession::MouseWheelFlow::Left;
        m_session->sendMouseWheel(flow, mapModifiers(event->modifiers()), device,
                                  surface, cellPixelSize());
        event->accept();
        return;
    }
    const int angleY = angle.y();
    if (angleY == 0) {
        event->accept();
        return;
    }
    // 优先 TUI 跟踪模式（wheel → button 4/5 的 press+release 对）；编码
    // 零输出（tracking NONE）才落本地滚回
    if (m_session->sendMouseWheel(angleY > 0, mapModifiers(event->modifiers()),
                                  device, surface, cellPixelSize())) {
        // 滚轮被 TUI 接管 = TUI 滚它自己的视口（清屏重画，格子不动），
        // 文字锚定的选区会陈旧地钉在屏位。滚动即放弃阅读位置——与键盘
        // 滚动清选区（主流终端语义，keyPressEvent 同款）一致，滚轮转发
        // 也清。本地滚回分支不清：文字真实移动，选区随行
        if (m_session->hasSelection()) {
            m_session->clearSelection();
            refresh();
        }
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
        refresh(); // 滚动多半 dirty=FALSE，frameReady 不代劳，主动重建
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
            const bool hadSelection = m_session->hasSelection();
            m_session->clearSelection();
            if (hadSelection)
                refresh(); // 选区高亮退出
            // commit 串无键位（纯文本事件）：UNIDENTIFIED + utf8，编码器按
            // utf8 文本编码
            m_session->sendKey({ .action = GHOSTTY_KEY_ACTION_PRESS,
                .key = GHOSTTY_KEY_UNIDENTIFIED,
                .utf8 = utf8 });
            restartCursorBlink();
        }
    }
    if (m_preeditText != event->preeditString()) {
        m_preeditText = event->preeditString();
        refresh(); // preedit overlay 是帧的一部分（frameOptions）
    }
    event->accept();
}
