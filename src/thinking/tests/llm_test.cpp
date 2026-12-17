// M1 验收：Anthropic SSE 解析（纯内存，真实抓包形状；抗半包/粘包）。architecture.md §18 B1/B2。
#include <cstdio>
#include <string>
#include <vector>

#include "harness/llm/anthropic.h"
#include "harness/llm/sse_parser.h"

using harness::llm::AnthropicAdapter;
using harness::llm::SseFrame;
using harness::llm::SseParser;
using harness::llm::StreamEvent;
using harness::llm::StreamEventType;
using harness::llm::StreamEventTypeName;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static const char *kTextSse =
    "event: message_start\n"
    "data: "
    "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"claude-sonnet-4-5\","
    "\"usage\":{\"input_tokens\":25,\"output_tokens\":1}}}\n\n"
    "event: content_block_start\n"
    "data: "
    "{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":"
    "\"\"}}\n\n"
    "event: content_block_delta\n"
    "data: "
    "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":"
    "\"Hello\"}}\n\n"
    "event: content_block_delta\n"
    "data: "
    "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\" "
    "world\"}}\n\n"
    "event: content_block_stop\n"
    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
    "event: message_delta\n"
    "data: "
    "{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_"
    "tokens\":12}}\n\n"
    "event: message_stop\n"
    "data: {\"type\":\"message_stop\"}\n\n";

static const char *kToolSse =
    "event: message_start\n"
    "data: "
    "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_2\",\"usage\":{\"input_tokens\":30,"
    "\"output_tokens\":1}}}\n\n"
    "event: content_block_start\n"
    "data: "
    "{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":"
    "\"toolu_01\",\"name\":\"get_weather\",\"input\":{}}}\n\n"
    "event: content_block_delta\n"
    "data: "
    "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\","
    "\"partial_json\":\"{\\\"city\\\":\"}}\n\n"
    "event: content_block_delta\n"
    "data: "
    "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\","
    "\"partial_json\":\"\\\"Paris\\\"}\"}}\n\n"
    "event: content_block_stop\n"
    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
    "event: message_delta\n"
    "data: "
    "{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_"
    "tokens\":40}}\n\n"
    "event: message_stop\n"
    "data: {\"type\":\"message_stop\"}\n\n";

// prompt-cache 用量：message_start.message.usage 携带 read / creation / 1h TTL 桶。
static const char *kCacheStartSse =
    "event: message_start\n"
    "data: "
    "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_3\",\"usage\":{\"input_tokens\":25,"
    "\"cache_read_input_tokens\":100,\"cache_creation_input_tokens\":50,"
    "\"cache_creation\":{\"ephemeral_1h_input_tokens\":20}}}}\n\n"
    "event: message_delta\n"
    "data: "
    "{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_"
    "tokens\":5}}\n\n"
    "event: message_stop\n"
    "data: {\"type\":\"message_stop\"}\n\n";

// 部分网关把缓存计数放在 message_delta.usage：Usage 事件同样透出。
static const char *kCacheDeltaSse =
    "event: message_start\n"
    "data: "
    "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_4\",\"usage\":{\"input_tokens\":25}}}"
    "\n\n"
    "event: message_delta\n"
    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},"
    "\"usage\":{\"output_tokens\":5,\"cache_read_input_tokens\":70,"
    "\"cache_creation_input_tokens\":30,"
    "\"cache_creation\":{\"ephemeral_1h_input_tokens\":10}}}\n\n"
    "event: message_stop\n"
    "data: {\"type\":\"message_stop\"}\n\n";

static std::vector<SseFrame> ParseSliced(const std::string &s, size_t slice) {
    SseParser p;
    std::vector<SseFrame> frames;
    for (size_t i = 0; i < s.size(); i += slice) {
        p.Feed(std::string_view(s).substr(i, slice), &frames);
    }
    p.Flush(&frames);
    return frames;
}

static int CountType(const std::vector<StreamEvent> &evs, StreamEventType t) {
    int n = 0;
    for (const auto &e : evs) n += e.type == t ? 1 : 0;
    return n;
}

static std::vector<StreamEvent> Adapt(const std::vector<SseFrame> &frames) {
    AnthropicAdapter a;
    std::vector<StreamEvent> evs;
    for (const auto &f : frames) a.OnFrame(f, &evs);
    return evs;
}

