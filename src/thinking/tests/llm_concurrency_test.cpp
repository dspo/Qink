// engine:llm 并发安全验收：多线程并发解析 SSE（模拟多会话/多 Worker 同时流式）。
// 共享静态 simdjson parser 时代会在这里产生数据竞争/事件损坏；每线程 parser 后应稳定通过。
#include <atomic>
#include <cstdio>
#include <string>
#include <thread>
#include <vector>

#include "harness/llm/anthropic.h"
#include "harness/llm/openai.h"
#include "harness/llm/sse_parser.h"

using harness::llm::AnthropicAdapter;
using harness::llm::OpenAIChatAdapter;
using harness::llm::OpenAIResponsesAdapter;
using harness::llm::SseFrame;
using harness::llm::SseParser;
using harness::llm::StreamEvent;
using harness::llm::StreamEventType;
using harness::llm::StreamEventTypeName;

namespace {

int g_fail = 0;
void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

std::string AnthropicSse() {
    std::string s =
        "event: message_start\n"
        "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_c\","
        "\"usage\":{\"input_tokens\":11}}}\n\n"
        "event: content_block_start\n"
        "data: {\"type\":\"content_block_start\",\"index\":0,"
        "\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n";
    for (int i = 0; i < 40; i++) {
        s += "event: content_block_delta\n"
             "data: {\"type\":\"content_block_delta\",\"index\":0,"
             "\"delta\":{\"type\":\"text_delta\",\"text\":\"tok" +
             std::to_string(i) + " \\\"q\\\"\"}}\n\n";
    }
    s += "event: content_block_stop\n"
         "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n"
         "event: message_delta\n"
         "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},"
         "\"usage\":{\"output_tokens\":7}}\n\n"
         "event: message_stop\n"
         "data: {\"type\":\"message_stop\"}\n\n";
    return s;
}

std::string AnthropicExpectedText() {
    std::string expected;
    for (int i = 0; i < 40; i++) {
        expected += "tok" + std::to_string(i) + " \"q\"";
    }
    return expected;
}

std::string OpenAIChatSse() {
    std::string s;
    for (int i = 0; i < 40; i++) {
        s += "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"tok" + std::to_string(i) +
             " \\\"q\\\"\"},\"finish_reason\":null}]}\n\n";
    }
    s += "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],"
         "\"usage\":{\"prompt_tokens\":21,\"completion_tokens\":7,\"total_tokens\":28}}\n\n"
         "data: [DONE]\n\n";
    return s;
}

std::vector<SseFrame> ParseSliced(const std::string &s, size_t slice) {
    SseParser p;
    std::vector<SseFrame> frames;
    for (size_t i = 0; i < s.size(); i += slice) {
        p.Feed(std::string_view(s).substr(i, slice), &frames);
    }
    p.Flush(&frames);
    return frames;
}

}  // namespace

int main() {
    const std::string anthropic_sse = AnthropicSse();
    const std::string anthropic_expected = AnthropicExpectedText();
    const std::string openai_sse = OpenAIChatSse();
    constexpr int kThreads = 8;
    constexpr int kIters = 60;
    std::atomic<int> failures{0};

    std::vector<std::thread> threads;
    threads.reserve(kThreads);
    for (int t = 0; t < kThreads; t++) {
        threads.emplace_back([t, &anthropic_sse, &anthropic_expected, &openai_sse, &failures] {
            const bool use_anthropic = (t % 2 == 0);
            const std::string &sse = use_anthropic ? anthropic_sse : openai_sse;
            for (int iter = 0; iter < kIters; iter++) {
                const size_t slice = 1 + static_cast<size_t>((t * 7 + iter) % 31);
                auto frames = ParseSliced(sse, slice);
                if (use_anthropic) {
                    AnthropicAdapter adapter;
                    std::vector<StreamEvent> evs;
                    for (const auto &f : frames) adapter.OnFrame(f, &evs);
                    std::string text;
                    std::string stop;
                    int64_t in_tok = 0;
                    for (const auto &e : evs) {
                        if (e.type == StreamEventType::TextDelta) text += e.text;
                        if (e.type == StreamEventType::MessageStart) in_tok = e.inputTokens;
                        if (e.type == StreamEventType::Usage) stop = e.stopReason;
                    }
                    if (text != anthropic_expected || in_tok != 11 || stop != "end_turn") {
                        failures.fetch_add(1);
                    }
                } else {
                    OpenAIChatAdapter adapter;
                    std::vector<StreamEvent> evs;
                    for (const auto &f : frames) adapter.OnFrame(f, &evs);
                    std::string text;
                    std::string stop;
                    int64_t in_tok = 0;
                    for (const auto &e : evs) {
                        if (e.type == StreamEventType::TextDelta) text += e.text;
                        if (e.type == StreamEventType::Usage) {
                            stop = e.stopReason;
                            if (e.inputTokens) in_tok = e.inputTokens;
                        }
                    }
                    if (text != anthropic_expected || in_tok != 21 || stop != "end_turn") {
                        failures.fetch_add(1);
                    }
                }
            }
        });
    }
    for (auto &th : threads) th.join();
    Check(failures.load() == 0, "llm.adapters_thread_safe");
    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}