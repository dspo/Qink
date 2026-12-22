// thinking.js harness runtime engine — 公共 API 与内部核心类型。
// 架构见 architecture.md。Clean-room 原创实现（参考 txiki.js/LLRT/CCF 模式，不拷贝源码）。
//
// MVP（P0）：单 Worker（线程内 reactor）+ libuv 事件循环 + quickjs-ng + Promise 桥接
// + 沙箱（raw context 白名单 intrinsic / 内存上限 / 中断熔断 / Rejection Tracker）
// + Session 生命周期（延迟销毁 + drain）+ engine:runtime / engine:state 能力。
// M6-b：单 Worker 内联仍是默认；EngineOptions::worker_count > 0 启用 share-nothing
// 线程池（每 Worker 独占 loop + JSRuntime + OS 线程），会话按 SessionID 亲和路由。
// M6-c：双缓冲热更新（Engine::HotReload / RunEntry，入口+代码代际原子切换）与 Worker
// 回收（drain 在途会话 → 超时强制取消 → 释放并重建 runtime/loop，清空只增不减的模块缓存）。
#pragma once

#include <atomic>
#include <chrono>
#include <condition_variable>
#include <cstddef>
#include <cstdint>
#include <deque>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <optional>
#include <shared_mutex>
#include <string>
#include <thread>
#include <utility>
#include <vector>

#include "harness/abort.h"
#include "harness/boundary/ffi.h"
#include "harness/granted_file.h"
#include "harness/granted_store.h"
#include "harness/obs/obs.h"
#include "quickjs.h"
#include "uv.h"

