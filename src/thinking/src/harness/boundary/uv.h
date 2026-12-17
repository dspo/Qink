// BND-FFI：libuv handle 的 userdata 所有权与类型转换收口
//（docs/cpp-qml-engineering-spec.md §2.4）。
//
// uv_handle_t::data 常用来把 C++ 对象绑到 C handle 生命周期，finalizer 回调里回收。
// 业务模块经 attachHandleData 移交 unique_ptr、closeHandleWithOwnedData 关闭并回收，
// 避免在业务代码散落裸 new/delete 与 reinterpret_cast<uv_handle_t*>。
#pragma once

#include <uv.h>

#include <cstdint>
#include <memory>
#include <utility>

namespace harness::boundary::uv {

template <typename Handle>
[[nodiscard]] uv_handle_t *asHandle(Handle *handle) noexcept {
    return reinterpret_cast<uv_handle_t *>(handle);
}

template <typename T>
[[nodiscard]] T *handleData(const uv_handle_t *handle) noexcept {
    return static_cast<T *>(handle->data);
}

template <typename T>
void attachHandleData(uv_handle_t *handle, std::unique_ptr<T> value) noexcept {
    handle->data = value.release();
}

template <typename T>
[[nodiscard]] std::unique_ptr<T> takeHandleData(uv_handle_t *handle) noexcept {
    return std::unique_ptr<T>(static_cast<T *>(handle->data));
}

// JS 可见的整数句柄编码/解码（setTimeout 返回、clearTimeout 解析）收口于此。
template <typename T>
[[nodiscard]] std::int64_t encodeHandle(const T *pointer) noexcept {
    return static_cast<std::int64_t>(reinterpret_cast<std::uintptr_t>(pointer));
}

template <typename T>
[[nodiscard]] T *decodeHandle(std::int64_t raw) noexcept {
    return reinterpret_cast<T *>(static_cast<std::uintptr_t>(raw));
}

// 关闭 handle：uv close 回调执行时释放附着在 data 上的 T 所有权。
template <typename T>
void closeHandleWithOwnedData(uv_handle_t *handle) noexcept {
    uv_close(handle, [](uv_handle_t *h) { static_cast<void>(takeHandleData<T>(h)); });
}

}  // namespace harness::boundary::uv
