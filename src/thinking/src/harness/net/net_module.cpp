// engine:net 能力（M5-a）：通用 HTTP 原语——fetch（一次性请求/响应）+ sse（原始帧
// 异步迭代器，长尾协议的机制底座）。传输复用 llm_module 的模式：后台 std::thread 跑
// libcurl（阻塞 I/O 卸载），经 Worker::post + uv_async 唤醒回 loop；SSE 帧解析直接
// 复用 llm::SseParser（通用帧解析器，无任何 provider 协议语义）。
//   fetch({url, method?, headers?, body?}) → Promise<{status, headers, body}>
//     transport 层失败（DNS/连接/写超限）→ 可捕获 PlainError reject；HTTP 状态码
//     （含 4xx/5xx）正常 resolve——错误面判定交业务。
//   sse({url, method?, headers?, body?}) → AsyncIterator<{event, data}>
//     消费驱动背压（raw 帧块有界队列 + cv 阻塞生产者）；cancel（iterator.return()/
//     cancel()）经原子标志 + curl 进度回调断 TCP；连接允许长活（无总超时），仅以
//     低速熔断识别死链。
// 生命周期：shared_ptr<NetSse>，投递任务与后台线程各持引用，finalizer 取消并 join，
// 与 LlmStream 同构，杜绝悬垂。
#include "harness/boundary/qjs.h"
#include "harness/boundary/system.h"
#include "harness/harness.h"
#include "harness/llm/sse_parser.h"
#include "harness/boundary/ffi.h"

#include <curl/curl.h>

#include <algorithm>
#include <cctype>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <map>
#include <memory>
#include <mutex>
#include <thread>

namespace harness {

namespace {

constexpr long kHttpTimeoutSec = 300;      // fetch 总超时（镜像 engine:llm）
constexpr size_t kMaxFetchBody = 16 << 20; // fetch 响应体上限（超出 → 可捕获错误）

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

JSValue PlainError(JSContext* ctx, const std::string& msg) {
    JSValue err = JS_NewError(ctx);  // PlainError（可捕获；v0.18 InternalError 不可捕获）
    JS_SetPropertyStr(ctx, err, "message", JS_NewString(ctx, msg.c_str()));
    return err;
}

// ---- 请求参数（fetch / sse 共用）：{url, method?, headers?: ["K: V"...], body?, signal?} ----
struct NetRequest {
    std::string url;
    std::string method;              // 缺省：有 body → POST，否则 GET
    std::vector<std::string> headers;
    std::string body;
    AbortStatePtr signal;            // 可选取消信号（fetch：进度回调轮询后断传输）
};

// 响应头文本 → JS 对象（key 小写；重复 header 以 ", " 折叠；状态行跳过）。前向声明
// （NetFetch::Deliver 需要，定义在文件后段）。
JSValue HeadersToJS(JSContext* ctx, const std::string& raw);

// ---- fetch：一次性作业（ExecJob 同构）----
struct NetFetch : std::enable_shared_from_this<NetFetch> {
    Worker* worker = nullptr;
    JSContext* ctx = nullptr;
    PendingPromise* pp = nullptr;
    NetRequest req;              // 启动后只读
    std::thread thread;

    std::string resp_headers;    // 后台线程独占写入，Deliver 前经 post 隔离
    std::string body;
    long http_code = 0;
    std::string error;
    bool body_overflow = false;

    ~NetFetch() {
        if (thread.joinable()) thread.join();
    }

    void Deliver() {
        if (thread.joinable()) thread.join();
        worker->StreamEnd();
        // 取消信号优先于一切结果（abort 后 Promise reject AbortError；迟到的响应体丢弃）。
        if (req.signal && req.signal->aborted.load()) {
            RejectOnWorker(pp, NewAbortError(ctx));
            return;
        }
        if (!error.empty()) {
            RejectOnWorker(pp, PlainError(ctx, "net.fetch: " + error));
            return;
        }
        JSValue o = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, o, "status", JS_NewInt32(ctx, static_cast<int32_t>(http_code)));
        JS_SetPropertyStr(ctx, o, "headers", HeadersToJS(ctx, resp_headers));
        // 非法 UTF-8 由 JS_NewStringLen 有损解码（与 engine:process stdout 同语义）
        JS_SetPropertyStr(ctx, o, "body", JS_NewStringLen(ctx, body.data(), body.size()));
        ResolveOnWorker(pp, o);
    }

