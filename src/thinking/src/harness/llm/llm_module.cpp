// engine:llm 能力（MVP：Anthropic Messages；M5-b 起按 wire 选 OpenAI 两种方言）。
// architecture.md §15.7 / §18 B1/B3。
// 传输：后台 std::thread 跑 libcurl（阻塞 I/O 卸载），经 per-worker MPSC + uv_async 唤醒回 loop；
// 消费驱动背压（raw/event 双有界队列）；cancel 经原子标志 + curl 进度回调秒级断 TCP。
// JS 侧：llm.chat(req) → AsyncIterator<StreamEvent>，for await 消费；break/return 触发 cancel。
// wire（req.wire，缺省 anthropic-messages）：anthropic-messages | openai-completions |
// openai-responses —— 只换 SSE → StreamEvent 适配器；传输/背压/取消/生命周期完全共用。
// 生命周期：shared_ptr<LlmStream>，投递任务与后台线程各持引用，finalizer 取消并 join，杜绝悬垂。
#include "harness/harness.h"
#include "harness/llm/anthropic.h"
#include "harness/llm/openai.h"
#include "harness/llm/sse_parser.h"
#include "harness/llm/stream_event.h"

#include <curl/curl.h>

#include <algorithm>
#include <condition_variable>
#include <deque>
#include <memory>
#include <mutex>
#include <thread>
#include <variant>

namespace harness {

namespace {

JSClassID g_stream_class = 0;

// wire → 适配器（三方言同形接口：OnFrame(SseFrame, vector<StreamEvent>&)）。
using WireAdapter = std::variant<llm::AnthropicAdapter, llm::OpenAIChatAdapter, llm::OpenAIResponsesAdapter>;

struct LlmStream : std::enable_shared_from_this<LlmStream> {
    Worker* worker = nullptr;
    Session* session = nullptr;
    JSContext* ctx = nullptr;
    std::string url, body;
    std::vector<std::string> headers;

    std::thread thread;
    std::atomic<bool> cancelled{false};
    std::atomic<bool> finished{false};
    bool flushed = false;
    bool ended = false;
    std::string error;
    std::string raw_body;  // 响应体片段（诊断非 2xx / 非 SSE 响应）
    long http_code = 0;

    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::string> raw;                 // 后台 → loop（有界）
    static constexpr size_t kMaxRaw = 64;
    std::deque<llm::StreamEvent> events;         // loop 内（有界）
    static constexpr size_t kMaxEvents = 256;
    llm::SseParser parser;
    WireAdapter adapter;  // 默认 AnthropicAdapter（variant 首分支）
    PendingPromise* pending_next = nullptr;

    // observability（M8-a）：llm.chat span 随流生命周期结束（loop 线程）；error 只计一次。
    std::string span_id;
    bool span_ended = false;
    bool error_counted = false;
    void EndSpanOnce();

    void PullAndDeliver();
    void Cancel();
    void MaybeEnd() {
        if (!ended && finished.load() && flushed && events.empty() && !pending_next) {
            ended = true;
            EndSpanOnce();
            worker->StreamEnd();
        }
    }
};

void LlmStream::EndSpanOnce() {
    if (span_ended) return;
    span_ended = true;
    obs::Attributes attrs;
    if (cancelled.load()) attrs["llm.cancelled"] = "true";
    if (!error.empty()) attrs["llm.error"] = error.substr(0, 512);
    session->tracer.end_span(span_id, std::move(attrs), error.empty() ? "ok" : "error");
}

JSValue EventToJS(JSContext* ctx, const llm::StreamEvent& e) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "type", JS_NewString(ctx, llm::StreamEventTypeName(e.type)));
    if (e.contentIndex >= 0) JS_SetPropertyStr(ctx, o, "contentIndex", JS_NewInt32(ctx, e.contentIndex));
    // text 恒为字符串（空 delta 也给 ""），避免 JS 侧 += undefined 污染累积
    JS_SetPropertyStr(ctx, o, "text", JS_NewString(ctx, e.text.c_str()));
    if (!e.toolCallId.empty()) JS_SetPropertyStr(ctx, o, "toolCallId", JS_NewString(ctx, e.toolCallId.c_str()));
    if (!e.toolName.empty()) JS_SetPropertyStr(ctx, o, "toolName", JS_NewString(ctx, e.toolName.c_str()));
    if (!e.stopReason.empty()) JS_SetPropertyStr(ctx, o, "stopReason", JS_NewString(ctx, e.stopReason.c_str()));
    if (!e.error.empty()) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, e.error.c_str()));
    if (e.inputTokens) JS_SetPropertyStr(ctx, o, "inputTokens", JS_NewInt64(ctx, e.inputTokens));
    if (e.outputTokens) JS_SetPropertyStr(ctx, o, "outputTokens", JS_NewInt64(ctx, e.outputTokens));
    if (e.cacheReadTokens) JS_SetPropertyStr(ctx, o, "cacheReadTokens", JS_NewInt64(ctx, e.cacheReadTokens));
    if (e.cacheWriteTokens) JS_SetPropertyStr(ctx, o, "cacheWriteTokens", JS_NewInt64(ctx, e.cacheWriteTokens));
    if (e.cacheWrite1hTokens)
        JS_SetPropertyStr(ctx, o, "cacheWrite1hTokens", JS_NewInt64(ctx, e.cacheWrite1hTokens));
    if (!e.raw.empty()) JS_SetPropertyStr(ctx, o, "raw", JS_NewString(ctx, e.raw.c_str()));
    return o;
}

