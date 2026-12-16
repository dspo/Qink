// engine:llm 能力（MVP：Anthropic Messages；M5-b 起按 wire 选 OpenAI 两种方言）。
// architecture.md §15.7 / §18 B1/B3。
// 传输：后台 std::thread 跑 libcurl multi（阻塞 I/O 卸载），经 per-worker MPSC + uv_async
// 唤醒回 loop；消费驱动背压（raw 块/字节双上限 + events 帧粒度有界队列），写回调在队列
// 满时阻塞于条件变量（TCP 背压自然传导）；cancel 置原子标志 + curl_multi_wakeup 立即
// 唤醒 poll，进度回调兜底 → 毫秒级断 TCP。超时：connect 30s、低速 300s；无总时长上限，
// 除非请求显式带 timeoutMs。CURLOPT_NOSIGNAL 适配多进程内多线程。
// JS 侧：llm.chat(req) → AsyncIterator<StreamEvent>，for await 消费；break/return 触发
// cancel。wire（req.wire，缺省 anthropic-messages）：anthropic-messages |
// openai-completions | openai-responses —— 只换 SSE → StreamEvent 适配器；传输/背压/
// 取消/生命周期完全共用。
// 生命周期：shared_ptr<LlmStream>，投递任务与后台线程各持引用，finalizer 取消并 join，
// 杜绝悬垂（取消后网络线程被 wakeup 立即打断，join 不再拖事件循环）。
#include "harness/harness.h"
#include "harness/llm/anthropic.h"
#include "harness/llm/openai.h"
#include "harness/llm/sse_parser.h"
#include "harness/llm/stream_event.h"

#include <curl/curl.h>

#include <algorithm>
#include <cctype>
#include <condition_variable>
#include <ctime>
#include <deque>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <thread>
#include <variant>
#include <vector>

namespace harness {

namespace {

// wire → 适配器（三方言同形接口：OnFrame(SseFrame, vector<StreamEvent>&)）。
using WireAdapter = std::variant<llm::AnthropicAdapter, llm::OpenAIChatAdapter, llm::OpenAIResponsesAdapter>;

struct LlmStream : std::enable_shared_from_this<LlmStream> {
    Worker* worker = nullptr;
    Session* session = nullptr;
    JSContext* ctx = nullptr;
    std::string url, body;
    std::vector<std::string> headers;
    long timeout_ms = 0;  // >0 → CURLOPT_TIMEOUT_MS；缺省不限总时长
    bool include_raw = false;  // req.includeRaw：raw 帧透传（debug 诊断，缺省关闭）

    std::thread thread;
    std::atomic<bool> cancelled{false};
    std::atomic<bool> finished{false};
    bool flushed = false;
    bool parser_flushed = false;
    bool ended = false;
    std::string error;
    std::string error_type;  // http | network | stream；adapter 自带 protocol/provider
    int http_status = 0;
    int64_t retry_after_ms = 0;  // 服务端 Retry-After（秒/HTTP-date 换算）
    std::string request_id;      // 服务端 request-id（诊断）
    bool saw_error_event = false;
    std::string raw_body;  // 响应体片段（诊断非 2xx / 非 SSE 响应）
    long http_code = 0;

    // curl multi 句柄：取消方需要线程安全地 curl_multi_wakeup，清理前在 multi_mu 下摘除。
    std::mutex multi_mu;
    CURLM* multi = nullptr;

    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::string> raw;  // 后台 → loop（有界：块数 + 字节数）
    size_t raw_bytes = 0;
    static constexpr size_t kMaxRawChunks = 64;
    static constexpr size_t kMaxRawBytes = 1024 * 1024;
    std::deque<llm::StreamEvent> events;       // loop 内（有界，帧粒度）
    std::deque<llm::SseFrame> pending_frames;  // loop 内（消费完当前帧前的暂存）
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
    void WakeCurl();

    [[nodiscard]] bool RawEmpty() {
        std::scoped_lock lk(mu);
        return raw.empty();
    }

