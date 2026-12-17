// 可观测性核心：分布式 trace（span 树）+ metrics + OTLP 兼容导出。architecture.md §9。
//
// 设计要点：
//  - TraceID 32 hex（OTel 16 字节），SpanID 16 hex（OTel 8 字节），均为小写 hex；
//  - Tracer 按 Session 持有（Session::tracer），只在会话所属 Worker 线程（loop 线程）访问，
//    无锁；Span 树靠显式 parentSpanId + 活动栈支持隐式嵌套；
//  - Metrics 进程级单例（多 Worker 共享，互斥保护），支持 counter / gauge / histogram；
//  - OTLP 导出为手写 JSON（resourceSpans/scopeSpans + resourceMetrics/scopeMetrics），
//    零第三方依赖；HARNESS_OTEL_FILE 配置时在会话结束（或显式 exportTelemetry）追加
//    一行 JSON 文档（同一文件可含多会话文档，消费方按行解析）。
//  - 默认不落盘：未配置环境变量时仅保留内存数据，行为与观测特性引入前一致。
#pragma once

#include <array>
#include <cstdint>
#include <map>
#include <mutex>
#include <string>
#include <string_view>
#include <vector>

namespace harness::obs {

// OTel 资源/作用域常量（导出文档中的稳定标识）。
inline constexpr std::string_view kServiceName = "thinking.js";
inline constexpr std::string_view kScopeName = "thinking.js.harness";
inline constexpr std::string_view kScopeVersion = "0.1.0";
inline constexpr std::string_view kSdkName = "thinking.js.harness";
inline constexpr std::string_view kSdkVersion = "0.1.0";
// 配置了该环境变量时，会话结束与 exportTelemetry() 均向文件追加一行 OTLP JSON。
inline constexpr std::string_view kOtelFileEnv = "HARNESS_OTEL_FILE";

// ---- ID / 时钟 ----

// 生成 32 hex TraceID（OTel 16 字节；线程安全，池模式多会话并发创建）。
[[nodiscard]] std::string NewTraceId();
// 生成 16 hex SpanID（OTel 8 字节；线程安全）。
[[nodiscard]] std::string NewSpanId();
// 墙上时钟毫秒 / 纳秒（Unix epoch）。
[[nodiscard]] int64_t UnixMillis();
[[nodiscard]] int64_t UnixNanos();
// 进程启动时刻（Unix 纳秒）：OTLP 指标 dataPoint 的 startTimeUnixNano。
[[nodiscard]] int64_t ProcessStartNanos();

// Span 属性（字符串化；OTLP stringValue）。
using Attributes = std::map<std::string, std::string>;

// ---- Span 模型（architecture.md §9.1）----
struct Span {
    std::string trace_id;
    std::string span_id;
    std::string parent_span_id;  // 空 = 根 span
    std::string name;
    int64_t start_ms = 0;
    int64_t end_ms = 0;
    Attributes attributes;
    std::string status = "unset";  // unset | ok | error（OTLP code 0/1/2）
    bool ended = false;
};

// 每会话 tracer：span 全是会话 trace_id；活动栈提供隐式父上下文（最近未结束 span）。
// 线程约束：只在会话所属 loop 线程调用（JS 单线程 + C++ 回调同线程）。
class Tracer {
public:
    // 绑定会话 trace_id（create_context 时调用；重复调用会重置状态）。
    void begin(std::string trace_id);
    // 开启 span：parent_span_id 非空则显式指定父，否则取活动栈顶；返回 span_id。
    std::string start_span(std::string name, Attributes attributes = {},
                           std::string parent_span_id = {});
    // 结束 span：追加属性 + 状态；未知/已结束 id 返回 false。
    bool end_span(std::string_view span_id, Attributes attributes = {}, std::string status = "ok");
    // 结束全部未结束 span（会话异常收尾：agent loop 抛错/中断时不留悬空 span）。
    void end_open_spans(std::string status);

