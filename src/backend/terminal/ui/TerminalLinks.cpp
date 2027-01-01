#include "TerminalLinks.h"

#include <algorithm>
#include <cctype>
#include <charconv>
#include <cstdlib>
#include <cstring>
#include <optional>
#include <string_view>
#include <unordered_set>
#include <utility>

namespace TerminalLinks {

namespace {

std::optional<uint32_t> parseU32(std::string_view text) {
    uint32_t value = 0;
    const auto [ptr, ec] = std::from_chars(text.data(), text.data() + text.size(), value);
    if (ec != std::errc{} || ptr != text.data() + text.size()) return std::nullopt;
    return value;
}

bool isUnicodeSpace(unsigned char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == '\f' || c == '\v';
}

std::string trimTrailing(const std::string &s, const char *chars) {
    size_t end = s.size();
    while (end > 0 && std::strchr(chars, s[end - 1])) --end;
    return s.substr(0, end);
}

bool startsWithCI(const std::string &s, const std::string &prefix) {
    if (s.size() < prefix.size()) return false;
    for (size_t i = 0; i < prefix.size(); ++i) {
        if (std::tolower(static_cast<unsigned char>(s[i])) !=
            std::tolower(static_cast<unsigned char>(prefix[i])))
            return false;
    }
    return true;
}

struct LogicalLine {
    std::string text;
    // per UTF-8 byte (col,row)：text 的 tokenRange/urlSlice 索引单位都是字节，
    // span() 回映射到列坐标必须逐字节同步（多字节字符的每个字节映射到同一
    // cell；否则非 ASCII 前缀会把后续 URL 的下划线整体右移）。
    std::vector<std::pair<uint16_t, uint16_t>> cells;
    std::optional<size_t> at;
};

LogicalLine lineAt(const TerminalSnapshot &snap, uint16_t col, uint16_t row) {
    LogicalLine out;
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row]) return out;
    int first = row;
    while (first > 0 && std::cmp_less(first, snap.screen_rows.size()) &&
           first - 1 < static_cast<int>(snap.screen_rows.size()) &&
           snap.screen_rows[static_cast<size_t>(first - 1)] &&
           snap.screen_rows[static_cast<size_t>(first - 1)]->wrapped)
        --first;
    int last = row;
    while (last + 1 < static_cast<int>(snap.screen_rows.size()) &&
           snap.screen_rows[static_cast<size_t>(last)] &&
           snap.screen_rows[static_cast<size_t>(last)]->wrapped)
        ++last;
    std::optional<size_t> lastCharByte;
    for (int r = first; r <= last; ++r) {
        const auto &rp = snap.screen_rows[static_cast<size_t>(r)];
        if (!rp) continue;
        const TerminalRow &tr = *rp;
        for (size_t c = 0; c < tr.cells.size() && c < snap.cols; ++c) {
            const RenderedCell &cell = tr.cells[c];
            if (cell.flags.contains(CellFlags::WideSpacerTail)) {
                if (std::cmp_equal(r, row) && static_cast<int>(c) == col) out.at = lastCharByte;
                continue;
            }
            if (std::cmp_equal(r, row) && static_cast<int>(c) == col) out.at = out.text.size();
            if (const auto ch = cell.grapheme.singleChar()) {
                std::string s;
                if (*ch < 0x80) {
                    s.push_back(static_cast<char>(*ch));
                } else {
                    // 单码点 UTF-8
                    uint32_t cp = *ch;
                    if (cp < 0x800) {
                        s.push_back(static_cast<char>(0xC0 | (cp >> 6)));
                        s.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                    } else if (cp < 0x10000) {
                        s.push_back(static_cast<char>(0xE0 | (cp >> 12)));
                        s.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                        s.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                    } else {
                        s.push_back(static_cast<char>(0xF0 | (cp >> 18)));
                        s.push_back(static_cast<char>(0x80 | ((cp >> 12) & 0x3F)));
                        s.push_back(static_cast<char>(0x80 | ((cp >> 6) & 0x3F)));
                        s.push_back(static_cast<char>(0x80 | (cp & 0x3F)));
                    }
                }
                out.text += s;
                for (size_t k = 0; k < s.size(); ++k)
                    out.cells.emplace_back(static_cast<uint16_t>(c), static_cast<uint16_t>(r));
                lastCharByte = out.text.size() - 1;
            } else if (cell.grapheme.isEmpty()) {
                out.text.push_back(' ');
                out.cells.emplace_back(static_cast<uint16_t>(c), static_cast<uint16_t>(r));
                lastCharByte = out.text.size() - 1;
            } else {
                const std::string cluster = tr.clusterStr(cell.grapheme);
                for (size_t k = 0; k < cluster.size(); ++k)
                    out.cells.emplace_back(static_cast<uint16_t>(c), static_cast<uint16_t>(r));
                out.text += cluster;
                lastCharByte = out.text.size() - 1;
            }
        }
        // 软换行行尾不足 cols 时补空格（opencode line_at 语义）
        if (tr.wrapped) {
            const size_t used = std::min<size_t>(tr.cells.size(), snap.cols);
            for (size_t c = used; c < snap.cols; ++c) {
                if (std::cmp_equal(r, row) && static_cast<int>(c) == col) out.at = out.text.size();
                out.text.push_back(' ');
                out.cells.emplace_back(static_cast<uint16_t>(c), static_cast<uint16_t>(r));
                lastCharByte = out.text.size() - 1;
            }
        }
    }
    if (row != static_cast<uint16_t>(last) && !snap.screen_rows[row]) return {};
    return out;
}

