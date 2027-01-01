// input_test：终端输入统一批 headless 回归（focus 上报 / 修饰的文本消费 /
// 小键盘物理键位 / 键表扩充 / 全按键鼠标 + 水平滚轮 / RESET 回调 /
// TERMINFO_NAME / IME 组合守卫）。
// 纯离屏 QGuiApplication（offscreen，绝不打开窗口）：合成 QKeyEvent /
// QInputMethodEvent 直投纯映射函数与 TerminalItem，闭环断言走真 PTY
//（cat -v 逐字节回显，session_test 同款夹具）。
// vendored 编码器的行为先经探针钉死（直连观察，2026-12 探针记录）：
//   * Shift：legacy 下 Shift+A → "A"、Shift+Space → 0x20；kitty
//     disambiguate 下**不标 consumed** 时 Shift+A 是 CSI 97;2u（不是文本
//     "A"——开了 kitty 协议的 TUI 里大写字母全打不出来），标了才是 "A"；
//     Shift+Space 不标是 CSI 32;2u（与 kitty 一致，应用能绑 Shift+Space），
//     标了退化成 0x20（丢 Shift）。映射规则因此是「Shift 把字符变了才
//     算被文本消费」
//   * Option/AltGr 产文本：consumed mods 是 kitty 模式的必需通道（不带
//     consumed 则 CSI 97;3u 带着修饰上报）；legacy 模式的 ctrl 映射不采纳
//     consumed（mods=CA+consumed=CA+'@' → 0x00），故 sendKey 边界按
//     effective mods 掩码，掩后两模式皆送 "@" 原文
//   * C0 形态 text 污染 legacy（ctrl+c 带 "\x03" → CSI 3;5u）——映射层按
//     vendored set_utf8 契约剥控制字节，编码器用逻辑键推导
//   * keypad：带布局文本时 kitty 专属号不出现（NUMPAD_1+'1' → 0x31），
//     映射层丢文本后 legacy 落非 keypad 等价（0x31）、kitty1 落 CSI 57400u
// 逐条 PASS/FAIL，任一失败退出码非 0。
#include <QByteArray>
#include <QCoreApplication>
#include <QDeadlineTimer>
#include <QDir>
#include <QElapsedTimer>
#include <QEventLoop>
#include <QFileInfo>
#include <QGuiApplication>
#include <QInputMethodEvent>
#include <QKeyEvent>
#include <QProcessEnvironment>
#include <QStringList>
#include <QThread>
#include <QTimer>
#include <QVariantMap>
#include <cstdio>
#include <cstring>
#include <functional>
#include <utility>
#include <vector>

#include "Pty.h"
#include "TermProfile.h"
#include "TerminalItem.h"
#include "TerminalSession.h"

namespace {

constexpr int kGlobalWatchdogMs = 240 * 1000;
// 回显轮询预算（ms；消费走 QDeadlineTimer，不裸吃 int 超时参）
constexpr int kEchoPollBudgetMs = 8 * 1000;
// 夹具 stty -echo 生效的余量（首标记后的静默窗口，避免按键字节撞上
// 行纪律回显污染断言面）
constexpr int kFixtureSettleMs = 300;

int g_failures = 0;
int g_checks = 0;

void check(bool ok, const char *name, const QString &detail = {}) {
    ++g_checks;
    if (ok) {
        std::printf("PASS %s\n", name);
        return;
    }
    ++g_failures;
    const QByteArray bytes = detail.toUtf8();
    if (bytes.isEmpty())
        std::printf("FAIL %s\n", name);
    else
        std::printf("FAIL %s（%s）\n", name, bytes.constData());
}

// ---- 夹具 session（render_test 同款）：/bin/sh -c，started 同步发出 ----
struct FixtureSession {
    std::unique_ptr<TerminalSession> session;
    QByteArray echoed;  // 原始 PTY 输出字节（rawOutput 观测面）
    bool ok = false;
};

// beforeStart：在夹具起跑前先接信号。startFixture 要转事件循环等 started，起得快的
// sh（ubuntu 的 dash）会在返回前就把一闪而过的信号（OSC 标题）投递完，之后再接就漏。
FixtureSession startFixture(int cols, int rows, const char *cmd, const QString &cwd,
                            const QVariantMap &env,
                            const std::function<void(TerminalSession &)> &beforeStart = nullptr) {
    FixtureSession f;
    f.session = std::make_unique<TerminalSession>();
    bool started = false;
    QString failReason;
    QObject::connect(f.session.get(), &TerminalSession::started, [&started] { started = true; });
    QObject::connect(f.session.get(), &TerminalSession::failed,
                     [&failReason](const QString &reason) { failReason = reason; });
    QObject::connect(f.session.get(), &TerminalSession::rawOutput, f.session.get(),
                     [&f](const QByteArray &b) { f.echoed += b; });
    f.session->setRawOutputTap(true);
    if (beforeStart) beforeStart(*f.session);
    f.session->start(QStringLiteral("/bin/sh"), cwd, env, cols, rows,
                     {QStringLiteral("-c"), QString::fromUtf8(cmd)});
    QElapsedTimer startTimer;
    startTimer.start();
    while (!started && failReason.isEmpty() && !startTimer.hasExpired(5000)) {
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(5);
    }
    f.ok = started;
    if (!failReason.isEmpty()) qWarning("夹具启动失败：%s", qPrintable(failReason));
    return f;
}

// 轮询到夹具回显出现指定字节（事件循环保活；预算经 QDeadlineTimer）
bool waitForEcho(const FixtureSession &f, const QByteArray &needle,
                 QDeadlineTimer deadline = QDeadlineTimer(kEchoPollBudgetMs)) {
    while (!deadline.hasExpired()) {
        if (f.echoed.contains(needle)) return true;
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        QThread::msleep(10);
    }
    return f.echoed.contains(needle);
}

// 等夹具首标记（stty -echo 之前的 printf 落回读侧，证明夹具就绪）+ 静默
// 余量（stty 生效窗口）
bool waitForFixtureReady(const FixtureSession &f) {
    if (!waitForEcho(f, "R")) return false;
    QElapsedTimer settle;
    settle.start();
    while (!settle.hasExpired(kFixtureSettleMs))
        QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
    return true;
}

// 物理 ⌃ 的 Qt 修饰位（macOS 位交换事实，TerminalItem::mapModifiers 同源）：
// 合成键事件要用它才能在测试里表达「物理 ctrl 组合」
Qt::KeyboardModifier qtPhysicalCtrl() {
#if defined(Q_OS_MACOS)
    return Qt::MetaModifier;
#else
    return Qt::ControlModifier;
#endif
}

// ---- 合成键事件 + 直连库编码器（矩阵组） ----

QKeyEvent keyPress(Qt::Key key, Qt::KeyboardModifiers mods, const QString &text) {
    return QKeyEvent(QEvent::KeyPress, key, mods, text);
}

// 库编码器直连编码（不经 TerminalSession，钉 vendored 默认行为）
QByteArray encodeDirect(uint8_t kittyFlags, GhosttyKeyAction action, GhosttyKey key, uint16_t mods,
                        uint16_t consumedMods, const char *utf8, uint32_t codepoint,
                        bool composing = false) {
    GhosttyKeyEncoder encoder = nullptr;
    GhosttyKeyEvent event = nullptr;
    ghostty_key_encoder_new(nullptr, &encoder);
    ghostty_key_event_new(nullptr, &event);
    ghostty_key_encoder_setopt(encoder, GHOSTTY_KEY_ENCODER_OPT_KITTY_FLAGS, &kittyFlags);
    ghostty_key_event_set_action(event, action);
    ghostty_key_event_set_key(event, key);
    ghostty_key_event_set_mods(event, mods);
    ghostty_key_event_set_consumed_mods(event, consumedMods);
    ghostty_key_event_set_unshifted_codepoint(event, codepoint);
    ghostty_key_event_set_composing(event, composing);
    if (utf8) ghostty_key_event_set_utf8(event, utf8, qstrlen(utf8));
    char buf[256];
    size_t written = 0;
    QByteArray out;
    if (ghostty_key_encoder_encode(encoder, event, buf, sizeof(buf), &written) == GHOSTTY_SUCCESS &&
        written > 0)
        out = QByteArray(buf, static_cast<int>(written));
    ghostty_key_event_free(event);
    ghostty_key_encoder_free(encoder);
    return out;
}

// 十六进制形态（断言失败时的观察值展示）
QString hexOf(const QByteArray &bytes) {
    QString out;
    for (char c : bytes)
        out += QStringLiteral("%1 ").arg(static_cast<uint8_t>(c), 2, 16, QLatin1Char('0'));
    return out.trimmed().toUpper();
}

void checkBytes(const char *name, const QByteArray &got, const QByteArray &want) {
    check(
        got == want, name,
        got == want ? QString() : QStringLiteral("got[%1] want[%2]").arg(hexOf(got), hexOf(want)));
}

void checkNoOutput(const char *name, const QByteArray &got) {
    check(got.isEmpty(), name, QStringLiteral("got[%1]").arg(hexOf(got)));
}

}  // namespace

