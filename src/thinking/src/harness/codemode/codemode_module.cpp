// engine:codemode 能力（M4-a 执行 + M4-b 工具桥接）：codemode 沙箱执行。核心在
// codemode/codemode.{h,cpp}（纯机制）；此层做 JS 值转换
// + 异步桥接（复用 llm/process 模块的模式）：BridgeAsync 建 Promise → StreamBegin
// 撑住事件循环 → 后台大栈线程独占跑整个 VM（全新 runtime + context，见 codemode.cpp）
// → Worker::post 投递回 loop → ResolveOnWorker 落定 → StreamEnd。
// M4-b 工具桥接：execute(source, options?, toolCallback?) —— toolCallback 在主循环上
// 被逐个调用（派发面 = 业务 dispatch，hooks/锁/校验都在宿主层生效）。机制：沙箱线程
// 经 ToolBridge::PushCall 推调用 + 注入钩子唤醒主循环；主循环 DispatchPendingCalls
// 排空队列、经主 ctx 内的 helper 调 toolCallback（Promise reaction 链持有 sink 对象
// —— JS class 实例持 shared_ptr<ToolCallState>，finalizer 释放 → 无悬垂）；落定经
// fwd(state, ok, payload) 出口回推 ToolBridge::PushResult（cv 唤醒沙箱泵循环）。
// 失败也是结果（ExecuteResult.error 四向分类：Script/Timeout/Aborted/Sandbox），
// execute 永不 reject —— partial output 保留。
// 导出：execute(source, options?, toolCallback?) → Promise<ExecuteResult>。
#include <pthread.h>

#include <atomic>
#include <chrono>
#include <cstring>
#include <expected>
#include <format>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <type_traits>
#include <utility>
#include <variant>

#include "harness/boundary/qjs.h"
#include "harness/codemode/codemode.h"
#include "harness/harness.h"

namespace harness {

// worker.cpp Worker() 注册（per-runtime class id + def）。
namespace {

// VM 线程物理栈：须显著大于沙箱 JS 栈预算（kStackLimitBytes = 1MiB）。quickjs 的
// 溢出护栏按「距 JS_NewRuntime 调用点的真实栈距离」度量，超限抛干净的可捕获
// StackOverflow —— 前提是物理栈装得下整个预算。默认 std::thread 栈太小（macOS
// 512KiB）：JS 深递归会在护栏触发前耗尽物理栈（进程崩溃，ASan 下必现）。
// 此处显式 4MiB，物理栈装得下整个预算。
inline constexpr std::size_t kVmThreadStackBytes = std::size_t{4} * 1024 * 1024;

// RAII pthread（可指定栈大小的 std::thread 替身）：析构兜底 join，杜绝泄漏/悬垂。
// F 一次性任务经堆上 trampoline 接管（unique_ptr 持有，跑完即释）。
class VmThread {
public:
    VmThread() = default;
    ~VmThread() {
        if (started_ && !joined_) pthread_join(tid_, nullptr);
    }
    VmThread(const VmThread &) = delete;
    VmThread &operator=(const VmThread &) = delete;

    template <class F>
    bool Start(F &&fn) {
        pthread_attr_t attr;
        if (pthread_attr_init(&attr) != 0) return false;
        const bool sized = pthread_attr_setstacksize(&attr, kVmThreadStackBytes) == 0;
        if (!sized) {
            pthread_attr_destroy(&attr);
            return false;
        }
        // trampoline 接管所有权（C ABI 边界：release 后由 pthread 回调收进 unique_ptr；
        // 创建失败路径收回 unique_ptr，不散落裸 new/delete）。
        auto job = std::make_unique<std::decay_t<F>>(std::forward<F>(fn));
        auto *rawJob = job.release();
        const int rc = pthread_create(&tid_, &attr, &Trampoline<std::decay_t<F>>, rawJob);
        pthread_attr_destroy(&attr);
        if (rc != 0) {
            job.reset(rawJob);
            return false;
        }
        started_ = true;
        return true;
    }

    void Join() {
        if (started_ && !joined_) {
            pthread_join(tid_, nullptr);
            joined_ = true;
        }
    }

private:
    template <class F>
    static void *Trampoline(void *p) {
        std::unique_ptr<F> fn(static_cast<F *>(p));
        (*fn)();
        return nullptr;
    }

