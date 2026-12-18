// engine:llm 能力（MVP：Anthropic Messages；M5-b 起按 wire 选 OpenAI 两种方言）。
// architecture.md §15.7 / §18 B1/B3。
// 传输（§15.7「ADR：传输核单线程化」）：进程级单 curl multi 线程（llm::CurlLoop）承载全部请求，
// 连接缓存随 multi 常驻 → 跨请求复用 TCP+TLS；每个 llm.chat 是 CurlLoop 的一个 Transfer，
// setopt / 回调 / 完成均在 curl 线程，经 Worker 投递门禁块（Worker::PostTo）回 loop 线程。
//  ① 背压不阻塞：WriteCb 发现 raw 队列满（≥64 块或 ≥1MiB）即置 paused 并返回
//     CURL_WRITEFUNC_PAUSE（不消费本块，curl 保留并把 socket 移出 poll）；loop 侧拉到低水位
//     （<32 块且 <512KiB）后清 paused、投 Resume 命令 → curl 线程 curl_easy_pause(CONT) 继续投递。
//  ② 取消确定性：cancel() / finalizer → RequestAbort()：cancelled 置位 + 清 raw + 投 Abort 命令
//     + curl_multi_wakeup；curl 线程直接走完成路径（remove / cleanup / OnDone），毫秒级；
//     ProgressCb（cancelled 返回 1）仅兜底。
//  ③ 停机安全：finalizer 不 join；curl 线程的回包经 Worker::PostTo 投递——停机门禁置位后一律
//     丢弃，Worker 析构后持门禁块仍安全；LlmStream 析构不触碰 Worker/JS（可能在任意线程运行）。
//  ④ 传输安全：不跟随重定向（CURLOPT_FOLLOWLOCATION 0）、协议限 http/https；3xx 归 HTTP 错误
//     （附 Location 提示），杜绝 x-api-key 等自定义头被带到跨主机重定向目标。
// 超时：connect 30s、低速 300s；无总时长上限，除非请求显式带 timeoutMs。CURLOPT_NOSIGNAL
// 适配多进程内多线程。
// JS 侧：llm.chat(req) → AsyncIterator<StreamEvent>，for await 消费；break/return 触发
// cancel。wire（req.wire，缺省 anthropic-messages）：anthropic-messages |
// openai-completions | openai-responses —— 只换 SSE → StreamEvent 适配器；传输/背压/
// 取消/生命周期完全共用。
// 生命周期：shared_ptr<LlmStream>，引用方 = JS opaque + CurlLoop 在飞 Transfer + 已投递任务
// lambda。线程归属：传输结果（error / http_status / finished）只在 loop 线程落地（curl 线程
// 经 ApplyFinish 任务回传）；raw / paused / 投递门 / 响应头快照受 mu 保护。
#include <curl/curl.h>

#include <algorithm>
#include <cctype>
#include <cstdint>
#include <ctime>
#include <deque>
#include <limits>
#include <memory>
#include <mutex>
#include <string>
#include <string_view>
#include <utility>
#include <variant>
#include <vector>

#include "harness/boundary/ffi.h"
#include "harness/boundary/qjs.h"
#include "harness/boundary/system.h"
#include "harness/harness.h"
#include "harness/llm/anthropic.h"
#include "harness/llm/curl_loop.h"
#include "harness/llm/openai.h"
#include "harness/llm/sse_parser.h"
#include "harness/llm/stream_event.h"

namespace harness {

namespace {

// wire → 适配器（三方言同形接口：OnFrame(SseFrame, vector<StreamEvent>&)）。
using WireAdapter =
    std::variant<llm::AnthropicAdapter, llm::OpenAIChatAdapter, llm::OpenAIResponsesAdapter>;

// curl 线程 → loop 线程的传输结果（FinishOnCurl 计算，ApplyFinish 落地）。
struct TransportResult {
    CURLcode code = CURLE_OK;
    int http_status = 0;
    std::string error;
    std::string error_type;  // http | network（adapter 自带 protocol/provider）
    std::string body;        // http 错误的响应体前 2048 字节（供 JS 解析业务码）
};

struct LlmStream : std::enable_shared_from_this<LlmStream> {
    Worker *worker = nullptr;                // 仅 loop 线程使用（StreamBegin/StreamEnd）
    std::shared_ptr<Worker::PostGate> gate;  // 投递门禁块：跨线程投递；Worker 停机/析构后安全丢弃
    Session *session = nullptr;
    JSContext *ctx = nullptr;
    std::string url, body;
    std::vector<std::string> headers;
    long timeout_ms = 0;            // >0 → CURLOPT_TIMEOUT_MS；缺省不限总时长
    bool include_raw = false;       // req.includeRaw：raw 帧透传（debug 诊断，缺省关闭）
    std::uint64_t transfer_id = 0;  // CurlLoop 传输 id（Resume/Abort 的 key）；仅 loop 线程读写