std::optional<std::pair<size_t, size_t>> tokenRange(const std::string &text, size_t at) {
    if (at >= text.size()) return std::nullopt;
    auto charAt = [&](size_t i) -> uint32_t { return static_cast<unsigned char>(text[i]); };
    if (isTokenStop(charAt(at))) return std::nullopt;
    size_t start = at;
    while (start > 0 && !isTokenStop(charAt(start - 1))) --start;
    size_t end = at;
    while (end < text.size() && !isTokenStop(charAt(end))) ++end;
    while (start < end && (text[start] == '(' || text[start] == '[' || text[start] == '{')) ++start;
    if (start >= end || start > at) return std::nullopt;
    return std::pair{start, end};
}

bool isNumericName(const std::string &p) {
    if (p.empty()) return false;
    return std::ranges::all_of(p, [](char raw) {
        const auto c = static_cast<unsigned char>(raw);
        return std::isdigit(c) != 0 || c == '.';
    });
}

std::string lowercaseHost(std::string host) {
    for (char &c : host) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    while (host.size() > 6 && host.ends_with(".local")) host.resize(host.size() - 6);
    return host;
}

bool isUnsafeDisplayChar(uint32_t cp) {
    return cp <= 0x1F || (cp >= 0x7F && cp <= 0x9F) || cp == 0x061C ||
           (cp >= 0x200B && cp <= 0x200F) || (cp >= 0x202A && cp <= 0x202E) || cp == 0x2060 ||
           (cp >= 0x2066 && cp <= 0x2069) || cp == 0xFEFF;
}

std::string stripUnsafeDisplay(const std::string &raw, bool *hadUnsafe) {
    std::string out;
    *hadUnsafe = false;
    for (size_t i = 0; i < raw.size();) {
        const unsigned char c = static_cast<unsigned char>(raw[i]);
        uint32_t cp = c;
        size_t len = 1;
        if ((c & 0xE0) == 0xC0 && i + 1 < raw.size()) {
            cp = c & 0x1F;
            len = 2;
        } else if ((c & 0xF0) == 0xE0 && i + 2 < raw.size()) {
            cp = c & 0x0F;
            len = 3;
        } else if ((c & 0xF8) == 0xF0 && i + 3 < raw.size()) {
            cp = c & 0x07;
            len = 4;
        }
        for (size_t k = 1; k < len; ++k)
            cp = (cp << 6) | (static_cast<unsigned char>(raw[i + k]) & 0x3F);
        if (isUnsafeDisplayChar(cp))
            *hadUnsafe = true;
        else
            out.append(raw, i, len);
        i += len;
    }
    return out;
}

std::string capChars(const std::string &s, size_t maxChars, bool *truncated) {
    size_t count = 0;
    size_t i = 0;
    *truncated = false;
    while (i < s.size()) {
        if (count >= maxChars) {
            *truncated = true;
            break;
        }
        const unsigned char c = static_cast<unsigned char>(s[i]);
        size_t len = 1;
        if ((c & 0xE0) == 0xC0)
            len = 2;
        else if ((c & 0xF0) == 0xE0)
            len = 3;
        else if ((c & 0xF8) == 0xF0)
            len = 4;
        i += std::min(len, s.size() - i);
        ++count;
    }
    if (*truncated) return s.substr(0, i) + "\xE2\x80\xA6";
    return s;
}

}  // namespace

bool isTokenStop(uint32_t cp) {
    if (cp < 128) {
        const char c = static_cast<char>(cp);
        if (isUnicodeSpace(static_cast<unsigned char>(c))) return true;
        return c == '"' || c == '\'' || c == '`' || c == '<' || c == '>' || c == '|';
    }
    return cp == 0x3000 || cp == 0x00A0;
}

bool looksLikePath(const std::string &path) {
    if (path.empty() || path.size() > 1024) return false;
    if (path.contains("://")) return false;
    const size_t slash = std::max(path.find_last_of('/'), path.find_last_of('\\'));
    const std::string name = slash == std::string::npos ? path : path.substr(slash + 1);
    if (name.empty()) return false;
    bool hasExt = false;
    const size_t dot = name.rfind('.');
    if (dot != std::string::npos && dot > 0 && dot + 1 < name.size()) {
        const std::string ext = name.substr(dot + 1);
        if (ext.size() <= 12) {
            hasExt = true;
            for (char raw : ext) {
                const auto c = static_cast<unsigned char>(raw);
                if (!std::isalnum(c)) {
                    hasExt = false;
                    break;
                }
            }
        }
    }
    const bool separated = (path.contains('/') || path.contains('\\')) && !name.empty();
    return (hasExt || separated) && !isNumericName(name);
}