    // 是否已见到 wire 终态信号（由各 adapter 判定）；缺省 false 的流在收束时按截断报错。
    [[nodiscard]] bool AdapterTerminalSeen() const {
        return std::visit([](const auto& a) { return a.saw_terminal(); }, adapter);
    }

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
    const bool was_cancelled = cancelled.load();
    if (was_cancelled) attrs["llm.cancelled"] = "true";
    if (!error.empty()) attrs["llm.error"] = error.substr(0, 512);
    session->tracer.end_span(span_id, std::move(attrs),
                             (!error.empty() || was_cancelled) ? "error" : "ok");
}

void LlmStream::WakeCurl() {
    std::scoped_lock lk(multi_mu);
    if (multi != nullptr) curl_multi_wakeup(multi);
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
    if (!e.errorType.empty()) JS_SetPropertyStr(ctx, o, "errorType", JS_NewString(ctx, e.errorType.c_str()));
    if (e.httpStatus) JS_SetPropertyStr(ctx, o, "httpStatus", JS_NewInt32(ctx, e.httpStatus));
    if (e.retryAfterMs) JS_SetPropertyStr(ctx, o, "retryAfterMs", JS_NewInt64(ctx, e.retryAfterMs));
    if (!e.requestId.empty()) JS_SetPropertyStr(ctx, o, "requestId", JS_NewString(ctx, e.requestId.c_str()));
    if (!e.signature.empty()) JS_SetPropertyStr(ctx, o, "signature", JS_NewString(ctx, e.signature.c_str()));
    if (!e.redactedData.empty()) JS_SetPropertyStr(ctx, o, "redactedData", JS_NewString(ctx, e.redactedData.c_str()));
    if (!e.provider.empty()) JS_SetPropertyStr(ctx, o, "provider", JS_NewString(ctx, e.provider.c_str()));
    if (!e.providerData.empty())
        JS_SetPropertyStr(ctx, o, "providerData", JS_NewString(ctx, e.providerData.c_str()));
    if (e.inputTokens) JS_SetPropertyStr(ctx, o, "inputTokens", JS_NewInt64(ctx, e.inputTokens));
    if (e.outputTokens) JS_SetPropertyStr(ctx, o, "outputTokens", JS_NewInt64(ctx, e.outputTokens));
    if (e.reasoningTokens)
        JS_SetPropertyStr(ctx, o, "reasoningTokens", JS_NewInt64(ctx, e.reasoningTokens));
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
// 背压：raw 满时后台写回调阻塞；events 满（帧粒度）时 loop 停止拉取 raw，写回调最终阻塞。
// 单帧可能产出 0..n 个事件（如工具批收尾），故 events 上界按「帧」计，超出量以单帧产出为界。
void LlmStream::PullAndDeliver() {
    if (cancelled.load()) {
        {
            std::scoped_lock lk(mu);
            raw.clear();
            raw_bytes = 0;
        }
        cv.notify_all();
        pending_frames.clear();
        events.clear();
        parser_flushed = true;
        if (finished.load()) flushed = true;
        MaybeEnd();
        return;
    }

    std::vector<llm::SseFrame> parsed;
    while (events.size() < kMaxEvents) {
        if (pending_frames.empty()) {
            std::string chunk;
            {
                std::scoped_lock lk(mu);
                if (!raw.empty()) {
                    chunk = std::move(raw.front());
                    raw.pop_front();
                    raw_bytes -= chunk.size();
                }
            }
            if (!chunk.empty()) {
                cv.notify_all();  // 解除生产者背压
                parsed.clear();
                parser.Feed(chunk, parsed);
                for (auto& f : parsed) pending_frames.push_back(std::move(f));
                continue;  // 本 chunk 可能未凑出完整帧：继续拉下一 chunk
            }
            if (finished.load() && !parser_flushed) {
                parsed.clear();
                parser.Flush(parsed);
                parser_flushed = true;
                for (auto& f : parsed) pending_frames.push_back(std::move(f));
                if (!pending_frames.empty()) continue;
            }
            break;
        }
        llm::SseFrame frame = std::move(pending_frames.front());
        pending_frames.pop_front();
        std::vector<llm::StreamEvent> evs;
        std::visit([&evs, &frame](auto& a) { a.OnFrame(frame, evs); }, adapter);
        for (auto& e : evs) {
            if (e.type == llm::StreamEventType::Error) {
                saw_error_event = true;
                if (e.errorType.empty()) e.errorType = "provider";
                if (e.requestId.empty()) e.requestId = request_id;
                if (e.retryAfterMs == 0) e.retryAfterMs = retry_after_ms;
                if (!error_counted) {
                    error_counted = true;
                    obs::Metrics::Instance().inc("llm.errors_total");
                }
            }
            events.push_back(std::move(e));
        }
    }

    if (!flushed && finished.load() && RawEmpty() && parser_flushed && pending_frames.empty()) {
        flushed = true;
        // 终态校验：干净 EOF / 非 SSE 200 / 代理截断（没有终止事件且未报错）→ 合成可重试错误，
        // 绝不当成 end_turn 静默成功。
        if (error.empty() && !saw_error_event && !cancelled.load() && !AdapterTerminalSeen()) {
            error = "stream ended before terminal event";
            error_type = "stream";
        }
        if (!error.empty()) {
            if (!error_counted) {
                error_counted = true;
                obs::Metrics::Instance().inc("llm.errors_total");
            }
            llm::StreamEvent e;
            e.type = llm::StreamEventType::Error;
            e.error = error;
            e.errorType = error_type.empty() ? "network" : error_type;
            e.httpStatus = http_status;
            e.retryAfterMs = retry_after_ms;
            e.requestId = request_id;
            events.push_back(std::move(e));
        }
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
    {
        std::scoped_lock lk(mu);
        raw.clear();
        raw_bytes = 0;
    }
    cv.notify_all();
    WakeCurl();
    pending_frames.clear();
    events.clear();
    if (pending_next) {
        PendingPromise* pp = pending_next;
        pending_next = nullptr;
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "name", JS_NewString(ctx, "AbortError"));
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "aborted"));
        RejectOnWorker(pp, err);
    }
    if (finished.load()) {
        parser_flushed = true;
        flushed = true;
    }
    MaybeEnd();
}

// ---- 响应头捕获（Retry-After / request-id；仅 curl 线程写，loop 在 finished 后读）----
bool HeaderNameEquals(std::string_view a, std::string_view b) {
    if (a.size() != b.size()) return false;
    for (size_t i = 0; i < a.size(); i++) {
        if (std::tolower(static_cast<unsigned char>(a[i])) !=
            std::tolower(static_cast<unsigned char>(b[i]))) {
            return false;
        }
    }
    return true;
}

void ParseRetryAfter(LlmStream& s, std::string_view value) {
    if (value.empty()) return;
    bool digits = true;
    for (char c : value) {
        if (!std::isdigit(static_cast<unsigned char>(c))) {
            digits = false;
            break;
        }
    }
    int64_t ms = 0;
    if (digits) {
        int64_t secs = 0;
        for (char c : value) {
            if (secs > (std::numeric_limits<int64_t>::max() - 9) / 10) return;
            secs = secs * 10 + (c - '0');
        }
        if (secs > std::numeric_limits<int64_t>::max() / 1000) return;
        ms = secs * 1000;
    } else {
        std::string text(value);
        time_t t = curl_getdate(text.c_str(), nullptr);
        if (t <= 0) return;
        time_t now = std::time(nullptr);
        ms = t > now ? static_cast<int64_t>(t - now) * 1000 : 0;
    }
    s.retry_after_ms = ms;
}

size_t HeaderCb(char* buffer, size_t size, size_t nitems, void* ud) {
    auto* s = static_cast<LlmStream*>(ud);
    const size_t n = size * nitems;
    std::string_view line(buffer, n);
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n')) line.remove_suffix(1);
    const size_t colon = line.find(':');
    if (colon == std::string_view::npos) return n;
    std::string_view name = line.substr(0, colon);
    std::string_view value = line.substr(colon + 1);
    while (!value.empty() && (value.front() == ' ' || value.front() == '\t')) value.remove_prefix(1);
    while (!value.empty() && (value.back() == ' ' || value.back() == '\t')) value.remove_suffix(1);
    if (HeaderNameEquals(name, "retry-after")) {
        ParseRetryAfter(*s, value);
    } else if (s->request_id.empty() &&
               (HeaderNameEquals(name, "request-id") || HeaderNameEquals(name, "x-request-id") ||
                HeaderNameEquals(name, "anthropic-request-id") || HeaderNameEquals(name, "openai-request-id"))) {
        s->request_id = std::string(value);
    }
    return n;
}

// ---- 后台线程：libcurl multi 阻塞传输（curl_multi_wakeup 可即时取消）----
size_t WriteCb(char* ptr, size_t size, size_t nmemb, void* ud) {
    auto* s = static_cast<LlmStream*>(ud);
    size_t n = size * nmemb;
    std::unique_lock<std::mutex> lk(s->mu);
    const bool full = s->raw.size() >= LlmStream::kMaxRawChunks || s->raw_bytes >= LlmStream::kMaxRawBytes;
    // 背压事件（llm.stream_backpressure_events）：生产者在满队列上阻塞即记一次。
    if (full && !s->cancelled.load()) obs::Metrics::Instance().inc("llm.stream_backpressure_events");
    s->cv.wait(lk, [s] {
        return s->cancelled.load() ||
               (s->raw.size() < LlmStream::kMaxRawChunks && s->raw_bytes < LlmStream::kMaxRawBytes);
    });
    if (s->cancelled.load()) return 0;  // 中止
    s->raw.emplace_back(ptr, n);
    s->raw_bytes += n;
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
    CURL* easy = curl_easy_init();
    CURLM* multi = curl_multi_init();
    if (easy == nullptr || multi == nullptr) {
        if (easy != nullptr) curl_easy_cleanup(easy);
        if (multi != nullptr) curl_multi_cleanup(multi);
        s->error = "curl init failed";
        s->error_type = "network";
        s->finished.store(true);
        s->worker->post([s] { s->PullAndDeliver(); });
        return;
    }
    curl_slist* hdrs = nullptr;
    for (auto& h : s->headers) hdrs = curl_slist_append(hdrs, h.c_str());
    curl_easy_setopt(easy, CURLOPT_URL, s->url.c_str());
    curl_easy_setopt(easy, CURLOPT_POST, 1L);
    curl_easy_setopt(easy, CURLOPT_POSTFIELDS, s->body.c_str());
    curl_easy_setopt(easy, CURLOPT_POSTFIELDSIZE, static_cast<long>(s->body.size()));
    curl_easy_setopt(easy, CURLOPT_HTTPHEADER, hdrs);
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, WriteCb);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, s.get());
    curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, HeaderCb);
    curl_easy_setopt(easy, CURLOPT_HEADERDATA, s.get());
    curl_easy_setopt(easy, CURLOPT_XFERINFOFUNCTION, ProgressCb);
    curl_easy_setopt(easy, CURLOPT_XFERINFODATA, s.get());
    curl_easy_setopt(easy, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 1L);
    // 重定向保留 POST（默认 301/302/303 会把 POST 降为 GET，SSE 端点不可接受）。
    curl_easy_setopt(easy, CURLOPT_POSTREDIR, CURL_REDIR_POST_ALL);
    // 多线程进程必须禁止 libcurl 使用 SIGALRM 等信号做超时。
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT, 30L);
    // 空闲判死：连续 300s 无任何字节（ACK/keepalive/ping 会刷新）判超时；无总时长上限，
    // 长思考 turn 不会被 300s 总超时误杀；需要硬上限时由 req.timeoutMs 显式给出。
    curl_easy_setopt(easy, CURLOPT_LOW_SPEED_LIMIT, 1L);
    curl_easy_setopt(easy, CURLOPT_LOW_SPEED_TIME, 300L);
    if (s->timeout_ms > 0) curl_easy_setopt(easy, CURLOPT_TIMEOUT_MS, s->timeout_ms);

    {
        std::scoped_lock lk(s->multi_mu);
        s->multi = multi;
    }
    curl_multi_add_handle(multi, easy);
    CURLcode res = CURLE_OK;
    if (s->cancelled.load()) {
        res = CURLE_ABORTED_BY_CALLBACK;
    } else {
        int still_running = 1;
        while (still_running && !s->cancelled.load()) {
            CURLMcode mc = curl_multi_perform(multi, &still_running);
            if (mc != CURLM_OK) {
                s->error = std::string("curl multi error: ") + curl_multi_strerror(mc);
                s->error_type = "network";
                res = CURLE_FAILED_INIT;
                break;
            }
            int queued = 0;
            while (CURLMsg* msg = curl_multi_info_read(multi, &queued)) {
                if (msg->msg == CURLMSG_DONE) res = msg->data.result;
            }
            if (!still_running || s->cancelled.load()) break;
            // 有 socket 事件或 cancel 的 curl_multi_wakeup 时立即返回；1s 兜底轮询。
            curl_multi_poll(multi, nullptr, 0, 1000, nullptr);
        }
        if (s->cancelled.load()) res = CURLE_ABORTED_BY_CALLBACK;
    }
    curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &s->http_code);
    curl_multi_remove_handle(multi, easy);
    {
        std::scoped_lock lk(s->multi_mu);
        s->multi = nullptr;
    }
    curl_multi_cleanup(multi);
    curl_slist_free_all(hdrs);
    curl_easy_cleanup(easy);
    s->http_status = s->http_code > 0 ? static_cast<int>(s->http_code) : 0;
    if (s->error.empty()) {
        if (s->http_code >= 400) {
            s->error_type = "http";
            s->error = "HTTP " + std::to_string(s->http_code) + ": " + s->raw_body.substr(0, 512);
        } else if (res != CURLE_OK && !s->cancelled.load()) {
            s->error_type = "network";
            s->error = curl_easy_strerror(res);
        }
    } else if (s->error_type.empty()) {
        s->error_type = "network";
    }
    s->finished.store(true);
    s->worker->post([s] { s->PullAndDeliver(); });
}

