// 能力模块：engine:runtime / engine:state。architecture.md §6。
// 所有外部交互表现为 async/await Promise（sleep/setTimeout）；emit 提供事件观测面。
// M13-a：createAbortController() 提供取消原语（AbortSignal/AbortController，web 标准形状）。
#include <algorithm>
#include <chrono>
#include <cstdio>
#include <memory>
#include <mutex>
#include <string_view>
#include <utility>
#include <vector>

#include "harness/boundary/qjs.h"
#include "harness/boundary/system.h"
#include "harness/boundary/uv.h"
#include "harness/harness.h"

namespace harness {

static Session *Sess(JSContext *ctx) { return boundary::quickjs::contextOpaque<Session>(ctx); }

static void EraseTimer(Session *s, Timer *t) {
    auto &v = s->timers;
    v.erase(std::remove(v.begin(), v.end(), t), v.end());
}

// event loop lag（worker.event_loop_lag_ms）：定时器实际 fire 时刻 - 计划 deadline。
// 定时器是 loop 唯一的时间基准，lateness 即事件循环被长任务/回调阻塞的程度。
static void ObserveTimerLag(const Timer *t) {
    const auto late = std::chrono::steady_clock::now() - t->deadline;
    const double ms = std::chrono::duration<double, std::milli>(late).count();
    obs::Metrics::Instance().observe("worker.event_loop_lag_ms", ms > 0.0 ? ms : 0.0);
}

// ---- sleep(ms) → Promise ----
static void OnSleepTimer(uv_timer_t *h) {
    Timer *t = boundary::uv::handleData<Timer>(boundary::uv::asHandle(h));
    t->fired = true;
    ObserveTimerLag(t);
    EraseTimer(t->session, t);
    uv_timer_stop(h);
    PendingPromise *pp = t->pp;
    Worker *w = t->worker;
    boundary::uv::closeHandleWithOwnedData<Timer>(boundary::uv::asHandle(h));
    // 完成事件经投递队列 → 唤醒 → resolve（architecture.md §2.1 / §3）
    w->post([pp]() { ResolveOnWorker(pp, JS_UNDEFINED); });
}

static JSValue RtSleep(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    Session *s = Sess(ctx);
    Worker *w = s->worker;
    int ms = 0;
    if (argc > 0) JS_ToInt32(ctx, &ms, argv[0]);
    if (ms < 0) ms = 0;
    return BridgeAsync(ctx, [ctx, s, w, ms](PendingPromise *pp) {
        auto timer = std::make_unique<Timer>();
        Timer *t = timer.get();
        t->pp = pp;
        t->ctx = ctx;
        t->session = s;
        t->worker = w;
        t->is_sleep = true;
        t->deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms);
        uv_timer_init(w->loop(), &t->handle);
        boundary::uv::attachHandleData(boundary::uv::asHandle(&t->handle), std::move(timer));
        s->timers.push_back(t);
        uv_timer_start(&t->handle, OnSleepTimer, static_cast<uint64_t>(ms), 0);
    });
}

// ---- setTimeout(fn, ms) → handle（参与 drain 计数，保证 ctx 存活到回调完成）----
static void OnTimeoutTimer(uv_timer_t *h) {
    Timer *t = boundary::uv::handleData<Timer>(boundary::uv::asHandle(h));
    t->fired = true;
    ObserveTimerLag(t);
    EraseTimer(t->session, t);
    uv_timer_stop(h);
    JSContext *ctx = t->ctx;
    Worker *w = t->worker;
    Session *s = t->session;
    JSValue fn = t->fn;
    t->fn = JS_UNDEFINED;  // 所有权移交投递任务
    boundary::uv::closeHandleWithOwnedData<Timer>(boundary::uv::asHandle(h));
    w->post([ctx, w, s, fn]() {
        w->enter_js();
        JSValue r = JS_Call(ctx, fn, JS_UNDEFINED, 0, nullptr);
        if (JS_IsException(r)) {
            JSValue e = JS_GetException(ctx);
            JS_FreeValue(ctx, e);
        } else {
            JS_FreeValue(ctx, r);
        }
        JS_FreeValue(ctx, fn);
        DrainMicrotasks(JS_GetRuntime(ctx));
        w->leave_js();
        s->DecPending();
    });
}