    // 响应头拼接（curl header callback 逐行喂入；loop 侧统一解析成对象）
    static size_t HeaderCb(char* ptr, size_t size, size_t nmemb, void* ud) {
        auto* s = static_cast<NetFetch*>(ud);
        s->resp_headers.append(ptr, size * nmemb);
        return size * nmemb;
    }

    size_t WriteCb(char* ptr, size_t size, size_t nmemb) {
        size_t n = size * nmemb;
        if (body.size() + n > kMaxFetchBody) {
            body_overflow = true;
            return 0;  // 中止传输（curl 报 WRITE_ERROR，随后覆盖为明确错误消息）
        }
        body.append(ptr, n);
        return n;
    }

    static size_t WriteCbTrampoline(char* ptr, size_t size, size_t nmemb, void* ud) {
        return static_cast<NetFetch*>(ud)->WriteCb(ptr, size, nmemb);
    }

    // 取消轮询（M13-a signal）：abort 后返回非 0 让 libcurl 尽快中止传输。
    static int ProgressCb(void* ud, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
        auto* s = static_cast<NetFetch*>(ud);
        return (s->req.signal && s->req.signal->aborted.load()) ? 1 : 0;
    }

    void Run() {
        CURL* curl = curl_easy_init();
        if (!curl) {
            error = "curl_easy_init failed";
            auto sp = shared_from_this();
            worker->post([sp] { sp->Deliver(); });
            return;
        }
        curl_slist* hdrs = nullptr;
        for (auto& h : req.headers) hdrs = curl_slist_append(hdrs, h.c_str());
        curl_easy_setopt(curl, CURLOPT_URL, req.url.c_str());
        if (!req.body.empty()) {
            curl_easy_setopt(curl, CURLOPT_POST, 1L);
            curl_easy_setopt(curl, CURLOPT_POSTFIELDS, req.body.c_str());
            curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, static_cast<long>(req.body.size()));
        }
        // 显式 method（含 GET/DELETE/PUT 等）：CUSTOMREQUEST 覆盖默认动词
        if (!req.method.empty()) curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, req.method.c_str());
        curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
        curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, WriteCbTrampoline);
        curl_easy_setopt(curl, CURLOPT_WRITEDATA, this);
        curl_easy_setopt(curl, CURLOPT_HEADERFUNCTION, HeaderCb);
        curl_easy_setopt(curl, CURLOPT_HEADERDATA, this);
        curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
        curl_easy_setopt(curl, CURLOPT_TIMEOUT, kHttpTimeoutSec);
        if (req.signal) {
            curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, ProgressCb);
            curl_easy_setopt(curl, CURLOPT_XFERINFODATA, this);
            curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
        }
        CURLcode res = curl_easy_perform(curl);
        curl_easy_getinfo(curl, CURLINFO_RESPONSE_CODE, &http_code);
        curl_slist_free_all(hdrs);
        curl_easy_cleanup(curl);
        if (req.signal && req.signal->aborted.load()) {
            // 取消不是错误面（Deliver 统一 reject AbortError）。
        } else if (body_overflow) {
            error = "response body exceeds " + std::to_string(kMaxFetchBody) + " bytes";
        } else if (res != CURLE_OK) {
            error = std::string(curl_easy_strerror(res));
        }
        auto sp = shared_from_this();  // 投递任务持引用，杜绝悬垂
        worker->post([sp] { sp->Deliver(); });
    }
};