    std::atomic<bool> cancelled{false};

    // ---- 仅 loop 线程 ----
    bool finished = false;  // 传输结果已落地（ApplyFinish）
    bool flushed = false;
    bool parser_flushed = false;
    bool ended = false;
    std::string error;
    std::string error_type;
    std::string error_body;  // http 错误的响应体（errorBody 事件面；仅 loop 线程）
    int http_status = 0;
    std::deque<llm::StreamEvent> events;       // 有界，帧粒度
    std::deque<llm::SseFrame> pending_frames;  // 消费完当前帧前的暂存
    static constexpr size_t kMaxEvents = 256;
    llm::SseParser parser;
    WireAdapter adapter;  // 默认 AnthropicAdapter（variant 首分支）
    PendingPromise *pending_next = nullptr;

    // observability（M8-a）：llm.chat span 随流生命周期结束（loop 线程）；error 只计一次。
    std::string span_id;
    bool span_ended = false;
    bool error_counted = false;
    bool saw_error_event = false;

    // ---- 受 mu 保护（curl 线程写 / loop 线程读写）----
    std::mutex mu;
    std::deque<std::string> raw;  // curl 线程 → loop（有界：块数 + 字节数）
    size_t raw_bytes = 0;
    static constexpr size_t kMaxRawChunks = 64;  // 高水位：达到即暂停生产者
    static constexpr size_t kMaxRawBytes = size_t{1024} * 1024;
    static constexpr size_t kResumeRawChunks = 32;  // 低水位：双低于才 Resume
    static constexpr size_t kResumeRawBytes = size_t{512} * 1024;
    bool paused = false;          // WriteCb 已返回 PAUSE，等待 loop 侧低水位 Resume
    bool deliver_posted = false;  // 边沿触发投递门：true = 已有 PullAndDeliver 待执行/在飞
    std::string raw_body;         // 响应体片段（诊断非 2xx / 非 SSE 响应）
    int64_t retry_after_ms = 0;   // 服务端 Retry-After（秒/HTTP-date 换算）
    std::string request_id;       // 服务端 request-id（诊断）

    // ---- 仅 curl 线程 ----
    std::string location;  // 3xx 的 Location 头（错误提示用）

    // 析构不得触碰 Worker / JS（可能在 curl 线程或 Worker 析构线程上运行）：只有互斥量 /
    // deque / string / atomic 成员销毁。成员声明即全部默认销毁，无需自定义。

    void PullAndDeliver();                             // loop 线程
    void ApplyFinish(TransportResult r);               // loop 线程
    void Cancel();                                     // loop 线程
    void RequestAbort();                               // loop 线程（Cancel / finalizer）
    [[nodiscard]] CURL *SetupCurl(curl_slist *hdrs);   // curl 线程（Transfer::Setup）
    void FinishOnCurl(CURLcode code, long http_code);  // curl 线程（Transfer::OnDone）
    void EndSpanOnce();                                // loop 线程
    // 任意线程：经门禁块投递到 loop 线程（停机后丢弃；Worker 析构后仍安全）。
    void Post(std::function<void()> fn) const { Worker::PostTo(gate, std::move(fn)); }

    [[nodiscard]] bool RawEmpty() {
        std::scoped_lock lk(mu);
        return raw.empty();
    }

    // 是否已见到 wire 终态信号（由各 adapter 判定）；缺省 false 的流在收束时按截断报错。
    [[nodiscard]] bool AdapterTerminalSeen() const {
        return std::visit([](const auto &a) { return a.saw_terminal(); }, adapter);
    }

