// Worker / 沙箱 / 模块加载 / Promise 桥接实现。architecture.md §2 §3 §5。
#include <cstring>
#include <filesystem>
#include <fstream>
#include <future>
#include <span>
#include <sstream>
#include <string_view>
#include <system_error>
#include <utility>

#include "harness/boundary/ffi.h"
#include "harness/boundary/qjs.h"
#include "harness/boundary/uv.h"
#include "harness/bytecode.h"
#include "harness/harness.h"
#include "harness/module_path.h"
#include "harness/plugin/plugin_manager.h"

namespace harness {

// 回收等待参数：强制取消任务在 loop 线程同步触发 on_complete；调用方释放登记槽位
// （RunSession 返回）可能稍有延迟，给一个宽限但不无限等待。
static constexpr std::chrono::milliseconds kForceCancelWait{5000};
static constexpr std::chrono::milliseconds kForceCancelGrace{2000};

// 进程级 JSRuntime 构造计数（回收重建的可观察证据；Init 内递增）。
static std::atomic<std::uint64_t> g_runtime_creations{0};

// ---- 白名单 intrinsic 基线（architecture.md §5.3，固定 profile 防漏装）----
static void InstallAgentIntrinsics(JSContext *ctx) {
    JS_AddIntrinsicBaseObjects(ctx);  // 必须最先（会安装全局 eval，稍后中和）
    JS_AddIntrinsicDate(ctx);
    JS_AddIntrinsicRegExp(ctx);  // 正则字面量
    JS_AddIntrinsicJSON(ctx);
    JS_AddIntrinsicMapSet(ctx);  // Map/Set + for..of
    JS_AddIntrinsicTypedArrays(ctx);
    JS_AddIntrinsicPromise(ctx);  // async/await + AsyncIterator
    JS_AddIntrinsicBigInt(ctx);
    // 关键（v0.18.0 核对）：JS_AddIntrinsicEval 设置 ctx->eval_internal，是引擎自身
    // JS_Eval 的前提；不装它连模块求值都会报 "eval is not supported"。全局 eval 另行中和。
    JS_AddIntrinsicEval(ctx);
}

// ---- 模块加载（engine:* 原生模块 + 文件模块；开发态 .js / 交付态 .qbc）----
static char *Normalize(JSContext *ctx, const char *base, const char *name, void *) {
    if (std::strncmp(name, "engine:", 7) == 0) return js_strdup(ctx, name);
    // 词法归一（collapse .. / .）：同一模块不论以何种相对拼接名加载都归一为同一实例，
    // 否则模块级状态（如工具注册表）会裂成多份。与构建期 .qbc 编译共用同一实现。
    return js_strdup(ctx, NormalizeModulePath(base ? base : "", name).c_str());
}

// 交付态约定（§8.2）：入口为 .qbc 时，相对导入 `./x.js` 读取同目录 `x.qbc`；缺省回退
// `.js` 源码（允许混合包）。**归一后的模块名保持 .js 不变**——字节码内嵌的 module_name
// 也是 .js，QuickJS 模块缓存按 module_name 去重，改写扩展名会导致同一模块被重复实例化。
static std::string DeliveryPathFor(const std::string &name) {
    if (!qbc::IsSourcePath(name)) return name;
    std::string candidate = qbc::BytecodePathFor(name);
    std::error_code ec;
    if (std::filesystem::exists(candidate, ec)) return candidate;
    return name;
}

// 仅可信第一方交付物：JS_ReadObject 不校验恶意字节码（quickjs.h 警告），
// 加载不可信 .qbc 等同执行任意代码；第三方插件必须源码加载并走沙箱（§15）。
static JSModuleDef *LoadBytecodeModule(JSContext *ctx, const char *name, std::string_view bytes) {
    auto payload = qbc::Unwrap(boundary::ffi::bytesOf(bytes));
    if (!payload) {  // 版本/格式/checksum 不符：可捕获 SyntaxError，不崩进程
        JS_ThrowSyntaxError(ctx, "%s", payload.error().c_str());
        return nullptr;
    }
    JSValue func = JS_ReadObject(ctx, payload->data(), payload->size(), JS_READ_OBJ_BYTECODE);
    if (JS_IsException(func)) return nullptr;
    if (JS_VALUE_GET_TAG(func) != JS_TAG_MODULE) {
        JS_FreeValue(ctx, func);
        JS_ThrowSyntaxError(ctx, "bytecode module expected: %s", name);
        return nullptr;
    }
    // 不在 loader 里再调 JS_ResolveModule：JS_ReadObject 反序列化时已按 module_name
    // 逐个解析依赖（循环导入命中 ctx->loaded_modules 里“读取中”的模块）。此时再 resolve
    // 会提前把读取中的模块标记 resolved 并按未填充的 req 表递归 → 失败路径 double free。
    JSModuleDef *m = static_cast<JSModuleDef *>(JS_VALUE_GET_PTR(func));
    JS_FreeValue(ctx, func);
    return m;
}

static JSModuleDef *Loader(JSContext *ctx, const char *name, void *) {
    if (std::strcmp(name, "engine:runtime") == 0) return LoadRuntimeModule(ctx, name);
    if (std::strcmp(name, "engine:state") == 0) return LoadStateModule(ctx, name);
    if (std::strcmp(name, "engine:llm") == 0) return LoadLlmModule(ctx, name);
    if (std::strcmp(name, "engine:jsonl") == 0) return LoadJsonlModule(ctx, name);
    if (std::strcmp(name, "engine:fs") == 0) return LoadFsModule(ctx, name);
    if (std::strcmp(name, "engine:granted") == 0) return LoadGrantedModule(ctx, name);
    if (std::strcmp(name, "engine:edit") == 0) return LoadEditModule(ctx, name);
    if (std::strcmp(name, "engine:process") == 0) return LoadProcessModule(ctx, name);
    if (std::strcmp(name, "engine:codemode") == 0) return LoadCodemodeModule(ctx, name);
    if (std::strcmp(name, "engine:net") == 0) return LoadNetModule(ctx, name);
    if (std::strcmp(name, "engine:crypto") == 0) return LoadCryptoModule(ctx, name);
    if (std::strcmp(name, "engine:json") == 0) return LoadJsonModule(ctx, name);
    if (std::strcmp(name, "engine:plugin") == 0) return LoadPluginModule(ctx, name);
    if (std::strcmp(name, "engine:obs") == 0) return LoadObsModule(ctx, name);
    if (std::strcmp(name, "engine:host") == 0) return LoadHostModule(ctx, name);
    Session *s = boundary::quickjs::contextOpaque<Session>(ctx);
    const bool delivery = s && s->delivery;
    const std::string path = delivery ? DeliveryPathFor(name) : std::string(name);
    bool ok = false;
    std::string data = ReadFile(path, &ok);
    if (!ok) {
        JS_ThrowReferenceError(ctx, "module not found: %s",
                               name);  // 可捕获（InternalError 在 v0.18 uncatchable）
        return nullptr;
    }
    if (qbc::IsBytecodePath(path)) {
        // 交付态加载耗时（bytecode.load_duration_ms，architecture.md §9.2）。
        const auto started = std::chrono::steady_clock::now();
        JSModuleDef *m = LoadBytecodeModule(ctx, name, data);
        obs::Metrics::Instance().observe(
            "bytecode.load_duration_ms",
            std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - started)
                .count());
        return m;
    }
    // 开发态 / 交付态回退：源码模块（COMPILE_ONLY，模块名仍是归一后的 name）
    JSValue func = JS_Eval(ctx, data.c_str(), data.size(), name,
                           JS_EVAL_TYPE_MODULE | JS_EVAL_FLAG_COMPILE_ONLY);
    if (JS_IsException(func)) return nullptr;
    JSModuleDef *m = static_cast<JSModuleDef *>(JS_VALUE_GET_PTR(func));
    JS_FreeValue(ctx, func);
    return m;
}

