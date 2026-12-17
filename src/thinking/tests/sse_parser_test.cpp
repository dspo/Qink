// 通用 SSE 帧解析器单测：Feed 与 Flush 字段规则一致、半包/粘包（含 \r\n 混用）、多行 data 拼接。
// 纯内存，真实 wire 形状。architecture.md §15.7 共享传输核。
#include "harness/llm/sse_parser.h"

#include <cstdio>
#include <string>
#include <string_view>
#include <vector>

using harness::llm::SseFrame;
using harness::llm::SseParser;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// 帧序列转储（半包/粘包等价性比较用）。
static std::string Dump(const std::vector<SseFrame> &frames) {
    std::string s;
    for (const auto &f : frames) {
        s += f.event;
        s += "|";
        s += f.data;
        s += "\n";
    }
    return s;
}

// 按固定切片喂入并 Flush（整块 / 逐字节 / 任意粘包粒度共用）。
static std::vector<SseFrame> ParseSliced(std::string_view s, size_t slice) {
    SseParser p;
    std::vector<SseFrame> frames;
    for (size_t i = 0; i < s.size(); i += slice) {
        p.Feed(s.substr(i, slice), &frames);
    }
    p.Flush(&frames);
    return frames;
}

static const char *kMixedEolSse =
    "event: message_start\r\n"
    "data: {\"type\":\"message_start\"}\r\n"
    "\r\n"
    ": keepalive comment\n"
    "id: 42\n"
    "retry: 1500\r\n"
    "data: first line\r\n"
    "data:second line\n"
    "data: third line\r\n"
    "\r\n"
    "event: message_stop\n"
    "data: {\"type\":\"message_stop\"}\n"
    "\n";

