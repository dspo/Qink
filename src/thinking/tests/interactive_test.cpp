// P0a 交互式会话 / EventSink 单测（headless，逐条 PASS/FAIL，退出码非 0 即失败）。
// 覆盖（方案 §3.1 / §3.2 验收面）：
//   ① EventSink：worker 线程同步回调 + events 批式缓冲保留（CLI/测试兼容）
//   ② sink 契约：抛异常不穿越 C 边界；多会话并发 sink（线程池多宿主线程）
//   ③ SessionHandle：PostCommand FIFO 投递 / RequestAbort reason 透传 / 状态查询 /
//      Wait / teardown 竞态（落定后投递丢弃、不复活会话）
#include <atomic>
#include <cstdio>
#include <mutex>
#include <ranges>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <utility>
#include <vector>

#include "harness/harness.h"

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// 线程安全事件收集器（sink 在 worker 线程回调；测试线程消费）。
struct SinkLog {
    std::mutex mu;
    std::vector<std::pair<std::string, std::string>> items;
    std::condition_variable cv;
    void Append(std::string_view type, std::string_view payload) {
        {
            std::scoped_lock lk(mu);
            items.emplace_back(type, payload);
        }
        cv.notify_all();
    }
    size_t CountOf(std::string_view type) {
        std::scoped_lock lk(mu);
        size_t n = 0;
        for (const auto &[t, _] : items)
            if (t == type) ++n;
        return n;
    }
    std::string LastPayloadOf(std::string_view type) {
        std::scoped_lock lk(mu);
        for (auto &item : std::views::reverse(items))
            if (item.first == type) return item.second;
        return {};
    }
    // 等待某类型事件数达到 n（带超时，避免卡死测试）。
    bool WaitFor(std::string_view type, size_t n, std::chrono::milliseconds timeout) {
        std::unique_lock lk(mu);
        return cv.wait_for(lk, timeout, [&] {
            size_t c = 0;
            for (const auto &[t, _] : items)
                if (t == type) ++c;
            return c >= n;
        });
    }
};

// 交互式测试入口：登记 onCommand（宿主命令通道），常活到 close/abort。
// - user_message：空闲态开新 turn（emit turn_start/turn_end，证明空闲→turn 语义）
// - 其余命令按序登记（digest 回执：FIFO 顺序断言）
// - abort：emit aborted{reason}（分类透传）后收尾；close：emit session_close 后收尾
static const char *kInteractiveEntry = R"JS(
import { onCommand } from "engine:host";
import { emit } from "engine:runtime";
const seen = [];
let turn = 0;
let closeResolve;
const closed = new Promise((res) => { closeResolve = res; });
onCommand((json) => {
  const cmd = JSON.parse(json);
  const detail = cmd.text !== undefined ? cmd.text : (cmd.reason !== undefined ? cmd.reason : "");
  seen.push(cmd.cmd + ":" + detail);
  if (cmd.cmd === "user_message" && turn === 0) {
    turn = 1;
    emit("turn_start", { text: cmd.text });
    emit("turn_end", { text: cmd.text });
  }
  if (cmd.cmd === "abort") {
    emit("aborted", { reason: cmd.reason ?? "unspecified" });
    closeResolve();
  }
  if (cmd.cmd === "close") {
    emit("digest", seen.join("|"));
    emit("session_close", {});
    closeResolve();
  }
});
await closed;
)JS";

// 批式事件入口：emit 3 条（验证缓冲保留 + sink 同步送达）
static const char *kEmitEntry = R"JS(
import { emit } from "engine:runtime";
emit("alpha", {"n": 1});
emit("beta", {"n": 2});
emit("alpha", {"n": 3});
)JS";

