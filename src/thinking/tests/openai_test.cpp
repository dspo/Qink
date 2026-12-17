// M5-b 验收：OpenAI wire 解析（Chat Completions + Responses → 统一 StreamEvent）。
// 纯内存，真实抓包形状（SSE data 帧 / 语义化 event 帧；抗半包/粘包）。architecture.md §15.7。
#include "harness/llm/openai.h"

#include <cstdio>
#include <map>
#include <string>
#include <vector>

#include "harness/llm/sse_parser.h"
#include "simdjson.h"

using harness::llm::OpenAIChatAdapter;
using harness::llm::OpenAIResponsesAdapter;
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

// ---- 抓包夹具：Chat Completions（仅 data: 行，[DONE] 终止）----

static const char *kChatToolSse =
    "data: {\"id\":\"chatcmpl-1\",\"object\":\"chat.completion.chunk\",\"model\":\"gpt-test\","
    "\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":null},\"finish_"
    "reason\":null}]}\n\n"
    "data: "
    "{\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,"
    "\"id\":\"call_abc\",\"type\":\"function\",\"function\":{\"name\":\"get_weather\","
    "\"arguments\":\"\"}}]},"
    "\"finish_reason\":null}]}\n\n"
    "data: "
    "{\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,"
    "\"function\":{\"arguments\":\"{\\\"city\\\":\"}}]},\"finish_reason\":null}]}\n\n"
    "data: "
    "{\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,"
    "\"function\":{\"arguments\":\"\\\"Paris\\\"}\"}}]},\"finish_reason\":null}]}\n\n"
    "data: "
    "{\"id\":\"chatcmpl-1\",\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_"
    "calls\"}]}\n\n"
    "data: "
    "{\"id\":\"chatcmpl-1\",\"choices\":[],\"usage\":{\"prompt_tokens\":21,\"completion_tokens\":"
    "13,"
    "\"total_tokens\":34}}\n\n"
    "data: [DONE]\n\n";

static const char *kChatTextSse =
    "data: "
    "{\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"reasoning_content\":\"Let me "
    "check.\"},"
    "\"finish_reason\":null}]}\n\n"
    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"It's 21\\u00b0C "
    "\"},\"finish_reason\":null}]}\n\n"
    "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"and sunny in "
    "Paris.\"},\"finish_reason\":null}]}\n\n"
    "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],"
    "\"usage\":{\"prompt_tokens\":50,\"completion_tokens\":15,\"total_tokens\":65}}\n\n"
    "data: [DONE]\n\n";

// ---- 抓包夹具：Responses（语义化 event: 行）----

static const char *kResponsesToolSse =
    "event: response.created\n"
    "data: "
    "{\"type\":\"response.created\",\"response\":{\"id\":\"resp_1\",\"status\":\"in_progress\"}}"
    "\n\n"
    "event: response.output_item.added\n"
    "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"msg_1\","
    "\"type\":\"message\",\"role\":\"assistant\",\"content\":[]}}\n\n"
    "event: response.output_text.delta\n"
    "data: "
    "{\"type\":\"response.output_text.delta\",\"output_index\":0,\"item_id\":\"msg_1\",\"delta\":"
    "\"Let me \"}\n\n"
    "event: response.output_text.delta\n"
    "data: "
    "{\"type\":\"response.output_text.delta\",\"output_index\":0,\"item_id\":\"msg_1\",\"delta\":"
    "\"check.\"}\n\n"
    "event: response.output_item.done\n"
    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"msg_1\","
    "\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":"
    "\"Let me check.\"}]}}\n\n"
    "event: response.output_item.added\n"
    "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"id\":\"fc_1\","
    "\"type\":\"function_call\",\"call_id\":\"call_xyz\",\"name\":\"get_weather\",\"arguments\":"
    "\"\"}}\n\n"
    "event: response.function_call_arguments.delta\n"
    "data: "
    "{\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"item_id\":\"fc_1\","
    "\"delta\":\"{\\\"city\\\":\"}\n\n"
    "event: response.function_call_arguments.delta\n"
    "data: "
    "{\"type\":\"response.function_call_arguments.delta\",\"output_index\":1,\"item_id\":\"fc_1\","
    "\"delta\":\"\\\"Paris\\\"}\"}\n\n"
    "event: response.function_call_arguments.done\n"
    "data: "
    "{\"type\":\"response.function_call_arguments.done\",\"output_index\":1,\"item_id\":\"fc_1\","
    "\"arguments\":\"{\\\"city\\\":\\\"Paris\\\"}\"}\n\n"
    "event: response.output_item.done\n"
    "data: {\"type\":\"response.output_item.done\",\"output_index\":1,\"item\":{\"id\":\"fc_1\","
    "\"type\":\"function_call\",\"call_id\":\"call_xyz\",\"name\":\"get_weather\","
    "\"arguments\":\"{\\\"city\\\":\\\"Paris\\\"}\"}}\n\n"
    "event: response.completed\n"
    "data: "
    "{\"type\":\"response.completed\",\"response\":{\"id\":\"resp_1\",\"status\":\"completed\","
    "\"usage\":{\"input_tokens\":30,\"output_tokens\":12,\"total_tokens\":42}}}\n\n";

