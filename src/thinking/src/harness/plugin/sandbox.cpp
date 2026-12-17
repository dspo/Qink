// OS 级插件宿主沙箱实现（M7-b，architecture.md §15.4）。
//
// 设计原则：rlimits 是保证层（低开销、跨平台），平台沙箱是增强层（best-effort）。
// 任何一项失败只记录原因，绝不让宿主启动失败——插件隔离的底线仍是「独立进程 +
// 无原生能力 + 核心侧 manifest 强制」，沙箱是额外的硬兜底。
#include "harness/plugin/sandbox.h"

#include <sys/resource.h>

#include <algorithm>
#include <cerrno>
#include <cstddef>
#include <cstdio>
#include <cstring>
#include <format>
#include <initializer_list>
#include <limits>
#include <string>
#include <vector>

#if defined(__APPLE__) && __has_include(<sandbox.h>)
#include <sandbox.h>
#endif

#if defined(__linux__)
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <unistd.h>
#if __has_include(<linux/landlock.h>)
#include <linux/landlock.h>
#define HARNESS_PLUGIN_HAS_LANDLOCK_HEADER 1
#endif
#endif

namespace harness::plugin {

namespace {

constexpr std::uint64_t kMebibyte = std::uint64_t{1024} * 1024;
// JS 内存上限之外，宿主自身的固定映射（可执行段、栈、libc/qjs 堆）也必须计入
// RLIMIT_AS；否则小配额（manifest 最小 8MB）下宿主连运行时都建不起来。OS 上限
// 仍是硬兜底：插件可控的 JS 堆到 memory_mb 即被 QuickJS 拒绝，原生侧失控分配由
// 这层按死。
constexpr std::uint64_t kAddressSpaceHeadroom = 64 * kMebibyte;
// wall_ms 是单次执行片配额；RLIMIT_CPU 是进程累计 CPU，故加宽裕量，避免正常
// 多调用插件被误杀，同时仍给死循环一个独立于 InterruptHandler 的 OS 兜底。
constexpr std::uint64_t kCpuGraceSeconds = 5;
constexpr std::uint64_t kNoFileLimit = 64;               // IPC fd + source + stdio + qjs 足够
constexpr std::uint64_t kFileSizeLimit = 1 * kMebibyte;  // 插件无 fs 能力，只留诊断余量
// 宿主自身 1 个；fork/clone 一律 EAGAIN。Linux 的 RLIMIT_NPROC 把线程也计入，
// 而宿主设计为单线程（无 std::thread/jthread），故 1 安全且能硬阻断进程派生。
constexpr std::uint64_t kProcessLimit = 1;

// getrlimit → setrlimit(soft=hard=目标) → 回读确认。只降不升：目标超过当前硬上限
// 时钳到硬上限（绝不尝试提权）。applied=false 时 error 说明平台/权限原因。
[[nodiscard]] SandboxLimitStatus ApplyLimit(int resource, std::uint64_t target) {
    SandboxLimitStatus status;
    status.target = target;
    struct rlimit current{};
    if (::getrlimit(resource, &current) != 0) {
        status.error = std::format("getrlimit: {}", std::strerror(errno));
        return status;
    }
    rlim_t next = static_cast<rlim_t>(target);
    if (current.rlim_max != RLIM_INFINITY && next > current.rlim_max) next = current.rlim_max;
    const struct rlimit desired{next, next};
    if (::setrlimit(resource, &desired) != 0) {
        status.error = std::format("setrlimit: {}", std::strerror(errno));
        return status;
    }
    struct rlimit applied{};
    if (::getrlimit(resource, &applied) != 0 || applied.rlim_cur != next) {
        status.error = "limit not enforced after setrlimit";
        return status;
    }
    status.target = static_cast<std::uint64_t>(next);
    status.applied = true;
    return status;
}

void LogLimitFailure(const char *name, const SandboxLimitStatus &status) {
    if (status.applied) return;
    std::fprintf(stderr, "[plugin-host] sandbox: %s not applied (target=%llu): %s\n", name,
                 static_cast<unsigned long long>(status.target), status.error.c_str());
}

struct PlatformOutcome {
    std::string name;
    bool applied = false;
    std::string error;
};

#if defined(__APPLE__) && __has_include(<sandbox.h>)
// macOS seatbelt：deny default 后无文件读写、无网络、无 fork/exec；内存/时钟/信号
// 等未归类操作由 seatbelt 放行（实测 malloc/pthread_create/socketpair 均可用）。
// 宿主在读入入口源码之后才调用，所以 profile 不需要任何 file-read 例外。
[[nodiscard]] PlatformOutcome ApplyMacosSeatbelt() {
    static constexpr const char *kProfile =
        "(version 1)\n"
        "(deny default)\n"
        "(allow sysctl-read)\n"
        "(allow process-info* (target self))\n";
    char *error = nullptr;
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
    const int rc = ::sandbox_init(kProfile, 0, &error);
    std::string detail;
    if (error != nullptr) {
        detail = error;
        ::sandbox_free_error(error);
    }
#pragma clang diagnostic pop
    if (rc != 0) return {"macos-seatbelt", false, detail.empty() ? "sandbox_init failed" : detail};
    return {"macos-seatbelt", true, {}};
}
#endif

#if defined(__linux__)
[[nodiscard]] bool SetNoNewPrivs(std::string *error) {
    if (::prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0) {
        *error = std::format("prctl(PR_SET_NO_NEW_PRIVS): {}", std::strerror(errno));
        return false;
    }
    return true;
}

// landlock：只 handle 写/执行类权利、不添加任何规则 → 全盘不可写、不可执行；
// 读权利不 handle，保持只读可用（插件实际也拿不到 fs 能力）。需要 no_new_privs。
[[nodiscard]] std::string ApplyLandlock() {
#if defined(HARNESS_PLUGIN_HAS_LANDLOCK_HEADER) && defined(__NR_landlock_create_ruleset) && \
    defined(__NR_landlock_restrict_self)
    const long abi =
        ::syscall(__NR_landlock_create_ruleset, nullptr, 0, LANDLOCK_CREATE_RULESET_VERSION);
    if (abi < 1) {
        return std::format("landlock unavailable: {}", abi < 0 ? std::strerror(errno) : "no ABI");
    }
    std::uint64_t handled =
        LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE | LANDLOCK_ACCESS_FS_REMOVE_DIR |
        LANDLOCK_ACCESS_FS_REMOVE_FILE | LANDLOCK_ACCESS_FS_MAKE_CHAR |
        LANDLOCK_ACCESS_FS_MAKE_DIR | LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
        LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK | LANDLOCK_ACCESS_FS_MAKE_SYM;
#ifdef LANDLOCK_ACCESS_FS_REFER
    if (abi >= 2) handled |= LANDLOCK_ACCESS_FS_REFER;
#endif
#ifdef LANDLOCK_ACCESS_FS_TRUNCATE
    if (abi >= 3) handled |= LANDLOCK_ACCESS_FS_TRUNCATE;
#endif
    struct landlock_ruleset_attr attr{};
    attr.handled_access_fs = handled;
    const int ruleset =
        static_cast<int>(::syscall(__NR_landlock_create_ruleset, &attr, sizeof(attr), 0));
    if (ruleset < 0) {
        return std::format("landlock_create_ruleset: {}", std::strerror(errno));
    }
    // 无 rule 的 ruleset：所有 handled 权利被拒。
    const int rc = static_cast<int>(::syscall(__NR_landlock_restrict_self, ruleset, 0));
    const int saved = errno;
    ::close(ruleset);
    if (rc != 0) return std::format("landlock_restrict_self: {}", std::strerror(saved));
    return {};
#else
    return "landlock headers/syscalls unavailable at build time";
#endif
}

// seccomp-bpf 白名单：只放行 IPC（read/write/close）、内存、时钟、信号与退出；
// 默认动作 EPERM —— open/openat/execve/fork/clone/socket/connect 等全部拒绝。
// 用 EPERM 而非 KILL 作默认：漏列一个无害 syscall 只降级该功能（可诊断），
// 仍无法被利用越权；进程崩溃由 rlimits + 核心崩溃遏制兜底。
[[nodiscard]] std::string ApplySeccompFilter() {
#if defined(__x86_64__) || defined(__aarch64__)
#if defined(__x86_64__)
    constexpr std::uint32_t kAuditArch = AUDIT_ARCH_X86_64;
#else
    constexpr std::uint32_t kAuditArch = AUDIT_ARCH_AARCH64;
#endif
    std::vector<sock_filter> program;
    program.reserve(64);
    program.push_back(BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                               static_cast<std::uint32_t>(offsetof(struct seccomp_data, arch))));
    program.push_back(BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, kAuditArch, 1, 0));
#ifdef SECCOMP_RET_KILL_PROCESS
    constexpr std::uint32_t kKillAction = SECCOMP_RET_KILL_PROCESS;
#else
    constexpr std::uint32_t kKillAction = SECCOMP_RET_KILL;
#endif
    program.push_back(BPF_STMT(BPF_RET | BPF_K, kKillAction));  // 非本机 ABI：直接杀

