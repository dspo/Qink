// shell 执行原语实现。接口与契约见 process.h（移植  core/env.rs exec_at 的
// 进程组 / 超时 / 双管道并发排空语义，POSIX fork+exec 落地）。无可捕获异常，
// 错误一律 std::expected / std::string（std::format 拼装）。
#include "harness/process/process.h"

#include "harness/process/posix.h"

#include <poll.h>
#include <signal.h>
#include <sys/wait.h>
#include <unistd.h>

#include <algorithm>
#include <array>
#include <cerrno>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <filesystem>
#include <format>
#include <string_view>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#if defined(__linux__)
#include <fcntl.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#if __has_include(<linux/landlock.h>)
#include <linux/landlock.h>
#define HARNESS_HAS_LANDLOCK 1
#endif
#endif

namespace harness::process {

namespace {

namespace fs = std::filesystem;

using detail::ExitCodeFromStatus;
using detail::Fd;
using detail::KillGroup;
using detail::WriteChildErr;

// RAII 进程组守卫（移植  TreeKillGuard）：武装期间析构（任何早退路径）→
// 整组 SIGKILL + reap，杜绝失控子进程与僵尸；正常 reap 后解武。
class TreeKillGuard {
public:
    explicit TreeKillGuard(pid_t pid) : pid_(pid) {}
    ~TreeKillGuard() {
        if (pid_ <= 0) return;
        KillGroup(pid_);
        int status = 0;
        ::waitpid(pid_, &status, 0);  // SIGKILL 必死，即刻返回；已 reap 则 ECHILD 直接过
    }
    void Defuse() { pid_ = 0; }

private:
    pid_t pid_;
};

// ---- Sandbox（M8-b）写围栏：平台 confinement 的预检 / 参数准备 ----
// 共同前提：所有会分配内存的准备工作都在 fork 前完成；子进程只做 syscall + execv
// （多线程进程 fork 后的子进程只能调用 async-signal-safe 函数）。

#if defined(__APPLE__)
// seatbelt（sandbox-exec）：deny-default 基座 + 每个 writable root 一条 file-write*
// 放行。基座允许读（本里程碑只守写）、子进程派生、/dev/null、sysctl 与平台偏好 IPC；
// 网络不设围栏（Sandbox 的语义是文件写约束，不是网络隔离）。
constexpr const char* kSandboxExecPath = "/usr/bin/sandbox-exec";

constexpr const char* kSeatbeltBase = R"((version 1)
(deny default)
(allow process-exec)
(allow process-fork)
(allow signal (target same-sandbox))
(allow process-info* (target same-sandbox))
(allow file-read*)
(allow file-write-data (require-all (path "/dev/null") (vnode-type CHARACTER-DEVICE)))
(allow sysctl-read)
(allow mach-lookup
  (global-name "com.apple.cfprefsd.daemon")
  (global-name "com.apple.cfprefsd.agent")
  (local-name "com.apple.cfprefsd.agent"))
(allow user-preference-read)
(allow network-outbound)
(allow network-inbound)
(allow system-socket (socket-domain AF_UNIX))
(allow network-bind (local unix-socket))
(allow network-outbound (remote unix-socket))
)";

// XPC 服务启动保持关闭（deny-default 之上的显式收口；写在放行之后，seatbelt 取最后匹配）。
constexpr const char* kSeatbeltFinalDenies = R"((deny mach-lookup (xpc-service-name-prefix ""))
)";

// seatbelt 文法字符串转义：反斜杠与双引号。roots 来自会话配置（可信调用方），
// 这里只保证 profile 文法不被破坏，不承担权限判断。
[[nodiscard]] std::string SeatbeltQuote(std::string_view text) {
    std::string out;
    out.reserve(text.size() + 8);
    for (const char c : text) {
        if (c == '\\' || c == '"') out.push_back('\\');
        out.push_back(c);
    }
    return out;
}

// 每个 root：file-write* 放行整棵子树；边界目录自身禁止 rename/unlink（否则边界
// 可从策略名下挪走）。
[[nodiscard]] std::string BuildSeatbeltProfile(const std::vector<std::string>& roots) {
    std::string profile = kSeatbeltBase;
    for (const std::string& root : roots) {
        const std::string quoted = SeatbeltQuote(root);
        profile += "(allow file-write* (subpath \"" + quoted + "\"))\n";
        profile += "(deny file-write-unlink (require-all (literal \"" + quoted +
                   "\") (vnode-type DIRECTORY)))\n";
    }
    profile += kSeatbeltFinalDenies;
    return profile;
}
#endif  // __APPLE__

