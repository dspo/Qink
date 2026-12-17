// 插件 IPC 帧实现（见 ipc.h）。只用 POSIX read/write；fd 生命周期由调用方负责。
#include "harness/plugin/ipc.h"
#include "harness/boundary/ffi.h"

#include <fcntl.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <unistd.h>

#include <cerrno>
#include <cstring>
#include <format>

namespace harness::plugin {

namespace {

// 循环写满 len（处理 EINTR / 部分写）。MSG_NOSIGNAL 仅 Linux 有；macOS 走
// SO_NOSIGPIPE（ConfigureIpcSocket 设置），两端共同保证不会因对端关闭而收 SIGPIPE。
bool WriteAll(int fd, const char* data, std::size_t len, std::string* error) {
    std::size_t written = 0;
    while (written < len) {
        // 用 write()：宿主 signal(SIGPIPE,SIG_IGN)、核心侧 SO_NOSIGPIPE，对端关闭返回
        // EPIPE 而非 SIGPIPE。避免 macOS 虽定义 MSG_NOSIGNAL 但 send() 拒绝该 flag 的问题。
        ssize_t n = ::write(fd, data + written, len - written);
        if (n > 0) {
            written += static_cast<std::size_t>(n);
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (error != nullptr)
            *error = std::format("write ipc frame: {}", std::strerror(errno));
        return false;
    }
    return true;
}

bool ReadAll(int fd, char* data, std::size_t len, std::string* error, bool* closed) {
    std::size_t got = 0;
    while (got < len) {
        const ssize_t n = ::read(fd, data + got, len - got);
        if (n > 0) {
            got += static_cast<std::size_t>(n);
            continue;
        }
        if (n < 0 && errno == EINTR) continue;
        if (n == 0) {
            *closed = true;
            if (error != nullptr) *error = "ipc peer closed";
            return false;
        }
        if (error != nullptr)
            *error = std::format("read ipc frame: {}", std::strerror(errno));
        return false;
    }
    return true;
}

}  // namespace

FrameStatus ReadFrame(int fd, std::string* payload, std::string* error) {
    unsigned char header[4] = {0, 0, 0, 0};
    bool closed = false;
    if (!ReadAll(fd, boundary::ffi::mutableCharsOf(header), sizeof(header), error, &closed))
        return closed ? FrameStatus::Closed : FrameStatus::Error;
    const std::size_t length = (static_cast<std::size_t>(header[0]) << 24) |
                               (static_cast<std::size_t>(header[1]) << 16) |
                               (static_cast<std::size_t>(header[2]) << 8) |
                               static_cast<std::size_t>(header[3]);
    if (length > kMaxFrameBytes) {
        if (error != nullptr)
            *error = std::format("ipc frame too large: {} bytes (limit {})", length,
                                 kMaxFrameBytes);
        return FrameStatus::Error;
    }
    payload->assign(length, '\0');
    if (length == 0) return FrameStatus::Ok;
    if (!ReadAll(fd, payload->data(), length, error, &closed))
        return closed ? FrameStatus::Closed : FrameStatus::Error;
    return FrameStatus::Ok;
}

bool WriteFrame(int fd, std::string_view payload, std::string* error) {
    if (payload.size() > kMaxFrameBytes) {
        if (error != nullptr)
            *error = std::format("ipc frame too large: {} bytes (limit {})", payload.size(),
                                 kMaxFrameBytes);
        return false;
    }
    const auto length = static_cast<std::uint32_t>(payload.size());
    char header[4] = {static_cast<char>((length >> 24) & 0xFF),
                      static_cast<char>((length >> 16) & 0xFF),
                      static_cast<char>((length >> 8) & 0xFF),
                      static_cast<char>(length & 0xFF)};
    std::string buffer;
    buffer.reserve(sizeof(header) + payload.size());
    buffer.append(header, sizeof(header));
    buffer.append(payload);
    return WriteAll(fd, buffer.data(), buffer.size(), error);
}

bool ConfigureIpcSocket(int fd, std::string* error) {
    const int flags = ::fcntl(fd, F_GETFD);
    if (flags < 0 || ::fcntl(fd, F_SETFD, flags | FD_CLOEXEC) < 0) {
        if (error != nullptr) *error = std::format("fcntl CLOEXEC: {}", std::strerror(errno));
        return false;
    }
#ifdef SO_NOSIGPIPE
    const int on = 1;
    if (::setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, sizeof(on)) != 0) {
        if (error != nullptr) *error = std::format("setsockopt NOSIGPIPE: {}", std::strerror(errno));
        return false;
    }
#endif
    // 写已死对端不能无限阻塞卸载路径：2s 上限后返回 EAGAIN（核心侧按错误处理）。
    timeval send_timeout{2, 0};
    if (::setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &send_timeout, sizeof(send_timeout)) != 0) {
        if (error != nullptr) *error = std::format("setsockopt SNDTIMEO: {}", std::strerror(errno));
        return false;
    }
    return true;
}

}  // namespace harness::plugin
