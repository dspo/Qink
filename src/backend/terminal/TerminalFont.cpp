#include "TerminalFont.h"

#include <QFontDatabase>
#include <QStringList>
#include <mutex>

namespace {

// qrc 内嵌的四个 static 字面（theme/assets/fonts/jetbrains-mono，CMake 里
// terminal-fonts 资源组；渲染测试目标复用同一清单）
constexpr const char *kFontResourcePaths[] = {
    ":/steer/fonts/jetbrains-mono/JetBrainsMono-Regular.ttf",
    ":/steer/fonts/jetbrains-mono/JetBrainsMono-Bold.ttf",
    ":/steer/fonts/jetbrains-mono/JetBrainsMono-Italic.ttf",
    ":/steer/fonts/jetbrains-mono/JetBrainsMono-BoldItalic.ttf",
};

std::once_flag g_registerOnce;
bool g_registered = false;

}  // namespace

void TerminalFont::ensureRegistered() {
    std::call_once(g_registerOnce, [] {
        bool allRegistered = true;
        for (const char *path : kFontResourcePaths) {
            // addApplicationFont 返回 -1 表示失败（资源缺失/字体损坏）；
            // 单字面失败不阻断其余字面，family 匹配仍可能命中剩余样式
            if (QFontDatabase::addApplicationFont(QString::fromLatin1(path)) < 0) {
                qWarning("TerminalFont: 内嵌字体注册失败 %s（回落系统等宽）", path);
                allRegistered = false;
            }
        }
        g_registered = allRegistered;
    });
}

bool TerminalFont::bundledRegistered() {
    ensureRegistered();
    return g_registered;  // call_once 已建立 happens-before
}

QFont TerminalFont::create(qreal logicalPixelSize) {
    ensureRegistered();
    QFont font;
    // families 回退链按顺序匹配：内嵌字面缺失时落到 Menlo（macOS 自带）/
    // monospace（Linux fontconfig 通用族）；Windows 由 Qt 的等宽回退兜底。
    // macOS 不把 "monospace" 写进 families——它不是 macOS 的字体族名，Qt 会
    // 在首次 CJK 回退时扫全表建别名（实测 +120ms 冷启动 + 一条告警）；
    // StyleHint(Monospace) 已表达「终极回落系统等宽」的意图
    QStringList families{QStringLiteral("JetBrains Mono")};
#if defined(Q_OS_MACOS)
    families.append(QStringLiteral("Menlo"));
#else
    families.append({QStringLiteral("Menlo"), QStringLiteral("monospace")});
#endif
    font.setFamilies(families);
    font.setStyleHint(QFont::Monospace);
    font.setPixelSize(qMax(1, qRound(logicalPixelSize)));
    return font;
}