std::optional<std::pair<size_t, std::string>> urlSlice(const std::string &word) {
    size_t best = std::string::npos;
    for (const char *scheme : {"https://", "http://", "file://"}) {
        const size_t pos = word.find(scheme);
        if (pos != std::string::npos) best = std::min(best, pos);
    }
    if (best == std::string::npos) return std::nullopt;
    std::string candidate = word.substr(best);
    while (true) {
        const std::string before = candidate;
        candidate = trimTrailing(candidate, ".,;:!?");
        if (!candidate.empty() &&
            (candidate.back() == ')' || candidate.back() == ']' || candidate.back() == '}')) {
            const char close = candidate.back();
            const char open = close == ')' ? '(' : close == ']' ? '[' : '{';
            const auto opens = std::count(candidate.begin(), candidate.end(), open);
            const auto closes = std::count(candidate.begin(), candidate.end(), close);
            if (opens < closes) candidate.pop_back();
        }
        if (candidate == before) break;
    }
    const size_t schemePos = candidate.find("://");
    if (schemePos == std::string::npos || candidate.size() <= schemePos + 3) return std::nullopt;
    return std::pair{best, candidate};
}

std::optional<ParsedFile> parseFile(const std::string &wordIn, const std::string &rest) {
    std::string word = trimTrailing(wordIn, ".,;:)]");
    ParsedFile out;
    std::string path = word;
    std::optional<uint32_t> line;
    // path(line,col) / path(line)
    const size_t open = path.rfind('(');
    if (open != std::string::npos) {
        std::string tail = path.substr(open + 1);
        if (!tail.empty() && tail.back() == ')') tail.pop_back();
        const size_t comma = tail.find(',');
        const std::string first = tail.substr(0, comma);
        if (const auto n = parseU32(first); n && looksLikePath(path.substr(0, open))) {
            out.path = path.substr(0, open);
            out.line = n;
            return out;
        }
    }
    // path:line:col / path:line
    for (int iter = 0; iter < 2; ++iter) {
        const size_t colon = path.rfind(':');
        if (colon == std::string::npos || colon <= 1) break;
        const std::string num = path.substr(colon + 1);
        if (num.empty()) break;
        bool digits = true;
        for (char raw : num) {
            const auto c = static_cast<unsigned char>(raw);
            if (!std::isdigit(c)) {
                digits = false;
                break;
            }
        }
        if (!digits) break;
        const auto parsedLine = parseU32(num);
        if (!parsedLine) break;
        line = parsedLine;
        path = path.substr(0, colon);
    }
    if (!line) {
        // rest 形如 `", line 9`（当前 token 是引号内文件名）或
        // path 为 File/at 且 rest 形如 ` "a.py", line 9`（整段引用）。
        const std::string &r = rest;
        size_t i = 0;
        while (i < r.size() && (r[i] == ' ' || r[i] == '\t')) ++i;
        bool parsedRest = false;
        if (i < r.size() && (r[i] == '"' || r[i] == '\'')) {
            const char quote = r[i];
            const std::string tail = std::string(1, quote) + ", line ";
            size_t pos = r.find(tail, i + 1);
            if (pos == std::string::npos && r.compare(i, tail.size(), tail) == 0)
                pos = i;  // rest 从闭引号开始：token 是引号内文件名
            if (pos != std::string::npos) {
                const std::string quoted = r.substr(i + 1, pos - i - 1);
                size_t j = pos + tail.size();
                while (j < r.size() && (r[j] == ' ' || r[j] == '\t')) ++j;
                size_t start = j;
                while (j < r.size() && std::isdigit(static_cast<unsigned char>(r[j]))) ++j;
                if (j > start && (path == "File" || path == "file" || path == "at")) {
                    path = quoted;
                    parsedRest = true;
                }
                if (j > start) {
                    line = parseU32(std::string_view(r).substr(start, j - start));
                    if (!line) return std::nullopt;
                }
            }
        }
        // token 本身在引号内（rest 以尾引号开头）：按单引号/双引号前缀形态处理
        if (!line && i == 0 && !r.empty()) {
            // 上面分支在 path 非 File 时已尝试解析 line；这里保留无引号前缀情形
        }
        (void)parsedRest;
    }
    if (!looksLikePath(path)) return std::nullopt;
    out.path = path;
    out.line = line;
    return out;
}

bool cellIsPlainStop(const TerminalSnapshot &snap, int col, int row) {
    if (row < 0 || std::cmp_greater_equal(row, snap.screen_rows.size()) || col < 0 ||
        std::cmp_greater_equal(col, snap.cols))
        return true;
    const auto &tp = snap.screen_rows[static_cast<size_t>(row)];
    if (!tp) return true;
    if (static_cast<size_t>(col) >= tp->cells.size()) return true;
    const RenderedCell &cell = tp->cells[static_cast<size_t>(col)];
    if (cell.flags.contains(CellFlags::WideSpacerTail)) return false;
    if (const auto ch = cell.grapheme.singleChar()) return isTokenStop(*ch);
    return cell.grapheme.isEmpty();
}