    pthread_t tid_{};
    bool started_ = false;
    bool joined_ = false;
};

double ElapsedMs(std::chrono::steady_clock::time_point t0) {
    return std::chrono::duration_cast<std::chrono::duration<double, std::milli>>(
               std::chrono::steady_clock::now() - t0)
        .count();
}

JSValue ResolvedPromise(JSContext *ctx, JSValue value) {
    JSValue funcs[2];
    JSValue p = JS_NewPromiseCapability(ctx, funcs);
    JSValue r = JS_Call(ctx, funcs[0], JS_UNDEFINED, 1, &value);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, funcs[0]);
    JS_FreeValue(ctx, funcs[1]);
    JS_FreeValue(ctx, value);
    return p;
}

// ExecResult → ExecuteResult JS 对象（结果契约见 engine.d.ts）。
JSValue BuildResult(JSContext *ctx, const codemode::ExecResult &r) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "text", JS_NewStringLen(ctx, r.text.data(), r.text.size()));
    JS_SetPropertyStr(ctx, o, "value",
                      r.value ? JS_NewStringLen(ctx, r.value->data(), r.value->size()) : JS_NULL);

    JSValue output = JS_NewArray(ctx);
    for (size_t i = 0; i < r.output.size(); ++i) {
        JSValue item = JS_NewObject(ctx);
        if (const auto *img = std::get_if<codemode::ImageItem>(&r.output[i].body)) {
            JS_SetPropertyStr(ctx, item, "type", JS_NewString(ctx, "image"));
            JS_SetPropertyStr(ctx, item, "data",
                              JS_NewStringLen(ctx, img->data.data(), img->data.size()));
            JS_SetPropertyStr(ctx, item, "mimeType",
                              JS_NewStringLen(ctx, img->mime.data(), img->mime.size()));
        } else {
            const auto &t = std::get<codemode::TextItem>(r.output[i].body);
            JS_SetPropertyStr(ctx, item, "type", JS_NewString(ctx, "text"));
            JS_SetPropertyStr(ctx, item, "text",
                              JS_NewStringLen(ctx, t.text.data(), t.text.size()));
            JS_SetPropertyStr(ctx, item, "console", JS_NewBool(ctx, r.output[i].console));
        }
        JS_SetPropertyUint32(ctx, output, static_cast<uint32_t>(i), item);
    }
    JS_SetPropertyStr(ctx, o, "output", output);
    if (r.truncated) {  // 软截断发生时带出全文
        JS_SetPropertyStr(ctx, o, "fullOutput",
                          JS_NewStringLen(ctx, r.full_output.data(), r.full_output.size()));
    }

    if (r.error) {
        JSValue e = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, e, "kind",
                          JS_NewString(ctx, codemode::ErrorKindName(r.error->kind)));
        JS_SetPropertyStr(ctx, e, "message",
                          JS_NewStringLen(ctx, r.error->message.data(), r.error->message.size()));
        if (!r.error->stack.empty())
            JS_SetPropertyStr(ctx, e, "stack",
                              JS_NewStringLen(ctx, r.error->stack.data(), r.error->stack.size()));
        JS_SetPropertyStr(ctx, o, "error", e);
    } else {
        JS_SetPropertyStr(ctx, o, "error", JS_NULL);
    }

    JS_SetPropertyStr(ctx, o, "wallTimeMs", JS_NewFloat64(ctx, r.wall_time_ms));

    JSValue set = JS_NewArray(ctx);
    for (size_t i = 0; i < r.store_writes.set.size(); ++i) {
        JSValue pair = JS_NewArray(ctx);
        JS_SetPropertyUint32(ctx, pair, 0,
                             JS_NewStringLen(ctx, r.store_writes.set[i].first.data(),
                                             r.store_writes.set[i].first.size()));
        JS_SetPropertyUint32(ctx, pair, 1,
                             JS_NewStringLen(ctx, r.store_writes.set[i].second.data(),
                                             r.store_writes.set[i].second.size()));
        JS_SetPropertyUint32(ctx, set, static_cast<uint32_t>(i), pair);
    }
    JSValue del = JS_NewArray(ctx);
    for (size_t i = 0; i < r.store_writes.del.size(); ++i) {
        JS_SetPropertyUint32(
            ctx, del, static_cast<uint32_t>(i),
            JS_NewStringLen(ctx, r.store_writes.del[i].data(), r.store_writes.del[i].size()));
    }
    JSValue writes = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, writes, "set", set);
    JS_SetPropertyStr(ctx, writes, "delete", del);
    JS_SetPropertyStr(ctx, o, "storeWrites", writes);

    // M4-b：嵌套工具调用记录（calls 截到前 kMaxRecordedCalls 条，totalCalls 恒为真实总数）。
    JSValue calls = JS_NewArray(ctx);
    for (size_t i = 0; i < r.calls.size(); ++i) {
        JSValue c = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, c, "name",
                          JS_NewStringLen(ctx, r.calls[i].name.data(), r.calls[i].name.size()));
        JS_SetPropertyStr(ctx, c, "status",
                          JS_NewString(ctx, codemode::CallStatusName(r.calls[i].status)));
        JS_SetPropertyStr(ctx, c, "durationMs", JS_NewFloat64(ctx, r.calls[i].duration_ms));
        JSValue errorValue = JS_NULL;
        const auto &call = r.calls[i];
        if (call.error.has_value()) {
            errorValue = JS_NewStringLen(ctx, call.error->data(), call.error->size());
        }
        JS_SetPropertyStr(ctx, c, "error", errorValue);
        JS_SetPropertyUint32(ctx, calls, static_cast<uint32_t>(i), c);
    }
    JS_SetPropertyStr(ctx, o, "calls", calls);
    JS_SetPropertyStr(ctx, o, "totalCalls", JS_NewInt64(ctx, static_cast<int64_t>(r.total_calls)));
    return o;
}

