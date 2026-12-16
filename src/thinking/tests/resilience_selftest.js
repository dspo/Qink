// LLM 韧性纯函数自测（M11）：错误分类 / 退避曲线 / 上下文溢出探测。
// 经 `harness run tests/resilience_selftest.js` 执行（ctest resilience）；
// 结果以 {"kind":"selftest","suite":"resilience",...} raw JSON 写 stdout。
// 纯函数无引擎依赖：本文件只做断言，失败退出码非零（ctest 直接可见）。
import { exit, print } from "engine:runtime";
import {
  DEFAULT_RETRY_POLICY,
  PROVIDER_CODE_CLASS,
  STREAMED_OUTPUT_NOT_RETRIED,
  classifyError,
  errorMetaOf,
  extractProviderCodes,
  isCommittedOutputEvent,
  isContextOverflow,
  markStreamedOutput,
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

// ---- 5. 流级重试边界：已提交输出判定 / 错误打标（§20.3）----

// 首个非空 delta 或 toolcall_start 即已提交；message_start / usage / 空 delta 不算
check("committed_text_delta", isCommittedOutputEvent({ type: "text_delta", text: "a" }) === true);
check("committed_text_delta_empty", isCommittedOutputEvent({ type: "text_delta", text: "" }) === false);
check("committed_text_delta_undefined", isCommittedOutputEvent({ type: "text_delta" }) === false);
check("committed_thinking_delta", isCommittedOutputEvent({ type: "thinking_delta", text: "h" }) === true);
check("committed_toolcall_delta", isCommittedOutputEvent({ type: "toolcall_delta", text: "{" }) === true);
check("committed_toolcall_start", isCommittedOutputEvent({ type: "toolcall_start", text: "" }) === true);
check("not_committed_message_start", isCommittedOutputEvent({ type: "message_start" }) === false);
check("not_committed_usage", isCommittedOutputEvent({ type: "usage", text: "" }) === false);
check("not_committed_toolcall_end", isCommittedOutputEvent({ type: "toolcall_end", text: "" }) === false);
check("not_committed_error", isCommittedOutputEvent({ type: "error", text: "" }) === false);

// 打标：Error 就地（保留结构化字段 / 身份），message 加前缀且保留原文案
const original = Object.assign(new Error("stream ended before terminal event"), { errorType: "stream" });
const marked = markStreamedOutput(original);
check("mark_same_object", marked === original);
check("mark_flag_set", errorMetaOf(marked).streamedOutput === true && marked.streamedOutput === true);
check("mark_keeps_error_type", errorMetaOf(marked).errorType === "stream");
check("mark_message_prefixed",
  marked.message === STREAMED_OUTPUT_NOT_RETRIED + ": stream ended before terminal event");
check("mark_keeps_retryable_class", classifyError(marked.message, undefined, "stream") === "retryable");
check("mark_empty_message_uses_prefix_only", markStreamedOutput(new Error("")).message === STREAMED_OUTPUT_NOT_RETRIED);
// 非对象抛出值：包成 Error 再打标
const wrapped = markStreamedOutput("boom");
check("mark_wraps_primitive", wrapped instanceof Error && wrapped.streamedOutput === true &&
  wrapped.message === STREAMED_OUTPUT_NOT_RETRIED + ": boom");
// 未打标的错误：streamedOutput 缺省（不把 undefined 当 true）
check("meta_streamed_output_absent", errorMetaOf(new Error("x")).streamedOutput === undefined);
check("meta_streamed_output_boolean_only", errorMetaOf({ streamedOutput: "yes" }).streamedOutput === undefined);

// ---- provider 业务码分类（errorBody → 业务码 → 分类）----

// extractProviderCodes：三种真实形状（OpenAI error.code / Anthropic error.type / Z.AI 数字 code）
check("codes_openai", JSON.stringify(extractProviderCodes('{"error":{"code":"insufficient_quota","type":"insufficient_quota"}}')) ===
  JSON.stringify(["insufficient_quota", "insufficient_quota"]));
check("codes_anthropic", JSON.stringify(extractProviderCodes('{"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}')) ===
  JSON.stringify(["overloaded_error"]));
check("codes_zai_numeric", JSON.stringify(extractProviderCodes('{"code":1308,"msg":"余额不足"}')) === JSON.stringify(["1308"]));
check("codes_top_level_strings", extractProviderCodes('{"errcode":"E42","error_code":"X"}').join(",") === "e42,x");
check("codes_empty_on_non_json", JSON.stringify(extractProviderCodes("HTTP 503: <html>")) === "[]");
check("codes_empty_on_array", JSON.stringify(extractProviderCodes("[1,2]")) === "[]");
check("codes_empty_on_undefined", JSON.stringify(extractProviderCodes(undefined)) === "[]");
check("codes_error_not_object_ignored", JSON.stringify(extractProviderCodes('{"error":"boom"}')) === "[]");

// 业务码优先于状态：429 + insufficient_quota 必须是 fatal（仅状态会判 retryable）
// 文案刻意中性（不含 quota/billing/rate 等模式词）：只有业务码通道能得出 fatal（单靠 429 会 retryable）
check("code_quota_429_fatal",
  classifyError("HTTP 429: request rejected", 429, "http", '{"error":{"code":"insufficient_quota"}}') === "fatal");
check("code_quota_400_fatal",
  classifyError("HTTP 400: quota", 400, "http", '{"error":{"code":"insufficient_quota"}}') === "fatal");
// 400 + context_length_exceeded → overflow（业务码 overflow 先于 fatal 状态）
check("code_ctx_400_overflow",
  classifyError("HTTP 400: too long", 400, "http", '{"error":{"code":"context_length_exceeded"}}') === "overflow");
// 429 + rate_limit_exceeded → retryable（状态与码一致）
check("code_rate_429_retryable",
  classifyError("HTTP 429: slow", 429, "http", '{"error":{"code":"rate_limit_exceeded"}}') === "retryable");
// provider 错误帧（无 http 状态）：overloaded_error → retryable
check("code_overloaded_provider_retryable",
  classifyError("Overloaded", undefined, "provider", '{"error":{"type":"overloaded_error","message":"Overloaded"}}') === "retryable");
check("code_auth_401_fatal",
  classifyError("invalid key", 401, "http", '{"error":{"type":"authentication_error"}}') === "fatal");
check("code_permission_provider_fatal",
  classifyError("forbidden", undefined, "provider", '{"error":{"type":"permission_error"}}') === "fatal");
check("code_zai_1308_fatal",
  classifyError("HTTP 400: 余额不足", 400, "http", '{"code":1308,"msg":"余额不足"}') === "fatal");
// 未知码：忽略，回退状态分类（500 → retryable）
check("code_unknown_falls_back_to_status",
  classifyError("HTTP 500: oops", 500, "http", '{"error":{"code":"some_new_code"}}') === "retryable");
// 非 JSON errorBody：回退文案分类
check("code_non_json_falls_back_to_message",
  classifyError("rate limit reached", 429, "http", "not json at all") === "retryable");
// 表内每一条都在 classifyError 生效（数据驱动，且每条都有区分度）：
// - retryable 条目：无状态 + provider errorType + 中性文案 → 无码会默认 fatal，必须靠码得 retryable；
// - overflow/fatal 条目：status 429 + 中性文案 → 无码会 retryable，必须靠码得 overflow/fatal。
check("code_table_every_entry_effective",
  Object.entries(PROVIDER_CODE_CLASS).every(([code, cls]) => {
    const body = JSON.stringify({ error: { code } });
    return cls === "retryable"
      ? classifyError("xyzzy", undefined, "provider", body) === "retryable"
      : classifyError("xyzzy", 429, "http", body) === cls;
  }));
// OpenAI Responses response.failed 形状（response.error.{code,type}）
check("codes_responses_failed_shape",
  extractProviderCodes('{"type":"response.failed","response":{"error":{"code":"server_error","type":"server_error"}}}')
    .includes("server_error"));
check("classify_responses_failed_server_error",
  classifyError("response failed", 500, "provider",
    '{"type":"response.failed","response":{"error":{"code":"server_error"}}}') === "retryable");
// 原型链键不得命中表（constructor / __proto__ 等）
check("code_prototype_key_ignored",
  classifyError("xyzzy", undefined, "provider", '{"error":{"code":"constructor"},"code":"rate_limit_exceeded"}') === "retryable");
check("code_proto_key_ignored",
  classifyError("xyzzy", undefined, "provider", '{"error":{"code":"__proto__"}}') === "fatal");
// isContextOverflow 透传 errorBody
check("is_overflow_by_code_body",
  isContextOverflow("HTTP 400: bad", undefined, undefined, '{"error":{"code":"context_length_exceeded"}}') === true);
// errorMetaOf 提取 errorBody
check("meta_error_body",
  errorMetaOf({ errorBody: '{"error":{"code":"x"}}' }).errorBody === '{"error":{"code":"x"}}');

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
