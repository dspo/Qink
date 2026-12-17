// engine:process 能力（M2-c）：async shell exec。核心在 process/process.{h,cpp}
// （std::expected，纯阻塞）；此层只做 JS 值转换 + 异步桥接（复用 llm_module 的模式）：
// BridgeAsync 建 Promise → StreamBegin 撑住事件循环 → 后台 std::thread 跑阻塞 exec →
// Worker::post 投递回 loop → ResolveOnWorker/RejectOnWorker 落定 → StreamEnd。
// M17：本绑定是 ExecutionWorld seam 的 Consumer——exec/spawn 解析 active provider 后委派
// （默认 LocalExecutionWorld 直连 process::/spawn::，行为与之前逐位一致）；exec 在提交时
// 取 provider 快照并随 job 延命，后台线程只经该快照调用，热替换不影响在途执行。
// 失败 → 可捕获的 PlainError（而非 InternalError——quickjs-ng v0.18 将其标记为
// uncatchable，保留给 OOM/中断等引擎致命错误）。
// 导出：exec(command, options?) → Promise<{stdout, stderr, exitCode, timedOut}>。
// M13-a 取消：options.signal（AbortSignal）→ 提取共享 AbortState 作 ExecOptions::abort_flag；
// abort() 后进程组整组 SIGKILL，Promise reject 可捕获 AbortError（message="aborted"）。
#include <array>
#include <atomic>
#include <chrono>
#include <cstddef>
#include <deque>
#include <expected>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <string_view>
#include <system_error>
#include <thread>
#include <utility>
#include <vector>

#include "harness/boundary/ffi.h"
#include "harness/boundary/qjs.h"
#include "harness/boundary/system.h"
#include "harness/exec_world.h"
#include "harness/harness.h"
#include "harness/process/process.h"
#include "harness/process/spawn.h"

namespace harness {

namespace {

// 单次 exec 的跨线程作业：thread lambda 与投递 lambda 各持一个 shared_ptr，
// 析构 join（未 join 的 std::thread 析构 = terminate），生命周期无悬垂。
struct ExecJob : std::enable_shared_from_this<ExecJob> {
    Worker *worker = nullptr;
    Session *session = nullptr;
    JSContext *ctx = nullptr;
    PendingPromise *pp = nullptr;  // BridgeAsync 创建，仅 loop 线程读写
    std::string command;           // 启动后只读（后台线程访问）
    process::ExecOptions opts;     // 同上
    // 提交时解析的 ExecutionWorld provider 快照：后台线程只经此快照执行；
    // 运行期替换 provider 不影响在途 job（旧 provider 由快照延命）。
    std::shared_ptr<ExecutionWorld> world;
    std::thread thread;

    ~ExecJob() {
        if (thread.joinable()) thread.join();  // 兜底（Deliver 已正常 join）
    }

    // ---- 后台线程：阻塞 exec（与 loop 无关；结果经 post 回 loop）----
    void Run() {
        std::expected<process::ExecResult, std::string> r = world->Exec(command, opts);
        auto sp = shared_from_this();  // 投递任务持引用，杜绝悬垂
        worker->post([sp, r = std::move(r)]() mutable { sp->Deliver(std::move(r)); });
    }

    // 起线程失败等同步收尾：也要落定 Promise，不悬死会话 drain 计数。
    void Fail(std::string message) {
        auto sp = shared_from_this();
        worker->post([sp, message = std::move(message)]() mutable {
            sp->Deliver(std::unexpected(std::move(message)));
        });
    }