// ---- Worker ----
Worker::Worker() { Init(); }

// 构造与回收共用：建 uv_loop + JSRuntime（含沙箱配置与 per-runtime class 注册）。
// 回收路径上 Stop 已 join 线程并释放旧 loop/runtime，此处重建出空模块缓存的运行环境。
bool Worker::Init() {
    {
        std::scoped_lock lk(thread_mu_);
        // 新门禁块：旧 runtime 的残留投递（如在飞 llm 流的 curl 线程回包）永远丢弃，
        // 进不了重建后 runtime 的队列。
        gate_ = std::make_shared<PostGate>();
        thread_started_ = false;
        thread_running_ = false;
        thread_id_ = std::thread::id{};
    }
    teardown_.clear();  // 回收前投递但未执行的销毁任务随旧 runtime 一并丢弃（仅 loop 线程访问）
    sessions_.clear();
    depth_ = 0;
    active_streams_ = 0;
    if (uv_loop_init(&loop_) != 0) return false;
    rt_ = JS_NewRuntime();
    if (rt_ == nullptr) {
        uv_loop_close(&loop_);
        return false;
    }
    boundary::quickjs::attachRuntimeOpaque(rt_, std::make_unique<RuntimeClassIds>());
    g_runtime_creations.fetch_add(1, std::memory_order_relaxed);
    JS_SetMemoryLimit(rt_, memory_limit);
    JS_SetMaxStackSize(rt_, size_t{1024} * 1024);
    JS_SetInterruptHandler(rt_, OnInterrupt, this);
    JS_SetHostPromiseRejectionTracker(rt_, OnRejection, this);
    JS_SetModuleLoaderFunc(rt_, Normalize, Loader, this);
    RegisterLlmClass(rt_);
    RegisterCodemodeClass(rt_);
    RegisterNetClass(rt_);
    RegisterJsonClass(rt_);
    RegisterAbortClass(rt_);
    RegisterSpawnClass(rt_);
    uv_async_init(&loop_, &wake_, OnWake);
    wake_.data = this;
    uv_unref(boundary::uv::asHandle(&wake_));  // 不独自撑住 loop
    {
        std::scoped_lock lk(gate_->mu);
        gate_->wake = &wake_;  // 门禁块就位：此后 post 可唤醒
    }
    uv_async_init(&loop_, &llm_keepalive_, [](uv_async_t *) {});
    uv_unref(boundary::uv::asHandle(&llm_keepalive_));  // 有活跃流时再 ref
    return true;
}