// ---- M4-b 工具桥接：toolCallback 派发面（全部仅主循环线程执行）----
// 一次嵌套调用的落定出口状态。经 sink JS 对象（CodemodeToolCall 类实例）进入 Promise
// reaction 链：reaction 存续 → sink 存续 → ToolCallState 存续 → job 存续，回调晚到
// 也无悬垂；finalizer 释放 shared_ptr。
struct ToolCallState {
    std::shared_ptr<class CodemodeJob> job;
    uint64_t call_id = 0;
    size_t slot = 0;  // records 预登记槽位（发射序；终态未落定保持 cancelled）
    std::chrono::steady_clock::time_point started;
};

void ToolCallFinalizer(JSRuntime *rt, JSValueConst v) {
    // 释放 opaque 持有的 shared_ptr 引用（投递链早于 GC 的情形由引用计数兜底）。
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::CodemodeToolCall);
    static_cast<void>(boundary::quickjs::takeShared<ToolCallState>(v, id));
}

}  // namespace

// per-runtime 注册（worker.cpp Worker() 调用）：class id 由 RuntimeClassIds 表按 runtime
// 分配（QuickJS class id 是 per-runtime 索引，不是进程全局常量）。
void RegisterCodemodeClass(JSRuntime *rt) {
    JSClassDef def{};
    def.class_name = "CodemodeToolCall";
    def.finalizer = ToolCallFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::CodemodeToolCall, &def);
}

namespace {

// 派发 helper（主 ctx 求值一次，存 job）：调 toolCallback 并把落定结果交回
// fwd(state, ok, payload)。同步抛错 / reject / JSON 序列化失败统一收敛为 fwd(0, 文本)
// —— 沙箱侧 reject(new Error(文本))，可捕获。fwd 以 state 为首参（reaction 链持引用
// 的载体），C 侧凭 class opaque 取回状态。
constexpr const char *kDispatchHelper = R"JS((function (cb, name, args, state, fwd) {
  let p;
  try {
    p = Promise.resolve(cb(name, args === undefined ? {} : args));
  } catch (e) {
    fwd(state, 0, String(e && e.message !== undefined ? e.message : e));
    return;
  }
  Promise.prototype.then.call(
    p,
    function (v) {
      let s;
      try {
        s = JSON.stringify(v === undefined ? null : v);
      } catch (err) {
        fwd(state, 0, String(err && err.message !== undefined ? err.message : err));
        return;
      }
      fwd(state, 1, s);
    },
    function (e) {
      fwd(state, 0,
        e instanceof Error ? String(e.message !== undefined ? e.message : e.name) : String(e));
    },
  );
}))JS";

