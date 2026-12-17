// execworld_test：SteerExecutionWorld（P0b-1）headless 回归。纯控制台进程，
// 零 Qt 依赖（直链 thinking harness 静态库），逐条 PASS/FAIL，任一失败退出码
// 非 0。测试矩阵（四类用例）：
//   1. 围栏越界拒绝：绝对路径越界、同前缀兄弟目录（"/tmp/ws" vs "/tmp/ws-evil"
//      ——逐分量比较不误放）、相对路径 ../ 逃逸、不存在后缀里的 ../、workspace
//      内符号链接指到界外（weakly_canonical 解析后落界外）→ unexpected；
//      ReadFile 端到端同样拒绝；workspace 内 a/../b 归一后放行且返回 canonical。
//   2. 白名单放行：白名单目录内写/读/删回环；无白名单的实例拒绝同一目录；
//      白名单内符号链接指界外 → 拒绝、指 workspace 内 → 放行。
//   3. 并发安全：8 个 worker 线程 hammer 围栏判定与 fs 委派 + 2 个线程反复
//      SetWorkspaceRoot/SetWhitelist（幂等值——期望稳定，纯压 mutex 配置面），
//      全部断言成立、无崩溃即通过。
//   4. Exec/Spawn 透传：echo 回环、cwd 越界拒绝、writable_roots 越界拒绝
//      （fail-closed）、超时 → timed_out、预置 abort → aborted（不产子进程）、
//      Spawn cwd 越界拒绝 + 句柄读写环回（所有权 shared_ptr 交调用方）。
#include <harness/process/process.h>
#include <harness/process/spawn.h>
#include <sys/stat.h>
#include <unistd.h>

#include <atomic>
#include <cerrno>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <expected>
#include <filesystem>
#include <fstream>
#include <memory>
#include <span>
#include <string>
#include <thread>
#include <vector>

#include "execworld/SteerExecutionWorld.h"

namespace fs = std::filesystem;
using harness::process::ExecOptions;
using harness::process::ExecResult;
using harness::process::SpawnedProcess;
using harness::process::SpawnOptions;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// mkdtemp 夹具：/tmp 在 macOS 是 /private/tmp 的符号链接——构造后经 Confine
// canonicalize 落到 /private/tmp/...，顺带覆盖 canonicalize 边界。
static std::string MakeTempDir(const char *prefix) {
    std::string tmpl = std::string("/tmp/") + prefix + "-XXXXXX";
    std::vector<char> buf(tmpl.begin(), tmpl.end());
    buf.push_back('\0');
    const char *dir = mkdtemp(buf.data());
    return dir != nullptr ? std::string(dir) : std::string();
}

static bool WriteRaw(const std::string &path, const std::string &content) {
    std::ofstream out(path, std::ios::binary | std::ios::trunc);
    out << content;
    return static_cast<bool>(out);
}

// 断言 Confine 拒绝且错误文案含 "outside workspace"。
static bool Denied(const SteerExecutionWorld &world, const std::string &path) {
    const std::expected<fs::path, std::string> r = world.Confine(path);
    return !r && r.error().contains("outside workspace");
}