static JSValue RtSetTimeout(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    Session *s = Sess(ctx);
    Worker *w = s->worker;
    if (argc < 1 || !JS_IsFunction(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "setTimeout: function required");
    int ms = 0;
    if (argc > 1) JS_ToInt32(ctx, &ms, argv[1]);
    if (ms < 0) ms = 0;
    auto timer = std::make_unique<Timer>();
    Timer *t = timer.get();
    t->fn = JS_DupValue(ctx, argv[0]);
    t->ctx = ctx;
    t->session = s;
    t->worker = w;
    t->is_sleep = false;
    t->deadline = std::chrono::steady_clock::now() + std::chrono::milliseconds(ms);
    uv_timer_init(w->loop(), &t->handle);
    boundary::uv::attachHandleData(boundary::uv::asHandle(&t->handle), std::move(timer));
    s->timers.push_back(t);
    s->IncPending();
    uv_timer_start(&t->handle, OnTimeoutTimer, static_cast<uint64_t>(ms), 0);
    return JS_NewInt64(ctx, boundary::uv::encodeHandle(t));
}

// clearTimeout(handle) → bool（是否真正取消）：取消未触发的 setTimeout 定时器并释放
// 其回调与 pending 计数。句柄是不可信整数：先在本会话 timers 表内查找，绝不直接解引用
// （未知/已触发/已取消/属于其他会话 → false，幂等安全）。sleep 没有可取消句柄。
static JSValue RtClearTimeout(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    int64_t raw = 0;
    if (argc < 1 || !JS_IsNumber(argv[0])) return JS_FALSE;
    if (JS_ToInt64(ctx, &raw, argv[0]) < 0) return JS_FALSE;
    auto *t = boundary::uv::decodeHandle<Timer>(raw);
    if (t == nullptr) return JS_FALSE;
    Session *s = Sess(ctx);
    auto it = std::find(s->timers.begin(), s->timers.end(), t);
    if (it == s->timers.end()) return JS_FALSE;  // 非本会话/已触发/已取消
    if (t->is_sleep) return JS_FALSE;            // sleep 无句柄，不提供取消面
    s->timers.erase(it);
    t->fired = true;
    uv_timer_stop(&t->handle);
    JS_FreeValue(ctx, t->fn);
    t->fn = JS_UNDEFINED;
    boundary::uv::closeHandleWithOwnedData<Timer>(boundary::uv::asHandle(&t->handle));
    s->DecPending();
    return JS_TRUE;
}

// ---- now() / traceId() / log() / emit() / exit() ----
static JSValue RtNow(JSContext *ctx, JSValueConst, int, JSValueConst *) {
    auto ms = std::chrono::duration_cast<std::chrono::milliseconds>(
                  std::chrono::system_clock::now().time_since_epoch())
                  .count();
    return JS_NewFloat64(ctx, static_cast<double>(ms));
}

static JSValue RtTraceId(JSContext *ctx, JSValueConst, int, JSValueConst *) {
    return JS_NewString(ctx, Sess(ctx)->trace_id.c_str());
}

static JSValue RtLog(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    Session *s = Sess(ctx);
    std::string level = argc > 0 ? Stringify(ctx, argv[0]) : "info";
    std::string msg = argc > 1 ? Stringify(ctx, argv[1]) : "";
    std::fprintf(stderr, "[%s] %s: %s\n", s->trace_id.c_str(), level.c_str(), msg.c_str());
    return JS_UNDEFINED;
}

static JSValue RtEmit(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    Session *s = Sess(ctx);
    std::string type = argc > 0 ? Stringify(ctx, argv[0]) : "";
    std::string payload = argc > 1 ? JsonStringify(ctx, argv[1]) : "null";
    SessionEmit(s, type, payload);
    return JS_UNDEFINED;
}

// 统一 emit 通道（P0a）：先入批式缓冲（CLI/测试兼容不变），有 sink 再同步回调
// （worker 线程；契约①②见 harness.h EventSink——回入/异常由 BND-SYS 边界兜底）。
void SessionEmit(Session *s, const std::string &type, const std::string &payload) {
    s->events.emplace_back(type, payload);
    if (s->sink) {
        // 契约②：异常不得穿越 C 边界——由 BND-SYS 吞掉并继续（业务/会话不受影响）。
        static_cast<void>(boundary::invokeNoThrow([&] { s->sink(type, payload); }));
    }
}

// print(line)：原样写 stdout（+'\n'，fflush）——CLI 业务脚本输出 raw JSON 的出口。
// 与 emit（进程内事件缓冲，宿主读取）不同，print 直接面向进程 stdout。
static JSValue RtPrint(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    std::string line = argc > 0 ? Stringify(ctx, argv[0]) : "";
    line.push_back('\n');
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fflush(stdout);
    return JS_UNDEFINED;
}

static JSValue RtExit(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    Session *s = Sess(ctx);
    int code = 0;
    if (argc > 0) JS_ToInt32(ctx, &code, argv[0]);
    s->exit_code = code;
    s->done = true;
    // 延迟销毁：标记 DRAINING，drain 点（栈空 + 在途归零）才释放 ctx（§3.5 / §7.2）
    s->worker->request_session_destroy(s);
    return JS_UNDEFINED;
}

// ---- engine:state（字符串 KV，进程局部）----
static JSValue StGet(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 2) return JS_UNDEFINED;
    Worker *w = Sess(ctx)->worker;
    std::string key = Stringify(ctx, argv[0]) + ":" + Stringify(ctx, argv[1]);
    auto it = w->kv.find(key);
    if (it == w->kv.end()) return JS_UNDEFINED;
    return JS_NewString(ctx, it->second.c_str());
}