// 单次 codemode 执行的跨线程作业：thread lambda 与投递 lambda 各持一个 shared_ptr
// （ExecJob 模式），析构 join，生命周期无悬垂。取消面：options.signal（AbortSignal →
// 共享 AbortState，job 持 shared_ptr 保活）存在时 VM 的 abort 标志直接指向它——run
// abort 即中断在途脚本（含等待嵌套工具期间的 25ms 步进轮询）；无 signal 时用 job 自有
// 标志（无人置位，仅缺省截止兜底）。
class CodemodeJob : public std::enable_shared_from_this<CodemodeJob> {
public:
    Worker *worker = nullptr;
    Session *session = nullptr;
    JSContext *ctx = nullptr;
    PendingPromise *pp = nullptr;                  // BridgeAsync 创建，仅 loop 线程读写
    codemode::VmParams params;                     // ParseSource 产物（loop 线程写入，后台只读）
    AbortStatePtr abort_state;                     // options.signal 的共享取消状态（可空）
    std::shared_ptr<std::atomic<bool>> abort;      // 无 signal 时的自有标志
    std::shared_ptr<codemode::ToolBridge> bridge;  // M4-b：传了 toolCallback 时非空
    JSValue tool_callback = JS_UNDEFINED;          // 主 ctx：execute 的 toolCallback（dup 持有）
    JSValue tool_settled = JS_UNDEFINED;           // 主 ctx：落定出口 C 函数（fwd 实现体）
    JSValue dispatch_helper = JS_UNDEFINED;        // 主 ctx：kDispatchHelper 求值产物
    VmThread thread;                               // 大栈 VM 线程（见 kVmThreadStackBytes）
    codemode::ExecResult result;  // 后台写 → post → loop 读（post 建立 happens-before）

    // ---- 桥接编排状态（仅主循环线程读写）----
    std::vector<codemode::CallRecord> records;  // 发射序预登记
    std::size_t in_flight = 0;                  // 已派发未落定的调用数

    ~CodemodeJob() {
        thread.Join();  // 兜底（Deliver 已正常 join）
        // 主 ctx 值释放：job 析构总在主循环（shared_ptr 释放序见文件头），或在 ctx
        // 终结路径（sink finalizer）——此时 JS_FreeValue 同 ctx 仍安全（同 LlmStream）。
        if (ctx) {
            JS_FreeValue(ctx, tool_callback);
            JS_FreeValue(ctx, tool_settled);
            JS_FreeValue(ctx, dispatch_helper);
        }
    }

    // ---- 后台线程：独占运行 VM 到完成 ----
    void Run() {
        std::atomic<bool> *cancel = abort_state ? &abort_state->aborted : abort.get();
        result = codemode::RunVm(params, cancel, bridge.get());
        auto sp = shared_from_this();  // 投递任务持引用，杜绝悬垂
        worker->post([sp] { sp->Deliver(); });
    }

    // 起线程失败等同步收尾：也要落定 Promise，不悬死会话 drain 计数。
    void Fail(std::string message) {
        auto sp = shared_from_this();
        worker->post([sp, message] {
            sp->result = codemode::ExecResult{};
            sp->result.error = codemode::ExecError{codemode::ErrorKind::Sandbox, message, {}};
            sp->Deliver();
        });
    }

    // ---- 主循环：排空 CallQueue，逐个派发给 toolCallback ----
    void DispatchPendingCalls() {
        if (!bridge) return;
        while (auto call = bridge->PopCall()) DispatchOne(std::move(*call));
    }

    // ---- 主循环：toolCallback 落定出口（fwd(state, ok, payload)）——
    // 记录更新 + 结果回推沙箱（PushResult 唤醒泵循环）----
    void FinishToolCall(uint64_t call_id, size_t slot,
                        std::chrono::steady_clock::time_point started, bool ok,
                        std::string payload) {
        // ok 路径解析 isError：isError=true 的结果仍 resolve 进沙箱（脚本可见错误面），
        // 记录按 error（：工具 Err → CallStatus::Error）。
        bool record_error = !ok;
        std::string err_text = payload;
        if (ok) {
            JsValue v(ctx, JS_ParseJSON(ctx, payload.c_str(), payload.size(), "<tool-result>"));
            if (JS_IsException(v.get())) {
                JsValue dropped(ctx, JS_GetException(ctx));
                record_error = true;
                err_text = "the tool result is not valid JSON";
            } else {
                JsValue ie(ctx, JS_GetPropertyStr(ctx, v.get(), "isError"));
                if (JS_ToBool(ctx, ie.get()) == 1) {
                    record_error = true;
                    JsValue out(ctx, JS_GetPropertyStr(ctx, v.get(), "output"));
                    err_text = Stringify(ctx, out.get());
                }
            }
        }
        SetRecord(slot, record_error ? codemode::CallStatus::Error : codemode::CallStatus::Ok,
                  ElapsedMs(started),
                  record_error
                      ? std::optional<std::string>(err_text.empty() ? "the tool failed" : err_text)
                      : std::nullopt);
        if (in_flight > 0) --in_flight;
        if (bridge) bridge->PushResult({call_id, ok, std::move(payload)});
    }