int main() {
    const std::string root = MakeTempDir("steer-execworld-ws");
    const std::string wdir = MakeTempDir("steer-execworld-wl");
    Check(!root.empty() && !wdir.empty(), "fixture.mkdtemp");
    if (root.empty() || wdir.empty()) return 1;
    (void)fs::create_directory(fs::path(root) / "sub");
    Check(WriteRaw(root + "/hello.txt", "hi"), "fixture.seed_file");
    Check(WriteRaw(root + "/hammer.txt", "hammer"), "fixture.hammer_file");

    // workspace 内符号链接：指界外（/etc）——canonicalize 后必须被拒绝
    const fs::path escape = fs::path(root) / "escape";
    (void)::symlink("/etc", escape.c_str());
    // 白名单符号链接：界外 / workspace 内各一条
    (void)::symlink("/etc", (fs::path(wdir) / "out").c_str());
    (void)::symlink((fs::path(root) / "hello.txt").c_str(), (fs::path(wdir) / "in").c_str());

    SteerExecutionWorld world(root, {wdir});  // ExecutionWorld 接口方法非 const

    // ---- 1. 围栏越界拒绝 ----
    Check(Denied(world, "/etc/passwd"), "fence.deny_absolute_outside");
    // 同前缀兄弟目录：字符串前缀命中但分量不同——不能误放
    Check(Denied(world, root + "-evil/secret.txt"), "fence.deny_sibling_prefix");
    Check(Denied(world, "sub/../../etc"), "fence.deny_relative_escape");
    Check(Denied(world, root + "/newdir/../../"), "fence.deny_dotdot_nonexistent_tail");
    Check(Denied(world, root + "/escape/passwd"), "fence.deny_symlink_escape");
    Check(Denied(world, root + "/escape"), "fence.deny_symlink_root_escape");
    {
        const std::expected<std::string, std::string> r = world.ReadFile("/etc/hosts");
        Check(!r && r.error().contains("outside workspace"), "fence.deny_readfile_end_to_end");
    }
    {
        // workspace 内 a/../b：归一后落在围栏内 → 放行，且返回 canonical 路径
        std::error_code ec;
        const fs::path canon = fs::weakly_canonical(fs::path(root) / "hello.txt", ec);
        const std::expected<fs::path, std::string> r = world.Confine(root + "/sub/../hello.txt");
        Check(r && *r == canon, "fence.allow_dotdot_inside");
        const std::expected<std::string, std::string> abs =
            world.AbsolutePath(root + "/sub/../hello.txt");
        Check(abs && *abs == canon.string(), "fence.absolutepath_returns_canonical");
    }

    // ---- 2. 白名单放行 ----
    {
        const std::expected<void, std::string> w = world.WriteFile(wdir + "/note.txt", "w");
        const std::expected<std::string, std::string> r = world.ReadFile(wdir + "/note.txt");
        const std::expected<void, std::string> d = world.Remove(wdir + "/note.txt");
        Check(w && r && *r == "w" && d, "whitelist.roundtrip");
    }
    {
        const SteerExecutionWorld bare(root);  // 无白名单：拒绝白名单目录
        Check(Denied(bare, wdir + "/note.txt"), "whitelist.absent_deny");
        Check(Denied(world, wdir + "/out"), "whitelist.symlink_outside_deny");
        std::error_code ec;
        const fs::path canon = fs::weakly_canonical(fs::path(root) / "hello.txt", ec);
        const std::expected<fs::path, std::string> r = world.Confine(wdir + "/in");
        Check(r && *r == canon, "whitelist.symlink_inside_allow");
    }

    // ---- 3. 并发安全 ----
    {
        constexpr int kWorkers = 8;  // 围栏判定 + fs 委派 hammer
        constexpr int kSetters = 2;  // 幂等值反复写配置面（压 mutex）
        constexpr int kIters = 300;
        std::atomic<int> bad{0};
        std::error_code ec;
        const fs::path canon = fs::weakly_canonical(fs::path(root) / "hammer.txt", ec);
        std::vector<std::jthread> threads;
        threads.reserve(kWorkers);
        for (int i = 0; i < kWorkers; ++i) {
            threads.emplace_back([&, i] {
                const std::string tid = std::to_string(i);
                for (int j = 0; j < kIters; ++j) {
                    if (!world.Confine(root + "/hammer.txt")) ++bad;
                    if (world.Confine("/etc/passwd")) ++bad;
                    if (auto r = world.ReadFile(root + "/hammer.txt"); !r || *r != "hammer") ++bad;
                    if (auto r = world.AbsolutePath(root + "/hammer.txt");
                        !r || *r != canon.string())
                        ++bad;
                    std::string path(root);
                    path.append("/w").append(tid).append(".txt");
                    if (!world.WriteFile(path, "x")) ++bad;
                }
            });
        }
        for (int i = 0; i < kSetters; ++i) {
            threads.emplace_back([&] {
                for (int j = 0; j < kIters; ++j) {
                    world.SetWorkspaceRoot(root);
                    world.SetWhitelist({wdir});
                }
            });
        }
        threads.clear();  // jthread 析构 join
        Check(bad.load() == 0, "concurrent.fence_and_config_hammer");
    }

    // ---- 4. Exec/Spawn 透传 ----
    {
        const std::expected<ExecResult, std::string> r = world.Exec("echo steer-execworld-ok");
        Check(r && r->exit_code == 0 && !r->timed_out && !r->aborted &&
                  r->out.contains("steer-execworld-ok"),
              "exec.echo_roundtrip");
    }
    {
        const std::expected<ExecResult, std::string> r =
            world.Exec("pwd", {.cwd = "/etc", .writable_roots = {}, .abort_flag = {}});
        Check(!r && r.error().contains("outside workspace"), "exec.cwd_outside_deny");
    }
    {
        // cwd 委派前替换为 canonical（macOS /tmp → /private/tmp），pwd 应打出围栏内目录
        const std::string leaf = fs::path(root).filename().string();
        const std::expected<ExecResult, std::string> r =
            world.Exec("pwd", {.cwd = root, .writable_roots = {}, .abort_flag = {}});
        Check(r && r->exit_code == 0 && r->out.contains(leaf), "exec.cwd_inside_canonical");
    }
    {
        // writable_roots 越界：fail-closed 拒绝（围栏原语会按 root 放写权限）
        const std::expected<ExecResult, std::string> r = world.Exec(
            "echo x",
            {.cwd = {}, .writable_roots = std::vector<std::string>{"/etc"}, .abort_flag = {}});
        Check(!r && r.error().contains("outside workspace"), "exec.writable_roots_outside_deny");
        if (harness::process::SandboxConfinementAvailable()) {
            const std::expected<ExecResult, std::string> ok = world.Exec(
                "echo fenced-ok",
                {.cwd = {}, .writable_roots = std::vector<std::string>{root}, .abort_flag = {}});
            Check(ok && ok->exit_code == 0 && ok->out.contains("fenced-ok"),
                  "exec.writable_roots_inside_passthrough");
        }
    }
    {
        ExecOptions opts;
        opts.timeout = std::chrono::milliseconds(300);
        const std::expected<ExecResult, std::string> r = world.Exec("sleep 5", opts);
        Check(r && r->timed_out && !r->aborted, "exec.timeout_passthrough");
    }
    {
        // 预置 abort：不产子进程，立即返回 aborted=true（透传 AbortState 语义）
        const auto flag = std::make_shared<harness::AbortState>();
        flag->aborted.store(true);
        ExecOptions opts;
        opts.abort_flag = flag;
        const std::expected<ExecResult, std::string> r = world.Exec("echo never", opts);
        Check(r && r->aborted && !r->timed_out && r->out.empty(), "exec.abort_preset_passthrough");
    }
    {
        const std::expected<std::shared_ptr<SpawnedProcess>, std::string> outside =
            world.Spawn("cat", {.cwd = "/etc"});
        Check(!outside && outside.error().contains("outside workspace"), "spawn.cwd_outside_deny");
    }
    {
        // cat 无缓冲回环（tr 对管道输出块缓冲，不保证及时可读）
        const std::expected<std::shared_ptr<SpawnedProcess>, std::string> s = world.Spawn("cat");
        bool ok = s.has_value();
        if (s) {
            ok = static_cast<bool>(s->get()->WriteLine("ping")) &&
                 s->get()->WaitReadable(std::chrono::milliseconds(2000)).value_or(false);
            if (ok) {
                char buf[32] = {};
                const std::expected<std::size_t, std::string> n =
                    s->get()->Read(std::span<char>(buf));
                ok = n && *n >= 5 && std::string(buf, *n).contains("ping");
            }
            s->get()->Kill();
            (void)s->get()->WaitForExit();
        }
        Check(ok, "spawn.handle_roundtrip");
    }

    // 配置面重定向：换 root 后旧 root 拒绝、新 root 放行
    {
        SteerExecutionWorld movable(root);
        Check(!movable.Confine(wdir).has_value(), "reconfig.before_deny");
        movable.SetWorkspaceRoot(wdir);
        movable.SetWhitelist({});
        Check(movable.Confine(wdir).has_value() && !movable.Confine(root).has_value(),
              "reconfig.after_redirect");
    }

    // ---- 6. Spawn 台账（P0b-2，方案 §4/§5）：登记 → 统一 kill 进程组 ----
    {
        SteerExecutionWorld ledger(root);
        Check(ledger.LiveSpawns() == 0, "ledger.empty");
        // 长活子进程 ×3：调用方持有句柄（模拟 JS finalizer 未收尾的在跑 spawn）
        std::vector<std::shared_ptr<SpawnedProcess>> held;
        for (int i = 0; i < 3; ++i) {
            auto s = ledger.Spawn("sleep 30");
            Check(s.has_value(), "ledger.spawn_ok");
            if (s.has_value()) held.push_back(s.value());
        }
        Check(ledger.LiveSpawns() == 3, "ledger.recorded");
        const std::size_t killed = ledger.TerminateSpawns();
        Check(killed == 3, "ledger.terminate_count");
        // Kill 幂等：句柄收尾（WaitForExit）不悬、台账归零
        bool reaped = true;
        for (auto &p : held) {
            (void)p->WaitForExit();
            reaped = reaped && p->TryReap().has_value();
        }
        Check(reaped, "ledger.killed_reaped");
        Check(ledger.LiveSpawns() == 0, "ledger.pruned_after_terminate");
        Check(ledger.TerminateSpawns() == 0, "ledger.idempotent");
        // 句柄全部释放后台账条目自然过期（weak 观察不延长寿命）
        held.clear();
        Check(ledger.LiveSpawns() == 0, "ledger.expired_pruned_on_terminate");
    }

    // ---- 多会话 root 路由（P0c）：线程绑定表 + Exec cwd 锚定，互不串 root ----
    {
        const std::string rootA = MakeTempDir("steer-exec-route-a");
        const std::string rootB = MakeTempDir("steer-exec-route-b");
        WriteRaw(rootA + "/in_a.txt", "a");
        WriteRaw(rootB + "/in_b.txt", "b");
        SteerExecutionWorld routed(rootA);

        // 线程绑定：线程 A 绑 rootA、线程 B 绑 rootB——fs 围栏各按绑定 root。
        std::atomic<bool> ok_a{false}, ok_b{false}, deny_cross{true};
        std::thread ta([&] {
            routed.BindThreadRoot(std::this_thread::get_id(), rootA);
            ok_a = static_cast<bool>(routed.ReadFile(rootA + "/in_a.txt"));
            if (routed.ReadFile(rootB + "/in_b.txt").has_value()) deny_cross = false;
            routed.UnbindThreadRoot(std::this_thread::get_id());
        });
        std::thread tb([&] {
            routed.BindThreadRoot(std::this_thread::get_id(), rootB);
            ok_b = static_cast<bool>(routed.ReadFile(rootB + "/in_b.txt"));
            if (routed.ReadFile(rootA + "/in_a.txt").has_value()) deny_cross = false;
            routed.UnbindThreadRoot(std::this_thread::get_id());
        });
        ta.join();
        tb.join();
        Check(ok_a && ok_b, "route.thread_binding_per_root");
        Check(deny_cross, "route.thread_binding_denies_cross_root");
        Check(routed.BoundThreadCount() == 0, "route.unbind_clears_table");

        // Exec cwd 锚定（临时 exec 线程无线程身份）：cwd 在绑定 rootB 内 → 放行且
        // 隔离；cwd 在全部 root 外 → 拒绝（fail-closed）。default root（rootA）不因
        // rootB 会话的 exec 串围栏。
        // cwd 锚定需要 rootB 在绑定表内：keeper 线程持 rootB 绑定（模拟第二会话），
        // 主线程（绑 rootA）以 cwd=rootB 发 exec——exec 跑在临时线程（无线程身份），
        // 围栏必须按 cwd 锚到 rootB，绝不落回主线程绑定/default。
        routed.BindThreadRoot(std::this_thread::get_id(), rootA);
        std::atomic<bool> bound_b{false};
        std::thread keeper([&] {
            routed.BindThreadRoot(std::this_thread::get_id(), rootB);
            bound_b = true;
            std::this_thread::sleep_for(std::chrono::milliseconds(300));
        });
        while (!bound_b) std::this_thread::sleep_for(std::chrono::milliseconds(5));
        ExecOptions inB;
        inB.cwd = rootB;
        const auto execB = routed.Exec("true", inB);
        Check(execB.has_value(), "route.exec_anchored_to_bound_root");
        ExecOptions out;
        out.cwd = rootB + "/../outside-epoch";
        const auto execOut = routed.Exec("true", out);
        Check(!execOut.has_value(), "route.exec_rejects_outside_all_roots");
        ExecOptions noCwd;
        const auto execDefault = routed.Exec("true", noCwd);
        Check(execDefault.has_value(), "route.exec_no_cwd_falls_back_to_default");
        keeper.join();
        routed.UnbindThreadRoot(std::this_thread::get_id());
        routed.UnbindAllThreadRoots();

        std::error_code rec;
        fs::remove_all(rootA, rec);
        fs::remove_all(rootB, rec);
    }

    // ---- 5. 只读围栏根（P3 泳道 K，模型来源）：读族放行、写族/Exec cwd 拒绝 ----

    {
        const std::string ro = MakeTempDir("steer-execworld-ro");
        Check(!ro.empty(), "ro.fixture");
        if (!ro.empty()) {
            Check(WriteRaw(ro + "/models.json", "{\"providers\":{}}"), "ro.seed_file");
            (void)fs::create_directory(fs::path(ro) / "sub");

            SteerExecutionWorld roWorld(root, {});  // 会话围栏 = workspace root
            roWorld.SetReadOnlyRoots({ro});

            // 读族放行：RO 根内 ReadFile/ReadBytes/ListDir/FileInfoOf/AbsolutePath。
            const auto read = roWorld.ReadFile(ro + "/models.json");
            Check(read.has_value() && read.value().contains("providers"), "ro.read_file_allowed");
            const auto bytes = roWorld.ReadBytes(ro + "/models.json");
            Check(bytes.has_value() && !bytes.value().empty(), "ro.read_bytes_allowed");
            const auto list = roWorld.ListDir(ro);
            Check(list.has_value() && list.value().size() == 2, "ro.list_dir_allowed");
            const auto info = roWorld.FileInfoOf(ro + "/models.json");
            Check(info.has_value() && info.value().is_file, "ro.file_info_allowed");
            const auto abs = roWorld.AbsolutePath(ro + "/models.json");
            // macOS /tmp 是 /private/tmp 符号链接：返回 canonical 形态，判文件名即可。
            Check(abs.has_value() && fs::path(abs.value()).filename() == "models.json",
                  "ro.absolute_path_allowed");

            // 写族拒绝：WriteFile/CreateDir/Remove 全部 fail-closed（Pi 配置目录只读）。
            const auto write = roWorld.WriteFile(ro + "/auth.json", "{}");
            Check(!write.has_value(), "ro.write_file_denied");
            const auto mkdir = roWorld.CreateDir(ro + "/newdir");
            Check(!mkdir.has_value(), "ro.create_dir_denied");
            const auto rm = roWorld.Remove(ro + "/models.json");
            Check(!rm.has_value(), "ro.remove_denied");
            // 既有行为不回退：workspace 内写仍放行。
            Check(roWorld.WriteFile(root + "/still-writable.txt", "ok").has_value(),
                  "ro.workspace_write_still_allowed");

            // Exec cwd 落 RO 根：无会话锚（绑定表不含 RO 根）→ 拒绝。
            ExecOptions roCwd;
            roCwd.cwd = ro;
            const auto execRo = roWorld.Exec("true", roCwd);
            Check(!execRo.has_value(), "ro.exec_cwd_denied");
            // Spawn cwd 同口径（Confine 写族面，不含只读根）。
            SpawnOptions roSpawn;
            roSpawn.cwd = ro;
            const auto spawnRo = roWorld.Spawn("true", roSpawn);
            Check(!spawnRo.has_value(), "ro.spawn_cwd_denied");

            // 兄弟前缀不放行（逐分量比较与主围栏同口径）。
            const auto sib = roWorld.ReadFile(ro + "-evil/x");
            Check(!sib.has_value(), "ro.sibling_prefix_denied");

            std::error_code roc;
            fs::remove_all(ro, roc);
        }
    }

    // 清理夹具（符号链接/文件一并递归删）
    std::error_code ec;
    fs::remove_all(root, ec);
    fs::remove_all(wdir, ec);

    if (g_fail != 0) std::printf("%d FAILED\n", g_fail);
    return g_fail == 0 ? 0 : 1;
}