int main(int argc, char *argv[]) {
    // 进程级兜底：未显式指定平台时强制 offscreen（render_test 同款）
    if (qEnvironmentVariableIsEmpty("QT_QPA_PLATFORM")) qputenv("QT_QPA_PLATFORM", "offscreen");
    QGuiApplication app(argc, argv);

    QTimer::singleShot(kGlobalWatchdogMs, &app, [] {
        std::printf("[FAIL] 全局看门狗超时（%d ms）\n", kGlobalWatchdogMs);
        QCoreApplication::exit(1);
    });

    // env 基底与 cwd 规范路径（session_test 同款）
    QVariantMap env;
    const QProcessEnvironment systemEnv = QProcessEnvironment::systemEnvironment();
    for (const QString &k : systemEnv.keys()) env.insert(k, systemEnv.value(k));
    const QString cwd = QFileInfo(QDir::tempPath()).canonicalFilePath();
    const QString cwdTitle = QFileInfo(cwd).fileName();

    // ---- 组 1：纯映射——keypad 物理键位 + 表扩充 ----
    {
        std::printf("---- 组 1：纯映射 keypad / 表扩充 ----\n");
        // KeypadModifier 在场 → NUMPAD_* 物理键位 + 小键盘字面
        const QKeyEvent kp1 = keyPress(Qt::Key_1, Qt::KeypadModifier, "1");
        const auto mapped1 = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS, kp1);
        check(mapped1.key == GHOSTTY_KEY_NUMPAD_1 &&
                  mapped1.unshiftedCodepoint == static_cast<uint32_t>('1'),
              "keypad 1（KeypadModifier）→ NUMPAD_1 + 字面 '1'");
        const QKeyEvent kpEnter = keyPress(Qt::Key_Enter, Qt::KeypadModifier, "\r");
        const auto mappedEnter = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS, kpEnter);
        check(mappedEnter.key == GHOSTTY_KEY_NUMPAD_ENTER, "keypad Enter → NUMPAD_ENTER");
        const QKeyEvent kpPeriod = keyPress(Qt::Key_Period, Qt::KeypadModifier, ".");
        check(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS, kpPeriod).key ==
                  GHOSTTY_KEY_NUMPAD_DECIMAL,
              "keypad . → NUMPAD_DECIMAL");
        const QKeyEvent kpPlus = keyPress(Qt::Key_Plus, Qt::KeypadModifier, "+");
        const auto mappedPlus = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS, kpPlus);
        check(mappedPlus.key == GHOSTTY_KEY_NUMPAD_ADD &&
                  mappedPlus.unshiftedCodepoint == static_cast<uint32_t>('+'),
              "keypad + → NUMPAD_ADD + 字面 '+'");
        // macOS 事实（Qt 文档）：方向键也带 KeypadModifier——不得被 keypad
        // 分流劫走
        const QKeyEvent kpArrow = keyPress(Qt::Key_Left, Qt::KeypadModifier, "");
        check(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS, kpArrow).key ==
                  GHOSTTY_KEY_ARROW_LEFT,
              "方向键（macOS 带 KeypadModifier）仍 → ARROW_LEFT");
        // 无 KeypadModifier 的同键位走主区（回归锚）
        check(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                        keyPress(Qt::Key_1, Qt::NoModifier, "1"))
                      .key == GHOSTTY_KEY_DIGIT_1,
              "主区 1（无 KeypadModifier）→ DIGIT_1");
        // keypad 键丢布局文本（kitty 专属号的前提，探针实证见文件头）
        check(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS, kp1).utf8.isEmpty(),
              "keypad 键的布局文本被剥（kitty 专属号前提）");

        // 表扩充
        check(TerminalItem::mapKey(Qt::Key_F13) == GHOSTTY_KEY_F13 &&
                  TerminalItem::mapKey(Qt::Key_F19) == GHOSTTY_KEY_F19 &&
                  TerminalItem::mapKey(Qt::Key_F25) == GHOSTTY_KEY_F25,
              "F13–F25 入表（抽查 F13/F19/F25）");
        bool f13to25Ok = true;
        for (int n = 13; n <= 25; ++n) {
            const Qt::Key qtKey = static_cast<Qt::Key>(Qt::Key_F1 + (n - 1));
            if (TerminalItem::mapKey(qtKey) !=
                static_cast<GhosttyKey>(static_cast<int>(GHOSTTY_KEY_F13) + (n - 13)))
                f13to25Ok = false;
        }
        check(f13to25Ok, "F13..F25 全表连续无漂移");
        check(TerminalItem::mapKey(Qt::Key_Print) == GHOSTTY_KEY_PRINT_SCREEN, "PrintScreen 入表");
        check(TerminalItem::mapKey(Qt::Key_ScrollLock) == GHOSTTY_KEY_SCROLL_LOCK,
              "ScrollLock 入表");
        check(TerminalItem::mapKey(Qt::Key_Pause) == GHOSTTY_KEY_PAUSE, "Pause 入表");
        check(TerminalItem::mapKey(Qt::Key_AltGr) == GHOSTTY_KEY_ALT_RIGHT,
              "AltGr（物理右 Alt）→ ALT_RIGHT");
        check(TerminalItem::mapMouseButton(Qt::MiddleButton) == GHOSTTY_MOUSE_BUTTON_MIDDLE &&
                  TerminalItem::mapMouseButton(Qt::RightButton) == GHOSTTY_MOUSE_BUTTON_RIGHT &&
                  TerminalItem::mapMouseButton(Qt::BackButton) == GHOSTTY_MOUSE_BUTTON_EIGHT &&
                  TerminalItem::mapMouseButton(Qt::ForwardButton) == GHOSTTY_MOUSE_BUTTON_NINE,
              "鼠标按钮映射：中/右直映，侧键 back/forward 落 8/9（滚轮 4/5、"
              "水平 6/7 不冲突）");
    }

    // ---- 组 2：纯映射——修饰的文本消费判定 ----
    {
        std::printf("---- 组 2：Shift / AltGr·Option 的文本消费 ----\n");
        // Shift+Space：文本与 unshifted 同字，Shift 没被消费——照常上报
        //（legacy 0x20、kitty disambiguate CSI 32;2u）
        const auto shiftSpace = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Space, Qt::ShiftModifier, " "));
        check(shiftSpace.key == GHOSTTY_KEY_SPACE && shiftSpace.mods == GHOSTTY_MODS_SHIFT &&
                  shiftSpace.consumedMods == 0 && shiftSpace.unshiftedCodepoint == 0x20,
              "Shift+Space：Shift 未消费（文本同字），字面 0x20");
        // Shift+A：Shift 把字符变了 → 被文本消费（不标则 kitty 下是
        // CSI 97;2u，大写字母打不出来）
        const auto shiftA = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                      keyPress(Qt::Key_A, Qt::ShiftModifier, "A"));
        check(shiftA.mods == GHOSTTY_MODS_SHIFT && shiftA.consumedMods == GHOSTTY_MODS_SHIFT &&
                  shiftA.unshiftedCodepoint == static_cast<uint32_t>('a') && shiftA.utf8 == "A",
              "Shift+A：Shift 记入 consumedMods，字面 'a'、文本 \"A\"");
        // 上档符号同理（US 布局 Shift+1 → "!"）
        const auto shift1 = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                      keyPress(Qt::Key_1, Qt::ShiftModifier, "!"));
        check(shift1.consumedMods == GHOSTTY_MODS_SHIFT && shift1.utf8 == "!",
              "Shift+1（\"!\"）：Shift 记入 consumedMods");
        // 无文本的 Shift 组合不消费：Shift+Left 要带着 Shift 上报
        const auto shiftLeft = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Left, Qt::ShiftModifier, ""));
        check(shiftLeft.mods == GHOSTTY_MODS_SHIFT && shiftLeft.consumedMods == 0,
              "Shift+Left（无文本）：Shift 不消费");
        // 别的真修饰还在场时不消费 Shift：⌃⇧A 必须带着 Shift 编码
        const auto ctrlShiftA = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_A, qtPhysicalCtrl() | Qt::ShiftModifier, "A"));
        check(ctrlShiftA.mods == (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_SHIFT) &&
                  ctrlShiftA.consumedMods == 0,
              "⌃⇧A：Shift 不消费（组合的一部分）");
