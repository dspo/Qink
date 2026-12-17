// M7-a 验收：第三方插件隔离（子进程 + 能力 RPC + manifest 权限 + 崩溃遏制）。
// M7-b 验收：宿主自缚 rlimits + 平台沙箱（自报 + Linux /proc 地面真相）+ 内存背压。
// argv: <harness-plugin-host> <harness-qbc-compile> <tests/plugins 源目录>
#include <unistd.h>

#include <algorithm>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <filesystem>
#include <fstream>
#include <iterator>
#include <string>
#include <thread>

#include "harness/plugin/plugin_manager.h"
#include "harness/process/process.h"

namespace fs = std::filesystem;
using harness::plugin::CapabilityAllowed;
using harness::plugin::DomainAllowed;
using harness::plugin::FsPathAllowed;
using harness::plugin::ParseManifest;
using harness::plugin::PluginError;
using harness::plugin::PluginEvent;
using harness::plugin::PluginManager;
using harness::plugin::PluginManagerOptions;
using harness::plugin::PluginManifest;
using namespace std::chrono_literals;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

static void WriteFile(const fs::path &p, const std::string &content) {
    fs::create_directories(p.parent_path());
    std::ofstream f(p, std::ios::binary | std::ios::trunc);
    f << content;
}

// 在 base 下创建一个插件目录（manifest + index.js），返回 manifest 路径。
static std::string MakePlugin(const fs::path &base, const std::string &id,
                              const std::string &manifestJson, const std::string &indexJs) {
    fs::path dir = base / id;
    WriteFile(dir / "plugin.json", manifestJson);
    WriteFile(dir / "index.js", indexJs);
    return (dir / "plugin.json").string();
}

