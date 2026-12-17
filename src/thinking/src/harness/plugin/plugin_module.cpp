// engine:plugin 能力（M7-c）：把第三方插件暴露给 JS 业务/agent loop。
//
// 机制全部在 plugin/plugin_manager.{h,cpp}（M7-a/b：子进程隔离 + 能力 RPC + manifest
// 权限 + OS 沙箱 + 崩溃遏制）；本层只做 JS 值转换、每 Worker（= 每 runtime）单例持有与
// 异步桥接。插件管理器挂在 Worker 而非进程全局：Worker 池 share-nothing（§15.2），
// 插件子进程与 runtime 一一对应，runtime 回收（StopAll）不跨 Worker 传染。
//
// 导出面（business/engine.d.ts 同步声明）：
//   loadPlugin(manifestPath, entryPath?) -> id           同步（spawn + ready 等待）
//   callPlugin(id, function, argsArray?, timeoutMs?)     Promise（CallPlugin 阻塞 RPC →
//                                                        后台线程 + BridgeAsync）
//   unloadPlugin(id) -> boolean                          同步（shutdown → reap）
//   plugins() -> [{id, alive}]
//   pluginEvents(id) -> [{type, payload}]
//   pluginExports(id) -> string[]                        ready 帧上报的可调用导出
// 错误面一律可捕获 PlainError（quickjs-ng v0.18 InternalError 不可捕获，保留给 OOM/中断）。
#include <chrono>
#include <cstdint>
#include <cstdlib>
#include <filesystem>
#include <format>
#include <memory>
#include <optional>
#include <string>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#include "harness/boundary/qjs.h"
#include "harness/boundary/system.h"
#include "harness/harness.h"
#include "harness/plugin/plugin_manager.h"

namespace harness {

namespace {

namespace fs = std::filesystem;

using plugin::PluginError;
using plugin::PluginManager;

// 可捕获错误（与 net/process 模块同形状；v0.18 InternalError 不可捕获）。
JSValue PlainError(JSContext *ctx, std::string_view message) {
    JSValue err = JS_NewError(ctx);
    JS_SetPropertyStr(ctx, err, "message", JS_NewStringLen(ctx, message.data(), message.size()));
    return err;
}

std::string ErrorText(std::string_view prefix, const PluginError &error) {
    return std::format("{}: {}: {}", prefix, error.code, error.message);
}

// host_path：显式 HARNESS_PLUGIN_HOST 优先（测试/嵌入方覆盖），否则按本可执行文件
// 同目录的 harness-plugin-host（CMake 产物与 CLI/e2e 同 build 目录）。找不到时留空，
// PluginManager::LoadPlugin 会以明确的 EINVAL 报错（不猜测、不静默禁用插件）。
std::string ResolveHostPath() {
    if (const char *env = std::getenv("HARNESS_PLUGIN_HOST"); env != nullptr && *env != '\0')
        return env;
    char buffer[8192];
    std::size_t size = sizeof(buffer);
    if (uv_exepath(buffer, &size) != 0) return {};
    std::error_code ec;
    const fs::path candidate =
        fs::path(std::string(buffer, size)).parent_path() / "harness-plugin-host";
    return fs::is_regular_file(candidate, ec) ? candidate.string() : std::string{};
}

// JS 字符串参数（严格 string；数字等不隐式转换）。
bool ReadStringArg(JSContext *ctx, JSValueConst value, std::string *out) {
    if (!JS_IsString(value)) {
        JS_ThrowTypeError(ctx, "expected a string");
        return false;
    }
    std::size_t length = 0;
    const char *text = JS_ToCStringLen(ctx, &length, value);
    if (text == nullptr) return false;  // 转换异常已挂到 ctx
    out->assign(text, length);
    JS_FreeCString(ctx, text);
    return true;
}

// callPlugin 的跨线程作业（process/ExecJob 同构）：后台线程跑阻塞 RPC，投递回 loop
// 落定 Promise。thread lambda 与投递 lambda 各持 shared_ptr，析构 join 兜底。
struct CallJob : std::enable_shared_from_this<CallJob> {
    Worker *worker = nullptr;
    JSContext *ctx = nullptr;
    PendingPromise *pp = nullptr;  // BridgeAsync 创建，仅 loop 线程读写
    PluginManager *manager = nullptr;
    std::string id;
    std::string function;
    std::string args_json;
    std::optional<std::chrono::milliseconds> timeout;
    std::thread thread;

    bool ok = false;
    std::string result_json;
    PluginError error;

    ~CallJob() {
        if (thread.joinable()) thread.join();
    }