#if defined(Q_OS_MACOS)
        // macOS Option 产字：ALT 被消费（kitty 规范 consumed 语义）。与
        // TerminalItem.cpp 的 Option 产字分支同在 Q_OS_MACOS 内——非 macOS 走
        // 下面的 #else（裸 ALT 不消费）。
        const auto optionA = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_A, Qt::AltModifier, QString(QChar(0xE5)) /* å */));
        check(optionA.mods == GHOSTTY_MODS_ALT && optionA.consumedMods == GHOSTTY_MODS_ALT &&
                  optionA.utf8 == QByteArray("\xC3\xA5"),
              "Option+A（\"å\"）：ALT 记入 consumedMods，文本原样");
        // Option+Shift+A（US 布局 "Å"）：Option 产字先消费 ALT，剩下只有
        // Shift 且字符变了 → 两个都消费，文本原样上屏
        const auto optionShiftA = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_A, Qt::AltModifier | Qt::ShiftModifier, QString(QChar(0xC5)) /* Å */));
        check(optionShiftA.mods == (GHOSTTY_MODS_ALT | GHOSTTY_MODS_SHIFT) &&
                  optionShiftA.consumedMods == (GHOSTTY_MODS_ALT | GHOSTTY_MODS_SHIFT) &&
                  optionShiftA.utf8 == QByteArray("\xC3\x85"),
              "Option+Shift+A（\"Å\"）：ALT|SHIFT 都记入 consumedMods");
        // macOS 没有 AltGr：Option 产字只消费 ALT，物理 ⌃ 是真修饰、保留
        const auto ctrlOptionQ = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Q, qtPhysicalCtrl() | Qt::AltModifier, "@"));
        check(ctrlOptionQ.consumedMods == GHOSTTY_MODS_ALT,
              "⌃⌥Q（文本 \"@\"）：只消费 ALT，CTRL 保留（macOS 无 AltGr）");
#else
        // AltGr：Ctrl+Alt + 布局产文本 → CTRL|ALT 消费（Windows 默认把
        // AltGr 报成 Ctrl+Alt；合成用物理 ⌃ 的平台修饰位）
        const auto altgrAt = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Q, qtPhysicalCtrl() | Qt::AltModifier, "@"));
        check(altgrAt.consumedMods == (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT) && altgrAt.utf8 == "@",
              "AltGr+Q（\"@\"）：CTRL|ALT 记入 consumedMods");
        // 平台上的裸 ALT + 文本不消费（Alt 组合键面）
        const auto plainAltA = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                         keyPress(Qt::Key_A, Qt::AltModifier, "a"));
        check(plainAltA.mods == GHOSTTY_MODS_ALT && plainAltA.consumedMods == 0,
              "Alt+A（文本 \"a\"）：裸 ALT 不消费");