JSValue IterResult(JSContext* ctx, JSValue value, bool done) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "value", value);
    JS_SetPropertyStr(ctx, o, "done", JS_NewBool(ctx, done));
    return o;
}

JSValue ResolvedPromise(JSContext* ctx, JSValue value) {
    JSValue funcs[2];
    JSValue p = JS_NewPromiseCapability(ctx, funcs);
    JSValue r = JS_Call(ctx, funcs[0], JS_UNDEFINED, 1, &value);
    JS_FreeValue(ctx, r);
    JS_FreeValue(ctx, funcs[0]);
    JS_FreeValue(ctx, funcs[1]);
    JS_FreeValue(ctx, value);
    return p;
}

// ---- loop 线程：拉取 raw → 解析 → 事件 → 投递给 JS ----
void LlmStream::PullAndDeliver() {
    std::deque<std::string> chunks;
    {
        std::lock_guard<std::mutex> lk(mu);
        while (!raw.empty() && events.size() < kMaxEvents) {
            chunks.push_back(std::move(raw.front()));
            raw.pop_front();
        }
        cv.notify_all();  // 解除生产者背压
    }
    auto absorb = [this](std::vector<llm::SseFrame>& frames) {
        std::vector<llm::StreamEvent> evs;
        std::visit(
            [&frames, &evs](auto& a) {
                for (auto& f : frames) a.OnFrame(f, evs);
            },
            adapter);
        for (auto& e : evs) events.push_back(std::move(e));
    };
    for (auto& c : chunks) {
        std::vector<llm::SseFrame> frames;
        parser.Feed(c, frames);
        absorb(frames);
    }
    if (finished.load() && raw.empty() && !flushed) {
        std::vector<llm::SseFrame> frames;
        parser.Flush(frames);
        absorb(frames);
        if (!error.empty()) {
            if (!error_counted) {
                error_counted = true;
                obs::Metrics::Instance().inc("llm.errors_total");
            }
            llm::StreamEvent e;
            e.type = llm::StreamEventType::Error;
            e.error = error;
            events.push_back(std::move(e));
        }
        flushed = true;
    }
    if (pending_next) {
        if (!events.empty()) {
            llm::StreamEvent e = std::move(events.front());
            events.pop_front();
            PendingPromise* pp = pending_next;
            pending_next = nullptr;
            ResolveOnWorker(pp, IterResult(ctx, EventToJS(ctx, e), false));
        } else if (flushed) {
            PendingPromise* pp = pending_next;
            pending_next = nullptr;
            ResolveOnWorker(pp, IterResult(ctx, JS_UNDEFINED, true));
        }
    }
    MaybeEnd();
}

void LlmStream::Cancel() {
    cancelled.store(true);
    cv.notify_all();
    if (pending_next) {
        PendingPromise* pp = pending_next;
        pending_next = nullptr;
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "aborted"));
        RejectOnWorker(pp, err);
    }
    MaybeEnd();
}

// ---- 后台线程：libcurl 阻塞传输 ----
size_t WriteCb(char* ptr, size_t size, size_t nmemb, void* ud) {
    auto* s = static_cast<LlmStream*>(ud);
    size_t n = size * nmemb;
    std::unique_lock<std::mutex> lk(s->mu);
    // 背压事件（llm.stream_backpressure_events）：生产者在满队列上阻塞即记一次。
    if (s->raw.size() >= LlmStream::kMaxRaw && !s->cancelled.load())
        obs::Metrics::Instance().inc("llm.stream_backpressure_events");
    s->cv.wait(lk, [s] { return s->raw.size() < LlmStream::kMaxRaw || s->cancelled.load(); });
    if (s->cancelled.load()) return 0;  // 中止
    s->raw.emplace_back(ptr, n);
    if (s->raw_body.size() < 4096)
        s->raw_body.append(ptr, std::min(n, static_cast<size_t>(4096) - s->raw_body.size()));
    lk.unlock();
    auto sp = s->shared_from_this();  // 投递任务持引用，杜绝悬垂
    s->worker->post([sp] { sp->PullAndDeliver(); });
    return n;
}

