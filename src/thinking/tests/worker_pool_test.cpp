// M6-b 验收：多 Worker 线程池 + SessionID 亲和 + 跨线程 MPSC。architecture.md §2.1 / §2.2。
// 覆盖：
//  ① 线程模式 Start/Stop（专属线程、runtime 释放、幂等停机）
//  ② 跨线程 post（单生产者 + 多生产者 MPSC：全部在 worker 线程执行、每生产者 FIFO）
//  ③ 亲和路由（同 id 恒定、不同 id 分散；Engine 池按 id 落到同一 worker）
//  ④ 并发会话隔离（多调用线程并发提交；per-context global 互不泄漏；结果正确）
//  ⑤ 延迟销毁（exit 后异步续体在池模式仍存活）
//  ⑥ per-runtime JS class 注册：codemode 工具桥（sink 类 + finalizer）在每个 worker 上都可
//     用且无泄漏（class id/class_array 均 per-runtime，经 RuntimeClassIds 表）
//  ⑦ 干净停机（Debug 下 JS_FreeRuntime 的 gc_obj_list 断言 = 无泄漏硬验收；线程全回收）
#include "harness/worker_pool.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstdio>
#include <future>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "harness/harness.h"

using harness::Engine;
using harness::EngineOptions;
using harness::RunResult;
using harness::RuntimeClassIds;
using harness::Worker;
using harness::WorkerPool;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static bool HasEvent(const RunResult &r, const std::string &type, const std::string &substr) {
    return std::ranges::any_of(r.events, [&](const auto &event) {
        return event.first == type && event.second.contains(substr);
    });
}

static std::string EventPayload(const RunResult &r, const std::string &type) {
    for (const auto &[t, p] : r.events)
        if (t == type) return p;
    return {};
}

// 并发会话脚本：per-context global 写入 + 循环 await + 回读校验（跨会话泄漏会暴露）。
static std::string SessionScript(const std::string &sid) {
    std::string src = "import { sleep, emit } from \"engine:runtime\";\n";
    src += "const me = \"" + sid + "\";\n";
    src += "globalThis.__session_marker = me;\n";
    src += "let sum = 0;\n";
    src += "for (let i = 0; i < 3; i++) { await sleep(1); sum += i; }\n";
    src += "const seen = globalThis.__session_marker;\n";
    src += "emit(\"result\", { sid: me, sum, seen, same: seen === me });\n";
    return src;
}

static void TestThreadMode() {
    WorkerPool pool(4);
    Check(pool.Start(), "thread_mode.start_ok");
    Check(pool.size() == 4, "thread_mode.pool_size_4");

    std::set<std::thread::id> ids;
    bool all_threaded = true;
    for (std::size_t i = 0; i < pool.size(); ++i) {
        all_threaded = all_threaded && pool.At(i).threaded();
        ids.insert(pool.At(i).thread_id());
    }
    Check(all_threaded, "thread_mode.all_workers_threaded");
    Check(ids.size() == pool.size(), "thread_mode.distinct_thread_ids");
    Check(!ids.contains(std::this_thread::get_id()), "thread_mode.caller_not_worker");

    pool.Stop();
    bool cleaned = true;
    for (std::size_t i = 0; i < pool.size(); ++i)
        cleaned = cleaned && !pool.At(i).threaded() && pool.At(i).runtime() == nullptr;
    Check(cleaned, "thread_mode.stop_frees_runtimes");
    pool.Stop();  // 幂等
    Check(true, "thread_mode.stop_idempotent");
}