    [[nodiscard]] const std::string &trace_id() const { return trace_id_; }
    // 活动栈顶 span（隐式父）；无活动 span → 空串。
    [[nodiscard]] std::string current_span_id() const;
    // 首个 span（会话根 "session"）id；供 session.destroy 显式挂根。
    [[nodiscard]] std::string root_span_id() const;
    [[nodiscard]] const std::vector<Span> &spans() const { return spans_; }
    [[nodiscard]] bool empty() const { return spans_.empty(); }

private:
    [[nodiscard]] Span *find(std::string_view span_id);
    // 已完成 span 保留上限：长会话（7×24 agent）不无界增长；超限先淘汰最早完成的 span
    // （未结束 span 永不淘汰，保证 end/write 语义）。
    static constexpr size_t kMaxRetainedSpans = 10000;

    std::string trace_id_;
    std::vector<Span> spans_;
    std::vector<std::string> stack_;  // 活动 span id（start 压栈，end 摘除）
};

// ---- Metrics（architecture.md §9.2）----
// counter（只增）/ gauge（瞬时值）/ histogram（固定桶 + count/sum/min/max）。
class Metrics {
public:
    static Metrics &Instance();

    // counter：n 缺省 1；负数按 0 处理（counter 单调）。
    void inc(std::string_view name, double n = 1.0);
    // gauge：瞬时值覆盖。
    void gauge(std::string_view name, double value);
    // histogram：记录一次观测。
    void observe(std::string_view name, double value);

    // 会话活跃计数（session.active_count gauge 的唯一维护点，进程级）。
    void session_started();
    void session_ended();
    // 在途 Promise 计数（worker.pending_promises gauge；delta = +1/-1）。
    void pending_promises_changed(int delta);

    // JS metricsSnapshot() 形状：
    //   {"counters":{name:number},"gauges":{name:number},
    //    "histograms":{name:{"count":n,"sum":x,"min":a,"max":b}}}
    [[nodiscard]] std::string snapshot_json() const;

    // OTLP metrics 数组片段（resourceMetrics[0].scopeMetrics[0].metrics 内容）。
    // start_ns 为 dataPoint 起始时间；调用方传入进程启动时间。
    [[nodiscard]] std::string otlp_metrics_json(int64_t start_ns, int64_t now_ns) const;

private:
    struct Histogram {
        uint64_t count = 0;
        double sum = 0;
        double min = 0;
        double max = 0;
        bool has_value = false;
        std::vector<uint64_t> buckets;
    };
    static void ObserveLocked(Histogram *h, double value);

    mutable std::mutex mu_;
    std::map<std::string, double, std::less<>> counters_;
    std::map<std::string, double, std::less<>> gauges_;
    std::map<std::string, Histogram, std::less<>> histograms_;
    int active_sessions_ = 0;
    int pending_promises_ = 0;
};

// histogram 显式桶边界（毫秒语义，够覆盖 event_loop_lag / drain / bytecode load）。
inline constexpr std::array<double, 12> kHistogramBounds{1,   5,   10,   25,   50,   100,
                                                         250, 500, 1000, 2500, 5000, 10000};

// ---- OTLP 兼容导出（手写 JSON，零依赖）----

// 生成 OTLP/JSON 文档：resourceSpans（本会话 span 树）+ resourceMetrics（进程 metrics 快照）。
[[nodiscard]] std::string BuildOtlpJson(const Tracer &tracer, std::string_view session_id);

// 追加一行 JSON 文档到 HARNESS_OTEL_FILE 指定的文件（flock 跨进程/线程安全；文件缺失则创建）。
// 返回 false：未配置或 IO 失败。
bool ExportTelemetryToConfiguredFile(const Tracer &tracer, std::string_view session_id);
// 低层：追加到指定路径（open O_APPEND + flock + write + unlock）。
[[nodiscard]] bool AppendTelemetryFile(std::string_view path, std::string_view document);
// HARNESS_OTEL_FILE 值；空串 = 未配置。
[[nodiscard]] std::string OtelFilePathFromEnv();

}  // namespace harness::obs