// ---- JS 绑定 ----
LlmStream* StreamOf(JSContext* ctx, JSValueConst v) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::LlmStream);
    auto* sp = static_cast<std::shared_ptr<LlmStream>*>(JS_GetOpaque(v, id));
    return sp ? sp->get() : nullptr;
}

JSValue LlmNext(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    LlmStream* s = StreamOf(ctx, this_val);
    if (!s) return JS_ThrowTypeError(ctx, "stream released");
    if (s->cancelled.load()) return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
    if (!s->events.empty()) {
        llm::StreamEvent e = std::move(s->events.front());
        s->events.pop_front();
        JSValue result = IterResult(ctx, EventToJS(ctx, e), false);
        s->PullAndDeliver();  // 消费后补充（背压释放）
        return ResolvedPromise(ctx, result);
    }
    if (s->flushed) return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
    if (s->pending_next != nullptr) {
        return JS_ThrowTypeError(ctx, "llm stream next() already pending");
    }
    JSValue funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, funcs);
    if (JS_IsException(promise)) return promise;
    auto* pp = new PendingPromise();
    pp->ctx = ctx;
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = s->session;
    s->session->IncPending();
    s->pending_next = pp;
    return promise;
}

JSValue LlmCancel(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    LlmStream* s = StreamOf(ctx, this_val);
    if (s) s->Cancel();
    return JS_UNDEFINED;
}