    // ---- 后台线程：CallPlugin 阻塞（IPC 等待），绝不占 loop ----
    void Run() {
        auto result = manager->CallPlugin(id, function, args_json, timeout);
        if (result) {
            ok = true;
            result_json = std::move(*result);
        } else {
            error = std::move(result.error());
        }
        auto self = shared_from_this();  // 投递任务持引用，杜绝悬垂
        worker->post([self] { self->Deliver(); });
    }

    void Fail(std::string message) {
        error = PluginError{"ETHREAD", std::move(message)};
        auto self = shared_from_this();
        worker->post([self] { self->Deliver(); });
    }

    // ---- loop 线程：join 后台 → StreamEnd → resolve/reject ----
    void Deliver() {
        if (thread.joinable()) thread.join();  // 后台已收尾，即刻返回
        worker->StreamEnd();
        if (!ok) {
            RejectOnWorker(pp, PlainError(ctx, ErrorText("plugin.callPlugin", error)));
            return;
        }
        JSValue value = JS_ParseJSON(ctx, result_json.data(), result_json.size(), "plugin-result");
        if (JS_IsException(value)) {
            JSValue exception = JS_GetException(ctx);  // 清异常，统一走 reject 面
            JS_FreeValue(ctx, exception);
            RejectOnWorker(pp, PlainError(ctx, "plugin.callPlugin: plugin returned invalid JSON"));
            return;
        }
        ResolveOnWorker(pp, value);
    }
};

// loadPlugin(manifestPath, entryPath?) -> id（同步：spawn 子进程并等待 ready 帧）
JSValue PluginLoad(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1)
        return JS_ThrowTypeError(ctx,
                                 "loadPlugin(manifestPath, entryPath?) requires a manifest path");
    std::string manifest_path;
    if (!ReadStringArg(ctx, argv[0], &manifest_path)) return JS_EXCEPTION;
    std::string entry_path;
    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        if (!ReadStringArg(ctx, argv[1], &entry_path)) return JS_EXCEPTION;
    }
    Session *session = boundary::quickjs::contextOpaque<Session>(ctx);
    auto loaded = session->worker->plugin_manager()->LoadPlugin(manifest_path, entry_path);
    if (!loaded)
        return JS_ThrowPlainError(ctx, "%s",
                                  ErrorText("plugin.loadPlugin", loaded.error()).c_str());
    return JS_NewStringLen(ctx, loaded->data(), loaded->size());
}

// callPlugin(id, function, argsArray?, timeoutMs?) -> Promise<unknown>
JSValue PluginCall(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2)
        return JS_ThrowTypeError(
            ctx, "callPlugin(id, function, args?, timeoutMs?) requires id and function");
    auto job = std::make_shared<CallJob>();
    if (!ReadStringArg(ctx, argv[0], &job->id)) return JS_EXCEPTION;
    if (!ReadStringArg(ctx, argv[1], &job->function)) return JS_EXCEPTION;
    if (job->id.empty() || job->function.empty())
        return JS_ThrowTypeError(ctx, "callPlugin: id and function must be non-empty strings");

    job->args_json = "[]";
    if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) {
        if (!JS_IsArray(argv[2]))
            return JS_ThrowTypeError(ctx, "callPlugin: args must be an array");
        job->args_json = JsonStringify(ctx, argv[2]);
    }
    if (argc > 3 && !JS_IsUndefined(argv[3]) && !JS_IsNull(argv[3])) {
        double ms = 0;
        if (JS_ToFloat64(ctx, &ms, argv[3]) < 0) return JS_EXCEPTION;
        if (!(ms > 0) || ms > 3600000.0)
            return JS_ThrowTypeError(ctx, "callPlugin: timeoutMs must be within (0, 3600000]");
        job->timeout = std::chrono::milliseconds(static_cast<std::int64_t>(ms));
    }

    Session *session = boundary::quickjs::contextOpaque<Session>(ctx);
    job->worker = session->worker;
    job->ctx = ctx;
    job->manager = session->worker->plugin_manager();
    return BridgeAsync(ctx, [job](PendingPromise *pp) {
        job->pp = pp;
        job->worker->StreamBegin();  // 撑住事件循环直到 RPC 落定（std::thread 非 uv 句柄）
        auto started = boundary::startThread([job] { job->Run(); });
        if (started)
            job->thread = std::move(*started);
        else
            job->Fail("cannot start worker thread");
    });
}

// unloadPlugin(id) -> boolean（同步：shutdown → 关闭 IPC → 必要时 SIGKILL → reap）
JSValue PluginUnload(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "unloadPlugin(id) requires a plugin id");
    std::string id;
    if (!ReadStringArg(ctx, argv[0], &id)) return JS_EXCEPTION;
    Session *session = boundary::quickjs::contextOpaque<Session>(ctx);
    return JS_NewBool(ctx, session->worker->plugin_manager()->UnloadPlugin(id));
}