    // ---- loop 线程：join 后台 → StreamEnd → 落定 Promise ----
    void Deliver(std::expected<process::ExecResult, std::string> r) {
        if (thread.joinable()) thread.join();  // 后台已收尾，即刻返回
        worker->StreamEnd();
        if (!r) {
            JSValue err = JS_NewError(ctx);  // PlainError（可捕获）
            JS_SetPropertyStr(ctx, err, "message",
                              JS_NewString(ctx, ("process.exec: " + r.error()).c_str()));
            RejectOnWorker(pp, err);
            return;
        }
        if (r->aborted) {
            // 取消语义：reject AbortError（不 resolve 结果；进程组已被整组 SIGKILL 并 reap）
            RejectOnWorker(pp, NewAbortError(ctx));
            return;
        }
        JSValue o = JS_NewObject(ctx);
        // 非法 UTF-8 由 quickjs-ng v0.18 JS_NewStringLen 有损解码
        JS_SetPropertyStr(ctx, o, "stdout", JS_NewStringLen(ctx, r->out.data(), r->out.size()));
        JS_SetPropertyStr(ctx, o, "stderr", JS_NewStringLen(ctx, r->err.data(), r->err.size()));
        JS_SetPropertyStr(ctx, o, "exitCode", JS_NewInt32(ctx, r->exit_code));
        JS_SetPropertyStr(ctx, o, "timedOut", JS_NewBool(ctx, r->timed_out));
        ResolveOnWorker(pp, o);
    }
};

// ---- spawn（M15-a）：长活子进程 + 行式 stdin/stdout ----
// 生命周期：shared_ptr<SpawnState> 由 JS 句柄（opaque + finalizer）、每个投递任务与
// 读线程持有；JSValue 绝不过线程边界——读线程只投递 std::string / int 等纯数据，
// 所有 Promise 落定在 loop 线程（Pump/ExitTask）。循环存活由 StreamBegin/StreamEnd
// 撑住（std::thread 不是 uv 句柄），handle 存活期间会话 pending 计数 +1（exited
// Promise），进程退出/句柄回收时归零：参与会话 drain，与 net.sse 同构。
// 行队列有界（背压：读线程暂停排空管道，子进程写端自然阻塞），但仍定期探测退出，
// 保证孙进程继承 stdout 时 exited 不被行消费进度拖住。

constexpr std::size_t kMaxQueuedLines = 4096;
constexpr std::size_t kReadChunkBytes = 16384;
constexpr int kIdlePollMs = 100;      // 空闲轮询：退出探测与 finalizer join 的延迟上限
constexpr int kQueueFullPollMs = 10;  // 背压暂停期间的退出探测粒度

JSValue PlainError(JSContext *ctx, const std::string &msg) {
    JSValue err = JS_NewError(ctx);  // PlainError（可捕获；v0.18 InternalError 不可捕获）
    JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, msg.c_str()));
    return err;
}

JSValue ResolvedPromise(JSContext *ctx, JSValue value) {
    JSValue funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, funcs);
    if (JS_IsException(promise)) {
        JS_FreeValue(ctx, value);
        return promise;
    }
    JSValue r = JS_Call(ctx, funcs[0], JS_UNDEFINED, 1, &value);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, funcs[0]);
    JS_FreeValue(ctx, funcs[1]);
    JS_FreeValue(ctx, value);
    return promise;
}

struct SpawnState {
    Worker *worker = nullptr;
    Session *session = nullptr;
    JSContext *ctx = nullptr;
    std::shared_ptr<process::SpawnedProcess> child;

    // 行队列：reader 线程生产（q_mu），loop 线程消费。q_eof/q_read_error 在流终态置位。
    std::mutex q_mu;
    std::deque<std::string> q;
    bool q_eof = false;
    std::string q_read_error;

    // 以下仅 loop 线程访问。
    std::deque<PendingPromise *> waiting;  // readLine FIFO（尚未有行可交付）
    PendingPromise *exited_pp = nullptr;   // exited Promise（同时承担 handle 存活计数）
    bool exit_resolved = false;
    bool keepalive = true;
    bool ctx_alive = true;

    std::atomic<bool> stopping{false};  // finalizer → 读线程
    std::jthread reader;

    ~SpawnState();
    void Pump();              // loop：把已到达的行/EOF 交给排队的 readLine
    void ExitTask(int code);  // loop：落定 exited + 释放 keepalive
    void Shutdown();          // loop（finalizer）：kill + join + 释放全部 JS 引用
};

SpawnState::~SpawnState() {
    // 兜底：正常路径由 finalizer 的 Shutdown 收尾；此处防漏（不触碰 JS）。
    if (reader.joinable()) {
        stopping.store(true, std::memory_order_relaxed);
        if (child) child->Kill();
        reader.join();
    }
}

