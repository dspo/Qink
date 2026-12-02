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

#include "harness/abort.h"
#include "harness/obs/obs.h"

#include "quickjs.h"
#include "uv.h"

#include <atomic>
#include <chrono>
#include <condition_variable>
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
    JsValue(JSContext* ctx, JSValue v) : ctx_(ctx), v_(v) {}
    ~JsValue() { reset(); }
    JsValue(const JsValue&) = delete;
    JsValue& operator=(const JsValue&) = delete;
    JsValue(JsValue&& o) noexcept : ctx_(o.ctx_), v_(o.v_) {
        o.ctx_ = nullptr;
        o.v_ = JS_UNDEFINED;
    }
    JsValue& operator=(JsValue&& o) noexcept {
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
    JSContext* ctx() const { return ctx_; }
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
    JSContext* ctx_;
    JSValue v_;
};

enum class SessionState { ACTIVE, DRAINING, DESTROYED };

// ---- 会话：一等公民，绑定独占 JSContext（architecture.md §7）----
struct Session {
    std::string id;
    std::string trace_id;
    // 会话级 trace：span 树随会话创建/销毁；仅会话所属 loop 线程访问（无锁）。
    obs::Tracer tracer;
    JSContext* ctx = nullptr;
    Worker* worker = nullptr;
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
    std::vector<Timer*> timers;                               // 在途定时器（teardown 取消）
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
    JSContext* ctx = nullptr;
    JSValue resolve = JS_UNDEFINED;
    JSValue reject = JS_UNDEFINED;
    std::atomic<bool> cancelled{false};
    Session* session = nullptr;
};

// ---- 定时器请求（sleep / setTimeout 共用）----
struct Timer {
    uv_timer_t handle{};
    PendingPromise* pp = nullptr;  // sleep：完成时 resolve
    JSValue fn = JS_UNDEFINED;     // setTimeout：完成时调用
    JSContext* ctx = nullptr;
    Session* session = nullptr;
    Worker* worker = nullptr;
    bool is_sleep = false;
    bool fired = false;
    // 计划触发时刻（steady clock）：fire 时计算 event loop lag（worker.event_loop_lag_ms）。
    std::chrono::steady_clock::time_point deadline{};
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
    Worker(const Worker&) = delete;
    Worker& operator=(const Worker&) = delete;

    uv_loop_t* loop() { return &loop_; }
    JSRuntime* runtime() { return rt_; }

    void post(std::function<void()> fn);  // 线程安全 MPSC 投递 + uv_async 唤醒（跨线程可用）
    void run();                           // 内联：uv_run（wake 已 unref，无活动句柄即返回）
    bool Start();                         // 独占线程模式：loop 在专属线程常驻（idle 阻塞 poll）
    void Stop();                          // 停止：线程模式投递关闭→join→释放；内联模式冲刷关闭
    bool threaded() const;                // 当前是否处于常驻线程模式
    std::thread::id thread_id() const;    // 常驻线程 id（未启动/已停止为默认值）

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

    void request_session_destroy(Session* s);  // 标记 DRAINING（延迟到 drain 点）
    void maybe_destroy(Session* s);            // depth==0 && pending==0 && DRAINING → 销毁
    void destroy_session_now(Session* s);      // 取消在途 + 释放 ctx（须 depth==0）
    void drain_teardown();                     // 排空延迟销毁队列（depth==0）
    void finish_idle_sessions();               // 池模式：idle 且登记了 on_complete 的会话 → 完成

    JSContext* create_context(Session* s);  // raw context + 白名单 intrinsic + 能力

    // engine:plugin（M7-c）：每 Worker（= 每 runtime）一个第三方插件管理器，懒创建。
    // 仅 loop 线程调用；宿主路径见 plugin_module.cpp（HARNESS_PLUGIN_HOST / exe 同目录）。
    plugin::PluginManager* plugin_manager();

    // 沙箱配置
    size_t memory_limit = 256 * 1024 * 1024;
    uint64_t interrupt_sla_ms = 200;
    std::atomic<int> unhandled_rejections{0};

    // engine:state 内存 KV（进程局部，字符串值；architecture.md §15.8 持久化边界待定）
    std::map<std::string, std::string> kv;