    program.push_back(BPF_STMT(BPF_LD | BPF_W | BPF_ABS,
                               static_cast<std::uint32_t>(offsetof(struct seccomp_data, nr))));
    const std::initializer_list<int> kAllowed = {
        // IPC（socketpair 已建立，仅剩读写）+ stdio 诊断
        __NR_read,
        __NR_write,
        __NR_readv,
        __NR_writev,
        __NR_close,
        __NR_lseek,
        __NR_fstat,
        // 内存 / 运行时
        __NR_mmap,
        __NR_munmap,
        __NR_mprotect,
        __NR_mremap,
        __NR_madvise,
        __NR_brk,
        __NR_membarrier,
        __NR_futex,
        __NR_sched_yield,
        __NR_sched_getaffinity,
        // 时钟（InterruptHandler 的 deadline 依赖 steady_clock）
        __NR_clock_gettime,
        __NR_clock_nanosleep,
        __NR_nanosleep,
#ifdef __NR_gettimeofday
        __NR_gettimeofday,
#endif
#ifdef __NR_time
        __NR_time,
#endif
        // 信号（libc/C++ 运行时内部使用；不构成越权面）
        __NR_rt_sigaction,
        __NR_rt_sigprocmask,
        __NR_rt_sigreturn,
        __NR_sigaltstack,
        // 身份只读 + 随机数（quickjs 运行时可能需要）
        __NR_getpid,
        __NR_gettid,
        __NR_getuid,
        __NR_geteuid,
        __NR_getgid,
        __NR_getegid,
        __NR_getrandom,
        // 退出
        __NR_exit,
        __NR_exit_group,
        __NR_restart_syscall,
    };
    for (const int number : kAllowed) {
        program.push_back(
            BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, static_cast<std::uint32_t>(number), 0, 1));
        program.push_back(BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW));
    }
    program.push_back(BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | (EPERM & SECCOMP_RET_DATA)));
    if (program.size() > std::numeric_limits<unsigned short>::max())
        return "seccomp program too large";
    struct sock_fprog filter{static_cast<unsigned short>(program.size()), program.data()};
    if (::prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter) != 0) {
        return std::format("prctl(PR_SET_SECCOMP): {}", std::strerror(errno));
    }
    return {};
