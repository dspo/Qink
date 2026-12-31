#include "Marks.h"

#include <algorithm>
#include <charconv>
#include <chrono>

namespace {

constexpr uint8_t kPrefix[] = {0x1b, ']', '1', '3', '3', ';'};
constexpr size_t kPrefixLen = sizeof(kPrefix);

uint64_t steadyMs() {
    using std::chrono::duration_cast;
    using std::chrono::milliseconds;
    using std::chrono::steady_clock;
    return static_cast<uint64_t>(
        duration_cast<milliseconds>(steady_clock::now().time_since_epoch()).count());
}

// OSC 133 A 的 prompt kind 参数：k=p 主 prompt（缺省）、k=r 右 prompt、
// k=c 续行、k=s secondary（PS2）。
char promptKindOf(const std::string &body) {
    size_t pos = 1;
    while (pos < body.size()) {
        if (body[pos] == ';') {
            ++pos;
            continue;
        }
        const size_t end = body.find(';', pos);
        const size_t len = (end == std::string::npos ? body.size() : end) - pos;
        if (len == 3 && body[pos] == 'k' && body[pos + 1] == '=') return body[pos + 2];
        if (end == std::string::npos) break;
        pos = end + 1;
    }
    return 'p';
}

std::optional<int> parseExit(const std::string &body) {
    const size_t semi = body.find(';');
    if (semi == std::string::npos) return std::nullopt;
    const size_t start = semi + 1;
    const size_t end = body.find(';', start);
    std::string tok =
        body.substr(start, end == std::string::npos ? std::string::npos : end - start);
    // trim
    const auto notSpace = [](unsigned char c) {
        return c != ' ' && c != '\t' && c != '\r' && c != '\n';
    };
    size_t a = 0;
    while (a < tok.size() && !notSpace(static_cast<unsigned char>(tok[a]))) ++a;
    size_t b = tok.size();
    while (b > a && !notSpace(static_cast<unsigned char>(tok[b - 1]))) --b;
    if (a == b) return std::nullopt;
    tok = tok.substr(a, b - a);
    int value = 0;
    const auto [ptr, ec] = std::from_chars(tok.data(), tok.data() + tok.size(), value, 10);
    if (ec != std::errc{} || ptr != tok.data() + tok.size()) return std::nullopt;
    return value;
}

}  // namespace

std::optional<Marks::ScanHit> Marks::next(const uint8_t *bytes, size_t len) {
    if (!bytes || len == 0) return std::nullopt;
    size_t i = 0;
    while (i < len) {
        const uint8_t b = bytes[i++];
        switch (m_scanState) {
            case ScanState::Idle:
                if (b == 0x1b) {
                    m_scanState = ScanState::Prefix;
                    m_prefixMatched = 1;
                }
                break;
            case ScanState::Prefix:
                if (m_prefixMatched < kPrefixLen && b == kPrefix[m_prefixMatched]) {
                    ++m_prefixMatched;
                    if (m_prefixMatched == kPrefixLen) {
                        m_scanState = ScanState::Body;
                        m_body.clear();
                        m_bodyEsc = false;
                    }
                } else if (b == 0x1b) {
                    m_prefixMatched = 1;
                } else {
                    m_scanState = ScanState::Idle;
                    m_prefixMatched = 0;
                }
                break;
            case ScanState::Body:
                if (b == 0x07) {
                    std::string body = std::move(m_body);
                    m_body.clear();
                    m_bodyEsc = false;
                    m_scanState = ScanState::Idle;
                    m_prefixMatched = 0;
                    return ScanHit{i, std::move(body)};
                }
                if (m_bodyEsc) {
                    if (b == '\\') {
                        std::string body = std::move(m_body);
                        m_body.clear();
                        m_bodyEsc = false;
                        m_scanState = ScanState::Idle;
                        m_prefixMatched = 0;
                        return ScanHit{i, std::move(body)};
                    }
                    // ESC 后不是 '\\'：放弃该 mark（若该字节是 ESC 则重新起前缀）。
                    m_body.clear();
                    if (b == 0x1b) {
                        m_scanState = ScanState::Prefix;
                        m_prefixMatched = 1;
                    } else {
                        m_scanState = ScanState::Idle;
                        m_prefixMatched = 0;
                    }
                    break;
                }
                if (b == 0x1b) {
                    m_bodyEsc = true;
                } else if (m_body.size() < kBodyMax) {
                    m_body.push_back(static_cast<char>(b));
                }
                break;
        }
    }
    return std::nullopt;
}

