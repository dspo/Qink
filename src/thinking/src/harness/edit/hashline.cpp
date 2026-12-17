// hashline Edit 机制实现。接口与契约见 hashline.h（CORE 子集）。
// 错误一律 std::expected / std::string（std::format 拼装），无可捕获异常；
// JS 绑定层（edit_module.cpp）把错误转成可捕获的 PlainError。
#include "harness/edit/hashline.h"

#include <xxhash.h>

#include <algorithm>
#include <cerrno>
#include <charconv>
#include <cstdint>
#include <cstring>
#include <deque>
#include <format>
#include <fstream>
#include <iterator>
#include <mutex>
#include <numeric>
#include <optional>
#include <set>
#include <tuple>
#include <utility>

#include "harness/io/jsonl.h"

namespace harness::edit {

namespace {

constexpr std::string_view kBom = "\xEF\xBB\xBF";  // U+FEFF

// getline 语义切行：'\n' 分隔，结尾换行不产空行，'\r' 保留原样。
[[nodiscard]] std::vector<std::string_view> SplitLines(std::string_view text) {
    std::vector<std::string_view> lines;
    for (size_t beg = 0; beg < text.size();) {
        const size_t nl = text.find('\n', beg);
        if (nl == std::string_view::npos) {
            lines.emplace_back(text.substr(beg));
            break;
        }
        lines.emplace_back(text.substr(beg, nl - beg));
        beg = nl + 1;
    }
    return lines;
}

[[nodiscard]] bool IsSpace(const char c) { return c == ' ' || c == '\t' || c == '\r'; }

// ASCII 首尾去空白（Rust str::trim 的 ASCII 子集：' '、'\t'、'\r'）。
[[nodiscard]] std::string_view Trim(std::string_view s) {
    while (!s.empty() && IsSpace(s.front())) s.remove_prefix(1);
    while (!s.empty() && IsSpace(s.back())) s.remove_suffix(1);
    return s;
}

[[nodiscard]] std::string_view TrimStart(std::string_view s) {
    while (!s.empty() && IsSpace(s.front())) s.remove_prefix(1);
    return s;
}

void AddWarning(std::vector<std::string> *warningsPtr, const std::string_view msg) {
    auto &warnings = *warningsPtr;
    if (std::find(warnings.begin(), warnings.end(), msg) == warnings.end()) {
        warnings.emplace_back(msg);
    }
}

// ---- tag 出身登记（进程局部；区分「漂移」与「从未铸造」，见 hashline.h）----

constexpr size_t kMaxMintedTags = 4096;
std::mutex g_tag_mu;
std::deque<std::string> g_tag_order;  // FIFO 淘汰序
std::set<std::string> g_tag_set;

}  // namespace

void RecordMintedTag(std::string tag) {
    const std::scoped_lock lock(g_tag_mu);
    if (g_tag_set.insert(tag).second) {
        g_tag_order.push_back(std::move(tag));
        if (g_tag_order.size() > kMaxMintedTags) {
            g_tag_set.erase(g_tag_order.front());
            g_tag_order.pop_front();
        }
    }
}

bool TagMinted(const std::string_view tag) {
    const std::scoped_lock lock(g_tag_mu);
    return g_tag_set.contains(std::string(tag));
}

// ---- 内容指纹 ----

bool HasBom(const std::string_view raw) { return raw.starts_with(kBom); }

bool DetectCrlf(const std::string_view raw) { return raw.contains("\r\n"); }

std::string NormalizeToLf(const std::string_view raw) {
    const std::string_view body = HasBom(raw) ? raw.substr(kBom.size()) : raw;
    std::string out;
    out.reserve(body.size());
    for (size_t i = 0; i < body.size(); ++i) {
        if (body[i] == '\r') {
            if (i + 1 < body.size() && body[i + 1] == '\n') continue;  // CRLF：弃 \r 留 \n
            out.push_back('\n');                                       // 孤立 CR → LF
        } else {
            out.push_back(body[i]);
        }
    }
    return out;
}

std::string Tag(const std::string_view content) {
    const std::string lf = NormalizeToLf(content);
    std::string normalized;
    normalized.reserve(lf.size());
    bool first = true;
    for (std::string_view line : SplitLines(lf)) {
        while (!line.empty() &&
               (line.back() == ' ' || line.back() == '\t' || line.back() == '\r')) {
            line.remove_suffix(1);  // 行尾空白（空格/tab/'\r'）不参与指纹
        }
        if (!first) normalized.push_back('\n');
        normalized.append(line);
        first = false;
    }
    // 结尾换行符不参与指纹（见 hashline.h 注）：getline 语义切行天然丢弃它，
    // 使 engine:fs read_file 形状（JS Read 侧）与原始字节形状（EditFile 侧）同 tag。
    const uint32_t h = XXH32(normalized.data(), normalized.size(), 0);
    return std::format("{:06X}", h & 0xFFFFFFu);
}

std::string TagOfRawFile(const std::string_view raw) {
    // read_file 投影：getline 语义 join '\n'（保留 '\r'），再走 Tag()。
    std::string projected;
    projected.reserve(raw.size());
    bool first = true;
    for (std::string_view line : SplitLines(raw)) {
        if (!first) projected.push_back('\n');
        projected.append(line);
        first = false;
    }
    return Tag(projected);
}

std::string Persist(const std::string_view lf_text, const bool crlf, const bool bom,
                    const bool trailing_nl) {
    std::string out;
    out.reserve(lf_text.size() + kBom.size() + 2);
    if (bom) out.append(kBom);
    if (crlf) {
        // split('\n') 语义：段间放 CRLF（结尾换行产生的末尾空段恰好多一个 CRLF，
        // 与「结尾换行」需求吻合）。
        size_t beg = 0;
        bool first = true;
        for (;;) {
            const size_t nl = lf_text.find('\n', beg);
            const std::string_view seg =
                nl == std::string_view::npos ? lf_text.substr(beg) : lf_text.substr(beg, nl - beg);
            if (!first) out.append("\r\n");
            out.append(seg);
            first = false;
            if (nl == std::string_view::npos) break;
            beg = nl + 1;
        }
    } else {
        out.append(lf_text);
    }
    if (trailing_nl && !lf_text.empty()) out.append(crlf ? "\r\n" : "\n");
    return out;
}

// ---- patch 解析（parser.rs CORE 子集）----

namespace {

// 容错警告文案（模型可读，逐 patch 去重；仅保留 CORE 分支对应的条目）。
constexpr std::string_view kWarnBareBody =
    "Accepted body row(s) without the `+` prefix as literal content. Prefer explicit `+TEXT` "
    "rows so intent is unambiguous.";
constexpr std::string_view kWarnMinusBullet =
    "Kept `- `-prefixed Markdown bullet row(s) as literal content. The explicit form is "
    "`+- item`.";
constexpr std::string_view kWarnDiffOldRows =
    "Discarded `-old` row(s) from a hunk body: the SWAP/DEL range already removes the old "
    "lines; the body carries only the NEW content as `+TEXT` rows.";
constexpr std::string_view kWarnEmptySwap =
    "Interpreted an empty `SWAP` body as deletion. Use `DEL N.=M` for bodyless deletes.";
constexpr std::string_view kWarnBodylessColon =
    "Ignored a trailing `:` on a bodyless `DEL`. Body-less directives take no colon "
    "(e.g. `DEL N.=M`).";

// 体行：流式收集 + 出处行号（错误定位用）。
struct BodyRow {
    std::string text;
    size_t line_no = 0;
    bool bare = false;  // false = 模型显式写了 `+` 前缀
};

[[nodiscard]] bool IsMinusRow(const BodyRow &r) {
    return r.bare && TrimStart(r.text).starts_with('-');
}

// 待归属体：已收行 + 悬空空行（后续体行证明其为体内容时才提交）。
struct PendingBody {
    std::vector<BodyRow> rows;
    std::vector<BodyRow> deferred_blanks;
};

[[nodiscard]] bool IsValidTag(const std::string_view tag) {
    if (tag.size() != 6) return false;
    const auto isUpperHex = [](char c) { return (c >= '0' && c <= '9') || (c >= 'A' && c <= 'F'); };
    return std::ranges::all_of(tag, isUpperHex);
}

// 剥引号（"..." / '...'）——路径含空格时的显式形状。
[[nodiscard]] std::string Unquote(std::string_view s) {
    if (s.size() >= 2 &&
        ((s.front() == '"' && s.back() == '"') || (s.front() == '\'' && s.back() == '\''))) {
        return std::string(s.substr(1, s.size() - 2));
    }
    return std::string(s);
}

// `[PATH#TAG]` → section；不是合法头 → nullopt。
[[nodiscard]] std::optional<FilePatch> ParseSectionHeader(const std::string_view trimmed) {
    if (trimmed.size() < 2 || trimmed.front() != '[' || trimmed.back() != ']') return std::nullopt;
    const std::string_view inner = trimmed.substr(1, trimmed.size() - 2);
    const size_t hash = inner.rfind('#');
    if (hash == std::string_view::npos) return std::nullopt;
    const std::string_view tag = inner.substr(hash + 1);
    if (!IsValidTag(tag)) return std::nullopt;
    FilePatch fp;
    fp.path = Unquote(Trim(inner.substr(0, hash)));
    fp.tag = std::string(tag);
    return fp;
}

// 1 起始行号（[1-9]\d*）→ (n, 余下文本)。
[[nodiscard]] std::expected<std::pair<size_t, std::string_view>, std::string> ParseLid(
    const std::string_view s) {
    std::string_view t = s;
    if (!t.empty() && t.front() == ' ') t.remove_prefix(1);
    if (t.empty() || t.front() < '1' || t.front() > '9') {
        return std::unexpected(
            std::format("expected a line number (non-zero digit prefix): \"{}\"", t));
    }
    size_t end = 0;
    while (end < t.size() && t[end] >= '0' && t[end] <= '9') ++end;
    size_t n = 0;
    const auto *begin = t.begin();
    const auto r = std::from_chars(begin, begin + end, n);
    if (r.ec != std::errc{} || std::cmp_not_equal(r.ptr - t.data(), end)) {
        return std::unexpected(std::format("line number overflow: \"{}\"", t));
    }
    return std::make_pair(n, t.substr(end));
}

// 区间分隔符宽容解析（parse_range）：`-`/`=`/`.`/空格/`…` 混连皆可，悬空分隔符
// （后无终止行号）坍缩为 N.=N。返回 (start, end, 余下文本)。
[[nodiscard]] std::expected<std::tuple<size_t, size_t, std::string_view>, std::string> ParseRange(
    const std::string_view s) {
    auto head = ParseLid(s);
    if (!head) return std::unexpected(head.error());
    const auto [start, rest] = *head;
    size_t i = 0;
    bool saw_sep = false;
    while (i < rest.size()) {
        const char b = rest[i];
        if (b == ' ' || b == '\t' || b == '-' || b == '.' || b == '=') {
            if (b != ' ' && b != '\t') saw_sep = true;
            ++i;
            continue;
        }
        if (rest.substr(i).starts_with("\xE2\x80\xA6")) {  // '…'
            saw_sep = true;
            i += 3;
            continue;
        }
        break;
    }
    if (i < rest.size() && rest[i] >= '1' && rest[i] <= '9') {
        auto tail = ParseLid(rest.substr(i));
        if (!tail) return std::unexpected(tail.error());
        const auto [end, after] = *tail;
        if (end < start) {
            return std::unexpected(std::format("range end {} is less than start {}", end, start));
        }
        return std::make_tuple(start, end, after);
    }
    if (saw_sep && (i == rest.size() || rest[i] == ':')) {
        return std::make_tuple(start, start, rest.substr(i));  // 悬空分隔符 → N.=N
    }
    return std::make_tuple(start, start, rest);  // 无分隔符 → 单行
}

[[nodiscard]] std::expected<void, std::string> ExpectColon(const std::string_view s) {
    const std::string_view t = Trim(s);
    if (t == ":") return {};
    return std::unexpected(std::format(
        "expected `:` terminator, got \"{}\". Body-bearing directives end with `:`: "
        "`SWAP N.=M:` / `INS.PRE N:` / `INS.POST N:` / `INS.HEAD:` / `INS.TAIL:`; "
        "body-less `DEL` has no colon (e.g. `DEL N.=M`). If you wrote `N:M` you most likely "
        "mistyped `N.=M:`.",
        t));
}

[[nodiscard]] std::expected<void, std::string> ExpectBodyless(const std::string_view s) {
    const std::string_view t = Trim(s);
    if (t.empty() || t == ":") return {};  // 游离 `:` 由调用方出警告
    return std::unexpected(std::format("expected end of line, got \"{}\"", t));
}

// `+TEXT` → TEXT；`+` 独占 → ""；`+-x`/`++x` → 字面。非 `+` 行 → nullopt。
[[nodiscard]] std::optional<std::string> StripBodyPrefix(const std::string_view line) {
    if (line.empty() || line.front() != '+') return std::nullopt;
    return std::string(line.substr(1));
}

// 行首是否 hashline 指令关键字：体内出现即按「malformed header」报错而非内容。
[[nodiscard]] bool LooksLikeOpHeader(const std::string_view trimmed) {
    return trimmed.starts_with("SWAP ") || trimmed.starts_with("SWAP.BLK ") ||
           trimmed.starts_with("DEL ") || trimmed.starts_with("DEL.BLK ") ||
           trimmed.starts_with("CUT ") || trimmed.starts_with("CUT.BLK ") ||
           trimmed.starts_with("INS.") || trimmed.starts_with("PASTE.") ||
           trimmed.starts_with("MV ") || trimmed == "REM";
}

struct OpHeader {
    bool ok = false;
    bool body_bearing = false;
    Op op;
    std::string error;
};

[[nodiscard]] OpHeader OpHeaderError(std::string error) {
    OpHeader h;
    h.error = std::move(error);
    return h;
}

// op 头解析（CORE：SWAP / DEL / INS.*）。
[[nodiscard]] OpHeader ParseOpHeader(const std::string_view line) {
    if (line.starts_with("SWAP ")) {
        OpHeader h;
        auto r = ParseRange(line.substr(5));
        if (!r) {
            h.error = r.error();
            return h;
        }
        auto [start, end, tail] = *r;
        auto colon = ExpectColon(tail);
        if (!colon) {
            h.error = colon.error();
            return h;
        }
        h.ok = true;
        h.body_bearing = true;
        h.op.kind = Op::Kind::Swap;
        h.op.start = start;
        h.op.end = end;
        return h;
    }
    if (line.starts_with("DEL ")) {
        OpHeader h;
        auto r = ParseRange(line.substr(4));
        if (!r) {
            h.error = r.error();
            return h;
        }
        auto [start, end, tail] = *r;
        auto tail_ok = ExpectBodyless(tail);
        if (!tail_ok) {
            h.error = tail_ok.error();
            return h;
        }
        h.ok = true;
        h.op.kind = Op::Kind::Del;
        h.op.start = start;
        h.op.end = end;
        return h;
    }
    if (line.starts_with("INS.")) {
        const std::string_view rest = line.substr(4);
        auto make_ins = [](const InsPos pos, const bool anchored, const size_t anchor,
                           std::expected<void, std::string> colon) -> OpHeader {
            OpHeader h;
            if (!colon) {
                h.error = colon.error();
                return h;
            }
            h.ok = true;
            h.body_bearing = true;
            h.op.kind = Op::Kind::Ins;
            h.op.pos = pos;
            h.op.anchor_set = anchored;
            h.op.anchor = anchor;
            return h;
        };
        if (rest.starts_with("PRE ")) {
            auto lid = ParseLid(rest.substr(4));
            if (!lid) return OpHeaderError(lid.error());
            return make_ins(InsPos::Pre, true, lid->first, ExpectColon(lid->second));
        }
        if (rest.starts_with("POST ")) {
            auto lid = ParseLid(rest.substr(5));
            if (!lid) return OpHeaderError(lid.error());
            return make_ins(InsPos::Post, true, lid->first, ExpectColon(lid->second));
        }
        if (rest.starts_with("HEAD")) {
            return make_ins(InsPos::Head, false, 0, ExpectColon(rest.substr(4)));
        }
        if (rest.starts_with("TAIL")) {
            return make_ins(InsPos::Tail, false, 0, ExpectColon(rest.substr(4)));
        }
        return OpHeaderError("unknown INS position (expected PRE/POST/HEAD/TAIL)");
    }
    return OpHeaderError(
        "unrecognized op header. Hint: body rows (the content to insert/replace) must "
        "start with `+` (e.g. `+new content`); a lone `+` on a line denotes an empty "
        "line, and `+-x`/`++x` escape literal `-`/`+`. Valid directives: `SWAP N.=M:` / "
        "`DEL N.=M` / `INS.PRE N:` / `INS.POST N:` / `INS.HEAD:` / `INS.TAIL:`.");
}

// Markdown bullet：可选缩进 + `-` + 恰一个空格 + 内容（统一 diff 删除行几乎不匹配）。
[[nodiscard]] bool IsMdBullet(std::string_view t) {
    t = TrimStart(t);
    if (!t.starts_with('-')) return false;
    t.remove_prefix(1);
    if (!t.starts_with(' ')) return false;
    t.remove_prefix(1);
    return !t.empty() && t.front() != ' ';
}

// 裸 `-` 行处置（resolve_minus_rows）：bullet 行按内容保留；与显式 `+` 行并存的
// 非 bullet `-` 行按统一 diff 残留丢弃；其余拒收（fail closed）。
[[nodiscard]] std::expected<void, ParseError> ResolveMinusRows(
    std::vector<BodyRow> *rowsPtr, std::vector<std::string> *warningsPtr) {
    auto &rows = *rowsPtr;
    auto &warnings = *warningsPtr;
    const auto first_minus =
        std::find_if(rows.begin(), rows.end(), [](const BodyRow &r) { return IsMinusRow(r); });
    if (first_minus == rows.end()) return {};

    bool all_bullet = true;
    bool has_explicit = false;
    bool has_explicit_bullet = false;
    for (const BodyRow &r : rows) {
        if (IsMinusRow(r) && !IsMdBullet(r.text)) all_bullet = false;
        if (!r.bare) {
            has_explicit = true;
            if (IsMdBullet(r.text)) has_explicit_bullet = true;
        }
    }
    if (all_bullet && (!has_explicit || has_explicit_bullet)) {
        AddWarning(&warnings, kWarnMinusBullet);
        return {};
    }
    if (has_explicit && !all_bullet) {
        std::erase_if(rows, [](const BodyRow &r) { return IsMinusRow(r); });
        AddWarning(&warnings, kWarnDiffOldRows);
        return {};
    }
    return std::unexpected(ParseError{
        first_minus->line_no,
        "`-` rows are unified-diff deletions, not hashline body content. The SWAP/DEL range "
        "already removes the old lines; the body carries only the NEW content as `+TEXT` rows. "
        "For a literal Markdown bullet write `+- item`."});
}

}  // namespace

std::expected<ParsedPatch, ParseError> ParsePatch(const std::string_view patch) {
    ParsedPatch result;

    // 待归属体 flush：归属最近 section 的最近 op；空 SWAP 体 → DEL；空 INS 体 → 报错。
    auto flush_body = [](std::vector<FilePatch> *filesPtr, std::vector<std::string> *warningsPtr,
                         std::optional<PendingBody> *pendingPtr) -> std::optional<ParseError> {
        auto &files = *filesPtr;
        auto &warnings = *warningsPtr;
        auto &pending = *pendingPtr;
        if (!pending) return std::nullopt;
        PendingBody pb = std::move(*pending);
        pending.reset();
        pb.deferred_blanks.clear();  // 尾部悬空空行属排版噪音

        if (auto minus = ResolveMinusRows(&pb.rows, &warnings); !minus) {
            return minus.error();
        }
        std::vector<std::string> body;
        body.reserve(pb.rows.size());
        for (BodyRow &r : pb.rows) body.push_back(std::move(r.text));

        if (files.empty()) return std::nullopt;  // 无 section：静默丢弃
        FilePatch &sec = files.back();
        if (sec.ops.empty()) return std::nullopt;
        Op &last = sec.ops.back();
        if (last.kind == Op::Kind::Swap) {
            if (body.empty()) {
                AddWarning(&warnings, kWarnEmptySwap);
                last.kind = Op::Kind::Del;  // 空 SWAP 体 = 删除
            } else {
                last.body = std::move(body);
            }
        } else if (last.kind == Op::Kind::Ins) {
            if (body.empty()) {
                return ParseError{0,
                                  "INS header has no body rows — `INS` takes at least one "
                                  "`+TEXT` row; use `DEL` for bodyless deletes"};
            }
            last.body = std::move(body);
        }
        return std::nullopt;
    };

    std::optional<PendingBody> pending;

    const std::vector<std::string_view> raw_lines = SplitLines(patch);
    for (size_t idx = 0; idx < raw_lines.size(); ++idx) {
        const size_t line_no = idx + 1;
        std::string_view line = raw_lines[idx];
        if (!line.empty() && line.back() == '\r') line.remove_suffix(1);
        const std::string_view trimmed = Trim(line);

        // 可选信封标记：任意位置出现即静默吞掉。
        if (trimmed == "*** Begin Patch" || trimmed == "*** End Patch") continue;
        // apply_patch 信封是另一套文法：具名报错引导模型改写。
        if (trimmed.starts_with("*** Update File:") || trimmed.starts_with("*** Add File:") ||
            trimmed.starts_with("*** Delete File:") || trimmed.starts_with("*** Move to:")) {
            return std::unexpected(ParseError{
                line_no,
                std::format("\"{}\" is an apply_patch envelope; this is hashline grammar. Open "
                            "each file with a `[path#TAG]` header (from your latest `read`) and "
                            "edit with `SWAP N.=M:` / `DEL N.=M` / `INS.PRE N:`.",
                            trimmed)});
        }

        // 空行：体内在途 → 悬空（后续体行证明其为体内容才提交）；体外 → 纯排版。
        if (trimmed.empty()) {
            if (pending) {
                pending->deferred_blanks.push_back({std::string(line), line_no, true});
            }
            continue;
        }

        // 合法 section 头终结在途体。
        if (auto section = ParseSectionHeader(trimmed)) {
            if (auto e = flush_body(&result.files, &result.warnings, &pending)) {
                return std::unexpected(*e);
            }
            result.files.push_back(std::move(*section));
            continue;
        }

        // 括号行但不是合法头：缺 tag 的 mistyped header，fail closed。
        if (trimmed.front() == '[' && trimmed.back() == ']') {
            return std::unexpected(ParseError{
                line_no,
                std::format("section header \"{}\" is missing a valid 6-hex snapshot tag. Copy "
                            "the exact `[path#TAG]` header from your latest `read` of this file.",
                            trimmed)});
        }

        // op 头。
        OpHeader head = ParseOpHeader(trimmed);
        if (head.ok) {
            if (auto e = flush_body(&result.files, &result.warnings, &pending)) {
                return std::unexpected(*e);
            }
            if (!result.files.empty()) {
                result.files.back().ops.push_back(head.op);
                if (head.body_bearing) {
                    pending.emplace();
                } else if (trimmed.ends_with(':')) {
                    AddWarning(&result.warnings, kWarnBodylessColon);
                }
            }
            continue;
        }

        // 非头：显式 `+` 行续体。
        if (pending) {
            if (auto rest = StripBodyPrefix(line)) {
                auto &pb = *pending;
                if (!pb.deferred_blanks.empty()) {
                    // 后续行证明悬空空行是体内容。
                    pb.rows.insert(pb.rows.end(), pb.deferred_blanks.begin(),
                                   pb.deferred_blanks.end());
                    pb.deferred_blanks.clear();
                }
                pb.rows.push_back({std::move(*rest), line_no, false});
                continue;
            }
            // 体内非指令行 → 裸体行容错。
            if (!LooksLikeOpHeader(trimmed)) {
                auto &pb = *pending;
                const bool minus = TrimStart(line).starts_with('-');
                if (!pb.deferred_blanks.empty()) {
                    pb.rows.insert(pb.rows.end(), pb.deferred_blanks.begin(),
                                   pb.deferred_blanks.end());
                    pb.deferred_blanks.clear();
                    AddWarning(&result.warnings, kWarnBareBody);
                }
                pb.rows.push_back({std::string(line), line_no, true});
                if (!minus) AddWarning(&result.warnings, kWarnBareBody);
                continue;
            }
        }
        return std::unexpected(ParseError{line_no, head.error});
    }

    if (auto e = flush_body(&result.files, &result.warnings, &pending)) {
        return std::unexpected(*e);
    }
    if (result.files.empty()) {
        return std::unexpected(ParseError{0, "patch contains no [PATH#TAG] section"});
    }

    // 同路径 section 合并（merge_same_path_sections）：同 tag 视作同一快照的先后
    // 补丁，ops 合并一次应用；异 tag = 混引了不同 read，拒收并引导重读。
    std::vector<FilePatch> merged;
    for (FilePatch &section : result.files) {
        FilePatch *existing = nullptr;
        for (FilePatch &m : merged) {
            if (m.path == section.path) {
                existing = &m;
                break;
            }
        }
        if (existing == nullptr) {
            merged.push_back(std::move(section));
            continue;
        }
        if (existing->tag != section.tag) {
            return std::unexpected(ParseError{
                0, std::format("two sections open {} with different tags (#{} then #{}) — they "
                               "cite different reads of one file. Re-read it and re-issue the "
                               "edits under the fresh single [path#tag] header, or split them "
                               "into separate Edit calls.",
                               existing->path, existing->tag, section.tag)});
        }
        existing->ops.insert(existing->ops.end(), section.ops.begin(), section.ops.end());
    }
    result.files = std::move(merged);
    return result;
}

// ---- apply（apply.rs CORE 子集）----

namespace {

struct ResolvedOp {
    Op::Kind kind = Op::Kind::Swap;
    size_t start = 0;  // Swap/Del：1 起始闭区间
    size_t end = 0;
    bool anchor_set = false;
    size_t anchor = 0;
    InsPos pos = InsPos::Pre;
    std::vector<std::string> body;