static JSValue StSet(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 3) return JS_UNDEFINED;
    Worker *w = Sess(ctx)->worker;
    std::string key = Stringify(ctx, argv[0]) + ":" + Stringify(ctx, argv[1]);
    w->kv[key] = Stringify(ctx, argv[2]);
    return JS_UNDEFINED;
}

// ---- AbortController（M13-a）：取消原语 ----
// AbortSignal 是 opaque JSClass 句柄，持有与引擎原语共享的 AbortState（shared_ptr）。
// 监听器不放在 C++ 侧：回调闭包常捕获 controller/signal（signal → 监听器 → 闭包 →
// signal 的环），C++ 持有的原生引用会让 JS GC 认为该环仍存活（finalizer 永不触发 →
// 泄漏，触发 JS_FreeRuntime 的 gc_obj_list 断言）。监听器改存 signal 对象的内部
// 非枚举数组属性（__abortListeners），引用全部由 GC 追踪，环可正常回收。
// abort() 是 JS 调用，天然在 loop 线程同步派发；监听器异常按未捕获异常记录（stderr），
// 不中断派发、不破坏 loop。controller.abort 用 JS_NewCFunctionData 绑定 signal 对象
//（脱开 controller 调用仍有效）。
namespace {

// 内部监听器数组属性名（非枚举；用户可见面之外的引擎私有槽）。
constexpr const char *kListenersProp = "__abortListeners";

struct AbortSignalHandle {
    AbortStatePtr state;  // 与 engine:process 等原语共享的取消标志
};

AbortSignalHandle *SignalOf(JSContext *ctx, JSValueConst value) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::AbortSignal);
    return boundary::quickjs::borrowOpaque<AbortSignalHandle>(value, id);
}

// 内部监听器数组（缺失/被篡改 → 重建，绝不静默丢注册）。返回 owned 引用。
JSValue ListenerArray(JSContext *ctx, JSValueConst signal) {
    JSValue array = JS_GetPropertyStr(ctx, signal, kListenersProp);
    if (JS_IsArray(array)) return array;
    JS_FreeValue(ctx, array);
    array = JS_NewArray(ctx);
    if (JS_IsException(array)) return array;
    // 非枚举内部属性；值引用移交属性（失败时 quickjs 自行释放）。
    if (JS_DefinePropertyValueStr(ctx, signal, kListenersProp, JS_DupValue(ctx, array),
                                  JS_PROP_CONFIGURABLE) < 0) {
        JS_FreeValue(ctx, array);
        return JS_EXCEPTION;
    }
    return array;
}

// 追加监听器（addEventListener）。失败 → false（异常已挂起或内部属性不可写）。
[[nodiscard]] bool AppendListener(JSContext *ctx, JSValueConst signal, JSValueConst fn) {
    JSValue array = ListenerArray(ctx, signal);
    if (JS_IsException(array)) return false;
    JSValue len_value = JS_GetPropertyStr(ctx, array, "length");
    uint32_t len = 0;
    const bool ok = JS_ToUint32(ctx, &len, len_value) == 0 &&
                    JS_SetPropertyUint32(ctx, array, len, JS_DupValue(ctx, fn)) >= 0;
    JS_FreeValue(ctx, len_value);
    JS_FreeValue(ctx, array);
    return ok;
}

