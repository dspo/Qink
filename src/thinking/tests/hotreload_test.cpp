// M6-c 验收：双缓冲热更新 + Worker 回收（fresh runtime / 空模块缓存）。architecture.md §7.2 / §7.4。
// 覆盖：
//  ① Worker 回收：drain → Stop（释放 runtime）→ 重建 runtime/loop → Start；代际递增、
//     新 runtime 重新构造（进程级计数）、模块级状态随旧 runtime 清空、新会话可继续工作
//  ② 回收期间路由重平衡：drain 中的 Worker 不再接收新会话，哈希到它的会话顺延到其他 Worker；
//     回收完成后亲和恢复
//  ③ 双缓冲热更新：旧会话在旧代码（v1）上 drain 完成，新会话在新 runtime 上看到 v2；
//     入口路径与代码代际原子切换（同一依赖模块路径内容更新也能生效 = 模块缓存清空）
//  ④ drain 超时：在途 stalled 会话（长 sleep）在超时点被强制取消，结果标记 cancelled，
//     随后 Worker 完成回收、新代码立即可用
//  ⑤ 重复稳定性（回收 5x / 热更新 5x）
//  ⑥ 内联默认路径不受影响；内联模式热更新可用
//  ⑦ 干净停机：Debug 下 JS_FreeRuntime 的 gc_obj_list 断言 = 无泄漏硬验收
#include <unistd.h>

#include <algorithm>
#include <chrono>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <future>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>

#include "harness/harness.h"
#include "harness/worker_pool.h"

namespace fs = std::filesystem;
using harness::Engine;
using harness::EngineOptions;
using harness::RunResult;
using harness::RuntimeClassIds;
using harness::Worker;
using harness::WorkerPool;

static int g_fail = 0;
static fs::path g_dir;

static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static bool WriteFile(const fs::path &path, std::string_view text) {
    std::ofstream f(path, std::ios::binary | std::ios::trunc);
    f.write(text.data(), static_cast<std::streamsize>(text.size()));
    return static_cast<bool>(f);
}