// ---- 每 runtime 用户类 id 表（见 harness.h）----
RuntimeClassIds *RuntimeClassesOf(JSRuntime *rt) {
    return rt ? boundary::quickjs::borrowRuntimeOpaque<RuntimeClassIds>(rt) : nullptr;
}

JSClassID RegisterRuntimeClass(JSRuntime *rt, HarnessClassSlot slot, const JSClassDef *def) {
    RuntimeClassIds *classes = RuntimeClassesOf(rt);
    if (classes == nullptr || def == nullptr) return 0;
    const std::size_t index = static_cast<std::size_t>(slot);
    if (index >= static_cast<std::size_t>(HarnessClassSlot::Count)) return 0;
    JSClassID &id = classes->ids[index];
    if (id == 0) {
        JSClassID fresh = 0;
        JS_NewClassID(rt, &fresh);
        if (fresh == 0) return 0;
        if (JS_NewClass(rt, fresh, def) != 0) return 0;
        id = fresh;
    }
    return id;
}

JSClassID RuntimeClassId(JSRuntime *rt, HarnessClassSlot slot) {
    RuntimeClassIds *classes = RuntimeClassesOf(rt);
    if (classes == nullptr) return 0;
    const std::size_t index = static_cast<std::size_t>(slot);
    if (index >= static_cast<std::size_t>(HarnessClassSlot::Count)) return 0;
    return classes->ids[index];
}

void Worker::StreamBegin() {
    if (active_streams_++ == 0) uv_ref(boundary::uv::asHandle(&llm_keepalive_));
}

void Worker::StreamEnd() {
    if (active_streams_ == 0) return;
    --active_streams_;
    if (active_streams_ == 0) uv_unref(boundary::uv::asHandle(&llm_keepalive_));
}

Worker::~Worker() { Stop(); }

// 常驻线程物理栈须显著大于 quickjs 的 JS 栈预算（1MiB，见构造函数 JS_SetMaxStackSize）：
// macOS 默认 pthread 栈仅 512KiB，模块/eval 深递归会在 JS 护栏触发前耗尽物理栈而崩溃
// （与 codemode VM 线程同一结论，见 codemode_module.cpp）。8MiB 对齐主线程默认栈。
static constexpr std::size_t kWorkerThreadStackBytes = std::size_t{8} * 1024 * 1024;

void Worker::ThreadMain(void *arg) {
    Worker *w = static_cast<Worker *>(arg);
    {
        std::scoped_lock lk(w->thread_mu_);
        w->thread_id_ = std::this_thread::get_id();
        w->thread_running_ = true;
    }
    w->thread_cv_.notify_all();
    // quickjs 栈溢出护栏以「距栈顶距离」度量；runtime 在宿主线程构造（Worker ctor），
    // 切到常驻线程执行前必须重设栈顶，否则护栏基准错误（见 enter_js 的同类调用）。
    JS_UpdateStackTop(w->rt_);
    // 常驻模式撑住 loop：idle 时阻塞在 poll，post() 的 uv_async_send 负责唤醒。
    // wake_ 本来 unref（内联 run() 依赖它返回），此处只在线程模式 ref，作用域互不影响。
    uv_ref(boundary::uv::asHandle(&w->wake_));
    uv_run(&w->loop_, UV_RUN_DEFAULT);
    {
        std::scoped_lock lk(w->thread_mu_);
        w->thread_running_ = false;
        w->thread_id_ = std::thread::id{};
    }
    w->thread_cv_.notify_all();
}

