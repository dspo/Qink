// engine:obs 能力模块：span 生命周期 + metrics + OTLP 导出。architecture.md §9。
// JS API：
//   startSpan(name, attrs?, parentSpanId?) → spanId (16 hex)
//   endSpan(spanId, attrs?, status?) → boolean
//   currentTraceId() → 32 hex（会话 TraceID）
//   currentSpanId() → 活动栈顶 spanId（无 → undefined）
//   inc(name, n?) / gauge(name, value) / observe(name, value)
//   metricsSnapshot() → {counters, gauges, histograms}
//   exportTelemetry() → OTLP/JSON 字符串（HARNESS_OTEL_FILE 配置时同时追加落盘）
#include "harness/harness.h"

#include "harness/boundary/qjs.h"

#include <string>
#include <utility>

namespace harness {

namespace {

Session* Sess(JSContext* ctx) { return boundary::quickjs::contextOpaque<Session>(ctx); }

// JS 对象 → span 属性（字符串化；非字符串值走 ToCString，数字/布尔直观）。
obs::Attributes ToAttributes(JSContext* ctx, JSValueConst value) {
    obs::Attributes attrs;
    if (!JS_IsObject(value)) return attrs;
    JSPropertyEnum* tab = nullptr;
    uint32_t len = 0;
    if (JS_GetOwnPropertyNames(ctx, &tab, &len, value,
                               JS_GPN_STRING_MASK | JS_GPN_ENUM_ONLY) < 0) {
        JSValue exc = JS_GetException(ctx);
        JS_FreeValue(ctx, exc);
        return attrs;
    }
    for (uint32_t i = 0; i < len; ++i) {
        const char* key = JS_AtomToCString(ctx, tab[i].atom);
        JSValue item = JS_GetProperty(ctx, value, tab[i].atom);
        std::string text;
        if (!JS_IsUndefined(item) && !JS_IsNull(item)) {
            const char* s = JS_ToCString(ctx, item);
            if (s != nullptr) {
                text = s;
                JS_FreeCString(ctx, s);
            }
        }
        JS_FreeValue(ctx, item);
        if (key != nullptr) {
            attrs.emplace(key, std::move(text));
            JS_FreeCString(ctx, key);
        }
    }
    JS_FreePropertyEnum(ctx, tab, len);
    return attrs;
}

// 字符串参数校验：缺失/非字符串 → 抛 TypeError（可捕获）。
bool RequireString(JSContext* ctx, const char* func, int argc, JSValueConst* argv,
                   std::string* out) {
    if (argc < 1 || !JS_IsString(argv[0])) {
        JS_ThrowTypeError(ctx, "%s: name string required", func);
        return false;
    }
    *out = Stringify(ctx, argv[0]);
    return true;
}

JSValue ObsStartSpan(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    std::string name;
    if (!RequireString(ctx, "startSpan", argc, argv, &name)) return JS_EXCEPTION;
    obs::Attributes attrs = argc > 1 ? ToAttributes(ctx, argv[1]) : obs::Attributes{};
    std::string parent;
    if (argc > 2 && JS_IsString(argv[2])) parent = Stringify(ctx, argv[2]);
    std::string id =
        Sess(ctx)->tracer.start_span(std::move(name), std::move(attrs), std::move(parent));
    return JS_NewString(ctx, id.c_str());
}

JSValue ObsEndSpan(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    std::string id;
    if (!RequireString(ctx, "endSpan", argc, argv, &id)) return JS_EXCEPTION;
    obs::Attributes attrs = argc > 1 ? ToAttributes(ctx, argv[1]) : obs::Attributes{};
    std::string status = "ok";
    if (argc > 2 && !JS_IsUndefined(argv[2]) && !JS_IsNull(argv[2]))
        status = Stringify(ctx, argv[2]);
    const bool ok = Sess(ctx)->tracer.end_span(id, std::move(attrs), std::move(status));
    return JS_NewBool(ctx, ok);
}

JSValue ObsCurrentTraceId(JSContext* ctx, JSValueConst, int, JSValueConst*) {
    return JS_NewString(ctx, Sess(ctx)->tracer.trace_id().c_str());
}

JSValue ObsCurrentSpanId(JSContext* ctx, JSValueConst, int, JSValueConst*) {
    const std::string id = Sess(ctx)->tracer.current_span_id();
    return id.empty() ? JS_UNDEFINED : JS_NewString(ctx, id.c_str());
}

JSValue ObsInc(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    std::string name;
    if (!RequireString(ctx, "inc", argc, argv, &name)) return JS_EXCEPTION;
    double n = 1.0;
    if (argc > 1) JS_ToFloat64(ctx, &n, argv[1]);
    obs::Metrics::Instance().inc(name, n);
    return JS_UNDEFINED;
}

JSValue ObsGauge(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    std::string name;
    if (!RequireString(ctx, "gauge", argc, argv, &name)) return JS_EXCEPTION;
    double value = 0.0;
    if (argc < 2) return JS_ThrowTypeError(ctx, "gauge: value number required");
    JS_ToFloat64(ctx, &value, argv[1]);
    obs::Metrics::Instance().gauge(name, value);
    return JS_UNDEFINED;
}

JSValue ObsObserve(JSContext* ctx, JSValueConst, int argc, JSValueConst* argv) {
    std::string name;
    if (!RequireString(ctx, "observe", argc, argv, &name)) return JS_EXCEPTION;
    double value = 0.0;
    if (argc < 2) return JS_ThrowTypeError(ctx, "observe: value number required");
    JS_ToFloat64(ctx, &value, argv[1]);
    obs::Metrics::Instance().observe(name, value);
    return JS_UNDEFINED;
}

JSValue ObsMetricsSnapshot(JSContext* ctx, JSValueConst, int, JSValueConst*) {
    const std::string json = obs::Metrics::Instance().snapshot_json();
    return JS_ParseJSON(ctx, json.c_str(), json.size(), "<metrics>");
}

JSValue ObsExportTelemetry(JSContext* ctx, JSValueConst, int, JSValueConst*) {
    Session* s = Sess(ctx);
    const std::string doc = obs::BuildOtlpJson(s->tracer, s->id);
    const std::string path = obs::OtelFilePathFromEnv();
    if (!path.empty()) (void)obs::AppendTelemetryFile(path, doc);
    return JS_NewString(ctx, doc.c_str());
}

int ObsInit(JSContext* ctx, JSModuleDef* m) {
    JS_SetModuleExport(ctx, m, "startSpan", JS_NewCFunction(ctx, ObsStartSpan, "startSpan", 2));
    JS_SetModuleExport(ctx, m, "endSpan", JS_NewCFunction(ctx, ObsEndSpan, "endSpan", 2));
    JS_SetModuleExport(ctx, m, "currentTraceId",
                       JS_NewCFunction(ctx, ObsCurrentTraceId, "currentTraceId", 0));
    JS_SetModuleExport(ctx, m, "currentSpanId",
                       JS_NewCFunction(ctx, ObsCurrentSpanId, "currentSpanId", 0));
    JS_SetModuleExport(ctx, m, "inc", JS_NewCFunction(ctx, ObsInc, "inc", 2));
    JS_SetModuleExport(ctx, m, "gauge", JS_NewCFunction(ctx, ObsGauge, "gauge", 2));
    JS_SetModuleExport(ctx, m, "observe", JS_NewCFunction(ctx, ObsObserve, "observe", 2));
    JS_SetModuleExport(ctx, m, "metricsSnapshot",
                       JS_NewCFunction(ctx, ObsMetricsSnapshot, "metricsSnapshot", 0));
    JS_SetModuleExport(ctx, m, "exportTelemetry",
                       JS_NewCFunction(ctx, ObsExportTelemetry, "exportTelemetry", 0));
    return 0;
}

}  // namespace

JSModuleDef* LoadObsModule(JSContext* ctx, const char* name) {
    JSModuleDef* m = JS_NewCModule(ctx, name, ObsInit);
    if (!m) return nullptr;
    for (const char* export_name :
         {"startSpan", "endSpan", "currentTraceId", "currentSpanId", "inc", "gauge", "observe",
          "metricsSnapshot", "exportTelemetry"}) {
        JS_AddModuleExport(ctx, m, export_name);
    }
    return m;
}

}  // namespace harness
