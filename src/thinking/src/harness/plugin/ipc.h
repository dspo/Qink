// 插件 IPC 帧（M7-a）：Unix domain socket（socketpair）上的 4 字节大端长度前缀 +
// JSON payload。单向串行写（每侧一个 writer，核心侧由 mutex 串行化），阻塞读。
// 不可信输入：长度超上限即拒绝，避免插件进程用伪造长度撑爆核心内存。
#pragma once

#include <cstddef>
#include <string>
#include <string_view>

namespace harness::plugin {

// 单帧上限（64MiB）：应覆盖插件包源码/文本读写，又给核心一个硬内存上界。
inline constexpr std::size_t kMaxFrameBytes = std::size_t{64} * 1024 * 1024;

enum class FrameStatus { Ok, Closed, Error };

// 读一帧到 payload（覆盖写）；Closed = 对端关闭/EOF，Error = 协议或 I/O 错误。
[[nodiscard]] FrameStatus ReadFrame(int fd, std::string *payload, std::string *error);

// 写一帧（header + payload 一次缓冲写出，处理 EINTR/部分写）；失败返回 false。
[[nodiscard]] bool WriteFrame(int fd, std::string_view payload, std::string *error);

// socketpair 的通用初始化：CLOEXEC + 不触发 SIGPIPE（macOS SO_NOSIGPIPE）。
// 核心与宿主创建 IPC 通道时统一走这里，避免遗漏导致写已死对端时进程被 SIGPIPE 杀掉。
[[nodiscard]] bool ConfigureIpcSocket(int fd, std::string *error);

}  // namespace harness::plugin