int ProgressCb(void* ud, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
    auto* s = static_cast<LlmStream*>(ud);
    return s->cancelled.load() ? 1 : 0;
}

void CurlRun(std::shared_ptr<LlmStream> s) {
    CURL* curl = curl_easy_init();
    if (!curl) {
        s->error = "curl_easy_init failed";
        s->finished.store(true);
        s->worker->post([s] { s->PullAndDeliver(); });
        return;
    }
    curl_slist* hdrs = nullptr;
    for (auto& h : s->headers) hdrs = curl_slist_append(hdrs, h.c_str());
    curl_easy_setopt(curl, CURLOPT_URL, s->url.c_str());
    curl_easy_setopt(curl, CURLOPT_POST, 1L);
    curl_easy_setopt(curl, CURLOPT_POSTFIELDS, s->body.c_str());
    curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, static_cast<long>(s->body.size()));
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, WriteCb);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, s.get());
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, ProgressCb);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, s.get());
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(curl, CURLOPT_TIMEOUT, 300L);
    CURLcode res = curl_easy_perform(curl);
    curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &s->http_code);
    curl_slist_free_all(hdrs);
    curl_easy_cleanup(curl);
    if (s->http_code >= 400) {
        s->error = "HTTP " + std::to_string(s->http_code) + ": " + s->raw_body.substr(0, 512);
    } else if (res != CURLE_OK && !s->cancelled.load()) {
        s->error = curl_easy_strerror(res);
    }
    s->finished.store(true);
    s->worker->post([s] { s->PullAndDeliver(); });
}

// ---- JS 绑定 ----
LlmStream* StreamOf(JSValueConst v) {
    auto* sp = static_cast<std::shared_ptr<LlmStream>*>(JS_GetOpaque(v, g_stream_class));
    return sp ? sp->get() : nullptr;
}

JSValue LlmNext(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    LlmStream* s = StreamOf(this_val);
    if (!s) return JS_ThrowTypeError(ctx, "stream released");
    if (!s->events.empty()) {
        llm::StreamEvent e = std::move(s->events.front());
        s->events.pop_front();
        JSValue result = IterResult(ctx, EventToJS(ctx, e), false);
        s->PullAndDeliver();  // 消费后补充（背压释放）
        return ResolvedPromise(ctx, result);
    }
    if (s->flushed) return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
    JSValue funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, funcs);
    auto* pp = new PendingPromise();
    pp->ctx = ctx;
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = s->session;
    s->session->IncPending();
    s->pending_next = pp;
    return promise;
}

JSValue LlmCancel(JSContext*, JSValueConst this_val, int, JSValueConst*) {
    LlmStream* s = StreamOf(this_val);
    if (s) s->Cancel();
    return JS_UNDEFINED;
}

JSValue LlmReturn(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    LlmStream* s = StreamOf(this_val);
    if (s) s->Cancel();  // for await break → 取消
    return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
}

JSValue LlmIter(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    return JS_DupValue(ctx, this_val);
}

void StreamFinalizer(JSRuntime*, JSValueConst val) {
    auto* sp = static_cast<std::shared_ptr<LlmStream>*>(JS_GetOpaque(val, g_stream_class));
    if (!sp) return;
    LlmStream* s = sp->get();
    s->cancelled.store(true);
    s->cv.notify_all();
    if (s->thread.joinable()) s->thread.join();  // 等后台退出（已取消，秒级）
    if (s->pending_next) {
        JS_FreeValue(s->ctx, s->pending_next->resolve);
        JS_FreeValue(s->ctx, s->pending_next->reject);
        s->session->DecPending();
        delete s->pending_next;
        s->pending_next = nullptr;
    }
    if (!s->ended) {
        s->ended = true;
        s->worker->StreamEnd();
    }
    s->EndSpanOnce();  // 流对象销毁（含未消费完的 cancel/GC）也收尾 llm.chat span
    delete sp;  // 释放引用；投递任务仍持有的引用保证任务安全跑完
}

