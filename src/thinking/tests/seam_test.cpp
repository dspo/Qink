// M17 验收：capability seam 三元组（Service Definition / Provider / Consumer）与
// ExecutionWorld provider 收敛。重点：
//  - 注册表默认解析 LocalExecutionWorld（Engine boot 安装，InstallIfAbsent 幂等）；
//  - Install 返回旧 provider、快照在替换后仍可用（替换不打断在途调用）；
//  - engine:fs / engine:process 全部绑定路由到 active provider（fake 记录调用并返回
//    sentinel，JS 侧观察到 sentinel，磁盘/子进程零副作用）；
//  - 运行期热替换 provider 立即对新调用生效（同一 Engine 存活期间）；
//  - 多线程 Resolve 稳定解析到 active provider；
//  - 恢复 Local provider 后真实 fs 绑定行为正常（写/读/删回环）。
#include <unistd.h>

#include <algorithm>
#include <atomic>
#include <cstdint>
#include <cstdio>
#include <expected>
#include <filesystem>
#include <memory>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "harness/exec_world.h"
#include "harness/exec_world_local.h"
#include "harness/harness.h"

namespace fs = std::filesystem;
using harness::Engine;
using harness::ExecutionWorld;
using harness::fs::DirEntry;
using harness::fs::FileInfo;
using harness::process::ExecOptions;
using harness::process::ExecResult;
using harness::process::SpawnedProcess;
using harness::process::SpawnOptions;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static bool HasEvent(const harness::RunResult &r, const std::string &type,
                     const std::string &substr) {
    return std::ranges::any_of(r.events, [&](const auto &event) {
        return event.first == type && event.second.contains(substr);
    });
}

// 记录型假 Provider：所有操作返回带 tag 的 sentinel 并计数，不做任何真实 IO；
// Spawn 直接返回错误（证明 spawn 绑定确实经过 provider，且测试不产子进程）。
class RecordingWorld final : public ExecutionWorld {
public:
    explicit RecordingWorld(std::string tag) : tag_(std::move(tag)) {}

    std::expected<std::string, std::string> ReadFile(const std::string &path, std::int64_t,
                                                     std::int64_t) override {
        read_file_calls.fetch_add(1, std::memory_order_relaxed);
        return tag_ + ":read:" + path;
    }

    std::expected<std::vector<std::uint8_t>, std::string> ReadBytes(const std::string &,
                                                                    std::size_t) override {
        read_bytes_calls.fetch_add(1, std::memory_order_relaxed);
        return std::vector<std::uint8_t>{0x53, 0x50, 0x59};  // "SPY"
    }

    std::expected<void, std::string> WriteFile(const std::string &path,
                                               std::string_view content) override {
        write_file_calls.fetch_add(1, std::memory_order_relaxed);
        write_path = path;
        write_content = std::string(content);
        return {};
    }

    std::expected<FileInfo, std::string> FileInfoOf(const std::string &) override {
        file_info_calls.fetch_add(1, std::memory_order_relaxed);
        return FileInfo{.size = 11, .mtime_ms = 123, .is_dir = false, .is_file = true};
    }

    std::expected<std::vector<DirEntry>, std::string> ListDir(const std::string &) override {
        list_dir_calls.fetch_add(1, std::memory_order_relaxed);
        return std::vector<DirEntry>{
            DirEntry{.name = tag_ + "-entry", .info = FileInfo{.size = 1, .is_file = true}}};
    }

    std::expected<bool, std::string> CreateDir(const std::string &) override {
        create_dir_calls.fetch_add(1, std::memory_order_relaxed);
        return true;
    }

    std::expected<void, std::string> Remove(const std::string &) override {
        remove_calls.fetch_add(1, std::memory_order_relaxed);
        return {};
    }

    std::expected<std::string, std::string> AbsolutePath(const std::string &path) override {
        absolute_path_calls.fetch_add(1, std::memory_order_relaxed);
        return tag_ + ":abs:" + path;
    }

    std::expected<ExecResult, std::string> Exec(const std::string &, const ExecOptions &) override {
        exec_calls.fetch_add(1, std::memory_order_relaxed);
        return ExecResult{.out = tag_ + ":exec", .err = "", .exit_code = 7, .timed_out = false};
    }

