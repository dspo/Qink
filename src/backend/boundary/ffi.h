// BND-FFI：后端与 Qt / ghostty-vt / QuickMirror / OS ABI 交界的类型转换收口
//（docs/cpp-qml-engineering-spec.md §2.4）。
//
// 业务文件不得散落 reinterpret_cast；所有跨 ABI 的指针转换经本文件命名 helper：
//  - 字节/字符视图：bytesOf / mutableBytesOf / charsOf / mutableCharsOf；
//  - 布局兼容数组/结构：layoutCast；
//  - C 回调/符号函数指针：callbackPointer / symbolAs；
//  - Qt/JS 句柄与指针值：pointerValue / toQIntPtr / utf16Units / wideString。
#pragma once

#include <cstddef>
#include <cstdint>

namespace steer::boundary::ffi {

template <typename T>
[[nodiscard]] const std::uint8_t *bytesOf(const T *data) noexcept {
    return reinterpret_cast<const std::uint8_t *>(data);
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

template <typename To, typename From>
[[nodiscard]] To *layoutCast(From *data) noexcept {
    return reinterpret_cast<To *>(data);
}

template <typename Fn>
[[nodiscard]] const void *callbackPointer(Fn fn) noexcept {
    return reinterpret_cast<const void *>(fn);
}

template <typename Fn>
[[nodiscard]] Fn symbolAs(void *symbol) noexcept {
    return reinterpret_cast<Fn>(symbol);
}

[[nodiscard]] inline std::uintptr_t pointerValue(const void *pointer) noexcept {
    return reinterpret_cast<std::uintptr_t>(pointer);
}

template <typename T>
[[nodiscard]] std::uintptr_t pointerValue(const T *pointer) noexcept {
    return pointerValue(static_cast<const void *>(pointer));
}

[[nodiscard]] inline std::intptr_t intPtrValue(const void *pointer) noexcept {
    return reinterpret_cast<std::intptr_t>(pointer);
}

[[nodiscard]] inline const std::uint16_t *utf16Units(const char16_t *data) noexcept {
    return reinterpret_cast<const std::uint16_t *>(data);
}

template <typename Char>
[[nodiscard]] const wchar_t *wideString(const Char *data) noexcept {
    return reinterpret_cast<const wchar_t *>(data);
}

}  // namespace steer::boundary::ffi