#endif
        // Option 无文本：不消费——shell 词移动照常拿 ALT
        const auto optionLeft = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Left, Qt::AltModifier, ""));
        check(optionLeft.mods == GHOSTTY_MODS_ALT && optionLeft.consumedMods == 0,
              "Option+Left（无文本）：ALT 不消费（词移动保住）");
        const auto optionBackspace = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Backspace, Qt::AltModifier, ""));
        check(optionBackspace.mods == GHOSTTY_MODS_ALT && optionBackspace.consumedMods == 0,
              "Option+Backspace（无文本）：ALT 不消费");
        // 无 GroupSwitch、无正文的 Ctrl+Alt 是真修饰组合：照常编码
        const auto ctrlAltQ = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Q, qtPhysicalCtrl() | Qt::AltModifier, ""));
        check(ctrlAltQ.mods == (GHOSTTY_MODS_CTRL | GHOSTTY_MODS_ALT) && ctrlAltQ.consumedMods == 0,
              "Ctrl+Alt+Q（无文本）：不消费，照常 ctrl+alt");
        // 文本是控制字节的 Ctrl+Alt：不消费
        const auto ctrlAltCtrl = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_Q, qtPhysicalCtrl() | Qt::AltModifier, QString(QChar(0x11))));
        check(ctrlAltCtrl.consumedMods == 0, "Ctrl+Alt+Q（文本为控制字节）：不消费");
        // C0 形态 text 剥除（vendored set_utf8 契约；macOS ⌃C 报 "\x03"）
        const auto ctrlC = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_C, qtPhysicalCtrl(), QString(QChar(0x03))));
        check(ctrlC.utf8.isEmpty() && ctrlC.mods == GHOSTTY_MODS_CTRL &&
                  ctrlC.unshiftedCodepoint == static_cast<uint32_t>('c'),
              "物理 ⌃C（macOS 文本为 \\x03）：C0 文本剥除，mods=CTRL、字面 'c'");
        // composing 标（IME 守卫数据面）
        const auto composingKey = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Space, Qt::NoModifier, " "), true);
        check(composingKey.composing, "preedit 活动时 mapKeyEvent 打 composing 标");
        // 普通 ctrl 组合不受文本消费影响（⌃V 必须保持 CTRL 编码路径）
        const auto ctrlV = TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                     keyPress(Qt::Key_V, qtPhysicalCtrl(), "v"));
        check(ctrlV.mods == GHOSTTY_MODS_CTRL && ctrlV.consumedMods == 0,
              "⌃V（文本 \"v\"）：CTRL 不消费（SIGINT/literal-next 面）");
        // ctrl+space：文本 " " 是布局产物但 ALT 不在场 → 不消费（NUL 面）
        const auto ctrlSpace = TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Space, qtPhysicalCtrl(), " "));
        check(ctrlSpace.mods == GHOSTTY_MODS_CTRL && ctrlSpace.consumedMods == 0,
              "⌃Space（文本 \" \"）：不消费（legacy 0x00 语义保住）");
    }

    // ---- 组 3：vendored 编码器默认行为矩阵（探针观察值的回归锚）----
    {
        std::printf("---- 组 3：编码器矩阵（探针钉死值）----\n");
        const uint8_t legacy = GHOSTTY_KITTY_KEY_DISABLED;
        const uint8_t kitty1 = GHOSTTY_KITTY_KEY_DISAMBIGUATE;
        const uint16_t shift = GHOSTTY_MODS_SHIFT;
        const uint16_t ctrl = GHOSTTY_MODS_CTRL;
        const uint16_t alt = GHOSTTY_MODS_ALT;

        // Shift：库对 consumed 的两态决策（映射规则「字变了才标」的依据）
        checkBytes(
            "legacy Shift+Space → 0x20",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, shift, 0, " ", 0x20),
            QByteArray("\x20", 1));
        checkBytes(
            "kitty1 Shift+Space（未消费）→ CSI 32;2u",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, shift, 0, " ", 0x20),
            "\x1b[32;2u");
        checkBytes("kitty1 Shift+Space 过早标消费 → 0x20（丢 Shift，映射不这样标）",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, shift, shift,
                                " ", 0x20),
                   QByteArray("\x20", 1));
        checkBytes(
            "legacy Shift+A（未消费）→ \"A\"",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, shift, 0, "A", 'a'), "A");
        // 不标消费的代价：kitty disambiguate 下 Shift+A 不是文本 "A"
        checkBytes(
            "kitty1 Shift+A（未消费）→ CSI 97;2u（不标消费的代价）",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, shift, 0, "A", 'a'),
            "\x1b[97;2u");
        checkBytes(
            "legacy Shift+A consumed=S → \"A\"",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, shift, shift, "A", 'a'),
            "A");
        checkBytes(
            "kitty1 Shift+A consumed=S → \"A\"（大写字母可输入）",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, shift, shift, "A", 'a'),
            "A");
        checkBytes("kitty1 Shift+1 consumed=S → \"!\"",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_DIGIT_1, shift, shift,
                                "!", '1'),
                   "!");
        checkBytes("legacy Shift+Left（无文本）→ CSI 1;2D",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_ARROW_LEFT, shift, 0,
                                nullptr, 0),
                   "\x1b[1;2D");
        checkBytes("kitty1 Shift+Left（无文本）→ CSI 1;2D",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_ARROW_LEFT, shift, 0,
                                nullptr, 0),
                   "\x1b[1;2D");
        // ⌃⇧A：Shift 是组合的一部分，未消费 → 两位修饰都上报
        checkBytes("kitty1 ⌃⇧A（Shift 未消费）→ CSI 97;6u",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A,
                                static_cast<GhosttyMods>(shift | ctrl), 0, "A", 'a'),
                   "\x1b[97;6u");

        // Option 产文本的 consumed 通道
        const char kAARING[] = "\xC3\xA5";
        checkBytes(
            "legacy Option+A consumed=ALT → \"å\" 原文",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, alt, alt, kAARING, 'a'),
            QByteArray(kAARING, 2));
        checkBytes(
            "kitty1 Option+A consumed=ALT → \"å\" 原文",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, alt, alt, kAARING, 'a'),
            QByteArray(kAARING, 2));
        // 不带 consumed 的 kitty1：修饰照报（consumed 通道必要性证据）
        checkBytes(
            "kitty1 Option+A 无 consumed → CSI 97;3u（探针观察）",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_A, alt, 0, kAARING, 'a'),
            "\x1b[97;3u");
        checkBytes("legacy Option+Left → CSI 1;3D（词移动面）",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_ARROW_LEFT, alt, 0,
                                nullptr, 0),
                   "\x1b[1;3D");
        checkBytes("legacy Option+Backspace → ESC 0x7f",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_BACKSPACE, alt, 0,
                                nullptr, 0),
                   QByteArray("\x1b\x7f", 2));
        // AltGr：kitty1 的 consumed 掩码 + legacy 的掩码缺口（sendKey 按
        // effective mods 送的依据）
        checkBytes("kitty1 AltGr+@ consumed=CA → \"@\"",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_Q, ctrl | alt,
                                ctrl | alt, "@", 'q'),
                   "@");
        checkBytes("legacy AltGr+@ mods=CA consumed=CA → 0x00（库缺口实证）",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_Q, ctrl | alt,
                                ctrl | alt, "@", 'q'),
                   QByteArray("\x00", 1));
        checkBytes(
            "legacy AltGr+@ mods=0 consumed=CA → \"@\"（边界掩码后）",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_Q, 0, ctrl | alt, "@", 'q'),
            "@");
        checkBytes("legacy Ctrl+Alt+Q（无文本）→ ESC 0x11",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_Q, ctrl | alt, 0,
                                nullptr, 'q'),
                   QByteArray("\x1b\x11", 2));
        checkBytes("kitty1 Ctrl+Alt+Q（无文本，cp=q）→ CSI 113;7u",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_Q, ctrl | alt, 0,
                                nullptr, 'q'),
                   "\x1b[113;7u");
        checkBytes(
            "legacy ⌃Space（文本 \" \"）→ 0x00",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, ctrl, 0, " ", 0x20),
            QByteArray("\x00", 1));
        checkBytes(
            "kitty1 ⌃Space → CSI 32;5u",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, ctrl, 0, " ", 0x20),
            "\x1b[32;5u");
        checkBytes("legacy ⌃V → 0x16",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_V, ctrl, 0, "v", 'v'),
                   QByteArray("\x16", 1));
        checkBytes("kitty1 ⌃V → CSI 118;5u",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_V, ctrl, 0, "v", 'v'),
                   "\x1b[118;5u");
        // C0 文本污染实证（映射层剥除的依据）
        checkBytes(
            "legacy ⌃C 带 C0 文本 → CSI 3;5u（污染实证，映射层剥除依据）",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_C, ctrl, 0, "\x03", 'c'),
            "\x1b[3;5u");
        checkBytes(
            "kitty1 ⌃C 带 C0 文本 → CSI 99;5u（kitty 路径容错）",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_C, ctrl, 0, "\x03", 'c'),
            "\x1b[99;5u");

        // 小键盘（无文本时库的两态决策）
        checkBytes("legacy NUMPAD_1（无文本）→ 0x31（非 keypad 等价）",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_NUMPAD_1, 0, 0,
                                nullptr, '1'),
                   "1");
        checkBytes("kitty1 NUMPAD_1（无文本）→ CSI 57400u（专属号）",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_NUMPAD_1, 0, 0,
                                nullptr, '1'),
                   "\x1b[57400u");
        checkBytes(
            "kitty1 NUMPAD_1 带文本 \"1\" → 0x31（专属号被吞实证）",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_NUMPAD_1, 0, 0, "1", '1'),
            "1");
        checkBytes("legacy NUMPAD_ENTER（无文本）→ 0x0D",
                   encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_NUMPAD_ENTER, 0, 0,
                                nullptr, 0),
                   QByteArray("\x0d", 1));
        checkBytes("kitty1 NUMPAD_ENTER（无文本）→ CSI 57414u",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_NUMPAD_ENTER, 0, 0,
                                nullptr, 0),
                   "\x1b[57414u");
        checkBytes("kitty1 NUMPAD_DECIMAL（无文本）→ CSI 57409u",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_NUMPAD_DECIMAL, 0, 0,
                                nullptr, '.'),
                   "\x1b[57409u");

        // 新表项的库编码形态
        checkBytes(
            "legacy F13 → CSI 25~（库的 terminfo 形态）",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_F13, 0, 0, nullptr, 0),
            "\x1b[25~");
        checkBytes(
            "kitty1 F13 → CSI 57376u",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_F13, 0, 0, nullptr, 0),
            "\x1b[57376u");
        checkBytes(
            "kitty1 Pause → CSI 57362u",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_PAUSE, 0, 0, nullptr, 0),
            "\x1b[57362u");
        checkNoOutput(
            "legacy Pause → 零输出（库决策，探针观察）",
            encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_PAUSE, 0, 0, nullptr, 0));
        checkBytes("kitty1 PrintScreen → CSI 57361u",
                   encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_PRINT_SCREEN, 0, 0,
                                nullptr, 0),
                   "\x1b[57361u");

        // composing 位：事件真设 composing=true，当前库在两种模式下都零输出
        //（头文件只说「是否处在组合序列」，没承诺输出行为——这里钉的是
        // 实测行为）。sendKey 的边界拒收不依赖它：组合中的键属于输入法通道，
        // 守卫在自己这层显式做，库行为变了也照样拒收
        checkNoOutput("kitty1 composing=true 库零输出（当前库行为记录）",
                      encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, 0, 0, " ",
                                   0x20, /*composing=*/true));
        checkNoOutput("legacy composing=true 库零输出（当前库行为记录）",
                      encodeDirect(legacy, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, 0, 0, " ",
                                   0x20, /*composing=*/true));
        // 同一事件不设 composing 位就有输出——上面两条零输出确实来自该位
        checkBytes(
            "kitty1 composing=false 时同一事件有输出（对照）",
            encodeDirect(kitty1, GHOSTTY_KEY_ACTION_PRESS, GHOSTTY_KEY_SPACE, 0, 0, " ", 0x20),
            " ");
    }

    // ---- 组 4：focus 上报闭环 ----
    {
        std::printf("---- 组 4：focus 上报（mode 1004）闭环 ----\n");
        FixtureSession f = startFixture(
            80, 24, "printf 'R\\033[?1004h'; stty -echo -icanon; exec cat -v", cwd, env);
        check(f.ok && waitForFixtureReady(f), "focus 夹具（1004 开）就绪");
        f.session->sendFocus(true);
        // cat -v 把 ESC 渲成 "^[" 字面——回显断言全部用字面形态
        check(waitForEcho(f, "^[[I"), "focus gained → CSI I 回显（^[[I）");
        f.session->sendFocus(false);
        check(waitForEcho(f, "^[[O"), "focus lost → CSI O 回显（^[[O）");

        // 负例：模式未开时零输出
        FixtureSession off =
            startFixture(80, 24, "printf 'R'; stty -echo -icanon; exec cat -v", cwd, env);
        check(off.ok && waitForFixtureReady(off), "focus 负例夹具（1004 未开）就绪");
        const QByteArray before = off.echoed;
        off.session->sendFocus(true);
        off.session->sendFocus(false);
        QElapsedTimer settle;
        settle.start();
        while (!settle.hasExpired(600)) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(10);
        }
        check(off.echoed.size() == before.size(),
              "1004 未开：sendFocus 零输出（不向命令行注入 CSI I/O）",
              QStringLiteral("delta=%1").arg(QString::fromLatin1(off.echoed.mid(before.size()))));
    }

    // ---- 组 5：kitty disambiguate 闭环（keypad / shift 全家 / ⌃V 经映射）----
    {
        std::printf("---- 组 5：kitty 闭环（mapKeyEvent → sendKey）----\n");
        FixtureSession f =
            startFixture(80, 24, "printf 'R\\033[>1u'; stty -echo -icanon; exec cat -v", cwd, env);
        check(f.ok && waitForFixtureReady(f), "kitty 夹具就绪");
        // 小键盘 1：专属号可见
        f.session->sendKey(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                     keyPress(Qt::Key_1, Qt::KeypadModifier, "1")));
        check(waitForEcho(f, "^[[57400u"), "keypad 1 → CSI 57400u 回显");
        // Shift+Space：文本同字、Shift 未消费 → CSI 32;2u
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Space, Qt::ShiftModifier, " ")));
        check(waitForEcho(f, "^[[32;2u"), "Shift+Space → CSI 32;2u 回显");
        // ⌃V：CSI 118;5u（ctrl 组合不被文本消费波及）
        f.session->sendKey(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                     keyPress(Qt::Key_V, qtPhysicalCtrl(), "v")));
        check(waitForEcho(f, "^[[118;5u"), "⌃V → CSI 118;5u 回显");
        // 大写字母与上档符号必须是文本（Claude Code 一类 TUI 的 kitty 模式
        // 下打字面）：Shift 消费后 "A" / "!" / "ABC" 原样进 Pty，而不是
        // CSI 97;2u
        for (const auto &pair : {std::pair<Qt::Key, const char *>(Qt::Key_Q, "Q"),
                                 {Qt::Key_A, "A"},
                                 {Qt::Key_Z, "Z"}}) {
            f.session->sendKey(TerminalItem::mapKeyEvent(
                GHOSTTY_KEY_ACTION_PRESS,
                keyPress(pair.first, Qt::ShiftModifier, QString::fromLatin1(pair.second))));
        }
        check(waitForEcho(f, "QAZ"), "kitty 下 Shift+字母 → 文本 \"QAZ\" 回显（非 CSI u）");
        f.session->sendKey(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                     keyPress(Qt::Key_1, Qt::ShiftModifier, "!")));
        check(waitForEcho(f, "!"), "kitty 下 Shift+1 → 文本 \"!\" 回显");
