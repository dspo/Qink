// engine:obs focused 自测（M8-a）：span 模型/嵌套父上下文 + metrics + OTLP/JSON 导出。
// 经 `harness run tests/obs_selftest.js` 执行（ctest obs / e2e_test.py 断言）。
// 结果以 {"kind":"obsselftest",...} raw JSON 写 stdout（engine:runtime.print）。
// HARNESS_OTEL_FILE 配置时 exportTelemetry() 与会话结束均向文件追加 OTLP 文档，
// e2e 侧按行解析验证落盘形状（本文件只断言返回值 + 进程内指标）。
import {
  currentSpanId,
  currentTraceId,
  endSpan,
  exportTelemetry,
  gauge,
  inc,
  metricsSnapshot,
  observe,
  startSpan,
} from "engine:obs";
import { print, sleep } from "engine:runtime";

const failures = [];
function check(name, cond) {
  if (!cond) failures.push(name);
}

const TRACE_RE = /^[0-9a-f]{32}$/;
const SPAN_RE = /^[0-9a-f]{16}$/;

function attrsOf(items) {
  const out = {};
  for (const a of items || []) {
    out[a.key] = a.value && (a.value.stringValue ?? a.value.intValue ?? a.value.doubleValue);
  }
  return out;
}

async function main() {
  // ---- TraceID / 会话根 span ----
  const trace = currentTraceId();
  check("trace_shape", TRACE_RE.test(trace));
  const root = currentSpanId();
  check("session_root", typeof root === "string" && SPAN_RE.test(root));

  // ---- 嵌套 span（隐式父 = 活动栈顶）----
  const outer = startSpan("test.outer", { k: "v", n: 1 });
  const inner = startSpan("test.inner", { deep: true });
  check("span_ids", SPAN_RE.test(outer) && SPAN_RE.test(inner) && outer !== inner);
  check("implicit_parent", currentSpanId() === inner);
  check("end_inner", endSpan(inner, { done: "yes" }, "ok") === true);
  check("end_inner_idempotent", endSpan(inner, {}, "ok") === false);
  check("current_restored", currentSpanId() === outer);
  check("end_outer", endSpan(outer) === true);
  check("current_root", currentSpanId() === root);

  // ---- 显式父：并发兄弟 span；错误状态 ----
  const sibA = startSpan("test.sibling.a", {}, outer);
  const sibB = startSpan("test.sibling.b", {}, outer);
  endSpan(sibA);
  endSpan(sibB);
  const errSpan = startSpan("test.error");
  endSpan(errSpan, { reason: "boom" }, "error");
  check("end_unknown", endSpan("0000000000000000") === false);
  let badNameThrew = false;
  try {
    startSpan(42);
  } catch {
    badNameThrew = true;
  }
  check("bad_name_throws", badNameThrew);

  // ---- metrics：counter / gauge / histogram snapshot ----
  inc("obs.test_counter");
  inc("obs.test_counter", 2);
  inc("obs.test_counter", -5); // 负数忽略（counter 单调）
  gauge("obs.test_gauge", 42);
  observe("obs.test_hist", 5);
  observe("obs.test_hist", 15);
  await sleep(1); // 触发定时器 → worker.event_loop_lag_ms hist
  const snap = metricsSnapshot();
  const hist = snap.histograms["obs.test_hist"];
  const lag = snap.histograms["worker.event_loop_lag_ms"];
  check("counter_snapshot", snap.counters["obs.test_counter"] === 3);
  check("gauge_snapshot", snap.gauges["obs.test_gauge"] === 42);
  check("hist_snapshot", hist && hist.count === 2 && hist.sum === 20 && hist.min === 5 && hist.max === 15);
  check("active_sessions_gauge", snap.gauges["session.active_count"] >= 1);
  check("event_loop_lag", lag && lag.count >= 1 && lag.max >= 0);

  // ---- OTLP 导出（span 树 + metrics）----
  const docText = exportTelemetry();
  let doc = null;
  try {
    doc = JSON.parse(docText);
  } catch {
    check("otlp_json_parse", false);
  }
  check("otlp_json_parse", doc !== null);
  if (doc === null) return { trace, root, outer, inner };

  const resourceSpans = doc.resourceSpans || [];
  const scopeSpans = resourceSpans[0]?.scopeSpans || [];
  const spans = scopeSpans[0]?.spans || [];
  const byName = {};
  for (const s of spans) byName[s.name] = s;

  const outerSpan = byName["test.outer"];
  const innerSpan = byName["test.inner"];
  const siblingA = byName["test.sibling.a"];
  const errorSpan = byName["test.error"];
  const sessionSpan = byName["session"];

  check("span_presence", !!outerSpan && !!innerSpan && !!siblingA && !!errorSpan && !!sessionSpan);
  if (outerSpan && innerSpan) {
    check("span_trace_id", outerSpan.traceId === trace && innerSpan.traceId === trace);
    check("span_ids_shape", SPAN_RE.test(outerSpan.spanId) && SPAN_RE.test(innerSpan.spanId));
    check("span_parent", innerSpan.parentSpanId === outerSpan.spanId);
    check(
      "span_timestamps",
      typeof outerSpan.startTimeUnixNano === "string" &&
        typeof outerSpan.endTimeUnixNano === "string" &&
        Number(outerSpan.startTimeUnixNano) > 0 &&
        Number(outerSpan.endTimeUnixNano) >= Number(outerSpan.startTimeUnixNano),
    );
    const oa = attrsOf(outerSpan.attributes);
    const ia = attrsOf(innerSpan.attributes);
    check("span_attributes", oa.k === "v" && oa.n === "1" && ia.deep === "true" && ia.done === "yes");
    check("span_status_ok", outerSpan.status?.code === 1 && innerSpan.status?.code === 1);
    check("span_status_error", errorSpan && errorSpan.status?.code === 2);
    check("span_explicit_parent", siblingA && siblingA.parentSpanId === outerSpan.spanId);
    check("session_span", sessionSpan && sessionSpan.parentSpanId === undefined);
  }

  const resourceMetrics = doc.resourceMetrics || [];
  const metrics = resourceMetrics[0]?.scopeMetrics?.[0]?.metrics || [];
  const metricByName = {};
  for (const m of metrics) metricByName[m.name] = m;
  const c = metricByName["obs.test_counter"];
  const g = metricByName["obs.test_gauge"];
  const h = metricByName["obs.test_hist"];
  const ms = metricByName["worker.event_loop_lag_ms"];
  check("otlp_counter", c && c.sum && c.sum.isMonotonic === true && c.sum.dataPoints[0].asInt === "3");
  check("otlp_gauge", g && g.gauge && g.gauge.dataPoints[0].asInt === "42");
  check(
    "otlp_histogram",
    h &&
      h.histogram &&
      h.histogram.dataPoints[0].count === "2" &&
      h.histogram.dataPoints[0].sum === 20 &&
      h.histogram.dataPoints[0].min === 5 &&
      h.histogram.dataPoints[0].max === 15 &&
      h.histogram.dataPoints[0].explicitBounds.length === 12,
  );
  check("otlp_event_loop_lag", !!ms && ms.histogram.dataPoints[0].count !== "0");
  const resourceAttrs = attrsOf(resourceSpans[0]?.resource?.attributes);
  check("otlp_resource", resourceAttrs["service.name"] === "thinking.js" && resourceAttrs["session.id"] !== undefined);

  return {
    trace,
    root,
    outer,
    inner,
    spanCount: spans.length,
    spanNames: spans.map((s) => s.name),
    metricNames: metrics.map((m) => m.name),
  };
}

const info = await main();
const out = {
  kind: "obsselftest",
  ok: failures.length === 0,
  failures,
  traceIdShape: TRACE_RE.test(info.trace || ""),
  sessionRoot: typeof info.root === "string" && SPAN_RE.test(info.root),
  spanCount: info.spanCount || 0,
  spanNames: info.spanNames || [],
  metricNames: info.metricNames || [],
  ...Object.fromEntries(failures.map((f) => [f, false])),
};
print(JSON.stringify(out));