#if defined(__linux__) && defined(HARNESS_HAS_LANDLOCK)
// landlock ABI 版本（LANDLOCK_CREATE_RULESET_VERSION）；<0 = 内核不支持。
[[nodiscard]] long LandlockAbi() {
    return ::syscall(__NR_landlock_create_ruleset, nullptr, 0, LANDLOCK_CREATE_RULESET_VERSION);
}

// 建「只 handle 写类权利」的 landlock ruleset，并为每个 root 加 path_beneath 规则：
// roots 子树可写，其余 handled 权利一律拒绝；读/执行不 handle（保持广域）。
// 规则在 fork 前建好（需要 open + 分配），子进程只做 restrict syscall。
[[nodiscard]] std::expected<int, std::string> PrepareLandlock(
    const std::vector<std::string>& roots) {
    const long abi = LandlockAbi();
    if (abi < 1) {
        return std::unexpected(std::format(
            "sandbox: landlock unavailable ({})",
            abi < 0 ? std::strerror(errno) : "no ABI"));
    }
    std::uint64_t handled = LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |
                            LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
                            LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG |
                            LANDLOCK_ACCESS_FS_MAKE_SOCK | LANDLOCK_ACCESS_FS_MAKE_FIFO |
                            LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM;
#ifdef LANDLOCK_ACCESS_FS_REFER
    if (abi >= 2) handled |= LANDLOCK_ACCESS_FS_REFER;
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
    if (abi >= 3) handled |= LANDLOCK_ACCESS_FS_TRUNCATE;
#endif
    struct landlock_ruleset_attr attr {};
    attr.handled_access_fs = handled;
    const int ruleset =
        static_cast<int>(::syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0));
    if (ruleset < 0) {
        return std::unexpected(std::format("sandbox: landlock_create_ruleset: {}",
                                           std::strerror(errno)));
    }
    // path_beneath 规则；access 必须是 handled 的子集。
    const auto add_rule = [&](const std::string& path, std::uint64_t access) -> std::string {
        const int fd = ::open(path.c_str(), O_PATH | O_CLOEXEC);
        if (fd < 0) return std::format("open {}: {}", path, std::strerror(errno));
        struct landlock_path_beneath_attr rule {};
        rule.allowed_access = access;
        rule.parent_fd = fd;
        const int rc = static_cast<int>(::syscall(__NR_landlock_add_rule, ruleset,
                                                  LANDLOCK_RULE_PATH_BENEATH, &rule, 0));
        const int saved = errno;
        ::close(fd);
        if (rc != 0) return std::format("landlock_add_rule {}: {}", path, std::strerror(saved));
        return {};
    };
    for (const std::string& root : roots) {
        if (const std::string error = add_rule(root, handled); !error.empty()) {
            ::close(ruleset);
            return std::unexpected("sandbox: " + error);
        }
    }
    // 丢弃输出写 /dev/null 是 shell 常规；它是字符设备，WRITE_FILE 也要放行。
    // 缺失（异常环境）只让该用法失败，不判沙箱初始化失败。
    (void)add_rule("/dev/null", LANDLOCK_ACCESS_FS_WRITE_FILE);
    return ruleset;
}
#endif  // __linux__ && HARNESS_HAS_LANDLOCK

}  // namespace

bool SandboxConfinementAvailable() {
#if defined(__APPLE__)
    return ::access(kSandboxExecPath, X_OK) == 0;
#elif defined(__linux__) && defined(HARNESS_HAS_LANDLOCK)
    return LandlockAbi() >= 1;
#else
    return false;
#endif
}