bool Worker::Start() {
    std::unique_lock lk(thread_mu_);
    if (thread_started_) return true;                  // 幂等
    if (rt_ == nullptr || IsStopping()) return false;  // 已停止：不可再启动
    uv_thread_options_t opts{};
    opts.flags = UV_THREAD_HAS_STACK_SIZE;
    opts.stack_size = kWorkerThreadStackBytes;
    if (uv_thread_create_ex(&thread_, &opts, &Worker::ThreadMain, this) != 0) return false;
    thread_started_ = true;
    thread_cv_.wait(lk, [this] { return thread_running_; });
    return true;
}

bool Worker::threaded() const {
    std::scoped_lock lk(thread_mu_);
    return thread_running_;
}

std::thread::id Worker::thread_id() const {
    std::scoped_lock lk(thread_mu_);
    return thread_id_;
}

void Worker::Stop() {
    if (rt_ == nullptr) return;  // 已停止
    bool started = false;
    {
        std::scoped_lock lk(thread_mu_);
        started = thread_started_;
    }
    if (!started) {
        StopInline();
        return;
    }
    // loop 线程只会在收到 ShutdownLoop 任务后退出（常驻 wake_ ref 让 idle 永不返回）。
    post([this] { ShutdownLoop(); });
    uv_thread_join(&thread_);
    {
        std::scoped_lock lk(thread_mu_);
        thread_started_ = false;
    }
    uv_loop_close(&loop_);
    FreeRuntime();
}

// ---- 池会话准入 / 回收（M6-c）----
bool Worker::TryAcquireSession(std::uint64_t min_generation) {
    std::scoped_lock lk(lifecycle_mu_);
    if (!accepting_sessions_ || rt_ == nullptr) return false;
    if (generation_.load(std::memory_order_relaxed) < min_generation) return false;
    ++inflight_sessions_;
    return true;
}

void Worker::ReleaseSession() {
    std::scoped_lock lk(lifecycle_mu_);
    if (inflight_sessions_ > 0) --inflight_sessions_;
    if (inflight_sessions_ == 0) lifecycle_cv_.notify_all();
}

void Worker::SetAccepting(bool accepting) {
    {
        std::scoped_lock lk(lifecycle_mu_);
        accepting_sessions_ = accepting;
    }
    lifecycle_cv_.notify_all();
}

bool Worker::accepting_sessions() const {
    std::scoped_lock lk(lifecycle_mu_);
    return accepting_sessions_;
}

int Worker::inflight_sessions() const {
    std::scoped_lock lk(lifecycle_mu_);
    return inflight_sessions_;
}

std::uint64_t Worker::generation() const { return generation_.load(std::memory_order_relaxed); }

int Worker::forced_cancels() const { return forced_cancels_.load(std::memory_order_relaxed); }

std::uint64_t Worker::runtime_creation_count() {
    return g_runtime_creations.load(std::memory_order_relaxed);
}

bool Worker::WaitInflightZeroUntil(std::chrono::steady_clock::time_point deadline) {
    std::unique_lock lk(lifecycle_mu_);
    return lifecycle_cv_.wait_until(lk, deadline, [this] { return inflight_sessions_ == 0; });
}

bool Worker::Recycle(std::chrono::milliseconds drain_timeout, std::uint64_t next_generation) {
    return RecycleUntil(std::chrono::steady_clock::now() + drain_timeout, next_generation);
}

bool Worker::RecycleUntil(std::chrono::steady_clock::time_point deadline,
                          std::uint64_t next_generation) {
    // 1) 关闭准入：新会话不再路由到本 Worker（Pool 侧同时重平衡）。
    SetAccepting(false);
    // 2) drain：等待在途会话自然完成（pending==0 → 销毁 → 调用方释放登记）。
    const auto drain_started = std::chrono::steady_clock::now();
    const bool drained = WaitInflightZeroUntil(deadline);
    obs::Metrics::Instance().observe(
        "session.drain_duration_ms",
        std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - drain_started)
            .count());
    if (!drained) {
        // 3) 超时兜底：loop 线程安全点上取消定时器/在途 pending 并释放 ctx，
        //    会话以 cancelled 结果返回（§7.2）。
        ForceCancelNow();
        // 4) 等调用方释放登记槽位（短宽限；不把回收卡死在这里）。
        WaitInflightZeroUntil(std::chrono::steady_clock::now() + kForceCancelGrace);
    }
    // 5) Stop（释放旧 runtime/loop）→ 重建 → 线程模式重新 Start，模块缓存随旧 runtime 清空。
    const bool restarted = RestartRuntime(next_generation);
    SetAccepting(restarted);
    return restarted;
}

bool Worker::RestartRuntime(std::uint64_t next_generation) {
    const bool was_threaded = threaded();
    Stop();
    if (!Init()) return false;
    generation_.store(next_generation, std::memory_order_relaxed);
    if (was_threaded) return Start();
    return true;
}