    [[nodiscard]] size_t PrimaryLine() const {
        if (kind == Op::Kind::Ins) return anchor_set ? anchor : 0;  // HEAD 排最末（最低）
        return start;
    }
};

[[nodiscard]] std::optional<std::string> ValidateRange(const size_t start, const size_t end,
                                                       const size_t len) {
    if (start == 0 || end == 0) return std::string("line numbers must be >= 1");
    if (start > end) return std::format("range start {} is greater than end {}", start, end);
    if (end > len) return std::format("range end {} out of bounds (file has {} lines)", end, len);
    return std::nullopt;
}

// 插入落点（0 起始下标）——冲突检测用；TAIL 落在末行之后，无消费区间可达 → nullopt。
[[nodiscard]] std::optional<size_t> InsertionIndex(const ResolvedOp &r) {
    switch (r.pos) {
        case InsPos::Head:
            return 0;
        case InsPos::Tail:
            return std::nullopt;
        case InsPos::Pre:
            return r.anchor - 1;
        case InsPos::Post:
            return r.anchor;
    }
    return std::nullopt;
}

// 行的净括号平衡（()[]{}），跳过 `//` 与 `/* */` 注释、字符串字面量与反引号模板
// （逐行版：块注释/字符串状态不跨行）。
[[nodiscard]] int NetBalance(const std::string_view line) {
    int balance = 0;
    bool in_string = false;
    char quote = '\0';
    bool in_block_comment = false;
    for (size_t i = 0; i < line.size(); ++i) {
        const char c = line[i];
        const char next = i + 1 < line.size() ? line[i + 1] : '\0';
        if (in_block_comment) {
            if (c == '*' && next == '/') {
                in_block_comment = false;
                ++i;
            }
            continue;
        }
        if (in_string) {
            if (c == '\\') {
                ++i;
                continue;
            }
            if (c == quote) in_string = false;
            continue;
        }
        if (c == '/' && next == '/') break;
        if (c == '/' && next == '*') {
            in_block_comment = true;
            ++i;
            continue;
        }
        if (c == '"' || c == '\'' || c == '`') {
            in_string = true;
            quote = c;
            continue;
        }
        if (c == '(' || c == '[' || c == '{') {
            ++balance;
        } else if (c == ')' || c == ']' || c == '}') {
            --balance;
        }
    }
    return balance;
}

// SWAP 体边界修剪（repair_boundaries）：体回声了紧邻区间上/下方的行（模型复读
// 上下文的常见错误）时剪掉。下方回声仅在回声行为 closer/中性（净平衡 ≤ 0）时剪；
// 上方回声仅在 opener/中性（≥ 0）时剪；体至少保留一行（否则 SWAP 静默变 DEL）。
[[nodiscard]] std::vector<std::string> RepairBoundaries(const std::vector<std::string> &lines,
                                                        const size_t start, const size_t end,
                                                        const std::vector<std::string> &body) {
    if (body.empty()) return body;
    std::vector<std::string> repaired = body;

    // 尾部回声：与区间下方一行（0 起 end 下标）相同的 closer/中性行。
    while (repaired.size() > 1 && end < lines.size()) {
        if (repaired.back() == lines[end] && NetBalance(repaired.back()) <= 0) {
            repaired.pop_back();
        } else {
            break;
        }
    }
    // 头部回声：与区间上方一行（0 起 start-2 下标）相同的 opener/中性行。
    while (repaired.size() > 1 && start >= 2) {
        if (repaired.front() == lines[start - 2] && NetBalance(repaired.front()) >= 0) {
            repaired.erase(repaired.begin());
        } else {
            break;
        }
    }
    return repaired;
}

}  // namespace

std::expected<ApplyResult, std::string> Apply(const std::string_view lf_text,
                                              const std::vector<Op> &ops) {
    std::vector<std::string> lines;
    for (std::string_view l : SplitLines(lf_text)) lines.emplace_back(l);
    const size_t n = lines.size();

    // 逐 op 解析 + 校验（行界 / INS 体非空 / INS 锚界）。
    std::vector<ResolvedOp> resolved;
    resolved.reserve(ops.size());
    for (const Op &op : ops) {
        ResolvedOp r;
        r.kind = op.kind;
        r.start = op.start;
        r.end = op.end;
        r.anchor_set = op.anchor_set;
        r.anchor = op.anchor;
        r.pos = op.pos;
        r.body = op.body;
        switch (op.kind) {
            case Op::Kind::Swap: {
                if (auto e = ValidateRange(op.start, op.end, n)) return std::unexpected(*e);
                r.body = RepairBoundaries(lines, op.start, op.end, op.body);
                break;
            }
            case Op::Kind::Del: {
                if (auto e = ValidateRange(op.start, op.end, n)) return std::unexpected(*e);
                break;
            }
            case Op::Kind::Ins: {
                if (op.body.empty()) return std::unexpected("INS op body must not be empty");
                if (op.anchor_set && (op.anchor == 0 || op.anchor > n)) {
                    return std::unexpected(std::format(
                        "INS anchor line {} out of bounds (file has {} lines)", op.anchor, n));
                }
                break;
            }
        }
        resolved.push_back(std::move(r));
    }

    // 消费区间（Swap/Del）两两不重叠。
    std::vector<std::pair<size_t, size_t>> consumed;  // 1 起始 [start, end]
    for (const ResolvedOp &r : resolved) {
        if (r.kind == Op::Kind::Ins) continue;
        for (const auto &[os, oe] : consumed) {
            if (os <= r.end && r.start <= oe) {
                return std::unexpected(std::format(
                    "op range {}..={} overlaps existing range {}..={}", r.start, r.end, os, oe));
            }
        }
        consumed.emplace_back(r.start, r.end);
    }
    // 插入点落入消费区间 → 回前向应用会吞掉插入行，拒收。
    for (const ResolvedOp &r : resolved) {
        if (r.kind != Op::Kind::Ins) continue;
        const auto p = InsertionIndex(r);
        if (!p) continue;
        for (const auto &[s, e] : consumed) {
            if (*p >= s - 1 && *p <= e - 1) {
                return std::unexpected(std::format(
                    "INS insertion point falls inside op range {}..={} and would be swallowed "
                    "by that SWAP/DEL; fold the inserted content into that SWAP, or use an "
                    "anchor outside the range",
                    s, e));
            }
        }
    }

    // 回前向应用：主行号降序稳定排序（同主行保持 patch 顺序）——原始行号不漂移。
    std::stable_sort(
        resolved.begin(), resolved.end(),
        [](const ResolvedOp &a, const ResolvedOp &b) { return a.PrimaryLine() > b.PrimaryLine(); });

    // 行出身表：旧行 id = 下标，patch 新行 id = n + k；同步变换，供 diff 精确对齐。
    std::vector<size_t> ids(n);
    std::iota(ids.begin(), ids.end(), 0);
    size_t fresh = n;
    for (const ResolvedOp &r : resolved) {
        switch (r.kind) {
            case Op::Kind::Swap: {
                const auto s = static_cast<ptrdiff_t>(r.start - 1);
                const auto e = static_cast<ptrdiff_t>(r.end);
                lines.erase(lines.begin() + s, lines.begin() + e);
                ids.erase(ids.begin() + s, ids.begin() + e);
                for (size_t i = 0; i < r.body.size(); ++i) {
                    const auto at = s + static_cast<ptrdiff_t>(i);
                    lines.insert(lines.begin() + at, r.body[i]);
                    ids.insert(ids.begin() + at, fresh++);
                }
                break;
            }
            case Op::Kind::Del: {
                const auto s = static_cast<ptrdiff_t>(r.start - 1);
                const auto e = static_cast<ptrdiff_t>(r.end);
                lines.erase(lines.begin() + s, lines.begin() + e);
                ids.erase(ids.begin() + s, ids.begin() + e);
                break;
            }
            case Op::Kind::Ins: {
                const size_t at0 = [&]() -> size_t {
                    switch (r.pos) {
                        case InsPos::Head:
                            return 0;
                        case InsPos::Tail:
                            return lines.size();
                        case InsPos::Pre:
                            return r.anchor - 1;
                        case InsPos::Post:
                            return r.anchor;
                    }
                    return lines.size();
                }();
                const auto at = static_cast<ptrdiff_t>(at0);
                for (size_t i = 0; i < r.body.size(); ++i) {
                    lines.insert(lines.begin() + at + static_cast<ptrdiff_t>(i), r.body[i]);
                    ids.insert(ids.begin() + at + static_cast<ptrdiff_t>(i), fresh++);
                }
                break;
            }
        }
    }

    ApplyResult result;
    result.old_line_count = n;
    result.line_origin = std::move(ids);
    for (size_t i = 0; i < lines.size(); ++i) {
        if (i > 0) result.text.push_back('\n');
        result.text.append(lines[i]);
    }
    return result;
}

// ---- unified diff（出身表对齐，精确无启发式）----

std::string UnifiedDiff(const std::string_view old_lf, const ApplyResult &applied,
                        const std::string_view path) {
    struct DiffLine {
        char tag = ' ';  // ' ' / '-' / '+'
        std::string_view text;
        size_t old_no = 0;  // 1 起始；0 = 该侧无对应行
        size_t new_no = 0;
    };

    const std::vector<std::string_view> old_lines = SplitLines(old_lf);
    const std::vector<std::string_view> new_lines = SplitLines(applied.text);

    // 出身表 → 编辑脚本：Del(旧) → Ins(新) → Eq 的行序即 GNU unified 惯例。
    std::vector<DiffLine> script;
    script.reserve(old_lines.size() + new_lines.size());
    size_t oi = 0;  // 已消费旧行数
    std::vector<DiffLine> pending_ins;
    for (size_t j = 0; j < new_lines.size(); ++j) {
        const size_t origin = applied.line_origin[j];
        if (origin < applied.old_line_count) {
            while (oi < origin) {
                script.push_back({'-', old_lines[oi], oi + 1, 0});
                ++oi;
            }
            script.insert(script.end(), pending_ins.begin(), pending_ins.end());
            pending_ins.clear();
            script.push_back({' ', new_lines[j], origin + 1, j + 1});
            oi = origin + 1;
        } else {
            pending_ins.push_back({'+', new_lines[j], 0, j + 1});
        }
    }
    while (oi < old_lines.size()) {
        script.push_back({'-', old_lines[oi], oi + 1, 0});
        ++oi;
    }
    script.insert(script.end(), pending_ins.begin(), pending_ins.end());

    const bool changed =
        std::any_of(script.begin(), script.end(), [](const DiffLine &l) { return l.tag != ' '; });
    if (!changed) return {};  // 无变化 → 空 diff

    // 变更行下标 → 3 行上下文分窗；窗间 Eq 间隔 ≤ 2*ctx 行则并入同一窗。
    constexpr size_t kContext = 3;
    std::vector<size_t> changed_idx;
    for (size_t i = 0; i < script.size(); ++i) {
        if (script[i].tag != ' ') changed_idx.push_back(i);
    }
    std::vector<std::pair<size_t, size_t>> windows;  // [begin, end) script 下标
    for (size_t k = 0; k < changed_idx.size();) {
        size_t end = changed_idx[k] + 1;
        size_t k2 = k + 1;
        while (k2 < changed_idx.size() && changed_idx[k2] - end <= 2 * kContext) {
            end = changed_idx[k2] + 1;
            ++k2;
        }
        const size_t wbegin = changed_idx[k] > kContext ? changed_idx[k] - kContext : 0;
        windows.emplace_back(wbegin, std::min(end + kContext, script.size()));
        k = k2;
    }

    std::string out;
    out += "--- ";
    out += path;
    out.push_back('\n');
    out += "+++ ";
    out += path;
    out.push_back('\n');
    for (const auto &[wbegin, wend] : windows) {
        size_t oc = 0;
        size_t nc = 0;
        size_t old_start = 0;
        size_t new_start = 0;
        for (size_t i = wbegin; i < wend; ++i) {
            if (script[i].old_no != 0) {
                if (oc == 0) old_start = script[i].old_no;
                ++oc;
            }
            if (script[i].new_no != 0) {
                if (nc == 0) new_start = script[i].new_no;
                ++nc;
            }
        }
        // 0 行数侧的 hunk 头行号 = 窗前已消费的该侧行数（GNU 约定：0 = 文件头）。
        if (oc == 0 || nc == 0) {
            size_t before_old = 0;
            size_t before_new = 0;
            for (size_t i = 0; i < wbegin; ++i) {
                if (script[i].old_no != 0) ++before_old;
                if (script[i].new_no != 0) ++before_new;
            }
            if (oc == 0) old_start = before_old;
            if (nc == 0) new_start = before_new;
        }
        out += std::format("@@ -{},{} +{},{} @@\n", old_start, oc, new_start, nc);
        for (size_t i = wbegin; i < wend; ++i) {
            out.push_back(script[i].tag);
            out.append(script[i].text);
            out.push_back('\n');
        }
    }
    return out;
}

// ---- EditFile ----

std::expected<EditResult, std::string> EditFile(const std::string &path,
                                                const std::string_view patch) {
    auto parsed = ParsePatch(patch);
    if (!parsed) {
        return std::unexpected(
            std::format("patch line {}: {}", parsed.error().line, parsed.error().message));
    }

    // 原始字节读入（二进制原样，保留 CRLF/BOM/结尾换行以供风格还原与指纹投影）。
    std::ifstream f(path, std::ios::binary);
    if (!f) {
        const int e = errno;
        return std::unexpected(std::format("edit read failed {}: open {}", path, std::strerror(e)));
    }
    const std::string raw{std::istreambuf_iterator<char>(f), std::istreambuf_iterator<char>()};
    if (f.bad()) return std::unexpected(std::format("edit read failed {}: read error", path));

    const bool crlf = DetectCrlf(raw);
    const bool bom = HasBom(raw);
    const bool trailing_nl = !raw.empty() && raw.back() == '\n';
    const std::string lf = NormalizeToLf(raw);
    const std::string current_tag = TagOfRawFile(raw);

    // 逐 section 验 tag（全过才动盘）；失配按出身区分「漂移」与「从未铸造」。
    std::vector<Op> ops;
    for (const FilePatch &fp : parsed->files) {
        if (fp.tag != current_tag) {
            const std::string detail =
                TagMinted(fp.tag)
                    ? std::format(
                          "the file changed between read and edit (cited #{}, current "
                          "#{}) — if a prior edit this session changed it, copy that "
                          "edit's [path#newtag] header, otherwise re-read",
                          fp.tag, current_tag)
                    : std::format(
                          "tag #{} is not from this session (fabricated or carried over "
                          "from a prior session / restart); the current file hashes to "
                          "#{} — re-read to copy a fresh [path#tag] header, never invent "
                          "a tag",
                          fp.tag, current_tag);
            return std::unexpected(
                std::format("edit {}: stale tag, re-read the file: {}", path, detail));
        }
        ops.insert(ops.end(), fp.ops.begin(), fp.ops.end());
    }

    auto applied = Apply(lf, ops);
    if (!applied) {
        return std::unexpected(std::format("edit apply failed {}: {}", path, applied.error()));
    }

    // 风格还原后原子写（同目录临时文件 + fsync + rename；失败不留临时文件）。
    const std::string persisted = Persist(applied->text, crlf, bom, trailing_nl);
    if (auto w =
            jsonl::WriteAtomic(path, std::span<const char>(persisted.data(), persisted.size()));
        !w) {
        return std::unexpected(std::format("edit write failed {}: {}", path, w.error()));
    }

    const std::string new_tag = TagOfRawFile(persisted);
    RecordMintedTag(new_tag);  // 链式编辑：返回的新 tag 在册，下一发编辑无需先 Read

    EditResult result;
    result.new_tag = new_tag;
    result.diff = UnifiedDiff(lf, *applied, path);
    result.warnings = std::move(parsed->warnings);
    return result;
}

}  // namespace harness::edit