namespace harness {

class Worker;
class WorkerPool;
struct Session;
struct PendingPromise;
struct Timer;

// 第三方插件管理器（plugin/plugin_manager.h）：每 Worker 单例，仅前向声明保持
// harness.h 不依赖插件实现（完整类型见 worker.cpp / plugin_module.cpp）。
namespace plugin {
class PluginManager;
}

// ---- RAII JSValue（绑定 context，移动语义，杜绝跨边界泄漏）----
class JsValue {
public:
    JsValue() : ctx_(nullptr), v_(JS_UNDEFINED) {}
    JsValue(JSContext *ctx, JSValue v) : ctx_(ctx), v_(v) {}
    ~JsValue() { reset(); }
    JsValue(const JsValue &) = delete;
    JsValue &operator=(const JsValue &) = delete;
    JsValue(JsValue &&o) noexcept : ctx_(o.ctx_), v_(o.v_) {
        o.ctx_ = nullptr;
        o.v_ = JS_UNDEFINED;
    }
    JsValue &operator=(JsValue &&o) noexcept {
        if (this != &o) {
            reset();
            ctx_ = o.ctx_;
            v_ = o.v_;
            o.ctx_ = nullptr;
            o.v_ = JS_UNDEFINED;
        }
        return *this;
    }
    JSValue get() const { return v_; }
    JSContext *ctx() const { return ctx_; }
    JSValue release() {
        JSValue v = v_;
        ctx_ = nullptr;
        v_ = JS_UNDEFINED;
        return v;
    }
    void reset() {
        if (ctx_) JS_FreeValue(ctx_, v_);
        ctx_ = nullptr;
        v_ = JS_UNDEFINED;
    }

private:
    JSContext *ctx_;
    JSValue v_;
};

enum class SessionState { ACTIVE, DRAINING, DESTROYED };

// ---- 宿主事件出口（P0a，方案 §3.1 EventSink）----
// emit(type, payload) 时在 **worker 线程**同步回调（事件先照常进 events 批式缓冲，
// CLI/测试兼容不变）。宿主实现契约：
//  ① **不得回入 JS**：回调内禁止调用 Engine / SessionHandle / Worker 的任何方法，
//     不得直接或间接再入本会话事件循环——只做入队 + 唤醒宿主线程，立即返回；
//  ② **不得让异常穿越 C 边界**：引擎侧经 BND-SYS 边界（boundary/system.h）吞掉并继续，
//     宿主不得依赖此行为；
//  ③ **尽快返回**：同步回调跑在 worker 线程，阻塞会拖住整个会话（含命令注入）。
using EventSink = std::function<void(std::string_view type, std::string_view payload)>;

// 会话创建选项：缺省构造与既有 Run* 行为逐位一致（无 sink → 仅批式缓冲；无授予
// → ExecutionWorld 既有围栏不变）。
struct SessionOptions {
    EventSink sink;
    // 会话级宿主授予文件（GrantedFile）：会话 open 时在会话 worker 线程经 active
    // ExecutionWorld 的 SetGrantedFiles 下发（独立能力面 engine:granted；不并入
    // engine:fs 围栏，Exec/Spawn 工具进程不见此清单）。缺省空表 = 无授予。
    std::vector<GrantedFile> granted_files;
    // 会话级宿主授予凭证库（GrantedStore）：下发/清除与 granted_files 同拍（同
    // 线程键、空表清除）；独立能力面 engine:granted 的 readStore/writeStore（不
    // 并入 engine:fs 围栏，工具进程不见此清单）。缺省空表 = 无授予。
    std::vector<GrantedStore> granted_stores;
};

// 统一 emit 通道（RtEmit 与引擎内部事件共用）：追加 events 缓冲 + 有 sink 时同步回调。
// 须在会话所属 worker 线程调用（sink 回调线程即 worker 线程，契约见 EventSink）。
void SessionEmit(Session *s, const std::string &type, const std::string &payload);

// ---- 会话：一等公民，绑定独占 JSContext（architecture.md §7）----
struct Session {
    std::string id;
    std::string trace_id;
    // 会话级 trace：span 树随会话创建/销毁；仅会话所属 loop 线程访问（无锁）。
    obs::Tracer tracer;
    JSContext *ctx = nullptr;
    Worker *worker = nullptr;
    std::atomic<int> pending{0};
    std::atomic<SessionState> state{SessionState::ACTIVE};
    bool done = false;
    bool destroyed = false;
    bool destroy_scheduled = false;
    // 正在 JS_FreeContext（destroy_session_now）：finalizer 里的 DecPending 不得再触发
    // 销毁判定/延迟队列（Session 可能在 on_complete 后被调用方释放）。仅 loop 线程访问。
    bool tearing_down = false;
    // 交付态（入口为 .qbc）：文件模块优先加载同目录 .qbc 字节码，缺省回退 .js 源码。
    // architecture.md §8.2 双态：开发态源码加载 / 交付态字节码加载。
    bool delivery = false;
    int exit_code = 0;
    int result_int = 0;
    std::string error;
    // 回收 drain 超时后强制取消（architecture.md §7.2）：会话未正常完成，result 标记 cancelled。
    bool cancelled = false;
    std::vector<std::pair<std::string, std::string>> events;  // emit(type, payload)
    // 事件 sink（P0a）：仅 Engine::StartSession 路径设置；emit 时同步回调（worker 线程），
    // 同时保留 events 批式缓冲（CLI/测试兼容，SessionEmit 统一实现）。
    EventSink sink;
    std::vector<Timer *> timers;  // 在途定时器（teardown 取消）
    // engine:host 命令处理器（P0a）：业务经 host.onCommand(fn) 注册；仅所属 loop 线程
    // 访问（SessionHandle::PostCommand 投递的任务内调用），teardown 时随 ctx 显式释放。
    JSValue host_on_command = JS_UNDEFINED;
    // 入口 promise 落定回调（交互式会话完成检测）：在 AttachCompletion 的 onDone/onErr
    // 与 EvaluateEntry 的同步落定路径上调用（loop 线程）；回调内不得再访 JS。
    // 池/内联路径为 null，行为不变。
    std::function<void()> on_entry_settled;
    // 池模式完成回调：会话销毁后由 worker 线程调用（此时 ctx 已释放；回调内不得再访 JS）。
    // 单 Worker 内联路径为 null，生命周期与 RunSession 同步，无需回调。
    std::function<void()> on_complete;

