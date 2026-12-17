// 长活子进程原语（M15-a）：/bin/sh -c 前台子进程 + stdin/stdout 管道 + 独立进程组。
// 与一次性 Exec 的分工：Exec 跑完收集输出；SpawnedProcess 面向 MCP stdio 等交互式
// 长活协议——stdin 逐行写、stdout 由调用方按块读取（行切分/背压在 JS 绑定层）。
// 契约：子进程 setsid 成独立进程组（pgid == pid）；stderr 继承父进程（不建管道，
// 交互式子进程的诊断直出宿主 stderr，也避免无人排空导致的写阻塞）；kill() 整组
// SIGKILL；退出状态只由本对象 reap（幂等，无僵尸）。
// 所有权：shared_ptr 跨 loop/reader 线程共享；fd 由 RAII 关闭；Kill 与 reap 在
// exit_mu 下串行化，杜绝「reap 后 pid 被复用再 kill」的错杀窗口。
#pragma once

#include <sys/types.h>

#include <chrono>
#include <cstddef>
#include <expected>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>

#include "harness/boundary/ffi.h"

namespace harness::process {

// spawn 选项：cwd 空 = 继承进程 cwd。
struct SpawnOptions {
    std::string cwd;
};

class SpawnedProcess {
    struct Impl;

public:
    SpawnedProcess(const SpawnedProcess &) = delete;
    SpawnedProcess &operator=(const SpawnedProcess &) = delete;
    // 兜底收尾：Kill + reap + 关闭 stdin（正常路径已显式收尾，此处幂等）。
    ~SpawnedProcess();

    // 运行 /bin/sh -c <command>：fork + setsid + stdin/stdout 管道。cwd 不是目录 /
    // pipe / fork / 设置非阻塞失败 → expected 错误（不产子进程或已回收，无残留）。
    [[nodiscard]] static std::expected<std::shared_ptr<SpawnedProcess>, std::string> Spawn(
        const std::string &command, const SpawnOptions &options = {});

    [[nodiscard]] pid_t pid() const;

    // 写一行（自动补 '\n'）到子进程 stdin：线程安全（stdin_mu），非阻塞 best-effort
    // （O_NONBLOCK + 短暂等待可写；仍不可写 → 错误）。已关闭/EPIPE → 错误，不杀进程
    //（写路径在调用线程内屏蔽 SIGPIPE）。
    [[nodiscard]] std::expected<void, std::string> WriteLine(std::string_view line);

    // 关闭 stdin 写端（子进程读到 EOF）。
    void CloseStdin();

    // 等 stdout 可读（POLLIN/POLLHUP）或超时。true = 可读（含 EOF）。
    [[nodiscard]] std::expected<bool, std::string> WaitReadable(std::chrono::milliseconds timeout);

    // 阻塞读 stdout（调用前应 WaitReadable）。返回字节数；0 = EOF。
    [[nodiscard]] std::expected<std::size_t, std::string> Read(std::span<char> buffer);

    // 构造由 Spawn() 通过 std::make_shared 调用；Impl 为私有实现，外部不可实例化。
    explicit SpawnedProcess(std::unique_ptr<Impl> impl);

    // 整组 SIGKILL（幂等；已 reap 后不再发信号，避免 pid 复用错杀）。
    void Kill();

    // 非阻塞 reap：子进程已退出 → 退出码（128+signum 惯例）；仍在运行 → nullopt。
    [[nodiscard]] std::optional<int> TryReap();

    // 阻塞 reap（10ms 轮询，Kill 与 reap 串行化）；重复调用返回缓存退出码。
    [[nodiscard]] int WaitForExit();

private:
    std::unique_ptr<Impl> impl_;
};

}  // namespace harness::process
