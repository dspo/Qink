// M2-c 验收：process（shell exec）机制。重点：stdout/stderr 并发排空捕获、退出码
// （含信号 128+signum）、超时整组 SIGKILL（快速返回 + 后台孙进程一并被杀）、cwd
// 尊重与错误面、大输出（≫ 管道缓冲）排空不死锁、输出 cap、spawn 失败 expected 错误面。
// M8-b：Sandbox 写围栏（writable_roots）——in-root 写放行 / out-of-root 写拒绝 /
// 读越界不约束 / 空 roots 全盘禁写 / Full Access 不约束。
// M13-a：abort 取消——在途 exec 置位共享 AbortState 后整组 SIGKILL、快速返回、
// aborted=true（exit 128+SIGKILL 即证明已 reap，无僵尸）；预置标志立即取消。
#include "harness/process/process.h"

#include <sys/wait.h>
#include <unistd.h>

#include <chrono>
#include <cstdio>
#include <filesystem>
#include <format>
#include <fstream>
#include <iterator>
#include <memory>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using harness::process::Exec;
using harness::process::ExecOptions;
using harness::process::kMaxOutputBytes;

static int g_fail = 0;
static void Check(bool cond, const char *name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// 唯一临时目录（mkdtemp），用完整体回收
static std::string MakeTempDir(const char *tmpl_name) {
    std::string tmpl = (fs::temp_directory_path() / tmpl_name).string() + "-XXXXXX";
    std::vector<char> vbuf(tmpl.begin(), tmpl.end());
    vbuf.push_back('\0');
    const char *d = ::mkdtemp(vbuf.data());
    return d != nullptr ? std::string(d) : std::string();
}

static int64_t ElapsedMs(std::chrono::steady_clock::time_point t0) {
    return std::chrono::duration_cast<std::chrono::milliseconds>(std::chrono::steady_clock::now() -
                                                                 t0)
        .count();
}

int main() {
    // stdout 捕获 + 正常退出
    {
        auto r = Exec("echo hello-tjs");
        Check(r && r->out == "hello-tjs\n" && r->err.empty() && r->exit_code == 0 && !r->timed_out,
              "exec.stdout_capture");
    }
    // 非 0 退出码
    {
        auto r = Exec("exit 3");
        Check(r && r->exit_code == 3 && !r->timed_out, "exec.exit_code");
    }
    // stderr 捕获（双管道并发排空，交叉写不串流）
    {
        auto r = Exec("echo out-a; echo err-a 1>&2; echo out-b; echo err-b 1>&2");
        Check(r && r->out == "out-a\nout-b\n" && r->err == "err-a\nerr-b\n" && r->exit_code == 0,
              "exec.stderr_capture");
    }
    // 信号终止 → 128+signum（SIGKILL=9 → 137）
    {
        auto r = Exec("kill -9 $$");
        Check(r && r->exit_code == 128 + SIGKILL, "exec.signal_exit_code");
    }
    // 超时：整组 SIGKILL，timedOut=true，快速返回（不等 30s）
    {
        const auto t0 = std::chrono::steady_clock::now();
        auto r = Exec("sleep 30", ExecOptions{.cwd = {},
                                              .timeout = std::chrono::milliseconds(200),
                                              .writable_roots = {},
                                              .abort_flag = {}});
        const int64_t ms = ElapsedMs(t0);
        Check(r && r->timed_out && ms < 5000, "exec.timeout_kill_fast");
    }
    // 超时杀整组：后台孙进程的 marker 不得落盘（pgid == pid，kill(-pgid) 覆盖孙进程）
    {
        const std::string dir = MakeTempDir("tjs-process-tree");
        const std::string marker = dir + "/grandchild-survived";
        const std::string cmd = "sh -c 'sleep 2; touch " + marker + "' & sleep 30";
        auto r = Exec(cmd, ExecOptions{.cwd = {},
                                       .timeout = std::chrono::milliseconds(400),
                                       .writable_roots = {},
                                       .abort_flag = {}});
        std::this_thread::sleep_for(std::chrono::milliseconds(2500));  // 等过孙进程计划写点
        std::error_code ec;
        Check(r && r->timed_out && !fs::exists(marker, ec), "exec.tree_kill_covers_grandchildren");
        fs::remove_all(dir, ec);
    }
    // 正常退出不误杀后台存活孙进程（非超时路径：守卫解武，孙进程按 shell 语义存活）
    {
        const std::string dir = MakeTempDir("tjs-process-bg");
        const std::string marker = dir + "/bg-survived";
        auto r = Exec("sleep 0; true; (sleep 1; touch " + marker + ") & true");
        std::this_thread::sleep_for(std::chrono::milliseconds(2000));
        std::error_code ec;
        Check(r && r->exit_code == 0 && fs::exists(marker, ec),
              "exec.normal_exit_leaves_detached_bg");
        fs::remove_all(dir, ec);
    }
    // cwd 尊重：pwd 输出 = 归一化后的目录（macOS /tmp 符号链接经 weakly_canonical 归一）
    {
        const std::string dir = MakeTempDir("tjs-process-cwd");
        std::error_code ec;
        auto r = Exec("pwd", ExecOptions{.cwd = dir, .writable_roots = {}, .abort_flag = {}});
        const std::string canon = fs::weakly_canonical(dir, ec).string();
        Check(r && r->out == canon + "\n", "exec.cwd_respected");
        fs::remove_all(dir, ec);
    }
    // cwd 不是目录 → spawn 错误面（expected 错误，不产子进程）
    {
        auto r =
            Exec("echo hi",
                 ExecOptions{.cwd = "/no/such/dir-tjs", .writable_roots = {}, .abort_flag = {}});
        Check(!r && r.error().contains("not a directory"), "exec.cwd_error");
    }
    // 大输出（2MB ≫ 64KiB 管道缓冲）：并发排空不死锁、完整
    {
        auto r = Exec("yes tjs 2>/dev/null | head -c 2000000");
        Check(r && r->out.size() == 2000000 && r->out.starts_with("tjs") && r->exit_code == 0,
              "exec.big_output_drain");
    }
    // 双流大输出（stdout+stderr 同时灌，验证两管道各自排空）
    {
        auto r =
            Exec("yes out 2>/dev/null | head -c 1500000 & yes err | head -c 1500000 1>&2; wait");
        Check(r && r->out.size() == 1500000 && r->err.size() == 1500000 &&
                  r->out.starts_with("out") && r->err.starts_with("err"),
              "exec.both_streams_drain");
    }
    // 输出 cap：超 10MiB 侧不再积累（管道仍排空），正常收尾
    {
        auto r = Exec("yes tjs 2>/dev/null | head -c 12000000");
        Check(r && r->out.size() == kMaxOutputBytes && r->exit_code == 0, "exec.output_cap");
    }
    // 命令不存在 → sh 报错走 stderr + 127（shell 语义，非 spawn 错误）
    {
        auto r = Exec("tjs-no-such-binary-xyz");
        Check(r && r->exit_code == 127 && !r->err.empty(), "exec.command_not_found_127");
    }

    // ---- 取消（M13-a）：共享 AbortState 置位 → 整组 SIGKILL + reap，远早于 timeout ----
    {
        auto flag = std::make_shared<harness::AbortState>();
        std::jthread killer([flag] {
            std::this_thread::sleep_for(std::chrono::milliseconds(200));
            flag->aborted.store(true);
        });
        const auto t0 = std::chrono::steady_clock::now();
        auto r = Exec("sleep 30", ExecOptions{.cwd = {},
                                              .timeout = std::chrono::milliseconds(30000),
                                              .writable_roots = {},
                                              .abort_flag = flag});
        const int64_t ms = ElapsedMs(t0);
        // 128+SIGKILL 证明子进程确被 SIGKILL 且已被 waitpid reap（无僵尸）；
        // 快速返回证明短路了 30s timeout。
        Check(r && r->aborted && !r->timed_out && r->exit_code == 128 + SIGKILL && ms < 5000,
              "exec.abort_kills_fast_and_reaps");
    }
    // 已置位的标志：不产子进程，立即返回 aborted（取消后命令不再执行）
    {
        auto flag = std::make_shared<harness::AbortState>();
        flag->aborted.store(true);
        const std::string dir = MakeTempDir("tjs-process-abort-preset");
        const std::string marker = dir + "/ran";
        const auto t0 = std::chrono::steady_clock::now();
        auto r =
            Exec("touch '" + marker + "'", ExecOptions{.cwd = {},
                                                       .timeout = std::chrono::milliseconds(30000),
                                                       .writable_roots = {},
                                                       .abort_flag = flag});
        std::error_code ec;
        Check(r && r->aborted && ElapsedMs(t0) < 1000 && !fs::exists(marker, ec),
              "exec.abort_preset_flag_no_spawn");
        fs::remove_all(dir, ec);
    }
    // 取消杀整组：后台孙进程的 marker 不得落盘（与 timeout 同一 kill(-pgid) 路径）
    {
        const std::string dir = MakeTempDir("tjs-process-abort-tree");
        const std::string marker = dir + "/grandchild-survived";
        auto flag = std::make_shared<harness::AbortState>();
        std::jthread killer([flag] {
            std::this_thread::sleep_for(std::chrono::milliseconds(200));
            flag->aborted.store(true);
        });
        const std::string cmd = "sh -c 'sleep 2; touch " + marker + "' & sleep 30";
        auto r = Exec(cmd, ExecOptions{.cwd = {},
                                       .timeout = std::chrono::milliseconds(30000),
                                       .writable_roots = {},
                                       .abort_flag = flag});
        std::this_thread::sleep_for(std::chrono::milliseconds(2500));  // 等过计划写点
        std::error_code ec;
        Check(r && r->aborted && !fs::exists(marker, ec),
              "exec.abort_tree_kill_covers_grandchildren");
        fs::remove_all(dir, ec);
    }
    // 无 abort_flag：既有行为不变（超时语义仍是 timedOut 而非 aborted）
    {
        auto r = Exec("sleep 30", ExecOptions{.cwd = {},
                                              .timeout = std::chrono::milliseconds(200),
                                              .writable_roots = {},
                                              .abort_flag = {}});
        Check(r && r->timed_out && !r->aborted, "exec.no_flag_keeps_timeout_semantics");
    }

    // ---- Sandbox 访问模式（M8-b）：写围栏（macOS seatbelt / Linux landlock）----
    {
        if (!harness::process::SandboxConfinementAvailable()) {
            std::printf("SKIP process.sandbox_* (platform confinement unavailable)\n");
        } else {
            const std::string dir = MakeTempDir("tjs-process-sandbox");
            const std::string root = dir + "/writable";
            std::error_code ec;
            fs::create_directories(root, ec);
            const std::string inside = root + "/inside.txt";
            const std::string outside = dir + "/outside.txt";
            const ExecOptions conf = ExecOptions{
                .cwd = dir, .writable_roots = std::vector<std::string>{root}, .abort_flag = {}};

            // in-root 写放行（且 stdout 照常捕获）
            auto rin = Exec("printf sandbox-ok > '" + inside + "'; cat '" + inside + "'", conf);
            Check(rin && rin->exit_code == 0 && rin->out == "sandbox-ok" && fs::exists(inside, ec),
                  "exec.sandbox_write_inside_root_allowed");

            // out-of-root 写拒绝（root 的父目录也不放行）且文件不落盘
            auto rout = Exec("printf denied > '" + outside + "'", conf);
            Check(rout && rout->exit_code != 0 && !fs::exists(outside, ec),
                  "exec.sandbox_write_outside_denied");

            // Full Access（无 writable_roots）同命令成功（缺省行为不变）
            auto rfull = Exec("printf allowed > '" + outside + "'",
                              ExecOptions{.cwd = dir, .writable_roots = {}, .abort_flag = {}});
            Check(rfull && rfull->exit_code == 0 && fs::exists(outside, ec),
                  "exec.full_access_write_outside_allowed");

            // 读面不约束：root 外的文件仍可读
            auto rread = Exec("cat '" + outside + "'", conf);
            Check(rread && rread->exit_code == 0 && rread->out == "allowed",
                  "exec.sandbox_read_outside_allowed");

            // 空 roots = 全盘禁写（fail-closed，不因空表退化为不约束）
            auto rempty = Exec(
                "printf nope > '" + inside + "'",
                ExecOptions{
                    .cwd = dir, .writable_roots = std::vector<std::string>{}, .abort_flag = {}});
            std::ifstream preserved(inside);
            const std::string kept((std::istreambuf_iterator<char>(preserved)),
                                   std::istreambuf_iterator<char>());
            Check(rempty && rempty->exit_code != 0 && kept == "sandbox-ok",
                  "exec.sandbox_empty_roots_denies_all_writes");

            fs::remove_all(dir, ec);
        }
    }

    std::printf("%s\n", g_fail == 0 ? "ALL PASS" : "FAILED");
    return g_fail == 0 ? 0 : 1;
}