// 响应头文本 → JS 对象（key 小写；重复 header 以 ", " 折叠；状态行跳过）。
JSValue HeadersToJS(JSContext* ctx, const std::string& raw) {
    std::map<std::string, std::string> merged;
    size_t pos = 0;
    while (pos < raw.size()) {
        size_t nl = raw.find('\n', pos);
        std::string line = raw.substr(pos, (nl == std::string::npos) ? std::string::npos : nl - pos);
        pos = (nl == std::string::npos) ? raw.size() : nl + 1;
        if (!line.empty() && line.back() == '\r') line.pop_back();
        if (line.empty() || line.rfind("HTTP/", 0) == 0) continue;  // 状态行（含 1xx 中间响应）
        auto colon = line.find(':');
        if (colon == std::string::npos) continue;
        std::string k = line.substr(0, colon);
        std::transform(k.begin(), k.end(), k.begin(),
                       [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
        size_t vs = colon + 1;
        while (vs < line.size() && (line[vs] == ' ' || line[vs] == '\t')) vs++;
        size_t ve = line.size();
        while (ve > vs && (line[ve - 1] == ' ' || line[ve - 1] == '\t')) ve--;
        std::string v = line.substr(vs, ve - vs);
        auto it = merged.find(k);
        if (it == merged.end()) {
            merged.emplace(std::move(k), std::move(v));
        } else {
            it->second += ", " + v;
        }
    }
    JSValue o = JS_NewObject(ctx);
    for (auto& [k, v] : merged) {
        JS_SetPropertyStr(ctx, o, k.c_str(), JS_NewString(ctx, v.c_str()));
    }
    return o;
}

// ---- sse：原始帧异步迭代器（LlmStream 同构，去 provider 适配器、yield 原始帧）----

struct NetSse : std::enable_shared_from_this<NetSse> {
    Worker* worker = nullptr;
    Session* session = nullptr;
    JSContext* ctx = nullptr;
    NetRequest req;

    std::thread thread;
    std::atomic<bool> cancelled{false};
    std::atomic<bool> finished{false};
    bool flushed = false;        // 终态（含错误）已投喂解析器
    bool error_delivered = false;
    bool ended = false;
    std::string error;           // transport / HTTP >= 400 错误（reject 面）
    std::string raw_body;        // 非 SSE / 错误响应体片段（诊断）
    long http_code = 0;

    std::mutex mu;
    std::condition_variable cv;
    std::deque<std::string> raw;                 // 后台 → loop（有界；背压在此）
    static constexpr size_t kMaxRaw = 64;
    std::deque<llm::SseFrame> frames;            // loop 内解析结果（有界）
    static constexpr size_t kMaxFrames = 256;
    llm::SseParser parser;                       // 复用通用 SSE 帧解析器
    PendingPromise* pending_next = nullptr;

    void PullAndDeliver();
    void Cancel();
    void MaybeEnd() {
        if (!ended && finished.load() && flushed && frames.empty() && !pending_next) {
            ended = true;
            worker->StreamEnd();
        }
    }
};

void NetSse::PullAndDeliver() {
    std::deque<std::string> chunks;
    {
        std::lock_guard<std::mutex> lk(mu);
        while (!raw.empty() && frames.size() < kMaxFrames) {
            chunks.push_back(std::move(raw.front()));
            raw.pop_front();
        }
        cv.notify_all();  // 解除生产者背压
    }
    for (auto& c : chunks) {
        // SseParser::Feed 目标为 vector；本地解析后并入有界 deque（消费序 = 帧序）
        std::vector<llm::SseFrame> got;
        parser.Feed(c, &got);
        for (auto& f : got) frames.push_back(std::move(f));
    }
    if (finished.load() && raw.empty() && !flushed) {
        std::vector<llm::SseFrame> got;
        parser.Flush(&got);
        for (auto& f : got) frames.push_back(std::move(f));
        flushed = true;
    }
    if (pending_next) {
        PendingPromise* pp = pending_next;
        if (!frames.empty()) {
            llm::SseFrame f = std::move(frames.front());
            frames.pop_front();
            pending_next = nullptr;
            JSValue v = JS_NewObject(ctx);
            JS_SetPropertyStr(ctx, v, "event", JS_NewString(ctx, f.event.c_str()));
            JS_SetPropertyStr(ctx, v, "data", JS_NewString(ctx, f.data.c_str()));
            ResolveOnWorker(pp, IterResult(ctx, v, false));
        } else if (flushed && !error.empty() && !error_delivered) {
            // 终态错误：以 reject 面交给 for await（可捕获）；后续 next() → done
            pending_next = nullptr;
            error_delivered = true;
            RejectOnWorker(pp, PlainError(ctx, "net.sse: " + error));
        } else if (flushed) {
            pending_next = nullptr;
            ResolveOnWorker(pp, IterResult(ctx, JS_UNDEFINED, true));
        }
    }
    MaybeEnd();
}

void NetSse::Cancel() {
    cancelled.store(true);
    cv.notify_all();
    if (pending_next) {
        PendingPromise* pp = pending_next;
        pending_next = nullptr;
        RejectOnWorker(pp, PlainError(ctx, "net.sse: aborted"));
    }
    MaybeEnd();
}

size_t SseWriteCb(char* ptr, size_t size, size_t nmemb, void* ud) {
    auto* s = static_cast<NetSse*>(ud);
    size_t n = size * nmemb;
    std::unique_lock<std::mutex> lk(s->mu);
    s->cv.wait(lk, [s] { return s->raw.size() < NetSse::kMaxRaw || s->cancelled.load(); });
    if (s->cancelled.load()) return 0;  // 中止传输
    s->raw.emplace_back(ptr, n);
    if (s->raw_body.size() < 4096)
        s->raw_body.append(ptr, std::min(n, static_cast<size_t>(4096) - s->raw_body.size()));
    lk.unlock();
    auto sp = s->shared_from_this();  // 投递任务持引用，杜绝悬垂
    s->worker->post([sp] { sp->PullAndDeliver(); });
    return n;
}

int SseProgressCb(void* ud, curl_off_t, curl_off_t, curl_off_t, curl_off_t) {
    auto* s = static_cast<NetSse*>(ud);
    return s->cancelled.load() ? 1 : 0;
}

void SseCurlRun(std::shared_ptr<NetSse> s) {
    CURL* curl = curl_easy_init();
    if (!curl) {
        s->error = "curl_easy_init failed";
        s->finished.store(true);
        s->worker->post([s] { s->PullAndDeliver(); });
        return;
    }
    curl_slist* hdrs = nullptr;
    for (auto& h : s->req.headers) hdrs = curl_slist_append(hdrs, h.c_str());
    curl_easy_setopt(curl, CURLOPT_URL, s->req.url.c_str());
    if (!s->req.body.empty()) {
        curl_easy_setopt(curl, CURLOPT_POST, 1L);
        curl_easy_setopt(curl, CURLOPT_POSTFIELDS, s->req.body.c_str());
        curl_easy_setopt(curl, CURLOPT_POSTFIELDSIZE, static_cast<long>(s->req.body.size()));
    }
    if (!s->req.method.empty()) curl_easy_setopt(curl, CURLOPT_CUSTOMREQUEST, s->req.method.c_str());
    curl_easy_setopt(curl, CURLOPT_HTTPHEADER, hdrs);
    curl_easy_setopt(curl, CURLOPT_WRITEFUNCTION, SseWriteCb);
    curl_easy_setopt(curl, CURLOPT_WRITEDATA, s.get());
    curl_easy_setopt(curl, CURLOPT_XFERINFOFUNCTION, SseProgressCb);
    curl_easy_setopt(curl, CURLOPT_XFERINFODATA, s.get());
    curl_easy_setopt(curl, CURLOPT_NOPROGRESS, 0L);
    curl_easy_setopt(curl, CURLOPT_FOLLOWLOCATION, 1L);
    // 长活流不设总超时；低速熔断识别死链（持续 300s 几乎无字节 → 断开 → reject）
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_LIMIT, 1L);
    curl_easy_setopt(curl, CURLOPT_LOW_SPEED_TIME, 300L);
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

// ---- JS 绑定（sse 迭代器）----
NetSse* SseOf(JSContext* ctx, JSValueConst v) {
    const JSClassID id = RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::NetSse);
    return boundary::quickjs::borrowShared<NetSse>(v, id);
}

JSValue SseNext(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    NetSse* s = SseOf(ctx, this_val);
    if (!s) return JS_ThrowTypeError(ctx, "stream released");
    if (!s->frames.empty()) {
        llm::SseFrame f = std::move(s->frames.front());
        s->frames.pop_front();
        JSValue v = JS_NewObject(ctx);
        JS_SetPropertyStr(ctx, v, "event", JS_NewString(ctx, f.event.c_str()));
        JS_SetPropertyStr(ctx, v, "data", JS_NewString(ctx, f.data.c_str()));
        JSValue result = IterResult(ctx, v, false);
        s->PullAndDeliver();  // 消费后补充（背压释放）
        return ResolvedPromise(ctx, result);
    }
    if (s->error_delivered) return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
    if (!s->error.empty() && s->flushed) {
        s->error_delivered = true;
        return JS_Throw(ctx, PlainError(ctx, "net.sse: " + s->error));
    }
    if (s->flushed) return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
    JSValue funcs[2];
    JSValue promise = JS_NewPromiseCapability(ctx, funcs);
    auto* pp = boundary::ffi::createCallbackState<PendingPromise>();
    pp->ctx = ctx;
    pp->resolve = funcs[0];
    pp->reject = funcs[1];
    pp->session = s->session;
    s->session->IncPending();
    s->pending_next = pp;
    return promise;
}

JSValue SseCancel(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    NetSse* s = SseOf(ctx, this_val);
    if (s) s->Cancel();
    return JS_UNDEFINED;
}

JSValue SseReturn(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    NetSse* s = SseOf(ctx, this_val);
    if (s) s->Cancel();  // for await break → 关闭连接
    return ResolvedPromise(ctx, IterResult(ctx, JS_UNDEFINED, true));
}

JSValue SseIter(JSContext* ctx, JSValueConst this_val, int, JSValueConst*) {
    return JS_DupValue(ctx, this_val);
}

void SseFinalizer(JSRuntime* rt, JSValueConst val) {
    const JSClassID id = RuntimeClassId(rt, HarnessClassSlot::NetSse);
    auto sp = boundary::quickjs::takeShared<NetSse>(val, id);
    if (!sp) return;
    NetSse* s = sp.get();
    s->cancelled.store(true);
    s->cv.notify_all();
    if (s->thread.joinable()) s->thread.join();  // 等后台退出（已取消，秒级）
    if (s->pending_next) {
        JS_FreeValue(s->ctx, s->pending_next->resolve);
        JS_FreeValue(s->ctx, s->pending_next->reject);
        s->session->DecPending();
        boundary::ffi::destroyCallbackState(s->pending_next);
        s->pending_next = nullptr;
    }
    if (!s->ended) {
        s->ended = true;
        s->worker->StreamEnd();
    }
    // sp 析构释放引用；投递任务仍持有的引用保证任务安全跑完。
}

// ---- 导出：fetch / sse ----
// options：{url: string, method?: string, headers?: string[]（"K: V" 每条）, body?: string, signal?}。
bool ReadRequest(JSContext* ctx, JSValueConst arg, NetRequest* req) {
    if (!JS_IsObject(arg)) {
        JS_ThrowTypeError(ctx, "net: request must be an object {url, method?, headers?, body?}");
        return false;
    }
    JSValue url = JS_GetPropertyStr(ctx, arg, "url");
    size_t ulen = 0;
    const char* u = JS_IsString(url) ? JS_ToCStringLen(ctx, &ulen, url) : nullptr;
    if (!u || ulen == 0) {
        JS_FreeCString(ctx, u);
        JS_FreeValue(ctx, url);
        JS_ThrowTypeError(ctx, "net: url (non-empty string) required");
        return false;
    }
    req->url.assign(u, ulen);
    JS_FreeCString(ctx, u);
    JS_FreeValue(ctx, url);

    JSValue method = JS_GetPropertyStr(ctx, arg, "method");
    if (!JS_IsUndefined(method) && !JS_IsNull(method)) {
        size_t mlen = 0;
        const char* m = JS_ToCStringLen(ctx, &mlen, method);
        if (!m) {
            JS_FreeValue(ctx, method);
            return false;
        }
        req->method.assign(m, mlen);
        JS_FreeCString(ctx, m);
    }
    JS_FreeValue(ctx, method);

    // headers：数组 of "K: V"（libcurl 形状，稳健有序；缺冒号即刻报错）
    JSValue harr = JS_GetPropertyStr(ctx, arg, "headers");
    if (!JS_IsUndefined(harr) && !JS_IsNull(harr)) {
        if (!JS_IsObject(harr)) {
            JS_FreeValue(ctx, harr);
            JS_ThrowTypeError(ctx, "net: headers must be an array of \"Name: value\" strings");
            return false;
        }
        JSValue lenv = JS_GetPropertyStr(ctx, harr, "length");
        int len = 0;
        JS_ToInt32(ctx, &len, lenv);
        JS_FreeValue(ctx, lenv);
        for (int i = 0; i < len; i++) {
            JSValue item = JS_GetPropertyUint32(ctx, harr, static_cast<uint32_t>(i));
            size_t ilen = 0;
            const char* h = JS_ToCStringLen(ctx, &ilen, item);
            JS_FreeValue(ctx, item);
            if (!h) {
                JS_FreeValue(ctx, harr);
                return false;
            }
            if (!std::strchr(h, ':')) {
                std::string msg = std::string("net: header entry must be \"Name: value\", got: ") +
                                  h;
                JS_FreeCString(ctx, h);
                JS_FreeValue(ctx, harr);
                JS_ThrowTypeError(ctx, "%s", msg.c_str());
                return false;
            }
            req->headers.emplace_back(h, ilen);
            JS_FreeCString(ctx, h);
        }
    }
    JS_FreeValue(ctx, harr);

    JSValue body = JS_GetPropertyStr(ctx, arg, "body");
    if (!JS_IsUndefined(body) && !JS_IsNull(body)) {
        size_t blen = 0;
        const char* b = JS_ToCStringLen(ctx, &blen, body);
        if (!b) {
            JS_FreeValue(ctx, body);
            return false;
        }
        req->body.assign(b, blen);
        JS_FreeCString(ctx, b);
    }
    JS_FreeValue(ctx, body);

    // 可选取消信号（M13-a 形状）：AbortSignal → 共享 AbortState；显式非 AbortSignal → TypeError。
    JSValue signal = JS_GetPropertyStr(ctx, arg, "signal");
    if (!JS_IsUndefined(signal) && !JS_IsNull(signal)) {
        AbortStatePtr state = AbortStateOf(ctx, signal);
        JS_FreeValue(ctx, signal);
        if (!state) {
            JS_ThrowTypeError(ctx, "net: signal must be an AbortSignal");
            return false;
        }
        req->signal = std::move(state);
    } else {
        JS_FreeValue(ctx, signal);
    }
    return true;
}

JSValue NetFetchFn(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "net.fetch(req) requires req");
    Session* sess = boundary::quickjs::contextOpaque<Session>(ctx);
    auto job = std::make_shared<NetFetch>();
    job->worker = sess->worker;
    job->ctx = ctx;
    if (!ReadRequest(ctx, argv[0], &job->req)) return JS_EXCEPTION;
    return BridgeAsync(ctx, [job](PendingPromise* pp) {
        job->pp = pp;
        job->worker->StreamBegin();  // 撑住事件循环直到落定（std::thread 非 uv 句柄）
        auto started = boundary::startThread([job] { job->Run(); });
        if (started) {
            job->thread = std::move(*started);
        } else {
            job->error = "cannot start worker thread";
            auto sp = job;  // 起线程失败也要收尾落定
            job->worker->post([sp] { sp->Deliver(); });
        }
    });
}