int main() {
    // ---- Flush 尾行字段规则与 Feed 一致 ----
    {
        // 尾行仅 id：不计入组帧，不产空 data 帧
        std::vector<SseFrame> frames;
        SseParser p;
        p.Feed("id: 5", &frames);
        p.Flush(&frames);
        Check(frames.empty(), "sse.flush_tail_id_no_frame");
    }
    {
        // 尾行 data（无尾随空行）：产一帧
        auto frames = ParseSliced("data: x", 4096);
        Check(frames.size() == 1 && frames[0].event == "message" && frames[0].data == "x",
              "sse.flush_tail_data_one_frame");
    }
    {
        // 尾行 event（无 data）：产一帧空 data
        auto frames = ParseSliced("event: error", 4096);
        Check(frames.size() == 1 && frames[0].event == "error" && frames[0].data.empty(),
              "sse.flush_tail_event_empty_data_frame");
    }
    {
        // 尾行 event + 已累积 data：event 归入该帧
        auto frames = ParseSliced("data: {\"a\":1}\nevent: error", 4096);
        Check(frames.size() == 1 && frames[0].event == "error" && frames[0].data == "{\"a\":1}",
              "sse.flush_tail_event_joins_pending_data");
    }
    {
        // 尾行 id + 已累积 data：id 忽略，仍产该 data 帧（不多不少）
        auto frames = ParseSliced("data: {\"a\":1}\nid: 7", 4096);
        Check(frames.size() == 1 && frames[0].event == "message" && frames[0].data == "{\"a\":1}",
              "sse.flush_tail_id_keeps_pending_data_frame");
    }
    {
        // 非 SSE 的裸 JSON 错误体（HTTP 200 + application/json）：不再误产空 data 帧
        std::vector<SseFrame> frames;
        SseParser p;
        p.Feed("{\"type\":\"error\",\"error\":{\"message\":\"boom\"}}", &frames);
        p.Flush(&frames);
        Check(frames.empty(), "sse.flush_raw_json_body_no_frame");
    }
    {
        // 尾行注释：跳过
        auto frames = ParseSliced(": ping", 4096);
        Check(frames.empty(), "sse.flush_tail_comment_no_frame");
    }
    {
        // 尾行 "\r"（CRLF 的孤立残片）：等价空行，无字段可派发
        auto frames = ParseSliced("\r", 4096);
        Check(frames.empty(), "sse.flush_tail_lone_cr_no_frame");
    }
    {
        // 尾行以 CR 结尾（CRLF 流最后一行缺 LF）：剥 \r 后正常产帧，与 Feed 侧 split_inside_crlf 对称
        auto frames = ParseSliced("data: x\r", 4096);
        Check(frames.size() == 1 && frames[0].data == "x", "sse.flush_tail_cr_stripped");
    }
    {
        // Flush 幂等：重复 Flush 不重复产帧
        std::vector<SseFrame> frames;
        SseParser p;
        p.Feed("data: x\n", &frames);
        p.Flush(&frames);
        p.Flush(&frames);
        Check(frames.size() == 1 && frames[0].data == "x", "sse.flush_idempotent");
    }

    // ---- 空流 / 仅空行 ----
    {
        Check(ParseSliced("", 4096).empty(), "sse.empty_stream_no_frame");
        Check(ParseSliced("\n\n\n", 1).empty(), "sse.blank_lines_no_frame");
    }

    // ---- 基本组帧：event + data → 帧；空行派发；缺省 event 为 message ----
    {
        auto frames = ParseSliced("event: ping\ndata: abc\n\ndata: def\n\n", 4096);
        Check(frames.size() == 2 && frames[0].event == "ping" && frames[0].data == "abc" &&
                  frames[1].event == "message" && frames[1].data == "def",
              "sse.basic_event_data_default_message");
    }

    // ---- 多行 data 以 \n 拼接；注释 / id / retry 不参与组帧 ----
    {
        auto frames = ParseSliced(kMixedEolSse, 4096);
        Check(frames.size() == 3, "sse.mixed_eol_frame_count");
        Check(frames.size() == 3 && frames[0].event == "message_start" &&
                  frames[0].data == "{\"type\":\"message_start\"}",
              "sse.mixed_eol_first_frame");
        Check(frames.size() == 3 && frames[1].event == "message" &&
                  frames[1].data == "first line\nsecond line\nthird line",
              "sse.multi_line_data_joined_by_newline");
        Check(frames.size() == 3 && frames[2].event == "message_stop" &&
                  frames[2].data == "{\"type\":\"message_stop\"}",
              "sse.mixed_eol_last_frame");
    }

    // ---- 半包/粘包等价：整块 / 逐字节 / 任意粒度 / 切在 \r\n 中间，产出一致 ----
    {
        const auto bulk = ParseSliced(kMixedEolSse, 4096);
        Check(Dump(bulk) == Dump(ParseSliced(kMixedEolSse, 1)), "sse.half_packet_bytewise_equiv");
        Check(Dump(bulk) == Dump(ParseSliced(kMixedEolSse, 3)), "sse.sticky_packet_equiv");
        Check(Dump(bulk) == Dump(ParseSliced(kMixedEolSse, 7)), "sse.sticky_packet_equiv_7");
        Check(Dump(bulk) == Dump(ParseSliced(kMixedEolSse, 11)), "sse.sticky_packet_equiv_11");
    }
    {
        // 切片恰落在 "\r\n" 之间：\r 随上一行剥离，\n 作行界
        std::vector<SseFrame> frames;
        SseParser p;
        p.Feed("data: a\r", &frames);
        p.Feed("\n\r", &frames);
        p.Feed("\n", &frames);
        Check(frames.size() == 1 && frames[0].data == "a", "sse.split_inside_crlf");
    }

    // ---- data 值细节：冒号后单空格剥离、无空格保留、多余空格保留、空值 ----
    {
        auto frames = ParseSliced("data: one\ndata:two\ndata:  three\ndata:\n\n", 4096);
        Check(frames.size() == 1 && frames[0].data == "one\ntwo\n three\n",
              "sse.data_value_space_rules");
    }
    {
        // 无冒号的裸行：字段名为整行、值为空，非 data/event 则忽略
        Check(ParseSliced("hello\n\n", 4096).empty(), "sse.bare_line_ignored");
        // "data" 字段名无冒号：空 data 值，仍组帧
        auto frames = ParseSliced("data\n\n", 4096);
        Check(frames.size() == 1 && frames[0].data.empty(), "sse.data_field_no_colon_empty_value");
    }
    {
        // 多余的 event 行：后到覆盖
        auto frames = ParseSliced("event: a\nevent: b\ndata: x\n\n", 4096);
        Check(frames.size() == 1 && frames[0].event == "b", "sse.event_last_wins");
    }

    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}