    std::expected<std::shared_ptr<SpawnedProcess>, std::string> Spawn(
        const std::string &, const SpawnOptions &) override {
        spawn_calls.fetch_add(1, std::memory_order_relaxed);
        return std::unexpected(tag_ + ":spawn-disabled");
    }

    void SetGrantedFiles(std::vector<harness::GrantedFile> files) override {
        set_granted_calls.fetch_add(1, std::memory_order_relaxed);
        granted_files = std::move(files);
    }

    std::expected<std::string, std::string> ReadGrantedFile(const std::string &path) override {
        read_granted_calls.fetch_add(1, std::memory_order_relaxed);
        return tag_ + ":granted-read:" + path;
    }

    std::expected<void, std::string> WriteGrantedFile(const std::string &path,
                                                      std::string_view content) override {
        write_granted_calls.fetch_add(1, std::memory_order_relaxed);
        granted_write_path = path;
        granted_write_content = std::string(content);
        return {};
    }

    void SetGrantedStores(std::vector<harness::GrantedStore> stores) override {
        set_granted_store_calls.fetch_add(1, std::memory_order_relaxed);
        granted_stores = std::move(stores);
    }

    std::expected<std::string, std::string> ReadGrantedStore(const std::string &name,
                                                             const std::string &key) override {
        read_granted_store_calls.fetch_add(1, std::memory_order_relaxed);
        return tag_ + ":granted-store-read:" + name + ":" + key;
    }

    std::expected<void, std::string> WriteGrantedStore(const std::string &name,
                                                       const std::string &key,
                                                       std::string_view value) override {
        write_granted_store_calls.fetch_add(1, std::memory_order_relaxed);
        granted_store_write = name + ":" + key + ":" + std::string(value);
        return {};
    }

    std::atomic<int> read_file_calls{0};
    std::atomic<int> read_bytes_calls{0};
    std::atomic<int> write_file_calls{0};
    std::atomic<int> file_info_calls{0};
    std::atomic<int> list_dir_calls{0};
    std::atomic<int> create_dir_calls{0};
    std::atomic<int> remove_calls{0};
    std::atomic<int> absolute_path_calls{0};
    std::atomic<int> exec_calls{0};
    std::atomic<int> spawn_calls{0};
    std::atomic<int> set_granted_calls{0};
    std::atomic<int> read_granted_calls{0};
    std::atomic<int> write_granted_calls{0};
    std::atomic<int> set_granted_store_calls{0};
    std::atomic<int> read_granted_store_calls{0};
    std::atomic<int> write_granted_store_calls{0};
    std::string write_path;  // 仅 loop 线程写；测试在会话结束后读
    std::string write_content;
    std::vector<harness::GrantedFile> granted_files;
    std::string granted_write_path;
    std::string granted_write_content;
    std::vector<harness::GrantedStore> granted_stores;
    std::string granted_store_write;

private:
    std::string tag_;
};

static std::string MakeTempDir() {
    std::string tmpl = (fs::temp_directory_path() / "tjs-seam-selftest").string() + "-XXXXXX";
    std::vector<char> buf(tmpl.begin(), tmpl.end());
    buf.push_back('\0');
    const char *d = ::mkdtemp(buf.data());
    return d != nullptr ? std::string(d) : std::string();
}

