// Engine 门面 + Session 生命周期。architecture.md §7 / §16.2。
//
// 两种执行模式：
//  - 内联单 Worker（默认，兼容 MVP）：调用线程 create_context → eval → uv_run → teardown。
//  - Worker 线程池（EngineOptions::worker_count > 0）：按 session id 亲和路由，会话的
//    create_context/eval/定时器/微任务/teardown 全部在目标 worker 线程执行；调用方仅
//    提交任务并等待 future，JSValue 绝不跨线程（share-nothing，§2.1 / §15.2）。
#include "harness/harness.h"

#include "harness/bytecode.h"
#include "harness/exec_world_local.h"
#include "harness/worker_pool.h"

#include <cstdio>
#include <future>
#include <span>

namespace harness {

void Session::DecPending() {
    const bool zeroed = pending.fetch_sub(1, std::memory_order_relaxed) == 1;
    // ctx 正在释放：finalizer 释放原生资源时归零的计数不得再触发销毁判定
    //（destroy_session_now 之后 Session 可能被调用方释放，延迟队列不得再触碰）。
    if (zeroed && worker && !tearing_down) {
        worker->maybe_destroy(this);
        worker->finish_idle_sessions();  // 池模式：在途归零即完成判定点
    }
    obs::Metrics::Instance().pending_promises_changed(-1);
}

// 交付态入口：字节码容器校验（magic/ABI/长度/checksum）→ JS_ReadObject。
// 失败一律以可捕获 SyntaxError 形式挂到 ctx（调用方按普通异常收尾）。
static JSValue ReadEntryBytecode(JSContext* ctx, std::string_view bytes) {
    auto payload = qbc::Unwrap(std::span<const std::uint8_t>(
        reinterpret_cast<const std::uint8_t*>(bytes.data()), bytes.size()));
    if (!payload) return JS_ThrowSyntaxError(ctx, "%s", payload.error().c_str());
    return JS_ReadObject(ctx, payload->data(), payload->size(), JS_READ_OBJ_BYTECODE);
}

static bool IsPromise(JSContext* ctx, JSValueConst v) {
    if (!JS_IsObject(v)) return false;
    JSValue then = JS_GetPropertyStr(ctx, v, "then");
    bool is = JS_IsFunction(ctx, then);
    JS_FreeValue(ctx, then);
    return is;
}

// 给入口 promise 挂完成/错误回调（驱动 done/error，不吞 rejection 之外的异常）
static void AttachCompletion(JSContext* ctx, JSValueConst promise, Session*) {
    JSValue then = JS_GetPropertyStr(ctx, promise, "then");
    JSValue on_done = JS_NewCFunction(
        ctx,
        [](JSContext* c, JSValueConst, int, JSValueConst*) -> JSValue {
            static_cast<Session*>(JS_GetContextOpaque(c))->done = true;
            return JS_UNDEFINED;
        },
        "onDone", 1);
    JSValue on_err = JS_NewCFunction(
        ctx,
        [](JSContext* c, JSValueConst, int argc, JSValueConst* argv) -> JSValue {
            Session* s = static_cast<Session*>(JS_GetContextOpaque(c));
            s->done = true;
            if (argc > 0) {
                const char* m = JS_ToCString(c, argv[0]);
                s->error = m ? m : "error";
                JS_FreeCString(c, m);
            }
            return JS_UNDEFINED;
        },
        "onErr", 1);
    JSValue args[2] = {on_done, on_err};
    JSValue r = JS_Call(ctx, then, promise, 2, args);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, on_err);
    JS_FreeValue(ctx, on_done);
    JS_FreeValue(ctx, then);
}

// 注入宿主配置（CLI/宿主 → JS 业务）。须在 worker 线程上调用（config 只在创建期读）。
static void InjectConfig(JSContext* ctx, const std::map<std::string, std::string>& config) {
    if (config.empty()) return;
    JSValue cfg = JS_NewObject(ctx);
    for (const auto& [k, v] : config)
        JS_SetPropertyStr(ctx, cfg, k.c_str(), JS_NewString(ctx, v.c_str()));
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "__config", cfg);
    JS_FreeValue(ctx, global);
}

