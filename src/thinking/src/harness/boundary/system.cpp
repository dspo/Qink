#include "harness/boundary/system.h"

#include <utility>

namespace harness::boundary {

std::expected<std::thread, SystemError> startThread(std::function<void()> fn) noexcept {
    auto started = invokeCatching([fn = std::move(fn)]() mutable {
        return std::thread(std::move(fn));
    });
    if (!started)
        return std::unexpected(SystemError{SystemErrorKind::ThreadStart, started.error().message});
    return started;
}

std::expected<std::jthread, SystemError> startThread(
    std::function<void(std::stop_token)> fn) noexcept {
    auto started = invokeCatching([fn = std::move(fn)]() mutable {
        return std::jthread(std::move(fn));
    });
    if (!started)
        return std::unexpected(SystemError{SystemErrorKind::ThreadStart, started.error().message});
    return started;
}

}  // namespace harness::boundary