std::string osc8VisibleText(const TerminalSnapshot &snap, uint16_t col, uint16_t row) {
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row]) return {};
    const TerminalRow &tr = *snap.screen_rows[row];
    if (col >= tr.cells.size() || !tr.cells[col].flags.contains(CellFlags::Hyperlink)) return {};
    int a = col;
    int b = col;
    while (a > 0 && tr.cells[static_cast<size_t>(a - 1)].flags.contains(CellFlags::Hyperlink)) --a;
    while (b + 1 < static_cast<int>(tr.cells.size()) &&
           tr.cells[static_cast<size_t>(b) + 1].flags.contains(CellFlags::Hyperlink))
        ++b;
    std::string out;
    for (int i = a; i <= b; ++i) {
        const RenderedCell &cell = tr.cells[static_cast<size_t>(i)];
        if (cell.flags.contains(CellFlags::WideSpacerTail)) continue;
        tr.pushCellText(cell, &out);
    }
    const auto first = out.find_first_not_of(" \t");
    const auto last = out.find_last_not_of(" \t");
    if (first == std::string::npos) return {};
    return out.substr(first, last - first + 1);
}

std::optional<LinkTarget> at(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                             const HyperlinkResolver &resolver) {
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row] || col >= snap.cols)
        return std::nullopt;
    const TerminalRow &tr = *snap.screen_rows[row];
    if (col < tr.cells.size() && tr.cells[col].flags.contains(CellFlags::Hyperlink)) {
        if (resolver) {
            if (auto url = resolver(col, row)) {
                LinkTarget t;
                t.kind = LinkTarget::Kind::Osc8;
                t.url = *url;
                t.visible = osc8VisibleText(snap, col, row);
                return t;
            }
        }
        return std::nullopt;
    }
    if (cellIsPlainStop(snap, col, row)) return std::nullopt;

    // ASCII fast path
    if (tr.ascii_1to1 && col < tr.cells.size() &&
        (row <= 0 || !snap.screen_rows[row - 1] || !snap.screen_rows[row - 1]->wrapped) &&
        (!tr.wrapped || std::cmp_greater_equal(row + 1, snap.screen_rows.size()))) {
        const std::string &text = tr.text;
        const auto range = tokenRange(text, col);
        if (!range) return std::nullopt;
        const std::string word = text.substr(range->first, range->second - range->first);
        if (auto u = urlSlice(word)) {
            LinkTarget t;
            t.kind = LinkTarget::Kind::Url;
            t.url = u->second;
            return t;
        }
        const std::string rest = text.substr(range->second);
        if (auto f = parseFile(word, rest)) {
            LinkTarget t;
            t.kind = LinkTarget::Kind::File;
            t.path = f->path;
            t.line = f->line;
            return t;
        }
        return std::nullopt;
    }
    const LogicalLine line = lineAt(snap, col, row);
    if (!line.at) return std::nullopt;
    const auto range = tokenRange(line.text, *line.at);
    if (!range) return std::nullopt;
    const std::string word = line.text.substr(range->first, range->second - range->first);
    if (auto u = urlSlice(word)) {
        LinkTarget t;
        t.kind = LinkTarget::Kind::Url;
        t.url = u->second;
        return t;
    }
    const std::string rest = line.text.substr(range->second);
    if (auto f = parseFile(word, rest)) {
        LinkTarget t;
        t.kind = LinkTarget::Kind::File;
        t.path = f->path;
        t.line = f->line;
        return t;
    }
    return std::nullopt;
}