    void MaybeEnd() {
        if (!ended && finished && flushed && events.empty() && !pending_next) {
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

JSValue EventToJS(JSContext *ctx, const llm::StreamEvent &e) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "type", JS_NewString(ctx, llm::StreamEventTypeName(e.type)));
    if (e.contentIndex >= 0)
        JS_SetPropertyStr(ctx, o, "contentIndex", JS_NewInt32(ctx, e.contentIndex));
    // text 恒为字符串（空 delta 也给 ""），避免 JS 侧 += undefined 污染累积
    JS_SetPropertyStr(ctx, o, "text", JS_NewString(ctx, e.text.c_str()));
    if (!e.toolCallId.empty())
        JS_SetPropertyStr(ctx, o, "toolCallId", JS_NewString(ctx, e.toolCallId.c_str()));
    if (!e.toolName.empty())
        JS_SetPropertyStr(ctx, o, "toolName", JS_NewString(ctx, e.toolName.c_str()));
    if (!e.stopReason.empty())
        JS_SetPropertyStr(ctx, o, "stopReason", JS_NewString(ctx, e.stopReason.c_str()));
    if (!e.error.empty()) JS_SetPropertyStr(ctx, o, "error", JS_NewString(ctx, e.error.c_str()));
    if (!e.errorType.empty())
        JS_SetPropertyStr(ctx, o, "errorType", JS_NewString(ctx, e.errorType.c_str()));
    if (e.httpStatus) JS_SetPropertyStr(ctx, o, "httpStatus", JS_NewInt32(ctx, e.httpStatus));
    if (e.retryAfterMs) JS_SetPropertyStr(ctx, o, "retryAfterMs", JS_NewInt64(ctx, e.retryAfterMs));
    if (!e.requestId.empty())
        JS_SetPropertyStr(ctx, o, "requestId", JS_NewString(ctx, e.requestId.c_str()));
    if (!e.errorBody.empty())
        JS_SetPropertyStr(ctx, o, "errorBody", JS_NewString(ctx, e.errorBody.c_str()));
    if (!e.signature.empty())
        JS_SetPropertyStr(ctx, o, "signature", JS_NewString(ctx, e.signature.c_str()));
    if (!e.redactedData.empty())
        JS_SetPropertyStr(ctx, o, "redactedData", JS_NewString(ctx, e.redactedData.c_str()));
    if (!e.provider.empty())
        JS_SetPropertyStr(ctx, o, "provider", JS_NewString(ctx, e.provider.c_str()));
    if (!e.providerData.empty())
        JS_SetPropertyStr(ctx, o, "providerData", JS_NewString(ctx, e.providerData.c_str()));
    if (e.inputTokens) JS_SetPropertyStr(ctx, o, "inputTokens", JS_NewInt64(ctx, e.inputTokens));
    if (e.outputTokens) JS_SetPropertyStr(ctx, o, "outputTokens", JS_NewInt64(ctx, e.outputTokens));
    if (e.reasoningTokens)
        JS_SetPropertyStr(ctx, o, "reasoningTokens", JS_NewInt64(ctx, e.reasoningTokens));
    if (e.cacheReadTokens)
        JS_SetPropertyStr(ctx, o, "cacheReadTokens", JS_NewInt64(ctx, e.cacheReadTokens));
    if (e.cacheWriteTokens)
        JS_SetPropertyStr(ctx, o, "cacheWriteTokens", JS_NewInt64(ctx, e.cacheWriteTokens));
    if (e.cacheWrite1hTokens)
        JS_SetPropertyStr(ctx, o, "cacheWrite1hTokens", JS_NewInt64(ctx, e.cacheWrite1hTokens));
    if (!e.raw.empty()) JS_SetPropertyStr(ctx, o, "raw", JS_NewString(ctx, e.raw.c_str()));
    return o;
}

JSValue IterResult(JSContext *ctx, JSValue value, bool done) {
    JSValue o = JS_NewObject(ctx);
    JS_SetPropertyStr(ctx, o, "value", value);
    JS_SetPropertyStr(ctx, o, "done", JS_NewBool(ctx, done));
    return o;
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

// ---- loop 线程：拉取 raw → 解析 → 事件 → 投递给 JS ----
// 背压（暂停/恢复式）：raw 满时 WriteCb 返回 PAUSE（不阻塞 curl 线程）；events 满（帧粒度）时
// loop 停止拉取 raw，生产者最终暂停；拉到低水位后 Resume。单帧可能产出 0..n 个事件，故 events
// 上界按「帧」计，超出量以单帧产出为界。
// 收尾边沿触发（持 mu）：清投递门后重检——仍有 raw 可拉且无人置门，则自己再投一次；生产者
// （WriteCb）在同一把锁下 push + 置门，二者线性化，不丢唤醒也不重复投递。
void LlmStream::PullAndDeliver() {
    if (cancelled.load()) {
        {
            std::scoped_lock lk(mu);
            raw.clear();
            raw_bytes = 0;
            paused = false;
        }
        pending_frames.clear();
        events.clear();
        parser_flushed = true;
        if (finished) flushed = true;
        MaybeEnd();
        return;
    }

    std::vector<llm::SseFrame> parsed;
    while (events.size() < kMaxEvents) {
        if (pending_frames.empty()) {
            std::string chunk;
            bool need_resume = false;
            {
                std::scoped_lock lk(mu);
                if (!raw.empty()) {
                    chunk = std::move(raw.front());
                    raw.pop_front();
                    raw_bytes -= chunk.size();
                }
                // 背压恢复：生产者已暂停且拉到低水位 → 清 paused，投 Resume（curl 线程 unpause）。
                if (paused && raw.size() < kResumeRawChunks && raw_bytes < kResumeRawBytes) {
                    paused = false;
                    need_resume = true;
                }
            }
            if (need_resume) llm::CurlLoop::Resume(transfer_id);
            if (!chunk.empty()) {
                parsed.clear();
                parser.Feed(chunk, &parsed);
                for (auto &f : parsed) pending_frames.push_back(std::move(f));
                continue;  // 本 chunk 可能未凑出完整帧：继续拉下一 chunk
            }
            if (finished && !parser_flushed) {
                parsed.clear();
                parser.Flush(&parsed);
                parser_flushed = true;
                for (auto &f : parsed) pending_frames.push_back(std::move(f));
                if (!pending_frames.empty()) continue;
            }
            break;
        }
        llm::SseFrame frame = std::move(pending_frames.front());
        pending_frames.pop_front();
        std::vector<llm::StreamEvent> evs;
        if (auto *anthropic = std::get_if<llm::AnthropicAdapter>(&adapter))
            anthropic->OnFrame(frame, &evs);
        else if (auto *chat = std::get_if<llm::OpenAIChatAdapter>(&adapter))
            chat->OnFrame(frame, &evs);
        else if (auto *responses = std::get_if<llm::OpenAIResponsesAdapter>(&adapter))
            responses->OnFrame(frame, &evs);
        for (auto &e : evs) {
            if (e.type == llm::StreamEventType::Error) {
                saw_error_event = true;
                if (e.errorType.empty()) e.errorType = "provider";
                if (e.requestId.empty() || e.retryAfterMs == 0) {
                    // 响应头快照由 curl 线程（HeaderCb）写入：持 mu 读取。
                    std::scoped_lock lk(mu);
                    if (e.requestId.empty()) e.requestId = request_id;
                    if (e.retryAfterMs == 0) e.retryAfterMs = retry_after_ms;
                }
                if (!error_counted) {
                    error_counted = true;
                    obs::Metrics::Instance().inc("llm.errors_total");
                }
            }
            events.push_back(std::move(e));
        }
    }

    if (!flushed && finished && RawEmpty() && parser_flushed && pending_frames.empty()) {
        flushed = true;
        int64_t retry_after = 0;
        std::string rid;
        {
            std::scoped_lock lk(mu);
            retry_after = retry_after_ms;
            rid = request_id;
        }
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
            e.retryAfterMs = retry_after;
            e.requestId = rid;
            e.errorBody = error_body;
            events.push_back(std::move(e));
        }
    }

    if (pending_next) {
        if (!events.empty()) {
            llm::StreamEvent e = std::move(events.front());
            events.pop_front();
            PendingPromise *pp = pending_next;
            pending_next = nullptr;
            ResolveOnWorker(pp, IterResult(ctx, EventToJS(ctx, e), false));
        } else if (flushed) {
            PendingPromise *pp = pending_next;
            pending_next = nullptr;
            ResolveOnWorker(pp, IterResult(ctx, JS_UNDEFINED, true));
        }
    }
    MaybeEnd();

    // 收尾边沿触发（见函数头注释）：仅在「还有 raw 可拉且 events 未满」时续投。
    bool need_post = false;
    {
        std::scoped_lock lk(mu);
        deliver_posted = false;
        if (!ended && !raw.empty() && events.size() < kMaxEvents) {
            deliver_posted = true;
            need_post = true;
        }
    }
    if (need_post) {
        auto sp = shared_from_this();  // 投递任务持引用，杜绝悬垂
        Post([sp] { sp->PullAndDeliver(); });
    }
}

// 取消的传输侧动作（I3）：任意线程安全；实际调用方为 loop 线程（Cancel / finalizer）。
// cancelled 置位 → 清 raw → 投 Abort 命令并 wakeup：curl 线程若发现 easy 仍在表，直接走完成
// 路径（毫秒级）；若已自然完成（竞争）则忽略。
void LlmStream::RequestAbort() {
    cancelled.store(true);
    {
        std::scoped_lock lk(mu);
        raw.clear();
        raw_bytes = 0;
        paused = false;
    }
    if (transfer_id != 0) llm::CurlLoop::Abort(transfer_id);
}

void LlmStream::Cancel() {
    RequestAbort();
    pending_frames.clear();
    events.clear();
    if (pending_next) {
        PendingPromise *pp = pending_next;
        pending_next = nullptr;
        JSValue err = JS_NewError(ctx);
        JS_SetPropertyStr(ctx, err, "name", JS_NewString(ctx, "AbortError"));
        JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, "aborted"));
        RejectOnWorker(pp, err);
    }
    if (finished) {
        parser_flushed = true;
        flushed = true;
    }
    MaybeEnd();
}

// loop 线程：传输结果落地（curl 线程经 FinishOnCurl 回传）。finished 置位后无条件拉取一次，
// 把 EOF flush / 错误事件交付给 JS。
void LlmStream::ApplyFinish(TransportResult r) {
    if (finished) return;  // 传输只完成一次；防御
    http_status = r.http_status;
    error = std::move(r.error);
    error_type = std::move(r.error_type);
    error_body = std::move(r.body);
    finished = true;
    PullAndDeliver();
}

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

void ParseRetryAfter(LlmStream *sPtr, std::string_view value) {
    auto &s = *sPtr;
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
// ---- 响应头捕获（Retry-After / request-id / Location；curl 线程写，持 mu）----
size_t HeaderCb(char *buffer, size_t size, size_t nitems, void *ud) {
    auto *s = static_cast<LlmStream *>(ud);
    const size_t n = size * nitems;
    std::string_view line(buffer, n);
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n')) line.remove_suffix(1);
    const size_t colon = line.find(':');
    if (colon == std::string_view::npos) return n;
    std::string_view name = line.substr(0, colon);
    std::string_view value = line.substr(colon + 1);
    while (!value.empty() && (value.front() == ' ' || value.front() == '\t'))
        value.remove_prefix(1);
    while (!value.empty() && (value.back() == ' ' || value.back() == '\t')) value.remove_suffix(1);
    std::scoped_lock lk(s->mu);
    if (HeaderNameEquals(name, "retry-after")) {
        ParseRetryAfter(s, value);
    } else if (s->request_id.empty() &&
               (HeaderNameEquals(name, "request-id") || HeaderNameEquals(name, "x-request-id") ||
                HeaderNameEquals(name, "anthropic-request-id") ||
                HeaderNameEquals(name, "openai-request-id"))) {
        s->request_id = std::string(value);
    } else if (HeaderNameEquals(name, "location")) {
        s->location = std::string(value);
    }
    return n;
}

// ---- curl 线程：响应体写回调（永不阻塞，I2）----
// 队列满 → 置 paused（由不满变满记一次 llm.stream_backpressure_events）并返回 PAUSE，不消费
// 本块；curl 保留该块、把 socket 移出 poll，等 loop 侧 Resume 后重投。n==0 是 unpause 后的
// kick 空块：无数据可消费，返回 0（= n）即成功。
size_t WriteCb(char *ptr, size_t size, size_t nmemb, void *ud) {
    auto *s = static_cast<LlmStream *>(ud);
    const size_t n = size * nmemb;
    if (n == 0) return 0;
    bool need_post = false;
    {
        std::scoped_lock lk(s->mu);
        if (s->cancelled.load()) return 0;  // 兜底中止（主路径是 Abort 命令）
        if (s->raw.size() >= LlmStream::kMaxRawChunks || s->raw_bytes >= LlmStream::kMaxRawBytes) {
            if (!s->paused) {
                s->paused = true;
                obs::Metrics::Instance().inc("llm.stream_backpressure_events");
            }
            return CURL_WRITEFUNC_PAUSE;
        }
        s->raw.emplace_back(ptr, n);
        s->raw_bytes += n;
        if (s->raw_body.size() < 4096)
            s->raw_body.append(ptr, std::min(n, static_cast<size_t>(4096) - s->raw_body.size()));
        if (!s->deliver_posted) {  // 边沿触发：已有 PullAndDeliver 待执行/在飞则不重复投递
            s->deliver_posted = true;
            need_post = true;
        }
    }
    if (need_post) {
        auto sp = s->shared_from_this();  // 投递任务持引用，杜绝悬垂
        s->Post([sp] { sp->PullAndDeliver(); });
    }
    return n;
}

int ProgressCb(void *ud, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
    auto *s = static_cast<LlmStream *>(ud);
    return s->cancelled.load() ? 1 : 0;
}

// ---- curl 线程：构造 easy（全部 setopt 在此；Transfer::Setup）----
CURL *LlmStream::SetupCurl(curl_slist *hdrs) {
    CURL *easy = curl_easy_init();
    if (easy == nullptr) return nullptr;
    curl_easy_setopt(easy, CURLOPT_URL, url.c_str());
    curl_easy_setopt(easy, CURLOPT_POST, 1L);
    curl_easy_setopt(easy, CURLOPT_POSTFIELDS, body.c_str());
    curl_easy_setopt(easy, CURLOPT_POSTFIELDSIZE, static_cast<long>(body.size()));
    curl_easy_setopt(easy, CURLOPT_HTTPHEADER, hdrs);  // slist 由 LlmTransfer 持有至 easy cleanup
    curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, WriteCb);
    curl_easy_setopt(easy, CURLOPT_WRITEDATA, this);
    curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, HeaderCb);
    curl_easy_setopt(easy, CURLOPT_HEADERDATA, this);
    curl_easy_setopt(easy, CURLOPT_XFERINFOFUNCTION, ProgressCb);
    curl_easy_setopt(easy, CURLOPT_XFERINFODATA, this);
    curl_easy_setopt(easy, CURLOPT_NOPROGRESS, 0L);
    // 传输安全（I6）：不跟随重定向——x-api-key 等自定义头不得被带到跨主机目标；3xx 归 HTTP 错误。
    curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 0L);
    curl_easy_setopt(easy, CURLOPT_PROTOCOLS_STR, "http,https");
    curl_easy_setopt(easy, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");
    // 多线程进程必须禁止 libcurl 使用 SIGALRM 等信号做超时。
    curl_easy_setopt(easy, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT, 30L);
    // 空闲判死：连续 300s 无任何字节（ACK/keepalive/ping 会刷新）判超时；无总时长上限，
    // 长思考 turn 不会被 300s 总超时误杀；需要硬上限时由 req.timeoutMs 显式给出。
    curl_easy_setopt(easy, CURLOPT_LOW_SPEED_LIMIT, 1L);
    curl_easy_setopt(easy, CURLOPT_LOW_SPEED_TIME, 300L);
    if (timeout_ms > 0) curl_easy_setopt(easy, CURLOPT_TIMEOUT_MS, timeout_ms);
    return easy;
}