    void IncPending() {
        pending.fetch_add(1, std::memory_order_relaxed);
        obs::Metrics::Instance().pending_promises_changed(1);
    }
    void DecPending();  // engine.cpp：归零且 DRAINING 时触发延迟销毁
    // teardown 强制取消：只减计数（不得触发销毁判定），同步 worker.pending_promises。
    void DropPending() {
        pending.fetch_sub(1, std::memory_order_relaxed);
        obs::Metrics::Instance().pending_promises_changed(-1);
    }
};

// ---- 在途 Promise（architecture.md §3.1）----
struct PendingPromise {
    JSContext *ctx = nullptr;
    JSValue resolve = JS_UNDEFINED;
    JSValue reject = JS_UNDEFINED;
    std::atomic<bool> cancelled{false};
    Session *session = nullptr;
};

// ---- 定时器请求（sleep / setTimeout 共用）----
struct Timer {
    uv_timer_t handle{};
    PendingPromise *pp = nullptr;  // sleep：完成时 resolve
    JSValue fn = JS_UNDEFINED;     // setTimeout：完成时调用
    JSContext *ctx = nullptr;
    Session *session = nullptr;
    Worker *worker = nullptr;
    bool is_sleep = false;
    bool fired = false;
    // 计划触发时刻（steady clock）：fire 时计算 event loop lag（worker.event_loop_lag_ms）。
    std::chrono::steady_clock::time_point deadline;
};

struct RunResult {
    bool ok = false;
    int exit_code = 0;
    bool cancelled = false;  // 被 Worker 回收（drain 超时）强制中断
    std::string error;
    std::vector<std::pair<std::string, std::string>> events;
};

// ---- Worker：一个 OS 线程内的 reactor ----
// 独占 uv_loop + JSRuntime；share-nothing（architecture.md §2 / §15.2）。
// 两种驱动方式：run() 在调用线程内联跑 loop（单 Worker 默认路径，兼容 MVP）；
// Start() 起专属线程持续跑 loop（线程池模式），Stop() 投递关闭 → join。
class Worker {
public:
    Worker();
    ~Worker();
    Worker(const Worker &) = delete;
    Worker &operator=(const Worker &) = delete;

    uv_loop_t *loop() { return &loop_; }
    JSRuntime *runtime() { return rt_; }

    // 线程安全 MPSC 投递 + uv_async 唤醒（跨线程可用）。停机门禁（architecture.md §15.7 ADR I4）：
    // ShutdownLoop / StopInline 置位 stopping 后一律丢弃（不 push、不 uv_async_send），停机前已入队
    // 的任务仍被 ProcessQueue 重扫处理。调用方须保证 Worker 仍存活；可能比 Worker 活得久的
    // 后台线程（curl 线程）改持 PostGate 经 PostTo 投递。
    void post(std::function<void()> fn);

    // 跨线程投递门禁块：任务队列 + 停机标志 + 唤醒句柄同置一块，由 shared_ptr 持有。后台线程
    // （llm curl 线程）持门禁块投递时 Worker 可能已停机、甚至已析构（流 finalizer 只投 Abort
    // 命令、不 join）：停机后一律丢弃，绝不触碰已关闭的 loop（uv_async_send 于已 close 的句柄
    // 会 abort 进程）或已析构的 Worker。每次 Init 新建一块——旧 runtime 的残留投递永远进不了
    // 新 runtime 的队列。
    struct PostGate {
        std::mutex mu;
        std::deque<std::function<void()>> queue;  // 待执行任务（loop 线程消费）
        uv_async_t *wake = nullptr;               // 停机时置空：非空才 uv_async_send
        bool stopping = false;                    // 停机门禁：置位后 post 丢弃
    };
    // 任意线程；gate 所属 Worker 可能已析构（停机后丢弃，安全）。
    static void PostTo(const std::shared_ptr<PostGate> &gate, std::function<void()> fn);
    [[nodiscard]] std::shared_ptr<PostGate> post_gate() const;  // loop 线程调用

    void run();                         // 内联：uv_run（wake 已 unref，无活动句柄即返回）
    bool Start();                       // 独占线程模式：loop 在专属线程常驻（idle 阻塞 poll）
    void Stop();                        // 停止：线程模式投递关闭→join→释放；内联模式冲刷关闭
    bool threaded() const;              // 当前是否处于常驻线程模式
    std::thread::id thread_id() const;  // 常驻线程 id（未启动/已停止为默认值）