void SpawnState::Pump() {
    if (!ctx_alive) return;
    for (;;) {
        PendingPromise *pp = nullptr;
        std::string line;
        std::string error;
        bool at_eof = false;
        {
            std::scoped_lock lk(q_mu);
            if (waiting.empty()) break;
            if (!q.empty()) {
                line = std::move(q.front());
                q.pop_front();
            } else if (!q_read_error.empty()) {
                error = q_read_error;
            } else if (q_eof) {
                at_eof = true;
            } else {
                break;  // 暂无数据：readLine 继续排队
            }
            pp = waiting.front();
            waiting.pop_front();
        }
        if (!error.empty()) {
            RejectOnWorker(pp, PlainError(ctx, "spawn: " + error));
        } else if (at_eof) {
            ResolveOnWorker(pp, JS_NULL);
        } else {
            ResolveOnWorker(pp, JS_NewStringLen(ctx, line.data(), line.size()));
        }
        // resolve 期间用户代码/GC 可能已回收句柄（finalizer 释放 ctx 引用）。
        if (!ctx_alive) return;
    }
}

void SpawnState::ExitTask(int code) {
    if (!ctx_alive || exit_resolved) return;
    exit_resolved = true;
    child->CloseStdin();  // 进程已退出：后续 write 立即报错（而非撞 EPIPE）
    if (PendingPromise *pp = std::exchange(exited_pp, nullptr)) {
        ResolveOnWorker(pp, JS_NewInt32(ctx, code));
    }
    if (keepalive) {
        keepalive = false;
        worker->StreamEnd();
    }
}

void SpawnState::Shutdown() {
    stopping.store(true, std::memory_order_relaxed);
    ctx_alive = false;  // 排队中的投递任务此后只释放引用，不触碰 ctx
    if (child) child->Kill();
    if (reader.joinable()) reader.join();   // Kill 解除 poll/waitpid 等待，秒级返回
    if (child) (void)child->WaitForExit();  // 读线程提前退出时也立即 reap（无僵尸）
    for (PendingPromise *pp : waiting) {
        JS_FreeValue(ctx, pp->resolve);
        JS_FreeValue(ctx, pp->reject);
        session->DecPending();
        boundary::ffi::destroyCallbackState(pp);
    }
    waiting.clear();
    if (PendingPromise *pp = std::exchange(exited_pp, nullptr)) {
        JS_FreeValue(ctx, pp->resolve);
        JS_FreeValue(ctx, pp->reject);
        session->DecPending();
        boundary::ffi::destroyCallbackState(pp);
    }
    if (child) child->CloseStdin();
    if (keepalive) {
        keepalive = false;
        worker->StreamEnd();
    }
}

// 行批量入队（reader 线程）：纯 std::string 跨线程，绝无 JSValue。
void PushLines(const std::shared_ptr<SpawnState> &s, std::vector<std::string> lines) {
    if (lines.empty()) return;
    {
        std::scoped_lock lk(s->q_mu);
        for (std::string &line : lines) s->q.push_back(std::move(line));
    }
    s->worker->post([s] { s->Pump(); });
}

