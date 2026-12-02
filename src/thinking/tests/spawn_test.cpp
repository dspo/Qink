// M15-a 验收：长活子进程机制（spawn.h/.cpp）。重点：行式 stdin/stdout 往返（含空行、
// 超长行跨 chunk）、EOF → readLine null、自然退出码、kill 整组（含孙进程）快速返回 +
// reap（无僵尸）、cwd 尊重与错误面、已 reap 后写 stdin 为错误而非 SIGPIPE 杀进程、
// reap 后 pid 不再被 kill（幂等）。
#include "harness/harness.h"
#include "harness/process/spawn.h"

#include <sys/wait.h>
#include <unistd.h>

#include <array>
#include <cerrno>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace fs = std::filesystem;
using harness::process::SpawnOptions;
using harness::process::SpawnedProcess;

static int g_fail = 0;
static void Check(bool cond, const char* name) {
    std::printf("%s %s\n", cond ? "PASS" : "FAIL", name);
    if (!cond) ++g_fail;
}

// 唯一临时目录（mkdtemp），用完整体回收
static std::string MakeTempDir(const char* tmpl_name) {
    std::string tmpl = (fs::temp_directory_path() / tmpl_name).string() + "-XXXXXX";
    std::vector<char> vbuf(tmpl.begin(), tmpl.end());
    vbuf.push_back('\0');
    const char* d = ::mkdtemp(vbuf.data());
    return d != nullptr ? std::string(d) : std::string();
}

// stdout 行读取器：跨多次 Read 保留残行（行边界可跨 pipe 读取块）。
class LineReader {
public:
    explicit LineReader(SpawnedProcess& proc) : proc_(proc) {}

    // 外层 nullopt = IO 错误；内层 nullopt = EOF。
    std::optional<std::optional<std::string>> Next() {
        for (;;) {
            if (const std::size_t nl = buffer_.find('\n'); nl != std::string::npos) {
                std::string line = buffer_.substr(0, nl);
                buffer_.erase(0, nl + 1);
                return std::optional<std::string>(std::move(line));
            }
            auto ready = proc_.WaitReadable(std::chrono::seconds(5));
            if (!ready) return std::nullopt;
            if (!*ready) continue;  // 无数据：继续等（测试级超时由 ctest 兜底）
            std::array<char, 4096> buf{};
            auto got = proc_.Read(buf);
            if (!got) return std::nullopt;
            if (*got == 0) {
                if (buffer_.empty()) return std::optional<std::string>(std::nullopt);
                std::string line = std::move(buffer_);  // 末尾无换行的残行仍是一行
                buffer_.clear();
                return std::optional<std::string>(std::move(line));
            }
            buffer_.append(buf.data(), *got);
        }
    }

private:
    SpawnedProcess& proc_;
    std::string buffer_;
};

static std::string ReadOne(SpawnedProcess& proc) {
    LineReader reader(proc);
    auto line = reader.Next();
    return line && *line ? **line : std::string();
}