std::expected<ExecResult, std::string> Exec(const std::string& command,
                                            const ExecOptions& options) {
    // 已取消：不产子进程（取消后立即失败，命令不产生任何副作用；exit_code 无进程 → -1）
    if (options.abort_flag && options.abort_flag->aborted.load(std::memory_order_relaxed)) {
        ExecResult cancelled;
        cancelled.aborted = true;
        cancelled.exit_code = -1;
        return cancelled;
    }

    // cwd 预检（spawn 错误面：fork 前失败 → 直接错误，不产子进程）
    if (!options.cwd.empty()) {
        std::error_code ec;
        if (ec || !fs::is_directory(options.cwd, ec)) {
            return std::unexpected(std::format("exec: cwd is not a directory: {}", options.cwd));
        }
    }

    // ---- Sandbox 预检与 exec 参数准备（fork 前完成所有分配：子进程只做 syscall/exec）----
    std::vector<std::string> exec_argv_storage;
    std::vector<char*> exec_argv;
    Fd landlock_ruleset;
    if (options.writable_roots.has_value()) {
        // roots 归一：weakly_canonical（已存在前缀解析 symlink，/tmp → /private/tmp 等），
        // 保证围栏比较的是真实路径；去重保持配置序。
        std::vector<std::string> roots;
        for (const std::string& raw : *options.writable_roots) {
            std::error_code ec;
            const std::string canon = fs::weakly_canonical(fs::path{raw}, ec).string();
            if (ec) {
                return std::unexpected(
                    std::format("sandbox: canonicalize writable root {}: {}", raw, ec.message()));
            }
            if (std::find(roots.begin(), roots.end(), canon) == roots.end()) roots.push_back(canon);
        }
#if defined(__APPLE__)
        if (!SandboxConfinementAvailable()) {
            return std::unexpected(std::format(
                "sandbox: platform confinement unavailable ({} not executable)",
                kSandboxExecPath));
        }
        exec_argv_storage = {kSandboxExecPath, "-p", BuildSeatbeltProfile(roots), "--",
                             "/bin/sh", "-c", command};
#elif defined(__linux__) && defined(HARNESS_HAS_LANDLOCK)
        auto prepared = PrepareLandlock(roots);
        if (!prepared) return std::unexpected(prepared.error());
        landlock_ruleset.reset(*prepared);
#else
        return std::unexpected(
            "sandbox: platform confinement unavailable on this OS (no seatbelt/landlock)");
#endif
        if (!exec_argv_storage.empty()) {
            exec_argv.reserve(exec_argv_storage.size() + 1);
            for (std::string& arg : exec_argv_storage) exec_argv.push_back(arg.data());
            exec_argv.push_back(nullptr);
        }
    }

    int out_fds[2];
    int err_fds[2];
    if (::pipe(out_fds) != 0) {
        return std::unexpected(std::format("exec: pipe: {}", std::strerror(errno)));
    }
    if (::pipe(err_fds) != 0) {
        ::close(out_fds[0]);
        ::close(out_fds[1]);
        return std::unexpected(std::format("exec: pipe: {}", std::strerror(errno)));
    }
    Fd out_read(out_fds[0]);
    Fd out_write(out_fds[1]);
    Fd err_read(err_fds[0]);
    Fd err_write(err_fds[1]);

    const pid_t pid = ::fork();
    if (pid < 0) {
        return std::unexpected(std::format("exec: fork: {}", std::strerror(errno)));
    }
    if (pid == 0) {
        // ---- 子进程：新会话（自成进程组，整组可杀）→ 平台写围栏 → dup2 → chdir → exec ----
        ::setsid();
        if (options.writable_roots.has_value()) {
#if defined(__linux__) && defined(HARNESS_HAS_LANDLOCK)
            int ruleset = landlock_ruleset.get();
            if (::prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
                WriteChildErr("sh: sandbox no_new_privs failed, errno=");
                ::_exit(127);
            }
            if (::syscall(__NR_landlock_restrict_self, ruleset, 0) != 0) {
                WriteChildErr("sh: landlock_restrict_self failed, errno=");
                ::_exit(127);
            }
            ::close(ruleset);
#endif
            // macOS：exec_argv_storage 已指向 sandbox-exec（seatbelt 在它启动时施加）。
        }
        if (!options.cwd.empty() && ::chdir(options.cwd.c_str()) != 0) {
            WriteChildErr("sh: chdir failed, errno=");
            ::_exit(127);
        }
        if (::dup2(out_write.get(), STDOUT_FILENO) < 0 ||
            ::dup2(err_write.get(), STDERR_FILENO) < 0) {
            WriteChildErr("sh: dup2 failed, errno=");
            ::_exit(127);
        }
        out_read.reset();
        out_write.reset();
        err_read.reset();
        err_write.reset();
        if (!exec_argv.empty()) {
            ::execv(exec_argv[0], exec_argv.data());
            WriteChildErr("sh: exec sandbox wrapper failed, errno=");  // 仅 exec 失败才到达
            ::_exit(127);
        }
        ::execl("/bin/sh", "sh", "-c", command.c_str(), static_cast<char*>(nullptr));
        WriteChildErr("sh: exec /bin/sh failed, errno=");  // 仅 exec 失败才到达
        ::_exit(127);
    }

    // ---- 父进程：关写端（EOF 语义归子进程侧）→ 守卫武装 → 排空 → kill → reap ----
    landlock_ruleset.reset();  // 子进程已继承自己的副本；父侧不再需要
    out_write.reset();
    err_write.reset();
    TreeKillGuard guard(pid);

    ExecResult res;
    bool timed_out = false;
    bool aborted = false;
    bool out_open = true;
    bool err_open = true;
    const auto deadline = std::chrono::steady_clock::now() + options.timeout;
    // SIGKILL 后等 EOF 的宽限（进程组死透 → 管道断；异常路径下保证 Exec 必然返回）
    constexpr int kKillGraceMs = 5000;
    // 取消轮询粒度：abort_flag 由其他线程置位（无 wakeup fd），poll 等待窗口封顶到该
    // 粒度以感知取消；未给 abort_flag 时无额外轮询（wait_ms 仍由 deadline 决定）。
    constexpr int kAbortPollMs = 25;
    std::array<char, 65536> buf{};

    while (out_open || err_open) {
        if (!aborted && options.abort_flag &&
            options.abort_flag->aborted.load(std::memory_order_relaxed)) {
            aborted = true;
            KillGroup(pid);  // 与超时同路径：整组 SIGKILL（含后台孙进程）
        }

        int wait_ms = kKillGraceMs;
        if (!timed_out && !aborted) {
            const auto remain = std::chrono::duration_cast<std::chrono::milliseconds>(
                deadline - std::chrono::steady_clock::now());
            if (remain.count() <= 0) {
                timed_out = true;
                KillGroup(pid);
            } else {
                wait_ms = static_cast<int>(remain.count());
                if (options.abort_flag && wait_ms > kAbortPollMs) wait_ms = kAbortPollMs;
            }
        }

        pollfd fds[2];
        nfds_t n = 0;
        if (out_open) fds[n++] = {out_read.get(), POLLIN, 0};
        if (err_open) fds[n++] = {err_read.get(), POLLIN, 0};
        const int ready = ::poll(fds, n, wait_ms);
        if (ready < 0) {
            if (errno == EINTR) continue;
            return std::unexpected(std::format("exec: poll: {}", std::strerror(errno)));
            // guard 未解武 → 析构整组 SIGKILL + reap（RAII 兜底）
        }
        for (nfds_t i = 0; i < n && ready > 0; ++i) {
            if (fds[i].revents == 0) continue;
            // POLLIN/POLLHUP 都可能带残留数据：blocking fd 且 poll 已就绪，单次 read
            // 必得数据或 EOF；读到数据即回 poll（慢写手不阻塞，排空权交还 poll）。
            const bool is_out = fds[i].fd == out_read.get();
            const ssize_t got = ::read(fds[i].fd, buf.data(), buf.size());
            if (got > 0) {
                auto& sink = is_out ? res.out : res.err;
                if (sink.size() < kMaxOutputBytes) {
                    const size_t take = std::min(static_cast<size_t>(got),
                                                 kMaxOutputBytes - sink.size());
                    sink.append(buf.data(), take);
                }  // 超 cap：不再积累（管道仍被排空，子进程不会写阻塞）
            } else if (got == 0 || errno != EINTR) {
                if (is_out) {
                    out_open = false;
                } else {
                    err_open = false;
                }
            }  // EINTR：本轮放弃，下轮 poll 重来
        }
    }

    // ---- reap：EOF（子进程死透）或 SIGKILL 后必死；先 WNOHANG 轮等再阻塞兜底 ----
    int status = 0;
    if (timed_out || aborted) {
        for (int i = 0; i < 100; ++i) {
            const pid_t w = ::waitpid(pid, &status, WNOHANG);
            if (w == pid || (w < 0 && errno != EINTR)) break;
            std::this_thread::sleep_for(std::chrono::milliseconds(10));
        }
    }
    ::waitpid(pid, &status, 0);  // 已 reap 则 ECHILD 即刻返回，status 保持首次结果
    guard.Defuse();              // 正常收尾：解武（早退路径由守卫兜底）

    res.exit_code = ExitCodeFromStatus(status);
    res.timed_out = timed_out;
    res.aborted = aborted;
    return res;
}

}  // namespace harness::process