std::vector<LinkRun> span(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                          const HyperlinkResolver &resolver) {
    std::vector<LinkRun> runs;
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row] || col >= snap.cols) return runs;
    const TerminalRow &tr = *snap.screen_rows[row];
    if (col < tr.cells.size() && tr.cells[col].flags.contains(CellFlags::Hyperlink)) {
        int a = col;
        int b = col;
        while (a > 0 && tr.cells[static_cast<size_t>(a - 1)].flags.contains(CellFlags::Hyperlink))
            --a;
        while (b + 1 < static_cast<int>(tr.cells.size()) &&
               tr.cells[static_cast<size_t>(b) + 1].flags.contains(CellFlags::Hyperlink))
            ++b;
        runs.push_back({row, static_cast<uint16_t>(a), static_cast<uint16_t>(b + 1)});
        return runs;
    }
    (void)resolver;
    if (cellIsPlainStop(snap, col, row)) return runs;
    if (!at(snap, col, row, resolver)) return runs;
    if (tr.ascii_1to1 && col < tr.cells.size() &&
        (row <= 0 || !snap.screen_rows[row - 1] || !snap.screen_rows[row - 1]->wrapped) &&
        (!tr.wrapped || std::cmp_greater_equal(row + 1, snap.screen_rows.size()))) {
        const std::string &text = tr.text;
        const auto range = tokenRange(text, col);
        if (!range) return runs;
        const std::string word = text.substr(range->first, range->second - range->first);
        size_t start = range->first;
        size_t end = range->second;
        if (auto u = urlSlice(word)) {
            start = range->first + u->first;
            end = start + u->second.size();
        } else if (auto f = parseFile(word, text.substr(range->second))) {
            (void)f;
            const std::string trimmed = trimTrailing(word, ".,;:)]");
            end = range->first + trimmed.size();
        }
        if (start < end)
            runs.push_back({row, static_cast<uint16_t>(start),
                            static_cast<uint16_t>(std::min<size_t>(end, snap.cols))});
        return runs;
    }
    const LogicalLine line = lineAt(snap, col, row);
    if (!line.at) return runs;
    const auto range = tokenRange(line.text, *line.at);
    if (!range) return runs;
    const std::string word = line.text.substr(range->first, range->second - range->first);
    size_t start = range->first;
    size_t end = range->second;
    if (auto u = urlSlice(word)) {
        start = range->first + u->first;
        end = start + u->second.size();
    } else if (auto f = parseFile(word, line.text.substr(range->second))) {
        (void)f;
        end = range->first + trimTrailing(word, ".,;:)]").size();
    }
    // line.cells 按 UTF-8 字节同步映射到 (row,col)；连续字节落同一格 / 连续格
    // 合并成一条 run（run 的列坐标仍以 cell 为单位）
    std::vector<LinkRun> out;
    for (size_t i = start; i < end && i < line.cells.size(); ++i) {
        const auto [c, r] = line.cells[i];
        const uint16_t w = 1;
        if (!out.empty() && out.back().row == r && c <= out.back().endCol)
            out.back().endCol = static_cast<uint16_t>(std::max<int>(out.back().endCol, c + w));
        else
            out.push_back({r, c, static_cast<uint16_t>(c + w)});
    }
    return out;
}

bool isUrlAt(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
             const HyperlinkResolver &resolver) {
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row] || col >= snap.cols) return false;
    const TerminalRow &tr = *snap.screen_rows[row];
    if (col < tr.cells.size() && tr.cells[col].flags.contains(CellFlags::Hyperlink)) return true;
    auto target = at(snap, col, row, resolver);
    if (!target) return false;
    if (target->kind == LinkTarget::Kind::Url) return true;
    if (target->kind == LinkTarget::Kind::Osc8) return true;
    return false;
}

std::string percentDecode(const std::string &s) {
    std::string out;
    out.reserve(s.size());
    auto hex = [](char c) -> int {
        if (c >= '0' && c <= '9') return c - '0';
        if (c >= 'a' && c <= 'f') return c - 'a' + 10;
        if (c >= 'A' && c <= 'F') return c - 'A' + 10;
        return -1;
    };
    for (size_t i = 0; i < s.size(); ++i) {
        if (s[i] == '%' && i + 2 < s.size()) {
            const int hi = hex(s[i + 1]);
            const int lo = hex(s[i + 2]);
            if (hi >= 0 && lo >= 0) {
                out.push_back(static_cast<char>((hi << 4) | lo));
                i += 2;
                continue;
            }
        }
        out.push_back(s[i]);
    }
    return out;
}

bool isLocalOsc7Host(const std::string &host, const std::string &localHostname) {
    const std::string h = lowercaseHost(host);
    if (h.empty() || h == "localhost" || h == "127.0.0.1" || h == "::1") return true;
    if (!localHostname.empty()) return h == lowercaseHost(localHostname);
    const char *env = std::getenv("HOSTNAME");
    if (!env) env = std::getenv("HOST");
    return env && h == lowercaseHost(env);
}

std::string shellFolder(const TerminalSnapshot &snap, const std::string &startedIn, bool isLocal,
                        const std::string &localHostname) {
    std::string pwd = snap.pwd;
    if (!startsWithCI(pwd, "file://")) {
        // 非 file://：trim whitespace 与引号
        size_t a = 0, b = pwd.size();
        auto trimChar = [](char c) { return c == ' ' || c == '\t' || c == '"' || c == '\''; };
        while (a < b && trimChar(pwd[a])) ++a;
        while (b > a && trimChar(pwd[b - 1])) --b;
        const std::string p = pwd.substr(a, b - a);
        return p.empty() ? startedIn : p;
    }
    std::string rest = pwd.substr(7);
    if (rest.empty() || rest[0] == '/') return startedIn;  // 无 host 或 // 形式
    const size_t slash = rest.find('/');
    if (slash == std::string::npos) return startedIn;
    std::string host = percentDecode(rest.substr(0, slash));
    for (char raw : host) {
        const auto c = static_cast<unsigned char>(raw);
        if (c <= 0x20 || c == 0x7F || c == '\\') return startedIn;
    }
    if (isLocal && !isLocalOsc7Host(host, localHostname)) return startedIn;
    std::string decoded = percentDecode(rest.substr(slash));
    if (decoded.empty() || decoded.starts_with("//") || decoded.starts_with("/\\") ||
        decoded[0] == '\\')
        return startedIn;
    if (decoded.size() >= 3 && decoded[0] == '/' &&
        std::isalpha(static_cast<unsigned char>(decoded[1])) && decoded[2] == ':')
        decoded.erase(0, 1);
    return decoded;
}

