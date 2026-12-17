#include "Theme.h"

#include <ghostty/vt/color.h>

#include "boundary/ffi.h"

TerminalTheme TerminalTheme::opencodeDark() {
    TerminalTheme t;
    t.dark = true;
    t.bg = {0x19, 0x15, 0x15};
    t.fg = {0xd4, 0xd4, 0xd4};
    t.cursor = {0xd4, 0xd4, 0xd4};
    t.selectionAlpha = kSelectionAlphaDark;
    t.ansiBase[0] = {0x1d, 0x1f, 0x21};
    t.ansiBase[1] = {0xe0, 0x6c, 0x75};
    t.ansiBase[2] = {0x98, 0xc3, 0x79};
    t.ansiBase[3] = {0xe5, 0xc0, 0x7b};
    t.ansiBase[4] = {0x61, 0xaf, 0xef};
    t.ansiBase[5] = {0xc6, 0x78, 0xdd};
    t.ansiBase[6] = {0x56, 0xb6, 0xc2};
    t.ansiBase[7] = {0xc8, 0xcc, 0xd4};
    t.ansiBase[8] = {0x5c, 0x63, 0x70};
    t.ansiBase[9] = {0xf0, 0x80, 0x88};
    t.ansiBase[10] = {0xb5, 0xd6, 0x9c};
    t.ansiBase[11] = {0xf0, 0xd1, 0x97};
    t.ansiBase[12] = {0x82, 0xc2, 0xf7};
    t.ansiBase[13] = {0xd7, 0x99, 0xea};
    t.ansiBase[14] = {0x78, 0xc9, 0xd3};
    t.ansiBase[15] = {0xf2, 0xf4, 0xf8};
    return t;
}

TerminalTheme TerminalTheme::opencodeLight() {
    TerminalTheme t;
    t.dark = false;
    t.bg = {0xfc, 0xfc, 0xfc};
    t.fg = {0x21, 0x1e, 0x1e};
    t.cursor = {0x21, 0x1e, 0x1e};
    t.selectionAlpha = kSelectionAlphaLight;
    t.ansiBase[0] = {0x21, 0x1e, 0x1e};
    t.ansiBase[1] = {0xc9, 0x3b, 0x43};
    t.ansiBase[2] = {0x2e, 0x7d, 0x32};
    t.ansiBase[3] = {0x9e, 0x6a, 0x03};
    t.ansiBase[4] = {0x1f, 0x6f, 0xeb};
    t.ansiBase[5] = {0x89, 0x3f, 0xb2};
    t.ansiBase[6] = {0x0b, 0x7c, 0x8c};
    t.ansiBase[7] = {0x6e, 0x77, 0x81};
    t.ansiBase[8] = {0x6e, 0x77, 0x81};
    t.ansiBase[9] = {0xd9, 0x48, 0x50};
    t.ansiBase[10] = {0x38, 0x8e, 0x3c};
    t.ansiBase[11] = {0xb5, 0x7b, 0x05};
    t.ansiBase[12] = {0x2b, 0x7f, 0xff};
    t.ansiBase[13] = {0x9c, 0x51, 0xc7};
    t.ansiBase[14] = {0x15, 0x90, 0xa2};
    t.ansiBase[15] = {0x24, 0x29, 0x2f};
    return t;
}

TerminalTheme TerminalTheme::fromPal(bool dark, Rgb fg, Rgb bg, Rgb cursor, Rgb accent, Rgb success,
                                     Rgb danger) {
    TerminalTheme t = dark ? opencodeDark() : opencodeLight();
    t.dark = dark;
    t.fg = fg;
    t.bg = bg;
    t.cursor = cursor;
    t.selectionAlpha = dark ? kSelectionAlphaDark : kSelectionAlphaLight;
    // 语义色覆盖：ANSI 蓝/绿/红槽位与宿主主题对齐；其余保持 OpenCode 平衡基板。
    t.ansiBase[1] = danger;
    t.ansiBase[2] = success;
    t.ansiBase[4] = accent;
    t.ansiBase[9] = danger;
    t.ansiBase[10] = success;
    t.ansiBase[12] = accent;
    return t;
}

TerminalTheme TerminalTheme::paper() {
    TerminalTheme t;
    t.dark = false;
    t.bg = {0xFC, 0xFB, 0xF9};
    t.fg = {0x1A, 0x1A, 0x1A};
    t.cursor = t.fg;
    t.selectionAlpha = kSelectionAlphaLight;
    const Rgb pal[16] = {
        {0x1A, 0x1A, 0x1A}, {0xA3, 0x3A, 0x3A}, {0x2B, 0x5A, 0x38}, {0xA8, 0x5A, 0x20},
        {0x4A, 0x7A, 0x8A}, {0x4A, 0x3A, 0x6A}, {0x3A, 0x7A, 0x6A}, {0x47, 0x46, 0x46},
        {0x8C, 0x8A, 0x80}, {0xC3, 0x6A, 0x6A}, {0x6B, 0x9A, 0x78}, {0xC8, 0x8A, 0x50},
        {0x7A, 0x9A, 0xAA}, {0x8A, 0x7A, 0x9A}, {0x6A, 0xBA, 0xAA}, {0x2F, 0x2E, 0x2E},
    };
    for (int i = 0; i < 16; ++i) t.ansiBase[i] = pal[i];
    return t;
}