void Worker::ForceCancelNow() {
    if (!threaded()) {  // 内联：调用线程即 loop 驱动线程，无并发 JS 栈
        ForceCancelSessions();
        return;
    }
    auto done = std::make_shared<std::promise<void>>();
    std::future<void> finished = done->get_future();
    post([this, done] {
        ForceCancelSessions();
        done->set_value();
    });
    finished.wait_for(kForceCancelWait);
}

// 仅 loop 线程（depth_==0 的安全点）：强制取消本 Worker 上全部在途会话。
// 取消复用 destroy_session_now 路径：取消 uv timer / 释放内建 pending（sleep 等）后释放 ctx。
// 边界：llm/net/process/codemode 的原生异步作业由各模块持有自己的取消语义（如 llm 的
// cancel()/finalizer 投 Abort 命令、不 join），本里程碑不引入跨模块取消协议；带此类作业的会话应先在 JS 侧
// cancel 再进入回收，否则超时回收只能按既有 Stop 兜底语义释放 runtime。
void Worker::ForceCancelSessions() {
    std::vector<Session *> pending_sessions = std::move(sessions_);
    sessions_.clear();
    for (Session *s : pending_sessions) {
        if (s->destroyed) continue;
        // 已排入 teardown 的会话会在本批次末尾销毁（pending 已归零），不重复触碰。
        if (s->destroy_scheduled) {
            s->cancelled = true;
            forced_cancels_.fetch_add(1, std::memory_order_relaxed);
            continue;
        }
        s->cancelled = true;
        forced_cancels_.fetch_add(1, std::memory_order_relaxed);
        // 直接销毁前先离开 DRAINING：destroy_session_now 取消 timer 时 DecPending 归零可能
        // 再次排入 teardown，而 Session 是调用方栈对象，延迟 lambda 不得再触碰它。
        s->state.store(SessionState::ACTIVE);
        destroy_session_now(s);
    }
}

void Worker::ShutdownLoop() {
    // 停机门禁第一件事（须在 uv_close(wake_) 之前）：之后的 post（含 curl 线程的流回包）一律
    // 丢弃，不再 uv_async_send 即将/已经 close 的句柄；停机前已入队的任务仍由 ProcessQueue
    // 的 for(;;) 重扫处理完。
    {
        std::scoped_lock lk(gate_->mu);
        gate_->stopping = true;
        gate_->wake = nullptr;
    }
    // loop 线程：先强制回收未完成会话（正常契约下为空；Engine 析构前所有 RunSession 已返回）。
    // 会话销毁可能触发 on_complete → 唤醒等待 future 的调用方，之后不得再碰该 Session。
    std::vector<Session *> leftovers = std::move(sessions_);
    sessions_.clear();
    for (Session *s : leftovers) {
        if (!s->destroyed) destroy_session_now(s);
    }
    // 关闭全部句柄（含 wake_ 自身）：uv_run 在无活动/无 closing 句柄时返回。
    uv_walk(
        &loop_,
        [](uv_handle_t *h, void *) {
            if (!uv_is_closing(h)) uv_close(h, nullptr);
        },
        nullptr);
}

void Worker::StopInline() {
    {
        std::scoped_lock lk(gate_->mu);
        if (gate_->stopping) return;
        gate_->stopping = true;  // 须在 uv_close(wake_) 之前：之后 post 一律丢弃
        gate_->wake = nullptr;
    }
    // 兜底：正常路径会话均已销毁，此处只处理异常残留，避免 runtime 泄漏。
    std::vector<Session *> leftovers = std::move(sessions_);
    sessions_.clear();
    for (Session *s : leftovers) {
        if (!s->destroyed) destroy_session_now(s);
    }
    uv_close(boundary::uv::asHandle(&wake_), nullptr);
    uv_close(boundary::uv::asHandle(&llm_keepalive_), nullptr);
    uv_run(&loop_, UV_RUN_DEFAULT);  // 冲刷 close 回调
    uv_loop_close(&loop_);
    FreeRuntime();
}

void Worker::FreeRuntime() {
    if (!rt_) return;
    // 停机后残留在门禁队列里、不会再被执行的任务（内联停机路径：StopInline 先 close wake 再冲刷，
    // 停机前入队的 llm 回包可能未被 ProcessQueue 消化）：丢弃并断环——lambda 持 shared_ptr<LlmStream>，
    // LlmStream::gate 又指回同一 PostGate。丢弃后对应流的收尾由 finalizer（JS_FreeRuntime 内）配平。
    {
        std::scoped_lock lk(gate_->mu);
        gate_->queue.clear();
    }
    // 插件子进程属于 runtime 生命周期：回收/停止前先卸载全部宿主（shutdown + reap），
    // 不把不可信子进程留给下一次 Init（无僵尸/无残留）。管理器对象本身随 Worker 存活。
    if (plugin_manager_) plugin_manager_->StopAll();
    auto classes = boundary::quickjs::takeRuntimeOpaque<RuntimeClassIds>(rt_);
    JS_RunGC(rt_);        // 回收循环引用，避免 gc_obj_list 残留
    JS_FreeRuntime(rt_);  // Debug 下 gc_obj_list 断言为泄漏硬验收
    classes.reset();      // runtime 已释放：回收 per-runtime class id 表
    rt_ = nullptr;
}