std::string resolveFilePath(const LinkTarget &target, const std::string &folder) {
    std::string path = target.path;
    for (char &c : path)
        if (c == '\\') c = '/';
    const bool absolute = !path.empty() && path[0] == '/';
    std::string out;
    if (absolute || folder.empty()) {
        out = path;
    } else {
        std::string f = folder;
        for (char &c : f)
            if (c == '\\') c = '/';
        while (f.size() > 1 && f.back() == '/') f.pop_back();
        while (path.starts_with("./")) path.erase(0, 2);
        out = f + "/" + path;
    }
    if (target.line) out += ":" + std::to_string(*target.line);
    return out;
}

bool isHttpWithCredentials(const std::string &href) {
    std::string raw = href;
    // trim
    size_t a = 0, b = raw.size();
    while (a < b && std::isspace(static_cast<unsigned char>(raw[a]))) ++a;
    while (b > a && std::isspace(static_cast<unsigned char>(raw[b - 1]))) --b;
    raw = raw.substr(a, b - a);
    size_t schemeLen = 0;
    if (startsWithCI(raw, "http://"))
        schemeLen = 7;
    else if (startsWithCI(raw, "https://"))
        schemeLen = 8;
    else
        return false;
    std::string rest = raw.substr(schemeLen);
    const size_t delim = rest.find_first_of("/?#");
    const std::string authority = delim == std::string::npos ? rest : rest.substr(0, delim);
    if (authority.empty()) return false;
    for (char ch : authority) {
        const auto uc = static_cast<unsigned char>(ch);
        if (uc <= 0x20 || uc == 0x7F) return false;
    }
    const size_t at = authority.rfind('@');
    if (at == std::string::npos) return false;
    const std::string hostPort = authority.substr(at + 1);
    if (hostPort.empty()) return false;
    if (hostPort[0] == '[') return hostPort.contains(']');
    const size_t colon = hostPort.rfind(':');
    const std::string host = colon == std::string::npos ? hostPort : hostPort.substr(0, colon);
    return !host.empty();
}

bool isRawUncHref(const std::string &href) {
    std::string raw = href;
    size_t a = 0, b = raw.size();
    while (a < b && std::isspace(static_cast<unsigned char>(raw[a]))) ++a;
    while (b > a && std::isspace(static_cast<unsigned char>(raw[b - 1]))) --b;
    raw = raw.substr(a, b - a);
    auto hasUnsafe = [](const std::string &s) {
        return std::ranges::any_of(s, [](char i) {
            const auto c = static_cast<unsigned char>(i);
            return c <= 0x1F || c == 0x7F;
        });
    };
    auto hasUnc = [](const std::string &s) {
        return s.starts_with("//") || s.starts_with("\\\\") || s.contains(std::string("/?") + "?/");
    };
    if (hasUnsafe(raw)) return true;
    std::string lower;
    lower.reserve(raw.size());
    for (char c : raw)
        lower.push_back(static_cast<char>(std::tolower(static_cast<unsigned char>(c))));
    if (lower.starts_with("file:")) {
        std::string rest = lower.substr(5);
        if (rest.starts_with("\\\\")) return true;
        if (rest.starts_with("//")) {
            const std::string tail = rest.substr(2);
            const std::string host = tail.substr(0, tail.find('/'));
            if (!host.empty() && host != "localhost") return true;
            if (tail.starts_with("//")) return true;
        }
    }
    if (hasUnc(raw)) return true;
    const std::string decoded = percentDecode(raw);
    return hasUnsafe(decoded) || hasUnc(decoded);
}

