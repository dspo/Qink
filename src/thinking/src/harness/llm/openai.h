// OpenAI wire 适配器（M5-b，architecture.md §15.7）：两种 SSE 形状 → 统一 StreamEvent。
// 与 AnthropicAdapter 同一目标词汇（agent 业务不感知 provider 方言，只消费统一事件）。
//   - Chat Completions：仅 `data:` 行（无 `event:`），`data: [DONE]` 终止；
//     `choices[0].delta.content` / `delta.refusal` → TextDelta，`delta.tool_calls[i]` 按 index 分片累积，
//     `finish_reason` → Usage{stopReason}（content_filter/refusal 归一为 "refusal"），
//     顶层 `usage` → Usage{tokens}（含 completion_tokens_details.reasoning_tokens）。
//   - Responses：语义化 `event:` 行（response.*），按 output_index 分块；
//     output_text.delta / refusal.delta → TextDelta，function_call_arguments.delta → ToolCallDelta，
//     output_item.added/done（function_call）→ ToolCallStart/End，
//     reasoning_summary_text.delta → ThinkingDelta，response.completed → Usage + Done
//     （incomplete_details.reason content_filter 归一为 "refusal"；usage.output_tokens_details.reasoning_tokens 透出）。
// 解析错误以 Error 事件上报（可被 JS 捕获）；空帧/未知事件静默跳过。
#pragma once

#include "harness/llm/sse_parser.h"
#include "harness/llm/stream_event.h"

#include <map>
#include <string>
#include <vector>

namespace harness::llm {

// OpenAI Chat Completions（/v1/chat/completions）SSE 适配器。
class OpenAIChatAdapter {
public:
    explicit OpenAIChatAdapter(bool include_raw = true) : include_raw_(include_raw) {}

    // 一个 SSE 帧 → 0..n 个 StreamEvent（追加到 out）。
    void OnFrame(const SseFrame& frame, std::vector<StreamEvent>& out);
    // 是否已见到终止信号（[DONE] 或 finish_reason 非空）。
    [[nodiscard]] bool saw_terminal() const { return terminal_; }

private:
    // 单个 tool call 的流式状态（tool_calls[i].index → 状态）：
    // id/name 后至的实现（非合规网关）在 start 前把 arguments 碎片暂存，start 时补发。
    struct ToolState {
        int content_index = -1;
        bool started = false;
        std::string id;
        std::string name;
        std::string pending;  // start 前到达的参数碎片
    };
    void CloseToolCalls(std::vector<StreamEvent>& out);
    bool include_raw_ = true;
    bool terminal_ = false;
    std::map<int, ToolState> tools_;
};

// OpenAI Responses（/v1/responses）SSE 适配器。
class OpenAIResponsesAdapter {
public:
    explicit OpenAIResponsesAdapter(bool include_raw = true) : include_raw_(include_raw) {}

    void OnFrame(const SseFrame& frame, std::vector<StreamEvent>& out);
    // 是否已见到终止信号（response.completed/incomplete/failed、[DONE]）。
    [[nodiscard]] bool saw_terminal() const { return terminal_; }

private:
    struct ToolState {
        int content_index = -1;
        bool saw_arguments = false;  // 已产出参数内容（避免 done 帧重复补发）
    };
    void CloseToolCalls(std::vector<StreamEvent>& out);
    bool include_raw_ = true;
    bool terminal_ = false;
    std::map<int, ToolState> tools_;  // output_index → 状态
    bool saw_tool_call_ = false;      // 停止原因映射（有工具调用 → tool_use）
};

}  // namespace harness::llm