// 读线程：poll stdout（带超时以独立探测子进程退出）→ 切行 → 有界入队 → 投递 Wake。
// 子进程退出与 stdout EOF 解耦：孙进程可继承写端，exited 不应等 EOF。
void SpawnReaderMain(std::shared_ptr<SpawnState> s) {
    std::array<char, kReadChunkBytes> buf{};
    std::string partial;
    std::vector<std::string> batch;
    bool exit_posted = false;
    std::string read_error;

    const auto probe_exit = [&] {
        if (exit_posted) return;
        if (const std::optional<int> code = s->child->TryReap()) {
            exit_posted = true;
            const int value = *code;
            s->worker->post([s, value] { s->ExitTask(value); });
        }
    };

    while (!s->stopping.load(std::memory_order_relaxed)) {
        {
            bool full = false;
            {
                std::scoped_lock lk(s->q_mu);
                full = s->q.size() >= kMaxQueuedLines;
            }
            if (full) {  // 背压：暂停读管道；子进程写端自然阻塞
                probe_exit();
                std::this_thread::sleep_for(std::chrono::milliseconds(kQueueFullPollMs));
                continue;
            }
        }
        auto ready = s->child->WaitReadable(std::chrono::milliseconds(kIdlePollMs));
        if (!ready) {
            read_error = std::move(ready.error());
            break;
        }
        if (!*ready) {
            probe_exit();  // 等不到数据：子进程可能已退出而写端被孙进程持有
            continue;
        }
        auto got = s->child->Read(buf);
        if (!got) {
            read_error = std::move(got.error());
            break;
        }
        if (*got == 0) break;  // EOF
        const std::string_view chunk(buf.data(), *got);
        std::size_t start = 0;
        for (;;) {
            const std::size_t nl = chunk.find('\n', start);
            if (nl == std::string_view::npos) {
                partial.append(chunk.substr(start));
                break;
            }
            partial.append(chunk.substr(start, nl - start));
            batch.push_back(std::move(partial));
            partial.clear();
            start = nl + 1;
        }
        if (!batch.empty()) {
            PushLines(s, std::move(batch));
            batch.clear();
        }
        probe_exit();
    }

    if (s->stopping.load(std::memory_order_relaxed)) return;  // finalizer 接管 kill/join

    // EOF/读错误：末尾无换行的残行仍是一行；先交付数据与流终态（readLine → null 或
    // 错误），再阻塞 reap 落定 exited（EOF 与进程退出是两件事）。
    if (!partial.empty()) batch.push_back(std::move(partial));
    if (!batch.empty()) PushLines(s, std::move(batch));
    {
        std::scoped_lock lk(s->q_mu);
        s->q_eof = true;
        s->q_read_error = read_error;
    }
    s->worker->post([s] { s->Pump(); });

    if (!exit_posted) {
        probe_exit();
        if (!exit_posted) {
            const int code = s->child->WaitForExit();  // finalizer Kill 后即刻返回
            exit_posted = true;
            s->worker->post([s, code] { s->ExitTask(code); });
        }
    }
}

SpawnState *SpawnHolder(JSContext *ctx, JSValueConst value) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::Spawn);
    return boundary::quickjs::borrowShared<SpawnState>(value, id);
}

JSValue SpawnWrite(JSContext *ctx, JSValueConst this_val, int argc, JSValueConst *argv) {
    auto *holder = SpawnHolder(ctx, this_val);
    if (!holder) return JS_ThrowTypeError(ctx, "write: not a ProcessHandle");
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "write(line) requires a string");
    SpawnState &s = *holder;
    if (!s.ctx_alive) return JS_Throw(ctx, PlainError(ctx, "spawn: process handle released"));
    size_t len = 0;
    const char *text = JS_ToCStringLen(ctx, &len, argv[0]);
    if (!text) return JS_EXCEPTION;
    std::string line(text, len);
    JS_FreeCString(ctx, text);
    if (auto written = s.child->WriteLine(line); !written) {
        return JS_Throw(ctx, PlainError(ctx, written.error()));
    }
    return JS_UNDEFINED;
}

JSValue SpawnReadLine(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    auto *holder = SpawnHolder(ctx, this_val);
    if (!holder) return JS_ThrowTypeError(ctx, "readLine: not a ProcessHandle");
    SpawnState &s = *holder;
    if (!s.ctx_alive) return JS_Throw(ctx, PlainError(ctx, "spawn: process handle released"));

    std::string line;
    std::string error;
    bool got_line = false;
    bool at_eof = false;
    {
        std::scoped_lock lk(s.q_mu);
        if (!s.q.empty()) {
            line = std::move(s.q.front());
            s.q.pop_front();
            got_line = true;
        } else if (!s.q_read_error.empty()) {
            error = s.q_read_error;
        } else if (s.q_eof) {
            at_eof = true;
        }
    }
    if (got_line) return ResolvedPromise(ctx, JS_NewStringLen(ctx, line.data(), line.size()));
    if (!error.empty()) return JS_Throw(ctx, PlainError(ctx, "spawn: " + error));
    if (at_eof) return ResolvedPromise(ctx, JS_NULL);

    // 无已到达的行：排队（多个并发 readLine 按 FIFO 交付）。
    JSValue funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, funcs);
    if (JS_IsException(promise)) return promise;
    auto *pp = boundary::ffi::createCallbackState<PendingPromise>();
    pp->ctx = ctx;
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = s.session;
    s.session->IncPending();
    s.waiting.push_back(pp);
    return promise;
}