    // 中断 guard（enter_js 最外层记录起点）；interrupt_flagged_ 保证一次执行段只计一次
    // sandbox.interrupt_triggered（OnInterrupt 在熔断后会被高频调用）。
    std::chrono::steady_clock::time_point exec_start{};
    std::atomic<bool> interrupt_flagged_{false};

private:
    static void OnWake(uv_async_t* h);
    static void ThreadMain(void* arg);  // 常驻线程入口（uv_thread_create_ex）
    static int OnInterrupt(JSContext* ctx, void* opaque);
    static void OnRejection(JSContext* ctx, JSValueConst promise, JSValueConst reason,
                            bool is_handled, void* opaque);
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
    JSRuntime* rt_ = nullptr;
    uv_async_t wake_{};
    uv_async_t llm_keepalive_{};
    int active_streams_ = 0;
    std::mutex mu_;
    std::deque<std::function<void()>> queue_;
    std::deque<std::function<void()>> teardown_;
    int depth_ = 0;
    std::atomic<bool> stopping_{false};
    // 本 worker 注册的会话（仅在 loop 线程访问：create_context/destroy/finish）。
    // 替代 MVP 的单会话 draining_ 指针；支持同一 worker 上并发多会话。
    std::vector<Session*> sessions_;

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
JSValue BridgeAsync(JSContext* ctx, std::function<void(PendingPromise*)> submit);
void ResolveOnWorker(PendingPromise* pp, JSValue result);
void RejectOnWorker(PendingPromise* pp, JSValue error);
void DrainMicrotasks(JSRuntime* rt);

// ---- 工具----
std::string Stringify(JSContext* ctx, JSValueConst v);
std::string JsonStringify(JSContext* ctx, JSValueConst v);
std::string ReadFile(const std::string& path, bool* ok);

// ---- 能力模块（engine:*）----
JSModuleDef* LoadRuntimeModule(JSContext* ctx, const char* name);
JSModuleDef* LoadStateModule(JSContext* ctx, const char* name);
JSModuleDef* LoadLlmModule(JSContext* ctx, const char* name);
JSModuleDef* LoadJsonlModule(JSContext* ctx, const char* name);
JSModuleDef* LoadFsModule(JSContext* ctx, const char* name);
JSModuleDef* LoadEditModule(JSContext* ctx, const char* name);
JSModuleDef* LoadProcessModule(JSContext* ctx, const char* name);
JSModuleDef* LoadCodemodeModule(JSContext* ctx, const char* name);
JSModuleDef* LoadNetModule(JSContext* ctx, const char* name);      // M5-a：fetch + sse
JSModuleDef* LoadCryptoModule(JSContext* ctx, const char* name);   // M5-a：随机/hash/hmac
JSModuleDef* LoadJsonModule(JSContext* ctx, const char* name);     // M5-a：simdjson 抽取
JSModuleDef* LoadPluginModule(JSContext* ctx, const char* name);   // M7-c：第三方插件
JSModuleDef* LoadObsModule(JSContext* ctx, const char* name);      // M8-a：trace/metrics/OTLP
void RegisterLlmClass(JSRuntime* rt);
void RegisterCodemodeClass(JSRuntime* rt);  // codemode 工具桥接 sink 类（M4-b）
void RegisterNetClass(JSRuntime* rt);       // net.sse 迭代器类 + curl 全局初始化（M5-a）
void RegisterJsonClass(JSRuntime* rt);      // json 文档句柄类（finalizer 释放 parser）（M5-a）
void RegisterAbortClass(JSRuntime* rt);     // AbortSignal 句柄类（M13-a）
void RegisterSpawnClass(JSRuntime* rt);     // 长活子进程句柄类（finalizer kill+join）（M15-a）

// ---- 取消原语（M13-a，abort.h）----
// AbortSignal 对象 → 共享 AbortState（非信号对象返回 nullptr）；engine:process 用其
// 从 options.signal 提取跨线程取消标志。
[[nodiscard]] AbortStatePtr AbortStateOf(JSValueConst value);
// 可捕获的 AbortError（普通 Error，name="AbortError"，message="aborted"）。
JSValue NewAbortError(JSContext* ctx);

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
    Engine(const Engine&) = delete;
    Engine& operator=(const Engine&) = delete;

    // session_id 用于池模式亲和路由；空串时自动生成（inline 默认路径行为不变）。
    RunResult RunFile(const std::string& path, const std::map<std::string, std::string>& config = {},
                      const std::string& session_id = {});
    RunResult EvalModule(const std::string& src, const std::string& name,
                         const std::map<std::string, std::string>& config = {},
                         const std::string& session_id = {});

    // ---- 业务入口 + 热更新（M6-c，architecture.md §7.2 / §7.4）----
    // RunEntry 运行业务入口；HotReload 原子切换入口到新版本，然后回收 Worker 使新会话
    // 从新 runtime（空模块缓存）加载新代码；在途旧会话先 drain（或超时强制取消）。
    void SetEntryPath(std::string path);
    [[nodiscard]] std::string entry_path() const;
    [[nodiscard]] std::uint64_t code_generation() const;
    RunResult RunEntry(const std::map<std::string, std::string>& config = {},
                       const std::string& session_id = {});
    // drain_timeout 缺省用 EngineOptions::drain_timeout。返回 false：新入口不可读（不改写
    // 当前版本），或 Worker 回收/重建失败（池随即不可用）。
    bool HotReload(const std::string& new_entry_path,
                   std::optional<std::chrono::milliseconds> drain_timeout = std::nullopt);

    Worker* worker() { return worker_.get(); }  // 池模式下为 nullptr
    WorkerPool* pool() { return pool_.get(); }  // 内联模式下为 nullptr

private:
    RunResult RunSession(const std::string& src, const std::string& name,
                         const std::map<std::string, std::string>& config,
                         const std::string& session_id, std::uint64_t generation);
    RunResult RunSessionInline(const std::string& src, const std::string& name,
                               const std::map<std::string, std::string>& config,
                               const std::string& session_id);
    RunResult RunSessionPooled(const std::string& src, const std::string& name,
                               const std::map<std::string, std::string>& config,
                               const std::string& session_id, std::uint64_t generation);
    std::string NextSessionId();

    EngineOptions options_;
    // 业务入口版本：entry_path_ 与 code_generation_ 在同一把锁下原子切换。
    // 读路径（新会话快照）持共享锁，HotReload 持独占锁（双缓冲的原子切换点）。
    mutable std::shared_mutex entry_mu_;
    std::string entry_path_;
    std::uint64_t code_generation_ = 0;
    std::unique_ptr<Worker> worker_;
    std::unique_ptr<WorkerPool> pool_;
    std::atomic<std::uint64_t> session_seq_{0};
};

}  // namespace harness