JSValue LlmReturn(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    LlmStream* s = StreamOf(ctx, this_val);
    if (s) s->Cancel();  // for await break → 取消
    return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
}

JSValue LlmIter(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    return JS_DupValue(ctx, this_val);
}

void StreamFinalizer(JSRuntime* rt, JSValueConst val) {
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::LlmStream);
    auto* sp = static_cast<std::shared_ptr<LlmStream>*>(JS_GetOpaque(val, id));
    if (!sp) return;
    LlmStream* s = sp->get();
    s->cancelled.store(true);
    {
        std::scoped_lock lk(s->mu);
        s->raw.clear();
        s->raw_bytes = 0;
    }
    s->cv.notify_all();
    s->WakeCurl();
    if (s->thread.joinable()) s->thread.join();  // wakeup 后毫秒级退出
    if (s->pending_next) {
        JS_FreeValue(s->ctx, s->pending_next->resolve);
        JS_FreeValue(s->ctx, s->pending_next->reject);
        s->session->DecPending();
        delete s->pending_next;
        s->pending_next = nullptr;
    }
    s->events.clear();
    s->pending_frames.clear();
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
    if (!s->url.starts_with("http://") && !s->url.starts_with("https://")) {
        return JS_ThrowTypeError(ctx, "llm.chat url must be http(s)");
    }
    JSValue bodyVal = JS_GetPropertyStr(ctx, argv[0], "body");
    s->body = Stringify(ctx, bodyVal);
    JS_FreeValue(ctx, bodyVal);
    // raw 帧透传默认关闭（不拷贝/不跨边界）；debug 显式开 includeRaw。
    JSValue rawVal = JS_GetPropertyStr(ctx, argv[0], "includeRaw");
    s->include_raw = JS_ToBool(ctx, rawVal) > 0;
    JS_FreeValue(ctx, rawVal);
    // wire 选择 SSE 方言适配器：缺省 anthropic-messages（既有行为逐位不变）。
    // 注意显式判 undefined/null：Stringify 对非字符串走 JSON.stringify，缺省会得到 "null"。
    JSValue wireVal = JS_GetPropertyStr(ctx, argv[0], "wire");
    std::string wire;
    if (!JS_IsUndefined(wireVal) && !JS_IsNull(wireVal)) wire = Stringify(ctx, wireVal);
    JS_FreeValue(ctx, wireVal);
    if (wire.empty() || wire == "anthropic-messages") {
        s->adapter = llm::AnthropicAdapter{s->include_raw};
    } else if (wire == "openai-completions") {
        s->adapter = llm::OpenAIChatAdapter{s->include_raw};
    } else if (wire == "openai-responses") {
        s->adapter = llm::OpenAIResponsesAdapter{s->include_raw};
    } else {
        return JS_ThrowTypeError(ctx, "unknown wire: %s", wire.c_str());
    }
    // 可选硬超时（毫秒）；缺省 0 = 无总时长上限（connect/空闲超时仍生效）。
    JSValue timeoutVal = JS_GetPropertyStr(ctx, argv[0], "timeoutMs");
    if (!JS_IsUndefined(timeoutVal) && !JS_IsNull(timeoutVal)) {
        int64_t timeout_ms = 0;
        if (JS_ToInt64(ctx, &timeout_ms, timeoutVal) == 0 && timeout_ms > 0) {
            s->timeout_ms = static_cast<long>(std::min<int64_t>(timeout_ms, 24L * 3600 * 1000));
        }
    }
    JS_FreeValue(ctx, timeoutVal);
    // headers 以数组传入（["x-api-key: ...", ...]），稳健有序；CR/LF 注入直接拒绝。
    JSValue harr = JS_GetPropertyStr(ctx, argv[0], "headerList");
    if (JS_IsObject(harr)) {
        JSValue lenv = JS_GetPropertyStr(ctx, harr, "length");
        int len = 0;
        JS_ToInt32(ctx, &len, lenv);
        JS_FreeValue(ctx, lenv);
        for (int i = 0; i < len; i++) {
            JSValue item = JS_GetPropertyUint32(ctx, harr, i);
            std::string h = Stringify(ctx, item);
            JS_FreeValue(ctx, item);
            if (h.find_first_of("\r\n") != std::string::npos) {
                JS_FreeValue(ctx, harr);
                return JS_ThrowTypeError(ctx, "llm.chat header must not contain CR/LF");
            }
            s->headers.push_back(std::move(h));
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

    JSValue obj = JS_NewObjectClass(ctx, RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::LlmStream));
    if (JS_IsException(obj)) return obj;
    JS_SetOpaque(obj, new std::shared_ptr<LlmStream>(s));
    JS_SetPropertyStr(ctx, obj, "next", JS_NewCFunction(ctx, LlmNext, "next", 0));
    JS_SetPropertyStr(ctx, obj, "cancel", JS_NewCFunction(ctx, LlmCancel, "cancel", 0));
    JS_SetPropertyStr(ctx, obj, "return", JS_NewCFunction(ctx, LlmReturn, "return", 0));
    JSValue sym = JS_GetGlobalObject(ctx);
    JSValue Symbol = JS_GetPropertyStr(ctx, sym, "Symbol");
    JSValue asyncIter = JS_GetPropertyStr(ctx, Symbol, "asyncIterator");
    JSAtom iter_atom = JS_ValueToAtom(ctx, asyncIter);
    if (iter_atom != JS_ATOM_NULL) {
        JSValue iter_fn = JS_NewCFunction(ctx, LlmIter, "[Symbol.asyncIterator]", 0);
        if (!JS_IsException(iter_fn)) {
            JS_SetProperty(ctx, obj, iter_atom, iter_fn);
        } else {
            JS_FreeValue(ctx, JS_GetException(ctx));
        }
        JS_FreeAtom(ctx, iter_atom);
    } else {
        JS_FreeValue(ctx, JS_GetException(ctx));
    }
    JS_FreeValue(ctx, asyncIter);
    JS_FreeValue(ctx, Symbol);
    JS_FreeValue(ctx, sym);

    s->worker->StreamBegin();  // 撑住事件循环直到流结束
    try {
        s->thread = std::thread(CurlRun, s);
    } catch (const std::exception& e) {
        s->error = std::string("failed to start llm stream thread: ") + e.what();
        JS_FreeValue(ctx, obj);  // finalizer 取消/收尾 span/StreamEnd，并释放 JS 侧持有
        return JS_ThrowInternalError(ctx, "%s", s->error.c_str());
    }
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
    JSClassDef def{};
    def.class_name = "LlmStream";
    def.finalizer = StreamFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::LlmStream, &def);
}

JSModuleDef* LoadLlmModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, LlmInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "chat");
    return m;
}

}  // namespace harness