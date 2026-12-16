// LLM 韧性纯函数自测（M11）：错误分类 / 退避曲线 / 上下文溢出探测。
// 经 `harness run tests/resilience_selftest.js` 执行（ctest resilience）；
// 结果以 {"kind":"selftest","suite":"resilience",...} raw JSON 写 stdout。
// 纯函数无引擎依赖：本文件只做断言，失败退出码非零（ctest 直接可见）。
import { exit, print } from "engine:runtime";
import {
  DEFAULT_RETRY_POLICY,
  classifyError,
  isContextOverflow,
  retryDelayMs,
} from "../business/resilience.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

// ---- 1. 错误分类：retryable / overflow / fatal ----

// overflow：上下文窗口超限信号（文案各异，全部归 overflow）
check("overflow_prompt_too_long", classifyError("prompt is too long: 210000 tokens > 200000") === "overflow");
check("overflow_context_length_exceeded", classifyError("context_length_exceeded") === "overflow");
check("overflow_maximum_context", classifyError("This model's maximum context length is 128000 tokens") === "overflow");
check("overflow_prompt_too_long_snake", classifyError("prompt_too_long") === "overflow");
check("overflow_token_limit", classifyError("token limit exceeded") === "overflow");
check("overflow_text_beats_400", classifyError("prompt is too long: 210000 tokens", 400) === "overflow");

// retryable：瞬态 HTTP 状态（408/409/429/500/502/503/529）
for (const status of [408, 409, 429, 500, 502, 503, 529]) {
  check("retryable_status_" + status, classifyError("request failed", status) === "retryable");
}
// retryable：文案信号（无状态码）
check("retryable_overloaded", classifyError("Overloaded") === "retryable");
check("retryable_rate_limit", classifyError("rate limit reached, please try again later") === "retryable");
check("retryable_econnreset", classifyError("read ECONNRESET") === "retryable");
check("retryable_socket", classifyError("socket hang up") === "retryable");
check("retryable_timeout", classifyError("Request timed out") === "retryable");
check("retryable_temporarily", classifyError("service temporarily unavailable") === "retryable");
check("retryable_http_text_503", classifyError('HTTP 503: {"type":"error","error":{"type":"overloaded_error"}}') === "retryable");

// fatal：429 + 配额/计费（重试不能恢复额度）；余额/账单文案同样 fatal
check("fatal_429_quota", classifyError("429 rate limit: insufficient credits", 429) === "fatal");
check("fatal_429_insufficient_quota", classifyError("insufficient_quota: you exceeded your current quota", 429) === "fatal");
check("fatal_credit_balance", classifyError("Your credit balance is too low to access the API") === "fatal");
check("fatal_billing", classifyError("billing hard limit reached") === "fatal");

// fatal：鉴权 / 无效请求 / 未知错误
check("fatal_auth_401", classifyError("invalid x-api-key", 401) === "fatal");
check("fatal_auth_403", classifyError("permission denied", 403) === "fatal");
check("fatal_invalid_400", classifyError("invalid_request_error: messages: field required", 400) === "fatal");
check("fatal_not_found_404", classifyError("Not Found", 404) === "fatal");
check("fatal_unknown_text", classifyError("anthropic error") === "fatal");
check("fatal_empty", classifyError("") === "fatal");

// ---- 2. 退避曲线：指数增长 + 上限 + Retry-After 下界 ----

const policy = { maxRetries: 5, baseDelayMs: 1000, maxDelayMs: 30000, jitter: false };
const expected = [1000, 2000, 4000, 8000, 16000, 30000]; // 第 6 次指数 32000 → 上限 30000
check(
  "delay_exponential_cap",
  expected.every((want, i) => retryDelayMs(i + 1, policy) === want),
);
check("delay_attempt_zero_clamped", retryDelayMs(0, policy) === 1000);
check("delay_attempt_negative_clamped", retryDelayMs(-3, policy) === 1000);
check("delay_retry_after_floor", retryDelayMs(1, policy, 5000) === 5000);
check("delay_retry_after_floor_later_attempt", retryDelayMs(2, policy, 5000) === 5000);
check("delay_retry_after_capped", retryDelayMs(1, policy, 60000) === 30000);
check("delay_retry_after_ignored_when_smaller", retryDelayMs(3, policy, 500) === 4000);
check("delay_retry_after_invalid", retryDelayMs(1, policy, -5) === 1000);

// jitter：只向下抖动（cap 的 50%–100%），且始终为整数、不超上限
const jitterPolicy = { ...DEFAULT_RETRY_POLICY };
check("default_policy_shape",
  DEFAULT_RETRY_POLICY.maxRetries === 5 && DEFAULT_RETRY_POLICY.baseDelayMs === 1000 &&
    DEFAULT_RETRY_POLICY.maxDelayMs === 30000 && DEFAULT_RETRY_POLICY.jitter === true);
let jitterOk = true;
for (let attempt = 1; attempt <= 8; attempt++) {
  const cap = Math.min(jitterPolicy.maxDelayMs, jitterPolicy.baseDelayMs * 2 ** (attempt - 1));
  for (let i = 0; i < 50; i++) {
    const d = retryDelayMs(attempt, jitterPolicy);
    if (!Number.isInteger(d) || d < cap * 0.5 || d > cap) jitterOk = false;
  }
}
check("delay_jitter_bounded", jitterOk);

// ---- 3. 上下文溢出探测：pattern + 静默 usage > window ----

check("overflow_pattern_true", isContextOverflow("prompt is too long") === true);
check("overflow_usage_true", isContextOverflow("ok", { input: 190000, cacheRead: 20000 }, 200000) === true);
check("overflow_usage_equal_false", isContextOverflow("ok", { input: 180000, cacheRead: 20000 }, 200000) === false);
check("overflow_usage_below_false", isContextOverflow("ok", { input: 100000, cacheRead: 50000 }, 200000) === false);
check("overflow_no_window_false", isContextOverflow("ok", { input: 999999, cacheRead: 0 }) === false);
check("overflow_quota_not_overflow", isContextOverflow("insufficient credits") === false);

// ---- 4. 结构化 errorType 分类（engine:llm Error 事件透传）----

check("retryable_error_type_network", classifyError("Couldn't connect to server", undefined, "network") === "retryable");
check("retryable_error_type_stream", classifyError("stream ended before terminal event", undefined, "stream") === "retryable");
check("fatal_error_type_protocol", classifyError("sse json parse: error", undefined, "protocol") === "fatal");
check("fatal_quota_beats_network", classifyError("insufficient credits", undefined, "network") === "fatal");
check("retryable_terminal_message_pattern", classifyError("stream ended before terminal event") === "retryable");
check("fatal_network_with_400_status", classifyError("bad request", 400, "network") === "fatal");

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "resilience",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);
