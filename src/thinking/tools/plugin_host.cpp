// 第三方插件宿主进程（M7-a，architecture.md §15.4–15.6）。
//
// 这是「不可信 JS 的牢笼」：进程内嵌 quickjs-ng，但**不注册任何 net/fs/process
// 原生能力**——插件可见的 engine:* 模块全部是 RPC 代理，编组为 {id, method, params}
// 帧发往可信核心，由核心按 manifest 强制授权后回包。宿主额外承担：
//  - 内存上限 + 每执行片墙钟 SLA（InterruptHandler）；
//  - 全局 eval 中和（保留 JS_Eval 内部 eval_internal）；
//  - 源码加载（JS_Eval module；绝不 JS_ReadObject——不可信字节码 = 任意代码执行）。
// 进程崩溃/被 kill 只会让核心侧该插件的在途 RPC 失败，核心不受影响。
//
// 用法：harness-plugin-host <ipc-fd> <entry.js> [--memory-mb N] [--wall-ms N]
//                            [--plugin-id ID]
// 只接受 argv 指定的入口源码文件：宿主没有其它文件系统入口。M7-b 在启动时对自身
// 施加 rlimits + 平台沙箱（macOS seatbelt / Linux seccomp+landlock），并把落地
// 报表随 ready 帧回核心；详见 sandbox.h。多文件相对 import 在 M7-a 不支持
// （loader 只认 engine:*）。
#include <signal.h>
#include <unistd.h>

#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstdio>
#include <fcntl.h>
#include <cerrno>
#include <cstring>
#include <format>
#include <fstream>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

#include "harness/boundary/qjs.h"
#include "harness/plugin/ipc.h"
#include "harness/plugin/json_wire.h"
#include "harness/plugin/sandbox.h"
#include "quickjs.h"
#include "harness/boundary/ffi.h"