// ---- curl 线程：传输完成（Transfer::OnDone；easy 已 remove + cleanup）----
// 只计算结果并投递给 loop 线程落地（ApplyFinish），本线程不写 error / http_status / finished。
void LlmStream::FinishOnCurl(CURLcode code, long http_code) {
    TransportResult r;
    r.code = code;
    r.http_status = http_code > 0 ? static_cast<int>(http_code) : 0;
    std::string bodyPreview;
    std::string redirect_to;
    {
        std::scoped_lock lk(mu);
        bodyPreview = raw_body.substr(0, 512);
        redirect_to = location;
    }
    if (r.http_status >= 300) {
        // I7：3xx 也归 HTTP 错误——不跟随重定向后响应体是 HTML，绝不能流进 SSE 解析变成「截断、可重试」。
        r.error_type = "http";
        r.error = "HTTP " + std::to_string(r.http_status) + ": " + bodyPreview;
        {
            // 结构化错误体（JS 解析 provider 业务码）：仅错误响应按需取数（成功 SSE 不拷贝 2KiB）。
            std::scoped_lock lk(mu);
            r.body = raw_body.substr(0, 2048);
        }
        if (r.http_status < 400) {
            r.error += " (redirect not followed; configure the final endpoint URL; Location: " +
                       redirect_to + ")";
        }
    } else if (code != CURLE_OK && !cancelled.load()) {
        r.error_type = "network";
        r.error = curl_easy_strerror(code);
    }
    auto sp = shared_from_this();
    Post([sp, r = std::move(r)]() mutable { sp->ApplyFinish(std::move(r)); });
}