// 可捕获的 AbortError（DOM 惯例：name 判别，message 恒 "aborted"）。quickjs-ng v0.18
// 无 JS_ThrowError；InternalError 被标记为 uncatchable，禁用。
JSValue AbortError(JSContext *ctx) {
    JSValue err = JS_NewError(ctx);
    if (JS_IsException(err)) return err;
    JS_SetPropertyStr(ctx, err, "name", JS_NewString(ctx, "AbortError"));
    JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "aborted"));
    return err;
}

// 监听器异常报告（DOM 等价：报为未捕获异常，不中断 abort 派发）。优先 stack（定位
// 抛出点），无 stack 的 Error 退化为 JSON；不执行任何用户代码（不调用 toString）。
void ReportListenerError(JSContext *ctx, JSValue error) {
    std::string text;
    if (JS_IsObject(error)) {
        JSValue stack = JS_GetPropertyStr(ctx, error, "stack");
        if (JS_IsString(stack)) text = Stringify(ctx, stack);
        JS_FreeValue(ctx, stack);
        if (text.empty()) text = JsonStringify(ctx, error);
    } else {
        const char *s = JS_ToCString(ctx, error);  // 原始值（number/string/...）
        text = s ? s : "<unknown>";
        JS_FreeCString(ctx, s);
    }
    std::fprintf(stderr, "[harness] abort listener threw: %s\n", text.c_str());
}

// 置位共享标志（幂等：exchange 保证只派发一次）并同步调用全部监听器。
// 先置位后派发（监听器内读 signal.aborted 必为 true，DOM 同）；快照后立即清空数组，
// 派发中新增的监听器不在本轮（DOM 同），也不在数组中堆积。
// 返回 false 表示异常已挂起（OOM 面），调用方返回 JS_EXCEPTION。
[[nodiscard]] bool FireAbort(JSContext *ctx, JSValueConst signal, AbortSignalHandle *handle) {
    if (handle->state->aborted.exchange(true, std::memory_order_acq_rel)) return true;
    JSValue array = ListenerArray(ctx, signal);
    if (JS_IsException(array)) return false;
    JSValue len_value = JS_GetPropertyStr(ctx, array, "length");
    uint32_t len = 0;
    if (JS_ToUint32(ctx, &len, len_value) < 0) len = 0;
    JS_FreeValue(ctx, len_value);
    // 防御：数组在用户可见对象上，length 可能被篡改成巨值（稀疏遍历/巨量预分配 = 挂起）。
    // 正常注册路径远低于上限；超限的条目不再派发（不影响 first_kMaxListeners 个监听器）。
    constexpr uint32_t kMaxListeners = 1024;
    if (len > kMaxListeners) len = kMaxListeners;
    std::vector<JSValue> listeners;
    listeners.reserve(len);
    for (uint32_t i = 0; i < len; ++i) {
        listeners.push_back(JS_GetPropertyUint32(ctx, array, i));  // owned 快照
    }
    JS_SetPropertyStr(ctx, array, "length", JS_NewInt32(ctx, 0));
    JS_FreeValue(ctx, array);
    // 逐个派发；原数组已清空，快照引用在此全量释放（任一读取异常 → 停止后续调用，
    // 但不遗留快照引用）。
    bool ok = true;
    for (JSValue fn : listeners) {
        if (!ok || JS_IsException(fn)) {
            ok = false;  // 异常已从属性读取挂起
            JS_FreeValue(ctx, fn);
            continue;
        }
        JSValue result = JS_Call(ctx, fn, JS_UNDEFINED, 0, nullptr);
        if (JS_IsException(result)) {
            JSValue error = JS_GetException(ctx);
            ReportListenerError(ctx, error);
            JS_FreeValue(ctx, error);
        } else {
            JS_FreeValue(ctx, result);
        }
        JS_FreeValue(ctx, fn);
    }
    return ok;
}

// aborted 的 getter（活读共享原子标志，跨线程置位也能观测到）。注册为普通 C 函数
//（JS_CFUNC_generic）：quickjs 以 argc=0 / this_val=对象 调用 getter，签名一致，
// 免去 JSCFunction* 函数指针强转（-Wcast-function-type-mismatch）。
JSValue SignalAbortedGetter(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    AbortSignalHandle *handle = SignalOf(ctx, this_val);
    if (!handle) return JS_ThrowTypeError(ctx, "aborted: not an AbortSignal");
    return JS_NewBool(ctx, handle->state->aborted.load(std::memory_order_relaxed));
}