    void enter_js();
    void leave_js();
    int js_exec_depth() const { return depth_; }

    // 后台 I/O（如 LLM 流）活跃期间撑住事件循环（std::thread 不是 uv 句柄）
    void StreamBegin();
    void StreamEnd();

    // ---- 池会话登记 / Worker 回收（M6-c，architecture.md §7.2 / §7.4）----
    // 会话准入：pool 投递会话前登记（inflight+1），会话结束由调用方释放。回收先关闭准入、
    // 等待 inflight 归零（drain），超时强制取消，再 Stop（释放 runtime/loop）→ 重建 → Start。
    // generation 为代码代际：热更新后新会话只允许落到已重建 runtime（空模块缓存）的 Worker。
    bool TryAcquireSession(std::uint64_t min_generation = 0);
    void ReleaseSession();
    void SetAccepting(bool accepting);
    [[nodiscard]] bool accepting_sessions() const;
    [[nodiscard]] int inflight_sessions() const;
    [[nodiscard]] std::uint64_t generation() const;
    [[nodiscard]] int forced_cancels() const;
    // 进程级 JSRuntime 构造计数：回收确实重建 runtime 的可观察证据（含首次构造）。
    [[nodiscard]] static std::uint64_t runtime_creation_count();
    // 回收：drain → Stop → 重建 runtime/loop →（线程模式）Start。必须在非本 Worker 的
    // loop 线程调用；返回 false 表示重建/启动失败（该 Worker 不可再用）。
    bool Recycle(std::chrono::milliseconds drain_timeout, std::uint64_t next_generation);
    bool RecycleUntil(std::chrono::steady_clock::time_point deadline,
                      std::uint64_t next_generation);

    void request_session_destroy(Session *s);  // 标记 DRAINING（延迟到 drain 点）
    void maybe_destroy(Session *s);            // depth==0 && pending==0 && DRAINING → 销毁
    void destroy_session_now(Session *s);      // 取消在途 + 释放 ctx（须 depth==0）
    void drain_teardown();                     // 排空延迟销毁队列（depth==0）
    void finish_idle_sessions();               // 池模式：idle 且登记了 on_complete 的会话 → 完成

    JSContext *create_context(Session *s);  // raw context + 白名单 intrinsic + 能力

    // engine:plugin（M7-c）：每 Worker（= 每 runtime）一个第三方插件管理器，懒创建。
    // 仅 loop 线程调用；宿主路径见 plugin_module.cpp（HARNESS_PLUGIN_HOST / exe 同目录）。
    plugin::PluginManager *plugin_manager();

    // 沙箱配置
    size_t memory_limit = size_t{256} * 1024 * 1024;
    uint64_t interrupt_sla_ms = 200;
    std::atomic<int> unhandled_rejections{0};

    // engine:state 内存 KV（进程局部，字符串值；architecture.md §15.8 持久化边界待定）
    std::map<std::string, std::string> kv;

    // 中断 guard（enter_js 最外层记录起点）；interrupt_flagged_ 保证一次执行段只计一次
    // sandbox.interrupt_triggered（OnInterrupt 在熔断后会被高频调用）。
    std::chrono::steady_clock::time_point exec_start;
    std::atomic<bool> interrupt_flagged_{false};

private:
    static void OnWake(uv_async_t *h);
    static void ThreadMain(void *arg);  // 常驻线程入口（uv_thread_create_ex）
    static int OnInterrupt(JSContext *ctx, void *opaque);
    static void OnRejection(JSContext *ctx, JSValueConst promise, JSValueConst reason,
                            bool is_handled, void *opaque);
    void ProcessQueue();
    void ShutdownLoop();  // loop 线程：销毁遗留会话 + 关闭全部句柄，使 uv_run 返回
    void StopInline();    // 内联模式收尾（原 stop() 语义）
    void FreeRuntime();   // loop 已停：JS_RunGC + JS_FreeRuntime
    bool Init();          // 构造与回收共用：uv_loop + JSRuntime + handle + class 注册
    bool RestartRuntime(std::uint64_t next_generation);
    bool WaitInflightZeroUntil(std::chrono::steady_clock::time_point deadline);
    void ForceCancelSessions();  // loop 线程：强制取消在途会话（timer cancel + 释放 ctx）
    void ForceCancelNow();       // 投递到 loop 线程执行并等待

