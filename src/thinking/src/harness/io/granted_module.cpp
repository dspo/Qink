// engine:granted 能力：宿主会话级授予文件（GrantedFile）的独立能力面，与 engine:fs
// 分离——业务凭证模块专用（模型工具不 import 本模块，不能借它绕过 fs 围栏）。
// 导出 read(path) / write(path, content)，经 ExecutionWorld seam 的 active provider
// 委派（ReadGrantedFile / WriteGrantedFile）；失败 → 可捕获的 PlainError（与
// engine:fs 绑定同一错误面口径：quickjs-ng 的 InternalError 不可捕获）。
#include <cstddef>
#include <memory>
#include <string_view>

#include "harness/exec_world.h"
#include "harness/harness.h"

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

int GrantedInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "read", JS_NewCFunction(ctx, GrantedRead, "read", 1));
    JS_SetModuleExport(ctx, m, "write", JS_NewCFunction(ctx, GrantedWrite, "write", 2));
    return 0;
}

}  // namespace

JSModuleDef *LoadGrantedModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, GrantedInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "read");
    JS_AddModuleExport(ctx, m, "write");
    return m;
}

}  // namespace harness