std::array<Rgb, 256> terminalFullPalette(const TerminalTheme &theme) {
    std::array<Rgb, 256> out{};
    ghostty_color_palette_default(steer::boundary::ffi::layoutCast<GhosttyColorRgb>(out.data()));
    for (size_t i = 0; i < 16; ++i) out[i] = theme.ansiBase[i];
    return out;
}

// ---- Types 辅助实现 ----

#include <algorithm>
#include <unordered_map>
#include <utility>

Grapheme Grapheme::fromRowSlice(const std::string &text, size_t start, size_t len) {
    if (len == 0 || start > text.size()) return {};
    const size_t avail = std::min(len, text.size() - start);
    // 单码点（非 NUL）内联；多码点或多字节字素走切片引用。
    unsigned char c0 = static_cast<unsigned char>(text[start]);
    if (avail == 1 && c0 != 0 && c0 < 0x80) return {static_cast<uint32_t>(c0)};
    // UTF-8 单码点检查
    if (avail > 0) {
        int need = 0;
        uint32_t cp = 0;
        if ((c0 & 0x80) == 0) {
            need = 1;
            cp = c0;
        } else if ((c0 & 0xE0) == 0xC0) {
            need = 2;
            cp = c0 & 0x1F;
        } else if ((c0 & 0xF0) == 0xE0) {
            need = 3;
            cp = c0 & 0x0F;
        } else if ((c0 & 0xF8) == 0xF0) {
            need = 4;
            cp = c0 & 0x07;
        }
        if (need > 0 && std::cmp_equal(avail, need)) {
            bool ok = true;
            for (int i = 1; i < need; ++i) {
                const auto c = static_cast<unsigned char>(text[start + static_cast<size_t>(i)]);
                if ((c & 0xC0) != 0x80) {
                    ok = false;
                    break;
                }
                cp = (cp << 6) | (c & 0x3F);
            }
            if (ok && cp != 0 && cp <= 0x10FFFF) return {cp};
        }
    }
    if (start <= 0xFFFFF && avail <= 0x7FF)
        return {0x80000000u | (static_cast<uint32_t>(avail) << 20) | static_cast<uint32_t>(start)};
    return {};
}

size_t TerminalRow::trimmedSize() const {
    size_t n = text.size();
    while (n > 0 && text[n - 1] == ' ') --n;
    return n;
}

std::string TerminalRow::trimmedText() const { return text.substr(0, trimmedSize()); }

std::string TerminalRow::clusterStr(Grapheme g) const {
    if (const auto ch = g.singleChar()) {
        std::string out;
        if (*ch < 0x80) {
            out.push_back(static_cast<char>(*ch));
        } else {
            const uint32_t cp = *ch;
            if (cp < 0x800) {
                out.push_back(static_cast<char>(0xC0 | (cp >> 6)));
                out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
            } else if (cp < 0x10000) {
                out.push_back(static_cast<char>(0xE0 | (cp >> 12)));
                out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
            } else {
                out.push_back(static_cast<char>(0xF0 | (cp >> 18)));
                out.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
                out.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                out.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
            }
        }
        return out;
    }
    if (const auto range = g.sliceRange()) {
        if (range->first <= text.size() && range->second <= text.size())
            return text.substr(range->first, range->second - range->first);
    }
    return {};
}

std::string TerminalRow::cellString(const RenderedCell &cell) const {
    return clusterStr(cell.grapheme);
}

void TerminalRow::pushCellText(const RenderedCell &cell, std::string *out) const {
    if (cell.grapheme.isEmpty())
        out->push_back(' ');
    else
        *out += clusterStr(cell.grapheme);
}

size_t TerminalRow::estimatedBytes() const {
    return sizeof(TerminalRow) + cells.size() * sizeof(RenderedCell) +
           bg_spans.size() * sizeof(BgSpan) + text.size();
}

TerminalSnapshot TerminalSnapshot::blank(uint16_t cols, uint16_t rows, const TerminalTheme &theme) {
    TerminalSnapshot s;
    s.cols = cols;
    s.rows = rows;
    s.scrollbar = {rows, 0, rows, true};
    s.fg = theme.fg;
    s.bg = theme.bg;
    s.cursor_color = theme.cursor;
    s.selection_alpha = theme.selectionAlpha;
    s.cursor = {};
    return s;
}

size_t TerminalSnapshot::estimatedBytes() const {
    size_t n = sizeof(TerminalSnapshot) + screen_rows.capacity() * sizeof(void *);
    n += title.capacity() + pwd.capacity();
    n += marks.capacity() * sizeof(decltype(marks)::value_type);
    if (find) n += find->hits.capacity() * sizeof(FindHit);
    n += rows * sizeof(uint64_t);
    // 缓存行由 VtCore 单独核算时避免重复计；这里只计快照壳与 view 自有部分。
    return n;
}

KeyInput KeyInput::press(GhosttyKey k, std::string t) {
    KeyInput in;
    in.key = k;
    in.action = KeyAction::Press;
    if (!t.empty()) in.text = std::move(t);
    return in;
}