static void TestCrossThreadPost() {
    WorkerPool pool(2);
    pool.Start();
    Worker &w = pool.At(1);
    const std::thread::id expect = w.thread_id();

    // 单生产者：任务在目标 worker 线程执行。
    {
        std::promise<std::thread::id> p;
        auto f = p.get_future();
        w.post([&p] { p.set_value(std::this_thread::get_id()); });
        const bool ready = f.wait_for(std::chrono::seconds(5)) == std::future_status::ready;
        Check(ready && f.get() == expect, "post.runs_on_target_worker_thread");
    }

    // 多生产者 MPSC：4 个调用线程并发 post 同一 worker，全部在 worker 线程执行且各生产者 FIFO。
    constexpr int kProducers = 4;
    constexpr int kPerProducer = 250;
    std::atomic<int> executed{0};
    std::atomic<int> wrong_thread{0};
    std::vector<int> order[kProducers];  // 仅 worker 线程写入；sentinel 之后主线程读取
    std::mutex done_mu;
    std::condition_variable done_cv;
    int producers_done = 0;
    std::vector<std::thread> producers;
    producers.reserve(kProducers);
    for (auto &pi : order) {
        std::vector<int> *slot = &pi;
        producers.emplace_back([&, slot] {
            for (int j = 0; j < kPerProducer; ++j) {
                w.post([&, slot, j, expect] {
                    if (std::this_thread::get_id() != expect) wrong_thread.fetch_add(1);
                    slot->push_back(j);
                    executed.fetch_add(1);
                });
            }
            // sentinel：该生产者全部任务入队且被执行后才计数（MPSC 队列全局 FIFO）。
            w.post([&] {
                std::scoped_lock lk(done_mu);
                ++producers_done;
                done_cv.notify_all();
            });
        });
    }
    {
        std::unique_lock lk(done_mu);
        const bool done = done_cv.wait_for(lk, std::chrono::seconds(10),
                                           [&] { return producers_done == kProducers; });
        Check(done, "mpsc.all_producers_delivered");
    }
    for (auto &t : producers) t.join();
    Check(executed.load() == kProducers * kPerProducer, "mpsc.all_tasks_executed");
    Check(wrong_thread.load() == 0, "mpsc.all_tasks_on_worker_thread");
    bool fifo = true;
    for (auto &pi : order) {
        if (static_cast<int>(pi.size()) != kPerProducer) fifo = false;
        for (int j = 0; std::cmp_less(j, pi.size()); ++j)
            if (pi[static_cast<std::size_t>(j)] != j) fifo = false;
    }
    Check(fifo, "mpsc.per_producer_fifo");
    pool.Stop();
}

static void TestAffinity() {
    WorkerPool pool(4);
    pool.Start();
    std::set<std::size_t> buckets;
    bool stable = true;
    for (int i = 0; i < 64; ++i) {
        const std::string sid = "sess-" + std::to_string(i);
        const std::size_t idx = pool.IndexFor(sid);
        buckets.insert(idx);
        for (int r = 0; r < 4; ++r) {
            stable = stable && pool.IndexFor(sid) == idx;
            stable = stable && &pool.Route(sid) == &pool.At(idx);
        }
    }
    Check(stable, "affinity.same_id_same_worker");
    Check(buckets.size() == pool.size(), "affinity.ids_spread_across_workers");
    pool.Stop();
}

static void TestConcurrentSessions() {
    Engine engine(EngineOptions{.worker_count = 4, .entry_path = {}});
    Check(engine.pool() != nullptr && engine.pool()->size() == 4, "concurrent.pool_mode");
    Check(engine.worker() == nullptr, "concurrent.no_inline_worker");

    constexpr int kCallers = 8;
    constexpr int kSessionsPerCaller = 6;
    std::atomic<int> failures{0};
    std::vector<std::thread> callers;
    callers.reserve(kCallers);
    for (int ci = 0; ci < kCallers; ++ci) {
        callers.emplace_back([&, ci] {
            for (int si = 0; si < kSessionsPerCaller; ++si) {
                const std::string sid = "s" + std::to_string(ci) + "-" + std::to_string(si);
                RunResult r = engine.EvalModule(SessionScript(sid), "pool_session", {}, sid);
                const bool ok = r.ok && HasEvent(r, "result", "\"sid\":\"" + sid + "\"") &&
                                HasEvent(r, "result", "\"sum\":3") &&
                                HasEvent(r, "result", "\"same\":true");
                if (!ok) failures.fetch_add(1);
            }
        });
    }
    for (auto &t : callers) t.join();
    Check(failures.load() == 0, "concurrent.all_sessions_ok_and_isolated");

    bool no_rejections = true;
    for (std::size_t i = 0; i < engine.pool()->size(); ++i)
        no_rejections = no_rejections && engine.pool()->At(i).unhandled_rejections.load() == 0;
    Check(no_rejections, "concurrent.no_unhandled_rejections");
}

