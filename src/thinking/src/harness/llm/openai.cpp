#include "harness/llm/openai.h"

#include "harness/boundary/system.h"
#include "harness/llm/json_get.h"
#include "simdjson.h"

namespace harness::llm {

namespace {
simdjson::dom::parser &Parser() {
    // 每线程一个 parser：多会话/多 Worker 线程并发流式解析互不共享
    //（simdjson DOM parser 非线程安全；同线程多次 OnFrame 串行复用安全）。
    thread_local simdjson::dom::parser p;
    return p;
}
// 自动前缀缓存命中数：chat 为 usage.prompt_tokens_details.cached_tokens，
// Responses 为 usage.input_tokens_details.cached_tokens；缺失安全归零（无 cache-write 计数）。
int64_t GetCachedTokens(simdjson::dom::element usage, const char *details_key) {
    return GetIntAt(usage, details_key, "cached_tokens");
}
// 推理 token 用量：chat 为 usage.completion_tokens_details.reasoning_tokens，
// Responses 为 usage.output_tokens_details.reasoning_tokens；缺失安全归零（outputTokens 的子集）。
int64_t GetReasoningTokens(simdjson::dom::element usage, const char *details_key) {
    return GetIntAt(usage, details_key, "reasoning_tokens");
}
// OpenAI finish_reason / Responses incomplete_details.reason → Anthropic stop_reason 词汇
//（统一 StreamEvent 的 stopReason 面）。
std::string MapStopReason(std::string_view reason) {
    if (reason == "stop" || reason == "end" || reason == "completed") return "end_turn";
    if (reason == "tool_calls" || reason == "function_call") return "tool_use";
    if (reason == "length" || reason == "max_output_tokens") return "max_tokens";
    if (reason == "content_filter" || reason == "refusal") return "refusal";
    return std::string(reason);
}
StreamEvent ErrorEvent(std::string msg, const std::string &raw, bool include_raw,
                       const char *error_type) {
    StreamEvent e;
    e.type = StreamEventType::Error;
    e.error = std::move(msg);
    e.errorType = error_type;
    e.errorBody = raw;  // 错误帧 data 原文（不受 includeRaw 门控：韧性层据此解析 provider 业务码）
    if (include_raw) e.raw = raw;
    return e;
}
}  // namespace

// ---- OpenAI Chat Completions ----

void OpenAIChatAdapter::CloseToolCalls(std::vector<StreamEvent> *outPtr) {
    auto &out = *outPtr;
    for (auto &[idx, st] : tools_) {
        if (!st.started) {
            if (st.pending.empty()) continue;  // 从未见到 id/name/参数：无内容可上报
            // 非合规网关：只给了参数碎片。仍以空 id/name 开块，参数不静默丢弃。
            StreamEvent start;
            start.type = StreamEventType::ToolCallStart;
            start.contentIndex = st.content_index;
            out.push_back(std::move(start));
            StreamEvent delta;
            delta.type = StreamEventType::ToolCallDelta;
            delta.contentIndex = st.content_index;
            delta.text = std::move(st.pending);
            out.push_back(std::move(delta));
            st.pending.clear();
        }
        StreamEvent end;
        end.type = StreamEventType::ToolCallEnd;
        end.contentIndex = st.content_index;
        out.push_back(std::move(end));
    }
    tools_.clear();
}

void OpenAIChatAdapter::OnFrame(const SseFrame &frame, std::vector<StreamEvent> *outPtr) {
    auto &out = *outPtr;
    if (frame.data.empty()) return;  // 空帧 / keepalive，跳过
    if (frame.data == "[DONE]") {
        terminal_ = true;
        CloseToolCalls(&out);  // 未收到 finish_reason 的流：收尾未闭合的工具块
        StreamEvent e;
        e.type = StreamEventType::Done;
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
        return;
    }
    auto doc = Parser().parse(frame.data.data(), frame.data.size());
    if (doc.error()) {
        out.push_back(
            ErrorEvent(std::string("sse json parse: ") + simdjson::error_message(doc.error()),
                       frame.data, include_raw_, "protocol"));
        return;
    }
    simdjson::dom::element d = doc.value();

    // 网关把错误塞进 data JSON（无 choices）：{"error":{"message":...}}
    simdjson::dom::element err;
    if (GetChild(d, "error", err) && err.is_object()) {
        std::string msg = GetStr(err, "message");
        if (msg.empty()) msg = "openai error";
        out.push_back(ErrorEvent(std::move(msg), frame.data, include_raw_, "provider"));
        return;
    }

    // usage 帧（OpenAI 流式末尾单独一帧，choices 为空）。
    simdjson::dom::element usage;
    int64_t in_tok = 0;
    int64_t out_tok = 0;
    int64_t cached_tok = 0;
    int64_t reasoning_tok = 0;
    bool has_usage = false;
    if (GetChild(d, "usage", usage) && usage.is_object()) {
        has_usage = true;
        in_tok = GetInt(usage, "prompt_tokens");
        out_tok = GetInt(usage, "completion_tokens");
        cached_tok = GetCachedTokens(usage, "prompt_tokens_details");
        reasoning_tok = GetReasoningTokens(usage, "completion_tokens_details");
    }

    simdjson::dom::element choice;
    if (d["choices"].at(0).get(choice) != simdjson::SUCCESS) {
        if (has_usage) {
            StreamEvent e;
            e.type = StreamEventType::Usage;
            e.inputTokens = in_tok;
            e.outputTokens = out_tok;
            e.cacheReadTokens = cached_tok;
            e.reasoningTokens = reasoning_tok;
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        }
        return;  // 无 choices（usage-only 帧已处理；其余忽略）
    }
    // 非标实现（Moonshot 等）把 usage 放在 choice 内：顶层缺省时回退。
    if (!has_usage && GetChild(choice, "usage", usage) && usage.is_object()) {
        has_usage = true;
        in_tok = GetInt(usage, "prompt_tokens");
        out_tok = GetInt(usage, "completion_tokens");
        cached_tok = GetCachedTokens(usage, "prompt_tokens_details");
        reasoning_tok = GetReasoningTokens(usage, "completion_tokens_details");
    }

    simdjson::dom::element delta;
    if (GetChild(choice, "delta", delta) && delta.is_object()) {
        // thinking 方言（DeepSeek/llama.cpp 等 OpenAI 兼容端点）：优先 reasoning_content，
        // 退化 reasoning —— 取首个非空字段，避免同一份思考被重复上报。
        for (const char *key : {"reasoning_content", "reasoning"}) {
            std::string thinking = GetStr(delta, key);
            if (thinking.empty()) continue;
            StreamEvent e;
            e.type = StreamEventType::ThinkingDelta;
            e.text = std::move(thinking);
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
            break;
        }

        std::string content = GetStr(delta, "content");
        if (!content.empty()) {
            // Chat 的文本 delta 无块 index（provider 不提供）：contentIndex 留空，
            // 工具块才用 tool_calls[i].index 作为块身份。
            StreamEvent e;
            e.type = StreamEventType::TextDelta;
            e.text = std::move(content);
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        }

        // 拒答文本（string）：与 Responses 的 response.refusal.delta 同义，归一为 TextDelta
        //（contentIndex 同样缺省），不静默丢弃。
        std::string refusal = GetStr(delta, "refusal");
        if (!refusal.empty()) {
            StreamEvent e;
            e.type = StreamEventType::TextDelta;
            e.text = std::move(refusal);
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        }

        simdjson::dom::array calls;
        if (delta["tool_calls"].get(calls) == simdjson::SUCCESS) {
            for (simdjson::dom::element tc : calls) {
                int idx = static_cast<int>(GetInt(tc, "index"));
                auto [it, fresh] = tools_.try_emplace(idx);
                ToolState &st = it->second;
                if (fresh)
                    st.content_index =
                        idx;  // 工具 index 即块身份（与 Anthropic block index 同角色）
                // id/name 只在首片出现；后至实现（非合规）也接受（start 前暂存参数）。
                std::string id = GetStr(tc, "id");
                if (!id.empty()) st.id = std::move(id);
                std::string name = GetStrAt(tc, "function", "name");
                if (!name.empty()) st.name = std::move(name);

                if (!st.started && (!st.id.empty() || !st.name.empty())) {
                    StreamEvent start;
                    start.type = StreamEventType::ToolCallStart;
                    start.contentIndex = st.content_index;
                    start.toolCallId = st.id;
                    start.toolName = st.name;
                    if (include_raw_) start.raw = frame.data;
                    out.push_back(std::move(start));
                    st.started = true;
                    if (!st.pending.empty()) {
                        StreamEvent pending;
                        pending.type = StreamEventType::ToolCallDelta;
                        pending.contentIndex = st.content_index;
                        pending.text = std::move(st.pending);
                        out.push_back(std::move(pending));
                        st.pending.clear();
                    }
                }
                std::string args = GetStrAt(tc, "function", "arguments");
                if (args.empty()) continue;  // 首片 arguments 常为空串，跳过（避免噪声 delta）
                if (st.started) {
                    StreamEvent d_ev;
                    d_ev.type = StreamEventType::ToolCallDelta;
                    d_ev.contentIndex = st.content_index;
                    d_ev.text = std::move(args);
                    if (include_raw_) d_ev.raw = frame.data;
                    out.push_back(std::move(d_ev));
                } else {
                    st.pending += args;
                }
            }
        }
    }

    std::string finish = GetStr(choice, "finish_reason");
    if (!finish.empty() || has_usage) {
        // finish_reason 到达即工具块收尾（之后仅剩 usage / [DONE]）。
        if (!finish.empty()) {
            terminal_ = true;
            CloseToolCalls(&out);
        }
        StreamEvent e;
        e.type = StreamEventType::Usage;
        e.inputTokens = in_tok;
        e.outputTokens = out_tok;
        e.cacheReadTokens = cached_tok;
        e.reasoningTokens = reasoning_tok;
        e.stopReason = MapStopReason(finish);
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    }
}

// ---- OpenAI Responses ----

void OpenAIResponsesAdapter::CloseToolCalls(std::vector<StreamEvent> *outPtr) {
    auto &out = *outPtr;
    for (auto &[idx, st] : tools_) {
        StreamEvent end;
        end.type = StreamEventType::ToolCallEnd;
        end.contentIndex = st.content_index;
        out.push_back(std::move(end));
    }
    tools_.clear();
}

void OpenAIResponsesAdapter::OnFrame(const SseFrame &frame, std::vector<StreamEvent> *outPtr) {
    auto &out = *outPtr;
    if (frame.data.empty()) return;  // 空帧 / keepalive，跳过
    if (frame.data == "[DONE]") {    // Responses 本无此终止符；网关可能补一层兼容
        terminal_ = true;
        CloseToolCalls(&out);
        StreamEvent e;
        e.type = StreamEventType::Done;
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
        return;
    }
    auto doc = Parser().parse(frame.data.data(), frame.data.size());
    if (doc.error()) {
        out.push_back(
            ErrorEvent(std::string("sse json parse: ") + simdjson::error_message(doc.error()),
                       frame.data, include_raw_, "protocol"));
        return;
    }
    simdjson::dom::element d = doc.value();

    // event: 行优先；缺失/缺省 message 时回退 data.type（部分网关省略 event 行）。
    std::string ev = frame.event;
    if (ev.empty() || ev == "message") ev = GetStr(d, "type");
    if (ev.empty()) return;

    if (ev == "error") {
        std::string msg = GetStr(d, "message");
        if (msg.empty()) msg = GetStrAt(d, "error", "message");
        if (msg.empty()) msg = "openai responses error";
        out.push_back(ErrorEvent(std::move(msg), frame.data, include_raw_, "provider"));
        return;
    }
    if (ev == "response.failed") {
        terminal_ = true;
        std::string msg;
        simdjson::dom::element response;
        if (GetChild(d, "response", response)) {
            msg = GetStrAt(response, "error", "message");
            if (msg.empty()) msg = GetStrAt(response, "incomplete_details", "reason");
        }
        if (msg.empty()) msg = "response failed";
        out.push_back(ErrorEvent(std::move(msg), frame.data, include_raw_, "provider"));
        return;
    }

    if (ev == "response.output_text.delta" || ev == "response.refusal.delta") {
        StreamEvent e;
        e.type = StreamEventType::TextDelta;
        e.contentIndex = static_cast<int>(GetInt(d, "output_index"));
        e.text = GetStr(d, "delta");
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    } else if (ev == "response.reasoning_summary_text.delta" ||
               ev == "response.reasoning_text.delta") {
        StreamEvent e;
        e.type = StreamEventType::ThinkingDelta;
        e.contentIndex = static_cast<int>(GetInt(d, "output_index"));
        e.text = GetStr(d, "delta");
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    } else if (ev == "response.reasoning_summary_part.done") {
        // 摘要分段边界：与 pi 一致补 "\n\n"，多段摘要不粘连。
        StreamEvent e;
        e.type = StreamEventType::ThinkingDelta;
        e.contentIndex = static_cast<int>(GetInt(d, "output_index"));
        e.text = "\n\n";
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    } else if (ev == "response.output_item.added") {
        simdjson::dom::element item;
        if (!GetChild(d, "item", item)) return;
        if (GetStr(item, "type") != "function_call") return;  // message/reasoning 块由 delta 驱动
        int idx = static_cast<int>(GetInt(d, "output_index"));
        auto [it, fresh] = tools_.try_emplace(idx);
        if (!fresh) return;  // 重复 added 帧：块已开，忽略
        ToolState &st = it->second;
        st.content_index = idx;
        saw_tool_call_ = true;
        StreamEvent start;
        start.type = StreamEventType::ToolCallStart;
        start.contentIndex = idx;
        start.toolCallId = GetStr(item, "call_id");
        if (start.toolCallId.empty()) start.toolCallId = GetStr(item, "id");
        start.toolName = GetStr(item, "name");
        if (include_raw_) start.raw = frame.data;
        out.push_back(std::move(start));
        // added 帧偶尔带初始 arguments（通常空串）：作为首个参数碎片下发。
        std::string args = GetStr(item, "arguments");
        if (!args.empty()) {
            st.saw_arguments = true;
            StreamEvent delta;
            delta.type = StreamEventType::ToolCallDelta;
            delta.contentIndex = idx;
            delta.text = std::move(args);
            out.push_back(std::move(delta));
        }
    } else if (ev == "response.function_call_arguments.delta") {
        int idx = static_cast<int>(GetInt(d, "output_index"));
        auto it = tools_.find(idx);
        if (it == tools_.end()) return;  // 无对应 function_call item：跳过未知块
        std::string args = GetStr(d, "delta");
        if (args.empty()) return;
        it->second.saw_arguments = true;
        StreamEvent e;
        e.type = StreamEventType::ToolCallDelta;
        e.contentIndex = idx;
        e.text = std::move(args);
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    } else if (ev == "response.function_call_arguments.done") {
        int idx = static_cast<int>(GetInt(d, "output_index"));
        auto it = tools_.find(idx);
        if (it == tools_.end() || it->second.saw_arguments) return;  // 已流式下发：不重复
        // 非合规实现只给 done 帧完整 arguments：补发一次参数碎片。
        std::string args = GetStr(d, "arguments");
        if (args.empty()) return;
        it->second.saw_arguments = true;
        StreamEvent e;
        e.type = StreamEventType::ToolCallDelta;
        e.contentIndex = idx;
        e.text = std::move(args);
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    } else if (ev == "response.output_item.done") {
        simdjson::dom::element item;
        if (!GetChild(d, "item", item)) return;
        if (GetStr(item, "type") != "function_call") return;
        int idx = static_cast<int>(GetInt(d, "output_index"));
        auto it = tools_.find(idx);
        if (it != tools_.end() && !it->second.saw_arguments) {
            std::string args = GetStr(item, "arguments");
            if (!args.empty()) {
                it->second.saw_arguments = true;
                StreamEvent delta;
                delta.type = StreamEventType::ToolCallDelta;
                delta.contentIndex = idx;
                delta.text = std::move(args);
                out.push_back(std::move(delta));
            }
        }
        StreamEvent end;
        end.type = StreamEventType::ToolCallEnd;
        end.contentIndex = idx;
        if (include_raw_) end.raw = frame.data;
        out.push_back(std::move(end));
        tools_.erase(idx);
    } else if (ev == "response.completed" || ev == "response.incomplete") {
        terminal_ = true;
        CloseToolCalls(&out);  // 非合规实现漏发 output_item.done：终态统一收尾
        simdjson::dom::element response;
        const bool has_response = GetChild(d, "response", response);
        // response.completed 的完整 output items（reasoning/encrypted_content、function_call id、
        // message phase）原样交还业务落盘，下一轮请求以 provider_state 块整体重放。
        // incomplete（截断）不保留 provider_state（不完整的 function_call/arguments 不可回放）。
        if (ev == "response.completed" && has_response) {
            simdjson::dom::element output;
            if (GetChild(response, "output", output) && output.is_array()) {
                std::string state_json;
                const auto minified =
                    boundary::invokeCatching([&output] { return simdjson::minify(output); });
                if (minified) state_json = *minified;
                if (!state_json.empty()) {
                    StreamEvent state;
                    state.type = StreamEventType::ProviderState;
                    state.provider = "openai-responses";
                    state.providerData = std::move(state_json);
                    if (include_raw_) state.raw = frame.data;
                    out.push_back(std::move(state));
                }
            }
        }
        StreamEvent usage;
        usage.type = StreamEventType::Usage;
        if (has_response) {
            usage.inputTokens = GetIntAt(response, "usage", "input_tokens");
            usage.outputTokens = GetIntAt(response, "usage", "output_tokens");
            simdjson::dom::element usage_el;
            if (GetChild(response, "usage", usage_el)) {
                usage.cacheReadTokens = GetCachedTokens(usage_el, "input_tokens_details");
                usage.reasoningTokens = GetReasoningTokens(usage_el, "output_tokens_details");
            }
        }
        std::string incomplete =
            has_response ? GetStrAt(response, "incomplete_details", "reason") : "";
        if (!incomplete.empty()) {
            usage.stopReason = MapStopReason(incomplete);
        } else if (saw_tool_call_) {
            usage.stopReason = "tool_use";
        } else {
            usage.stopReason = "end_turn";
        }
        if (include_raw_) usage.raw = frame.data;
        out.push_back(std::move(usage));
        StreamEvent done;
        done.type = StreamEventType::Done;
        if (include_raw_) done.raw = frame.data;
        out.push_back(std::move(done));
    }
    // 其余响应事件（created/in_progress/text.done 等）忽略：不影响统一词汇。
}

}  // namespace harness::llm
