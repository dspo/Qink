// engine:jsonl 能力：通用 JSONL IO 原语（机制，无业务语义；architecture.md §18 M1-a）。
// append / read / writeAtomic / exists；C++ 层失败一律抛 JS 异常。
// 注意：操作失败用 PlainError（可捕获）而非 InternalError——quickjs-ng v0.18
// 将 InternalError 标记为 uncatchable（保留给 OOM/中断等引擎致命错误）。
#include "harness/harness.h"
#include "harness/io/jsonl.h"

#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace harness {

namespace {

JSValue JAppend(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "append(path, line) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    size_t len = 0;
    const char* line = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!line) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    auto r = jsonl::Append(path, std::string_view(line, len));
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, line);
    if (!r) return JS_ThrowPlainError(ctx, "jsonl.append: %s", r.error().c_str());
    return JS_UNDEFINED;
}

JSValue JRead(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "read(path) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto r = jsonl::Read(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "jsonl.read: %s", r.error().c_str());
    JSValue arr = JS_NewArray(ctx);
    uint32_t i = 0;
    for (const auto& line : *r)
        JS_SetPropertyUint32(ctx, arr, i++, JS_NewStringLen(ctx, line.data(), line.size()));
    return arr;
}

JSValue JWriteAtomic(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "writeAtomic(path, content) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    size_t len = 0;
    const char* content = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!content) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    auto r = jsonl::WriteAtomic(path, std::span<const char>(content, len));
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, content);
    if (!r) return JS_ThrowPlainError(ctx, "jsonl.writeAtomic: %s", r.error().c_str());
    return JS_UNDEFINED;
}

JSValue JExists(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "exists(path) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    const bool ok = jsonl::Exists(path);
    JS_FreeCString(ctx, path);
    return JS_NewBool(ctx, ok);
}

int JsonlInit(JSContext* ctx, JSModuleDef* m) {
    JS_SetModuleExport(ctx, m, "append", JS_NewCFunction(ctx, JAppend, "append", 2));
    JS_SetModuleExport(ctx, m, "read", JS_NewCFunction(ctx, JRead, "read", 1));
    JS_SetModuleExport(ctx, m, "writeAtomic", JS_NewCFunction(ctx, JWriteAtomic, "writeAtomic", 2));
    JS_SetModuleExport(ctx, m, "exists", JS_NewCFunction(ctx, JExists, "exists", 1));
    return 0;
}

}  // namespace

JSModuleDef* LoadJsonlModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, JsonlInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "append");
    JS_AddModuleExport(ctx, m, "read");
    JS_AddModuleExport(ctx, m, "writeAtomic");
    JS_AddModuleExport(ctx, m, "exists");
    return m;
}

}  // namespace harness