// curl_slist RAII：append 链式返回新表头，reset(release()) 保证任何路径都释放。
struct SlistDeleter {
    void operator()(curl_slist *p) const { curl_slist_free_all(p); }
};
using Slist = std::unique_ptr<curl_slist, SlistDeleter>;

// CurlLoop 传输适配：持有流的引用（在飞期间保活）与 header slist（CURLOPT_HTTPHEADER 不拷贝，
// 须活到 easy cleanup 之后）。回调均在 curl 线程。
struct LlmTransfer final : llm::CurlLoop::Transfer {
    explicit LlmTransfer(std::shared_ptr<LlmStream> stream) : s(std::move(stream)) {}
    ~LlmTransfer() override = default;  // slist 随 RAII 释放（停机未回调 OnDone 时的兜底）

    [[nodiscard]] CURL *Setup() override {
        for (const auto &h : s->headers) hdrs.reset(curl_slist_append(hdrs.release(), h.c_str()));
        CURL *easy = s->SetupCurl(hdrs.get());
        if (easy == nullptr) {
            // curl_easy_init 失败（仅 OOM）：不会有 OnDone，此处直接按 CurlLoop 契约收尾。
            s->FinishOnCurl(CURLE_FAILED_INIT, 0);
            hdrs.reset();
            return nullptr;
        }
        return easy;
    }

