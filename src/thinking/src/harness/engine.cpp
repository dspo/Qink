// Engine 门面 + Session 生命周期。architecture.md §7 / §16.2。
//
// 两种执行模式：
//  - 内联单 Worker（默认，兼容 MVP）：调用线程 create_context → eval → uv_run → teardown。
//  - Worker 线程池（EngineOptions::worker_count > 0）：按 session id 亲和路由，会话的
//    create_context/eval/定时器/微任务/teardown 全部在目标 worker 线程执行；调用方仅
//    提交任务并等待 future，JSValue 绝不跨线程（share-nothing，§2.1 / §15.2）。
#include <algorithm>
#include <cstdio>
#include <future>
#include <span>

#include "harness/boundary/ffi.h"
#include "harness/boundary/qjs.h"
#include "harness/boundary/system.h"
#include "harness/bytecode.h"
#include "harness/exec_world_local.h"
#include "harness/harness.h"
#include "harness/worker_pool.h"

namespace harness {

// 会话 open 的授予下发（worker 线程上下文调用，调用线程即会话线程，见
// ExecutionWorld::SetGrantedFiles 的线程键约定）：解析 active ExecutionWorld 并
// 整体替换本线程授予清单；空表 = 清除（pool 复用线程上不残留上一会话的授予）。
// provider 未装配（Engine 构造前的边缘态）→ 跳过，不影响会话创建。
static void DeliverGrantedFiles(std::vector<GrantedFile> files) {
    if (auto world = kExecutionWorld.Resolve()) world->SetGrantedFiles(std::move(files));
}

// 同 DeliverGrantedFiles：授予凭证库（线程键同约定；空表 = 清除）。
static void DeliverGrantedStores(std::vector<GrantedStore> stores) {
    if (auto world = kExecutionWorld.Resolve()) world->SetGrantedStores(std::move(stores));
}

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
static JSValue ReadEntryBytecode(JSContext *ctx, std::string_view bytes) {
    auto payload = qbc::Unwrap(boundary::ffi::bytesOf(bytes));
    if (!payload) return JS_ThrowSyntaxError(ctx, "%s", payload.error().c_str());
    return JS_ReadObject(ctx, payload->data(), payload->size(), JS_READ_OBJ_BYTECODE);
}

static bool IsPromise(JSContext *ctx, JSValueConst v) {
    if (!JS_IsObject(v)) return false;
    JSValue then = JS_GetPropertyStr(ctx, v, "then");
    bool is = JS_IsFunction(ctx, then);
    JS_FreeValue(ctx, then);
    return is;
}

// 入口落定通知（交互式会话完成检测）：AttachCompletion 回调与 EvaluateEntry 同步落定
// 路径共用。仅 loop 线程调用；回调（SessionHandle::NotifySettled）只触碰句柄原子/条件
// 变量，不得再访 JS。
static void NotifyEntrySettled(Session *s) {
    if (s->on_entry_settled) s->on_entry_settled();
}

// 给入口 promise 挂完成/错误回调（驱动 done/error，不吞 rejection 之外的异常）
static void AttachCompletion(JSContext *ctx, JSValueConst promise, Session * /*s*/) {
    JSValue then = JS_GetPropertyStr(ctx, promise, "then");
    JSValue on_done = JS_NewCFunction(
        ctx,
        [](JSContext *c, JSValueConst, int, JSValueConst *) -> JSValue {
            Session *s = boundary::quickjs::contextOpaque<Session>(c);
            s->done = true;
            NotifyEntrySettled(s);
            return JS_UNDEFINED;
        },
        "onDone", 1);
    JSValue on_err = JS_NewCFunction(
        ctx,
        [](JSContext *c, JSValueConst, int argc, JSValueConst *argv) -> JSValue {
            Session *s = boundary::quickjs::contextOpaque<Session>(c);
            s->done = true;
            if (argc > 0) {
                const char *m = JS_ToCString(c, argv[0]);
                s->error = m ? m : "error";
                JS_FreeCString(c, m);
            }
            NotifyEntrySettled(s);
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
static void InjectConfig(JSContext *ctx, const std::map<std::string, std::string> &config) {
    if (config.empty()) return;
    JSValue cfg = JS_NewObject(ctx);
    for (const auto &[k, v] : config)
        JS_SetPropertyStr(ctx, cfg, k.c_str(), JS_NewString(ctx, v.c_str()));
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "__config", cfg);
    JS_FreeValue(ctx, global);
}

// 入口求值（enter_js → eval → 微任务 → leave_js）。必须在会话所属 worker 线程执行。
// 返回后 done/error 可能已就绪，但异步会话仍可能在途；完成判定见 Worker::finish_idle_sessions。
static void EvaluateEntry(Worker *wPtr, Session *sPtr, const std::string &src,
                          const std::string &name) {
    Worker &w = *wPtr;
    Session &s = *sPtr;
    JSContext *ctx = s.ctx;
    w.enter_js();
    JSValue v = s.delivery
                    ? ReadEntryBytecode(ctx, src)
                    : JS_Eval(ctx, src.c_str(), src.size(), name.c_str(), JS_EVAL_TYPE_MODULE);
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
        const char *m = JS_ToCString(ctx, exc);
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
    // 入口同步落定（eval 失败 / 非 promise 返回值）：立即通知交互式句柄。promise 路径
    // 的落定由 AttachCompletion 回调覆盖。
    if (s.done) NotifyEntrySettled(&s);
}

Engine::Engine() : Engine(EngineOptions{}) {}

Engine::Engine(EngineOptions options)
    : options_(std::move(options)), entry_path_(options_.entry_path) {
    // M17 boot：安装默认 ExecutionWorld provider（Local = 现行为）。InstallIfAbsent
    // 不覆盖宿主已装配的 provider——嵌入方可先 Install 远程执行世界再创建 Engine。
    EnsureLocalExecutionWorld();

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
    // 交互式句柄先停机回收（各自 Stop：join 常驻线程 + 释放 ctx），再收池/内联 Worker。
    {
        std::scoped_lock lk(handles_mu_);
        handles_.clear();
    }
    if (pool_) pool_->Stop();
    if (worker_) worker_->Stop();
}

std::string Engine::NextSessionId() {
    const auto n = session_seq_.fetch_add(1, std::memory_order_relaxed) + 1;
    return "session-" + std::to_string(n);
}

RunResult Engine::RunFile(const std::string &path, const std::map<std::string, std::string> &config,
                          const std::string &session_id, SessionOptions options) {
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
    return RunSession(src, path, config, session_id, generation, options);
}

RunResult Engine::EvalModule(const std::string &src, const std::string &name,
                             const std::map<std::string, std::string> &config,
                             const std::string &session_id, SessionOptions options) {
    std::uint64_t generation = 0;
    {
        std::shared_lock lk(entry_mu_);
        generation = code_generation_;
    }
    return RunSession(src, name, config, session_id, generation, options);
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

RunResult Engine::RunEntry(const std::map<std::string, std::string> &config,
                           const std::string &session_id, SessionOptions options) {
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
    return RunSession(src, path, config, session_id, generation, options);
}

bool Engine::HotReload(const std::string &new_entry_path,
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

RunResult Engine::RunSession(const std::string &src, const std::string &name,
                             const std::map<std::string, std::string> &config,
                             const std::string &session_id, std::uint64_t generation,
                             const SessionOptions &options) {
    return pool_ ? RunSessionPooled(src, name, config, session_id, generation, options)
                 : RunSessionInline(src, name, config, session_id, options);
}

// ---- 默认路径：单 Worker 内联（行为与 M6-a 前完全一致）----
RunResult Engine::RunSessionInline(const std::string &src, const std::string &name,
                                   const std::map<std::string, std::string> &config,
                                   const std::string &session_id, const SessionOptions &options) {
    Session s;
    s.id = session_id.empty() ? NextSessionId() : session_id;
    s.trace_id = obs::NewTraceId();
    // 入口扩展名决定双态（§8.2）：.qbc → 交付态字节码；其余按 .js 源码（开发态）。
    // 必须在 JS_ReadObject 之前置位：模块反序列化时同步触发依赖 loader。
    s.delivery = qbc::IsBytecodePath(name);
    s.sink = options.sink;
    JSContext *ctx = worker_->create_context(&s);
    InjectConfig(ctx, config);

    DeliverGrantedFiles(options.granted_files);  // 会话 open：授予先于入口求值生效
    DeliverGrantedStores(options.granted_stores);
    EvaluateEntry(worker_.get(), &s, src, name);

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
RunResult Engine::RunSessionPooled(const std::string &src, const std::string &name,
                                   const std::map<std::string, std::string> &config,
                                   const std::string &session_id, std::uint64_t generation,
                                   const SessionOptions &options) {
    const std::string sid = session_id.empty() ? NextSessionId() : session_id;
    // 准入登记（inflight+1）：回收 drain 以此计数等待会话结束；热更新代际约束保证
    // 新会话不会落到尚未重建 runtime 的 Worker（旧模块缓存）。
    Worker *w = pool_->AcquireForSession(sid, generation);
    if (w == nullptr) {
        RunResult r;
        r.error = "worker pool stopped";
        return r;
    }
    // RAII：整个调用期间持有登记槽位（回收 WaitInflightZero 依赖它归零）。
    struct SessionSlot {
        Worker *worker;
        ~SessionSlot() { worker->ReleaseSession(); }
    } slot{w};

    // Session 是调用方栈对象：本函数在 future 上阻塞，保证 worker 侧回调期间其生命周期有效。
    // 会话销毁（worker 线程）后以 on_complete 回填结果；结果只经 future 跨线程传递。
    Session s;
    s.id = sid;
    s.trace_id = obs::NewTraceId();
    s.delivery = qbc::IsBytecodePath(name);
    s.sink = options.sink;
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
    w->post([w, session = &s, src, name, cfg = config, gf = options.granted_files,
             gs = options.granted_stores] {
        DeliverGrantedFiles(gf);  // worker 线程：授予先于入口求值生效
        DeliverGrantedStores(gs);
        JSContext *ctx = w->create_context(session);
        InjectConfig(ctx, cfg);
        EvaluateEntry(w, session, src, name);
    });

    const auto completed = boundary::invokeCatching([&future] { return future.get(); });
    if (completed) return *completed;
    // 仅当 worker 在任务完成前停机（引擎被并发析构）时发生；正常契约不可达。
    RunResult r;
    r.ok = false;
    r.error = std::string("worker session aborted: ") + completed.error().message;
    return r;
}

// ---- 交互式会话（P0a，方案 §3.2 SessionHandle / StartSession）----

// 命令 JSON 字符串字面量转义（RequestAbort 组包用）：引号/反斜杠/控制字符。
// 命令文本走同一条路（PostCommand），非法 UTF-8 由 JS 侧 JSON.parse 兜底。
static std::string JsonEscape(std::string_view v) {
    std::string out;
    out.reserve(v.size() + 2);
    for (const char c : v) {
        switch (c) {
            case '"':
                out += "\\\"";
                break;
            case '\\':
                out += "\\\\";
                break;
            case '\b':
                out += "\\b";
                break;
            case '\f':
                out += "\\f";
                break;
            case '\n':
                out += "\\n";
                break;
            case '\r':
                out += "\\r";
                break;
            case '\t':
                out += "\\t";
                break;
            default:
                if (static_cast<unsigned char>(c) < 0x20) {
                    out += "\\u";
                    constexpr char kHex[] = "0123456789abcdef";
                    out += kHex[(c >> 4) & 0xF];
                    out += kHex[c & 0xF];
                } else {
                    out += c;
                }
        }
    }
    return out;
}

SessionHandle::~SessionHandle() {
    // 会话收尾：向 worker 线程投递清空本线程授予（队列 FIFO 保证先于 Worker::~Worker
    // 的 ShutdownLoop 执行；Local world 无 Unbind 钩子，会话级授予靠此清理；Steer
    // 侧另有 UnbindThreadRoot 同步清理）。worker 已停机/门禁关闭时投递丢弃，安全。
    if (worker_ != nullptr) {
        worker_->post([] {
            DeliverGrantedFiles(std::vector<GrantedFile>{});
            DeliverGrantedStores(std::vector<GrantedStore>{});
        });
    }
    // 唤醒仍在 Wait 的宿主（Engine 析构路径），随后成员析构停机 worker（join + 释放 ctx）
    // 并析构 Session——顺序保证：worker 停机前 Session 与 host_on_command 一直有效。
    {
        std::scoped_lock lk(mu_);
        settled_ = true;
    }
    cv_.notify_all();
}

bool SessionHandle::entry_settled() const {
    std::scoped_lock lk(mu_);
    return settled_;
}

std::thread::id SessionHandle::worker_thread_id() const { return worker_->thread_id(); }

void SessionHandle::NotifySettled() {
    {
        std::scoped_lock lk(mu_);
        settled_ = true;
    }
    cv_.notify_all();
}

bool SessionHandle::Wait(std::optional<std::chrono::milliseconds> timeout) const {
    std::unique_lock lk(mu_);
    if (!timeout.has_value()) {
        cv_.wait(lk, [this] { return settled_; });
        return true;
    }
    return cv_.wait_for(lk, *timeout, [this] { return settled_; });
}

// 命令投递任务（worker 线程执行）：teardown 竞态丢弃 + 转交业务 onCommand 处理器。
// 处理器异常转 error 事件（经 SessionEmit 统一通道），不终结会话（业务可继续收命令）。
static void DispatchCommand(Worker *wPtr, Session *sPtr, const std::string &json) {
    Worker &w = *wPtr;
    Session &s = *sPtr;
    if (s.destroyed || s.destroy_scheduled || s.tearing_down) return;  // 不复活会话
    if (JS_IsUndefined(s.host_on_command)) return;                     // 未注册：静默丢弃
    w.enter_js();
    JSValue arg = JS_NewStringLen(s.ctx, json.data(), json.size());
    JSValue r = JS_Call(s.ctx, s.host_on_command, JS_UNDEFINED, 1, (&arg));
    if (JS_IsException(r)) {
        JSValue exc = JS_GetException(s.ctx);
        const char *m = JS_ToCString(s.ctx, exc);
        const std::string msg = m ? m : "onCommand exception";
        JS_FreeCString(s.ctx, m);
        JS_FreeValue(s.ctx, exc);
        SessionEmit(&s, "error",
                    "{\"where\":\"onCommand\",\"message\":\"" + JsonEscape(msg) + "\"}");
    }
    JS_FreeValue(s.ctx, r);
    JS_FreeValue(s.ctx, arg);
    DrainMicrotasks(JS_GetRuntime(s.ctx));
    w.leave_js();
}

bool SessionHandle::PostCommand(std::string json) {
    // 受理即返回 true（真实可达性以 state()/entry_settled() 为准）；teardown 后到达的
    // 命令在任务体内丢弃——不复活会话，也无投递结果回执（P0a 契约：fire-and-forget）。
    worker_->post([w = worker_.get(), s = &session_, json = std::move(json)] {
        DispatchCommand(w, s, json);
    });
    return true;
}

bool SessionHandle::RequestAbort(std::string reason) {
    return PostCommand("{\"cmd\":\"abort\",\"reason\":\"" + JsonEscape(reason) + "\"}");
}

SessionHandle *Engine::StartSession(const std::string &src, const std::string &name,
                                    const std::map<std::string, std::string> &config,
                                    SessionOptions options) {
    auto handle = std::make_unique<SessionHandle>();
    Session &s = handle->session_;
    s.id = NextSessionId();
    s.trace_id = obs::NewTraceId();
    s.delivery = qbc::IsBytecodePath(name);
    s.sink = std::move(options.sink);
    s.on_entry_settled = [h = handle.get()] { h->NotifySettled(); };
    // 专属常驻线程：交互式会话不占池/内联 Worker，teardown（Stop）互不影响。
    auto w = std::make_unique<Worker>();
    if (!w->Start()) return nullptr;  // 线程创建失败：不产生句柄
    handle->worker_ = std::move(w);

    // 入口求值在 worker 线程完成后 StartSession 才返回：业务侧 engine:host.onCommand
    // 注册发生在模块求值（import 副作用）期，返回即注册完毕，宿主可立即投递命令。
    auto ready = std::make_shared<std::promise<void>>();
    std::future<void> ready_future = ready->get_future();
    Worker *wp = handle->worker_.get();
    Session *sp = &s;
    handle->worker_->post([wp, sp, src, name, cfg = config, gf = options.granted_files,
                           gs = options.granted_stores, ready] {
        DeliverGrantedFiles(gf);  // 会话专属 worker 线程：授予先于入口求值生效
        DeliverGrantedStores(gs);
        JSContext *ctx = wp->create_context(sp);
        InjectConfig(ctx, cfg);
        EvaluateEntry(wp, sp, src, name);
        ready->set_value();
    });
    ready_future.wait();  // worker 停机前任务必然执行；Engine 同对象析构不会与此并发

    std::scoped_lock lk(handles_mu_);
    handles_.push_back(std::move(handle));
    return handles_.back().get();
}

void Engine::StopSession(SessionHandle *handle) {
    std::scoped_lock lk(handles_mu_);
    const auto it = std::find_if(
        handles_.begin(), handles_.end(),
        [handle](const std::unique_ptr<SessionHandle> &h) { return h.get() == handle; });
    if (it == handles_.end()) return;
    // 句柄析构：先唤醒 Wait 者，再 Worker::Stop（post ShutdownLoop → join → 释放 runtime）。
    handles_.erase(it);
}

SessionHandle *Engine::StartEntry(const std::map<std::string, std::string> &config,
                                  SessionOptions options) {
    std::string path;
    {
        std::shared_lock lk(entry_mu_);
        path = entry_path_;
    }
    if (path.empty()) return nullptr;
    bool ok = false;
    std::string src = ReadFile(path, &ok);
    if (!ok) return nullptr;
    return StartSession(src, path, config, std::move(options));
}

}  // namespace harness
