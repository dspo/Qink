// 修饰键手势判定（QuickIdea 共用）：鼠标导航与悬浮链接态必须用同一口径。
// 对标 OpenIDEA platform/navigationModifier.ts:12-14 isNavigationGesture：
//   主修饰键 ∧ ¬alt ∧ ¬shift ∧ ¬对侧修饰键
// 以及 platform/keymap.ts:55-57 hasPrimaryModifier：macOS ⌘，其它 Ctrl。
#pragma once

#include <Qt>

namespace quickidea {

// 本平台主修饰键（macOS ⌘ / 其它 Ctrl）。
[[nodiscard]] constexpr Qt::KeyboardModifier primaryNavigationModifier() {
#ifdef Q_OS_MACOS
    return Qt::MetaModifier;
#else
    return Qt::ControlModifier;
#endif
}

// 对侧修饰键（macOS Ctrl / 其它 ⌘），与主修饰键同时按下视为非导航手势。
[[nodiscard]] constexpr Qt::KeyboardModifier otherNavigationModifier() {
#ifdef Q_OS_MACOS
    return Qt::ControlModifier;
#else
    return Qt::MetaModifier;
#endif
}

// 仅主修饰键按住（无 Alt/Shift/对侧修饰键）。
[[nodiscard]] constexpr bool isNavigationGesture(int modifiers) {
    const auto mods = static_cast<Qt::KeyboardModifiers>(modifiers);
    return (mods & primaryNavigationModifier()) &&
           !(mods & (otherNavigationModifier() | Qt::AltModifier | Qt::ShiftModifier));
}

// 任一修饰键（Alt/Shift/Ctrl/Meta）是否按下。
[[nodiscard]] constexpr bool hasAnyNavigationModifier(int modifiers) {
    const auto mods = static_cast<Qt::KeyboardModifiers>(modifiers);
    return (mods &
            (Qt::ShiftModifier | Qt::ControlModifier | Qt::AltModifier | Qt::MetaModifier)) != 0;
}

}  // namespace quickidea