// 入口求值（enter_js → eval → 微任务 → leave_js）。必须在会话所属 worker 线程执行。
// 返回后 done/error 可能已就绪，但异步会话仍可能在途；完成判定见 Worker::finish_idle_sessions。
static void EvaluateEntry(Worker& w, Session& s, const std::string& src, const std::string& name) {
    JSContext* ctx = s.ctx;
    w.enter_js();
    JSValue v = s.delivery ? ReadEntryBytecode(ctx, src)
                           : JS_Eval(ctx, src.c_str(), src.size(), name.c_str(),
                                     JS_EVAL_TYPE_MODULE);
    // 字节码入口返回的是未链接的 module/function 值（源码 JS_Eval 已直接求值）：
    // module 先 resolve 依赖（loader 落地 .qbc 模块），再 JS_EvalFunction 消费并求值。
    // 入口读完后才 resolve 是安全的：JS_ReadObject 已把全部依赖（含循环导入）解析完毕；
    // 反之在 loader 内嵌套调用 JS_ResolveModule 会提前 resolve 读取中的模块（见 worker.cpp）。
    if (!JS_IsException(v) && JS_VALUE_GET_TAG(v) == JS_TAG_MODULE) {
        if (JS_ResolveModule(ctx, v) < 0) {
            JS_FreeValue(ctx, v);
            v = JS_EXCEPTION;
        } else {
            v = JS_EvalFunction(ctx, v);  // 所有权移交：内部 free fun_obj
        }
    } else if (!JS_IsException(v) && JS_VALUE_GET_TAG(v) == JS_TAG_FUNCTION_BYTECODE) {
        v = JS_EvalFunction(ctx, v);  // 交付态 script 字节码
    }
    if (JS_IsException(v)) {
        JSValue exc = JS_GetException(ctx);
        const char* m = JS_ToCString(ctx, exc);
        s.error = m ? m : "eval exception";
        JS_FreeCString(ctx, m);
        JS_FreeValue(ctx, exc);
        s.done = true;
    } else if (IsPromise(ctx, v)) {
        AttachCompletion(ctx, v, &s);
        JS_FreeValue(ctx, v);
    } else {
        JS_FreeValue(ctx, v);
        s.done = true;
    }
    DrainMicrotasks(JS_GetRuntime(ctx));
    w.leave_js();
}

Engine::Engine() : Engine(EngineOptions{}) {}

Engine::Engine(EngineOptions options) : options_(std::move(options)) {
    // M17 boot：安装默认 ExecutionWorld provider（Local = 现行为）。InstallIfAbsent
    // 不覆盖宿主已装配的 provider——嵌入方可先 Install 远程执行世界再创建 Engine。
    EnsureLocalExecutionWorld();
    entry_path_ = options_.entry_path;
    if (options_.worker_count == 0) {
        worker_ = std::make_unique<Worker>();  // 默认：单 Worker 内联
        return;
    }
    auto pool = std::make_unique<WorkerPool>(options_.worker_count);
    if (pool->Start()) {
        pool_ = std::move(pool);
    } else {
        // 线程创建失败（资源耗尽）时退回内联单 Worker，避免池模式调用方永远等 future。
        worker_ = std::make_unique<Worker>();
    }
}

Engine::~Engine() {
    if (pool_) pool_->Stop();
    if (worker_) worker_->Stop();
}

std::string Engine::NextSessionId() {
    const auto n = session_seq_.fetch_add(1, std::memory_order_relaxed) + 1;
    return "session-" + std::to_string(n);
}

RunResult Engine::RunFile(const std::string& path,
                          const std::map<std::string, std::string>& config,
                          const std::string& session_id) {
    bool ok = false;
    std::string src = ReadFile(path, &ok);
    if (!ok) {
        RunResult r;
        r.ok = false;
        r.error = "cannot read file: " + path;
        return r;
    }
    std::uint64_t generation = 0;
    {
        std::shared_lock lk(entry_mu_);
        generation = code_generation_;
    }
    return RunSession(src, path, config, session_id, generation);
}

RunResult Engine::EvalModule(const std::string& src, const std::string& name,
                             const std::map<std::string, std::string>& config,
                             const std::string& session_id) {
    std::uint64_t generation = 0;
    {
        std::shared_lock lk(entry_mu_);
        generation = code_generation_;
    }
    return RunSession(src, name, config, session_id, generation);
}

void Engine::SetEntryPath(std::string path) {
    std::unique_lock lk(entry_mu_);
    entry_path_ = std::move(path);
}

std::string Engine::entry_path() const {
    std::shared_lock lk(entry_mu_);
    return entry_path_;
}

std::uint64_t Engine::code_generation() const {
    std::shared_lock lk(entry_mu_);
    return code_generation_;
}

RunResult Engine::RunEntry(const std::map<std::string, std::string>& config,
                           const std::string& session_id) {
    // 入口路径与代际在同一共享锁下快照：保证「新入口 ↔ 新代际」不会读到撕裂的组合。
    std::string path;
    std::uint64_t generation = 0;
    {
        std::shared_lock lk(entry_mu_);
        path = entry_path_;
        generation = code_generation_;
    }
    if (path.empty()) {
        RunResult r;
        r.error = "no business entry configured";
        return r;
    }
    bool ok = false;
    std::string src = ReadFile(path, &ok);
    if (!ok) {
        RunResult r;
        r.error = "cannot read file: " + path;
        return r;
    }
    return RunSession(src, path, config, session_id, generation);
}

