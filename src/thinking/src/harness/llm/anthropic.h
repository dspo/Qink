// Anthropic Messages wire 适配器（MVP 唯一 wire，architecture.md §15.7 / §18 B2）。
// 把 Anthropic SSE 帧映射为统一 StreamEvent。强状态机：
// message_start → content_block_start/delta/stop → message_delta → message_stop。
#pragma once

#include "harness/llm/sse_parser.h"
#include "harness/llm/stream_event.h"

#include <map>
#include <string>
#include <vector>

namespace harness::llm {

class AnthropicAdapter {
public:
    // include_raw：是否把原始 SSE 帧 JSON 填进 event.raw（诊断逃生舱；缺省开，引擎缺省关）。
    explicit AnthropicAdapter(bool include_raw = true) : include_raw_(include_raw) {}

    // 一个 SSE 帧 → 0..n 个 StreamEvent（追加到 out）。
    void OnFrame(const SseFrame& frame, std::vector<StreamEvent>* out);
    // 是否已见到终止信号（message_stop / [DONE] / 带 stop_reason 的 message_delta）。
    [[nodiscard]] bool saw_terminal() const { return terminal_; }

private:
    // 单块状态（index → 块类型 + 累积的 thinking 签名 / redacted data）。
    struct BlockState {
        std::string type;
        std::string signature;
        std::string redacted_data;
    };

    bool include_raw_ = true;
    bool terminal_ = false;
    std::map<int, BlockState> blocks_;
};

}  // namespace harness::llm