namespace {

using harness::plugin::FrameStatus;
using harness::plugin::JsonValue;

constexpr std::size_t kMaxSourceBytes = 8 * 1024 * 1024;
constexpr std::size_t kMaxMicrotaskPumps = 1000000;

// 被 await 的 Promise 的落定状态。回调经 JS_NewCFunctionData 的 int64 func_data
// 持有本对象指针；未落定的对象会寄存到 HostState::awaits，保证回调永不悬垂。
struct AwaitState {
    bool done = false;
    bool failed = false;
    JSValue value = JS_UNDEFINED;
    std::string error;
};

struct HostState {
    int fd = -1;
    std::string plugin_id;
    std::chrono::milliseconds wall{30000};
    std::chrono::steady_clock::time_point deadline =
        std::chrono::steady_clock::now() + std::chrono::hours(24);
    std::uint64_t next_id = 1;
    bool disconnected = false;
    bool shutdown = false;
    JSValue module_ns = JS_UNDEFINED;  // 入口模块命名空间（exports）
    // OS 沙箱自报（M7-b）：ApplySandbox 的报表 JSON，随 ready 帧发回核心。
    JsonValue sandbox_report;
    std::vector<std::unique_ptr<AwaitState>> awaits;
};

int OnInterrupt(JSContext*, void* opaque) {
    const auto* state = static_cast<const HostState*>(opaque);
    return std::chrono::steady_clock::now() > state->deadline ? 1 : 0;
}

std::string ExceptionText(JSContext* ctx) {
    JSValue exception = JS_GetException(ctx);
    std::string text;
    if (JS_IsError(exception)) {
        JSValue message = JS_GetPropertyStr(ctx, exception, "message");
        if (JS_IsString(message)) {
            const char* raw = JS_ToCString(ctx, message);
            if (raw != nullptr) {
                text = raw;
                JS_FreeCString(ctx, raw);
            }
        }
        JS_FreeValue(ctx, message);
    }
    if (text.empty()) {
        const char* raw = JS_ToCString(ctx, exception);
        if (raw != nullptr) {
            text = raw;
            JS_FreeCString(ctx, raw);
        }
    }
    JS_FreeValue(ctx, exception);
    return text.empty() ? "exception" : text;
}

// JS 值 → JSON 文本（JSON.stringify；undefined/不可 stringify 的顶层 → null）。
std::expected<std::string, std::string> Stringify(JSContext* ctx, JSValueConst value) {
    if (JS_IsUndefined(value)) return std::string("null");
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue json = JS_GetPropertyStr(ctx, global, "JSON");
    JSValue stringify = JS_GetPropertyStr(ctx, json, "stringify");
    JSValue result = JS_Call(ctx, stringify, json, 1, &value);
    std::expected<std::string, std::string> out = std::unexpected("JSON.stringify failed");
    if (JS_IsException(result)) {
        out = std::unexpected(ExceptionText(ctx));
    } else if (JS_IsUndefined(result)) {
        out = std::string("null");
    } else {
        std::size_t length = 0;
        const char* text = JS_ToCStringLen(ctx, &length, result);
        if (text != nullptr) {
            out = std::string(text, length);
            JS_FreeCString(ctx, text);
        } else {
            out = std::unexpected(ExceptionText(ctx));
        }
    }
    JS_FreeValue(ctx, result);
    JS_FreeValue(ctx, stringify);
    JS_FreeValue(ctx, json);
    JS_FreeValue(ctx, global);
    return out;
}

JSValue JsonToJs(JSContext* ctx, const JsonValue& value) {
    if (value.is_null()) return JS_NULL;
    if (value.is_bool()) return JS_NewBool(ctx, value.as_bool());
    if (value.is_number()) {
        const double number = value.as_number();
        if (std::isfinite(number) && number == std::trunc(number) &&
            std::abs(number) <= 9.0e15)
            return JS_NewInt64(ctx, static_cast<std::int64_t>(number));
        return JS_NewFloat64(ctx, number);
    }
    if (value.is_string()) {
        const std::string* text = value.as_string();
        return JS_NewStringLen(ctx, text->data(), text->size());
    }
    if (value.is_array()) {
        JSValue array = JS_NewArray(ctx);
        if (JS_IsException(array)) return array;
        std::uint32_t index = 0;
        for (const auto& item : *value.as_array()) {
            JSValue converted = JsonToJs(ctx, item);
            if (JS_IsException(converted)) {
                JS_FreeValue(ctx, array);
                return converted;
            }
            if (JS_SetPropertyUint32(ctx, array, index++, converted) < 0) {
                JS_FreeValue(ctx, array);
                return JS_EXCEPTION;
            }
        }
        return array;
    }
    JSValue object = JS_NewObject(ctx);
    if (JS_IsException(object)) return object;
    for (const auto& [key, item] : *value.as_object()) {
        JSValue converted = JsonToJs(ctx, item);
        if (JS_IsException(converted)) {
            JS_FreeValue(ctx, object);
            return converted;
        }
        if (JS_SetPropertyStr(ctx, object, key.c_str(), converted) < 0) {
            JS_FreeValue(ctx, object);
            return JS_EXCEPTION;
        }
    }
    return object;
}

// Promise 回调：通过 func_data[0] 的 int64 找回 AwaitState。
JSValue AwaitResolve(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv, int,
                     JSValueConst* func_data) {
    std::int64_t raw = 0;
    JS_ToInt64(ctx, &raw, func_data[0]);  // 指针经 JS_NewInt64 存（<2^53 精确），用 ToInt64 取回
    auto* state = harness::boundary::ffi::fromToken<AwaitState>(raw);
    if (!state->done) {
        state->done = true;
        state->value = argc > 0 ? JS_DupValue(ctx, argv[0]) : JS_UNDEFINED;
    }
    return JS_UNDEFINED;
}

JSValue AwaitReject(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv, int,
                    JSValueConst* func_data) {
    std::int64_t raw = 0;
    JS_ToInt64(ctx, &raw, func_data[0]);  // 指针经 JS_NewInt64 存（<2^53 精确），用 ToInt64 取回
    auto* state = harness::boundary::ffi::fromToken<AwaitState>(raw);
    if (!state->done) {
        state->done = true;
        state->failed = true;
        if (argc > 0) {
            const char* reason = JS_ToCString(ctx, argv[0]);
            if (reason != nullptr) {
                state->error = reason;
                JS_FreeCString(ctx, reason);
            }
        }
        if (state->error.empty()) state->error = "promise rejected";
    }
    return JS_UNDEFINED;
}

// 等 Promise 落定（必要时泵微任务）。非 thenable 直接复制值。
// 成功时 *resolved 接管一个 owned 引用（调用方 Free）。
bool AwaitSettled(JSContext* ctx, HostState* hostPtr, JSValueConst value, JSValue* resolved,
                  std::string* error) {
    auto& host = *hostPtr;
    JSValue probe = JS_GetPropertyStr(ctx, value, "then");
    const bool thenable = JS_IsFunction(ctx, probe);
    JS_FreeValue(ctx, probe);
    if (!thenable) {
        *resolved = JS_DupValue(ctx, value);
        return true;
    }

    auto holder = std::make_unique<AwaitState>();
    AwaitState* state = holder.get();
    JSValue data = JS_NewInt64(ctx, harness::boundary::ffi::toToken(state));
    JSValue resolve = JS_NewCFunctionData(ctx, AwaitResolve, 1, 0, 1, &data);
    JSValue reject = JS_NewCFunctionData(ctx, AwaitReject, 1, 0, 1, &data);
    JS_FreeValue(ctx, data);
    if (JS_IsException(resolve) || JS_IsException(reject)) {
        JS_FreeValue(ctx, resolve);
        JS_FreeValue(ctx, reject);
        *error = "cannot attach promise handlers";
        return false;
    }
    JSValue then_fn = JS_GetPropertyStr(ctx, value, "then");
    JSValue argv[2] = {resolve, reject};
    JSValue call = JS_Call(ctx, then_fn, value, 2, argv);
    JS_FreeValue(ctx, then_fn);
    JS_FreeValue(ctx, resolve);
    JS_FreeValue(ctx, reject);
    if (JS_IsException(call)) {
        *error = ExceptionText(ctx);
        JS_FreeValue(ctx, call);
        return false;
    }
    JS_FreeValue(ctx, call);

    JSRuntime* rt = JS_GetRuntime(ctx);
    std::size_t pumps = 0;
    while (!state->done) {
        JSContext* job_ctx = nullptr;
        const int rc = JS_ExecutePendingJob(rt, &job_ctx);
        if (rc == 0) break;
        if (rc < 0) {  // 清掉 job 级异常（promise 反应已按 rejection 语义走 reject 回调）
            JSValue exception = JS_GetException(ctx);
            JS_FreeValue(ctx, exception);
        }
        if (++pumps > kMaxMicrotaskPumps) {
            *error = "microtask starvation";
            host.awaits.push_back(std::move(holder));
            return false;
        }
        if (host.disconnected || host.shutdown) {
            *error = "core disconnected";
            host.awaits.push_back(std::move(holder));
            return false;
        }
    }
    if (!state->done) {
        // 永不落定的 Promise：对象必须活到进程结束（回调仍可能被触发）。
        *error = "promise did not settle";
        host.awaits.push_back(std::move(holder));
        return false;
    }
    if (state->failed) {
        *error = state->error.empty() ? "promise rejected" : state->error;
        return false;
    }
    *resolved = state->value;  // 所有权转移
    state->value = JS_UNDEFINED;
    return true;  // 已落定：回调不会再触发，holder 随作用域释放
}

// ---- IPC 客户端：同步请求/响应（宿主单线程，block 等回包是预期行为）----
enum class RpcStatus { Ok, Error, Disconnected };

RpcStatus RpcCall(HostState* hostPtr, std::string_view method, JsonValue params, JsonValue* result,
                  std::string* error) {
    auto& host = *hostPtr;
    JsonValue request;
    const auto request_id = host.next_id++;
    request.Set("id", JsonValue(static_cast<double>(request_id)));
    request.Set("method", JsonValue(std::string(method)));
    request.Set("params", std::move(params));
    std::string io_error;
    if (!harness::plugin::WriteFrame(host.fd, request.Dump(), &io_error)) {
        host.disconnected = true;
        *error = "ipc write failed: " + io_error;
        return RpcStatus::Disconnected;
    }
    for (;;) {
        std::string text;
        const FrameStatus status = harness::plugin::ReadFrame(host.fd, &text, &io_error);
        if (status != FrameStatus::Ok) {
            host.disconnected = true;
            *error = "core disconnected: " + io_error;
            return RpcStatus::Disconnected;
        }
        auto parsed = JsonValue::Parse(text);
        if (!parsed) {
            host.disconnected = true;
            *error = "protocol error: " + parsed.error();
            return RpcStatus::Disconnected;
        }
        const JsonValue& frame = *parsed;
        const JsonValue* method_field = frame.Find("method");
        const JsonValue* id_field = frame.Find("id");
        if (method_field != nullptr) {
            // 核心等待能力回包期间不应发起反向调用（CallPlugin 已在核心侧串行化）。
            if (id_field != nullptr && id_field->is_number()) {
                JsonValue busy;
                busy.Set("id", JsonValue(static_cast<double>(id_field->as_int64())));
                busy.Set("error", JsonValue("plugin busy: executing an engine call"));
                std::string ignored;
                (void)harness::plugin::WriteFrame(host.fd, busy.Dump(), &ignored);
            } else if (method_field->is_string() &&
                       *method_field->as_string() == "shutdown") {
                host.shutdown = true;
                *error = "shutdown requested";
                return RpcStatus::Disconnected;
            }
            continue;
        }
        if (id_field == nullptr || !id_field->is_number()) {
            host.disconnected = true;
            *error = "protocol error: response without id";
            return RpcStatus::Disconnected;
        }
        if (static_cast<std::uint64_t>(id_field->as_int64()) != request_id)
            continue;  // 迟到/无关回包
        if (const JsonValue* failure = frame.Find("error")) {
            *error = failure->is_string() ? *failure->as_string() : failure->Dump();
            return RpcStatus::Error;
        }
        const JsonValue* value = frame.Find("result");
        *result = value != nullptr ? *value : JsonValue(nullptr);
        return RpcStatus::Ok;
    }
}

JSValue CapabilityCall(JSContext* ctx, const char* method, JsonValue params) {
    auto* host = harness::boundary::quickjs::contextOpaque<HostState>(ctx);
    JsonValue result;
    std::string error;
    const RpcStatus status = RpcCall(host, method, std::move(params), &result, &error);
    if (status == RpcStatus::Ok) return JsonToJs(ctx, result);
    return JS_ThrowPlainError(ctx, "%s: %s", method, error.c_str());
}

// ---- engine:fs（全部经 RPC 由核心代做，宿主进程本身无文件系统能力）----
JSValue FsReadFile(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "read_file(path, offset?, limit?) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (path == nullptr) return JS_EXCEPTION;
    JsonValue params;
    params.Set("path", JsonValue(path));
    JS_FreeCString(ctx, path);
    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        std::int64_t offset = 0;
        if (JS_ToInt64(ctx, &offset, argv[1]) < 0) return JS_EXCEPTION;
        if (offset != 0) params.Set("offset", JsonValue(static_cast<double>(offset)));
    }
    if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) {
        std::int64_t limit = 0;
        if (JS_ToInt64(ctx, &limit, argv[2]) < 0) return JS_EXCEPTION;
        if (limit != 0) params.Set("limit", JsonValue(static_cast<double>(limit)));
    }
    return CapabilityCall(ctx, "engine:fs.read_file", std::move(params));
}

