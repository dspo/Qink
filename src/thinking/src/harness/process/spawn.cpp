// 长活子进程原语实现（接口与契约见 spawn.h）。复用 posix.h 的 RAII fd / 进程组
// 信号 / 子进程 errno 诊断；fork 子进程内只调 async-signal-safe 函数。
#include "harness/process/spawn.h"
#include "harness/boundary/ffi.h"

#include "harness/process/posix.h"

#include <fcntl.h>
#include <poll.h>
#include <pthread.h>
#include <signal.h>
#include <unistd.h>

#include <algorithm>
#include <cerrno>
#include <cstring>
#include <filesystem>
#include <format>
#include <mutex>
#include <thread>
#include <utility>

namespace harness::process {

namespace {

namespace fs = std::filesystem;

// stdin 满时的可写等待窗口（loop 线程最多阻塞这么久；交互式协议行很小，正常瞬时完成）。
constexpr int kWritePollMs = 100;
// reap 轮询粒度：Kill 与 reap 在 exit_mu 下串行化，不能长时间持锁阻塞 waitpid。
constexpr int kReapPollMs = 10;

// 调用线程内屏蔽 SIGPIPE（写已死管道 → EPIPE 而非终止进程），析构恢复原 mask。
// 若本次写产生 EPIPE，先消费线程定向的 pending SIGPIPE，再恢复 mask（否则解除屏蔽
// 会立刻投递并杀进程）。
class SigpipeBlock {
public:
    SigpipeBlock() {
        sigemptyset(&set_);  // Darwin 将 sigemptyset/sigaddset 定义为宏，须非限定调用
        sigaddset(&set_, SIGPIPE);
        ::pthread_sigmask(SIG_BLOCK, &set_, &old_);
    }
    ~SigpipeBlock() {
        if (epipe_) {
            // Darwin 无 sigtimedwait：先查本线程 pending 集合，确有 SIGPIPE 时用
            // sigwait 立即取走（信号由本次 write 生成，只在本线程 pending）。
            sigset_t pending{};
            if (sigpending(&pending) == 0 && sigismember(&pending, SIGPIPE) == 1) {
                int received = 0;
                (void)::sigwait(&set_, &received);
            }
        }
        ::pthread_sigmask(SIG_SETMASK, &old_, nullptr);
    }
    SigpipeBlock(const SigpipeBlock&) = delete;
    SigpipeBlock& operator=(const SigpipeBlock&) = delete;
    void NoteEpipe() { epipe_ = true; }

private:
    sigset_t set_{};
    sigset_t old_{};
    bool epipe_ = false;
};

}  // namespace

struct SpawnedProcess::Impl {
    detail::Fd stdin_write;
    detail::Fd stdout_read;
    pid_t pid = -1;

    // stdin 写端（WriteLine 与 CloseStdin 可跨线程并发：JS loop 写、finalizer 关闭）。
    mutable std::mutex stdin_mu;

    // Kill 与 reap 串行化：reap 后 pid 可能被系统复用，此后再 kill(-pid) 会错杀。
    // waitpid 只在锁内做 WNOHANG（WaitForExit 在锁外轮询休眠），不会阻塞 Kill。
    mutable std::mutex exit_mu;
    bool reaped = false;
    int exit_code = -1;