    // ---- loop 线程：join 后台 → 清桥接钩子（破 job↔bridge 引用环）→ 终态收尾 →
    // StreamEnd → 落定 Promise ----
    void Deliver() {
        thread.Join();  // 后台已收尾，即刻返回
        if (bridge) {
            bridge->on_call_enqueued = nullptr;  // 此刻沙箱线程已 join，清钩子无竞争
            // 终态时仍在队列的调用：按构造记录 cancelled。
            while (auto call = bridge->PopCall()) {
                codemode::CallRecord rec;
                rec.name = call->name;
                records.push_back(std::move(rec));
            }
        }
        // 结果面记录：calls 截前 100，totalCalls 恒为真实总数（port types.rs）。
        result.total_calls = records.size();
        result.calls = records;
        if (result.calls.size() > codemode::kMaxRecordedCalls) {
            result.calls.resize(codemode::kMaxRecordedCalls);
        }
        worker->StreamEnd();
        ResolveOnWorker(pp, BuildResult(ctx, result));
    }

private:
    void SetRecord(size_t slot, codemode::CallStatus status, double ms,
                   std::optional<std::string> error) {
        if (slot >= records.size()) return;  // 防御（槽位由派发面预登记，恒有效）
        records[slot].status = status;
        records[slot].duration_ms = ms;
        records[slot].error = std::move(error);
    }

    // 记录预登记（先占 cancelled 槽，落定时覆写）→ 在途上限
    // 检查（溢出即刻拒绝，不排队）→ 经 helper 调 toolCallback。
    void DispatchOne(codemode::ToolCallItem call) {
        codemode::CallRecord rec;
        rec.name = call.name;
        rec.status = codemode::CallStatus::Cancelled;
        records.push_back(std::move(rec));
        const size_t slot = records.size() - 1;

        if (in_flight >= codemode::kMaxInFlightCalls) {
            const std::string msg = std::format(
                "too many concurrent tool calls: the limit is {}. "
                "Await some calls before issuing more.",
                codemode::kMaxInFlightCalls);
            SetRecord(slot, codemode::CallStatus::Error, 0.0, msg);
            bridge->PushResult({call.call_id, false, msg});
            return;
        }

        // args JSON → 主 ctx 值（prelude JSON.stringify 的产物；非法 = 契约被破坏 →
        // 宿主不信任桥接流量，按错误拒绝）。
        JsValue args(
            ctx, JS_ParseJSON(ctx, call.args_json.c_str(), call.args_json.size(), "<tool-args>"));
        if (JS_IsException(args.get())) {
            JsValue dropped(ctx, JS_GetException(ctx));
            SetRecord(slot, codemode::CallStatus::Error, 0.0,
                      "the call arguments are not valid JSON");
            bridge->PushResult({call.call_id, false, "the call arguments are not valid JSON"});
            return;
        }

        ++in_flight;
        auto st = std::make_shared<ToolCallState>();
        st->job = shared_from_this();  // reaction 链 → sink → 本 job，回调晚到无悬垂
        st->call_id = call.call_id;
        st->slot = slot;
        st->started = std::chrono::steady_clock::now();

        JSValue sink = JS_NewObjectClass(
            ctx, RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::CodemodeToolCall));
        if (JS_IsException(sink)) {
            JS_FreeValue(ctx, sink);
            --in_flight;
            SetRecord(slot, codemode::CallStatus::Error, 0.0,
                      "the tool call sink could not be created");
            bridge->PushResult({call.call_id, false, "the tool call sink could not be created"});
            return;
        }
        boundary::quickjs::attachShared<ToolCallState>(sink, std::move(st));  // finalizer 释放引用
        JSValue cargs[5] = {tool_callback, JS_NewStringLen(ctx, call.name.data(), call.name.size()),
                            args.get(), sink, tool_settled};
        JsValue unused(ctx, JS_Call(ctx, dispatch_helper, JS_UNDEFINED, 5, cargs));
        JS_FreeValue(ctx, sink);
        JS_FreeValue(ctx, cargs[1]);
        if (JS_IsException(unused.get())) {
            // helper 自身不抛（内部 try/catch）；防御：同步异常 → 立刻按错误落定。
            JsValue e(ctx, JS_GetException(ctx));
            const std::string desc = Stringify(ctx, e.get());
            --in_flight;
            SetRecord(slot, codemode::CallStatus::Error, 0.0, desc);
            bridge->PushResult({call.call_id, false, desc});
            return;
        }
        // 让已就绪微任务（含同步 resolve 的回调）即刻推进——enter_js 护栏内（SLA 生效）。
        worker->enter_js();
        DrainMicrotasks(worker->runtime());
        worker->leave_js();
    }
};

