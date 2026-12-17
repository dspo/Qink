#pragma once

// 终端主题（对齐 OpenCode `crates/terminal/src/theme.rs` + host `theme_from_pal`）：
// 纯值类型与调色板生成放在这里；Qt/QColor 互转在 UI 层做。

#include <array>

#include "Types.h"

inline constexpr float kSelectionAlphaDark = 0.25f;
inline constexpr float kSelectionAlphaLight = 0.20f;

// 256 色完整调色板：前 16 取自主题 ansiBase，其余沿用 libghostty-vt 内建
// xterm 6×6×6 cube + 灰阶（`ghostty_color_palette_default`）。
std::array<Rgb, 256> terminalFullPalette(const TerminalTheme &theme);