JSValue SignalThrowIfAborted(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    AbortSignalHandle *handle = SignalOf(ctx, this_val);
    if (!handle) return JS_ThrowTypeError(ctx, "throwIfAborted: not an AbortSignal");
    if (handle->state->aborted.load(std::memory_order_relaxed))
        return JS_Throw(ctx, AbortError(ctx));
    return JS_UNDEFINED;
}

// addEventListener(type, fn)：只支持 "abort"（其他 type 按 DOM 语义静默忽略）。
// 已取消的信号不再登记（abort 事件已经派发过，DOM 同）。
JSValue SignalAddEventListener(JSContext *ctx, JSValueConst this_val, int argc,
                               JSValueConst *argv) {
    AbortSignalHandle *handle = SignalOf(ctx, this_val);
    if (!handle) return JS_ThrowTypeError(ctx, "addEventListener: not an AbortSignal");
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "addEventListener(type, fn): type must be a string");
    size_t len = 0;
    const char *type = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!type) return JS_EXCEPTION;
    const bool is_abort = std::string_view(type, len) == "abort";
    JS_FreeCString(ctx, type);
    if (!is_abort) return JS_UNDEFINED;
    if (argc < 2 || !JS_IsFunction(ctx, argv[1]))
        return JS_ThrowTypeError(ctx, "addEventListener(\"abort\", fn): fn must be a function");
    if (handle->state->aborted.load(std::memory_order_relaxed)) return JS_UNDEFINED;
    if (!AppendListener(ctx, this_val, argv[1])) return JS_EXCEPTION;
    return JS_UNDEFINED;
}

// controller.abort()（JS_NewCFunctionData 绑定 signal 对象于 func_data[0]）。
JSValue ControllerAbort(JSContext *ctx, JSValueConst, int, JSValueConst *, int,
                        JSValueConst *func_data) {
    if (AbortSignalHandle *handle = SignalOf(ctx, func_data[0])) {
        if (!FireAbort(ctx, func_data[0], handle)) return JS_EXCEPTION;
    }
    return JS_UNDEFINED;
}

void SignalFinalizer(JSRuntime *rt, JSValueConst val) {
    // 无 JS 引用需要释放（监听器归 GC）；只需回收 C++ 句柄（shared_ptr 成员随之收尾）。
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::AbortSignal);
    static_cast<void>(boundary::quickjs::takeOpaque<AbortSignalHandle>(val, id));
}

JSValue RtCreateAbortController(JSContext *ctx, JSValueConst, int, JSValueConst *) {
    auto state = std::make_shared<AbortState>();
    JsValue signal(ctx, JS_NewObjectClass(ctx, RuntimeClassId(JS_GetRuntime(ctx),
                                                              HarnessClassSlot::AbortSignal)));
    if (JS_IsException(signal.get())) return signal.release();
    auto handle = std::make_unique<AbortSignalHandle>();
    handle->state = std::move(state);
    boundary::quickjs::attachOpaque(signal.get(),
                                    std::move(handle));  // 所有权移交 JS 对象（finalizer 释放）

    JsValue getter(ctx, JS_NewCFunction(ctx, SignalAbortedGetter, "get aborted", 0));
    if (JS_IsException(getter.get())) return getter.release();
    const JSAtom aborted_atom = JS_NewAtom(ctx, "aborted");
    JS_DefinePropertyGetSet(ctx, signal.get(), aborted_atom, getter.release(), JS_UNDEFINED,
                            JS_PROP_CONFIGURABLE);  // getter 引用移交属性
    JS_FreeAtom(ctx, aborted_atom);
    JS_SetPropertyStr(ctx, signal.get(), "throwIfAborted",
                      JS_NewCFunction(ctx, SignalThrowIfAborted, "throwIfAborted", 0));
    JS_SetPropertyStr(ctx, signal.get(), "addEventListener",
                      JS_NewCFunction(ctx, SignalAddEventListener, "addEventListener", 2));

    JsValue controller(ctx, JS_NewObject(ctx));
    if (JS_IsException(controller.get())) return controller.release();
    // signal 属性持自己的引用；func_data 借用 signal.get()（CFunctionData 内拷）。
    JS_SetPropertyStr(ctx, controller.get(), "signal", JS_DupValue(ctx, signal.get()));
    JSValue data[1] = {signal.get()};
    JSValue abort_fn = JS_NewCFunctionData2(ctx, ControllerAbort, "abort", 0, 0, 1, data);
    if (JS_IsException(abort_fn)) return abort_fn;
    JS_SetPropertyStr(ctx, controller.get(), "abort", abort_fn);
    return controller.release();
}

}  // namespace