#else
    return "seccomp whitelist not implemented for this architecture";
#endif
}

[[nodiscard]] PlatformOutcome ApplyLinuxSandbox() {
    PlatformOutcome outcome;
    std::string no_new_privs_error;
    if (!SetNoNewPrivs(&no_new_privs_error)) {
        outcome.name = "linux-none";
        outcome.error = std::move(no_new_privs_error);
        return outcome;
    }
    const std::string landlock_error = ApplyLandlock();      // 空 = 成功
    const std::string seccomp_error = ApplySeccompFilter();  // 空 = 成功
    if (seccomp_error.empty() && landlock_error.empty()) {
        return {"linux-seccomp+landlock", true, {}};
    }
    if (seccomp_error.empty()) {
        return {"linux-seccomp", true, "landlock: " + landlock_error};
    }
    if (landlock_error.empty()) {
        return {"linux-landlock", true, "seccomp: " + seccomp_error};
    }
    return {"linux-none", false, "seccomp: " + seccomp_error + "; landlock: " + landlock_error};
}
#endif  // __linux__

[[nodiscard]] PlatformOutcome ApplyPlatformSandbox() {
#if defined(__APPLE__) && __has_include(<sandbox.h>)
    return ApplyMacosSeatbelt();
#elif defined(__linux__)
    return ApplyLinuxSandbox();
#else
    return {"none", false, "no platform sandbox for this OS"};
#endif
}