// fwd(state, ok, payload) —— toolCallback Promise 的落定出口（主循环微任务内）。
JSValue OnToolSettled(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::CodemodeToolCall);
    ToolCallState *holder =
        argc > 0 ? boundary::quickjs::borrowShared<ToolCallState>(argv[0], id) : nullptr;
    if (!holder) return JS_ThrowTypeError(ctx, "codemode tool settle: invalid call state");
    const ToolCallState &st = *holder;
    int ok = 0;
    if (argc > 1) JS_ToInt32(ctx, &ok, argv[1]);
    std::string payload;
    if (argc > 2 && JS_IsString(argv[2])) {
        size_t len = 0;
        if (const char *s = JS_ToCStringLen(ctx, &len, argv[2])) {
            payload.assign(s, len);
            JS_FreeCString(ctx, s);
        }
    }
    st.job->FinishToolCall(st.call_id, st.slot, st.started, ok != 0, std::move(payload));
    return JS_UNDEFINED;
}

// options 形状：{ maxOutputTokens?, timeoutMs?, signal? }。显式参数覆盖 @options 指令
// （默认值 < @options < options 参数）；signal = run 的 AbortSignal（M13-a 取消面）。
// 未给 timeout_ms 时套缺省截止 kDefaultTimeoutMs（非显式：burst SLA 照常）。
JSValue CodemodeExecute(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(
            ctx, "execute(source, options?, toolCallback?) requires a source string");
    Session *sess = boundary::quickjs::contextOpaque<Session>(ctx);
    auto job = std::make_shared<CodemodeJob>();
    job->worker = sess->worker;
    job->session = sess;
    job->ctx = ctx;
    size_t slen = 0;
    const char *s = JS_ToCStringLen(ctx, &slen, argv[0]);
    if (!s) return JS_EXCEPTION;  // 转换抛出的异常透传
    std::string source(s, slen);
    JS_FreeCString(ctx, s);

    // ---- 参数面：execute(source, options?, toolCallback?)；函数第二参 = 位置简写 ----
    int cb_arg = -1;
    if (argc > 2 && JS_IsFunction(ctx, argv[2])) {
        cb_arg = 2;
    } else if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2])) {
        return JS_ThrowTypeError(ctx, "execute: toolCallback must be a function");
    }
    if (cb_arg < 0 && argc > 1 && JS_IsFunction(ctx, argv[1])) cb_arg = 1;
    if (argc > 1 && cb_arg != 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1]) &&
        !JS_IsObject(argv[1])) {
        return JS_ThrowTypeError(ctx, "execute: options must be an object or undefined");
    }
    if (cb_arg >= 0) job->tool_callback = JS_DupValue(ctx, argv[cb_arg]);  // argv borrowed → 自持

    std::optional<std::size_t> max_tokens;
    std::optional<uint64_t> timeout_ms;
    AbortStatePtr abort_state;
    if (argc > 1 && cb_arg != 1 && JS_IsObject(argv[1])) {
        JSValue t = JS_GetPropertyStr(ctx, argv[1], "maxOutputTokens");
        if (!JS_IsUndefined(t) && !JS_IsNull(t)) {
            double v = 0;
            if (JS_ToFloat64(ctx, &v, t) < 0) {
                JS_FreeValue(ctx, t);
                return JS_EXCEPTION;
            }
            if (!(v >= 1) || v > 4294967295.0) {
                JS_FreeValue(ctx, t);
                return JS_ThrowTypeError(ctx,
                                         "execute: maxOutputTokens must be a positive integer");
            }
            max_tokens = static_cast<std::size_t>(v);
        }
        JS_FreeValue(ctx, t);
        JSValue ms = JS_GetPropertyStr(ctx, argv[1], "timeoutMs");
        if (!JS_IsUndefined(ms) && !JS_IsNull(ms)) {
            double v = 0;
            if (JS_ToFloat64(ctx, &v, ms) < 0) {
                JS_FreeValue(ctx, ms);
                return JS_EXCEPTION;
            }
            // 正数且在一天以内（上界挡手误 / NaN/Infinity）
            if (!(v > 0) || v > 24.0 * 60 * 60 * 1000) {
                JS_FreeValue(ctx, ms);
                return JS_ThrowTypeError(ctx, "execute: timeoutMs must be a positive number");
            }
            timeout_ms = static_cast<uint64_t>(v);
        }
        JS_FreeValue(ctx, ms);
        // options.signal：AbortSignal → 共享 AbortState（跨线程取消标志）；非信号对象拒绝。
        JSValue sig = JS_GetPropertyStr(ctx, argv[1], "signal");
        if (!JS_IsUndefined(sig) && !JS_IsNull(sig)) {
            abort_state = AbortStateOf(ctx, sig);
            if (!abort_state) {
                JS_FreeValue(ctx, sig);
                return JS_ThrowTypeError(ctx, "execute: options.signal must be an AbortSignal");
            }
        }
        JS_FreeValue(ctx, sig);
    }

    // ---- 源指令解析（loop 线程，廉价）：失败也是结果（Script），永不 reject ----
    auto parsed = codemode::ParseSource(source);
    if (!parsed) {
        codemode::ExecResult r;
        auto t0 = std::chrono::steady_clock::now();
        r.error = codemode::ExecError{codemode::ErrorKind::Script, parsed.error(), {}};
        r.wall_time_ms = std::chrono::duration_cast<std::chrono::duration<double, std::milli>>(
                             std::chrono::steady_clock::now() - t0)
                             .count();
        return ResolvedPromise(ctx, BuildResult(ctx, r));
    }
    job->params = codemode::VmParams{std::move(parsed->code), parsed->options};
    if (max_tokens) job->params.options.max_output_tokens = *max_tokens;
    if (timeout_ms) {
        job->params.options.timeout_ms = timeout_ms;
        job->params.options.timeout_explicit = true;
    }
    // 缺省硬截止：显式预算缺席时兜底（非显式——紧循环仍由 burst SLA 快速熔断）。
    if (!job->params.options.timeout_ms) {
        job->params.options.timeout_ms = codemode::kDefaultTimeoutMs;
    }
    job->abort_state = std::move(abort_state);
    job->abort = std::make_shared<std::atomic<bool>>(false);

    // ---- M4-b 桥接装配：钩子注入（须在 VM 线程启动前，此后只读）+ 主 ctx helper ----
    if (!JS_IsUndefined(job->tool_callback)) {
        job->bridge = std::make_shared<codemode::ToolBridge>();
        job->bridge->on_call_enqueued = [job] {
            job->worker->post([job] { job->DispatchPendingCalls(); });
        };
        job->tool_settled = JS_NewCFunction(ctx, OnToolSettled, "toolSettled", 3);
        if (JS_IsException(job->tool_settled)) return JS_EXCEPTION;
        JsValue helper(ctx, JS_Eval(ctx, kDispatchHelper, std::strlen(kDispatchHelper),
                                    "<codemode-dispatch>", JS_EVAL_TYPE_GLOBAL));
        if (JS_IsException(helper.get())) return JS_EXCEPTION;
        job->dispatch_helper = helper.release();
    }

    return BridgeAsync(ctx, [job](PendingPromise *pp) {
        job->pp = pp;
        job->worker->StreamBegin();  // 撑住事件循环直到执行落定（非 uv 句柄线程）
        if (!job->thread.Start([job] { job->Run(); }))
            job->Fail("cannot start codemode worker thread");  // 起线程失败也要收尾
    });
}

int CodemodeInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "execute", JS_NewCFunction(ctx, CodemodeExecute, "execute", 3));
    return 0;
}

}  // namespace

JSModuleDef *LoadCodemodeModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, CodemodeInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "execute");
    return m;
}

}  // namespace harness
