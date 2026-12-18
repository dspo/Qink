// engine:granted 能力：宿主会话级授予文件（GrantedFile）的独立能力面，与 engine:fs
// 分离——业务凭证模块专用（模型工具不 import 本模块，不能借它绕过 fs 围栏）。
// 导出 read(path) / write(path, content) 与凭证库面 readStore(name, key) /
// writeStore(name, key, value)，经 ExecutionWorld seam 的 active provider 委派
//（ReadGrantedFile / WriteGrantedFile / ReadGrantedStore / WriteGrantedStore）；
// 失败 → 可捕获的 PlainError（与 engine:fs 绑定同一错误面口径：quickjs-ng 的
// InternalError 不可捕获）。
#include <cstddef>
#include <cstring>
#include <memory>
#include <string_view>

#include "harness/exec_world.h"
#include "harness/harness.h"
#include "harness/io/granted_store.h"

namespace harness {

namespace {

// Consumer 解析点：每次绑定调用取 active provider 快照（支持运行期热替换）。
[[nodiscard]] std::shared_ptr<ExecutionWorld> ActiveWorld() { return kExecutionWorld.Resolve(); }

JSValue GrantedRead(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "read(path) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        return JS_ThrowPlainError(ctx, "granted.read: no execution world provider");
    }
    auto r = world->ReadGrantedFile(path);
    JS_FreeCString(ctx, path);
    if (!r) return JS_ThrowPlainError(ctx, "granted.read: %s", r.error().c_str());
    return JS_NewStringLen(ctx, r->data(), r->size());
}

JSValue GrantedWrite(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "write(path, content) required");
    const char *path = JS_ToCString(ctx, argv[0]);
    if (!path) return JS_EXCEPTION;
    std::size_t len = 0;
    const char *content = JS_ToCStringLen(ctx, &len, argv[1]);
    if (!content) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, path);
        JS_FreeCString(ctx, content);
        return JS_ThrowPlainError(ctx, "granted.write: no execution world provider");
    }
    auto r = world->WriteGrantedFile(path, std::string_view(content, len));
    JS_FreeCString(ctx, path);
    JS_FreeCString(ctx, content);
    if (!r) return JS_ThrowPlainError(ctx, "granted.write: %s", r.error().c_str());
    return JS_UNDEFINED;
}

JSValue GrantedStoreRead(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "readStore(name, key) required");
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    const char *key = JS_ToCString(ctx, argv[1]);
    if (!key) {
        JS_FreeCString(ctx, name);
        return JS_EXCEPTION;
    }
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, name);
        JS_FreeCString(ctx, key);
        return JS_ThrowPlainError(ctx, "granted.readStore: no execution world provider");
    }
    auto r = world->ReadGrantedStore(name, key);
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, key);
    if (!r) return JS_ThrowPlainError(ctx, "granted.readStore: %s", r.error().c_str());
    return JS_NewStringLen(ctx, r->data(), r->size());
}

JSValue GrantedStoreWrite(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_ThrowTypeError(ctx, "writeStore(name, key, value) required");
    const char *name = JS_ToCString(ctx, argv[0]);
    if (!name) return JS_EXCEPTION;
    const char *key = JS_ToCString(ctx, argv[1]);
    if (!key) {
        JS_FreeCString(ctx, name);
        return JS_EXCEPTION;
    }
    std::size_t len = 0;
    const char *value = JS_ToCStringLen(ctx, &len, argv[2]);
    if (!value) {
        JS_FreeCString(ctx, name);
        JS_FreeCString(ctx, key);
        return JS_EXCEPTION;
    }
    auto world = ActiveWorld();
    if (!world) {
        JS_FreeCString(ctx, name);
        JS_FreeCString(ctx, key);
        JS_FreeCString(ctx, value);
        return JS_ThrowPlainError(ctx, "granted.writeStore: no execution world provider");
    }
    auto r = world->WriteGrantedStore(name, key, std::string_view(value, len));
    JS_FreeCString(ctx, name);
    JS_FreeCString(ctx, key);
    JS_FreeCString(ctx, value);
    if (!r) return JS_ThrowPlainError(ctx, "granted.writeStore: %s", r.error().c_str());
    return JS_UNDEFINED;
}

int GrantedInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "read", JS_NewCFunction(ctx, GrantedRead, "read", 1));
    JS_SetModuleExport(ctx, m, "write", JS_NewCFunction(ctx, GrantedWrite, "write", 2));
    JS_SetModuleExport(ctx, m, "readStore", JS_NewCFunction(ctx, GrantedStoreRead, "readStore", 2));
    JS_SetModuleExport(ctx, m, "writeStore",
                       JS_NewCFunction(ctx, GrantedStoreWrite, "writeStore", 3));
    return 0;
}

}  // namespace

JSModuleDef *LoadGrantedModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, GrantedInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "read");
    JS_AddModuleExport(ctx, m, "write");
    JS_AddModuleExport(ctx, m, "readStore");
    JS_AddModuleExport(ctx, m, "writeStore");
    return m;
}

}  // namespace harness