JSValue FsWriteFile(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 2) return JS_ThrowTypeError(ctx, "write_file(path, content) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (path == nullptr) return JS_EXCEPTION;
    std::size_t length = 0;
    const char* content = JS_ToCStringLen(ctx, &length, argv[1]);
    if (content == nullptr) {
        JS_FreeCString(ctx, path);
        return JS_EXCEPTION;
    }
    JsonValue params;
    params.Set("path", JsonValue(path));
    params.Set("content", JsonValue(std::string(content, length)));
    JS_FreeCString(ctx, content);
    JS_FreeCString(ctx, path);
    return CapabilityCall(ctx, "engine:fs.write_file", std::move(params));
}

JSValue FsExists(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "exists(path) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (path == nullptr) return JS_EXCEPTION;
    JsonValue params;
    params.Set("path", JsonValue(path));
    JS_FreeCString(ctx, path);
    return CapabilityCall(ctx, "engine:fs.exists", std::move(params));
}

JSValue FsListDir(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "list_dir(path) required");
    const char* path = JS_ToCString(ctx, argv[0]);
    if (path == nullptr) return JS_EXCEPTION;
    JsonValue params;
    params.Set("path", JsonValue(path));
    JS_FreeCString(ctx, path);
    return CapabilityCall(ctx, "engine:fs.list_dir", std::move(params));
}

