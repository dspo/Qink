#pragma once

// 输入编码辅助（对齐 OpenCode `crates/terminal/src/input.rs` / ghostty encode）：
// paste/bracketed 框架、mods 位掩码与安全判定集中于此；key/mouse 编码主体由
// VtCore 持有 libghostty-vt encoder 句柄实现。

#include <cstdint>
#include <string>

#include "Types.h"

namespace InputEncode {

// text 已经过 CRLF→CR 折叠；bracketed 来自终端 mode 2004。
std::string encodePaste(bool bracketed, const std::string &text);
bool isPasteSafe(const std::string &text);
uint8_t modsFromKey(const KeyInput &input);
uint8_t modsFromMouse(const MouseInput &input);

}  // namespace InputEncode