int main() {
    // 半包/粘包：逐字节喂入与整块喂入产出相同帧数
    auto bulk = ParseSliced(kTextSse, 4096);
    auto bytewise = ParseSliced(kTextSse, 1);
    auto sticky = ParseSliced(kTextSse, 7);
    Check(bulk.size() == 7, "sse.text_frame_count");
    Check(bytewise.size() == bulk.size(), "sse.half_packet_equiv");
    Check(sticky.size() == bulk.size(), "sse.sticky_packet_equiv");

    // 文本响应 → 统一事件序列
    auto textEvs = Adapt(bulk);
    std::string textBody;
    bool has_start = false, has_done = false;
    int64_t in_tok = 0, out_tok = 0;
    std::string stop;
    for (const auto &e : textEvs) {
        if (e.type == StreamEventType::MessageStart) {
            has_start = true;
            in_tok = e.inputTokens;
        }
        if (e.type == StreamEventType::TextDelta) textBody += e.text;
        if (e.type == StreamEventType::Usage) {
            out_tok = e.outputTokens;
            stop = e.stopReason;
        }
        if (e.type == StreamEventType::Done) has_done = true;
    }
    Check(has_start && in_tok == 25, "anthropic.text_message_start");
    Check(textBody == "Hello world", "anthropic.text_delta_concat");
    Check(out_tok == 12 && stop == "end_turn", "anthropic.text_usage_stop");
    Check(has_done, "anthropic.text_done");

    // 工具调用 → ToolCallStart/Delta/End，arguments 碎片拼成合法 JSON
    auto tev = Adapt(ParseSliced(kToolSse, 4096));
    std::string args, tid, tname;
    bool tool_start = false, tool_end = false;
    std::string tstop;
    for (const auto &e : tev) {
        if (e.type == StreamEventType::ToolCallStart) {
            tool_start = true;
            tid = e.toolCallId;
            tname = e.toolName;
        }
        if (e.type == StreamEventType::ToolCallDelta) args += e.text;
        if (e.type == StreamEventType::ToolCallEnd) tool_end = true;
        if (e.type == StreamEventType::Usage) tstop = e.stopReason;
    }
    Check(tool_start && tid == "toolu_01" && tname == "get_weather", "anthropic.toolcall_start");
    Check(args == "{\"city\":\"Paris\"}", "anthropic.toolcall_args_concat");
    Check(tool_end, "anthropic.toolcall_end");
    Check(tstop == "tool_use", "anthropic.tool_stop_reason");

    // prompt-cache 用量：message_start → MessageStart 事件携带三项缓存计数
    {
        auto cev = Adapt(ParseSliced(kCacheStartSse, 4096));
        bool start_ok = false;
        for (const auto &e : cev) {
            if (e.type != StreamEventType::MessageStart) continue;
            start_ok = e.inputTokens == 25 && e.cacheReadTokens == 100 &&
                       e.cacheWriteTokens == 50 && e.cacheWrite1hTokens == 20;
        }
        Check(start_ok, "anthropic.cache_usage_message_start");
    }

    // 缓存计数在 message_delta.usage 到达 → Usage 事件携带三项缓存计数
    {
        auto cev = Adapt(ParseSliced(kCacheDeltaSse, 4096));
        bool usage_ok = false;
        for (const auto &e : cev) {
            if (e.type != StreamEventType::Usage) continue;
            usage_ok = e.outputTokens == 5 && e.stopReason == "end_turn" &&
                       e.cacheReadTokens == 70 && e.cacheWriteTokens == 30 &&
                       e.cacheWrite1hTokens == 10;
        }
        Check(usage_ok, "anthropic.cache_usage_message_delta");
    }

    // error 帧
    SseFrame ef{"error",
                "{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":"
                "\"Overloaded\"}}"};
    std::vector<StreamEvent> eev;
    AnthropicAdapter a2;
    a2.OnFrame(ef, &eev);
    Check(eev.size() == 1 && eev[0].type == StreamEventType::Error && eev[0].error == "Overloaded",
          "anthropic.error_frame");

    // 健壮性：空帧 / 未知事件跳过，[DONE] → Done（网关 keepalive 不应致命）
    {
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"ping", ""}, &evs);
        a.OnFrame({"message_start", ""}, &evs);                // 空 data → 跳过
        a.OnFrame({"some_unknown_event", "{\"x\":1}"}, &evs);  // 未知事件 → 跳过
        a.OnFrame({"message", "[DONE]"}, &evs);                // OpenAI 终止符 → Done
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Done,
              "anthropic.robust_skip_empty_unknown");
    }

    // 终态校验基础：message_stop / stop_reason 置 saw_terminal；截断流不置
    {
        auto frames = ParseSliced(kTextSse, 4096);
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        bool early = a.saw_terminal();
        for (const auto &f : frames) a.OnFrame(f, &evs);
        Check(!early && a.saw_terminal(), "anthropic.saw_terminal_true_on_complete");
        AnthropicAdapter t;
        std::vector<StreamEvent> tevs;
        t.OnFrame(frames[0], &tevs);  // message_start only
        t.OnFrame(frames[1], &tevs);  // content_block_start
        Check(!t.saw_terminal(), "anthropic.saw_terminal_false_on_truncated");
    }

    // 错误事件结构化类型：provider / protocol
    {
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"error",
                   "{\"type\":\"error\",\"error\":{\"type\":\"overloaded_error\",\"message\":"
                   "\"Overloaded\"}}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].errorType == "provider" &&
                  evs[0].errorBody.contains("overloaded_error"),
              "anthropic.error_type_provider");
        // errorBody 不受 includeRaw 门控：include_raw=false 时 raw 为空但 errorBody 仍在
        AnthropicAdapter a_noraw(false);
        std::vector<StreamEvent> nrevs;
        a_noraw.OnFrame({"error", "{\"type\":\"error\",\"error\":{\"type\":\"rate_limit_error\"}}"},
                        &nrevs);
        Check(nrevs.size() == 1 && nrevs[0].errorBody.contains("rate_limit_error") &&
                  nrevs[0].raw.empty(),
              "anthropic.error_body_not_gated_by_include_raw");
        AnthropicAdapter b;
        std::vector<StreamEvent> devs;
        b.OnFrame({"message_start", "{bad json"}, &devs);
        Check(devs.size() == 1 && devs[0].type == StreamEventType::Error &&
                  devs[0].errorType == "protocol",
              "anthropic.error_type_protocol");
    }

    // include_raw=false 不填 raw 帧；默认 true 保留（测试默认行为不变）
    {
        auto frames = ParseSliced(kTextSse, 4096);
        AnthropicAdapter a(false);
        std::vector<StreamEvent> evs;
        for (const auto &f : frames) a.OnFrame(f, &evs);
        bool no_raw = true;
        bool saw_text = false;
        for (const auto &e : evs) {
            if (!e.raw.empty()) no_raw = false;
            if (e.type == StreamEventType::TextDelta) saw_text = true;
        }
        Check(no_raw && saw_text, "anthropic.include_raw_false_omits_raw");
        AnthropicAdapter b;
        std::vector<StreamEvent> bevs;
        for (const auto &f : frames) b.OnFrame(f, &bevs);
        bool has_raw = false;
        for (const auto &e : bevs) {
            if (!e.raw.empty()) has_raw = true;
        }
        Check(has_raw, "anthropic.include_raw_true_keeps_raw");
    }

    // ---- Anthropic extended thinking：thinking_start/delta/end + signature（回放必需）----
    {
        static const char *kThinkingSse =
            "event: message_start\n"
            "data: "
            "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_th\",\"usage\":{\"input_"
            "tokens\":30}}}\n\n"
            "event: content_block_start\n"
            "data: "
            "{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":"
            "\"thinking\",\"thinking\":\"\",\"signature\":\"\"}}\n\n"
            "event: content_block_delta\n"
            "data: "
            "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\","
            "\"thinking\":\"Let me \"}}\n\n"
            "event: content_block_delta\n"
            "data: "
            "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"thinking_delta\","
            "\"thinking\":\"think.\"}}\n\n"
            "event: content_block_delta\n"
            "data: "
            "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_delta\","
            "\"signature\":\"sig_abc\"}}\n\n"
            "event: content_block_stop\n"
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
            "event: content_block_start\n"
            "data: "
            "{\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"text\","
            "\"text\":\"\"}}\n\n"
            "event: content_block_delta\n"
            "data: "
            "{\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"text_delta\","
            "\"text\":\"Answer\"}}\n\n"
            "event: content_block_stop\n"
            "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n"
            "event: message_delta\n"
            "data: "
            "{\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{"
            "\"output_tokens\":9}}\n\n"
            "event: message_stop\n"
            "data: {\"type\":\"message_stop\"}\n\n";
        auto evs = Adapt(ParseSliced(kThinkingSse, 4096));
        bool start = false, end = false;
        int start_idx = -1, end_idx = -1, text_idx = -99;
        std::string th, sig, text;
        int thinking_end_count = 0;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ThinkingStart) {
                start = true;
                start_idx = e.contentIndex;
            } else if (e.type == StreamEventType::ThinkingDelta) {
                th += e.text;
            } else if (e.type == StreamEventType::ThinkingEnd) {
                ++thinking_end_count;
                end = true;
                end_idx = e.contentIndex;
                sig = e.signature;
            } else if (e.type == StreamEventType::TextDelta) {
                text += e.text;
                text_idx = e.contentIndex;
            }
        }
        Check(start && start_idx == 0 && th == "Let me think." && end && end_idx == 0 &&
                  sig == "sig_abc" && thinking_end_count == 1,
              "anthropic.thinking_signature_stream");
        Check(text == "Answer" && text_idx == 1, "anthropic.thinking_text_index");
    }

    // ---- redacted_thinking：thinking_end 携 opaque data ----
    {
        static const char *kRedactedSse =
            "event: message_start\n"
            "data: "
            "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_rd\",\"usage\":{\"input_"
            "tokens\":12}}}\n\n"
            "event: content_block_start\n"
            "data: {\"type\":\"content_block_start\",\"index\":0,"
            "\"content_block\":{\"type\":\"redacted_thinking\",\"data\":\"opaque==\"}}\n\n"
            "event: content_block_stop\n"
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
            "event: message_delta\n"
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},"
            "\"usage\":{\"output_tokens\":3}}\n\n"
            "event: message_stop\n"
            "data: {\"type\":\"message_stop\"}\n\n";
        auto evs = Adapt(ParseSliced(kRedactedSse, 4096));
        bool start = false, end = false;
        std::string data;
        int idx = -1;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ThinkingStart) start = true;
            if (e.type == StreamEventType::ThinkingEnd) {
                end = true;
                idx = e.contentIndex;
                data = e.redactedData;
            }
        }
        Check(start && end && idx == 0 && data == "opaque==" &&
                  evs.back().type == StreamEventType::Done,
              "anthropic.redacted_thinking_stream");
    }

    // ---- 健壮性：帧缺关键子对象（非合规网关）不崩、计数归零、不误报 Error ----
    {
        // message_start 缺 message 键：仍发 MessageStart（inputTokens=0），无 Error
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message_start", "{\"type\":\"message_start\"}"}, &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::MessageStart &&
                  evs[0].inputTokens == 0 && evs[0].cacheReadTokens == 0 &&
                  evs[0].cacheWriteTokens == 0 && evs[0].cacheWrite1hTokens == 0,
              "anthropic.message_start_without_message_key_zero_tokens");
        Check(CountType(evs, StreamEventType::Error) == 0,
              "anthropic.message_start_without_message_no_error");
    }
    {
        // message 在、usage 缺：同上
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message_start", "{\"type\":\"message_start\",\"message\":{\"id\":\"msg_x\"}}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::MessageStart &&
                  evs[0].inputTokens == 0 && CountType(evs, StreamEventType::Error) == 0,
              "anthropic.message_start_without_usage_key_zero_tokens");
    }
    {
        // content_block_start 缺 content_block：跳过；后续 stop 不崩
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"content_block_start", "{\"type\":\"content_block_start\",\"index\":0}"}, &evs);
        a.OnFrame({"content_block_stop", "{\"type\":\"content_block_stop\",\"index\":0}"}, &evs);
        Check(evs.empty(), "anthropic.content_block_start_without_block_skipped");
    }
    {
        // start 缺 content_block 被跳过后，同 index 的 signature_delta / stop 走 blocks_[idx]
        // 默认构造的幻影块路径：不崩、不产事件、stop 时 erase（钉住 anthropic.cpp 的 operator[] 路径）。
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"content_block_start", "{\"type\":\"content_block_start\",\"index\":0}"}, &evs);
        a.OnFrame({"content_block_delta",
                   "{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"signature_"
                   "delta\","
                   "\"signature\":\"sig\"}}"},
                  &evs);
        a.OnFrame({"content_block_stop", "{\"type\":\"content_block_stop\",\"index\":0}"}, &evs);
        Check(evs.empty(), "anthropic.phantom_block_signature_delta_no_event_no_crash");
    }
    {
        // content_block_delta 缺 delta：跳过，不误报 Error
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"content_block_delta", "{\"type\":\"content_block_delta\",\"index\":0}"}, &evs);
        Check(evs.empty(), "anthropic.content_block_delta_without_delta_skipped");
    }
    {
        // message_delta 缺 usage / delta：Usage 事件仍产出（0 token、无 stop_reason、不置终态）
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message_delta", "{\"type\":\"message_delta\"}"}, &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Usage &&
                  evs[0].outputTokens == 0 && evs[0].stopReason.empty() && !a.saw_terminal(),
              "anthropic.message_delta_without_usage_delta");
    }
    {
        // error 帧缺 error.message：回退通配文案，仍为 provider 错误
        AnthropicAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"error", "{\"type\":\"error\"}"}, &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Error &&
                  evs[0].errorType == "provider" && evs[0].error == "anthropic error",
              "anthropic.error_frame_without_message_fallback");
    }

    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}
