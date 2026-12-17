// BND-SYS：系统/标准库/第三方异常隔离边界（docs/cpp-qml-engineering-spec.md §2.4）。
//
// 业务逻辑禁止 try/catch/throw；所有可能抛异常的 std/第三方调用必须经本文件提供
// 的 invokeCatching / invokeNoThrow / startThread 收口，对外只暴露 std::expected
// 或 bool。任何其他文件出现 try/catch 都属于规约违反。
#pragma once

#include <exception>
#include <expected>
#include <functional>
#include <stop_token>
#include <string>
#include <thread>
#include <type_traits>
#include <utility>

namespace harness::boundary {

enum class SystemErrorKind {
    ThreadStart,
    OperationFailed,
};

struct SystemError {
    SystemErrorKind kind;
    std::string message;
};

// 在边界内执行可能抛异常的调用；异常转为 std::expected 错误，绝不外泄。
template <typename Fn>
[[nodiscard]] auto invokeCatching(Fn&& fn) noexcept
    -> std::expected<std::invoke_result_t<Fn>, SystemError> {
    using Result = std::invoke_result_t<Fn>;
    try {
        if constexpr (std::is_void_v<Result>) {
            std::invoke(std::forward<Fn>(fn));
            return {};
        } else {
            return std::invoke(std::forward<Fn>(fn));
        }
    } catch (const std::exception& e) {
        return std::unexpected(SystemError{SystemErrorKind::OperationFailed, e.what()});
    } catch (...) {
        return std::unexpected(
            SystemError{SystemErrorKind::OperationFailed, "unknown exception"});
    }
}

// C/JS/Qt 回调边界：异常不得穿越边界；返回 false 表示回调抛出并被吞掉。
template <typename Fn>
[[nodiscard]] bool invokeNoThrow(Fn&& fn) noexcept {
    return invokeCatching([&] { std::invoke(std::forward<Fn>(fn)); }).has_value();
}

// 启动 std::thread / std::jthread；线程创建失败返回错误而不是抛出 system_error。
// 失败时 target 保持原状（不成为未启动的 joinable 线程）。
[[nodiscard]] std::expected<void, SystemError> startThread(std::thread& target,
                                                            std::function<void()> fn) noexcept;
[[nodiscard]] std::expected<void, SystemError> startThread(
    std::jthread& target, std::function<void(std::stop_token)> fn) noexcept;

}  // namespace harness::boundary