bool Marks::step(const std::string &body, std::optional<RowId> promptRow, uint64_t nowMs) {
    if (body.empty()) return false;
    const uint64_t now = nowMs != 0 ? nowMs : steadyMs();
    const char tag = body[0];
    if (tag == 'A') {
        const char promptKind = promptKindOf(body);
        // 续行/右 prompt 不覆盖活动主 prompt 行，命令标记仍挂在主 prompt 上。
        if (promptKind == 'c' || promptKind == 's') return false;
        if (promptKind == 'r' && m_prompt) return false;
        if (promptRow)
            m_prompt = ActivePrompt{*promptRow, false, 0};
        else
            m_prompt.reset();
        return false;
    }
    if (tag == 'C') {
        if (m_prompt && !m_prompt->hasStarted) {
            m_prompt->hasStarted = true;
            m_prompt->startedMs = now;
        }
        return false;
    }
    if (tag == 'D') {
        if (m_prompt && m_prompt->hasStarted) {
            const ActivePrompt p = *m_prompt;
            m_prompt.reset();
            CommandMark mark;
            mark.exit = parseExit(body);
            const uint64_t elapsed = now >= p.startedMs ? now - p.startedMs : 0;
            mark.ms = static_cast<uint32_t>(std::min<uint64_t>(elapsed, static_cast<uint32_t>(-1)));
            const bool inserted = !m_byRow.contains(p.row);
            m_byRow[p.row] = Entry{mark, std::nullopt};
            if (inserted) m_order.push_back(p.row);
            while (m_order.size() > kKept) {
                const RowId old = m_order.front();
                m_order.pop_front();
                m_byRow.erase(old);
            }
            return true;
        }
        // A 无 C 或 Idle 下的 D：无命令运行，结束活动 prompt，不记录（opencode 语义）。
        m_prompt.reset();
        return false;
    }
    // B 或其它 body 忽略。
    return false;
}

std::optional<CommandMark> Marks::onRow(RowId id, uint64_t hash) {
    auto it = m_byRow.find(id);
    if (it == m_byRow.end()) return std::nullopt;
    if (it->second.seenHash) {
        if (*it->second.seenHash != hash) return std::nullopt;
        return it->second.mark;
    }
    it->second.seenHash = hash;
    return it->second.mark;
}

void Marks::clearHistory(const std::vector<RowId> &keepRows) {
    const auto activeRow = m_prompt ? std::optional<RowId>(m_prompt->row) : std::nullopt;
    const auto keep = [&](RowId id) {
        if (activeRow && *activeRow == id) return true;
        return std::find(keepRows.begin(), keepRows.end(), id) != keepRows.end();
    };
    for (auto it = m_byRow.begin(); it != m_byRow.end();) {
        if (!keep(it->first))
            it = m_byRow.erase(it);
        else
            ++it;
    }
    std::erase_if(m_order, [&](RowId id) { return !keep(id); });
}

void Marks::clear() {
    m_byRow.clear();
    m_order.clear();
    m_prompt.reset();
    m_scanState = ScanState::Idle;
    m_prefixMatched = 0;
    m_body.clear();
    m_bodyEsc = false;
}

size_t Marks::estimatedBytes() const {
    size_t n = m_byRow.size() * (sizeof(RowId) + sizeof(Entry) + 16);
    n += m_order.size() * sizeof(RowId);
    if (m_scanState == ScanState::Body) n += m_body.capacity();
    return n;
}