static void TestEngineAffinity() {
    Engine engine(EngineOptions{.worker_count = 4, .entry_path = {}});
    WorkerPool &pool = *engine.pool();

    // 在每个 worker 自己的 loop 线程写入可观察索引（engine:state KV 是 per-worker 的）。
    std::vector<std::future<void>> ready;
    ready.reserve(pool.size());
    for (std::size_t i = 0; i < pool.size(); ++i) {
        auto p = std::make_shared<std::promise<void>>();
        ready.push_back(p->get_future());
        pool.At(i).post([w = &pool.At(i), i, p] {
            w->kv["probe:worker"] = std::to_string(i);
            p->set_value();
        });
    }
    bool probed = true;
    for (auto &f : ready)
        probed = probed && f.wait_for(std::chrono::seconds(5)) == std::future_status::ready;
    Check(probed, "engine_affinity.workers_probed");

    auto worker_of = [&](const std::string &sid) -> std::string {
        RunResult r = engine.EvalModule(
            "import { get } from \"engine:state\";\n"
            "import { emit } from \"engine:runtime\";\n"
            "emit(\"worker\", get(\"probe\", \"worker\"));\n",
            "affinity_probe", {}, sid);
        return r.ok ? EventPayload(r, "worker") : std::string("<error>");
    };

    const std::string a = worker_of("affinity-session");
    const std::string b = worker_of("affinity-session");
    Check(!a.empty() && a == b, "engine_affinity.same_id_same_worker");
    const std::string expected = "\"" + std::to_string(pool.IndexFor("affinity-session")) + "\"";
    Check(a == expected, "engine_affinity.matches_pool_route");

    std::set<std::string> hits;
    for (int i = 0; i < 64; ++i) hits.insert(worker_of("affinity-" + std::to_string(i)));
    Check(hits.size() == pool.size(), "engine_affinity.ids_spread_across_workers");
}

static void TestDeferredDestroy() {
    Engine engine(EngineOptions{.worker_count = 2, .entry_path = {}});
    RunResult r = engine.EvalModule(
        "import { sleep, emit, exit } from \"engine:runtime\";\n"
        "let x = 0;\n"
        "await sleep(1);\n"
        "exit(3);\n"  // DRAINING：pending>0 时不释放 ctx
        "x = 1;\n"
        "await sleep(1);\n"  // 在途 Promise 挡住销毁
        "x = 2;\n"
        "emit(\"after\", x);\n",
        "pool_deferred_destroy", {}, "deferred-session");
    Check(r.ok && r.exit_code == 3, "deferred_destroy.exit_code");
    Check(HasEvent(r, "after", "2"), "deferred_destroy.ctx_survived_exit");
}

// 每个 worker 都跑一次 codemode 工具桥：sink JS 对象（per-runtime class id）+ finalizer 只有在
// 该 runtime 注册了 class_def 时才生效。未按 runtime 注册会静默丢失 finalizer → ToolCallState
// 引用链不释放 → 停机时 JS_FreeRuntime 的 gc_obj_list 断言失败。
static void TestCodemodeBridgeOnEveryWorker() {
    Engine engine(EngineOptions{.worker_count = 4, .entry_path = {}});
    WorkerPool &pool = *engine.pool();
    bool all_ok = true;
    for (std::size_t idx = 0; idx < pool.size(); ++idx) {
        // 找一个哈希到指定 worker 的 session id，显式钉住路由。
        std::string sid;
        for (int n = 0;; ++n) {
            sid = "pin-" + std::to_string(n);
            if (pool.IndexFor(sid) == idx) break;
        }
        RunResult r = engine.EvalModule(
            "import { execute } from \"engine:codemode\";\n"
            "import { emit } from \"engine:runtime\";\n"
            "const r = await execute(\n"
            "  \"const w = await tools.get_weather({city:'Paris'});"
            " text('t=' + JSON.parse(w.output).tempC); return 7;\",\n"
            "  {}, async (name, args) => ({ output: JSON.stringify({ tempC: 21, name }) }));\n"
            "emit(\"result\", { value: r.value, text: r.text, calls: r.totalCalls, err: r.error "
            "});\n",
            "pool_codemode", {}, sid);
        all_ok = all_ok && r.ok && HasEvent(r, "result", "\"value\":\"7\"") &&
                 HasEvent(r, "result", "\"text\":\"t=21\"") &&
                 HasEvent(r, "result", "\"calls\":1") && HasEvent(r, "result", "\"err\":null");
    }
    Check(all_ok, "classes.codemode_bridge_on_every_worker");
}