Osc8Display formatOsc8Target(const std::string &raw) {
    Osc8Display out;
    std::string trimmed = raw;
    size_t a = 0, b = trimmed.size();
    while (a < b && std::isspace(static_cast<unsigned char>(trimmed[a]))) ++a;
    while (b > a && std::isspace(static_cast<unsigned char>(trimmed[b - 1]))) --b;
    trimmed = trimmed.substr(a, b - a);
    const std::string clean = stripUnsafeDisplay(trimmed, &out.hadUnsafeChars);
    bool truncated = false;
    if (!startsWithCI(clean, "http://") && !startsWithCI(clean, "https://")) {
        out.urlDisplay = capChars(clean, 240, &truncated);
        out.hasIdn = false;
        for (char ch : clean) {
            const auto uc = static_cast<unsigned char>(ch);
            if (uc >= 0x80) {
                out.hasIdn = true;
                break;
            }
        }
        return out;
    }
    const size_t schemeEnd = clean.find("://") + 3;
    const std::string scheme = clean.substr(0, schemeEnd);
    std::string rest = clean.substr(schemeEnd);
    const size_t delim = rest.find_first_of("/?#\\");
    const std::string authority = delim == std::string::npos ? rest : rest.substr(0, delim);
    const std::string tail = delim == std::string::npos ? std::string() : rest.substr(delim);
    std::string hostPort = authority;
    const size_t at = hostPort.rfind('@');
    if (at != std::string::npos) {
        out.hasUserinfo = true;
        hostPort = hostPort.substr(at + 1);
    }
    std::string host = hostPort;
    std::string portSuffix;
    if (!hostPort.empty() && hostPort[0] == '[') {
        const size_t close = hostPort.find(']');
        if (close != std::string::npos) {
            host = hostPort.substr(0, close + 1);
            portSuffix = hostPort.substr(close + 1);
        }
    } else {
        const size_t colon = hostPort.rfind(':');
        if (colon != std::string::npos) {
            const std::string port = hostPort.substr(colon + 1);
            bool allDigits = !port.empty();
            for (char ch : port) {
                const auto uc = static_cast<unsigned char>(ch);
                if (!std::isdigit(uc)) allDigits = false;
            }
            if (allDigits) {
                host = hostPort.substr(0, colon);
                portSuffix = ":" + port;
            }
        }
    }
    for (char &c : host) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    bool hostIdn = false;
    for (char ch : host) {
        const auto uc = static_cast<unsigned char>(ch);
        if (uc >= 0x80) {
            hostIdn = true;
            break;
        }
    }
    if (host.contains("xn--")) hostIdn = true;
    out.hasIdn = hostIdn;
    // registrable 拆分（多段 TLD 表）
    std::string stripped = host;
    bool trailingDot = !stripped.empty() && stripped.back() == '.';
    if (trailingDot) stripped.pop_back();
    std::vector<std::string> labels;
    size_t pos = 0;
    while (pos <= stripped.size()) {
        const size_t dot = stripped.find('.', pos);
        labels.push_back(
            stripped.substr(pos, dot == std::string::npos ? std::string::npos : dot - pos));
        if (dot == std::string::npos) break;
        pos = dot + 1;
    }
    static const char *multi[] = {"co.uk",  "org.uk", "gov.uk", "ac.uk",  "com.au",
                                  "net.au", "org.au", "co.jp",  "ne.jp",  "or.jp",
                                  "com.br", "co.nz",  "co.kr",  "com.cn", "com.tw",
                                  "com.sg", "com.hk", "co.in",  "co.za",  "com.mx"};
    size_t splitAt = 0;
    if (labels.size() >= 3 && !stripped.empty() && stripped[0] != '[' && !isNumericName(stripped)) {
        const std::string lastTwo = labels[labels.size() - 2] + "." + labels.back();
        bool multiHit = false;
        for (const char *m : multi) {
            if (lastTwo == m) {
                splitAt = labels.size() - 2;
                multiHit = true;
                break;
            }
        }
        if (!multiHit) splitAt = labels.size() - 2;
    }
    if (splitAt > 0) {
        for (size_t i = 0; i < splitAt; ++i) out.hostPrefix += (i ? "." : "") + labels[i];
        out.hostPrefix += ".";
        for (size_t i = splitAt; i < labels.size(); ++i)
            out.host += (i > splitAt ? "." : "") + labels[i];
        if (trailingDot) out.host += ".";
    } else {
        out.host = host;
    }
    out.hostSuffix = portSuffix;
    const std::string rebuilt = scheme + host + portSuffix + tail;
    out.urlDisplay = capChars(rebuilt, 240, &truncated);
    return out;
}

bool osc8NeedsConfirm(const std::string &visible, const std::string &url) {
    std::string trimmed = url;
    size_t a = 0, b = trimmed.size();
    while (a < b && std::isspace(static_cast<unsigned char>(trimmed[a]))) ++a;
    while (b > a && std::isspace(static_cast<unsigned char>(trimmed[b - 1]))) --b;
    trimmed = trimmed.substr(a, b - a);
    if (!startsWithCI(trimmed, "http://") && !startsWithCI(trimmed, "https://")) return true;
    bool unsafeVisible = false;
    const std::string visClean = stripUnsafeDisplay(visible, &unsafeVisible);
    if (unsafeVisible) return true;
    const Osc8Display disp = formatOsc8Target(trimmed);
    if (disp.hadUnsafeChars || disp.hasIdn || disp.hasUserinfo) return true;
    std::string visTrim = visClean;
    size_t va = 0, vb = visTrim.size();
    while (va < vb && std::isspace(static_cast<unsigned char>(visTrim[va]))) ++va;
    while (vb > va && std::isspace(static_cast<unsigned char>(visTrim[vb - 1]))) --vb;
    visTrim = visTrim.substr(va, vb - va);
    return visTrim != trimmed;
}

}  // namespace TerminalLinks

