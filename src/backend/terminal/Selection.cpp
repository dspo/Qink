#include "Selection.h"

#include <algorithm>

namespace Selection {

namespace {

constexpr uint32_t kTable[] = {
    // ASCII 基线（opencode 标点表 ∪ ghostty 默认）
    0x0020,
    0x0022,
    0x0024,
    0x0027,
    0x0028,
    0x0029,
    0x002C,
    0x003A,
    0x003B,
    0x003C,
    0x003E,
    0x005B,
    0x005D,
    0x0060,
    0x007B,
    0x007C,
    0x007D,
    // Steer CJK/排版扩展
    0x00A0,
    0x00A7,
    0x00AB,
    0x00B0,
    0x00B7,
    0x2013,
    0x2014,
    0x2015,
    0x2018,
    0x2019,
    0x201A,
    0x201C,
    0x201D,
    0x201E,
    0x2022,
    0x2025,
    0x2026,
    0x2039,
    0x203A,
    0x203B,
    0x3000,
    0x3001,
    0x3002,
    0x3008,
    0x3009,
    0x300A,
    0x300B,
    0x300C,
    0x300D,
    0x300E,
    0x300F,
    0x3010,
    0x3011,
    0x3016,
    0x3017,
    0x301C,
    0x3030,
    0x30FB,
    0xFF01,
    0xFF02,
    0xFF04,
    0xFF07,
    0xFF08,
    0xFF09,
    0xFF0C,
    0xFF1A,
    0xFF1B,
    0xFF1C,
    0xFF1E,
    0xFF1F,
    0xFF3B,
    0xFF3D,
    0xFF40,
    0xFF5B,
    0xFF5C,
    0xFF5D,
    0xFF5E,
    0xFF61,
    0xFF62,
    0xFF63,
    0xFF64,
    0xFF65,
    // opencode 独有（合并入表）
    0x0026,
    0x0021,
    0x003F,
};

}  // namespace

const std::vector<uint32_t> &wordBoundaryCodepoints() {
    static std::vector<uint32_t> table;
    if (table.empty()) {
        table.assign(std::begin(kTable), std::end(kTable));
        std::sort(table.begin(), table.end());
        table.erase(std::unique(table.begin(), table.end()), table.end());
    }
    return table;
}

std::string escapeHtml(const std::string &text) {
    std::string out;
    out.reserve(text.size());
    for (char c : text) {
        switch (c) {
            case '&':
                out += "&amp;";
                break;
            case '<':
                out += "&lt;";
                break;
            case '>':
                out += "&gt;";
                break;
            case '"':
                out += "&quot;";
                break;
            case '\'':
                out += "&#39;";
                break;
            default:
                out.push_back(c);
                break;
        }
    }
    return out;
}

}  // namespace Selection