// ---- engine:runtime（日志/事件同样回核心：宿主 stdout/stderr 不是业务出口）----
JSValue RtLog(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    JsonValue params;
    // level/message 都以文本表达（message 非字符串时走 JSON.stringify），核心侧记录。
    std::string level = "info";
    if (argc > 0) {
        const char* raw = JS_ToCString(ctx, argv[0]);
        if (raw == nullptr) return JS_EXCEPTION;
        level = raw;
        JS_FreeCString(ctx, raw);
    }
    std::string message;
    if (argc > 1) {
        auto text = Stringify(ctx, argv[1]);
        if (!text) return JS_ThrowPlainError(ctx, "log: %s", text.error().c_str());
        message = *text;
    }
    params.Set("level", JsonValue(std::move(level)));
    params.Set("message", JsonValue(std::move(message)));
    return CapabilityCall(ctx, "engine:runtime.log", std::move(params));
}

JSValue RtEmit(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "emit(type, payload?) required");
    const char* raw_type = JS_ToCString(ctx, argv[0]);
    if (raw_type == nullptr) return JS_EXCEPTION;
    std::string type = raw_type;
    JS_FreeCString(ctx, raw_type);
    JsonValue payload;
    if (argc > 1) {
        auto text = Stringify(ctx, argv[1]);
        if (!text) return JS_ThrowPlainError(ctx, "emit: %s", text.error().c_str());
        auto parsed = JsonValue::Parse(*text);
        if (!parsed) return JS_ThrowPlainError(ctx, "emit: %s", parsed.error().c_str());
        payload = std::move(*parsed);
    }
    JsonValue params;
    params.Set("type", JsonValue(std::move(type)));
    params.Set("payload", std::move(payload));
    return CapabilityCall(ctx, "engine:runtime.emit", std::move(params));
}

