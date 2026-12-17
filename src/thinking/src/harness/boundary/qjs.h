// BND-FFI：QuickJS opaque / context opaque / runtime opaque 的所有权与访问收口
//（docs/cpp-qml-engineering-spec.md §2.4）。
//
// 业务模块不得直接调用 JS_{Get,Set}{Context,Runtime,}Opaque；所有 opaque 生命周期
// 经本文件：
//  - unique_ptr 托管对象：attachOpaque / takeOpaque / borrowOpaque；
//  - shared_ptr 托管对象：attachShared / takeShared / borrowShared；
//  - runtime/context opaque：attachRuntimeOpaque / takeRuntimeOpaque /
//    borrowRuntimeOpaque / attachContextOpaque / contextOpaque。
#pragma once

#include <memory>
#include <utility>

#include "quickjs.h"

namespace harness::boundary::quickjs {

template <typename T>
[[nodiscard]] T *borrowOpaque(JSValueConst value, JSClassID id) noexcept {
    return static_cast<T *>(JS_GetOpaque(value, id));
}

template <typename T>
[[nodiscard]] std::unique_ptr<T> takeOpaque(JSValueConst value, JSClassID id) noexcept {
    return std::unique_ptr<T>(borrowOpaque<T>(value, id));
}

template <typename T>
void attachOpaque(JSValue object, std::unique_ptr<T> value) noexcept {
    JS_SetOpaque(object, value.release());
}

template <typename T>
void attachShared(JSValue object, std::shared_ptr<T> value) noexcept {
    attachOpaque(object, std::make_unique<std::shared_ptr<T>>(std::move(value)));
}

template <typename T>
[[nodiscard]] T *borrowShared(JSValueConst value, JSClassID id) noexcept {
    auto *holder = borrowOpaque<std::shared_ptr<T>>(value, id);
    return holder != nullptr ? holder->get() : nullptr;
}

template <typename T>
[[nodiscard]] std::shared_ptr<T> takeShared(JSValueConst value, JSClassID id) noexcept {
    auto holder = takeOpaque<std::shared_ptr<T>>(value, id);
    return holder != nullptr ? std::move(*holder) : std::shared_ptr<T>{};
}

template <typename T>
void attachRuntimeOpaque(JSRuntime *runtime, std::unique_ptr<T> value) noexcept {
    JS_SetRuntimeOpaque(runtime, value.release());
}

template <typename T>
[[nodiscard]] T *borrowRuntimeOpaque(JSRuntime *runtime) noexcept {
    return static_cast<T *>(JS_GetRuntimeOpaque(runtime));
}

template <typename T>
[[nodiscard]] std::unique_ptr<T> takeRuntimeOpaque(JSRuntime *runtime) noexcept {
    return std::unique_ptr<T>(borrowRuntimeOpaque<T>(runtime));
}

template <typename T>
[[nodiscard]] T *contextOpaque(JSContext *ctx) noexcept {
    return static_cast<T *>(JS_GetContextOpaque(ctx));
}

template <typename T>
void attachContextOpaque(JSContext *ctx, T *value) noexcept {
    JS_SetContextOpaque(ctx, value);
}

}  // namespace harness::boundary::quickjs