static bool WaitForFile(const fs::path &path, std::chrono::milliseconds timeout) {
    const auto deadline = std::chrono::steady_clock::now() + timeout;
    while (std::chrono::steady_clock::now() < deadline) {
        std::error_code ec;
        if (fs::exists(path, ec)) return true;
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    std::error_code ec;
    return fs::exists(path, ec);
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

// JS 字符串字面量（fixture 路径只含 ASCII；仍转义 \ 与 " 以防临时目录特殊字符）。
static std::string JsStr(const std::string &s) {
    std::string out = "\"";
    for (const char c : s) {
        if (c == '\\' || c == '"') out.push_back('\\');
        out.push_back(c);
    }
    out.push_back('"');
    return out;
}

// 找一个哈希到指定 Worker 的 session id（钉住亲和路由）。
static std::string PinTo(const WorkerPool &pool, std::size_t index, const std::string &prefix) {
    for (int n = 0;; ++n) {
        std::string sid = prefix + "-" + std::to_string(n);
        if (pool.IndexFor(sid) == index) return sid;
    }
}

// ---- ① Worker 回收：fresh runtime + 模块级状态重置 ----
static void TestWorkerRecycle() {
    Engine engine(EngineOptions{.worker_count = 2, .entry_path = {}});
    WorkerPool &pool = *engine.pool();
    constexpr std::size_t kIdx = 0;
    const std::string sid = PinTo(pool, kIdx, "recycle-pin");

    const fs::path counter = g_dir / "recycle_counter.js";
    const fs::path entry = g_dir / "recycle_entry.js";
    Check(WriteFile(counter, "let count = 0;\nexport function bump() { return ++count; }\n"),
          "recycle.fixture_counter");
    Check(WriteFile(entry,
                    "import { emit } from \"engine:runtime\";\n"
                    "import { bump } from \"./recycle_counter.js\";\n"
                    "const first = bump();\n"
                    "const second = bump();\n"
                    "emit(\"count\", { first, second });\n"),
          "recycle.fixture_entry");

    // 模块级 counter：fresh runtime 上 first=1/second=2；若旧 runtime 的模块实例残留，
    // 同一 Worker 的新会话会看到 first=3/second=4（模块注册表只增不减）。
    const auto run = [&] { return engine.RunFile(entry.string(), {}, sid); };
    const RunResult r1 = run();
    Check(r1.ok && HasEvent(r1, "count", "\"first\":1") && HasEvent(r1, "count", "\"second\":2"),
          "recycle.before_module_state_fresh");

    Worker &w = pool.At(kIdx);
    const std::uint64_t generation = w.generation();
    const std::uint64_t runtimes_before = Worker::runtime_creation_count();
    const int forced_before = w.forced_cancels();
    Check(w.inflight_sessions() == 0, "recycle.idle_before_recycle");

    const bool recycled = pool.RecycleWorker(kIdx, std::chrono::seconds(5), generation + 1);
    Check(recycled, "recycle.recycle_ok");
    Check(w.generation() == generation + 1, "recycle.generation_bumped");
    Check(Worker::runtime_creation_count() == runtimes_before + 1, "recycle.runtime_reconstructed");
    Check(w.runtime() != nullptr && w.threaded(), "recycle.worker_restarted");
    Check(w.inflight_sessions() == 0, "recycle.idle_after_recycle");
    Check(w.forced_cancels() == forced_before, "recycle.no_forced_cancel_when_drained");
    Check(&pool.Route(sid) == &w, "recycle.affinity_restored");

    // 模块级 counter 归零是 fresh runtime 的可观察结果（旧 runtime 的模块注册表已随
    // JS_FreeRuntime 释放；新会话重新实例化模块）。
    const RunResult r2 = run();
    Check(r2.ok && HasEvent(r2, "count", "\"first\":1") && HasEvent(r2, "count", "\"second\":2"),
          "recycle.module_cache_cleared");
    pool.Stop();
}

// ---- ② 回收期间路由重平衡 ----
static void TestRecycleRoutingRebalance() {
    Engine engine(EngineOptions{.worker_count = 2, .entry_path = {}});
    WorkerPool &pool = *engine.pool();

    // 每个 Worker 在自己的 loop 线程写入可观察索引（engine:state KV 是 per-worker 的）。
    for (std::size_t i = 0; i < pool.size(); ++i) {
        auto p = std::make_shared<std::promise<void>>();
        auto f = p->get_future();
        pool.At(i).post([w = &pool.At(i), i, p] {
            w->kv["probe:index"] = std::to_string(i);
            p->set_value();
        });
        f.wait_for(std::chrono::seconds(5));
    }

    const std::string sid0 = PinTo(pool, 0, "drain-pin");
    std::future<RunResult> slow = std::async(std::launch::async, [&] {
        return engine.EvalModule(
            "import { sleep, emit } from \"engine:runtime\";\n"
            "await sleep(1000);\n"
            "emit(\"slow\", 1);\n",
            "drain_slow", {}, sid0);
    });
    bool admitted = false;
    for (int i = 0; i < 3000 && !admitted; ++i) {
        admitted = pool.At(0).inflight_sessions() > 0;
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    Check(admitted, "drain.slow_session_admitted");

    const std::uint64_t generation = pool.At(0).generation();
    auto recycling = std::async(std::launch::async, [&] {
        return pool.RecycleWorker(0, std::chrono::seconds(5), generation + 1);
    });
    bool draining = false;
    for (int i = 0; i < 3000 && !draining; ++i) {
        draining = !pool.At(0).accepting_sessions();
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    Check(draining, "drain.worker_marked_draining");

    const std::string probe_src =
        "import { get } from \"engine:state\";\n"
        "import { emit } from \"engine:runtime\";\n"
        "emit(\"worker\", get(\"probe\", \"index\"));\n";
    // 与 slow 会话同一哈希桶（worker0），drain 期间必须顺延到 worker1。
    const RunResult probe = engine.EvalModule(probe_src, "drain_probe", {}, sid0);
    Check(probe.ok && EventPayload(probe, "worker") == "\"1\"", "drain.new_session_rebalanced");
    Check(recycling.get(), "drain.recycle_ok");
    const RunResult slow_result = slow.get();
    Check(slow_result.ok && HasEvent(slow_result, "slow", "1"),
          "drain.slow_session_completed_naturally");

    // 回收完成后亲和恢复：同 sid 回到 worker0。
    const RunResult back = engine.EvalModule(probe_src, "drain_probe", {}, sid0);
    Check(back.ok && EventPayload(back, "worker") == "\"0\"", "drain.affinity_restored");
}

// ---- ③ 双缓冲热更新：旧会话 v1 drain，新会话 v2 ----
static void TestHotReloadVersionIsolation() {
    Engine engine(EngineOptions{.worker_count = 1,
                                .entry_path = {}});  // 单 Worker：旧 runtime 模块缓存必须清空
    WorkerPool &pool = *engine.pool();

    const fs::path version = g_dir / "iso_version.js";
    const fs::path entry_v1 = g_dir / "iso_entry_v1.js";
    const fs::path entry_v2 = g_dir / "iso_entry_v2.js";
    const fs::path started_v1 = g_dir / "iso_started_v1";
    const fs::path started_v2 = g_dir / "iso_started_v2";
    Check(WriteFile(version, "export const VERSION = 1;\n"), "hotreload.fixture_version1");
    Check(WriteFile(entry_v1,
                    "import { write_file } from \"engine:fs\";\n"
                    "import { emit, sleep } from \"engine:runtime\";\n"
                    "import { VERSION } from \"./iso_version.js\";\n"
                    "write_file(" +
                        JsStr(started_v1.string()) +
                        ", \"1\");\n"
                        "await sleep(300);\n"
                        "emit(\"version\", { v: VERSION });\n"),
          "hotreload.fixture_entry_v1");
    Check(WriteFile(entry_v2,
                    "import { write_file } from \"engine:fs\";\n"
                    "import { emit } from \"engine:runtime\";\n"
                    "import { VERSION } from \"./iso_version.js\";\n"
                    "write_file(" +
                        JsStr(started_v2.string()) +
                        ", \"2\");\n"
                        "emit(\"version\", { v: VERSION });\n"),
          "hotreload.fixture_entry_v2");
    engine.SetEntryPath(entry_v1.string());
    Check(engine.entry_path() == entry_v1.string(), "hotreload.entry_configured");

    auto old_session = std::async(std::launch::async, [&] { return engine.RunEntry({}, "iso-a"); });
    Check(WaitForFile(started_v1, std::chrono::seconds(3)), "hotreload.v1_session_started");

    // 部署新版本：同名依赖模块内容更新 + 新入口路径（旧会话已持有 v1 模块实例）。
    Check(WriteFile(version, "export const VERSION = 2;\n"), "hotreload.fixture_version2");
    const std::uint64_t generation_before = engine.code_generation();
    const std::uint64_t runtimes_before = Worker::runtime_creation_count();
    Check(engine.HotReload(entry_v2.string(), std::chrono::seconds(5)), "hotreload.reload_ok");
    Check(engine.code_generation() == generation_before + 1, "hotreload.generation_bumped");
    Check(engine.entry_path() == entry_v2.string(), "hotreload.entry_swapped");
    Check(Worker::runtime_creation_count() > runtimes_before, "hotreload.runtime_reconstructed");
    Check(pool.At(0).generation() == engine.code_generation(),
          "hotreload.worker_generation_synced");

    const RunResult old_result = old_session.get();
    Check(old_result.ok && HasEvent(old_result, "version", "\"v\":1") &&
              !HasEvent(old_result, "version", "\"v\":2"),
          "hotreload.old_session_drained_on_v1");

    const RunResult new_result = engine.RunEntry({}, "iso-b");
    Check(new_result.ok && HasEvent(new_result, "version", "\"v\":2") &&
              !HasEvent(new_result, "version", "\"v\":1"),
          "hotreload.new_session_sees_v2");
}

// ---- ④ drain 超时：stalled 会话强制取消 ----
static void TestHotReloadDrainTimeout() {
    Engine engine(EngineOptions{.worker_count = 1, .entry_path = {}});
    WorkerPool &pool = *engine.pool();

    const fs::path version = g_dir / "timeout_version.js";
    const fs::path entry_slow = g_dir / "timeout_entry_slow.js";
    const fs::path entry_fast = g_dir / "timeout_entry_fast.js";
    const fs::path started = g_dir / "timeout_started";
    Check(WriteFile(version, "export const VERSION = 1;\n"), "timeout.fixture_version1");
    Check(WriteFile(entry_slow,
                    "import { write_file } from \"engine:fs\";\n"
                    "import { emit, sleep } from \"engine:runtime\";\n"
                    "import { VERSION } from \"./timeout_version.js\";\n"
                    "write_file(" +
                        JsStr(started.string()) +
                        ", \"1\");\n"
                        "await sleep(60000);\n"  // stalled：远超 drain 超时
                        "emit(\"version\", { v: VERSION });\n"),
          "timeout.fixture_slow");
    Check(WriteFile(entry_fast,
                    "import { emit } from \"engine:runtime\";\n"
                    "import { VERSION } from \"./timeout_version.js\";\n"
                    "emit(\"version\", { v: VERSION });\n"),
          "timeout.fixture_fast");
    engine.SetEntryPath(entry_slow.string());

    auto stalled = std::async(std::launch::async, [&] { return engine.RunEntry({}, "timeout-a"); });
    Check(WaitForFile(started, std::chrono::seconds(3)), "timeout.stalled_session_started");

    Check(WriteFile(version, "export const VERSION = 2;\n"), "timeout.fixture_version2");
    const int forced_before = pool.At(0).forced_cancels();
    const auto t0 = std::chrono::steady_clock::now();
    const bool reloaded = engine.HotReload(entry_fast.string(), std::chrono::milliseconds(150));
    const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::steady_clock::now() - t0);
    Check(reloaded, "timeout.reload_ok");
    Check(elapsed < std::chrono::seconds(3), "timeout.bounded_by_drain_timeout");

    const RunResult stalled_result = stalled.get();
    Check(stalled_result.cancelled, "timeout.session_marked_cancelled");
    Check(!stalled_result.ok, "timeout.session_not_ok");
    Check(stalled_result.error.contains("cancel"), "timeout.error_mentions_cancel");
    Check(pool.At(0).forced_cancels() > forced_before, "timeout.forced_cancel_counted");
    Check(!HasEvent(stalled_result, "version", "\"v\""), "timeout.stalled_no_completion_event");

    const RunResult fresh = engine.RunEntry({}, "timeout-b");
    Check(fresh.ok && HasEvent(fresh, "version", "\"v\":2"),
          "timeout.fresh_code_after_force_recycle");
}

// ---- ⑤ 重复稳定性：回收 5x + 热更新 5x ----
static void TestRepeatStability() {
    {
        Engine engine(EngineOptions{.worker_count = 2, .entry_path = {}});
        WorkerPool &pool = *engine.pool();
        const std::string sid = PinTo(pool, 0, "repeat-pin");
        const fs::path counter = g_dir / "repeat_counter.js";
        const fs::path entry = g_dir / "repeat_entry.js";
        Check(WriteFile(counter, "let count = 0;\nexport function bump() { return ++count; }\n"),
              "repeat.fixture_counter");
        Check(WriteFile(entry,
                        "import { emit } from \"engine:runtime\";\n"
                        "import { bump } from \"./repeat_counter.js\";\n"
                        "const first = bump();\n"
                        "const second = bump();\n"
                        "emit(\"count\", { first, second });\n"),
              "repeat.fixture_entry");
        bool ok = true;
        for (int i = 1; i <= 5; ++i) {
            const RunResult r = engine.RunFile(entry.string(), {}, sid);
            ok = ok && r.ok && HasEvent(r, "count", "\"first\":1") &&
                 HasEvent(r, "count", "\"second\":2");
            const std::uint64_t gen = pool.At(0).generation();
            ok = ok && pool.RecycleWorker(0, std::chrono::seconds(5), gen + 1);
            ok = ok && pool.At(0).generation() == gen + 1 && pool.At(0).runtime() != nullptr &&
                 pool.At(0).threaded() && pool.At(0).inflight_sessions() == 0;
        }
        Check(ok, "repeat.recycle_5x");
    }
    {
        Engine engine(EngineOptions{.worker_count = 1, .entry_path = {}});
        const fs::path version = g_dir / "repeat_version.js";
        const fs::path entry = g_dir / "repeat_hot_entry.js";
        Check(WriteFile(entry,
                        "import { emit } from \"engine:runtime\";\n"
                        "import { VERSION } from \"./repeat_version.js\";\n"
                        "emit(\"version\", VERSION);\n"),
              "repeat.fixture_hot_entry");
        Check(WriteFile(version, "export const VERSION = 1;\n"), "repeat.fixture_hot_v1");
        engine.SetEntryPath(entry.string());
        bool ok = true;
        for (int i = 1; i <= 5; ++i) {
            if (i > 1) {
                WriteFile(version, "export const VERSION = " + std::to_string(i) + ";\n");
                ok = engine.HotReload(entry.string(), std::chrono::seconds(5)) && ok;
            }
            const RunResult r = engine.RunEntry({}, "repeat-hot-" + std::to_string(i));
            ok = ok && r.ok && HasEvent(r, "version", std::to_string(i));
        }
        Check(ok, "repeat.hot_reload_5x");
    }
}

// ---- ⑥ 内联默认路径不变 + 内联热更新 ----
static void TestInlineHotReload() {
    Engine engine;
    Check(engine.worker() != nullptr && engine.pool() == nullptr, "inline.default_mode");
    const RunResult base = engine.EvalModule(
        "import { emit } from \"engine:runtime\";\n"
        "emit(\"v\", 0);\n",
        "inline_base");
    Check(base.ok && HasEvent(base, "v", "0"), "inline.default_eval_ok");

    const fs::path version = g_dir / "inline_version.js";
    const fs::path entry = g_dir / "inline_entry.js";
    Check(WriteFile(version, "export const VERSION = 1;\n"), "inline.fixture_v1");
    Check(WriteFile(entry,
                    "import { emit } from \"engine:runtime\";\n"
                    "import { VERSION } from \"./inline_version.js\";\n"
                    "emit(\"version\", VERSION);\n"),
          "inline.fixture_entry");
    engine.SetEntryPath(entry.string());
    const RunResult v1 = engine.RunEntry({}, "inline-v1");
    Check(v1.ok && HasEvent(v1, "version", "1"), "inline.v1_ok");
    Check(WriteFile(version, "export const VERSION = 2;\n"), "inline.fixture_v2");
    Check(engine.HotReload(entry.string(), std::chrono::seconds(5)), "inline.reload_ok");
    Check(engine.worker()->runtime() != nullptr && !engine.worker()->threaded(),
          "inline.worker_rebuilt_inline");
    const RunResult v2 = engine.RunEntry({}, "inline-v2");
    Check(v2.ok && HasEvent(v2, "version", "2"), "inline.v2_after_reload");
}

// ---- ⑦ 干净停机 / 无泄漏 ----
static void TestCleanShutdown() {
    {
        Engine engine(EngineOptions{.worker_count = 3, .entry_path = {}});
        const fs::path version = g_dir / "shutdown_version.js";
        const fs::path entry = g_dir / "shutdown_entry.js";
        WriteFile(version, "export const VERSION = 1;\n");
        WriteFile(entry,
                  "import { emit } from \"engine:runtime\";\n"
                  "import { VERSION } from \"./shutdown_version.js\";\n"
                  "emit(\"version\", VERSION);\n");
        engine.SetEntryPath(entry.string());

        // 循环引用 + 大量短命对象：teardown 泄漏会在 Debug 的 JS_FreeRuntime 断言中止。
        const RunResult r = engine.EvalModule(
            "import { sleep, emit } from \"engine:runtime\";\n"
            "const a = { self: null }; a.self = a;\n"
            "const arr = [a, a];\n"
            "for (let i = 0; i < 1000; i++) arr.push({ i, s: \"x\" + i });\n"
            "await sleep(2);\n"
            "emit(\"len\", arr.length);\n",
            "shutdown_probe", {}, "shutdown-session");
        Check(r.ok && HasEvent(r, "len", "1002"), "shutdown.session_ok");

        WriteFile(version, "export const VERSION = 2;\n");
        Check(engine.HotReload(entry.string(), std::chrono::seconds(5)), "shutdown.recycle_all");
        const RunResult after = engine.RunEntry({}, "shutdown-after");
        Check(after.ok && HasEvent(after, "version", "2"), "shutdown.run_after_recycle_all");

        WorkerPool &pool = *engine.pool();
        const auto t0 = std::chrono::steady_clock::now();
        pool.Stop();
        const auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
            std::chrono::steady_clock::now() - t0);
        bool cleaned = true;
        for (std::size_t i = 0; i < pool.size(); ++i)
            cleaned = cleaned && !pool.At(i).threaded() && pool.At(i).runtime() == nullptr;
        Check(cleaned, "shutdown.workers_stopped_and_freed");
        Check(elapsed < std::chrono::seconds(5), "shutdown.no_runaway_threads");
    }  // Engine 析构（Stop 幂等）
    Check(true, "shutdown.engine_dtor_clean");
}

int main() {
    g_dir =
        fs::temp_directory_path() / ("harness_hr_" + std::to_string(static_cast<long>(::getpid())));
    std::error_code ec;
    fs::remove_all(g_dir, ec);
    fs::create_directories(g_dir);

    TestWorkerRecycle();
    TestRecycleRoutingRebalance();
    TestHotReloadVersionIsolation();
    TestHotReloadDrainTimeout();
    TestRepeatStability();
    TestInlineHotReload();
    TestCleanShutdown();

    fs::remove_all(g_dir, ec);
    std::printf("\n%s (%d failure%s)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail,
                g_fail == 1 ? "" : "s");
    return g_fail == 0 ? 0 : 1;
}
