#pragma once

// 选区辅助（对齐 OpenCode `crates/terminal/src/selection.rs` + Steer CJK 词边界超集）。
// 选区执行本体在 VtCore::select（libghostty-vt selection API），本文件集中维护
// 词边界表并提供 SelectionOp 文本语义辅助，供 VtCore/测试共用。

#include <cstdint>
#include <vector>

#include "Types.h"

namespace Selection {

// 严格递增的词边界码点表：opencode 标点表 ∪ Steer CJK 友好扩展。
const std::vector<uint32_t> &wordBoundaryCodepoints();

// 根据选区内文本计算 html/plain 的简洁转义（测试辅助；真实格式由 libghostty formatter 输出）
std::string escapeHtml(const std::string &text);

}  // namespace Selection
