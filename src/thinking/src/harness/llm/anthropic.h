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
    // 一个 SSE 帧 → 0..n 个 StreamEvent（追加到 out）。
    void OnFrame(const SseFrame& frame, std::vector<StreamEvent>& out);

private:
    std::map<int, std::string> block_type_;  // index → text/thinking/tool_use
};

}  // namespace harness::llm