int main() {
    constexpr const char* kEchoLoop =
        R"(while IFS= read -r l; do printf '%s\n' "$l"; done)";

    // 行式往返：普通 / 自带换行 / 空行
    {
        auto proc = SpawnedProcess::Spawn(kEchoLoop);
        Check(proc && (*proc)->pid() > 0, "spawn.pid");
        if (proc) {
            LineReader reader(**proc);
            Check((*proc)->WriteLine("alpha").has_value(), "spawn.write");
            Check((*proc)->WriteLine("beta\n").has_value(), "spawn.write_trailing_newline");
            Check((*proc)->WriteLine("").has_value(), "spawn.write_empty_line");
            const auto l1 = reader.Next();
            const auto l2 = reader.Next();
            const auto l3 = reader.Next();
            Check(l1 && *l1 && **l1 == "alpha" && l2 && *l2 && **l2 == "beta" && l3 && *l3 &&
                      (**l3).empty(),
                  "spawn.readline_roundtrip");
        }
    }

    // 超长行（跨多个 4KiB 读取块）
    {
        auto proc = SpawnedProcess::Spawn(kEchoLoop);
        std::string long_line(100 * 1024, 'x');
        const bool wrote = proc && (*proc)->WriteLine(long_line).has_value();
        const std::string echoed = proc ? ReadOne(**proc) : std::string();
        Check(wrote && echoed == long_line, "spawn.long_line_roundtrip");
    }

    // EOF：关闭 stdin → 子进程读循环结束 → stdout EOF → null；自然退出码 0
    {
        auto proc = SpawnedProcess::Spawn(kEchoLoop);
        if (proc) {
            LineReader reader(**proc);
            const bool wrote = (*proc)->WriteLine("last").has_value();
            const auto line = reader.Next();
            (*proc)->CloseStdin();  // 子进程 read → EOF → 退出
            const auto eof = reader.Next();
            const int code = (*proc)->WaitForExit();
            Check(wrote && line && *line && **line == "last" && eof && !*eof && code == 0,
                  "spawn.eof_null_and_natural_exit");
            // 已 reap：waitpid 返回 ECHILD（无僵尸），Kill 幂等且不再发信号
            int status = 0;
            const pid_t w = ::waitpid((*proc)->pid(), &status, WNOHANG);
            (*proc)->Kill();
            Check(w == -1 && errno == ECHILD, "spawn.no_zombie_after_reap");
            Check((*proc)->TryReap() == std::optional<int>(0), "spawn.try_reap_cached");
        } else {
            Check(false, "spawn.eof_null_and_natural_exit");
        }
    }

    // 自然退出码：printf 两行无尾换行 + exit 7
    {
        auto proc = SpawnedProcess::Spawn("printf 'one\\ntwo'; exit 7");
        bool lines_ok = false;
        int code = -2;
        if (proc) {
            LineReader reader(**proc);
            const auto one = reader.Next();
            const auto two = reader.Next();
            const auto eof = reader.Next();
            code = (*proc)->WaitForExit();
            lines_ok = one && *one && **one == "one" && two && *two && **two == "two" && eof &&
                       !*eof;
        }
        Check(lines_ok && code == 7, "spawn.exit_code_and_final_partial_line");
    }

    // kill 整组：快速返回、退出码 128+SIGKILL、孙进程不得存活
    {
        const std::string dir = MakeTempDir("tjs-spawn-tree");
        const std::string marker = dir + "/grandchild-survived";
        auto proc = SpawnedProcess::Spawn(
            "(sleep 2; touch '" + marker + "') & echo started; wait");
        bool started = false;
        int code = -2;
        if (proc) {
            started = ReadOne(**proc) == "started";
            const auto t0 = std::chrono::steady_clock::now();
            (*proc)->Kill();
            code = (*proc)->WaitForExit();
            const auto elapsed = std::chrono::steady_clock::now() - t0;
            Check(elapsed < std::chrono::seconds(5), "spawn.kill_fast");
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(2500));  // 等过孙进程计划写点
        std::error_code ec;
        const bool survived = fs::exists(marker, ec);
        Check(started && code == 128 + SIGKILL && !survived, "spawn.kill_group_covers_children");
        fs::remove_all(dir, ec);
    }

    // cwd 尊重 + cwd 非目录错误面
    {
        const std::string dir = MakeTempDir("tjs-spawn-cwd");
        std::error_code ec;
        auto proc = SpawnedProcess::Spawn("pwd", SpawnOptions{.cwd = dir});
        const std::string canon = fs::weakly_canonical(dir, ec).string();
        const std::string out = proc ? ReadOne(**proc) : std::string();
        const int code = proc ? (*proc)->WaitForExit() : -2;
        Check(out == canon && code == 0, "spawn.cwd_respected");
        auto bad = SpawnedProcess::Spawn("echo hi", SpawnOptions{.cwd = "/no/such/dir-tjs"});
        Check(!bad && bad.error().find("not a directory") != std::string::npos,
              "spawn.cwd_error");
        fs::remove_all(dir, ec);
    }

    // 写已退出进程 stdin：EPIPE 错误面（SIGPIPE 被屏蔽/消费，测试进程不被打死）
    {
        auto proc = SpawnedProcess::Spawn("true");
        int code = -2;
        if (proc) code = (*proc)->WaitForExit();
        bool errored = false;
        if (proc) errored = !(*proc)->WriteLine("late").has_value();
        Check(code == 0 && errored, "spawn.write_after_exit_epipe");
        if (proc) (*proc)->CloseStdin();
        Check(proc && !(*proc)->WriteLine("closed").has_value(), "spawn.write_after_close");
    }

    // 命令不存在：shell 语义 127（非 spawn 错误）
    {
        auto proc = SpawnedProcess::Spawn("tjs-no-such-binary-xyz");
        const int code = proc ? (*proc)->WaitForExit() : -2;
        Check(code == 127, "spawn.command_not_found_127");
    }

    // JS 绑定 + Worker 池 drain：句柄参与会话生命周期，finalizer kill+join；
    // 池 Worker 回收后 JS_FreeRuntime 的 gc_obj_list 断言覆盖泄漏。
    {
        harness::EngineOptions options;
        options.worker_count = 1;
        harness::Engine engine(options);
        const std::string src = R"(import { spawn } from "engine:process";
const p = spawn(`while IFS= read -r l; do printf '%s\n' "$l"; done`);
p.write("pool");
const line = await p.readLine();
p.kill();
const code = await p.exited;
if (line !== "pool" || code !== 137) throw new Error("spawn pool selfcheck failed");
)";
        const harness::RunResult r = engine.EvalModule(src, "spawn_pool_selftest.js");
        Check(r.ok && !r.cancelled, "spawn.pool_session_drain");
    }

    std::printf("%s\n", g_fail == 0 ? "ALL PASS" : "FAILED");
    return g_fail == 0 ? 0 : 1;
}
