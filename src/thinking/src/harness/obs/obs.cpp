// 可观测性核心实现：TraceID/SpanID、Tracer、Metrics、OTLP/JSON 导出。architecture.md §9。
#include "harness/obs/obs.h"

#include <fcntl.h>
#include <sys/file.h>
#include <unistd.h>

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstdio>
#include <cstdlib>
#include <format>
#include <random>
#include <ranges>
#include <utility>

namespace harness::obs {

namespace {

// ---- JSON 输出辅助（手写 OTLP JSON，零依赖）----

std::string JsonQuote(std::string_view s) {
    std::string out;
    out.reserve(s.size() + 2);
    out.push_back('"');
    for (const char ch : s) {
        const unsigned char c = static_cast<unsigned char>(ch);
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
                if (c < 0x20)
                    out += std::format("\\u{:04x}", static_cast<unsigned>(c));
                else
                    out.push_back(static_cast<char>(c));
        }
    }
    out.push_back('"');
    return out;
}

// JSON 数字：整数值按整数输出（避免 3.0），其余按最短可逆表示。
std::string JsonNumber(double v) {
    if (!std::isfinite(v)) return "0";
    if (v == std::trunc(v) && std::abs(v) < 9e15)
        return std::format("{}", static_cast<long long>(v));
    return std::format("{}", v);
}

// OTLP 标量 dataPoint 值：整数 → asInt 字符串，小数 → asDouble 数字。
void AppendOtlpNumber(std::string *outPtr, double v) {
    auto &out = *outPtr;
    if (std::isfinite(v) && v == std::trunc(v) && std::abs(v) < 9e15) {
        out += std::format("\"asInt\":\"{}\"", static_cast<long long>(v));
    } else {
        out += std::format("\"asDouble\":{}", JsonNumber(std::isfinite(v) ? v : 0.0));
    }
}

void AppendAttributes(std::string *outPtr, const Attributes &attrs) {
    auto &out = *outPtr;
    out += '[';
    bool first = true;
    for (const auto &[key, value] : attrs) {
        if (!first) out += ',';
        first = false;
        out += std::format("{{\"key\":{},\"value\":{{\"stringValue\":{}}}}}", JsonQuote(key),
                           JsonQuote(value));
    }
    out += ']';
}

void AppendResourceAttributes(std::string *outPtr, std::string_view session_id) {
    auto &out = *outPtr;
    out += '[';
    bool first = true;
    const auto put = [&out, &first](std::string_view key, std::string value) {
        if (!first) out += ',';
        first = false;
        out += std::format("{{\"key\":{},\"value\":{{\"stringValue\":{}}}}}", JsonQuote(key),
                           JsonQuote(value));
    };
    put("service.name", std::string(kServiceName));
    put("telemetry.sdk.name", std::string(kSdkName));
    put("telemetry.sdk.language", "cpp");
    put("telemetry.sdk.version", std::string(kSdkVersion));
    put("session.id", std::string(session_id));
    put("process.pid", std::to_string(static_cast<long long>(::getpid())));
    out += ']';
}

// OTLP status code：0 UNSET / 1 OK / 2 ERROR。
int OtlpStatusCode(std::string_view status) {
    if (status == "ok" || status == "OK") return 1;
    if (status == "error" || status == "ERROR") return 2;
    return 0;
}

// ---- 线程安全 ID 生成（池模式多线程创建会话）----

uint64_t NextRandom() {
    static std::mutex mu;
    static std::mt19937_64 rng{std::random_device{}()};
    std::scoped_lock lk(mu);
    return rng();
}

}  // namespace

std::string NewTraceId() { return std::format("{:016x}{:016x}", NextRandom(), NextRandom()); }

std::string NewSpanId() { return std::format("{:016x}", NextRandom()); }