    uv_loop_t loop_{};
    JSRuntime *rt_ = nullptr;
    uv_async_t wake_{};
    uv_async_t llm_keepalive_{};
    int active_streams_ = 0;
    std::shared_ptr<PostGate> gate_;  // thread_mu_ 保护读写（Init 新建；post 复制后再投递）
    std::deque<std::function<void()>> teardown_;  // 仅 loop 线程
    int depth_ = 0;
    [[nodiscard]] bool IsStopping() const;  // gate_->stopping（thread_mu_ 内读：Start 准入）
    // 本 worker 注册的会话（仅在 loop 线程访问：create_context/destroy/finish）。
    // 替代 MVP 的单会话 draining_ 指针；支持同一 worker 上并发多会话。
    std::vector<Session *> sessions_;

    // 第三方插件管理器（完整类型在 worker.cpp / plugin_module.cpp）。runtime 回收时
    // FreeRuntime 先 StopAll，保证插件子进程不随旧 runtime 泄漏（无僵尸/无残留）。
    std::unique_ptr<plugin::PluginManager> plugin_manager_;

    // 池会话准入 / 回收状态（lifecycle_mu_ 保护；loop 线程与宿主线程共享）。
    mutable std::mutex lifecycle_mu_;
    std::condition_variable lifecycle_cv_;
    bool accepting_sessions_ = false;
    int inflight_sessions_ = 0;
    std::atomic<std::uint64_t> generation_{0};
    std::atomic<int> forced_cancels_{0};