// ---- 模块注册：只有 RPC 代理模块，没有任何原生能力 ----
int FsModuleInit(JSContext* ctx, JSModuleDef* module) {
    JS_SetModuleExport(ctx, module, "read_file",
                       JS_NewCFunction(ctx, FsReadFile, "read_file", 3));
    JS_SetModuleExport(ctx, module, "write_file",
                       JS_NewCFunction(ctx, FsWriteFile, "write_file", 2));
    JS_SetModuleExport(ctx, module, "exists", JS_NewCFunction(ctx, FsExists, "exists", 1));
    JS_SetModuleExport(ctx, module, "list_dir",
                       JS_NewCFunction(ctx, FsListDir, "list_dir", 1));
    return 0;
}

JSModuleDef* LoadFsModule(JSContext* ctx, const char* name) {
    JSModuleDef* module = JS_NewCModule(ctx, name, FsModuleInit);
    if (module == nullptr) return nullptr;
    JS_AddModuleExport(ctx, module, "read_file");
    JS_AddModuleExport(ctx, module, "write_file");
    JS_AddModuleExport(ctx, module, "exists");
    JS_AddModuleExport(ctx, module, "list_dir");
    return module;
}

int RuntimeModuleInit(JSContext* ctx, JSModuleDef* module) {
    JS_SetModuleExport(ctx, module, "log", JS_NewCFunction(ctx, RtLog, "log", 2));
    JS_SetModuleExport(ctx, module, "emit", JS_NewCFunction(ctx, RtEmit, "emit", 2));
    return 0;
}

JSModuleDef* LoadRuntimeModule(JSContext* ctx, const char* name) {
    JSModuleDef* module = JS_NewCModule(ctx, name, RuntimeModuleInit);
    if (module == nullptr) return nullptr;
    JS_AddModuleExport(ctx, module, "log");
    JS_AddModuleExport(ctx, module, "emit");
    return module;
}

char* NormalizeModule(JSContext* ctx, const char*, const char* name, void*) {
    return js_strdup(ctx, name);
}

JSModuleDef* LoadModule(JSContext* ctx, const char* name, void*) {
    if (std::strcmp(name, "engine:fs") == 0) return LoadFsModule(ctx, name);
    if (std::strcmp(name, "engine:runtime") == 0) return LoadRuntimeModule(ctx, name);
    // 其它模块（含本地相对 import）在 M7-a 不向插件开放。
    JS_ThrowReferenceError(ctx, "module not available to plugins: %s", name);
    return nullptr;
}

// 白名单 intrinsic 基线（与 src/harness/worker.cpp InstallAgentIntrinsics 同构，
// 固定 profile 防漏装；此处是独立最小进程，故不共享内部实现）。
void InstallPluginIntrinsics(JSContext* ctx) {
    JS_AddIntrinsicBaseObjects(ctx);  // 必须最先（会安装全局 eval，稍后中和）
    JS_AddIntrinsicDate(ctx);
    JS_AddIntrinsicRegExp(ctx);
    JS_AddIntrinsicJSON(ctx);
    JS_AddIntrinsicMapSet(ctx);
    JS_AddIntrinsicTypedArrays(ctx);
    JS_AddIntrinsicPromise(ctx);
    JS_AddIntrinsicBigInt(ctx);
    // 引擎自身 JS_Eval 的前提是 ctx->eval_internal；全局 eval 另行中和。
    JS_AddIntrinsicEval(ctx);
}

bool ReadSourceFile(const std::string& path, std::string* source, std::string* error) {
    std::ifstream file(path, std::ios::binary);
    if (!file) {
        *error = std::format("cannot open plugin source {}: {}", path, std::strerror(errno));
        return false;
    }
    source->assign(kMaxSourceBytes + 1, '\0');
    file.read(source->data(), static_cast<std::streamsize>(source->size()));
    const auto got = static_cast<std::size_t>(file.gcount());
    if (!file.eof() && file.fail()) {
        *error = "read plugin source failed";
        return false;
    }
    if (got > kMaxSourceBytes) {
        *error = "plugin source too large";
        return false;
    }
    source->resize(got);
    return true;
}

// ---- 帧写出工具 ----
void SendFrame(HostState* hostPtr, const JsonValue& frame) {
    auto& host = *hostPtr;
    std::string error;
    if (!harness::plugin::WriteFrame(host.fd, frame.Dump(), &error)) host.disconnected = true;
}

