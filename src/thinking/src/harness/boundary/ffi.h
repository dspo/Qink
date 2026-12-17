// BND-FFI：thinking harness 内 C/字节缓冲/指针令牌转换收口
//（docs/cpp-qml-engineering-spec.md §2.4）。
//
// 业务文件不得散落 reinterpret_cast；跨 ABI 的指针转换经本文件命名 helper。
#pragma once

#include <cstdint>
#include <span>
#include <string_view>
#include <utility>

namespace harness::boundary::ffi {

// 与 JS Promise / uv 回调生命周期绑定的 C++ 状态（如 PendingPromise）：
// 裸 new/delete 仅收口在这两个边界 helper 内。
template <typename T, typename... Args>
[[nodiscard]] T *createCallbackState(Args &&...args) {
    return new T(std::forward<Args>(args)...);
}

template <typename T>
void destroyCallbackState(T *state) noexcept {
    delete state;
}

template <typename T>
[[nodiscard]] const std::uint8_t *bytesOf(const T *data) noexcept {
    return reinterpret_cast<const std::uint8_t *>(data);
}

[[nodiscard]] inline std::span<const std::uint8_t> bytesOf(std::string_view data) noexcept {
    return {reinterpret_cast<const std::uint8_t *>(data.begin()), data.size()};
}

template <typename T>
[[nodiscard]] std::uint8_t *mutableBytesOf(T *data) noexcept {
    return reinterpret_cast<std::uint8_t *>(data);
}

template <typename T>
[[nodiscard]] const char *charsOf(const T *data) noexcept {
    return reinterpret_cast<const char *>(data);
}

template <typename T>
[[nodiscard]] char *mutableCharsOf(T *data) noexcept {
    return reinterpret_cast<char *>(data);
}

// QuickJS func_data 指针令牌（<2^53 精确，经 JS_NewInt64 往返）。
template <typename T>
[[nodiscard]] std::int64_t toToken(const T *pointer) noexcept {
    return static_cast<std::int64_t>(reinterpret_cast<std::uintptr_t>(pointer));
}

template <typename T>
[[nodiscard]] T *fromToken(std::int64_t raw) noexcept {
    return reinterpret_cast<T *>(static_cast<std::uintptr_t>(raw));
}

}  // namespace harness::boundary::ffi
