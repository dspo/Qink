#pragma once

// OSC 133 命令标记（对齐 OpenCode `crates/terminal/src/marks.rs`）：
// 视图侧流式扫描 `ESC ] 133 ; <body> (BEL | ESC \)`，按 RowId 记录
// `CommandMark{exit, ms}`；不是权威层职责。

#include "Types.h"

#include <deque>
#include <optional>
#include <string>
#include <unordered_map>

class Marks
{
public:
    static constexpr size_t kKept = 2000;
    static constexpr size_t kBodyMax = 64;

    struct ScanHit
    {
        size_t end = 0; // 从本次传入指针起越过终止符的字节数
        std::string body;
    };

    // 在 bytes[0..len) 中寻找下一个 OSC 133 序列（状态跨 chunk 保留）。
    // 命中则返回 end（相对本 chunk 起点）与 body，供调用方先喂 VT 到 end 再 step。
    std::optional<ScanHit> next(const uint8_t *bytes, size_t len);

    bool step(const std::string &body, std::optional<RowId> promptRow, uint64_t nowMs = 0);

    std::optional<CommandMark> onRow(RowId id, uint64_t hash);

    void clearHistory(const std::vector<RowId> &keepRows);
    void clear();

    bool isEmpty() const { return m_byRow.empty(); }
    size_t estimatedBytes() const;

private:
    enum class ScanState : uint8_t { Idle, Prefix, Body };

    // 记录 prompt 起点：A 事件到来时 cursor 所在行的 RowId。
    struct ActivePrompt
    {
        RowId row;
        bool hasStarted = false;
        uint64_t startedMs = 0;
    };

    ScanState m_scanState = ScanState::Idle;
    uint8_t m_prefixMatched = 0;
    std::string m_body;
    bool m_bodyEsc = false;

    std::optional<ActivePrompt> m_prompt;
    struct Entry
    {
        CommandMark mark;
        std::optional<uint64_t> seenHash;
    };
    std::unordered_map<RowId, Entry, RowIdHash> m_byRow;
    std::deque<RowId> m_order;
};