    // 常驻线程模式。用 uv_thread_create_ex 指定物理栈大小：std::jthread 无法定制栈，
    // 而 quickjs 的 1MiB JS 栈预算需要物理栈容纳（macOS 默认 pthread 栈仅 512KiB）。
    uv_thread_t thread_{};
    bool thread_started_ = false;  // thread_mu_ 保护
    mutable std::mutex thread_mu_;
    std::condition_variable thread_cv_;
    std::thread::id thread_id_{};
    bool thread_running_ = false;
};

// ---- Promise 桥接（architecture.md §3.2）----
JSValue BridgeAsync(JSContext *ctx, std::function<void(PendingPromise *)> submit);
void ResolveOnWorker(PendingPromise *pp, JSValue result);
void RejectOnWorker(PendingPromise *pp, JSValue error);
void DrainMicrotasks(JSRuntime *rt);

// ---- 工具----
std::string Stringify(JSContext *ctx, JSValueConst v);
std::string JsonStringify(JSContext *ctx, JSValueConst v);
std::string ReadFile(const std::string &path, bool *ok);

// ---- 能力模块（engine:*）----
JSModuleDef *LoadRuntimeModule(JSContext *ctx, const char *name);
JSModuleDef *LoadStateModule(JSContext *ctx, const char *name);
JSModuleDef *LoadLlmModule(JSContext *ctx, const char *name);
JSModuleDef *LoadJsonlModule(JSContext *ctx, const char *name);
JSModuleDef *LoadFsModule(JSContext *ctx, const char *name);
JSModuleDef *LoadGrantedModule(JSContext *ctx, const char *name);  // 宿主授予文件/凭证库独立能力面
JSModuleDef *LoadEditModule(JSContext *ctx, const char *name);
JSModuleDef *LoadProcessModule(JSContext *ctx, const char *name);
JSModuleDef *LoadCodemodeModule(JSContext *ctx, const char *name);
JSModuleDef *LoadNetModule(JSContext *ctx, const char *name);     // M5-a：fetch + sse
JSModuleDef *LoadCryptoModule(JSContext *ctx, const char *name);  // M5-a：随机/hash/hmac
JSModuleDef *LoadJsonModule(JSContext *ctx, const char *name);    // M5-a：simdjson 抽取
JSModuleDef *LoadPluginModule(JSContext *ctx, const char *name);  // M7-c：第三方插件
JSModuleDef *LoadObsModule(JSContext *ctx, const char *name);     // M8-a：trace/metrics/OTLP

// ---- 每 runtime 用户类 id 表（QuickJS class id 是 per-runtime 分配的索引）----
// 不是进程全局常量：每个 JSRuntime 的 class_array 独立，JS_NewClassID 从该 runtime 的
// 分配器取号。Worker::Init 在运行时创建 RuntimeClassIds 并绑定到 JS runtime opaque，
// 各 engine:* 模块在此注册/取用；runtime 释放时随 opaque 回收（不依赖“所有 runtime
// 注册相同集合且顺序固定”的巧合）。
enum class HarnessClassSlot : std::uint8_t {
    LlmStream = 0,
    CodemodeToolCall,
    NetSse,
    JsonDoc,
    AbortSignal,
    Spawn,
    Count,
};

struct RuntimeClassIds {
    JSClassID ids[static_cast<std::size_t>(HarnessClassSlot::Count)]{};
};

// 在当前 runtime 分配一个 per-runtime class id 并注册 class_def；返回该 runtime 的
// class id（0 = runtime 未绑定 class 表 / 分配或注册失败）。
JSClassID RegisterRuntimeClass(JSRuntime *rt, HarnessClassSlot slot, const JSClassDef *def);
// 取当前 runtime 已注册的 class id（未绑定/未注册 → 0）。
[[nodiscard]] JSClassID RuntimeClassId(JSRuntime *rt, HarnessClassSlot slot);

void RegisterLlmClass(JSRuntime *rt);
void RegisterCodemodeClass(JSRuntime *rt);  // codemode 工具桥接 sink 类（M4-b）
void RegisterNetClass(JSRuntime *rt);       // net.sse 迭代器类 + curl 全局初始化（M5-a）
void RegisterJsonClass(JSRuntime *rt);      // json 文档句柄类（finalizer 释放 parser）（M5-a）
void RegisterAbortClass(JSRuntime *rt);     // AbortSignal 句柄类（M13-a）
void RegisterSpawnClass(JSRuntime *rt);     // 长活子进程句柄类（finalizer kill+join）（M15-a）

// ---- 取消原语（M13-a，abort.h）----
// AbortSignal 对象 → 共享 AbortState（非信号对象/跨 runtime 返回 nullptr）；engine:process/
// net/codemode 用其从 options.signal 提取跨线程取消标志（需要 ctx 定位当前 runtime 的
// class id）。
[[nodiscard]] AbortStatePtr AbortStateOf(JSContext *ctx, JSValueConst value);
// 可捕获的 AbortError（普通 Error，name="AbortError"，message="aborted"）。
JSValue NewAbortError(JSContext *ctx);

// engine:host（P0a）：宿主命令注入的 JS 注册面（onCommand(handler)）。
JSModuleDef *LoadHostModule(JSContext *ctx, const char *name);

// ---- 交互式会话句柄（P0a，方案 §3.2）----
// 由 Engine::StartSession 创建；**Engine 持有所有权**（内部 unique_ptr），返回给宿主的是
// 非拥有观察指针——宿主不得释放，生命周期至 Engine 析构（析构时全部句柄先停机回收）。
//
// 所有权与线程亲和（文档化契约）：
//  - 会话 JS 上下文绑定专属 Worker 常驻线程；JSValue 绝不跨线程；
//  - 公开方法宿主线程安全：内部经 Worker::post（MPSC）投递到 worker 线程执行；
//  - 会话结束 = 入口 promise 落定（业务自主收尾，如响应 close/abort 命令后 resolve）；
//    Wait() 返回后宿主不再投递命令，句柄销毁（Engine 析构）时释放 ctx 与 worker 线程；
//  - teardown 竞态对齐 Session::tearing_down 语义：销毁排定（destroy_scheduled /
//    tearing_down）后到达的命令一律丢弃，绝不复活会话；宿主侧用 state()/entry_settled()
//    规避明显的失效投递。
class SessionHandle {
public:
    // Engine 通过 std::make_unique 创建（默认构造仅内部使用）。
    SessionHandle() = default;
    ~SessionHandle();
    SessionHandle(const SessionHandle &) = delete;
    SessionHandle &operator=(const SessionHandle &) = delete;