#if defined(Q_OS_MACOS)
        // Option+Shift+A（US 布局 "Å"）：两个修饰都被文本消费 → 原样上屏。
        // BSD cat -v 对 C3 85 的渲染是「C3 原样 + M-^E」（第二字节落在 C1
        // 区被当控制字节展开），回显断言按这个形态写——Pty 里发出去的
        // 就是 C3 85
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_A, Qt::AltModifier | Qt::ShiftModifier, QString(QChar(0xC5)))));
        check(waitForEcho(f, "\xc3M-^E"), "kitty 下 Option+Shift+A → \"Å\" 原文回显",
              hexOf(f.echoed.right(24)));
#endif
        // ⌃⇧A：Shift 是组合的一部分，两位修饰都上报
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_A, qtPhysicalCtrl() | Qt::ShiftModifier, "A")));
        check(waitForEcho(f, "^[[97;6u"), "⌃⇧A → CSI 97;6u 回显（Shift 保留）");
        // Shift+Left：带 Shift 的光标键
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Left, Qt::ShiftModifier, "")));
        check(waitForEcho(f, "^[[1;2D"), "Shift+Left → CSI 1;2D 回显");
    }

    // ---- 组 6：legacy 闭环（Option 产文本 / ctrl+alt；AltGr 仅非 macOS）----
    {
        std::printf("---- 组 6：legacy Option / ctrl+alt 闭环 ----\n");
        FixtureSession f =
            startFixture(80, 24, "printf 'R'; stty -echo -icanon -ixon; exec cat -v", cwd, env);
        check(f.ok && waitForFixtureReady(f), "legacy 夹具就绪");
#if !defined(Q_OS_MACOS)
        // 德语 AltGr+Q 的 Qt 形态（Windows）：Ctrl+Alt + 文本 "@"
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS,
            keyPress(Qt::Key_Q, qtPhysicalCtrl() | Qt::AltModifier, "@")));
        check(waitForEcho(f, "@"), "AltGr+Q → \"@\" 原文（非 0x00 非带修饰）");