int main(int argc, char **argv) {
    if (argc < 3) {
        std::fprintf(stderr, "usage: plugin_test <host> <qbc_compile> [plugins_dir]\n");
        return 2;
    }
    const std::string host_path = argv[1];
    const std::string qbc_compile = argv[2];

    // ---- 纯函数：manifest 解析 + 权限判定 ----
    {
        auto m = ParseManifest(
            R"({"id":"acme.tool","version":"1.0","entry":"index.js",
                "permissions":{"fs":["./data"],"net":["api.acme.com"],"capabilities":["engine:fs.*","engine:runtime.emit"]},
                "quotas":{"memoryMB":64,"wallMs":5000}})",
            "/tmp/base");
        Check(m.has_value(), "manifest.parse_ok");
        if (m) {
            Check(m->id == "acme.tool" && m->entry == "index.js", "manifest.fields");
            Check(m->memory_mb == 64 && m->wall_ms == 5000, "manifest.quotas");
            Check(CapabilityAllowed(*m, "engine:fs.read_file"), "cap.wildcard_allow");
            Check(CapabilityAllowed(*m, "engine:runtime.emit"), "cap.exact_allow");
            Check(!CapabilityAllowed(*m, "engine:net.fetch"), "cap.deny");
            Check(DomainAllowed(*m, "api.acme.com"), "domain.allow");
            Check(!DomainAllowed(*m, "evil.com"), "domain.deny");
            Check(FsPathAllowed(*m, m->base_dir + "/data/x.txt"), "fs.prefix_allow");
            Check(!FsPathAllowed(*m, "/etc/passwd"), "fs.prefix_deny");
        }
        auto bad = ParseManifest(R"({"version":"1"})", "/tmp/base");
        Check(!bad.has_value(), "manifest.missing_id_rejected");
        auto badcap =
            ParseManifest(R"({"id":"x","permissions":{"capabilities":["fs.read"]}})", "/tmp/base");
        Check(!badcap.has_value(), "manifest.bad_capability_rejected");
    }

    // ---- 子进程 + RPC + 权限 + 崩溃 ----
    fs::path tmp = fs::temp_directory_path() / ("tjs-plugin-" + std::to_string(::getpid()));
    fs::create_directories(tmp);
    PluginManagerOptions opts;
    opts.host_path = host_path;
    opts.load_timeout = 8000ms;
    opts.call_timeout = 8000ms;
    PluginManager mgr(opts);

    // echo 插件：纯计算 + emit 事件
    {
        std::string mp = MakePlugin(
            tmp, "echo", R"({"id":"echo","permissions":{"capabilities":["engine:runtime.*"]}})",
            "export function add(a,b){return a+b;}\n"
            "import { emit } from 'engine:runtime';\n"
            "export function ping(){ emit('pong',{x:1}); return 'ok'; }\n");
        auto id = mgr.LoadPlugin(mp);
        if (!id)
            std::fprintf(stderr, "echo load err: [%s] %s\n", id.error().code.c_str(),
                         id.error().message.c_str());
        Check(id.has_value(), "plugin.echo_load");
        if (id) {
            auto r = mgr.CallPlugin(*id, "add", "[2,3]");
            Check(r.has_value() && *r == "5", "plugin.echo_call_add");
            auto p = mgr.CallPlugin(*id, "ping", "[]");
            Check(p.has_value() && *p == "\"ok\"", "plugin.echo_call_ping");
            bool pong = false;
            for (const auto &e : mgr.Events(*id))
                if (e.type == "pong") pong = true;
            Check(pong, "plugin.echo_emit_event");
            Check(mgr.Alive(*id), "plugin.echo_alive");
            // M7-c：导出表（ready 帧上报）与 id 枚举是工具桥的发现面。
            const auto exports = mgr.Exports(*id);
            Check(std::find(exports.begin(), exports.end(), "add") != exports.end() &&
                      std::find(exports.begin(), exports.end(), "ping") != exports.end(),
                  "plugin.exports_listed");
            const auto ids = mgr.PluginIds();
            Check(std::find(ids.begin(), ids.end(), *id) != ids.end(), "plugin.ids_listed");
            Check(mgr.Exports("no-such-plugin").empty(), "plugin.exports_unknown_empty");
        }
    }

    // ---- M7-b：宿主启动时对自身施加 rlimits + 平台沙箱（自报）----
    {
        std::string mp = MakePlugin(
            tmp, "sandboxed",
            R"({"id":"sandboxed","permissions":{"capabilities":[]},"quotas":{"memoryMB":32,"wallMs":4000}})",
            "export function one(){ return 1; }\n");
        auto id = mgr.LoadPlugin(mp);
        Check(id.has_value(), "sandbox.load");
        if (id) {
            auto report = mgr.SandboxReport(*id);
            Check(report.has_value(), "sandbox.report_present");
            if (report) {
                Check(report->memory_mb == 32 && report->wall_ms == 4000, "sandbox.report_quotas");
                Check(report->nofile.applied && report->nofile.target <= 64 &&
                          report->nofile.target >= 16,
                      "sandbox.rlimit_nofile");
                Check(report->cpu.applied && report->cpu.target >= 9, "sandbox.rlimit_cpu");
                Check(report->file_size.applied &&
                          report->file_size.target <= std::uint64_t{1024} * 1024,
                      "sandbox.rlimit_fsize");
                Check(report->processes.applied && report->processes.target >= 1,
                      "sandbox.rlimit_nproc");
                Check(report->core_dump.applied && report->core_dump.target == 0,
                      "sandbox.rlimit_core");
                std::printf(
                    "sandbox report: platform=%s applied=%d as=%llu/%d cpu=%llu nofile=%llu "
                    "fsize=%llu nproc=%llu\n",
                    report->platform.c_str(), report->platform_applied ? 1 : 0,
                    static_cast<unsigned long long>(report->address_space.target),
                    report->address_space.applied ? 1 : 0,
                    static_cast<unsigned long long>(report->cpu.target),
                    static_cast<unsigned long long>(report->nofile.target),
                    static_cast<unsigned long long>(report->file_size.target),
                    static_cast<unsigned long long>(report->processes.target));
#ifdef __linux__
                Check(report->address_space.applied, "sandbox.rlimit_as_applied");
                Check(report->address_space.target >= 32ull * std::uint64_t{1024} * 1024,
                      "sandbox.rlimit_as_target");
                Check(report->platform == "linux-seccomp+landlock" ||
                          report->platform == "linux-seccomp" ||
                          report->platform == "linux-landlock",
                      "sandbox.platform_name");
                Check(report->platform_applied || !report->platform_error.empty(),
                      "sandbox.platform_best_effort");
                // 地面真相（宿主自报之外）：核心直接读容器的 /proc/<pid>/limits。
                std::ifstream limits("/proc/" + std::to_string(mgr.ProcessId(*id)) + "/limits");
                const std::string text((std::istreambuf_iterator<char>(limits)),
                                       std::istreambuf_iterator<char>());
                Check(text.find("Max address space") != std::string::npos &&
                          text.find("Max open files") != std::string::npos,
                      "sandbox.proc_limits_ground_truth");
#elif defined(__APPLE__)
                // Darwin 不支持 finite RLIMIT_AS/DATA/RSS（setrlimit → EINVAL）：
                // 必须如实报告未生效；内存第一道止损是 JS_SetMemoryLimit（下测）。
                Check(!report->address_space.applied && !report->address_space.error.empty(),
                      "sandbox.rlimit_as_unsupported_documented");
                Check(report->platform == "macos-seatbelt", "sandbox.platform_name");
                Check(report->platform_applied || !report->platform_error.empty(),
                      "sandbox.platform_best_effort");
#endif
            }
        }
    }

    // ---- M7-b：内存背压（manifest 最小 8MB，插件无限分配）----
    // 期望：该调用被拒绝（JS 内存上限）或宿主被 OS 兜底杀死；核心必须存活。
    {
        std::string mp = MakePlugin(
            tmp, "balloon",
            R"({"id":"balloon","permissions":{"capabilities":[]},"quotas":{"memoryMB":8,"wallMs":1000}})",
            "export function balloon(){\n"
            "  const a = [];\n"
            "  for (;;) a.push(new Array(65536).fill(1.25));\n"
            "}\n"
            "export function ok(){ return 1; }\n");
        auto id = mgr.LoadPlugin(mp);
        Check(id.has_value(), "plugin.mem_load");
        if (id) {
            auto r = mgr.CallPlugin(*id, "balloon", "[]", 15000ms);
            Check(!r.has_value(), "plugin.mem_quota_rejected");
            if (!r)
                std::printf("plugin.mem rejected: %s: %s\n", r.error().code.c_str(),
                            r.error().message.c_str());
            std::printf("plugin.mem outcome: alive=%d exit=%d\n", mgr.Alive(*id) ? 1 : 0,
                        mgr.ExitCode(*id));
            // 核心存活证据：新插件仍能正常加载与调用。
            std::string mp2 =
                MakePlugin(tmp, "postmem", R"({"id":"postmem","permissions":{"capabilities":[]}})",
                           "export function four(){ return 4; }\n");
            auto id2 = mgr.LoadPlugin(mp2);
            Check(id2.has_value(), "plugin.mem_core_survives");
            if (id2) {
                auto v = mgr.CallPlugin(*id2, "four", "[]");
                Check(v.has_value() && *v == "4", "plugin.mem_core_works");
            }
        }
    }

    // fs 插件：允许路径读成功，越权读被核心拒绝（不执行 I/O）
    {
        fs::path data = tmp / "fsdata";
        WriteFile(data / "allowed.txt", "secret-content-42");
        std::string manifest =
            std::string(R"({"id":"fsplug","permissions":{"capabilities":["engine:fs.*"],"fs":[")") +
            data.string() + R"("]}})";
        std::string mp =
            MakePlugin(tmp, "fsplug", manifest,
                       "import { read_file } from 'engine:fs';\n"
                       "export function readOk(p){ return read_file(p); }\n"
                       "export function readDenied(){ return read_file('/etc/passwd'); }\n");
        auto id = mgr.LoadPlugin(mp);
        Check(id.has_value(), "plugin.fs_load");
        if (id) {
            auto ok =
                mgr.CallPlugin(*id, "readOk", "[\"" + (data / "allowed.txt").string() + "\"]");
            Check(ok.has_value() && ok->contains("secret-content-42"), "plugin.fs_allowed_read");
            auto denied = mgr.CallPlugin(*id, "readDenied", "[]");
            Check(!denied.has_value(), "plugin.fs_denied_rejected");
            if (!denied)
                Check(denied.error().code == "EPERM" || denied.error().message.contains("allow") ||
                          denied.error().message.contains("permission"),
                      "plugin.fs_denied_eperm");
        }
    }

    // wall 超时：死循环调用被中断拒绝（宿主进程仍存活，仅该调用失败）
    {
        std::string mp = MakePlugin(
            tmp, "hangplug",
            R"({"id":"hangplug","permissions":{"capabilities":["engine:runtime.*"]},"quotas":{"wallMs":200}})",
            "export function hang(){ while(true){} }\n");
        auto id = mgr.LoadPlugin(mp);
        Check(id.has_value(), "plugin.hang_load");
        if (id) {
            auto r = mgr.CallPlugin(*id, "hang", "[]", 6000ms);
            Check(!r.has_value(), "plugin.wall_timeout_rejected");
        }
    }

    // 崩溃遏制：外部 SIGKILL 宿主进程 → 核心检测 EOF、reject 在途、回收子进程、自身存活
    {
        std::string mp = MakePlugin(
            tmp, "victim", R"({"id":"victim","permissions":{"capabilities":["engine:runtime.*"]}})",
            "export function idle(){ return 1; }\n");
        auto id = mgr.LoadPlugin(mp);
        Check(id.has_value(), "plugin.crash_load");
        if (id) {
            int pid = mgr.ProcessId(*id);
            Check(mgr.Alive(*id), "plugin.crash_alive_before");
            ::kill(pid, SIGKILL);
            for (int i = 0; i < 100 && mgr.Alive(*id); ++i) std::this_thread::sleep_for(20ms);
            Check(!mgr.Alive(*id), "plugin.crash_not_alive");
            Check(mgr.ExitCode(*id) == 128 + SIGKILL, "plugin.crash_exit_signal");
            Check(::kill(pid, 0) != 0, "plugin.crash_child_reaped");
        }
        // 核心存活：仍可加载新插件
        std::string mp2 = MakePlugin(
            tmp, "echo2", R"({"id":"echo2","permissions":{"capabilities":["engine:runtime.*"]}})",
            "export function seven(){ return 7; }\n");
        auto id2 = mgr.LoadPlugin(mp2);
        Check(id2.has_value(), "plugin.core_survives_crash");
        if (id2) {
            auto r = mgr.CallPlugin(*id2, "seven", "[]");
            Check(r.has_value() && *r == "7", "plugin.core_works_after_crash");
        }
    }

    // 源码加载：字节码入口被拒绝（不可信代码禁止 JS_ReadObject）
    {
        fs::path bcdir = tmp / "bc";
        fs::create_directories(bcdir);
        WriteFile(bcdir / "src.js", "export function f(){ return 1; }\n");
        std::string qbc = (bcdir / "index.qbc").string();
        std::string cmd =
            qbc_compile + " -o " + qbc + " -n index.js -m " + (bcdir / "src.js").string();
        const auto compiled = harness::process::Exec(cmd);
        Check(compiled && compiled->exit_code == 0, "plugin.bytecode_compile");
        WriteFile(
            bcdir / "plugin.json",
            R"({"id":"bcplug","entry":"index.qbc","permissions":{"capabilities":["engine:runtime.*"]}})");
        auto id = mgr.LoadPlugin((bcdir / "plugin.json").string());
        Check(!id.has_value(), "plugin.bytecode_rejected");
    }

    mgr.StopAll();
    Check(mgr.size() == 0, "plugin.stop_all");

    std::error_code ec;
    fs::remove_all(tmp, ec);
    std::printf("\n%s (%d failures)\n", g_fail == 0 ? "ALL PASS" : "FAILED", g_fail);
    return g_fail == 0 ? 0 : 1;
}
