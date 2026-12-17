#pragma once

// ThinkingLink 的 Qt 无关核心（P0b-2，接线方案 §7「线程与背压」）。
// 职责切分：Qt 层（ThinkingLink）只做 sink 接线、JSON 抽取、信号发射与生命周期；
// 合帧 / 背压 / 快照行序这三件纯逻辑落在本头文件，供 headless 控制台测试直驱
//（thinking_channel_test，零依赖）。纯值语义、无 I/O、无时钟——tick 节奏由调用方
//（ThinkingLink 的 40ms QTimer）驱动。

#include <cstddef>
#include <cstdint>
#include <deque>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

namespace steer::thinking {

// 单条待帧事件。delta 类事件（message_update / reasoning_update）text 非空，是合帧
// 原料；其余事件 payload 原样透传（方案 §7：upsert/end 状态事件不可丢）。
struct LinkEvent {
    std::string type;
    std::string text;     // delta 文本（仅 delta 类非空）
    std::string payload;  // 原始 JSON payload（delta 合并后按 {"delta":…} 重造）

    [[nodiscard]] bool IsDelta() const {
        return type == "message_update" || type == "reasoning_update";
    }
};

// 背压帽（方案 §7）：帧缓冲事件数上限。溢出丢 delta 保状态事件，并累计丢弃计数。
inline constexpr std::size_t kEventQueueCap = 4096;

// JSON 字符串字面量转义（合帧重造 payload 用）：", \ 与控制字符，\n \t \r 用短形。
[[nodiscard]] inline std::string JsonEscape(const std::string &s) {
    std::string out;
    out.reserve(s.size() + 8);
    for (const char c : s) {
        switch (c) {
            case '"':
                out += "\\\"";
                break;
            case '\\':
                out += "\\\\";
                break;
            case '\n':
                out += "\\n";
                break;
            case '\t':
                out += "\\t";
                break;
            case '\r':
                out += "\\r";
                break;
            default:
                if (static_cast<unsigned char>(c) < 0x20) {
                    static constexpr char kHex[] = "0123456789abcdef";
                    out += "\\u00";
                    out += kHex[(c >> 4) & 0xF];
                    out += kHex[c & 0xF];
                } else {
                    out += c;
                }
        }
    }
    return out;
}

// MPSC 帧缓冲：worker 线程（EventSink 回调）Push，主线程 tick 时 DrainCoalesced。
// mutex 即同步点——sink 回调天然多 worker 并发，主线程单消费。
class FrameBuffer {
public:
    // 线程安全入队。超帽时先找最旧的 delta 类事件丢弃（状态事件保命）；全无 delta
    // 则丢最旧一条硬保帽。两种情况均计入 dropped 计数（UI 断档走 snapshot resync）。
    void Push(std::string type, std::string text, std::string payload) {
        {
            std::scoped_lock lk(mu_);
            if (queue_.size() >= kEventQueueCap) {
                std::size_t drop = FindFirstDelta();
                if (drop == queue_.size()) drop = 0;  // 无 delta：丢最旧一条
                queue_.erase(queue_.begin() + static_cast<std::ptrdiff_t>(drop));
                ++dropped_;
            }
            queue_.push_back(LinkEvent{std::move(type), std::move(text), std::move(payload)});
        }
    }

    // 主线程 tick：取空缓冲并合帧——连续同类型 delta 段合并为单事件（payload 重造
    // {"delta":"合并文本"}，JSON 转义经 JsonEscape）；非 delta 原样按序透传。
    // 「每 tick 每行单事件」由连续段合并保证：同一行的流式 delta 在一个 tick 内
    // 只出一条 message_update / reasoning_update（UI 篇 profiler 根因的后端半边）。
    [[nodiscard]] std::vector<LinkEvent> DrainCoalesced() {
        std::deque<LinkEvent> batch;
        {
            std::scoped_lock lk(mu_);
            batch = std::move(queue_);
            queue_.clear();
        }
        std::vector<LinkEvent> out;
        out.reserve(batch.size());
        while (!batch.empty()) {
            LinkEvent e = std::move(batch.front());
            batch.pop_front();
            if (!e.IsDelta()) {
                out.push_back(std::move(e));
                continue;
            }
            // 连续同类型 delta 段合并（异类型即断段：text 与 reasoning 各自成帧）
            std::string merged = std::move(e.text);
            while (!batch.empty() && batch.front().type == e.type) {
                merged += batch.front().text;
                batch.pop_front();
            }
            LinkEvent frame;
            frame.type = std::move(e.type);
            frame.text = std::move(merged);
            frame.payload = "{\"delta\":\"" + JsonEscape(frame.text) + "\"}";
            out.push_back(std::move(frame));
        }
        return out;
    }

    [[nodiscard]] std::uint64_t dropped() const {
        std::scoped_lock lk(mu_);
        return dropped_;
    }
    [[nodiscard]] bool empty() const {
        std::scoped_lock lk(mu_);
        return queue_.empty();
    }

private:
    [[nodiscard]] std::size_t FindFirstDelta() const {
        for (std::size_t i = 0; i < queue_.size(); ++i)
            if (queue_[i].IsDelta()) return i;
        return queue_.size();
    }

    mutable std::mutex mu_;
    std::deque<LinkEvent> queue_;
    std::uint64_t dropped_ = 0;
};

// snapshot（方案 §6 / §11、UI 篇 §10 反向契约）：JSONL v3 文本 → 回放条目。
// 材料确定性归本层：append-only 落盘序即行序，空行剔除、rowSeq 连续编号；
// blockId = rowId + ":" + seq 的「消息内块序」重建归 UI 归约器（单出口：实时与
// 快照同一份 entries 形状）。
struct SnapshotEntry {
    std::string line;         // 原始 JSON 行（'\r' 尾随剔除）
    std::size_t row_seq = 0;  // 行序（0 起，连续）
};

[[nodiscard]] inline std::vector<SnapshotEntry> SnapshotEntriesOf(const std::string &jsonl) {
    std::vector<SnapshotEntry> out;
    std::size_t seq = 0;
    std::size_t begin = 0;
    while (begin <= jsonl.size()) {
        std::size_t end = jsonl.find('\n', begin);
        if (end == std::string::npos) end = jsonl.size();
        std::string_view line(jsonl.data() + begin, end - begin);
        while (!line.empty() && line.back() == '\r') line.remove_suffix(1);
        // 全空白行跳过（append-only 日志的尾沿容错）
        bool blank = true;
        for (const char c : line)
            if (c != ' ' && c != '\t') {
                blank = false;
                break;
            }
        if (!blank && !line.empty()) out.push_back(SnapshotEntry{std::string(line), seq++});
        if (end == jsonl.size()) break;
        begin = end + 1;
    }
    return out;
}

}  // namespace steer::thinking