// HoverSpanCache implementation (must be outside anonymous namespace)
namespace TerminalLinks {

void HoverSpanCache::reset() {
    for (auto &s : m_slots) s = Slot{};
    m_stamp = 0;
    m_hits = 0;
    m_misses = 0;
}

HoverSpanCache::Key HoverSpanCache::makeKey(const TerminalSnapshot &snap, uint16_t row) {
    Key k;
    k.cols = snap.cols;
    k.rowCount = static_cast<uint32_t>(snap.screen_rows.size());
    int first = row;
    while (first > 0 && static_cast<size_t>(first - 1) < snap.screen_rows.size() &&
           snap.screen_rows[static_cast<size_t>(first - 1)] &&
           snap.screen_rows[static_cast<size_t>(first - 1)]->wrapped)
        --first;
    int last = row;
    while (last + 1 < static_cast<int>(snap.screen_rows.size()) &&
           static_cast<size_t>(last) < snap.screen_rows.size() &&
           snap.screen_rows[static_cast<size_t>(last)] &&
           snap.screen_rows[static_cast<size_t>(last)]->wrapped)
        ++last;
    k.firstRow = static_cast<uint32_t>(first);
    uint64_t lo = 1469598103934665603ull;
    uint64_t hi = 0x9e3779b97f4a7c15ull;
    auto mix = [](uint64_t *h, uint64_t v) {
        *h ^= v;
        *h *= 1099511628211ull;
    };
    for (int r = first; r <= last; ++r) {
        const TerminalRow *tr = static_cast<size_t>(r) < snap.screen_rows.size()
                                    ? snap.screen_rows[static_cast<size_t>(r)].get()
                                    : nullptr;
        mix(&lo, tr ? 1 : 0);
        mix(&lo, tr ? tr->id.lo : 0);
        mix(&lo, tr ? tr->id.hi : 0);
        mix(&lo, tr ? tr->content_hash : 0);
        mix(&hi, tr ? (tr->id.lo ^ (tr->content_hash * 0x9e3779b97f4a7c15ull)) : 0);
        mix(&hi, static_cast<uint64_t>(r));
    }
    k.hashLo = lo;
    k.hashHi = hi;
    return k;
}

bool HoverSpanCache::runContains(const std::vector<LinkRun> &runs, uint16_t col, uint16_t row) {
    return std::any_of(runs.cbegin(), runs.cend(), [col, row](const LinkRun &run) {
        return run.row == row && col >= run.startCol && col < run.endCol;
    });
}

HoverSpanCache::Slot *HoverSpanCache::find(const Key &key) {
    for (auto &s : m_slots) {
        if (s.valid && s.key == key) {
            s.stamp = ++m_stamp;
            return &s;
        }
    }
    return nullptr;
}

HoverSpanCache::Slot &HoverSpanCache::store(const Key &key) {
    Slot *victim = &m_slots[0];
    for (auto &s : m_slots) {
        if (!s.valid) {
            victim = &s;
            break;
        }
        if (s.stamp < victim->stamp) victim = &s;
    }
    victim->valid = true;
    victim->key = key;
    victim->runs.clear();
    victim->runsValid = false;
    victim->urlAt.reset();
    victim->stamp = ++m_stamp;
    return *victim;
}

std::vector<LinkRun> HoverSpanCache::spans(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                                           const HyperlinkResolver &resolver) {
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row] || col >= snap.cols) return {};
    const TerminalRow &tr = *snap.screen_rows[row];
    const bool hyperlinked =
        col < tr.cells.size() && tr.cells[col].flags.contains(CellFlags::Hyperlink);
    if (!hyperlinked && cellIsPlainStop(snap, col, row)) return {};
    const Key key = makeKey(snap, row);
    Slot *slot = find(key);
    if (slot && slot->runsValid && runContains(slot->runs, col, row)) {
        ++m_hits;
        return slot->runs;
    }
    ++m_misses;
    std::vector<LinkRun> fresh = span(snap, col, row, resolver);
    if (!fresh.empty()) {
        Slot &target = slot ? *slot : store(key);
        target.runs = std::move(fresh);
        target.runsValid = true;
        return target.runs;
    }
    return {};
}

bool HoverSpanCache::isUrlAt(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                             const HyperlinkResolver &resolver) {
    if (row >= snap.screen_rows.size() || !snap.screen_rows[row] || col >= snap.cols) return false;
    const Key key = makeKey(snap, row);
    Slot *slot = find(key);
    if (slot && slot->urlAt && slot->urlCol == col && slot->urlRow == row) {
        ++m_hits;
        return *slot->urlAt;
    }
    if (!slot) slot = &store(key);
    const bool result = TerminalLinks::isUrlAt(snap, col, row, resolver);
    slot->urlAt = result;
    slot->urlCol = col;
    slot->urlRow = row;
    return result;
}

size_t HoverSpanCache::estimatedBytes() const {
    size_t n = sizeof(*this);
    for (const auto &s : m_slots) n += s.runs.capacity() * sizeof(LinkRun);
    return n;
}

}  // namespace TerminalLinks
