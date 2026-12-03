// ThinkingChannel headless 回归（P0b-2，方案 §7 合帧/背压 + §6 快照行序）。
// 纯控制台进程、零依赖（ThinkingChannel.h 为 Qt 无关核心）。逐条 PASS/FAIL，
// 退出码非 0 即失败。验证：./build/thinking_channel_test；也注册进 ctest
//（ctest -R thinking_channel）。
#include "ThinkingChannel.h"

#include <atomic>
#include <cstdio>
#include <string>
#include <thread>
#include <utility>
#include <vector>

using steer::thinking::FrameBuffer;
using steer::thinking::kEventQueueCap;
using steer::thinking::LinkEvent;
using steer::thinking::SnapshotEntry;
using steer::thinking::SnapshotEntriesOf;

static int g_fail = 0;
static void Check(bool cond, const char* name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static LinkEvent Delta(std::string text) {
    return LinkEvent{"message_update", std::move(text), "{\"delta\":\"x\"}"};
}
static LinkEvent Reason(std::string text) {
    return LinkEvent{"reasoning_update", std::move(text), "{}"};
}
static LinkEvent State(std::string type) {
    return LinkEvent{std::move(type), "", "{}"};
}

int main() {
    // ① 合帧：连续同类型 delta 合并为单事件，payload 重造含合并文本
    {
        FrameBuffer fb;
        fb.Push("message_update", "He", "{\"delta\":\"He\"}");
        fb.Push("message_update", "llo", "{\"delta\":\"llo\"}");
        fb.Push("agent_end", "", "{}");
        auto out = fb.DrainCoalesced();
        bool ok = out.size() == 2 && out[0].type == "message_update" &&
                  out[0].text == "Hello" && out[0].payload.find("Hello") != std::string::npos &&
                  out[1].type == "agent_end";
        Check(ok, "coalesce.consecutive_deltas_merge");
        Check(fb.empty(), "coalesce.buffer_drained");
    }
    // ② 合帧：异类型断段（text 与 reasoning 各自成帧，不互相吞）
    {
        FrameBuffer fb;
        fb.Push("message_update", "a", "{}");
        fb.Push("reasoning_update", "r1", "{}");
        fb.Push("reasoning_update", "r2", "{}");
        fb.Push("message_update", "b", "{}");
        auto out = fb.DrainCoalesced();
        bool ok = out.size() == 3 && out[0].type == "message_update" && out[0].text == "a" &&
                  out[1].type == "reasoning_update" && out[1].text == "r1r2" &&
                  out[2].type == "message_update" && out[2].text == "b";
        Check(ok, "coalesce.type_breaks_segment");
    }
    // ③ 合帧：JSON 转义（引号/换行/控制字符重造的 payload 仍为合法 JSON 字符串）
    {
        FrameBuffer fb;
        fb.Push("message_update", "He said \"hi\"\n\ttab", "{}");
        auto out = fb.DrainCoalesced();
        const std::string& p = out.empty() ? std::string() : out[0].payload;
        Check(p.find("\\\"hi\\\"") != std::string::npos && p.find("\\n\\t") != std::string::npos,
              "coalesce.json_escape");
    }
    // ④ 背压：溢出丢 delta 保状态事件 + 计数
    {
        FrameBuffer fb;
        for (std::size_t i = 0; i < kEventQueueCap + 50; ++i)
            fb.Push("message_update", "d", "{}");
        fb.Push("message_end", "", "{}");  // 状态事件在帽下照常入队
        auto out = fb.DrainCoalesced();
        Check(out.size() <= kEventQueueCap, "backpressure.cap_held");
        Check(fb.dropped() >= 50, "backpressure.dropped_counted");
        bool state_kept = false;
        for (const auto& e : out)
            if (e.type == "message_end") state_kept = true;
        Check(state_kept, "backpressure.state_event_kept");
    }
    // ⑤ 背压：全状态事件（无 delta 可丢）→ 丢最旧硬保帽
    {
        FrameBuffer fb;
        for (std::size_t i = 0; i < kEventQueueCap + 3; ++i)
            fb.Push("turn_start", "", "{}");
        auto out = fb.DrainCoalesced();
        Check(out.size() == kEventQueueCap, "backpressure.hard_cap_drops_oldest");
        Check(fb.dropped() == 3, "backpressure.hard_cap_counted");
        Check(out.front().type == "turn_start" && out.back().type == "turn_start", "backpressure.order_kept");
    }
    // ⑥ 并发：双线程 Push（sink 多 worker 并发），总量守恒（帽内零丢）
    {
        FrameBuffer fb;
        constexpr int kThreads = 2, kPer = 100;
        {
            std::vector<std::thread> ts;
            for (int t = 0; t < kThreads; ++t)
                ts.emplace_back([&fb] {
                    for (int i = 0; i < kPer; ++i)
                        fb.Push("message_update", "x", "{}");
                });
            for (auto& t : ts) t.join();
        }
        auto out = fb.DrainCoalesced();
        std::size_t text = 0;
        for (const auto& e : out) text += e.text.size();
        Check(text == static_cast<std::size_t>(kThreads * kPer) && fb.dropped() == 0,
              "mpsc.total_conserved");
    }
    // ⑦ snapshot：行序确定、空行剔除、rowSeq 连续、\r 容错
    {
        const std::string jsonl = "{\"type\":\"session\",\"id\":\"s1\"}\n"
                                  "\n"
                                  "{\"type\":\"message\",\"id\":\"m1\"}\r\n"
                                  "{\"type\":\"message\",\"id\":\"m2\"}\n"
                                  "\n";
        auto out = SnapshotEntriesOf(jsonl);
        bool ok = out.size() == 3 && out[0].row_seq == 0 && out[1].row_seq == 1 &&
                  out[2].row_seq == 2 && out[0].line.find("s1") != std::string::npos &&
                  out[1].line.find("m1") != std::string::npos &&
                  out[1].line.find('\r') == std::string::npos;
        Check(ok, "snapshot.rows_deterministic");
    }
    // ⑧ snapshot：空输入与无尾换行
    {
        Check(SnapshotEntriesOf("").empty(), "snapshot.empty_input");
        auto out = SnapshotEntriesOf("{\"a\":1}");
        Check(out.size() == 1 && out[0].row_seq == 0, "snapshot.no_trailing_newline");
    }

    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