JSContext *Worker::create_context(Session *s) {
    // trace 贯穿入口（architecture.md §9.1）：会话 trace_id 在 Engine 生成；这里开启
    // session.create 瞬时 span 与会话根 span（覆盖整个会话，destroy 时收尾）。
    s->tracer.begin(s->trace_id);
    const std::string create_span = s->tracer.start_span("session.create", {{"session.id", s->id}});
    JSContext *ctx = JS_NewContextRaw(rt_);
    InstallAgentIntrinsics(ctx);
    // 中和全局 eval：保留引擎内部 eval_internal，阻断业务直接 eval（§5.3）。
    // Function 构造器仍可动态编译——不可信代码须进程隔离兜底（§15）。
    JSValue global = JS_GetGlobalObject(ctx);
    JS_SetPropertyStr(ctx, global, "eval", JS_UNDEFINED);
    JS_FreeValue(ctx, global);
    boundary::quickjs::attachContextOpaque(ctx, s);
    s->ctx = ctx;
    s->worker = this;
    sessions_.push_back(s);  // 仅 loop 线程访问；destroy_session_now 注销
    s->tracer.end_span(create_span, {}, "ok");
    s->tracer.start_span("session", {{"session.id", s->id}});
    obs::Metrics::Instance().session_started();
    return ctx;
}

void Worker::post(std::function<void()> fn) {
    std::shared_ptr<PostGate> gate;
    {
        std::scoped_lock lk(thread_mu_);
        gate = gate_;
    }
    PostTo(gate, std::move(fn));
}

void Worker::PostTo(const std::shared_ptr<PostGate> &gate, std::function<void()> fn) {
    if (!gate) return;
    std::scoped_lock lk(gate->mu);
    // 停机门禁：丢弃（不 push、不 uv_async_send）。持门禁块的后台线程在 Worker 停机、甚至
    // 析构后走到这里都安全——只碰门禁块自身。
    if (gate->stopping || gate->wake == nullptr) return;
    gate->queue.push_back(std::move(fn));
    uv_async_send(gate->wake);
}

std::shared_ptr<Worker::PostGate> Worker::post_gate() const {
    std::scoped_lock lk(thread_mu_);
    return gate_;
}

bool Worker::IsStopping() const {
    std::scoped_lock lk(gate_->mu);
    return gate_->stopping;
}

void Worker::OnWake(uv_async_t *h) { static_cast<Worker *>(h->data)->ProcessQueue(); }

void Worker::ProcessQueue() {
    for (;;) {
        std::deque<std::function<void()>> local;
        {
            std::scoped_lock lk(gate_->mu);
            local.swap(gate_->queue);
        }
        for (auto &fn : local) fn();
        if (depth_ == 0) {
            finish_idle_sessions();  // 池模式：入队批次结束后判定会话完成（先标记再销毁）
            drain_teardown();
        }
        bool more = false;
        {
            std::scoped_lock lk(gate_->mu);
            more = !gate_->queue.empty();
        }
        more = more || (!teardown_.empty() && depth_ == 0);  // teardown_ 仅 loop 线程
        if (!more) break;
    }
}

void Worker::run() { uv_run(&loop_, UV_RUN_DEFAULT); }

void Worker::enter_js() {
    if (depth_ == 0) {
        exec_start = std::chrono::steady_clock::now();
        interrupt_flagged_.store(false, std::memory_order_relaxed);
        // 栈护栏基准跟随实际执行线程：内联模式由调用线程驱动，池模式由常驻线程驱动
        //（runtime 在 Worker 构造线程创建，跨线程复用前必须刷新 stack_top）。
        JS_UpdateStackTop(rt_);
    }
    ++depth_;
}

void Worker::leave_js() {
    --depth_;
    if (depth_ == 0) {
        // 只标记/排队销毁，绝不在 JS 调用栈未完全退出时释放 ctx
        //（SettlePromise 在 leave_js 之后仍会释放 resolve/reject 句柄）。
        for (Session *s : sessions_) {
            if (s->state.load() != SessionState::DESTROYED) maybe_destroy(s);
        }
        finish_idle_sessions();
        if (!teardown_.empty()) uv_async_send(&wake_);
    }
}

