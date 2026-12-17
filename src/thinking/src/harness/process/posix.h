// POSIX 子进程内部共享件：RAII fd / 进程组 SIGKILL / 子进程 errno 诊断 / wait status
// → shell 退出码惯例。供 process.cpp（一次性 exec）与 spawn.cpp（长活子进程）复用，
// 保持两条进程路径的错误面与进程组语义一致。非公开 API（仅进程面实现包含）。
#pragma once

#include <sys/wait.h>
#include <unistd.h>

#include <cerrno>
#include <csignal>
#include <cstddef>
#include <cstring>
#include <utility>

namespace harness::process::detail {

// RAII fd：析构 close，杜绝错误路径 fd 泄漏。移动语义，拷贝禁用。
class Fd {
public:
    Fd() = default;
    explicit Fd(int fd) : fd_(fd) {}
    ~Fd() { reset(); }
    Fd(const Fd &) = delete;
    Fd &operator=(const Fd &) = delete;
    Fd(Fd &&o) noexcept : fd_(std::exchange(o.fd_, -1)) {}
    Fd &operator=(Fd &&o) noexcept {
        if (this != &o) {
            reset();
            fd_ = std::exchange(o.fd_, -1);
        }
        return *this;
    }
    [[nodiscard]] int get() const { return fd_; }
    void reset(int fd = -1) {
        if (fd_ >= 0) ::close(fd_);
        fd_ = fd;
    }

private:
    int fd_ = -1;
};

// SIGKILL 子进程所在整组（setsid 保证 pgid == pid，后台孙进程一并）。
// fork→setsid 微窗内 -pgid 组尚不存在（ESRCH）→ 兜底直杀子进程本体。
inline void KillGroup(pid_t pid) {
    if (::kill(-pid, SIGKILL) != 0 && errno == ESRCH) ::kill(pid, SIGKILL);
}

// 子进程内错误上报（仅 async-signal-safe 子集：write(2) + 手工进制；禁 stdio/format）。
// 多线程进程 fork 后的子进程只能调用 async-signal-safe 函数。
inline void WriteChildErr(const char *prefix) {
    const auto die = [](const char *p, std::size_t n) { (void)!::write(STDERR_FILENO, p, n); };
    die(prefix, std::strlen(prefix));
    char digits[16];
    int v = errno;
    int i = 0;
    do {
        digits[i++] = static_cast<char>('0' + v % 10);
        v /= 10;
    } while (v > 0 && i < 16);
    while (i > 0) die(digits + --i, 1);
    die("\n", 1);
}

// waitpid status → shell 退出码惯例：正常退出 WEXITSTATUS；信号终止 128+signum；
// 其他（stopped/continued/不可判定）→ -1。
[[nodiscard]] inline int ExitCodeFromStatus(int status) {
    if (WIFEXITED(status)) return WEXITSTATUS(status);
    if (WIFSIGNALED(status)) return 128 + WTERMSIG(status);
    return -1;
}

}  // namespace harness::process::detail