#endif
        // 无文本的 Ctrl+Alt+Q：真修饰组合 → ESC 0x11（cat -v 形态 "^[^Q"；
        // 夹具 -ixon：^Q 是 XON，不关流控会被行纪律吃掉）
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Q, qtPhysicalCtrl() | Qt::AltModifier, "")));
        check(waitForEcho(f, "^[^Q"), "Ctrl+Alt+Q（无文本）→ ESC 0x11 回显",
              QString::fromLatin1(f.echoed.right(32)));
#if defined(Q_OS_MACOS)
        // Option 产字（macOS 形态）：å 原文（cat -v 对 UTF-8 可打印序列原样
        // 透传，回显即原始 C3 A5 字节）
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_A, Qt::AltModifier, QString(QChar(0xE5)))));
        check(waitForEcho(f, "\xc3\xa5"), "Option+A → \"å\" 原文回显（C3 A5）",
              QString::fromLatin1(f.echoed.right(32)));
        // Option+Backspace：ESC 0x7f（cat -v 形态 "^[^?"）
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Backspace, Qt::AltModifier, "")));
        check(waitForEcho(f, "^[^?"), "Option+Backspace → ESC 0x7f 回显");
#endif
        // legacy 下大写字母同样是文本（Shift 消费前后库都出 "A"）
        f.session->sendKey(TerminalItem::mapKeyEvent(GHOSTTY_KEY_ACTION_PRESS,
                                                     keyPress(Qt::Key_A, Qt::ShiftModifier, "A")));
        check(waitForEcho(f, "A"), "legacy 下 Shift+A → 文本 \"A\" 回显");
        // legacy 下 Shift+Space：0x20（cat -v 形态即空格）。上一步 Shift+A 的
        // 回显已在 waitForEcho 里等到，这里的基线不会混进它；本步的回显
        // 轮询到到达为止（预算 kEchoPollBudget）——固定睡眠在 CI 负载下会
        // 读到空串或半截字节
        const QByteArray beforeSpace = f.echoed;
        f.session->sendKey(TerminalItem::mapKeyEvent(
            GHOSTTY_KEY_ACTION_PRESS, keyPress(Qt::Key_Space, Qt::ShiftModifier, " ")));
        QByteArray delta;
        QDeadlineTimer spaceDeadline(kEchoPollBudgetMs);
        while (!spaceDeadline.hasExpired() &&
               (delta = f.echoed.mid(beforeSpace.size())).isEmpty()) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(10);
        }
        check(delta == QByteArray(" "), "legacy 下 Shift+Space → 0x20 回显",
              QString::fromLatin1(delta));
    }

    // ---- 组 7：鼠标全按键 + 水平滚轮闭环（SGR 1002+1006）----
    {
        std::printf("---- 组 7：鼠标全按键 / 水平滚轮闭环 ----\n");
        // 标记 R 打在 DECSET 之前、静默窗盖住 stty：与其他组同一就绪判据
        //（waitForFixtureReady）——只看到首字节时跟踪模式可能还没生效
        FixtureSession f = startFixture(
            80, 24, "printf 'R\\033[?1002h\\033[?1006h'; stty -echo -icanon; exec cat -v", cwd,
            env);
        check(f.ok && waitForFixtureReady(f), "鼠标夹具（1002+1006）就绪");
        const QPointF posPx(2 * 10 + 5, 3 * 20 + 10);  // cell (2,3) → 1 基 (3,4)
        const QSizeF surface(800, 480);
        const QSizeF cell(10, 20);
        struct ButtonCase {
            const char *name;
            Qt::MouseButton qt;
            GhosttyMouseButton ghostty;
            QByteArray pressSgr;
        };
        const ButtonCase cases[] = {
            {"右键", Qt::RightButton, GHOSTTY_MOUSE_BUTTON_RIGHT, "<2;3;4M"},
            {"中键", Qt::MiddleButton, GHOSTTY_MOUSE_BUTTON_MIDDLE, "<1;3;4M"},
            {"侧键 back", Qt::BackButton, GHOSTTY_MOUSE_BUTTON_EIGHT, "<128;3;4M"},
            {"侧键 forward", Qt::ForwardButton, GHOSTTY_MOUSE_BUTTON_NINE, "<129;3;4M"},
        };
        for (const ButtonCase &c : cases) {
            const QString buttonName = QString::fromUtf8(c.name);
            check(TerminalItem::mapMouseButton(c.qt) == c.ghostty,
                  QStringLiteral("%1 映射正确").arg(buttonName).toUtf8().constData());
            f.session->sendMouse(GHOSTTY_MOUSE_ACTION_PRESS, c.ghostty, 0, posPx, surface, cell);
            f.session->sendMouse(GHOSTTY_MOUSE_ACTION_RELEASE, c.ghostty, 0, posPx, surface, cell);
            const bool press = waitForEcho(f, c.pressSgr);
            const bool release = waitForEcho(f, c.pressSgr.left(c.pressSgr.size() - 1) + "m");
            check(press && release,
                  QStringLiteral("%1 press+release SGR 回显（%2 / m）")
                      .arg(buttonName, QString::fromLatin1(c.pressSgr))
                      .toUtf8()
                      .constData(),
                  press && release
                      ? QString()
                      : QStringLiteral("tail=%1").arg(QString::fromLatin1(f.echoed.right(120))));
        }
        // 水平滚轮：button 6/7 press+release 对
        check(f.session->sendMouseWheel(TerminalSession::MouseWheelFlow::Left, 0, posPx, surface,
                                        cell),
              "水平滚轮左：跟踪模式走鼠标编码");
        check(waitForEcho(f, "^[[<66;3;4M") && waitForEcho(f, "^[[<66;3;4m"),
              "水平滚轮左 → button 66 press+release 回显");
        f.session->sendMouseWheel(TerminalSession::MouseWheelFlow::Right, 0, posPx, surface, cell);
        check(waitForEcho(f, "^[[<67;3;4M") && waitForEcho(f, "^[[<67;3;4m"),
              "水平滚轮右 → button 67 press+release 回显");
        // 垂直滚轮回归锚（原行为不回退）
        f.session->sendMouseWheel(true, 0, posPx, surface, cell);
        check(waitForEcho(f, "^[[<64;3;4M"), "垂直滚轮上 → button 64（回归锚）");

        // 无跟踪：水平滚轮零输出、返回 false（无本地横向滚回的约定面）
        FixtureSession none =
            startFixture(80, 24, "printf 'R'; stty -echo -icanon; exec cat -v", cwd, env);
        check(none.ok && waitForFixtureReady(none), "无跟踪夹具就绪");
        const bool encoded = none.session->sendMouseWheel(TerminalSession::MouseWheelFlow::Left, 0,
                                                          posPx, surface, cell);
        check(!encoded, "无跟踪时水平滚轮零输出（返回 false，零动作）");
    }

    // ---- 组 8：RESET 回调（标题源清 + 进度重同步）----
    {
        std::printf("---- 组 8：RESET（RIS）回调 ----\n");
        QStringList titleLog;
        std::vector<std::pair<int, int>> progressLog;
        // 先接信号再起夹具：标题在第一拍就读到，起跑后再接会漏
        FixtureSession f = startFixture(
            80, 24,
            // 单字节流定序：OSC 标题 → OSC 9;4 进度 → RIS（vt 顺序处理，
            // 无需 sleep 编排）；随后常驻等待 terminate
            "printf '\\033]0;MyTitle\\007\\033]9;4;1;50\\007\\033c'; exec sleep 30", cwd, env,
            [&](TerminalSession &session) {
                QObject::connect(&session, &TerminalSession::titleChanged,
                                 [&titleLog](const QString &t) { titleLog << t; });
                QObject::connect(&session, &TerminalSession::progressChanged, &session, [&] {
                    progressLog.emplace_back(session.progressState(), session.progressPercent());
                });
            });
        check(f.ok, "reset 夹具启动");
        // 单次 drain 定序完成（OSC/进度/RIS 同批），轮询进度 REMOVE 落定
        bool progressRemoved = false;
        QElapsedTimer timer;
        timer.start();
        while (!timer.hasExpired(kEchoPollBudgetMs) && !progressRemoved) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            progressRemoved = !progressLog.empty() && progressLog.back() == std::make_pair(0, -1);
            if (!progressRemoved) QThread::msleep(10);
        }
        check(progressRemoved, "RIS 后进度重同步为 REMOVE(0,-1)（库前置回调 + 同值去重）");
        check(!titleLog.isEmpty() && titleLog.contains(QStringLiteral("MyTitle")),
              "OSC 标题源在 reset 前入库（titleChanged 到过 MyTitle）");
        // 先接信号再 terminate：信号若同步发出（Windows ConPTY 拆除路径）
        // 也不漏
        bool exited = false;
        QObject::connect(f.session.get(), &TerminalSession::exited,
                         [&exited](int) { exited = true; });
        f.session->terminate(500);
        timer.restart();
        while (!timer.hasExpired(kEchoPollBudgetMs) && !exited) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            QThread::msleep(10);
        }
        // 退出后前台源清空：标题必须回落 cwd 缺省——OSC 源没被 reset 清掉
        // 的话这里会是 MyTitle
        check(exited && f.session->title() == cwdTitle,
              "reset 清 OSC 标题源：退出后标题回落 cwd 缺省（非 MyTitle）",
              QStringLiteral("title=%1 cwdTitle=%2").arg(f.session->title(), cwdTitle));
        check(f.session->progressState() == 0, "reset 后进度态定格 REMOVE（无卡死忙碌指示）");
    }

    // ---- 组 9：XTGETTCAP TN 应答（TERMINFO_NAME）----
    {
        std::printf("---- 组 9：XTGETTCAP TN 应答 ----\n");
        FixtureSession f = startFixture(
            80, 24,
            // stty 先于查询：应答字节落进 tty 输入队列，若还在 canonical
            // 模式会被行缓冲扣住（无换行永不下发）。XTGETTCAP 的 intro 是
            // DCS（ESC P）不是 CSI——上一轮探针实证 ESC[P 零应答
            "stty -echo -icanon; printf 'R\\033P+q544e\\033\\\\'; exec cat -v", cwd, env);
        check(f.ok && waitForFixtureReady(f), "XTGETTCAP 夹具就绪");
        // 应答 DCS 1+r 544E=<hex(name)> ST；TERMINFO_NAME=TermProfile::term()。
        // 期望值对照 term() 现算（TermProfile.cpp 头注约定：断言不写死期望
        // 值——fallback 名字变了、或探针在别的环境里升级了名字，这条都要
        // 跟着对）。库的 hex 用大写（观察值："^[P1+r544E=787465726D2D323536..."）
        const QByteArray wantHex = TermProfile::term().toUtf8().toHex().toUpper();
        check(waitForEcho(f, wantHex),
              "TN 查询应答含 TermProfile::term() 的大写 hex（TERMINFO_NAME 已铸）",
              QString::fromLatin1(f.echoed.right(48)) + QStringLiteral(" want=") +
                  QString::fromLatin1(wantHex));
    }

    // ---- 组 10：IME 组合守卫（TerminalItem 事件路径闭环）----
    {
        std::printf("---- 组 10：IME 组合守卫 ----\n");
        TerminalItem item;
        // item 拥有 session（子对象）；本组只借用观测，echo 旁路挂在
        // session 自身生命周期上（lambda 捕裸指针 + item 保活）。
        // started 必须先接再起：脚手架路径 start() 同步发信号
        bool started = false;
        QObject::connect(item.session(), &TerminalSession::started, [&started] { started = true; });
        item.session()->start(
            QStringLiteral("/bin/sh"), cwd, env, 80, 24,
            {QStringLiteral("-c"), QStringLiteral("printf 'R'; stty -echo -icanon; exec cat -v")});
        QByteArray echoed;
        QObject::connect(item.session(), &TerminalSession::rawOutput, item.session(),
                         [&echoed](const QByteArray &b) { echoed += b; });
        item.session()->setRawOutputTap(true);
        QElapsedTimer timer;
        timer.start();
        while (!timer.hasExpired(kEchoPollBudgetMs) && !(started && echoed.contains("R")))
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        check(started && echoed.contains("R"), "IME 夹具（item 会话）就绪");

        // preedit 活动期间到达的 key event 不编码进 Pty
        QInputMethodEvent preedit(QStringLiteral("zhong"), {});
        QCoreApplication::sendEvent(&item, &preedit);
        const QByteArray before = echoed;
        QKeyEvent spaceKey(QEvent::KeyPress, Qt::Key_Space, Qt::NoModifier, QStringLiteral(" "));
        QCoreApplication::sendEvent(&item, &spaceKey);
        QKeyEvent enterKey(QEvent::KeyPress, Qt::Key_Return, Qt::NoModifier, QStringLiteral("\r"));
        QCoreApplication::sendEvent(&item, &enterKey);
        timer.restart();
        while (!timer.hasExpired(800)) QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
        check(echoed.size() == before.size(), "preedit 活动期间 Space/Return 零编码（双输入守卫）",
              QStringLiteral("delta=%1").arg(QString::fromLatin1(echoed.mid(before.size()))));

        // commit 落定（preedit 清空）→ commit 文本照常进 Pty
        QInputMethodEvent commit;
        commit.setCommitString(QStringLiteral("hao"));
        QCoreApplication::sendEvent(&item, &commit);
        bool commitSeen = false;
        timer.restart();
        while (!timer.hasExpired(kEchoPollBudgetMs) && !commitSeen) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            commitSeen = echoed.contains("hao");
        }
        check(commitSeen, "commit 串 \"hao\" 照常进 Pty");

        // 组合结束后普通击键恢复编码（守卫只挡组合期）
        QKeyEvent xKey(QEvent::KeyPress, Qt::Key_X, Qt::NoModifier, QStringLiteral("x"));
        QCoreApplication::sendEvent(&item, &xKey);
        bool xSeen = false;
        timer.restart();
        while (!timer.hasExpired(kEchoPollBudgetMs) && !xSeen) {
            QCoreApplication::processEvents(QEventLoop::AllEvents, 20);
            xSeen = echoed.contains("x");
        }
        check(xSeen, "组合结束后普通击键恢复编码（\"x\" 回显）");
        item.session()->terminate(500);
    }

    std::printf("RESULT: %d/%d PASS\n", g_checks - g_failures, g_checks);
    return g_failures == 0 ? 0 : 1;
}