// 池模式会话完成判定：登记了 on_complete（即由池任务提交）的会话，在 loop 线程安全点
// 且无在途 Promise/定时器时视作完成：done（入口 promise 落定）或 idle（入口不返回任何
// 可等待工作，等价于内联路径 run() 无活动句柄即返回）。先 DRAINING 再排队销毁，
// 由 destroy_session_now 在释放 ctx 后回调 on_complete。
void Worker::finish_idle_sessions() {
    if (depth_ != 0) return;
    for (Session *s : sessions_) {
        if (!s->on_complete || s->destroyed || s->destroy_scheduled) continue;
        if (s->state.load() == SessionState::DESTROYED) continue;
        if (s->pending.load(std::memory_order_relaxed) != 0 || !s->timers.empty()) continue;
        request_session_destroy(s);  // DRAINING + depth==0/pending==0 → 进入 teardown 队列
    }
}

void Worker::request_session_destroy(Session *s) {
    s->state.store(SessionState::DRAINING);
    maybe_destroy(s);
}

void Worker::maybe_destroy(Session *s) {
    if (!s || s->destroyed || s->destroy_scheduled) return;
    if (s->state.load() != SessionState::DRAINING) return;
    if (depth_ != 0 || s->pending.load() != 0) return;  // drain 点：栈空且在途归零
    s->destroy_scheduled = true;
    teardown_.emplace_back([this, s]() { destroy_session_now(s); });
    uv_async_send(&wake_);
}

void Worker::destroy_session_now(Session *cs) {
    if (cs->destroyed) return;
    const std::string destroy_span = cs->tracer.start_span(
        "session.destroy", {{"session.id", cs->id}}, cs->tracer.root_span_id());
    // 取消在途定时器（cancel 路径，architecture.md §3.2 修正③）
    for (Timer *t : cs->timers) {
        uv_timer_stop(&t->handle);
        if (t->is_sleep && t->pp) {
            t->pp->cancelled.store(true);
            JS_FreeValue(cs->ctx, t->pp->resolve);
            JS_FreeValue(cs->ctx, t->pp->reject);
            boundary::ffi::destroyCallbackState(t->pp);
            cs->DropPending();
        } else if (!t->is_sleep) {
            JS_FreeValue(cs->ctx, t->fn);
            cs->DropPending();
        }
        boundary::uv::closeHandleWithOwnedData<Timer>(boundary::uv::asHandle(&t->handle));
    }
    cs->timers.clear();
    cs->tearing_down = true;  // finalizer 中的 DecPending 不得再触发销毁判定
    // engine:host 命令处理器随 ctx 释放（tearing_down 已置位：并发投递的任务体自此全部
    // 丢弃，不再触碰该句柄）。
    if (!JS_IsUndefined(cs->host_on_command)) {
        JS_FreeValue(cs->ctx, cs->host_on_command);
        cs->host_on_command = JS_UNDEFINED;
    }
    JS_FreeContext(cs->ctx);  // 仅在 depth==0 的安全点（§3.5）；finalizer 在此结束在途 span
    cs->ctx = nullptr;
    cs->state.store(SessionState::DESTROYED);
    cs->destroyed = true;
    std::erase(sessions_, cs);
    // trace 收尾（§9.1）：destroy span → 根 session span → 任何残留 span（异常路径），
    // 然后按 HARNESS_OTEL_FILE 配置追加 OTLP 文档（默认未配置，纯内存）。
    const std::string status = (cs->error.empty() && !cs->cancelled) ? "ok" : "error";
    cs->tracer.end_span(destroy_span, {}, "ok");
    obs::Attributes root_attrs;
    if (cs->cancelled) root_attrs["session.cancelled"] = "true";
    if (!cs->error.empty()) root_attrs["session.error"] = cs->error.substr(0, 512);
    const std::string root_span = cs->tracer.root_span_id();
    if (!root_span.empty()) cs->tracer.end_span(root_span, std::move(root_attrs), status);
    cs->tracer.end_open_spans(status);
    obs::Metrics::Instance().session_ended();
    (void)obs::ExportTelemetryToConfiguredFile(cs->tracer, cs->id);
    // 完成回调必须最后执行：它可能唤醒调用方并销毁栈上 Session，此后不得再访问 cs。
    // 先 move 出 std::function，避免调用期间 Session 析构销毁正在执行的闭包。
    auto on_complete = std::move(cs->on_complete);
    cs->on_complete = nullptr;
    if (on_complete) on_complete();
}

void Worker::drain_teardown() {
    if (depth_ != 0) return;
    std::deque<std::function<void()>> local;
    local.swap(teardown_);  // 仅 loop 线程访问
    for (auto &fn : local) fn();
}