    void OnDone(CURLcode code, long http_code) override {
        s->FinishOnCurl(code, http_code);
        hdrs.reset();  // easy 已 cleanup，slist 可释放
    }

private:
    std::shared_ptr<LlmStream> s;
    Slist hdrs;  // 仅 curl 线程
};

// ---- JS 绑定 ----
LlmStream *StreamOf(JSContext *ctx, JSValueConst v) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::LlmStream);
    return boundary::quickjs::borrowShared<LlmStream>(v, id);
}

JSValue LlmNext(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    LlmStream *s = StreamOf(ctx, this_val);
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
    auto *pp = boundary::ffi::createCallbackState<PendingPromise>();
    pp->ctx = ctx;
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = s->session;
    s->session->IncPending();
    s->pending_next = pp;
    return promise;
}

JSValue LlmCancel(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    LlmStream *s = StreamOf(ctx, this_val);
    if (s) s->Cancel();
    return JS_UNDEFINED;
}

JSValue LlmReturn(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    LlmStream *s = StreamOf(ctx, this_val);
    if (s) s->Cancel();  // for await break → 取消
    return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
}

JSValue LlmIter(JSContext *ctx, JSValueConst this_val, int, JSValueConst *) {
    return JS_DupValue(ctx, this_val);
}
// loop 线程（JS_FreeRuntime 内亦然，loop 可能已关）：只做 JS 清理 + RequestAbort + span 收尾。
// 不 join：curl 线程毫秒级完成 Abort，回包经门禁块投递（停机则丢弃，Worker 析构后仍安全）。
void StreamFinalizer(JSRuntime *rt, JSValueConst val) {
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::LlmStream);
    auto sp = boundary::quickjs::takeShared<LlmStream>(val, id);
    if (!sp) return;
    LlmStream *s = sp.get();
    s->RequestAbort();
    if (s->pending_next) {
        JS_FreeValue(s->ctx, s->pending_next->resolve);
        JS_FreeValue(s->ctx, s->pending_next->reject);
        s->session->DecPending();
        boundary::ffi::destroyCallbackState(s->pending_next);
        s->pending_next = nullptr;
    }
    s->events.clear();
    s->pending_frames.clear();
    if (!s->ended) {
        s->ended = true;
        s->worker->StreamEnd();  // 对仍有效的成员做 flag 写，loop 已关亦无害
    }
    s->EndSpanOnce();  // 流对象销毁（含未消费完的 cancel/GC）也收尾 llm.chat span
    // sp 析构释放 JS 侧引用；在飞 Transfer / 已投递任务仍持有的引用保证它们安全跑完。
}

