#include "harness/boundary/system.h"

#include <utility>

namespace harness::boundary {

std::expected<void, SystemError> startThread(std::thread& target,
                                             std::function<void()> fn) noexcept {
    const auto started = invokeCatching([&target, fn = std::move(fn)]() mutable {
        std::thread worker(std::move(fn));
        target = std::move(worker);
    });
    if (started) return {};
    return std::unexpected(SystemError{SystemErrorKind::ThreadStart, started.error().message});
}

std::expected<void, SystemError> startThread(
    std::jthread& target, std::function<void(std::stop_token)> fn) noexcept {
    const auto started = invokeCatching([&target, fn = std::move(fn)]() mutable {
        std::jthread worker(std::move(fn));
        target = std::move(worker);
    });
    if (started) return {};
    return std::unexpected(SystemError{SystemErrorKind::ThreadStart, started.error().message});
}

}  // namespace harness::boundary