void SendLoadError(HostState* hostPtr, std::string_view message) {
    auto& host = *hostPtr;
    JsonValue params;
    params.Set("message", JsonValue(std::string(message)));
    JsonValue frame;
    frame.Set("method", JsonValue("load_error"));
    frame.Set("params", std::move(params));
    SendFrame(&host, frame);
}

void ReplyResult(HostState* hostPtr, std::int64_t id, std::string_view result_json) {
    auto& host = *hostPtr;
    auto parsed = JsonValue::Parse(result_json);
    JsonValue frame;
    frame.Set("id", JsonValue(static_cast<double>(id)));
    frame.Set("result", parsed ? std::move(*parsed) : JsonValue(nullptr));
    SendFrame(&host, frame);
}

void ReplyError(HostState* hostPtr, std::int64_t id, std::string_view error) {
    auto& host = *hostPtr;
    JsonValue frame;
    frame.Set("id", JsonValue(static_cast<double>(id)));
    frame.Set("error", JsonValue(std::string(error)));
    SendFrame(&host, frame);
}

// 加载入口源码：COMPILE_ONLY 拿 module def → JS_EvalFunction 求值（始终返回 promise，
// 含 TLA）→ 泵微任务直到落定 → 取命名空间作为 CallPlugin 的导出表。
// source 由 main 在 OS 沙箱施加前读入（入口路径来自可信核心 argv，非插件输入），
// 因此这里的求值只面对内存中的不可信文本，宿主不需要任何残留 fs 入口。
bool LoadPluginSource(JSContext* ctx, HostState* hostPtr, const std::string& entry,
                      const std::string& source, std::string* error) {
    auto& host = *hostPtr;
    host.deadline = std::chrono::steady_clock::now() + host.wall;
    JSValue compiled = JS_Eval(ctx, source.c_str(), source.size(), entry.c_str(),
                               JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(compiled)) {
        *error = ExceptionText(ctx);
        return false;
    }
    if (JS_VALUE_GET_TAG(compiled) != JS_TAG_MODULE) {
        JS_FreeValue(ctx, compiled);
        *error = "plugin entry is not an ES module";
        return false;
    }
    auto* module = static_cast<JSModuleDef*>(JS_VALUE_GET_PTR(compiled));
    JSValue evaluated = JS_EvalFunction(ctx, compiled);  // 所有权移交
    if (JS_IsException(evaluated)) {
        *error = ExceptionText(ctx);
        return false;
    }
    JSValue resolved = JS_UNDEFINED;
    const bool settled = AwaitSettled(ctx, &host, evaluated, &resolved, error);
    JS_FreeValue(ctx, evaluated);
    if (!settled) {
        JS_FreeValue(ctx, resolved);
        return false;
    }
    JS_FreeValue(ctx, resolved);
    if (host.disconnected || host.shutdown) {
        *error = "core disconnected during plugin load";
        return false;
    }
    JSValue namespace_value = JS_GetModuleNamespace(ctx, module);
    if (JS_IsException(namespace_value)) {
        *error = ExceptionText(ctx);
        return false;
    }
    host.module_ns = namespace_value;
    return true;
}

void SendReady(JSContext* ctx, HostState* hostPtr) {
    auto& host = *hostPtr;
    JsonValue::Array exports;
    if (!JS_IsUndefined(host.module_ns)) {
        JSPropertyEnum* table = nullptr;
        std::uint32_t count = 0;
        if (JS_GetOwnPropertyNames(ctx, &table, &count, host.module_ns,
                                   JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) == 0) {
            for (std::uint32_t i = 0; i < count; ++i) {
                const char* name = JS_AtomToCString(ctx, table[i].atom);
                if (name == nullptr) continue;
                // 只上报可调用函数：CallPlugin 的唯一合法目标（工具发现也依赖这一语义）。
                JSValue value = JS_GetPropertyStr(ctx, host.module_ns, name);
                if (JS_IsException(value)) {
                    JS_FreeValue(ctx, JS_GetException(ctx));  // 清异常：导出表降级
                } else if (JS_IsFunction(ctx, value)) {
                    exports.push_back(JsonValue(std::string(name)));
                }
                JS_FreeValue(ctx, value);
                JS_FreeCString(ctx, name);
            }
            JS_FreePropertyEnum(ctx, table, count);
        }
    }
    JsonValue params;
    params.Set("exports", JsonValue(std::move(exports)));
    if (!host.sandbox_report.is_null()) params.Set("sandbox", host.sandbox_report);
    JsonValue frame;
    frame.Set("method", JsonValue("ready"));
    frame.Set("params", std::move(params));
    SendFrame(&host, frame);
}