// AbortSignal 对象 → 共享 AbortState（非信号对象返回 nullptr）。engine:process 用它
// 从 options.signal 提取跨线程取消标志。
AbortStatePtr AbortStateOf(JSContext *ctx, JSValueConst value) {
    AbortSignalHandle *handle = SignalOf(ctx, value);
    return handle ? handle->state : nullptr;
}

JSValue NewAbortError(JSContext *ctx) { return AbortError(ctx); }

void RegisterAbortClass(JSRuntime *rt) {
    JSClassDef def{};
    def.class_name = "AbortSignal";
    def.finalizer = SignalFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::AbortSignal, &def);
}

// ---- 模块注册 ----
static int RuntimeInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "sleep", JS_NewCFunction(ctx, RtSleep, "sleep", 1));
    JS_SetModuleExport(ctx, m, "setTimeout", JS_NewCFunction(ctx, RtSetTimeout, "setTimeout", 2));
    JS_SetModuleExport(ctx, m, "clearTimeout",
                       JS_NewCFunction(ctx, RtClearTimeout, "clearTimeout", 1));
    JS_SetModuleExport(ctx, m, "now", JS_NewCFunction(ctx, RtNow, "now", 0));
    JS_SetModuleExport(ctx, m, "traceId", JS_NewCFunction(ctx, RtTraceId, "traceId", 0));
    JS_SetModuleExport(ctx, m, "log", JS_NewCFunction(ctx, RtLog, "log", 2));
    JS_SetModuleExport(ctx, m, "emit", JS_NewCFunction(ctx, RtEmit, "emit", 2));
    JS_SetModuleExport(ctx, m, "print", JS_NewCFunction(ctx, RtPrint, "print", 1));
    JS_SetModuleExport(ctx, m, "exit", JS_NewCFunction(ctx, RtExit, "exit", 1));
    JS_SetModuleExport(ctx, m, "createAbortController",
                       JS_NewCFunction(ctx, RtCreateAbortController, "createAbortController", 0));
    return 0;
}

JSModuleDef *LoadRuntimeModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, RuntimeInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "sleep");
    JS_AddModuleExport(ctx, m, "setTimeout");
    JS_AddModuleExport(ctx, m, "clearTimeout");
    JS_AddModuleExport(ctx, m, "now");
    JS_AddModuleExport(ctx, m, "traceId");
    JS_AddModuleExport(ctx, m, "log");
    JS_AddModuleExport(ctx, m, "emit");
    JS_AddModuleExport(ctx, m, "print");
    JS_AddModuleExport(ctx, m, "exit");
    JS_AddModuleExport(ctx, m, "createAbortController");
    return m;
}

static int StateInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "get", JS_NewCFunction(ctx, StGet, "get", 2));
    JS_SetModuleExport(ctx, m, "set", JS_NewCFunction(ctx, StSet, "set", 3));
    return 0;
}

JSModuleDef *LoadStateModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, StateInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "get");
    JS_AddModuleExport(ctx, m, "set");
    return m;
}

// ---- engine:host（P0a）：宿主命令注入的最小公开面 ----
// onCommand(handler)：注册宿主命令处理器（SessionHandle::PostCommand 投递的 JSON 文本，
// 在会话 worker 线程回调）。单槽（重复注册覆盖前值）；teardown 时随 ctx 释放。
// 这是宿主→JS 的唯一注入通道：业务 control dispatcher（dispatch.js）据此消费命令，
// 只入队、不直插 agent loop 安全边界。
static JSValue HostOnCommand(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    Session *s = Sess(ctx);
    if (argc < 1 || !JS_IsFunction(ctx, argv[0]))
        return JS_ThrowTypeError(ctx, "onCommand(handler): handler must be a function");
    if (!JS_IsUndefined(s->host_on_command)) JS_FreeValue(ctx, s->host_on_command);
    s->host_on_command = JS_DupValue(ctx, argv[0]);
    return JS_UNDEFINED;
}

static int HostInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "onCommand", JS_NewCFunction(ctx, HostOnCommand, "onCommand", 1));
    return 0;
}

JSModuleDef *LoadHostModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, HostInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "onCommand");
    return m;
}

}  // namespace harness