static const char *kResponsesTextSse =
    "event: response.created\n"
    "data: "
    "{\"type\":\"response.created\",\"response\":{\"id\":\"resp_2\",\"status\":\"in_progress\"}}"
    "\n\n"
    "event: response.output_item.added\n"
    "data: {\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":{\"id\":\"rs_1\","
    "\"type\":\"reasoning\",\"summary\":[]}}\n\n"
    "event: response.reasoning_summary_text.delta\n"
    "data: "
    "{\"type\":\"response.reasoning_summary_text.delta\",\"output_index\":0,\"summary_index\":0,"
    "\"delta\":\"Thinking.\"}\n\n"
    "event: response.reasoning_summary_part.done\n"
    "data: "
    "{\"type\":\"response.reasoning_summary_part.done\",\"output_index\":0,\"summary_index\":0}\n\n"
    "event: response.output_item.done\n"
    "data: {\"type\":\"response.output_item.done\",\"output_index\":0,\"item\":{\"id\":\"rs_1\","
    "\"type\":\"reasoning\",\"summary\":[{\"type\":\"summary_text\",\"text\":\"Thinking.\"}]}}\n\n"
    "event: response.output_item.added\n"
    "data: {\"type\":\"response.output_item.added\",\"output_index\":1,\"item\":{\"id\":\"msg_2\","
    "\"type\":\"message\",\"role\":\"assistant\",\"content\":[]}}\n\n"
    "event: response.output_text.delta\n"
    "data: "
    "{\"type\":\"response.output_text.delta\",\"output_index\":1,\"item_id\":\"msg_2\",\"delta\":"
    "\"It's 21\\u00b0C \"}\n\n"
    "event: response.output_text.delta\n"
    "data: {\"type\":\"response.output_text.delta\",\"output_index\":1,\"item_id\":\"msg_2\","
    "\"delta\":\"and sunny in Paris.\"}\n\n"
    "event: response.output_text.done\n"
    "data: {\"type\":\"response.output_text.done\",\"output_index\":1,\"item_id\":\"msg_2\","
    "\"text\":\"It's 21\\u00b0C and sunny in Paris.\"}\n\n"
    "event: response.output_item.done\n"
    "data: {\"type\":\"response.output_item.done\",\"output_index\":1,\"item\":{\"id\":\"msg_2\","
    "\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\","
    "\"text\":\"It's 21\\u00b0C and sunny in Paris.\"}]}}\n\n"
    "event: response.completed\n"
    "data: "
    "{\"type\":\"response.completed\",\"response\":{\"id\":\"resp_2\",\"status\":\"completed\","
    "\"usage\":{\"input_tokens\":50,\"output_tokens\":15,\"total_tokens\":65}}}\n\n";

// ---- 工具 ----

static std::vector<SseFrame> ParseSliced(const std::string &s, size_t slice) {
    SseParser p;
    std::vector<SseFrame> frames;
    for (size_t i = 0; i < s.size(); i += slice) {
        p.Feed(std::string_view(s).substr(i, slice), &frames);
    }
    p.Flush(&frames);
    return frames;
}

template <typename AdapterT>
static std::vector<StreamEvent> Adapt(const std::vector<SseFrame> &frames) {
    AdapterT a;
    std::vector<StreamEvent> evs;
    for (const auto &f : frames) a.OnFrame(f, &evs);
    return evs;
}

// 事件序列归一化转储（半包/粘包等价性比较用；raw 不参与，因切片无关）。
static std::string Dump(const std::vector<StreamEvent> &evs) {
    std::string s;
    for (const auto &e : evs) {
        s += StreamEventTypeName(e.type);
        s += "|" + std::to_string(e.contentIndex);
        s += "|" + e.text;
        s += "|" + e.toolCallId;
        s += "|" + e.toolName;
        s += "|" + e.stopReason;
        s += "|" + e.error;
        s += "|" + std::to_string(e.inputTokens);
        s += "|" + std::to_string(e.outputTokens);
        s += "\n";
    }
    return s;
}

static bool ValidJson(const std::string &s) {
    simdjson::dom::parser p;
    return !p.parse(s.data(), s.size()).error();
}

static int CountType(const std::vector<StreamEvent> &evs, StreamEventType t) {
    int n = 0;
    for (const auto &e : evs) n += e.type == t ? 1 : 0;
    return n;
}

int main() {
    // ---- Chat Completions：半包/粘包等价 ----
    auto chat_tool = ParseSliced(kChatToolSse, 4096);
    Check(chat_tool.size() == 7, "openai_chat.sse_frame_count");
    {
        auto a = Adapt<OpenAIChatAdapter>(chat_tool);
        auto b = Adapt<OpenAIChatAdapter>(ParseSliced(kChatToolSse, 1));
        auto c = Adapt<OpenAIChatAdapter>(ParseSliced(kChatToolSse, 7));
        Check(Dump(a) == Dump(b) && Dump(a) == Dump(c), "openai_chat.half_sticky_packet_equiv");
    }

    // ---- Chat Completions：文本流 ----
    {
        auto evs = Adapt<OpenAIChatAdapter>(ParseSliced(kChatTextSse, 4096));
        std::string text, thinking, stop;
        int64_t in_tok = 0, out_tok = 0;
        int done_count = 0;
        bool done_last = false;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::TextDelta) text += e.text;
            if (e.type == StreamEventType::ThinkingDelta) thinking += e.text;
            if (e.type == StreamEventType::Usage) {
                if (!e.stopReason.empty()) stop = e.stopReason;
                if (e.inputTokens) in_tok = e.inputTokens;
                if (e.outputTokens) out_tok = e.outputTokens;
            }
            if (e.type == StreamEventType::Done) {
                ++done_count;
                done_last = &e == &evs.back();
            }
        }
        Check(text == "It's 21°C and sunny in Paris.", "openai_chat.text_delta_concat");
        Check(thinking == "Let me check.", "openai_chat.thinking_delta");
        Check(stop == "end_turn", "openai_chat.stop_reason_end_turn");
        Check(in_tok == 50 && out_tok == 15, "openai_chat.usage_tokens");
        Check(done_count == 1 && done_last, "openai_chat.done_once_last");
        Check(CountType(evs, StreamEventType::Error) == 0, "openai_chat.text_no_error");
    }

    // ---- Chat Completions：prompt cache 命中数（prompt_tokens_details.cached_tokens）----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":5,"
                   "\"prompt_tokens_details\":{\"cached_tokens\":80}}}"},
                  &evs);
        bool usage_ok = false;
        for (const auto &e : evs) {
            if (e.type != StreamEventType::Usage) continue;
            usage_ok = e.inputTokens == 100 && e.outputTokens == 5 && e.cacheReadTokens == 80;
        }
        Check(usage_ok, "openai_chat.usage_cache_read_tokens");
    }
    {
        // 非标网关把 usage 放 choice 内：缓存命中同样透出
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\","
                   "\"usage\":{\"prompt_tokens\":40,\"completion_tokens\":2,"
                   "\"prompt_tokens_details\":{\"cached_tokens\":30}}}]}"},
                  &evs);
        int64_t cache_read = 0;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::Usage) cache_read = e.cacheReadTokens;
        }
        Check(cache_read == 30, "openai_chat.choice_usage_cache_read_tokens");
    }

    // ---- Chat Completions：工具调用（碎片累积 + start/end 配对）----
    {
        auto evs = Adapt<OpenAIChatAdapter>(chat_tool);
        std::string args, id, name, stop;
        int start = 0, end = 0, start_idx = -2, end_idx = -2;
        bool idx_consistent = true;
        int delta_idx = -2;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ToolCallStart) {
                ++start;
                id = e.toolCallId;
                name = e.toolName;
                start_idx = e.contentIndex;
            }
            if (e.type == StreamEventType::ToolCallDelta) {
                if (delta_idx == -2) delta_idx = e.contentIndex;
                idx_consistent = idx_consistent && e.contentIndex == delta_idx;
                args += e.text;
            }
            if (e.type == StreamEventType::ToolCallEnd) {
                ++end;
                end_idx = e.contentIndex;
            }
            if (e.type == StreamEventType::Usage && !e.stopReason.empty()) stop = e.stopReason;
        }
        Check(start == 1 && id == "call_abc" && name == "get_weather",
              "openai_chat.toolcall_start");
        Check(args == "{\"city\":\"Paris\"}" && ValidJson(args),
              "openai_chat.toolcall_args_valid_json");
        Check(end == 1, "openai_chat.toolcall_end");
        Check(idx_consistent && start_idx == delta_idx && start_idx == end_idx,
              "openai_chat.toolcall_index_pairing");
        Check(stop == "tool_use", "openai_chat.tool_stop_reason");
    }

    // ---- Chat Completions 健壮性：keepalive/空帧/未知字段/错误面 ----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message", ""}, &evs);                                // 空 data → 跳过
        a.OnFrame({"message", "{}"}, &evs);                              // 空对象 → 跳过
        a.OnFrame({"message", "{\"choices\":[{\"delta\":{}}]}"}, &evs);  // 空 delta → 跳过
        a.OnFrame({"message", "{\"choices\":[{\"delta\":{\"audio\":{}}}]}"},
                  &evs);  // 未知字段 → 跳过
        Check(evs.empty(), "openai_chat.skip_empty_unknown");
    }
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message", "{\"choices\":"}, &evs);  // 半截 JSON
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Error,
              "openai_chat.parse_error_event");

        std::vector<StreamEvent> err_evs;
        OpenAIChatAdapter b;
        b.OnFrame({"message", "{\"error\":{\"message\":\"insufficient_quota\"}}"}, &err_evs);
        Check(err_evs.size() == 1 && err_evs[0].type == StreamEventType::Error &&
                  err_evs[0].error == "insufficient_quota",
              "openai_chat.error_frame");
    }
    {
        // 无 finish_reason 直接 [DONE]：未闭合工具块先收尾，Done 仍只一次
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_x\","
                   "\"function\":{\"name\":\"f\",\"arguments\":\"{}\"}}]}}]}"},
                  &evs);
        a.OnFrame({"message", "[DONE]"}, &evs);
        Check(CountType(evs, StreamEventType::ToolCallEnd) == 1 &&
                  CountType(evs, StreamEventType::Done) == 1 &&
                  evs.back().type == StreamEventType::Done,
              "openai_chat.done_closes_open_toolcall");
    }
    {
        // id/name 后至的非合规实现：参数碎片暂存，start 时补发
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,"
                   "\"function\":{\"arguments\":\"{\\\"a\\\":\"}}]}}]}"},
                  &evs);
        bool no_early_start = CountType(evs, StreamEventType::ToolCallStart) == 0;
        a.OnFrame({"message",
                   "{\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_late\","
                   "\"function\":{\"name\":\"late_fn\"}}]}}]}"},
                  &evs);
        a.OnFrame({"message", "[DONE]"}, &evs);
        std::string args;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ToolCallDelta) args += e.text;
        }
        Check(no_early_start && CountType(evs, StreamEventType::ToolCallStart) == 1 &&
                  args == "{\"a\":",
              "openai_chat.late_id_name_buffered");
    }

    // ---- Responses：半包/粘包等价 ----
    auto resp_tool = ParseSliced(kResponsesToolSse, 4096);
    Check(resp_tool.size() == 11, "openai_responses.sse_frame_count");
    {
        auto a = Adapt<OpenAIResponsesAdapter>(resp_tool);
        auto b = Adapt<OpenAIResponsesAdapter>(ParseSliced(kResponsesToolSse, 1));
        auto c = Adapt<OpenAIResponsesAdapter>(ParseSliced(kResponsesToolSse, 7));
        Check(Dump(a) == Dump(b) && Dump(a) == Dump(c),
              "openai_responses.half_sticky_packet_equiv");
    }

    // ---- Responses：文本 + 思考 + usage ----
    {
        auto evs = Adapt<OpenAIResponsesAdapter>(ParseSliced(kResponsesTextSse, 4096));
        std::string text, thinking, stop;
        int64_t in_tok = 0, out_tok = 0;
        bool done_last = false;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::TextDelta) text += e.text;
            if (e.type == StreamEventType::ThinkingDelta) thinking += e.text;
            if (e.type == StreamEventType::Usage) {
                stop = e.stopReason;
                in_tok = e.inputTokens;
                out_tok = e.outputTokens;
            }
            if (e.type == StreamEventType::Done) done_last = &e == &evs.back();
        }
        Check(text == "It's 21°C and sunny in Paris.", "openai_responses.text_delta_concat");
        Check(thinking == "Thinking.\n\n", "openai_responses.thinking_delta");
        Check(stop == "end_turn" && in_tok == 50 && out_tok == 15, "openai_responses.usage_stop");
        Check(CountType(evs, StreamEventType::Done) == 1 && done_last,
              "openai_responses.done_once_last");
    }

    // ---- Responses：prompt cache 命中数（input_tokens_details.cached_tokens）----
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.completed",
                   "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                   "\"usage\":{\"input_tokens\":90,\"output_tokens\":7,"
                   "\"input_tokens_details\":{\"cached_tokens\":60}}}}"},
                  &evs);
        bool usage_ok = false;
        for (const auto &e : evs) {
            if (e.type != StreamEventType::Usage) continue;
            usage_ok = e.inputTokens == 90 && e.outputTokens == 7 && e.cacheReadTokens == 60;
        }
        Check(usage_ok, "openai_responses.usage_cache_read_tokens");
    }

    // ---- Responses：工具调用（output_index 配对）----
    {
        auto evs = Adapt<OpenAIResponsesAdapter>(resp_tool);
        std::string args, id, name, stop, text;
        bool pair_ok = true;
        int start_idx = -2, end_idx = -2, delta_idx = -2;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ToolCallStart) {
                id = e.toolCallId;
                name = e.toolName;
                start_idx = e.contentIndex;
            }
            if (e.type == StreamEventType::ToolCallDelta) {
                args += e.text;
                if (delta_idx == -2) delta_idx = e.contentIndex;
                pair_ok = pair_ok && e.contentIndex == delta_idx;
            }
            if (e.type == StreamEventType::ToolCallEnd) end_idx = e.contentIndex;
            if (e.type == StreamEventType::Usage) {
                stop = e.stopReason;
            }
            if (e.type == StreamEventType::TextDelta) text += e.text;
        }
        Check(text == "Let me check.", "openai_responses.tool_turn_text");
        Check(id == "call_xyz" && name == "get_weather", "openai_responses.toolcall_start");
        Check(args == "{\"city\":\"Paris\"}" && ValidJson(args),
              "openai_responses.toolcall_args_valid_json");
        Check(CountType(evs, StreamEventType::ToolCallStart) == 1 &&
                  CountType(evs, StreamEventType::ToolCallEnd) == 1,
              "openai_responses.toolcall_start_end_once");
        Check(pair_ok && start_idx == 1 && delta_idx == 1 && end_idx == 1,
              "openai_responses.toolcall_index_pairing");
        Check(stop == "tool_use", "openai_responses.tool_stop_reason");
    }

    // ---- Responses 健壮性：错误事件 / 错误帧 / 只给 done 的 arguments / 漏发 item.done ----
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"error", "{\"type\":\"error\",\"code\":\"server_error\",\"message\":\"boom\"}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Error && evs[0].error == "boom",
              "openai_responses.error_event");
    }
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.failed",
                   "{\"type\":\"response.failed\",\"response\":{\"status\":\"failed\","
                   "\"error\":{\"code\":\"rate_limit\",\"message\":\"slow down\"}}}"},
                  &evs);
        Check(
            evs.size() == 1 && evs[0].type == StreamEventType::Error && evs[0].error == "slow down",
            "openai_responses.failed_event");
    }
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.output_item.added",
                   "{\"type\":\"response.output_item.added\",\"output_index\":0,\"item\":"
                   "{\"type\":\"function_call\",\"call_id\":\"call_z\",\"name\":\"f\","
                   "\"arguments\":\"\"}}"},
                  &evs);
        a.OnFrame({"response.function_call_arguments.done",
                   "{\"type\":\"response.function_call_arguments.done\",\"output_index\":0,"
                   "\"arguments\":\"{\\\"k\\\":1}\"}"},
                  &evs);
        a.OnFrame({"response.completed",
                   "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                   "\"usage\":{\"input_tokens\":1,\"output_tokens\":2}}}"},
                  &evs);
        std::string args;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ToolCallDelta) args += e.text;
        }
        Check(args == "{\"k\":1}", "openai_responses.arguments_done_only_once");
        Check(CountType(evs, StreamEventType::ToolCallEnd) == 1 &&
                  CountType(evs, StreamEventType::Done) == 1 &&
                  evs.back().type == StreamEventType::Done,
              "openai_responses.completed_closes_open_toolcall");
    }
    {
        // 未知事件与空帧静默跳过
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.in_progress", "{\"type\":\"response.in_progress\"}"}, &evs);
        a.OnFrame({"message", ""}, &evs);
        a.OnFrame({"message", "{\"x\":1}"}, &evs);
        Check(evs.empty(), "openai_responses.skip_unknown_empty");
    }
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.output_text.delta", "{\"type\":\"response.output_text.delta\","},
                  &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Error,
              "openai_responses.parse_error_event");
    }

    // ---- 终态追踪 + include_raw ----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        Check(!a.saw_terminal(), "openai_chat.saw_terminal_initial_false");
        a.OnFrame(
            {"message",
             "{\"choices\":[{\"index\":0,\"delta\":{\"content\":\"hi\"},\"finish_reason\":null}]}"},
            &evs);
        Check(!a.saw_terminal(), "openai_chat.saw_terminal_false_before_finish");
        a.OnFrame(
            {"message", "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}]}"},
            &evs);
        Check(a.saw_terminal(), "openai_chat.saw_terminal_true_on_finish");
    }
    {
        OpenAIChatAdapter a(false);
        auto frames = ParseSliced(kChatTextSse, 4096);
        std::vector<StreamEvent> evs;
        for (const auto &f : frames) a.OnFrame(f, &evs);
        bool no_raw = true;
        for (const auto &e : evs)
            if (!e.raw.empty()) no_raw = false;
        Check(no_raw && a.saw_terminal(), "openai_chat.include_raw_false_omits_raw");
    }
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        Check(!a.saw_terminal(), "openai_responses.saw_terminal_initial_false");
        a.OnFrame({"response.completed",
                   "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                   "\"usage\":{\"input_tokens\":1,\"output_tokens\":2}}}"},
                  &evs);
        Check(a.saw_terminal(), "openai_responses.saw_terminal_true_on_completed");
    }

    // ---- Chat 并行 tool_calls：按 contentIndex 交错 start/delta，finish 统一收尾 ----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        auto feed = [&](const char *data) { a.OnFrame({"message", data}, &evs); };
        feed(
            "{\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\","
            "\"function\":{\"name\":\"get_weather\",\"arguments\":\"\"}}]},\"finish_reason\":null}]"
            "}");
        feed(
            "{\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,"
            "\"function\":{\"arguments\":\"{\\\"city\\\":\"}}]},\"finish_reason\":null}]}");
        feed(
            "{\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"call_b\","
            "\"function\":{\"name\":\"get_weather\",\"arguments\":\"{\\\"city\\\":\\\"Rome\\\"}\"}}"
            "]},"
            "\"finish_reason\":null}]}");
        feed(
            "{\"choices\":[{\"index\":0,\"delta\":{\"tool_calls\":[{\"index\":0,"
            "\"function\":{\"arguments\":\"\\\"Paris\\\"}\"}}]},\"finish_reason\":null}]}");
        feed("{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"tool_calls\"}]}");
        a.OnFrame({"message", "[DONE]"}, &evs);

        std::map<int, std::string> args;
        std::map<int, std::string> ids;
        int starts = 0, ends = 0;
        bool end_pair_ok = true;
        std::map<int, bool> started;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ToolCallStart) {
                starts++;
                ids[e.contentIndex] = e.toolCallId;
                started[e.contentIndex] = true;
            } else if (e.type == StreamEventType::ToolCallDelta) {
                args[e.contentIndex] += e.text;
            } else if (e.type == StreamEventType::ToolCallEnd) {
                ends++;
                if (!started[e.contentIndex]) end_pair_ok = false;
            }
        }
        Check(starts == 2 && ends == 2 && end_pair_ok, "openai_chat.parallel_toolcall_blocks");
        Check(ids[0] == "call_a" && ids[1] == "call_b", "openai_chat.parallel_toolcall_ids");
        Check(args[0] == "{\"city\":\"Paris\"}" && args[1] == "{\"city\":\"Rome\"}",
              "openai_chat.parallel_toolcall_args");
        Check(a.saw_terminal(), "openai_chat.parallel_toolcall_terminal");
    }

    // ---- 错误事件结构化类型 ----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message", "{\"error\":{\"message\":\"boom\"}}"}, &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Error &&
                  evs[0].errorType == "provider" &&
                  evs[0].errorBody == "{\"error\":{\"message\":\"boom\"}}",
              "openai_chat.error_type_provider");
        // errorBody 不受 includeRaw 门控（诊断/业务码解析用），raw 仍受门控
        OpenAIChatAdapter noraw(false);
        std::vector<StreamEvent> nr;
        noraw.OnFrame(
            {"message", "{\"error\":{\"code\":\"rate_limit_exceeded\",\"message\":\"x\"}}"}, &nr);
        Check(
            nr.size() == 1 && nr[0].errorBody.contains("rate_limit_exceeded") && nr[0].raw.empty(),
            "openai_chat.error_body_not_gated_by_include_raw");
        OpenAIChatAdapter b;
        std::vector<StreamEvent> devs;
        b.OnFrame({"message", "{bad"}, &devs);
        Check(devs.size() == 1 && devs[0].type == StreamEventType::Error &&
                  devs[0].errorType == "protocol",
              "openai_chat.error_type_protocol");
    }

    // ---- Responses provider_state：completed 的 response.output items 原样透出 ----
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.completed",
                   "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                   "\"usage\":{\"input_tokens\":5,\"output_tokens\":3},"
                   "\"output\":[{\"id\":\"rs_1\",\"type\":\"reasoning\",\"summary\":[],"
                   "\"encrypted_content\":\"enc_1\"},"
                   "{\"id\":\"fc_1\",\"type\":\"function_call\",\"call_id\":\"call_xyz\","
                   "\"name\":\"get_weather\",\"arguments\":\"{\\\"city\\\":\\\"Paris\\\"}\"}]}}"},
                  &evs);
        const StreamEvent *state = nullptr;
        for (const auto &e : evs) {
            if (e.type == StreamEventType::ProviderState) state = &e;
        }
        bool parsed_ok = false;
        if (state != nullptr && state->provider == "openai-responses") {
            simdjson::dom::parser p;
            auto doc = p.parse(state->providerData.data(), state->providerData.size());
            if (!doc.error()) {
                simdjson::dom::array arr;
                if (doc.value().get(arr) == simdjson::SUCCESS) {
                    int n = 0;
                    bool saw_reasoning = false, saw_call_id = false;
                    for (auto item : arr) {
                        ++n;
                        std::string_view type;
                        if (item["type"].get(type) == simdjson::SUCCESS) {
                            if (type == "reasoning") {
                                std::string_view enc;
                                if (item["encrypted_content"].get(enc) == simdjson::SUCCESS &&
                                    enc == "enc_1")
                                    saw_reasoning = true;
                            } else if (type == "function_call") {
                                std::string_view id;
                                if (item["id"].get(id) == simdjson::SUCCESS && id == "fc_1")
                                    saw_call_id = true;
                            }
                        }
                    }
                    parsed_ok = n == 2 && saw_reasoning && saw_call_id;
                }
            }
        }
        Check(state != nullptr && parsed_ok, "openai_responses.provider_state_output_items");
    }
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.incomplete",
                   "{\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\","
                   "\"incomplete_details\":{\"reason\":\"max_output_tokens\"},"
                   "\"usage\":{\"input_tokens\":5,\"output_tokens\":3},"
                   "\"output\":[{\"id\":\"fc_1\",\"type\":\"function_call\",\"call_id\":\"c\","
                   "\"name\":\"f\",\"arguments\":\"{\"}]}}"},
                  &evs);
        Check(CountType(evs, StreamEventType::ProviderState) == 0,
              "openai_responses.provider_state_skipped_on_incomplete");
    }

    // ---- Chat：delta.refusal（拒答文本，string）→ TextDelta，与 Responses 同义 ----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\"I can't help with that.\"},"
                   "\"finish_reason\":null}]}"},
                  &evs);
        a.OnFrame({"message",
                   "{\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\" "
                   "Sorry.\"},\"finish_reason\":null}]}"},
                  &evs);
        std::string text;
        bool idx_default = true;
        for (const auto &e : evs) {
            if (e.type != StreamEventType::TextDelta) continue;
            text += e.text;
            idx_default = idx_default && e.contentIndex < 0;  // Chat 文本块无 index：缺省
        }
        Check(evs.size() == 2 && text == "I can't help with that. Sorry." && idx_default,
              "openai_chat.delta_refusal_to_text_delta");
        Check(CountType(evs, StreamEventType::Error) == 0, "openai_chat.delta_refusal_no_error");
    }
    {
        // content 与 refusal 同片：各产一帧，顺序 content → refusal
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"index\":0,\"delta\":{\"content\":\"Note: \","
                   "\"refusal\":\"no\"},\"finish_reason\":null}]}"},
                  &evs);
        Check(evs.size() == 2 && evs[0].type == StreamEventType::TextDelta &&
                  evs[0].text == "Note: " && evs[1].type == StreamEventType::TextDelta &&
                  evs[1].text == "no",
              "openai_chat.delta_content_and_refusal_order");
    }
    {
        // include_raw=false：refusal 帧同样不透 raw
        OpenAIChatAdapter a(false);
        std::vector<StreamEvent> evs;
        a.OnFrame({"message", "{\"choices\":[{\"index\":0,\"delta\":{\"refusal\":\"no\"}}]}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].raw.empty(), "openai_chat.delta_refusal_include_raw_false");
    }

    // ---- Chat：finish_reason:"content_filter" → Anthropic 词汇 "refusal" ----
    {
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame(
            {"message",
             "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"content_filter\"}]}"},
            &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Usage &&
                  evs[0].stopReason == "refusal" && a.saw_terminal(),
              "openai_chat.finish_reason_content_filter_maps_to_refusal");
    }

    // ---- Chat：usage.completion_tokens_details.reasoning_tokens → Usage.reasoningTokens ----
    {
        // 末尾 usage-only 帧（choices 为空）
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":40,"
                   "\"completion_tokens_details\":{\"reasoning_tokens\":30}}}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].type == StreamEventType::Usage &&
                  evs[0].outputTokens == 40 && evs[0].reasoningTokens == 30,
              "openai_chat.usage_reasoning_tokens");
    }
    {
        // usage 与 finish_reason 同帧：同一 Usage 事件携带 stopReason + reasoningTokens
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],"
                   "\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,"
                   "\"completion_tokens_details\":{\"reasoning_tokens\":4}}}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].stopReason == "end_turn" && evs[0].reasoningTokens == 4,
              "openai_chat.finish_frame_reasoning_tokens");
    }
    {
        // 非标网关：usage 放 choice 内，同样透出
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\","
                   "\"usage\":{\"prompt_tokens\":10,\"completion_tokens\":5,"
                   "\"completion_tokens_details\":{\"reasoning_tokens\":2}}}]}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].reasoningTokens == 2,
              "openai_chat.choice_usage_reasoning_tokens");
    }
    {
        // 缺 completion_tokens_details / reasoning_tokens → 归零
        OpenAIChatAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"message",
                   "{\"choices\":[],\"usage\":{\"prompt_tokens\":100,\"completion_tokens\":40,"
                   "\"completion_tokens_details\":{}}}"},
                  &evs);
        Check(evs.size() == 1 && evs[0].reasoningTokens == 0,
              "openai_chat.usage_reasoning_tokens_absent_zero");
    }

    // ---- Responses：response.refusal.delta → TextDelta（output_index 为块身份）----
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.refusal.delta",
                   "{\"type\":\"response.refusal.delta\",\"output_index\":0,\"item_id\":\"msg_1\","
                   "\"delta\":\"I can't\"}"},
                  &evs);
        a.OnFrame({"response.refusal.delta",
                   "{\"type\":\"response.refusal.delta\",\"output_index\":0,\"item_id\":\"msg_1\","
                   "\"delta\":\" help with that.\"}"},
                  &evs);
        std::string text;
        bool idx_ok = true;
        for (const auto &e : evs) {
            if (e.type != StreamEventType::TextDelta) continue;
            text += e.text;
            idx_ok = idx_ok && e.contentIndex == 0;
        }
        Check(evs.size() == 2 && text == "I can't help with that." && idx_ok,
              "openai_responses.refusal_delta_to_text_delta");
    }

    // ---- Responses：incomplete_details.reason:"content_filter" → "refusal" ----
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.incomplete",
                   "{\"type\":\"response.incomplete\",\"response\":{\"status\":\"incomplete\","
                   "\"incomplete_details\":{\"reason\":\"content_filter\"},"
                   "\"usage\":{\"input_tokens\":5,\"output_tokens\":3}}}"},
                  &evs);
        Check(evs.size() == 2 && evs[0].type == StreamEventType::Usage &&
                  evs[0].stopReason == "refusal" && evs[1].type == StreamEventType::Done &&
                  a.saw_terminal(),
              "openai_responses.incomplete_content_filter_maps_to_refusal");
    }

    // ---- Responses：usage.output_tokens_details.reasoning_tokens → Usage.reasoningTokens ----
    {
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.completed",
                   "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                   "\"usage\":{\"input_tokens\":90,\"output_tokens\":70,"
                   "\"input_tokens_details\":{\"cached_tokens\":60},"
                   "\"output_tokens_details\":{\"reasoning_tokens\":50}}}}"},
                  &evs);
        bool usage_ok = false;
        for (const auto &e : evs) {
            if (e.type != StreamEventType::Usage) continue;
            usage_ok = e.inputTokens == 90 && e.outputTokens == 70 && e.cacheReadTokens == 60 &&
                       e.reasoningTokens == 50;
        }
        Check(usage_ok, "openai_responses.usage_reasoning_tokens");
    }
    {
        // 缺 output_tokens_details → 归零（其余 usage 字段不受影响）
        OpenAIResponsesAdapter a;
        std::vector<StreamEvent> evs;
        a.OnFrame({"response.completed",
                   "{\"type\":\"response.completed\",\"response\":{\"status\":\"completed\","
                   "\"usage\":{\"input_tokens\":9,\"output_tokens\":7}}}"},
                  &evs);
        Check(evs.size() == 2 && evs[0].type == StreamEventType::Usage &&
                  evs[0].reasoningTokens == 0 && evs[0].outputTokens == 7,
              "openai_responses.usage_reasoning_tokens_absent_zero");
    }

    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}