// plugins() -> [{id, alive}]
JSValue PluginList(JSContext *ctx, JSValueConst, int, JSValueConst *) {
    Session *session = boundary::quickjs::contextOpaque<Session>(ctx);
    PluginManager *manager = session->worker->plugin_manager();
    JSValue array = JS_NewArray(ctx);
    std::uint32_t index = 0;
    for (const auto &id : manager->PluginIds()) {
        JSValue item = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, item, "id", JS_NewStringLen(ctx, id.data(), id.size()));
        JS_SetPropertyStr(ctx, item, "alive", JS_NewBool(ctx, manager->Alive(id)));
        JS_SetPropertyUint32(ctx, array, index++, item);
    }
    return array;
}

// pluginEvents(id) -> [{type, payload}]（payload 为 host 上报的 JSON 值）
JSValue PluginEvents(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "pluginEvents(id) requires a plugin id");
    std::string id;
    if (!ReadStringArg(ctx, argv[0], &id)) return JS_EXCEPTION;
    Session *session = boundary::quickjs::contextOpaque<Session>(ctx);
    const auto events = session->worker->plugin_manager()->Events(id);
    JSValue array = JS_NewArray(ctx);
    std::uint32_t index = 0;
    for (const auto &event : events) {
        JSValue item = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, item, "type",
                          JS_NewStringLen(ctx, event.type.data(), event.type.size()));
        JSValue payload =
            JS_ParseJSON(ctx, event.payload.data(), event.payload.size(), "plugin-event");
        if (JS_IsException(payload)) {
            JS_FreeValue(ctx, JS_GetException(ctx));  // 清异常：payload 降级为 null
            payload = JS_NULL;
        }
        JS_SetPropertyStr(ctx, item, "payload", payload);
        JS_SetPropertyUint32(ctx, array, index++, item);
    }
    return array;
}

// pluginExports(id) -> string[]（ready 帧上报的可调用导出名）
JSValue PluginFunctions(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "pluginExports(id) requires a plugin id");
    std::string id;
    if (!ReadStringArg(ctx, argv[0], &id)) return JS_EXCEPTION;
    Session *session = boundary::quickjs::contextOpaque<Session>(ctx);
    const auto names = session->worker->plugin_manager()->Exports(id);
    JSValue array = JS_NewArray(ctx);
    std::uint32_t index = 0;
    for (const auto &name : names)
        JS_SetPropertyUint32(ctx, array, index++, JS_NewStringLen(ctx, name.data(), name.size()));
    return array;
}

int PluginInit(JSContext *ctx, JSModuleDef *module) {
    JS_SetModuleExport(ctx, module, "loadPlugin",
                       JS_NewCFunction(ctx, PluginLoad, "loadPlugin", 2));
    JS_SetModuleExport(ctx, module, "callPlugin",
                       JS_NewCFunction(ctx, PluginCall, "callPlugin", 4));
    JS_SetModuleExport(ctx, module, "unloadPlugin",
                       JS_NewCFunction(ctx, PluginUnload, "unloadPlugin", 1));
    JS_SetModuleExport(ctx, module, "plugins", JS_NewCFunction(ctx, PluginList, "plugins", 0));
    JS_SetModuleExport(ctx, module, "pluginEvents",
                       JS_NewCFunction(ctx, PluginEvents, "pluginEvents", 1));
    JS_SetModuleExport(ctx, module, "pluginExports",
                       JS_NewCFunction(ctx, PluginFunctions, "pluginExports", 1));
    return 0;
}

}  // namespace

// 每 Worker（= 每 JSRuntime / 每 OS 线程，share-nothing）一个插件管理器。仅 loop 线程
// 调用（engine:plugin 全部入口都在 JS 线程），后台线程只经 PluginManager 自身锁并发。
plugin::PluginManager *Worker::plugin_manager() {
    if (!plugin_manager_) {
        plugin::PluginManagerOptions options;
        options.host_path = ResolveHostPath();
        plugin_manager_ = std::make_unique<plugin::PluginManager>(std::move(options));
    }
    return plugin_manager_.get();
}

JSModuleDef *LoadPluginModule(JSContext *ctx, const char *name) {
    JSModuleDef *module = JS_NewCModule(ctx, name, PluginInit);
    if (module == nullptr) return nullptr;
    JS_AddModuleExport(ctx, module, "loadPlugin");
    JS_AddModuleExport(ctx, module, "callPlugin");
    JS_AddModuleExport(ctx, module, "unloadPlugin");
    JS_AddModuleExport(ctx, module, "plugins");
    JS_AddModuleExport(ctx, module, "pluginEvents");
    JS_AddModuleExport(ctx, module, "pluginExports");
    return module;
}

}  // namespace harness