    // 会话 id（StartSession 生成，返回后只读）。
    [[nodiscard]] const std::string &id() const { return session_.id; }
    // 会话状态（原子读）：ACTIVE（运行中）→ DRAINING/DESTROYED（teardown 排定/完成）。
    [[nodiscard]] SessionState state() const {
        return session_.state.load(std::memory_order_acquire);
    }
    // 入口 promise 是否已落定（会话结束判据；与 state() 正交：落定后 ctx 仍存活至句柄销毁）。
    [[nodiscard]] bool entry_settled() const;
    // 会话专属 Worker 常驻线程 id（P0c：宿主多会话 root 路由的绑键——fs/Spawn 原语
    // 恒在该线程调用，一线程一会话；线程启动失败不产生句柄，此处必有值）。
    [[nodiscard]] std::thread::id worker_thread_id() const;

    // 注入控制命令（方案 §3.2）：JSON 文本投递到 worker 线程，转交业务经
    // engine:host 注册的 onCommand 处理器（业务 control dispatcher 消费，只入队、
    // 不直插安全边界）。投递顺序 = 接收顺序（单宿主线程 FIFO）；未注册处理器或会话
    // teardown 后到达的命令静默丢弃（不复活会话）。返回 true 表示已受理投递。
    bool PostCommand(std::string json);
    // 请求优雅中止：等效 PostCommand(R"({"cmd":"abort","reason":…})")。分类沿用业务侧
    // abort 守卫（RunScope → loop 的 aborted 事件恰一次）；reason 透传业务分发。
    bool RequestAbort(std::string reason);
    // 阻塞等待入口落定。timeout 缺省不限时；返回是否落定（false = 超时）。
    // 不可在 sink 回调内调用（契约①：不得回入）；Engine 析构路径会唤醒并置落定。
    bool Wait(std::optional<std::chrono::milliseconds> timeout = std::nullopt) const;

private:
    friend class Engine;
    void NotifySettled();  // 入口落定（worker 线程）→ 唤醒 Wait

    Session session_;
    std::unique_ptr<Worker> worker_;
    mutable std::mutex mu_;
    mutable std::condition_variable cv_;
    bool settled_ = false;
};

// ---- Engine：宿主嵌入门面（architecture.md §16.2 进程内嵌入）----
// 默认单 Worker 内联运行（兼容 MVP）；EngineOptions::worker_count > 0 时启用
// share-nothing Worker 线程池，RunSession 按 session id 亲和路由到 worker 线程执行。
struct EngineOptions {
    // 0：单 Worker 内联（默认）；N>0：N 个常驻 Worker 线程组成池。
    unsigned worker_count = 0;
    // 可选业务入口（RunEntry 使用）；HotReload 原子切换该入口。
    std::string entry_path;
    // 热更新 drain 超时：在途会话最多等待这么久，超时强制取消后回收 Worker（§7.2）。
    std::chrono::milliseconds drain_timeout{30000};
};

class Engine {
public:
    Engine();
    explicit Engine(EngineOptions options);
    ~Engine();
    Engine(const Engine &) = delete;
    Engine &operator=(const Engine &) = delete;

    // session_id 用于池模式亲和路由；空串时自动生成（inline 默认路径行为不变）。
    // options.sink 缺省为空 → 仅批式缓冲（行为与既有调用逐位一致）。
    RunResult RunFile(const std::string &path,
                      const std::map<std::string, std::string> &config = {},
                      const std::string &session_id = {}, SessionOptions options = {});
    RunResult EvalModule(const std::string &src, const std::string &name,
                         const std::map<std::string, std::string> &config = {},
                         const std::string &session_id = {}, SessionOptions options = {});