JSValue LlmChat(JSContext *ctx, JSValueConst, int argc, JSValueConst *argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "llm.chat(req) requires req");
    Session *sess = boundary::quickjs::contextOpaque<Session>(ctx);
    auto s = std::make_shared<LlmStream>();
    s->worker = sess->worker;
    s->gate = sess->worker->post_gate();  // 跨线程投递门禁块（curl 线程回包用）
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
            JSValue item = JS_GetPropertyUint32(ctx, harr, static_cast<uint32_t>(i));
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
    s->span_id = sess->tracer.start_span(
        "llm.chat", {
                        {"llm.url", s->url},
                        {"llm.wire", wire.empty() ? "anthropic-messages" : wire},
                    });
    obs::Metrics::Instance().inc("llm.requests_total");

    JSValue obj =
        JS_NewObjectClass(ctx, RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::LlmStream));
    if (JS_IsException(obj)) return obj;
    boundary::quickjs::attachShared<LlmStream>(obj, s);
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
    // JS_GetGlobalObject 返回新引用：漏释放会让 global object 多持一份引用，
    // JS_FreeRuntime 的 gc_obj_list 非空断言在 Debug 构建下直接崩溃。
    JS_FreeValue(ctx, sym);
    s->worker->StreamBegin();  // 撑住事件循环直到流结束
    const auto transferStarted = boundary::invokeCatching([&] {
        // 交给进程级 curl 线程（连接复用）；transfer_id 同步赋值（curl 线程的回包经 loop 投递，
        // 必在本函数返回后才执行）。
        s->transfer_id = llm::CurlLoop::Submit(std::make_shared<LlmTransfer>(s));
        if (s->transfer_id == 0) {
            // CurlLoop 已析构（进程退出阶段才可能）：传输被丢弃、不会有回包，此处直接以 network
            // 错误收束，保证 for await 能落定、StreamBegin/End 配平。
            s->ApplyFinish(TransportResult{.code = CURLE_FAILED_INIT,
                                           .http_status = 0,
                                           .error = "llm transport unavailable",
                                           .error_type = "network",
                                           .body = {}});
        }
    });
    if (!transferStarted) {
        // finalizer：RequestAbort（transfer_id 为 0 则跳过）/ StreamEnd / span 收尾，释放 JS 侧持有
        JS_FreeValue(ctx, obj);
        return JS_ThrowInternalError(ctx, "failed to start llm transfer: %s",
                                     transferStarted.error().message.c_str());
    }
    return obj;
}

int LlmInit(JSContext *ctx, JSModuleDef *m) {
    JS_SetModuleExport(ctx, m, "chat", JS_NewCFunction(ctx, LlmChat, "chat", 1));
    return 0;
}

}  // namespace

void RegisterLlmClass(JSRuntime *rt) {
    static std::once_flag curl_once;
    std::call_once(curl_once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });
    JSClassDef def{};
    def.class_name = "LlmStream";
    def.finalizer = StreamFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::LlmStream, &def);
}

JSModuleDef *LoadLlmModule(JSContext *ctx, const char *name) {
    JSModuleDef *m = JS_NewCModule(ctx, name, LlmInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "chat");
    return m;
}

}  // namespace harness
