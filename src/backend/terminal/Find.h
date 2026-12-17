#pragma once

// Find 视图辅助（对齐 OpenCode `crates/terminal/src/find.rs`）：从 libghostty-vt
// GhosttySearch 的 viewport matches / selected match 生成 FindView（snapshot.find）。

#include <optional>

#include "GhosttyVt.h"
#include "Types.h"

namespace FindUtil {

std::optional<FindView> buildFindView(GhosttyTerminalRaw term, GhosttySearch search, uint16_t cols,
                                      uint16_t rows);

// 供 VtCore::findStep 使用的方向映射：older=true → SELECT_NEXT（向上/更旧）
GhosttySearchOption stepOption(bool older);

}  // namespace FindUtil