    // 调用方须持 exit_mu。
    [[nodiscard]] std::optional<int> TryReapLocked() {
        if (reaped) return exit_code;
        int status = 0;
        pid_t w = 0;
        do {
            w = ::waitpid(pid, &status, WNOHANG);
        } while (w < 0 && errno == EINTR);
        if (w == pid) {
            reaped = true;
            exit_code = detail::ExitCodeFromStatus(status);
            return exit_code;
        }
        if (w < 0 && errno == ECHILD) {  // 已被别处 reap（契约外）：无状态可用
            reaped = true;
            exit_code = -1;
            return exit_code;
        }
        if (w < 0) {  // 其他 waitpid 错误：标记终态，避免 WaitForExit 无限轮询
            reaped = true;
            exit_code = -1;
            return exit_code;
        }
        return std::nullopt;  // 仍在运行
    }
};

SpawnedProcess::SpawnedProcess(std::unique_ptr<Impl> impl) : impl_(std::move(impl)) {}

SpawnedProcess::~SpawnedProcess() {
    Kill();
    (void)WaitForExit();
    CloseStdin();
}

std::expected<std::shared_ptr<SpawnedProcess>, std::string> SpawnedProcess::Spawn(
    const std::string& command, const SpawnOptions& options) {
    // cwd 预检（与 Exec 同错误面：fork 前失败 → 不产子进程）
    if (!options.cwd.empty()) {
        std::error_code ec;
        if (ec || !fs::is_directory(options.cwd, ec)) {
            return std::unexpected(
                std::format("spawn: cwd is not a directory: {}", options.cwd));
        }
    }

    int in_fds[2];
    int out_fds[2];
    if (::pipe(in_fds) != 0) {
        return std::unexpected(std::format("spawn: pipe: {}", std::strerror(errno)));
    }
    detail::Fd in_read(in_fds[0]);
    detail::Fd in_write(in_fds[1]);
    if (::pipe(out_fds) != 0) {
        return std::unexpected(std::format("spawn: pipe: {}", std::strerror(errno)));
    }
    detail::Fd out_read(out_fds[0]);
    detail::Fd out_write(out_fds[1]);

    const pid_t pid = ::fork();
    if (pid < 0) {
        return std::unexpected(std::format("spawn: fork: {}", std::strerror(errno)));
    }
    if (pid == 0) {
        // ---- 子进程：新会话（自成进程组，整组可杀）→ dup2 → chdir → exec ----
        // 只调用 async-signal-safe 函数（多线程进程 fork 后的约束）。
        ::setsid();
        if (!options.cwd.empty() && ::chdir(options.cwd.c_str()) != 0) {
            detail::WriteChildErr("sh: chdir failed, errno=");
            ::_exit(127);
        }
        if (::dup2(in_read.get(), STDIN_FILENO) < 0 ||
            ::dup2(out_write.get(), STDOUT_FILENO) < 0) {
            detail::WriteChildErr("sh: dup2 failed, errno=");
            ::_exit(127);
        }
        in_read.reset();
        in_write.reset();
        out_read.reset();
        out_write.reset();
        ::execl("/bin/sh", "sh", "-c", command.c_str(), static_cast<char*>(nullptr));
        detail::WriteChildErr("sh: exec /bin/sh failed, errno=");  // 仅 exec 失败才到达
        ::_exit(127);
    }

    // ---- 父进程：关子端；stdin 写端非阻塞（JS loop 线程写不因管道满而挂住）----
    in_read.reset();
    out_write.reset();
    const int flags = ::fcntl(in_write.get(), F_GETFL, 0);
    if (flags < 0 || ::fcntl(in_write.get(), F_SETFL, flags | O_NONBLOCK) != 0) {
        const int saved = errno;
        detail::KillGroup(pid);
        int status = 0;
        ::waitpid(pid, &status, 0);  // SIGKILL 必死，即刻 reap（无僵尸）
        return std::unexpected(
            std::format("spawn: fcntl(O_NONBLOCK): {}", std::strerror(saved)));
    }

    auto impl = std::make_unique<Impl>();
    impl->pid = pid;
    impl->stdin_write = std::move(in_write);
    impl->stdout_read = std::move(out_read);
    return std::make_shared<SpawnedProcess>(std::move(impl));
}

pid_t SpawnedProcess::pid() const { return impl_->pid; }

std::expected<void, std::string> SpawnedProcess::WriteLine(std::string_view line) {
    std::string payload(line);
    if (payload.empty() || payload.back() != '\n') payload.push_back('\n');

    std::scoped_lock lk(impl_->stdin_mu);
    const int fd = impl_->stdin_write.get();
    if (fd < 0) return std::unexpected("spawn: stdin is closed");

    SigpipeBlock sigpipe;  // 写已死管道：EPIPE 错误面，不杀本进程
    const char* p = payload.data();
    std::size_t left = payload.size();
    while (left > 0) {
        const ssize_t n = ::write(fd, p, left);
        if (n > 0) {
            p += n;
            left -= static_cast<std::size_t>(n);
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) {
            pollfd pfd{fd, POLLOUT, 0};
            const int ready = ::poll(&pfd, 1, kWritePollMs);
            if (ready > 0) continue;
            return std::unexpected("spawn: stdin write would block");
        }
        const int saved = errno;
        if (saved == EPIPE) sigpipe.NoteEpipe();
        return std::unexpected(std::format("spawn: write stdin: {}", std::strerror(saved)));
    }
    return {};
}

void SpawnedProcess::CloseStdin() {
    std::scoped_lock lk(impl_->stdin_mu);
    impl_->stdin_write.reset();
}

std::expected<bool, std::string> SpawnedProcess::WaitReadable(
    std::chrono::milliseconds timeout) {
    pollfd pfd{impl_->stdout_read.get(), POLLIN, 0};
    const int ms = static_cast<int>(std::clamp<long long>(timeout.count(), 0, 60'000));
    const int ready = ::poll(&pfd, 1, ms);
    if (ready < 0) {
        if (errno == EINTR) return false;  // 让调用方按超时重试（顺便检查子进程退出）
        return std::unexpected(std::format("spawn: poll stdout: {}", std::strerror(errno)));
    }
    if (ready == 0) return false;
    if ((pfd.revents & POLLNVAL) != 0) return std::unexpected("spawn: stdout fd is invalid");
    return true;  // POLLIN / POLLHUP / POLLERR：read 给出数据、EOF 或错误
}

std::expected<std::size_t, std::string> SpawnedProcess::Read(std::span<char> buffer) {
    for (;;) {
        const ssize_t n = ::read(impl_->stdout_read.get(), buffer.data(), buffer.size());
        if (n >= 0) return static_cast<std::size_t>(n);
        if (errno == EINTR) continue;
        return std::unexpected(std::format("spawn: read stdout: {}", std::strerror(errno)));
    }
}

void SpawnedProcess::Kill() {
    std::scoped_lock lk(impl_->exit_mu);
    if (impl_->reaped) return;  // pid 可能已被复用：reap 后不再发信号
    detail::KillGroup(impl_->pid);
}

std::optional<int> SpawnedProcess::TryReap() {
    std::scoped_lock lk(impl_->exit_mu);
    return impl_->TryReapLocked();
}

int SpawnedProcess::WaitForExit() {
    for (;;) {
        if (const std::optional<int> code = TryReap()) return *code;
        std::this_thread::sleep_for(std::chrono::milliseconds(kReapPollMs));
    }
}

}  // namespace harness::process