JSValue SpawnKill(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    auto *holder = SpawnHolder(ctx, this_val);
    if (!holder) return JS_ThrowTypeError(ctx, "kill: not a ProcessHandle");
    holder->child->Kill();  // 幂等；整组 SIGKILL，退出经 exited 落定
    return JS_UNDEFINED;
}

void SpawnFinalizer(JSRuntime *rt, JSValueConst val) {
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::Spawn);
    auto state = boundary::quickjs::takeShared<SpawnState>(val, id);
    if (state) state->Shutdown();
}

JSValue ProcSpawn(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "spawn(command, options?) requires a command string");
    process::SpawnOptions opts;
    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        if (!JS_IsObject(argv[1])) return JS_ThrowTypeError(ctx, "spawn: options must be {cwd?}");
        JSValue cwd = JS_GetPropertyStr(ctx, argv[1], "cwd");
        if (JS_IsString(cwd)) {
            size_t len = 0;
            const char *text = JS_ToCStringLen(ctx, &len, cwd);
            if (!text) {
                JS_FreeValue(ctx, cwd);
                return JS_EXCEPTION;
            }
            opts.cwd.assign(text, len);
            JS_FreeCString(ctx, text);
        } else if (!JS_IsUndefined(cwd) && !JS_IsNull(cwd)) {
            JS_FreeValue(ctx, cwd);
            return JS_ThrowTypeError(ctx, "spawn: options.cwd must be a string");
        }
        JS_FreeValue(ctx, cwd);
    }
    size_t clen = 0;
    const char *command_text = JS_ToCStringLen(ctx, &clen, argv[0]);
    if (!command_text) return JS_EXCEPTION;
    std::string command(command_text, clen);
    JS_FreeCString(ctx, command_text);

    auto world = kExecutionWorld.Resolve();
    if (!world) return JS_Throw(ctx, PlainError(ctx, "process.spawn: no execution world provider"));
    auto spawned = world->Spawn(command, opts);
    if (!spawned) return JS_Throw(ctx, PlainError(ctx, spawned.error()));

    Session *sess = boundary::quickjs::contextOpaque<Session>(ctx);
    auto state = std::make_shared<SpawnState>();
    state->worker = sess->worker;
    state->session = sess;
    state->ctx = ctx;
    state->child = std::move(*spawned);
    JsValue handle(
        ctx, JS_NewObjectClass(ctx, RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::Spawn)));
    if (JS_IsException(handle.get())) return handle.release();  // state 析构 Kill+reap

    // exited Promise 同时是 handle 存活期的会话 pending 计数：drain 不会在子进程
    // 仍存活时销毁会话（与 setTimeout/net.sse 的在途资源同语义）。
    JSValue funcs[2];
    JSValue exited = JS_NewPromiseCapability(ctx, funcs);
    if (JS_IsException(exited)) return exited;
    auto *pp = boundary::ffi::createCallbackState<PendingPromise>();
    pp->ctx = ctx;
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = sess;
    sess->IncPending();
    state->exited_pp = pp;

    // pid/exited 只读（无 JS_PROP_WRITABLE）：严格模式下赋值抛 TypeError。
    JS_DefinePropertyValueStr(ctx, handle.get(), "pid", JS_NewInt32(ctx, state->child->pid()),
                              JS_PROP_ENUMERABLE | JS_PROP_CONFIGURABLE);
    JS_SetPropertyStr(ctx, handle.get(), "write", JS_NewCFunction(ctx, SpawnWrite, "write", 1));
    JS_SetPropertyStr(ctx, handle.get(), "readLine",
                      JS_NewCFunction(ctx, SpawnReadLine, "readLine", 0));
    JS_SetPropertyStr(ctx, handle.get(), "kill", JS_NewCFunction(ctx, SpawnKill, "kill", 0));
    JS_DefinePropertyValueStr(ctx, handle.get(), "exited", exited,
                              JS_PROP_ENUMERABLE | JS_PROP_CONFIGURABLE);

    state->worker->StreamBegin();  // 撑住事件循环直到进程退出/句柄回收
    auto readerStarted =
        boundary::startThread([state](std::stop_token) { SpawnReaderMain(state); });
    if (!readerStarted) {
        state->Shutdown();  // 起线程失败：kill+reap、释放 promise 引用、StreamEnd
        return JS_Throw(ctx, PlainError(ctx, "spawn: cannot start reader thread"));
    }
    state->reader = std::move(*readerStarted);
    boundary::quickjs::attachShared<SpawnState>(handle.get(),
                                                state);  // 所有权移交 JS 对象（finalizer 释放）
    return handle.release();
}