JSValue NetSseFn(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    if (argc < 1) return JS_ThrowTypeError(ctx, "net.sse(req) requires req");
    Session* sess = boundary::quickjs::contextOpaque<Session>(ctx);
    auto s = std::make_shared<NetSse>();
    s->worker = sess->worker;
    s->session = sess;
    s->ctx = ctx;
    if (!ReadRequest(ctx, argv[0], &s->req)) return JS_EXCEPTION;

    JSValue obj = JS_NewObjectClass(ctx, RuntimeClassId(JS_GetRuntime(ctx), HarnessClassSlot::NetSse));
    boundary::quickjs::attachShared<NetSse>(obj, s);
    JS_SetPropertyStr(ctx, obj, "next", JS_NewCFunction(ctx, SseNext, "next", 0));
    JS_SetPropertyStr(ctx, obj, "cancel", JS_NewCFunction(ctx, SseCancel, "cancel", 0));
    JS_SetPropertyStr(ctx, obj, "return", JS_NewCFunction(ctx, SseReturn, "return", 0));
    JSValue sym = JS_GetGlobalObject(ctx);
    JSValue Symbol = JS_GetPropertyStr(ctx, sym, "Symbol");
    JSValue asyncIter = JS_GetPropertyStr(ctx, Symbol, "asyncIterator");
    const JSAtom iter_atom = JS_ValueToAtom(ctx, asyncIter);
    if (iter_atom != JS_ATOM_NULL) {
        JSValue iter_fn = JS_NewCFunction(ctx, SseIter, "[Symbol.asyncIterator]", 0);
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
    auto started = boundary::startThread([s] { SseCurlRun(s); });
    if (started) {
        s->thread = std::move(*started);
    } else {
        s->error = "cannot start worker thread";
        s->finished.store(true);
        s->worker->post([s] { s->PullAndDeliver(); });
    }
    return obj;
}

int NetInit(JSContext* ctx, JSModuleDef* m) {
    JS_SetModuleExport(ctx, m, "fetch", JS_NewCFunction(ctx, NetFetchFn, "fetch", 1));
    JS_SetModuleExport(ctx, m, "sse", JS_NewCFunction(ctx, NetSseFn, "sse", 1));
    return 0;
}

}  // namespace

void RegisterNetClass(JSRuntime* rt) {
    static std::once_flag curl_once;
    std::call_once(curl_once, [] { curl_global_init(CURL_GLOBAL_DEFAULT); });
    JSClassDef def{};
    def.class_name = "NetSse";
    def.finalizer = SseFinalizer;
    (void)RegisterRuntimeClass(rt, HarnessClassSlot::NetSse, &def);
}

JSModuleDef* LoadNetModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, NetInit);
    if (!m) return nullptr;
    JS_AddModuleExport(ctx, m, "fetch");
    JS_AddModuleExport(ctx, m, "sse");
    return m;
}

}  // namespace harness
