// BND-SYS：后端标准库/第三方异常隔离边界（AGENTS.instructions.md §2.4）。
// 业务代码不得出现 try/catch/throw；这里把可能抛异常的调用收口为 std::expected。
#pragma once

#include <exception>
#include <expected>
#include <functional>
#include <string>
#include <type_traits>
#include <utility>

namespace steer::boundary::sys {

struct SystemError {
    std::string message;
};

template <typename Fn>
[[nodiscard]] auto invokeCatching(Fn &&fn) noexcept
    -> std::expected<std::invoke_result_t<Fn>, SystemError> {
    using Result = std::invoke_result_t<Fn>;
    try {
        if constexpr (std::is_void_v<Result>) {
            std::invoke(std::forward<Fn>(fn));
            return {};
        } else {
            return std::invoke(std::forward<Fn>(fn));
        }
    } catch (const std::exception &error) {
        return std::unexpected(SystemError{error.what()});
    } catch (...) {
        return std::unexpected(SystemError{"unknown exception"});
    }
}

}  // namespace steer::boundary::sys