int main() {
    // ① boot：首个 Engine 构造安装默认 Local provider（注册表初始为空 → 可观察安装点）
    {
        Check(!harness::kExecutionWorld.has_provider(), "seam.initially_empty");
        Engine e;
        auto provider = harness::kExecutionWorld.Resolve();
        Check(provider != nullptr, "seam.boot_installs_default");
        Check(dynamic_cast<harness::LocalExecutionWorld *>(provider.get()) != nullptr,
              "seam.default_is_local");
        Check(!harness::kExecutionWorld.InstallIfAbsent(provider),
              "seam.install_if_absent_idempotent");
        Check(harness::seam::CapabilitySeamRegistry::Instance().NameOf<ExecutionWorld>() ==
                  "execution-world",
              "seam.name_registered");
    }

    // ② 注册表：Install 返回旧 provider；替换后的旧快照仍可使用（快照延命）
    {
        auto original = harness::kExecutionWorld.Resolve();
        auto a = std::make_shared<RecordingWorld>("A");
        auto b = std::make_shared<RecordingWorld>("B");
        auto displaced = harness::kExecutionWorld.Install(a);
        Check(displaced.get() == original.get(), "seam.install_returns_previous");
        Check(harness::kExecutionWorld.Resolve().get() == a.get(), "seam.install_activates");
        auto replaced = harness::kExecutionWorld.Install(b);
        Check(replaced.get() == a.get(), "seam.replace_returns_previous");
        Check(harness::kExecutionWorld.Resolve().get() == b.get(), "seam.replace_activates");
        const auto still_usable = replaced->AbsolutePath("/x");
        Check(still_usable && *still_usable == "A:abs:/x", "seam.snapshot_outlives_swap");
        harness::kExecutionWorld.Install(original);
        Check(harness::kExecutionWorld.Resolve().get() == original.get(), "seam.restore_local");
    }

    // ③ Consumer 路由：fs 全部导出 + process exec/spawn 都经过 active provider；
    //    boot 的 InstallIfAbsent 不覆盖已装配的 fake provider。
    {
        auto fake = std::make_shared<RecordingWorld>("spy");
        auto original = harness::kExecutionWorld.Install(fake);
        {
            Engine e;
            Check(harness::kExecutionWorld.Resolve().get() == fake.get(),
                  "seam.boot_preserves_provider");
            auto r = e.EvalModule(R"JS(
                import {
                  read_file, readBytes, write_file, file_info, list_dir,
                  create_dir, remove, absolute_path, readdir, mkdir,
                } from "engine:fs";
                import { exec, spawn } from "engine:process";
                import { read as grantedRead, write as grantedWrite } from "engine:granted";
                import { emit } from "engine:runtime";
                const text = read_file("/p");
                const sliced = read_file("/p", 2, 3);
                const bytes = Array.from(readBytes("/p"));
                write_file("/w", "payload");
                const info = file_info("/f");
                const listing = list_dir("/d");
                const created = create_dir("/c");
                remove("/r");
                const abs = absolute_path("/a");
                const names = readdir("/d");
                const again = mkdir("/m");
                const result = await exec("ignored");
                let spawnError = "";
                try { spawn("ignored"); } catch (err) { spawnError = String(err.message); }
                const grantedText = grantedRead("/g");
                grantedWrite("/gw", "granted-payload");
                emit("result", {
                  text, sliced, bytes, info, listing, created, abs,
                  names, again, result, spawnError, grantedText,
                });
            )JS",
                                  "seam_route");
            Check(r.ok, "seam.route_eval_ok");
            Check(HasEvent(r, "result", "\"text\":\"spy:read:/p\""), "seam.route_read_file");
            Check(HasEvent(r, "result", "\"sliced\":\"spy:read:/p\""),
                  "seam.route_read_file_slice");
            Check(HasEvent(r, "result", "\"bytes\":[83,80,89]"), "seam.route_read_bytes");
            Check(HasEvent(r, "result", "\"size\":11"), "seam.route_file_info");
            Check(HasEvent(r, "result", "\"name\":\"spy-entry\""), "seam.route_list_dir");
            Check(HasEvent(r, "result", "\"created\":true"), "seam.route_create_dir");
            Check(HasEvent(r, "result", "\"abs\":\"spy:abs:/a\""), "seam.route_absolute_path");
            Check(HasEvent(r, "result", "\"names\":[\"spy-entry\"]"), "seam.route_readdir");
            Check(HasEvent(r, "result", "\"again\":true"), "seam.route_mkdir");
            Check(HasEvent(r, "result", "\"exitCode\":7"), "seam.route_exec");
            Check(HasEvent(r, "result", "\"spawnError\":\"spy:spawn-disabled\""),
                  "seam.route_spawn");

            Check(fake->read_file_calls.load() == 2, "seam.count_read_file");
            Check(fake->read_bytes_calls.load() == 1, "seam.count_read_bytes");
            Check(fake->write_file_calls.load() == 1, "seam.count_write_file");
            Check(fake->write_path == "/w" && fake->write_content == "payload",
                  "seam.write_payload_routed");
            Check(fake->file_info_calls.load() == 1, "seam.count_file_info");
            Check(fake->list_dir_calls.load() == 2, "seam.count_list_dir_readdir");
            Check(fake->create_dir_calls.load() == 2, "seam.count_create_dir_mkdir");
            Check(fake->remove_calls.load() == 1, "seam.count_remove");
            Check(fake->absolute_path_calls.load() == 1, "seam.count_absolute_path");
            Check(fake->exec_calls.load() == 1, "seam.count_exec");
            Check(fake->spawn_calls.load() == 1, "seam.count_spawn");
            Check(HasEvent(r, "result", "\"grantedText\":\"spy:granted-read:/g\""),
                  "seam.route_granted_read");
            Check(fake->set_granted_calls.load() == 1, "seam.count_set_granted_files");
            Check(fake->read_granted_calls.load() == 1, "seam.count_read_granted");
            Check(fake->write_granted_calls.load() == 1, "seam.count_write_granted");
            Check(fake->granted_write_path == "/gw" &&
                      fake->granted_write_content == "granted-payload",
                  "seam.granted_write_payload_routed");
        }
        harness::kExecutionWorld.Install(original);
    }

    // ④ 热替换：同一 Engine 存活期间替换 provider，后续调用立即使用新世界
    {
        auto original = harness::kExecutionWorld.Resolve();
        auto one = std::make_shared<RecordingWorld>("one");
        harness::kExecutionWorld.Install(one);
        {
            Engine e;
            auto r1 = e.EvalModule(R"JS(
                import { read_file } from "engine:fs";
                import { emit } from "engine:runtime";
                emit("result", read_file("/swap"));
            )JS",
                                   "seam_swap_before");
            Check(r1.ok && HasEvent(r1, "result", "one:read:/swap"), "seam.swap_before");

            auto two = std::make_shared<RecordingWorld>("two");
            harness::kExecutionWorld.Install(two);
            auto r2 = e.EvalModule(R"JS(
                import { read_file } from "engine:fs";
                import { emit } from "engine:runtime";
                emit("result", read_file("/swap"));
            )JS",
                                   "seam_swap_after");
            Check(r2.ok && HasEvent(r2, "result", "two:read:/swap"), "seam.swap_after");
        }
        harness::kExecutionWorld.Install(original);
    }

    // ⑤ 多线程 Resolve：全部解析到同一 active provider（fs/process 机制无会话状态，
    //    多 Worker 共享 provider 安全）
    {
        auto fake = std::make_shared<RecordingWorld>("threaded");
        auto original = harness::kExecutionWorld.Install(fake);
        std::atomic<bool> stable{true};
        {
            std::vector<std::jthread> readers;
            readers.reserve(8);
            for (int i = 0; i < 8; ++i) {
                readers.emplace_back([&] {
                    for (int n = 0; n < 1000; ++n) {
                        if (harness::kExecutionWorld.Resolve().get() != fake.get())
                            stable.store(false, std::memory_order_relaxed);
                    }
                });
            }
        }  // jthread 析构 join
        Check(stable.load(), "seam.resolve_thread_safe");
        harness::kExecutionWorld.Install(original);
    }

    // ⑥ 恢复 Local 后的真实行为：绑定写/读/删回环（Local provider 直连 fs::）
    {
        auto local = harness::kExecutionWorld.Resolve();
        Check(dynamic_cast<harness::LocalExecutionWorld *>(local.get()) != nullptr,
              "seam.local_restored");
        const std::string dir = MakeTempDir();
        Check(!dir.empty(), "seam.temp_dir");
        {
            Engine e;
            auto r = e.EvalModule(R"JS(
                import { write_file, read_file, file_info, remove } from "engine:fs";
                import { emit } from "engine:runtime";
                const dir = globalThis.__config.dir;
                write_file(dir + "/probe.txt", "local-ok");
                const text = read_file(dir + "/probe.txt");
                const size = file_info(dir + "/probe.txt").size;
                remove(dir);
                emit("result", { text, size });
            )JS",
                                  "seam_local_io", {{"dir", dir}});
            Check(r.ok && HasEvent(r, "result", "local-ok"), "seam.local_write_read");
            Check(HasEvent(r, "result", "\"size\":8"), "seam.local_file_info");
        }
        Check(!dir.empty() && !fs::exists(dir), "seam.local_remove");
    }

    if (g_fail != 0) std::printf("%d FAILED\n", g_fail);
    return g_fail == 0 ? 0 : 1;
}