// options 形状：字符串 = cwd 简写（位置参数）；对象 = {cwd?, timeoutMs?, writableRoots?, signal?}。
// writableRoots（M8-b Sandbox）：字符串数组 → 子进程写围栏 roots（空表 = 全盘禁写）；
// 缺省 = Full Access 不约束。返回 false 表示 JS 异常已挂起（调用方返回 JS_EXCEPTION）。
bool ParseWritableRoots(JSContext *ctx, JSValueConst options, process::ExecOptions *opts) {
    JSValue roots = JS_GetPropertyStr(ctx, options, "writableRoots");
    if (JS_IsUndefined(roots)) {
        JS_FreeValue(ctx, roots);
        return true;  // 缺省 = Full Access
    }
    if (!JS_IsArray(roots)) {
        // 显式给了非数组 → 参数错误（绝不静默退化为不约束）。
        JS_FreeValue(ctx, roots);
        JS_ThrowTypeError(ctx, "exec: writableRoots must be an array of strings");
        return false;
    }
    JSValue len_value = JS_GetPropertyStr(ctx, roots, "length");
    uint32_t length = 0;
    if (JS_ToUint32(ctx, &length, len_value) < 0) {
        JS_FreeValue(ctx, len_value);
        JS_FreeValue(ctx, roots);
        return false;
    }
    JS_FreeValue(ctx, len_value);
    std::vector<std::string> list;
    bool ok = true;
    for (uint32_t i = 0; i < length && ok; ++i) {
        JSValue item = JS_GetPropertyUint32(ctx, roots, i);
        if (!JS_IsString(item)) {
            JS_FreeValue(ctx, item);
            JS_ThrowTypeError(ctx, "exec: writableRoots must be an array of strings");
            ok = false;
            break;
        }
        size_t n = 0;
        const char *s = JS_ToCStringLen(ctx, &n, item);
        JS_FreeValue(ctx, item);
        if (!s) {
            ok = false;  // 转换异常已挂起
            break;
        }
        list.emplace_back(s, n);
        JS_FreeCString(ctx, s);
    }
    JS_FreeValue(ctx, roots);
    if (ok) opts->writable_roots = std::move(list);
    return ok;
}

// options.signal（M13-a）：AbortSignal → 共享 AbortState（跨线程取消标志）；缺省/空 =
// 不可取消。显式给了非 AbortSignal → TypeError（绝不静默退化为不可取消）。
bool ParseSignal(JSContext *ctx, JSValueConst options, process::ExecOptions *opts) {
    JSValue signal = JS_GetPropertyStr(ctx, options, "signal");
    if (JS_IsUndefined(signal) || JS_IsNull(signal)) {
        JS_FreeValue(ctx, signal);
        return true;
    }
    AbortStatePtr state = AbortStateOf(ctx, signal);
    JS_FreeValue(ctx, signal);
    if (!state) {
        JS_ThrowTypeError(ctx, "exec: options.signal must be an AbortSignal");
        return false;
    }
    opts->abort_flag = std::move(state);
    return true;
}