bool Engine::HotReload(const std::string& new_entry_path,
                       std::optional<std::chrono::milliseconds> drain_timeout) {
    // 版本准备：入口不可读则不切换（旧版本继续服务）。
    bool readable = false;
    ReadFile(new_entry_path, &readable);
    if (!readable) return false;
    const auto timeout = drain_timeout.value_or(options_.drain_timeout);
    std::uint64_t generation = 0;
    {
        // 原子切换点：此后新会话快照到新入口 + 新代际；旧会话持有旧入口与旧 runtime。
        std::unique_lock lk(entry_mu_);
        entry_path_ = new_entry_path;
        generation = ++code_generation_;
    }
    if (pool_) return pool_->RecycleAll(timeout, generation);
    // 内联模式：单 Worker 同样需要 Stop/重建才能清空 runtime 级缓存（调用方不得并发 RunSession）。
    if (worker_) return worker_->Recycle(timeout, generation);
    return false;
}

RunResult Engine::RunSession(const std::string& src, const std::string& name,
                             const std::map<std::string, std::string>& config,
                             const std::string& session_id, std::uint64_t generation) {
    return pool_ ? RunSessionPooled(src, name, config, session_id, generation)
                 : RunSessionInline(src, name, config, session_id);
}

// ---- 默认路径：单 Worker 内联（行为与 M6-a 前完全一致）----
RunResult Engine::RunSessionInline(const std::string& src, const std::string& name,
                                   const std::map<std::string, std::string>& config,
                                   const std::string& session_id) {
    Session s;
    s.id = session_id.empty() ? NextSessionId() : session_id;
    s.trace_id = obs::NewTraceId();
    // 入口扩展名决定双态（§8.2）：.qbc → 交付态字节码；其余按 .js 源码（开发态）。
    // 必须在 JS_ReadObject 之前置位：模块反序列化时同步触发依赖 loader。
    s.delivery = qbc::IsBytecodePath(name);
    JSContext* ctx = worker_->create_context(&s);
    InjectConfig(ctx, config);

    EvaluateEntry(*worker_, s, src, name);

    worker_->run();  // 驱动定时器/微任务直到入口落定、无活动句柄

    // 收尾：确保会话销毁（正常完成或 exit 已触发；否则强制 drain）
    if (!s.destroyed) {
        worker_->request_session_destroy(&s);
        if (s.pending.load() == 0) {
            worker_->drain_teardown();
        } else {
            worker_->destroy_session_now(&s);  // 兜底：取消在途并释放（depth==0）
        }
    }
    worker_->drain_teardown();

    RunResult r;
    r.ok = s.error.empty() && !s.cancelled;
    r.exit_code = s.exit_code;
    r.cancelled = s.cancelled;
    r.error = s.error;
    r.events = std::move(s.events);
    return r;
}

// ---- 池模式：会话整体投递到亲和 worker 线程，调用方等待 future ----
RunResult Engine::RunSessionPooled(const std::string& src, const std::string& name,
                                   const std::map<std::string, std::string>& config,
                                   const std::string& session_id, std::uint64_t generation) {
    const std::string sid = session_id.empty() ? NextSessionId() : session_id;
    // 准入登记（inflight+1）：回收 drain 以此计数等待会话结束；热更新代际约束保证
    // 新会话不会落到尚未重建 runtime 的 Worker（旧模块缓存）。
    Worker* w = pool_->AcquireForSession(sid, generation);
    if (w == nullptr) {
        RunResult r;
        r.error = "worker pool stopped";
        return r;
    }
    // RAII：整个调用期间持有登记槽位（回收 WaitInflightZero 依赖它归零）。
    struct SessionSlot {
        Worker* worker;
        ~SessionSlot() { worker->ReleaseSession(); }
    } slot{w};

    // Session 是调用方栈对象：本函数在 future 上阻塞，保证 worker 侧回调期间其生命周期有效。
    // 会话销毁（worker 线程）后以 on_complete 回填结果；结果只经 future 跨线程传递。
    Session s;
    s.id = sid;
    s.trace_id = obs::NewTraceId();
    s.delivery = qbc::IsBytecodePath(name);
    auto done = std::make_shared<std::promise<RunResult>>();
    std::future<RunResult> future = done->get_future();
    s.on_complete = [session = &s, done] {
        RunResult r;
        r.ok = session->error.empty() && !session->cancelled;
        r.exit_code = session->exit_code;
        r.cancelled = session->cancelled;
        r.error = session->error;
        if (session->cancelled && r.error.empty())
            r.error = "session cancelled during worker drain (hot reload timeout)";
        r.events = std::move(session->events);
        done->set_value(std::move(r));
    };

    // 任务体只捕获 worker 指针 + 会话指针 + 按值搬入的脚本/配置；create_context / eval /
    // 完成判定全部在 worker 线程，杜绝 JSValue 跨线程。
    w->post([w, session = &s, src, name, cfg = config] {
        JSContext* ctx = w->create_context(session);
        InjectConfig(ctx, cfg);
        EvaluateEntry(*w, *session, src, name);
    });

    try {
        return future.get();
    } catch (const std::future_error& e) {
        // 仅当 worker 在任务完成前停机（引擎被并发析构）时发生；正常契约不可达。
        RunResult r;
        r.ok = false;
        r.error = std::string("worker session aborted: ") + e.what();
        return r;
    }
}

}  // namespace harness
