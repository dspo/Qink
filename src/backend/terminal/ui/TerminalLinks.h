#pragma once

// 链接识别 / OSC 8 防伪策略 / hover 缓存（对齐 OpenCode `features/terminal-surface/src/links.rs`
// + `osc8.rs` + `browser-policy`；纯逻辑、可单测）。
//
// 识别优先级：cell.flags HYPERLINK（OSC 8）> 行文本 token 中 http/https/file URL >
// 文件引用（path:line:col / path:line / path(line,col) / File "x", line N / 裸路径）。
// 跨软换行拼接整逻辑行；ascii_1to1 行走快路径。悬停下划线与打开策略在 TerminalItem/Ux。

#include <cstdint>
#include <functional>
#include <optional>
#include <string>
#include <vector>

#include "../Types.h"

struct LinkTarget {
    enum class Kind { Url, File, Osc8 };
    Kind kind = Kind::Url;
    std::string url;      // Url / Osc8（真实目标）
    std::string visible;  // Osc8 可见文本
    std::string path;     // File：原始路径（相对/绝对）
    std::optional<uint32_t> line;
};

struct LinkRun {
    uint16_t row = 0;
    uint16_t startCol = 0;
    uint16_t endCol = 0;  // exclusive
    friend bool operator==(const LinkRun &, const LinkRun &) = default;
};

struct Osc8Display {
    std::string urlDisplay;
    std::string hostPrefix;
    std::string host;
    std::string hostSuffix;
    bool hadUnsafeChars = false;
    bool hasIdn = false;
    bool hasUserinfo = false;
};

struct LinkStyle {
    Rgb fg;
};

using HyperlinkResolver = std::function<std::optional<std::string>(uint16_t col, uint16_t row)>;

namespace TerminalLinks {

// 像素坐标/字符级 helpers（暴露给单测）
bool isTokenStop(uint32_t cp);
bool looksLikePath(const std::string &path);
std::optional<std::pair<size_t, std::string>> urlSlice(const std::string &word);
struct ParsedFile {
    std::string path;
    std::optional<uint32_t> line;
};
std::optional<ParsedFile> parseFile(const std::string &word, const std::string &rest);

bool cellIsPlainStop(const TerminalSnapshot &snap, int col, int row);
std::optional<LinkTarget> at(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                             const HyperlinkResolver &resolver = {});
std::vector<LinkRun> span(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                          const HyperlinkResolver &resolver = {});
bool isUrlAt(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
             const HyperlinkResolver &resolver = {});
std::string osc8VisibleText(const TerminalSnapshot &snap, uint16_t col, uint16_t row);

// OSC 7 当前目录（本机校验 / % 解码 / 相对路径拼接）
std::string percentDecode(const std::string &s);
std::string shellFolder(const TerminalSnapshot &snap, const std::string &startedIn, bool isLocal,
                        const std::string &localHostname = {});
std::string resolveFilePath(const LinkTarget &target, const std::string &folder);
bool isLocalOsc7Host(const std::string &host, const std::string &localHostname = {});

// Browser/OSC8 防伪策略
bool isHttpWithCredentials(const std::string &href);
bool isRawUncHref(const std::string &href);
bool osc8NeedsConfirm(const std::string &visible, const std::string &url);
Osc8Display formatOsc8Target(const std::string &raw);

// 2-slot hover 缓存（按软换行行身份 + 坐标）
class HoverSpanCache {
public:
    static constexpr size_t kSlots = 2;

    void reset();
    std::vector<LinkRun> spans(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                               const HyperlinkResolver &resolver = {});
    bool isUrlAt(const TerminalSnapshot &snap, uint16_t col, uint16_t row,
                 const HyperlinkResolver &resolver = {});
    size_t hits() const { return m_hits; }
    size_t misses() const { return m_misses; }
    size_t estimatedBytes() const;

private:
    struct Key {
        uint32_t rowCount = 0;
        uint32_t firstRow = 0;
        uint16_t cols = 0;
        uint16_t col = 0;
        uint16_t row = 0;
        std::vector<std::pair<RowId, uint64_t>> lines;
        friend bool operator==(const Key &, const Key &) = default;
    };
    struct Slot {
        bool valid = false;
        uint64_t stamp = 0;
        Key key;
        std::vector<LinkRun> runs;
        bool runsValid = false;
        std::optional<bool> urlAt;
    };
    static Key makeKey(const TerminalSnapshot &snap, uint16_t col, uint16_t row);
    static void expandLogicalLine(const TerminalSnapshot &snap, uint16_t row,
                                  std::vector<uint16_t> *rows, uint32_t *firstRow);
    Slot *find(const Key &key);
    Slot &store(const Key &key);
    Slot m_slots[kSlots];
    uint64_t m_stamp = 0;
    size_t m_hits = 0;
    size_t m_misses = 0;
    bool m_hasLast = false;
    Key m_lastKey;
    Slot m_lastSlot;
};

}  // namespace TerminalLinks
