#include "harness/llm/anthropic.h"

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
// prompt-cache 用量（Anthropic usage）：命中 read / 写入 creation / 1h TTL 桶；缺失字段安全归零。
void FillCacheUsage(simdjson::dom::element usage, StreamEvent *ePtr) {
    auto &e = *ePtr;
    e.cacheReadTokens = GetInt(usage, "cache_read_input_tokens");
    e.cacheWriteTokens = GetInt(usage, "cache_creation_input_tokens");
    e.cacheWrite1hTokens = GetIntAt(usage, "cache_creation", "ephemeral_1h_input_tokens");
}
}  // namespace

void AnthropicAdapter::OnFrame(const SseFrame &frame, std::vector<StreamEvent> *outPtr) {
    auto &out = *outPtr;
    const std::string &ev = frame.event;
    if (ev == "ping") return;
    if (frame.data == "[DONE]") {  // 兼容 OpenAI 终止符
        terminal_ = true;
        StreamEvent e;
        e.type = StreamEventType::Done;
        out.push_back(std::move(e));
        return;
    }

    if (ev == "message_stop") {
        terminal_ = true;
        StreamEvent e;
        e.type = StreamEventType::Done;
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
        return;
    }
    if (ev == "error") {
        StreamEvent e;
        e.type = StreamEventType::Error;
        e.errorType = "provider";
        e.errorBody =
            frame.data;  // 错误帧 data 原文（不受 includeRaw 门控：韧性层据此解析 provider 业务码）
        if (include_raw_) e.raw = frame.data;
        auto doc = Parser().parse(frame.data.data(), frame.data.size());
        simdjson::dom::element err;
        if (!doc.error() && GetChild(doc.value(), "error", err)) e.error = GetStr(err, "message");
        if (e.error.empty()) e.error = "anthropic error";
        out.push_back(std::move(e));
        return;
    }

    if (frame.data.empty()) return;  // 空帧 / keepalive，跳过
    // 仅解析已知 Anthropic 事件；未知事件（网关私有/其他协议）忽略，避免误报致命错误
    if (ev != "message_start" && ev != "content_block_start" && ev != "content_block_delta" &&
        ev != "content_block_stop" && ev != "message_delta")
        return;
    auto doc = Parser().parse(frame.data.data(), frame.data.size());
    if (doc.error()) {
        StreamEvent e;
        e.type = StreamEventType::Error;
        e.errorType = "protocol";
        e.error = std::string("sse json parse: ") + simdjson::error_message(doc.error());
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
        return;
    }
    simdjson::dom::element d = doc.value();

    if (ev == "message_start") {
        StreamEvent e;
        e.type = StreamEventType::MessageStart;
        // 逐层 GetChild：message / usage 任一层缺失（非合规网关）→ 计数归零，仍发 MessageStart
        simdjson::dom::element message, usage;
        if (GetChild(d, "message", message) && GetChild(message, "usage", usage)) {
            e.inputTokens = GetInt(usage, "input_tokens");
            FillCacheUsage(usage, &e);
        }
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    } else if (ev == "content_block_start") {
        simdjson::dom::element block;
        if (!GetChild(d, "content_block", block)) return;  // 无块描述：无法判定块类型，跳过
        int idx = static_cast<int>(GetInt(d, "index"));
        std::string bt = GetStr(block, "type");
        BlockState state;
        state.type = bt;
        if (bt == "redacted_thinking") state.redacted_data = GetStr(block, "data");
        blocks_[idx] = state;
        if (bt == "thinking" || bt == "redacted_thinking") {
            StreamEvent e;
            e.type = StreamEventType::ThinkingStart;
            e.contentIndex = idx;
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        } else if (bt == "tool_use") {
            StreamEvent e;
            e.type = StreamEventType::ToolCallStart;
            e.contentIndex = idx;
            e.toolCallId = GetStr(block, "id");
            e.toolName = GetStr(block, "name");
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        }
    } else if (ev == "content_block_delta") {
        simdjson::dom::element delta;
        if (!GetChild(d, "delta", delta)) return;  // 无 delta 载荷：跳过
        int idx = static_cast<int>(GetInt(d, "index"));
        std::string dt = GetStr(delta, "type");
        if (dt == "signature_delta") {
            // 签名片段不单独产事件：累积到块状态，content_block_stop 时随 ThinkingEnd 发出。
            blocks_[idx].signature += GetStr(delta, "signature");
            return;
        }
        StreamEvent e;
        e.contentIndex = idx;
        if (include_raw_) e.raw = frame.data;
        if (dt == "text_delta") {
            e.type = StreamEventType::TextDelta;
            e.text = GetStr(delta, "text");
        } else if (dt == "thinking_delta") {
            e.type = StreamEventType::ThinkingDelta;
            e.text = GetStr(delta, "thinking");
        } else if (dt == "input_json_delta") {
            e.type = StreamEventType::ToolCallDelta;
            e.text = GetStr(delta, "partial_json");
        } else {
            return;  // 未知 delta 忽略
        }
        out.push_back(std::move(e));
    } else if (ev == "content_block_stop") {
        int idx = static_cast<int>(GetInt(d, "index"));
        auto it = blocks_.find(idx);
        if (it == blocks_.end()) return;
        BlockState st = std::move(it->second);
        blocks_.erase(it);
        if (st.type == "thinking" || st.type == "redacted_thinking") {
            StreamEvent e;
            e.type = StreamEventType::ThinkingEnd;
            e.contentIndex = idx;
            if (st.type == "thinking") {
                e.signature = std::move(st.signature);
            } else {
                e.redactedData = std::move(st.redacted_data);
            }
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        } else if (st.type == "tool_use") {
            StreamEvent e;
            e.type = StreamEventType::ToolCallEnd;
            e.contentIndex = idx;
            if (include_raw_) e.raw = frame.data;
            out.push_back(std::move(e));
        }
    } else if (ev == "message_delta") {
        StreamEvent e;
        e.type = StreamEventType::Usage;
        simdjson::dom::element usage, delta;
        if (GetChild(d, "usage", usage)) {
            e.outputTokens = GetInt(usage, "output_tokens");
            FillCacheUsage(usage, &e);  // 部分网关把缓存计数放在 message_delta.usage：同样透出
        }
        if (GetChild(d, "delta", delta)) e.stopReason = GetStr(delta, "stop_reason");
        if (!e.stopReason.empty()) terminal_ = true;
        if (include_raw_) e.raw = frame.data;
        out.push_back(std::move(e));
    }
}

}  // namespace harness::llm