JSValue ProcExec(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1 || !JS_IsString(argv[0]))
        return JS_ThrowTypeError(ctx, "exec(command, options?) requires a command string");
    Session *sess = boundary::quickjs::contextOpaque<Session>(ctx);
    auto job = std::make_shared<ExecJob>();
    job->worker = sess->worker;
    job->session = sess;
    job->ctx = ctx;
    size_t clen = 0;
    const char *c = JS_ToCStringLen(ctx, &clen, argv[0]);
    if (!c) return JS_EXCEPTION;  // 转换抛出的异常透传
    job->command.assign(c, clen);
    JS_FreeCString(ctx, c);

    if (argc > 1 && !JS_IsUndefined(argv[1]) && !JS_IsNull(argv[1])) {
        if (JS_IsString(argv[1])) {
            size_t wlen = 0;
            const char *w = JS_ToCStringLen(ctx, &wlen, argv[1]);
            if (!w) return JS_EXCEPTION;
            job->opts.cwd.assign(w, wlen);
            JS_FreeCString(ctx, w);
        } else if (JS_IsObject(argv[1])) {
            JSValue cwd = JS_GetPropertyStr(ctx, argv[1], "cwd");
            if (JS_IsString(cwd)) {
                size_t wlen = 0;
                const char *w = JS_ToCStringLen(ctx, &wlen, cwd);
                if (!w) {
                    JS_FreeValue(ctx, cwd);
                    return JS_EXCEPTION;
                }
                job->opts.cwd.assign(w, wlen);
                JS_FreeCString(ctx, w);
            }
            JS_FreeValue(ctx, cwd);
            JSValue t = JS_GetPropertyStr(ctx, argv[1], "timeoutMs");
            if (!JS_IsUndefined(t) && !JS_IsNull(t)) {
                double ms = 0;
                if (JS_ToFloat64(ctx, &ms, t) < 0) {
                    JS_FreeValue(ctx, t);
                    return JS_EXCEPTION;
                }
                // 正数且在一天以内（上界挡手误 / NaN/Infinity）
                if (!(ms > 0) || ms > 24.0 * 60 * 60 * 1000) {
                    JS_FreeValue(ctx, t);
                    return JS_ThrowTypeError(ctx, "exec: timeoutMs must be a positive number");
                }
                job->opts.timeout = std::chrono::milliseconds(static_cast<int64_t>(ms));
            }
            JS_FreeValue(ctx, t);
            if (!ParseWritableRoots(ctx, argv[1], &job->opts)) return JS_EXCEPTION;
            if (!ParseSignal(ctx, argv[1], &job->opts)) return JS_EXCEPTION;
        } else {
            return JS_ThrowTypeError(ctx,
                                     "exec: options must be a cwd string or {cwd?, timeoutMs?, "
                                     "writableRoots?, signal?}");
        }
    }

    // Consumer 解析点（loop 线程）：provider 与 command/options 一同交给后台 job，
    // 在途 exec 不因运行期 provider 替换而换世界。
    job->world = kExecutionWorld.Resolve();
    if (!job->world)
        return JS_Throw(ctx, PlainError(ctx, "process.exec: no execution world provider"));

    return BridgeAsync(ctx, [job](PendingPromise *pp) {
        job->pp = pp;
        job->worker->StreamBegin();  // 撑住事件循环直到 exec 落定（std::thread 非 uv 句柄）
        auto started = boundary::startThread([job] { job->Run(); });
        if (started)
            job->thread = std::move(*started);
        else
            job->Fail("cannot start worker thread");  // 起线程失败也要收尾
    });
}

// 平台写围栏可用性（诊断/自测用；不可用时带 writableRoots 的 exec 会 reject）。
JSValue ProcSandboxAvailable(JSContext *ctx, JSValueConst, int, JSValueConst *) {
    return JS_NewBool(ctx, process::SandboxConfinementAvailable());
}

int ProcessInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "exec", JS_NewCFunction(ctx, ProcExec, "exec", 2));
    JS_SetModuleExport(ctx, m, "spawn", JS_NewCFunction(ctx, ProcSpawn, "spawn", 2));
    JS_SetModuleExport(ctx, m, "sandboxAvailable",
                       JS_NewCFunction(ctx, ProcSandboxAvailable, "sandboxAvailable", 0));
    return 0;
}

}  // namespace

void RegisterSpawnClass(JSRuntime *rt) {
    JSClassDef def{};
    def.class_name = "ProcessHandle";
    def.finalizer = SpawnFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::Spawn, &def);
}

JSModuleDef *LoadProcessModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, ProcessInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "exec");
    JS_AddModuleExport(ctx, m, "spawn");
    JS_AddModuleExport(ctx, m, "sandboxAvailable");
    return m;
}

}  // namespace harness
