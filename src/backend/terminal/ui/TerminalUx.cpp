#include "TerminalUx.h"

#include <algorithm>
#include <cmath>
#include <cstdio>

namespace TerminalUx {

bool PasteGuard::containsPasteEnd(const std::string &text) { return text.contains("\x1b[201~"); }

std::string PasteGuard::withoutLastBreak(const std::string &text) {
    if (text.size() >= 2 && text.ends_with("\r\n")) return text.substr(0, text.size() - 2);
    if (!text.empty() && (text.back() == '\n' || text.back() == '\r'))
        return text.substr(0, text.size() - 1);
    return text;
}

PasteJudge PasteGuard::judge(const std::string &text, bool bracketed) {
    PasteJudge out;
    if (containsPasteEnd(text)) {
        out.decision = PasteJudge::Decision::Ask;
        out.text = withoutLastBreak(text);
        return out;
    }
    if (bracketed) {
        out.decision = PasteJudge::Decision::Send;
        out.text = text;
        return out;
    }
    const std::string body = withoutLastBreak(text);
    bool runs = false;
    for (char raw : body) {
        const auto c = static_cast<unsigned char>(raw);
        if (c == '\n' || c == '\r') {
            runs = true;
            break;
        }
        // 控制字符（\t 例外）
        if ((c < 0x20 || c == 0x7f) && c != '\t') {
            runs = true;
            break;
        }
    }
    if (runs) {
        out.decision = PasteJudge::Decision::Ask;
        out.text = body;
        return out;
    }
    out.decision = PasteJudge::Decision::Send;
    out.text = body;
    return out;
}

namespace {

void appendUtf8(std::string *out, uint32_t cp) {
    if (cp < 0x80) {
        out->push_back(static_cast<char>(cp));
    } else if (cp < 0x800) {
        out->push_back(static_cast<char>(0xC0 | (cp >> 6)));
        out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else if (cp < 0x10000) {
        out->push_back(static_cast<char>(0xE0 | (cp >> 12)));
        out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    } else {
        out->push_back(static_cast<char>(0xF0 | (cp >> 18)));
        out->push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
        out->push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
        out->push_back(static_cast<char>(0x80 | (cp & 0x3F)));
    }
}

}  // namespace

PastePreview PasteGuard::preview(const std::string &text) {
    PastePreview out;
    out.codePointEnd = "\xE2\x80\xA6";
    const std::string body = withoutLastBreak(text);
    std::vector<std::string> all;
    size_t pos = 0;
    while (true) {
        const size_t nl = body.find('\n', pos);
        std::string line = body.substr(pos, nl == std::string::npos ? std::string::npos : nl - pos);
        if (!line.empty() && line.back() == '\r') line.pop_back();
        all.push_back(std::move(line));
        if (nl == std::string::npos) break;
        pos = nl + 1;
    }
    out.totalLines = all.size();
    out.moreLines = all.size() > kShownLines;
    const size_t take = std::min(all.size(), kShownLines);
    for (size_t i = 0; i < take; ++i) {
        const std::string &raw = all[i];
        std::string line;
        size_t chars = 0;
        size_t p = 0;
        bool truncated = false;
        while (p < raw.size()) {
            const unsigned char c = static_cast<unsigned char>(raw[p]);
            uint32_t cp = c;
            size_t len = 1;
            if ((c & 0xE0) == 0xC0 && p + 1 < raw.size()) {
                cp = c & 0x1F;
                len = 2;
            } else if ((c & 0xF0) == 0xE0 && p + 2 < raw.size()) {
                cp = c & 0x0F;
                len = 3;
            } else if ((c & 0xF8) == 0xF0 && p + 3 < raw.size()) {
                cp = c & 0x07;
                len = 4;
            }
            for (size_t k = 1; k < len; ++k)
                cp = (cp << 6) | (static_cast<unsigned char>(raw[p + k]) & 0x3F);
            p += len;
            if (chars >= kShownChars) {
                truncated = true;
                break;
            }
            if (cp == '\t') {
                line.push_back(' ');
            } else if (cp < 0x20) {
                appendUtf8(&line, 0x2400u + cp);
            } else if (cp == 0x7f) {
                appendUtf8(&line, 0x2421u);
            } else {
                appendUtf8(&line, cp);
            }
            ++chars;
        }
        if (truncated) {
            line += out.codePointEnd;
            out.truncatedLine = true;
        }
        out.lines.push_back(std::move(line));
    }
    return out;
}

std::optional<std::string> FindBar::prefillQuery(const std::optional<std::string> &selected) {
    if (!selected || selected->empty()) return std::nullopt;
    if (selected->contains('\n') || selected->contains('\r')) return std::nullopt;
    if (selected->size() > 200) return std::nullopt;
    return selected;
}

std::string FindBar::countText(const FindView *find) {
    if (!find) return {};
    const size_t shown = find->selected ? (*find->selected + 1) : 0;
    return std::to_string(shown) + "/" + std::to_string(find->total);
}

bool FindBar::openAllowed(bool altScreen, bool shift, bool primaryModifier) {
    if (!primaryModifier) return false;
    return altScreen ? shift : true;
}

std::vector<ContextMenuItem> buildContextMenu(bool hasSelection) {
    return {
        {ContextAction::Copy, "copy", "Copy", hasSelection, false},
        {ContextAction::Paste, "paste", "Paste", true, false},
        {ContextAction::SelectAll, "select-all", "Select All", true, false},
        {ContextAction::Find, "find", "Find", true, true},
        {ContextAction::ClearScrollback, "clear", "Clear Scrollback", true, true},
    };
}

bool shouldShowContextMenu(bool mouseTracking, bool shift) { return !mouseTracking || shift; }

ScrollbarGeometry scrollbarGeometry(const ScrollbarSnapshot &sb, double trackX, double trackY,
                                    double trackWidth, double trackHeight) {
    ScrollbarGeometry g;
    g.trackX = trackX;
    g.trackY = trackY;
    g.trackWidth = trackWidth;
    g.trackHeight = std::max(trackHeight, 0.0);
    g.thumbWidth = kScrollbarThumbWidth;
    const uint64_t total = std::max<uint64_t>(sb.total, 1);
    const uint64_t len = std::min<uint64_t>(sb.len, total);
    g.visible = total > len;
    if (!g.visible) return g;
    const double ratio = static_cast<double>(len) / static_cast<double>(total);
    g.thumbHeight = std::clamp(ratio * g.trackHeight, kScrollbarMinThumb, g.trackHeight);
    const double maxOffset = static_cast<double>(std::max<uint64_t>(total - len, 1));
    const double travel = std::max(g.trackHeight - g.thumbHeight, 0.0);
    g.thumbY = std::clamp(static_cast<double>(sb.offset) / maxOffset * travel, 0.0, travel);
    g.thumbX = g.trackX + (g.trackWidth - g.thumbWidth) / 2.0;
    g.maxRow = static_cast<double>(total - len);
    return g;
}

double scrollRowForPointer(const ScrollbarGeometry &geom, double pointerY) {
    if (!geom.visible) return 0.0;
    const double travel = std::max(geom.trackHeight - geom.thumbHeight, 0.0);
    const double frac =
        std::clamp((pointerY - geom.thumbHeight * 0.5) / std::max(travel, 1.0), 0.0, 1.0);
    return std::round(frac * geom.maxRow);
}

double scrollbarThumbY(const ScrollbarGeometry &geom, double offset, double y) {
    (void)geom;
    (void)offset;
    return y;
}

void CursorBlink::restart(uint64_t nowMs) {
    m_epochMs = nowMs;
    m_lastInputMs = nowMs;
    m_anchored = true;
}

void CursorBlink::setIdleMs(uint64_t idleMs) { m_idleMs = idleMs > 0 ? idleMs : kIdleMs; }

bool CursorBlink::resting(uint64_t nowMs) const {
    return m_anchored && nowMs >= m_lastInputMs && nowMs - m_lastInputMs >= m_idleMs;
}

bool CursorBlink::isLit(uint64_t nowMs) const {
    if (!m_anchored) return true;
    if (resting(nowMs)) return true;
    const uint64_t elapsed = nowMs >= m_epochMs ? nowMs - m_epochMs : 0;
    return (elapsed / kHalfPeriodMs) % 2 == 0;
}

std::optional<uint64_t> CursorBlink::nextEdgeMs(uint64_t nowMs) const {
    if (!m_anchored || resting(nowMs)) return std::nullopt;
    const uint64_t elapsed = nowMs >= m_epochMs ? nowMs - m_epochMs : 0;
    const uint64_t nextBoundary = m_epochMs + ((elapsed / kHalfPeriodMs) + 1) * kHalfPeriodMs;
    const uint64_t idleAt = m_lastInputMs + m_idleMs;
    return std::min(nextBoundary, idleAt);
}

std::string took(uint32_t ms) {
    if (ms < 1000) return std::to_string(ms) + " ms";
    if (ms < 60000) {
        char buf[32];
        std::snprintf(buf, sizeof(buf), "%.1f s", static_cast<double>(ms) / 1000.0);
        return buf;
    }
    return std::to_string(ms / 60000) + " min " + std::to_string((ms / 1000) % 60) + " s";
}

std::string markLabel(const CommandMark &mark) {
    std::string out;
    if (mark.exit) {
        out = "Exit " + std::to_string(*mark.exit);
    } else {
        out = "Finished";
    }
    out += " \xC2\xB7 " + took(mark.ms);
    return out;
}

RgbColor markColor(const CommandMark &mark) {
    if (mark.exit && *mark.exit == 0) return {0x2e, 0x9e, 0x5b};
    if (mark.exit) return {0xd9, 0x38, 0x48};
    return {0x8b, 0x8b, 0x91};
}

}  // namespace TerminalUx