int Worker::OnInterrupt(JSContext *, void *opaque) {
    Worker *w = static_cast<Worker *>(opaque);
    if (w->depth_ <= 0) return 0;
    auto elapsed = std::chrono::duration_cast<std::chrono::milliseconds>(
                       std::chrono::steady_clock::now() - w->exec_start)
                       .count();
    if (std::cmp_less_equal(elapsed, w->interrupt_sla_ms)) return 0;
    // 熔断触发次数（sandbox.interrupt_triggered）：同一次执行段只计一次（handler 高频回调）。
    if (!w->interrupt_flagged_.exchange(true, std::memory_order_relaxed))
        obs::Metrics::Instance().inc("sandbox.interrupt_triggered");
    return 1;
}

void Worker::OnRejection(JSContext *, JSValueConst, JSValueConst, bool is_handled, void *opaque) {
    Worker *w = static_cast<Worker *>(opaque);
    if (!is_handled) {
        w->unhandled_rejections.fetch_add(1);
        obs::Metrics::Instance().inc("unhandled_rejections");
    }
}

// ---- Promise 桥接 ----
JSValue BridgeAsync(JSContext *ctx, std::function<void(PendingPromise *)> submit) {
    JSValue funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, funcs);
    if (JS_IsException(promise)) return promise;
    Session *s = boundary::quickjs::contextOpaque<Session>(ctx);
    auto *pp = boundary::ffi::createCallbackState<PendingPromise>();
    pp->ctx = ctx;
    // JS_NewPromiseCapability 返回的是 owned 引用，直接接管（勿 Dup，否则原引用泄漏）
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = s;
    s->IncPending();
    submit(pp);
    return promise;
}

static void SettlePromise(PendingPromise *pp, JSValue value, bool is_resolve) {
    Worker *w = pp->session->worker;
    if (pp->cancelled.load()) {
        JS_FreeValue(pp->ctx, value);
        JS_FreeValue(pp->ctx, pp->resolve);
        JS_FreeValue(pp->ctx, pp->reject);
        pp->session->DecPending();
        boundary::ffi::destroyCallbackState(pp);
        return;
    }
    JSContext *ctx = pp->ctx;
    JSValue fn = is_resolve ? pp->resolve : pp->reject;
    w->enter_js();
    JSValue ret = JS_Call(ctx, fn, JS_UNDEFINED, 1, &value);
    if (JS_IsException(ret)) {
        JSValue exc = JS_GetException(ctx);  // 清异常，交由 rejection tracker
        JS_FreeValue(ctx, exc);
    } else {
        JS_FreeValue(ctx, ret);
    }
    JS_FreeValue(ctx, value);
    DrainMicrotasks(JS_GetRuntime(ctx));
    w->leave_js();
    JS_FreeValue(ctx, pp->resolve);
    JS_FreeValue(ctx, pp->reject);
    pp->session->DecPending();
    boundary::ffi::destroyCallbackState(pp);
}

void ResolveOnWorker(PendingPromise *pp, JSValue result) { SettlePromise(pp, result, true); }
void RejectOnWorker(PendingPromise *pp, JSValue error) { SettlePromise(pp, error, false); }

void DrainMicrotasks(JSRuntime *rt) {
    JSContext *c = nullptr;
    int n = 0;
    while (JS_ExecutePendingJob(rt, &c) > 0) {
        if (++n > 100000) break;  // 微任务饥饿上限（§3.3）
    }
}

// ---- 工具 ----
std::string JsonStringify(JSContext *ctx, JSValueConst v) {
    JSValue global = JS_GetGlobalObject(ctx);
    JSValue json = JS_GetPropertyStr(ctx, global, "JSON");
    JSValue stringify = JS_GetPropertyStr(ctx, json, "stringify");
    JSValue res = JS_Call(ctx, stringify, json, 1, &v);
    std::string r = "null";
    if (!JS_IsException(res) && !JS_IsUndefined(res)) {
        const char *s = JS_ToCString(ctx, res);
        r = s ? s : "null";
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, res);
    JS_FreeValue(ctx, stringify);
    JS_FreeValue(ctx, json);
    JS_FreeValue(ctx, global);
    return r;
}

std::string Stringify(JSContext *ctx, JSValueConst v) {
    if (JS_IsString(v)) {
        const char *s = JS_ToCString(ctx, v);
        std::string r = s ? s : "";
        JS_FreeCString(ctx, s);
        return r;
    }
    return JsonStringify(ctx, v);
}

std::string ReadFile(const std::string &path, bool *ok) {
    std::ifstream f(path, std::ios::binary);
    if (!f) {
        *ok = false;
        return {};
    }
    std::ostringstream ss;
    ss << f.rdbuf();
    *ok = true;
    return ss.str();
}

}  // namespace harness