int main() {
    using harness::Engine;
    using harness::EventSink;
    using harness::RunResult;
    using harness::SessionHandle;
    using harness::SessionState;

    // ① sink + 批式缓冲兼容：sink 依序送达，RunResult.events 全量保留
    {
        SinkLog log;
        Engine e;
        RunResult r = e.EvalModule(
            kEmitEntry, "sink_basic", {}, {},
            {[&](std::string_view t, std::string_view p) { log.Append(t, p); }, {}, {}});
        Check(r.ok, "sink_basic.ok");
        Check(log.CountOf("alpha") == 2 && log.CountOf("beta") == 1,
              "sink_basic.delivered_in_order");
        bool ordered = false;
        {
            std::scoped_lock lk(log.mu);
            ordered = log.items.size() == 3 && log.items[0].first == "alpha" &&
                      log.items[1].first == "beta" && log.items[2].first == "alpha";
        }
        Check(ordered, "sink_basic.order_preserved");
        Check(r.events.size() == 3, "sink_basic.batch_buffer_kept");
    }

    // ① 无 sink：批式路径行为不变（缺省 SessionOptions）
    {
        Engine e;
        RunResult r = e.EvalModule(kEmitEntry, "sink_default");
        Check(r.ok && r.events.size() == 3, "sink_default.batch_only");
    }

    // ② 契约②：sink 抛异常不得穿越 C 边界（会话照常完成、缓冲完整）
    {
        Engine e;
        RunResult r = e.EvalModule(kEmitEntry, "sink_throw", {}, {},
                                   {[](std::string_view, std::string_view) {
                                        throw std::runtime_error("sink must not throw");
                                    },
                                    {},
                                    {}});
        Check(r.ok, "sink_throw.swallowed");
        Check(r.events.size() == 3, "sink_throw.buffer_kept");
    }

    // ② 多会话并发 sink（线程池 + 多宿主线程同时 Run*）：逐会话计数一致、总量一致
    {
        Engine e{harness::EngineOptions{.worker_count = 2, .entry_path = {}}};
        constexpr int kThreads = 4, kPerThread = 6;
        std::atomic<int> total{0};
        std::atomic<int> ok_sessions{0};
        {
            std::vector<std::thread> ts;
            ts.reserve(kThreads);
            for (int i = 0; i < kThreads; ++i) {
                ts.emplace_back([&] {
                    for (int j = 0; j < kPerThread; ++j) {
                        SinkLog log;
                        RunResult r = e.EvalModule(
                            kEmitEntry, "sink_mt", {}, {},
                            {[&](std::string_view t, std::string_view) { log.Append(t, {}); },
                             {},
                             {}});
                        if (r.ok && r.events.size() == 3 && log.CountOf("alpha") == 2) {
                            ++ok_sessions;
                            total.fetch_add(3);
                        }
                    }
                });
            }
            for (auto &t : ts) t.join();
        }
        Check(ok_sessions == kThreads * kPerThread, "sink_mt.all_sessions_ok");
        Check(total.load() == kThreads * kPerThread * 3, "sink_mt.event_totals_match");
    }

    // ③ SessionHandle：StartSession 即命令可投递；PostCommand FIFO；RequestAbort 透传
    {
        SinkLog log;
        Engine e;
        SessionHandle *h = e.StartSession(
            kInteractiveEntry, "interactive", {},
            {[&](std::string_view t, std::string_view p) { log.Append(t, p); }, {}, {}});
        Check(h != nullptr, "interactive.start_session");
        if (h != nullptr) {
            Check(h->id().starts_with("session-"), "interactive.id_prefix");
            Check(h->state() == SessionState::ACTIVE, "interactive.state_active");
            Check(!h->entry_settled(), "interactive.entry_alive");
            // 空闲态 user_message → 开新 turn（turn_start 经 sink 实时到达）
            Check(h->PostCommand(R"({"cmd":"user_message","text":"hello"})"),
                  "interactive.post_accepted");
            Check(log.WaitFor("turn_start", 1, std::chrono::seconds(5)),
                  "interactive.turn_start_via_sink");
            Check(log.WaitFor("turn_end", 1, std::chrono::seconds(5)),
                  "interactive.turn_end_via_sink");
            // 命令 FIFO：混合 steer/follow_up/abort 后 close 收尾，digest 回执断言顺序
            for (int i = 0; i < 20; ++i) {
                const char *cmd = (i % 2 == 0) ? "steer" : "follow_up";
                h->PostCommand(std::string(R"({"cmd":")") + cmd + R"(","text":"c)" +
                               std::to_string(i) + R"("})");
            }
            Check(h->RequestAbort("user_cancel"), "interactive.request_abort");
            Check(log.WaitFor("aborted", 1, std::chrono::seconds(5)), "interactive.aborted_event");
            Check(log.LastPayloadOf("aborted").contains("user_cancel"),
                  "interactive.abort_reason_passthrough");
            Check(h->Wait(std::chrono::seconds(5)), "interactive.entry_settled_on_abort");
            Check(h->entry_settled(), "interactive.settled_flag");
            // teardown 竞态：落定后投递一律丢弃（不得复活/崩溃）
            Check(h->PostCommand(R"({"cmd":"user_message","text":"late"})"),
                  "interactive.post_after_settle_accepted");
            h->PostCommand(R"({"cmd":"close"})");  // 收尾回执（digest 已 abort 结束则忽略）
        }
    }  // Engine 析构：句柄停机回收（join + 释放 ctx），无泄漏无崩溃

    // ③ close 语义：close 命令收尾 → Wait 返回 → digest FIFO 顺序断言
    {
        SinkLog log;
        Engine e;
        SessionHandle *h = e.StartSession(
            kInteractiveEntry, "interactive2", {},
            {[&](std::string_view t, std::string_view p) { log.Append(t, p); }, {}, {}});
        Check(h != nullptr, "close.start_session");
        if (h != nullptr) {
            std::string digest_expect;
            for (int i = 0; i < 50; ++i) {
                const char *cmd = (i % 3 == 0) ? "steer" : (i % 3 == 1 ? "follow_up" : "abort");
                std::string detail =
                    (cmd[0] == 'a') ? std::to_string(i) : ("c" + std::to_string(i));
                std::string message = R"({"cmd":")";
                message += cmd;
                message += R"(","text":")";
                message += detail;
                message += R"(","reason":")";
                message += detail;
                message += R"("})";
                h->PostCommand(std::move(message));
                if (!digest_expect.empty()) digest_expect += "|";
                digest_expect += std::string(cmd) + ":" + detail;
            }
            h->PostCommand(R"({"cmd":"close"})");
            Check(h->Wait(std::chrono::seconds(5)), "close.wait_returns");
            Check(log.WaitFor("digest", 1, std::chrono::seconds(5)), "close.digest_emitted");
            Check(log.LastPayloadOf("digest").contains(digest_expect), "close.command_fifo_order");
            Check(log.CountOf("session_close") == 1, "close.session_close_once");
            Check(log.LastPayloadOf("digest").contains("abort:"), "close.abort_details_recorded");
        }
    }

    // ③ 入口求值失败：句柄返回但入口立即落定（错误可见，Wait 返回）
    {
        Engine e;
        SessionHandle *h = e.StartSession("import { missing } from \"./nope.js\";", "broken");
        Check(h != nullptr, "broken.start_session");
        if (h != nullptr) Check(h->Wait(std::chrono::seconds(5)), "broken.settles");
    }

    // ③ 未注册 onCommand 的交互会话：命令静默丢弃（不崩溃、可正常 close 收尾）
    {
        Engine e;
        SessionHandle *h = e.StartSession(R"JS(
            import { sleep } from "engine:runtime";
            await sleep(10);
        )JS",
                                          "nohost");
        Check(h != nullptr, "nohost.start_session");
        if (h != nullptr) {
            h->PostCommand(R"({"cmd":"steer","text":"lost"})");  // 无处理器：丢弃
            h->PostCommand(R"({"cmd":"close"})");
            Check(h->Wait(std::chrono::seconds(5)), "nohost.settles");
        }
    }

    // ③ 多会话并发 + 并发投递：全部命令到达（MPSC 不丢）、会话互不串扰
    {
        Engine e;
        constexpr int kSessions = 3, kCommands = 30;
        std::atomic<int> digests{0};
        SinkLog per_session[kSessions];
        std::vector<SessionHandle *> hs;
        for (std::size_t i = 0; i < static_cast<std::size_t>(kSessions); ++i) {
            SessionHandle *h = e.StartSession(
                kInteractiveEntry, "multi" + std::to_string(i), {},
                {[&, i](std::string_view t, std::string_view p) { per_session[i].Append(t, p); },
                 {},
                 {}});
            Check(h != nullptr, "multi.start_session");
            hs.push_back(h);
        }
        {
            std::vector<std::thread> ts;
            ts.reserve(static_cast<std::size_t>(kSessions));
            for (std::size_t i = 0; i < static_cast<std::size_t>(kSessions); ++i) {
                ts.emplace_back([&, i] {
                    for (int j = 0; j < kCommands; ++j) {
                        hs[i]->PostCommand(std::string(R"({"cmd":"steer","text":"s)") +
                                           std::to_string(j) + R"("})");
                    }
                    hs[i]->PostCommand(R"({"cmd":"close"})");
                });
            }
            for (auto &t : ts) t.join();
        }
        for (std::size_t i = 0; i < static_cast<std::size_t>(kSessions); ++i) {
            if (hs[i] != nullptr) {
                Check(hs[i]->Wait(std::chrono::seconds(10)), "multi.session_settled");
                Check(per_session[i].WaitFor("digest", 1, std::chrono::seconds(5)),
                      "multi.digest_received");
                ++digests;
            }
        }
        Check(digests.load() == kSessions, "multi.all_digests");
    }

    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