// 核心 → 插件：调用导出的函数（参数 JSON 数组，返回值 JSON 文本）。
void HandleCall(JSContext* ctx, HostState* hostPtr, std::int64_t id, const JsonValue& params) {
    auto& host = *hostPtr;
    const std::string name = params.GetString("name");
    const JsonValue* args = params.Find("args");
    if (name.empty() || args == nullptr || !args->is_array()) {
        ReplyError(&host, id, "call: name (string) and args (array) required");
        return;
    }
    JSValue function = JS_GetPropertyStr(ctx, host.module_ns, name.c_str());
    if (JS_IsException(function)) {
        ReplyError(&host, id, ExceptionText(ctx));
        return;
    }
    if (!JS_IsFunction(ctx, function)) {
        JS_FreeValue(ctx, function);
        ReplyError(&host, id, "function not exported: " + name);
        return;
    }
    std::vector<JSValue> argv;
    argv.reserve(args->as_array()->size());
    for (const auto& item : *args->as_array()) {
        JSValue value = JsonToJs(ctx, item);
        if (JS_IsException(value)) {
            for (JSValue arg : argv) JS_FreeValue(ctx, arg);
            JS_FreeValue(ctx, function);
            ReplyError(&host, id, "call: cannot convert arguments");
            return;
        }
        argv.push_back(value);
    }
    host.deadline = std::chrono::steady_clock::now() + host.wall;
    JSValue result =
        JS_Call(ctx, function, JS_UNDEFINED, static_cast<int>(argv.size()), argv.data());
    for (JSValue arg : argv) JS_FreeValue(ctx, arg);
    JS_FreeValue(ctx, function);
    if (JS_IsException(result)) {
        const std::string error = ExceptionText(ctx);
        JS_FreeValue(ctx, result);
        ReplyError(&host, id, error);
        return;
    }
    JSValue resolved = JS_UNDEFINED;
    std::string error;
    const bool ok = AwaitSettled(ctx, &host, result, &resolved, &error);
    JS_FreeValue(ctx, result);
    if (!ok) {
        JS_FreeValue(ctx, resolved);
        ReplyError(&host, id, error);
        return;
    }
    auto json = Stringify(ctx, resolved);
    JS_FreeValue(ctx, resolved);
    if (!json) {
        ReplyError(&host, id, json.error());
        return;
    }
    ReplyResult(&host, id, *json);
}

void Serve(JSContext* ctx, HostState* hostPtr) {
    auto& host = *hostPtr;
    while (!host.shutdown && !host.disconnected) {
        std::string text;
        std::string error;
        const FrameStatus status = harness::plugin::ReadFrame(host.fd, &text, &error);
        if (status != FrameStatus::Ok) return;
        auto parsed = JsonValue::Parse(text);
        if (!parsed) return;
        const JsonValue& frame = *parsed;
        const JsonValue* method = frame.Find("method");
        const JsonValue* id = frame.Find("id");
        if (method == nullptr || !method->is_string()) continue;  // 迟到回包无意义
        const std::string& name = *method->as_string();
        if (id == nullptr) {
            if (name == "shutdown") {
                host.shutdown = true;
                return;
            }
            continue;
        }
        if (!id->is_number()) return;
        if (name == "call") {
            HandleCall(ctx, &host, id->as_int64(), frame.At("params"));
        } else {
            ReplyError(&host, id->as_int64(), "unknown method: " + name);
        }
    }
}

// 正常退出：先释放 C 侧持有的 JSValue，再释放 context/runtime（Debug 下无 GC 泄漏）。
void CleanupRuntime(JSContext* ctx, JSRuntime* rt, HostState* hostPtr) {
    auto& host = *hostPtr;
    for (auto& await : host.awaits) {
        if (!JS_IsUndefined(await->value)) JS_FreeValue(ctx, await->value);
        await->value = JS_UNDEFINED;
    }
    host.awaits.clear();
    if (!JS_IsUndefined(host.module_ns)) JS_FreeValue(ctx, host.module_ns);
    host.module_ns = JS_UNDEFINED;
    JS_FreeContext(ctx);
    JS_RunGC(rt);
    JS_FreeRuntime(rt);
}

bool ParseUnsigned(std::string_view text, std::uint64_t* out) {
    if (text.empty()) return false;
    std::uint64_t value = 0;
    for (const char c : text) {
        if (c < '0' || c > '9') return false;
        value = value * 10 + static_cast<std::uint64_t>(c - '0');
        if (value > 100000000) return false;
    }
    *out = value;
    return true;
}

}  // namespace