int64_t UnixMillis() {
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

int64_t UnixNanos() {
    return std::chrono::duration_cast<std::chrono::nanoseconds>(
               std::chrono::system_clock::now().time_since_epoch())
        .count();
}

int64_t ProcessStartNanos() {
    static const int64_t start = UnixNanos();
    return start;
}

// ---- Tracer ----

void Tracer::begin(std::string trace_id) {
    trace_id_ = std::move(trace_id);
    spans_.clear();
    stack_.clear();
}

Span *Tracer::find(std::string_view span_id) {
    for (auto &s : spans_)
        if (s.span_id == span_id) return &s;
    return nullptr;
}

std::string Tracer::start_span(std::string name, Attributes attributes,
                               std::string parent_span_id) {
    // 长会话 span 保留上限（见头文件）：先淘汰最早完成的 span，未结束 span 保留。
    if (spans_.size() >= kMaxRetainedSpans) {
        const auto oldest_ended =
            std::find_if(spans_.begin(), spans_.end(), [](const Span &span) { return span.ended; });
        if (oldest_ended != spans_.end()) spans_.erase(oldest_ended);
    }
    Span s;
    s.trace_id = trace_id_;
    s.span_id = NewSpanId();
    s.parent_span_id = parent_span_id.empty() ? current_span_id() : std::move(parent_span_id);
    s.name = std::move(name);
    s.start_ms = UnixMillis();
    s.attributes = std::move(attributes);
    spans_.push_back(std::move(s));
    stack_.push_back(spans_.back().span_id);
    return spans_.back().span_id;
}

bool Tracer::end_span(std::string_view span_id, Attributes attributes, std::string status) {
    Span *s = find(span_id);
    if (s == nullptr || s->ended) return false;
    s->ended = true;
    s->end_ms = std::max(UnixMillis(), s->start_ms);
    for (auto &[k, v] : attributes) s->attributes.insert_or_assign(k, std::move(v));
    s->status = status.empty() ? "unset" : std::move(status);
    std::erase(stack_, std::string(span_id));
    return true;
}

void Tracer::end_open_spans(std::string status) {
    const int64_t now = UnixMillis();
    for (auto &span : std::views::reverse(spans_)) {
        if (span.ended) continue;
        span.ended = true;
        span.end_ms = std::max(now, span.start_ms);
        span.status = status.empty() ? "unset" : status;
    }
    stack_.clear();
}

std::string Tracer::current_span_id() const {
    return stack_.empty() ? std::string{} : stack_.back();
}

std::string Tracer::root_span_id() const {
    return spans_.empty() ? std::string{} : spans_.front().span_id;
}

// ---- Metrics ----

Metrics &Metrics::Instance() {
    static Metrics instance;
    return instance;
}

void Metrics::inc(std::string_view name, double n) {
    if (!std::isfinite(n) || n <= 0) return;
    std::scoped_lock lk(mu_);
    counters_[std::string(name)] += n;
}

void Metrics::gauge(std::string_view name, double value) {
    if (!std::isfinite(value)) return;
    std::scoped_lock lk(mu_);
    gauges_[std::string(name)] = value;
}

void Metrics::ObserveLocked(Histogram *hPtr, double value) {
    auto &h = *hPtr;
    if (h.buckets.size() != kHistogramBounds.size() + 1)
        h.buckets.assign(kHistogramBounds.size() + 1, 0);
    if (!h.has_value) {
        h.min = value;
        h.max = value;
        h.has_value = true;
    } else {
        h.min = std::min(h.min, value);
        h.max = std::max(h.max, value);
    }
    h.count += 1;
    h.sum += value;
    // OTLP 桶语义：bucketCounts[i] = 落在 (bounds[i-1], bounds[i]] 的观测数；
    // 末桶 = 大于最大界（非累积）。
    size_t idx = 0;
    while (idx < kHistogramBounds.size() && value > kHistogramBounds[idx]) ++idx;
    h.buckets[idx] += 1;
}

void Metrics::observe(std::string_view name, double value) {
    if (!std::isfinite(value)) return;
    std::scoped_lock lk(mu_);
    ObserveLocked(&histograms_[std::string(name)], value);
}

void Metrics::session_started() {
    std::scoped_lock lk(mu_);
    ++active_sessions_;
    gauges_["session.active_count"] = static_cast<double>(active_sessions_);
}

void Metrics::session_ended() {
    std::scoped_lock lk(mu_);
    if (active_sessions_ > 0) --active_sessions_;
    gauges_["session.active_count"] = static_cast<double>(active_sessions_);
}

void Metrics::pending_promises_changed(int delta) {
    std::scoped_lock lk(mu_);
    pending_promises_ = std::max(0, pending_promises_ + delta);
    gauges_["worker.pending_promises"] = static_cast<double>(pending_promises_);
}

std::string Metrics::snapshot_json() const {
    std::scoped_lock lk(mu_);
    std::string out;
    out += "{\"counters\":{";
    bool first = true;
    for (const auto &[name, value] : counters_) {
        if (!first) out += ',';
        first = false;
        out += std::format("{}:{}", JsonQuote(name), JsonNumber(value));
    }
    out += "},\"gauges\":{";
    first = true;
    for (const auto &[name, value] : gauges_) {
        if (!first) out += ',';
        first = false;
        out += std::format("{}:{}", JsonQuote(name), JsonNumber(value));
    }
    out += "},\"histograms\":{";
    first = true;
    for (const auto &[name, h] : histograms_) {
        if (!first) out += ',';
        first = false;
        out += std::format("{}:{{\"count\":{},\"sum\":{},\"min\":{},\"max\":{}}}", JsonQuote(name),
                           h.count, JsonNumber(h.sum), JsonNumber(h.has_value ? h.min : 0.0),
                           JsonNumber(h.has_value ? h.max : 0.0));
    }
    out += "}}";
    return out;
}

std::string Metrics::otlp_metrics_json(int64_t start_ns, int64_t now_ns) const {
    std::scoped_lock lk(mu_);
    std::string out;
    out += '[';
    bool first_metric = true;
    const auto metric_prefix = [&](std::string_view name) {
        if (!first_metric) out += ',';
        first_metric = false;
        out += std::format("{{\"name\":{},\"unit\":\"1\",", JsonQuote(name));
    };

    for (const auto &[name, value] : counters_) {
        metric_prefix(name);
        out += "\"sum\":{\"aggregationTemporality\":2,\"isMonotonic\":true,\"dataPoints\":[{";
        AppendOtlpNumber(&out, value);
        out += std::format(
            ",\"startTimeUnixNano\":\"{}\",\"timeUnixNano\":\"{}\","
            "\"attributes\":[]}}]}}}}",
            start_ns, now_ns);
    }
    for (const auto &[name, value] : gauges_) {
        metric_prefix(name);
        out += "\"gauge\":{\"dataPoints\":[{";
        AppendOtlpNumber(&out, value);
        out += std::format(",\"timeUnixNano\":\"{}\",\"attributes\":[]}}]}}}}", now_ns);
    }
    for (const auto &[name, h] : histograms_) {
        metric_prefix(name);
        out += "\"histogram\":{\"aggregationTemporality\":2,\"dataPoints\":[{";
        out += std::format("\"count\":\"{}\",\"sum\":{},", h.count, JsonNumber(h.sum));
        if (h.has_value)
            out += std::format("\"min\":{},\"max\":{},", JsonNumber(h.min), JsonNumber(h.max));
        out += "\"bucketCounts\":[";
        for (size_t i = 0; i < h.buckets.size(); ++i)
            out += std::format("{}\"{}\"", i == 0 ? "" : ",", h.buckets[i]);
        out += "],\"explicitBounds\":[";
        for (size_t i = 0; i < kHistogramBounds.size(); ++i)
            out += std::format("{}{}", i == 0 ? "" : ",", JsonNumber(kHistogramBounds[i]));
        out += std::format(
            "],\"startTimeUnixNano\":\"{}\",\"timeUnixNano\":\"{}\",\"attributes\":[]}}]}}}}",
            start_ns, now_ns);
    }
    out += ']';
    return out;
}

// ---- OTLP 导出 ----

std::string BuildOtlpJson(const Tracer &tracer, std::string_view session_id) {
    const int64_t now_ms = UnixMillis();
    const int64_t now_ns = now_ms * 1'000'000;
    const int64_t start_ns = std::min(ProcessStartNanos(), now_ns);

    std::string out;
    out += "{\"resourceSpans\":[{\"resource\":{\"attributes\":";
    AppendResourceAttributes(&out, session_id);
    out += "},\"scopeSpans\":[{\"scope\":";
    out += std::format("{{\"name\":{},\"version\":{}}},\"spans\":[", JsonQuote(kScopeName),
                       JsonQuote(kScopeVersion));
    bool first_span = true;
    for (const auto &s : tracer.spans()) {
        if (!first_span) out += ',';
        first_span = false;
        const int64_t end_ms = s.ended ? s.end_ms : now_ms;
        out += std::format("{{\"traceId\":\"{}\",\"spanId\":\"{}\"", s.trace_id, s.span_id);
        if (!s.parent_span_id.empty())
            out += std::format(",\"parentSpanId\":\"{}\"", s.parent_span_id);
        out += std::format(
            ",\"name\":{},\"kind\":1,\"startTimeUnixNano\":\"{}\",\"endTimeUnixNano\":\"{}\","
            "\"attributes\":",
            JsonQuote(s.name), s.start_ms * 1'000'000, std::max(end_ms, s.start_ms) * 1'000'000);
        AppendAttributes(&out, s.attributes);
        out += std::format(",\"status\":{{\"code\":{}}}}}", OtlpStatusCode(s.status));
    }
    out += "]}]}],\"resourceMetrics\":[{\"resource\":{\"attributes\":";
    AppendResourceAttributes(&out, session_id);
    out += "},\"scopeMetrics\":[{\"scope\":";
    out += std::format("{{\"name\":{},\"version\":{}}},\"metrics\":", JsonQuote(kScopeName),
                       JsonQuote(kScopeVersion));
    out += Metrics::Instance().otlp_metrics_json(start_ns, now_ns);
    out += "}]}]}";
    return out;
}

std::string OtelFilePathFromEnv() {
    const char *path = std::getenv(std::string(kOtelFileEnv).c_str());
    return path == nullptr ? std::string{} : std::string(path);
}

bool AppendTelemetryFile(std::string_view path, std::string_view document) {
    if (path.empty()) return false;
    const std::string p(path);
    const int fd = ::open(p.c_str(), O_WRONLY | O_CREAT | O_APPEND, 0644);
    if (fd < 0) return false;
    bool ok = ::flock(fd, LOCK_EX) == 0;
    if (ok) {
        std::string line(document);
        line.push_back('\n');
        size_t offset = 0;
        while (offset < line.size()) {
            const ssize_t n = ::write(fd, line.data() + offset, line.size() - offset);
            if (n <= 0) {
                ok = false;
                break;
            }
            offset += static_cast<size_t>(n);
        }
    }
    ::flock(fd, LOCK_UN);
    ::close(fd);
    return ok;
}

bool ExportTelemetryToConfiguredFile(const Tracer &tracer, std::string_view session_id) {
    const std::string path = OtelFilePathFromEnv();
    if (path.empty()) return false;
    return AppendTelemetryFile(path, BuildOtlpJson(tracer, session_id));
}

}  // namespace harness::obs