[[nodiscard]] JsonValue LimitJson(const SandboxLimitStatus &status) {
    JsonValue value;
    value.Set("target", JsonValue(static_cast<double>(status.target)));
    value.Set("applied", JsonValue(status.applied));
    if (!status.error.empty()) value.Set("error", JsonValue(status.error));
    return value;
}

}  // namespace

JsonValue PluginSandboxReport::ToJsonValue() const {
    JsonValue rlimits;
    rlimits.Set("addressSpace", LimitJson(address_space));
    rlimits.Set("cpuSeconds", LimitJson(cpu));
    rlimits.Set("nofile", LimitJson(nofile));
    rlimits.Set("fileSize", LimitJson(file_size));
    rlimits.Set("nproc", LimitJson(processes));
    rlimits.Set("coreDump", LimitJson(core_dump));

    JsonValue platform_value;
    platform_value.Set("name", JsonValue(platform));
    platform_value.Set("applied", JsonValue(platform_applied));
    if (!platform_error.empty()) platform_value.Set("error", JsonValue(platform_error));

    JsonValue root;
    root.Set("memoryMB", JsonValue(static_cast<double>(memory_mb)));
    root.Set("wallMs", JsonValue(static_cast<double>(wall_ms)));
    root.Set("rlimits", std::move(rlimits));
    root.Set("platform", std::move(platform_value));
    return root;
}

PluginSandboxReport ApplySandbox(std::uint64_t memory_mb, std::uint64_t wall_ms) {
    PluginSandboxReport report;
    report.memory_mb = memory_mb;
    report.wall_ms = wall_ms;
    const std::uint64_t cpu_seconds = std::max<std::uint64_t>(1, wall_ms / 1000 + kCpuGraceSeconds);
    const std::uint64_t address_space_bytes = memory_mb * kMebibyte + kAddressSpaceHeadroom;

    report.cpu = ApplyLimit(RLIMIT_CPU, cpu_seconds);
    report.nofile = ApplyLimit(RLIMIT_NOFILE, kNoFileLimit);
    report.file_size = ApplyLimit(RLIMIT_FSIZE, kFileSizeLimit);
    report.processes = ApplyLimit(RLIMIT_NPROC, kProcessLimit);
    report.core_dump = ApplyLimit(RLIMIT_CORE, 0);
    // RLIMIT_AS 最后施加：它约束后续所有 mmap，先完成其它 limit 的 set/回读/日志。
    report.address_space = ApplyLimit(RLIMIT_AS, address_space_bytes);

    LogLimitFailure("RLIMIT_CPU", report.cpu);
    LogLimitFailure("RLIMIT_NOFILE", report.nofile);
    LogLimitFailure("RLIMIT_FSIZE", report.file_size);
    LogLimitFailure("RLIMIT_NPROC", report.processes);
    LogLimitFailure("RLIMIT_CORE", report.core_dump);
    LogLimitFailure("RLIMIT_AS", report.address_space);

    const PlatformOutcome platform = ApplyPlatformSandbox();
    report.platform = platform.name;
    report.platform_applied = platform.applied;
    report.platform_error = platform.error;
    if (!platform.applied) {
        std::fprintf(stderr, "[plugin-host] sandbox: platform sandbox (%s) not applied: %s\n",
                     platform.name.c_str(), platform.error.c_str());
    } else if (!platform.error.empty()) {
        std::fprintf(stderr, "[plugin-host] sandbox: platform sandbox (%s) degraded: %s\n",
                     platform.name.c_str(), platform.error.c_str());
    }
    return report;
}

}  // namespace harness::plugin