int main(int argc, char** argv) {
    if (argc < 3) {
        std::fprintf(stderr,
                     "usage: harness-plugin-host <ipc-fd> <entry.js> [--memory-mb N] "
                     "[--wall-ms N] [--plugin-id ID]\n");
        return 2;
    }
    ::signal(SIGPIPE, SIG_IGN);  // 独立进程：写已死核心不杀自己（核心也会设置 SO_NOSIGPIPE）

    std::uint64_t ipc_fd = 0;
    if (!ParseUnsigned(argv[1], &ipc_fd) || ipc_fd > 100000) {
        std::fprintf(stderr, "plugin-host: invalid ipc fd: %s\n", argv[1]);
        return 2;
    }
    const std::string entry = argv[2];
    std::uint64_t memory_mb = 128;
    std::uint64_t wall_ms = 30000;
    std::string plugin_id = "plugin";
    for (int i = 3; i + 1 < argc; i += 2) {
        const std::string_view flag = argv[i];
        std::uint64_t value = 0;
        if (flag == "--memory-mb") {
            if (!ParseUnsigned(argv[i + 1], &value) || value < 1 || value > 8192) return 2;
            memory_mb = value;
        } else if (flag == "--wall-ms") {
            if (!ParseUnsigned(argv[i + 1], &value) || value < 1) return 2;
            wall_ms = value;
        } else if (flag == "--plugin-id") {
            plugin_id = argv[i + 1];
        } else {
            std::fprintf(stderr, "plugin-host: unknown flag: %s\n", argv[i]);
            return 2;
        }
    }

    HostState host;
    host.fd = static_cast<int>(ipc_fd);
    host.plugin_id = std::move(plugin_id);
    host.wall = std::chrono::milliseconds(wall_ms);

    // 入口源码硬约束：宿主只做 JS_Eval，绝不 JS_ReadObject 不可信字节码。
    const auto dot = entry.rfind('.');
    std::string extension = dot == std::string::npos ? "" : entry.substr(dot);
    for (char& c : extension)
        if (c >= 'A' && c <= 'Z') c = static_cast<char>(c - 'A' + 'a');
    if (extension == ".qbc") {
        SendLoadError(&host, "bytecode entry is rejected for untrusted plugins");
        return 1;
    }

    // 入口源码先读入内存（有界 8MB），再对自身施加 OS 沙箱：此后宿主不再需要任何
    // 文件系统入口，seatbelt 的 deny-default profile 无需 file-read 例外。
    std::string source;
    std::string read_error;
    if (!ReadSourceFile(entry, &source, &read_error)) {
        SendLoadError(&host, read_error);
        std::fprintf(stderr, "[plugin:%s] %s\n", host.plugin_id.c_str(), read_error.c_str());
        return 1;
    }

    // M7-b：OS 级硬兜底（rlimits + 平台沙箱）。单项失败只记录、不阻断宿主；必须在
    // JS 运行时创建与任何插件源码求值之前施加。报告随 ready 帧回核心（可观测性）。
    const harness::plugin::PluginSandboxReport sandbox =
        harness::plugin::ApplySandbox(memory_mb, wall_ms);
    host.sandbox_report = sandbox.ToJsonValue();

    JSRuntime* rt = JS_NewRuntime();
    if (rt == nullptr) {
        SendLoadError(&host, "cannot create plugin runtime");
        return 1;
    }
    JS_SetMemoryLimit(rt, static_cast<std::size_t>(memory_mb) * 1024 * 1024);
    JS_SetMaxStackSize(rt, 1024 * 1024);
    JS_SetInterruptHandler(rt, OnInterrupt, &host);

    JSContext* ctx = JS_NewContextRaw(rt);
    if (ctx == nullptr) {
        JS_FreeRuntime(rt);
        SendLoadError(&host, "cannot create plugin context");
        return 1;
    }
    InstallPluginIntrinsics(ctx);
    // 中和全局 eval：保留 ctx->eval_internal（JS_Eval/模块求值需要），阻断插件直接 eval。
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "eval", JS_UNDEFINED);
    JS_FreeValue(ctx, global);
    harness::boundary::quickjs::attachContextOpaque(ctx, &host);
    JS_SetModuleLoaderFunc(rt, NormalizeModule, LoadModule, nullptr);
    JS_UpdateStackTop(rt);

    std::string load_error;
    if (!LoadPluginSource(ctx, &host, entry, source, &load_error)) {
        SendLoadError(&host, load_error);
        std::fprintf(stderr, "[plugin:%s] load failed: %s\n", host.plugin_id.c_str(),
                     load_error.c_str());
        // 加载失败：进程即将退出，跳过 JS 释放（插件可残留任意对象，不值得冒断言风险）。
        std::fflush(stderr);
        _exit(1);
    }
    SendReady(ctx, &host);
    if (host.disconnected) {
        CleanupRuntime(ctx, rt, &host);
        return 1;
    }
    Serve(ctx, &host);
    CleanupRuntime(ctx, rt, &host);
    return host.disconnected ? 1 : 0;
}