    // ---- 业务入口 + 热更新（M6-c，architecture.md §7.2 / §7.4）----
    // RunEntry 运行业务入口；HotReload 原子切换入口到新版本，然后回收 Worker 使新会话
    // 从新 runtime（空模块缓存）加载新代码；在途旧会话先 drain（或超时强制取消）。
    void SetEntryPath(std::string path);
    [[nodiscard]] std::string entry_path() const;
    [[nodiscard]] std::uint64_t code_generation() const;
    RunResult RunEntry(const std::map<std::string, std::string> &config = {},
                       const std::string &session_id = {}, SessionOptions options = {});
    // ---- 交互式长活会话（P0a，方案 §3.2）----
    // 与 Run* 的「跑入口到结束」语义不同：入口在专属 Worker 常驻线程上求值并保持存活，
    // 宿主经返回的句柄注入命令（PostCommand）/请求中止（RequestAbort），事件经
    // options.sink 实时到达（worker 线程回调，契约见 EventSink）。入口模块求值同步完成
    // 后返回（业务侧 engine:host.onCommand 注册已完成，宿主随即即可投递命令）；入口
    // promise 落定即会话结束（Wait 返回）。线程启动失败返回 nullptr（不产生句柄）。
    // 句柄由 Engine 持有并随 Engine 析构统一回收（见 SessionHandle 所有权契约）。
    SessionHandle *StartSession(const std::string &src, const std::string &name,
                                const std::map<std::string, std::string> &config = {},
                                SessionOptions options = {});
    // 便利重载：按当前 entry_path（RunEntry 同源）启动交互式会话；未配置入口返回 nullptr。
    SessionHandle *StartEntry(const std::map<std::string, std::string> &config = {},
                              SessionOptions options = {});
    // 单会话停机回收：从登记表摘除并销毁该句柄（专属 Worker Stop：关停 loop、join 常驻
    // 线程、释放 QuickJS runtime——SpawnedProcess 等 JS 持有的宿主资源随 finalizer 回收），
    // 其他会话不受影响。句柄不在登记表（已回收 / 已随 Engine 析构）时 no-op；调用后
    // 调用方不得再引用该句柄。阻塞上限 = 该 worker 当前 JS 回合长度（ShutdownLoop 任务
    // 在回合之间执行）。
    void StopSession(SessionHandle *handle);
    // drain_timeout 缺省用 EngineOptions::drain_timeout。返回 false：新入口不可读（不改写
    // 当前版本），或 Worker 回收/重建失败（池随即不可用）。
    bool HotReload(const std::string &new_entry_path,
                   std::optional<std::chrono::milliseconds> drain_timeout = std::nullopt);

    Worker *worker() { return worker_.get(); }  // 池模式下为 nullptr
    WorkerPool *pool() { return pool_.get(); }  // 内联模式下为 nullptr

private:
    RunResult RunSession(const std::string &src, const std::string &name,
                         const std::map<std::string, std::string> &config,
                         const std::string &session_id, std::uint64_t generation,
                         const SessionOptions &options);
    RunResult RunSessionInline(const std::string &src, const std::string &name,
                               const std::map<std::string, std::string> &config,
                               const std::string &session_id, const SessionOptions &options);
    RunResult RunSessionPooled(const std::string &src, const std::string &name,
                               const std::map<std::string, std::string> &config,
                               const std::string &session_id, std::uint64_t generation,
                               const SessionOptions &options);
    std::string NextSessionId();

    EngineOptions options_;
    // 业务入口版本：entry_path_ 与 code_generation_ 在同一把锁下原子切换。
    // 读路径（新会话快照）持共享锁，HotReload 持独占锁（双缓冲的原子切换点）。
    mutable std::shared_mutex entry_mu_;
    std::string entry_path_;
    std::uint64_t code_generation_ = 0;
    std::unique_ptr<Worker> worker_;
    std::unique_ptr<WorkerPool> pool_;
    // 交互式会话句柄登记（P0a）：Engine 持有所有权，析构先于 worker_/pool_ 停机回收。
    std::mutex handles_mu_;
    std::vector<std::unique_ptr<SessionHandle>> handles_;
    std::atomic<std::uint64_t> session_seq_{0};
};

}  // namespace harness