JSValue LlmChat(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "llm.chat(req) requires req");
    Session* sess = static_cast<Session*>(JS_GetContextOpaque(ctx));
    auto s = std::make_shared<LlmStream>();
    s->worker = sess->worker;
    s->session = sess;
    s->ctx = ctx;
    s->url = Stringify(ctx, JS_GetPropertyStr(ctx, argv[0], "url"));
    JSValue bodyVal = JS_GetPropertyStr(ctx, argv[0], "body");
    s->body = Stringify(ctx, bodyVal);
    JS_FreeValue(ctx, bodyVal);
    // wire 选择 SSE 方言适配器：缺省 anthropic-messages（既有行为逐位不变）。
    // 注意显式判 undefined/null：Stringify 对非字符串走 JSON.stringify，缺省会得到 "null"。
    JSValue wireVal = JS_GetPropertyStr(ctx, argv[0], "wire");
    std::string wire;
    if (!JS_IsUndefined(wireVal) && !JS_IsNull(wireVal)) wire = Stringify(ctx, wireVal);
    JS_FreeValue(ctx, wireVal);
    if (wire.empty() || wire == "anthropic-messages") {
        s->adapter = llm::AnthropicAdapter{};
    } else if (wire == "openai-completions") {
        s->adapter = llm::OpenAIChatAdapter{};
    } else if (wire == "openai-responses") {
        s->adapter = llm::OpenAIResponsesAdapter{};
    } else {
        return JS_ThrowTypeError(ctx, "unknown wire: %s", wire.c_str());
    }
    // headers 以数组传入（["x-api-key: ...", ...]），稳健有序
    JSValue harr = JS_GetPropertyStr(ctx, argv[0], "headerList");
    if (JS_IsObject(harr)) {
        JSValue lenv = JS_GetPropertyStr(ctx, harr, "length");
        int len = 0;
        JS_ToInt32(ctx, &len, lenv);
        JS_FreeValue(ctx, lenv);
        for (int i = 0; i < len; i++) {
            JSValue item = JS_GetPropertyUint32(ctx, harr, i);
            s->headers.push_back(Stringify(ctx, item));
            JS_FreeValue(ctx, item);
        }
    }
    JS_FreeValue(ctx, harr);

    // 自动 span（§9.1）：llm.chat 覆盖整段流（transport + SSE 消费 + 工具调用事件）；
    // 父 span 取当前活动 span（agent turn / tool.execute），否则挂会话根。
    s->span_id = sess->tracer.start_span("llm.chat", {
        {"llm.url", s->url},
        {"llm.wire", wire.empty() ? "anthropic-messages" : wire},
    });
    obs::Metrics::Instance().inc("llm.requests_total");

    JSValue obj = JS_NewObjectClass(ctx, g_stream_class);
    JS_SetOpaque(obj, new std::shared_ptr<LlmStream>(s));
    JS_SetPropertyStr(ctx, obj, "next", JS_NewCFunction(ctx, LlmNext, "next", 0));
    JS_SetPropertyStr(ctx, obj, "cancel", JS_NewCFunction(ctx, LlmCancel, "cancel", 0));
    JS_SetPropertyStr(ctx, obj, "return", JS_NewCFunction(ctx, LlmReturn, "return", 0));
    JSValue sym = JS_GetGlobalObject(ctx);
    JSValue Symbol = JS_GetPropertyStr(ctx, sym, "Symbol");
    JSValue asyncIter = JS_GetPropertyStr(ctx, Symbol, "asyncIterator");
    JS_SetProperty(ctx, obj, JS_ValueToAtom(ctx, asyncIter), JS_NewCFunction(ctx, LlmIter, "[Symbol.asyncIterator]", 0));
    JS_FreeValue(ctx, asyncIter);
    JS_FreeValue(ctx, Symbol);
    JS_FreeValue(ctx, sym);

    s->worker->StreamBegin();  // 撑住事件循环直到流结束
    s->thread = std::thread(CurlRun, s);
    return obj;
}

int LlmInit(JSContext* ctx, JSModuleDef* m) {
    JS_SetModuleExport(ctx, m, "chat", JS_NewCFunction(ctx, LlmChat, "chat", 1));
    return 0;
}

}  // namespace

void RegisterLlmClass(JSRuntime* rt) {
    static std::once_flag curl_once;
    std::call_once(curl_once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });
    // class id 进程全局、class_array per-runtime：id 分配一次，class_def 每个 runtime 都注册
    //（多 Worker 池）。
    static std::once_flag id_once;
    std::call_once(id_once, [&] { JS_NewClassID(rt, &g_stream_class); });
    JSClassDef def{};
    def.class_name = "LlmStream";
    def.finalizer = StreamFinalizer;
    JS_NewClass(rt, g_stream_class, &def);
}

JSModuleDef* LoadLlmModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, LlmInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "chat");
    return m;
}

}  // namespace harness