static void TestInlineDefaultUnchanged() {
    Engine engine;
    Check(engine.worker() != nullptr && engine.pool() == nullptr, "inline.engine_mode");
    RunResult r = engine.EvalModule(
        "import { emit } from \"engine:runtime\";\n"
        "emit(\"result\", 1);\n",
        "inline_probe");
    Check(r.ok && HasEvent(r, "result", "1"), "inline.default_path_ok");
    RunResult r2 = engine.EvalModule(
        "import { emit } from \"engine:runtime\";\n"
        "emit(\"result\", 2);\n",
        "inline_probe", {}, "explicit-id");
    Check(r2.ok && HasEvent(r2, "result", "2"), "inline.explicit_session_id_ok");
}

static void TestCleanShutdown() {
    {
        Engine engine(EngineOptions{.worker_count = 4, .entry_path = {}});
        WorkerPool &pool = *engine.pool();
        Check(WorkerPool::DefaultSize() >= 1 && WorkerPool::DefaultSize() <= 8,
              "shutdown.default_size_bounded");

        // 循环引用 + 大量短命对象：若会话 teardown 泄漏，Debug 的 JS_FreeRuntime 断言会中止。
        RunResult r = engine.EvalModule(
            "import { sleep, emit } from \"engine:runtime\";\n"
            "const a = { self: null }; a.self = a;\n"
            "const arr = [a, a];\n"
            "for (let i = 0; i < 1000; i++) arr.push({ i, s: \"x\" + i });\n"
            "await sleep(2);\n"
            "emit(\"result\", arr.length);\n",
            "shutdown_probe", {}, "shutdown-session");
        Check(r.ok && HasEvent(r, "result", "1002"), "shutdown.session_ok");

        // 每个 worker 在自己的 loop 线程上做内存统计，避免跨线程读 JSRuntime。
        bool bounded = true;
        for (std::size_t i = 0; i < pool.size(); ++i) {
            auto p = std::make_shared<std::promise<JSMemoryUsage>>();
            auto f = p->get_future();
            pool.At(i).post([w = &pool.At(i), p] {
                JSMemoryUsage mu{};
                JS_ComputeMemoryUsage(w->runtime(), &mu);
                p->set_value(mu);
            });
            if (f.wait_for(std::chrono::seconds(5)) != std::future_status::ready) {
                bounded = false;
                continue;
            }
            bounded = bounded && f.get().obj_count < 5000;
        }
        Check(bounded, "shutdown.obj_count_bounded_per_worker");

        const auto t0 = std::chrono::steady_clock::now();
        pool.Stop();
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - t0);
        bool stopped = true;
        for (std::size_t i = 0; i < pool.size(); ++i)
            stopped = stopped && !pool.At(i).threaded() && pool.At(i).runtime() == nullptr;
        Check(stopped, "shutdown.all_workers_stopped_and_freed");
        Check(elapsed < std::chrono::seconds(5), "shutdown.no_runaway_threads");
    }  // Engine 析构（Stop 幂等）后无泄漏/无残留线程，进程正常退出
    Check(true, "shutdown.engine_dtor_clean");
}

int main() {
    TestThreadMode();
    TestCrossThreadPost();
    TestAffinity();
    TestConcurrentSessions();
    TestEngineAffinity();
    TestDeferredDestroy();
    TestCodemodeBridgeOnEveryWorker();
    TestInlineDefaultUnchanged();
    TestCleanShutdown();

    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
