// prompt-cache warming 纯函数自测（M16-a）：刷新延迟 / 可重放判定 / 经济学阈值 /
// 请求体重放（字节一致前缀 + max_tokens=1）/ 价格解析。
// 经 `harness run tests/warming_selftest.js` 执行（ctest warming）；
// 结果以 {"kind":"selftest","suite":"warming",...} raw JSON 写 stdout。
// 重放的网络全链路见 warming_e2e（warming_test.py）。
import { exit, print } from "engine:runtime";
import {
  CACHE_WARMING_MAX_AGE_MS,
  CACHE_WARMING_MAX_IDLE_AGE_MS,
  DEFAULT_TOKEN_PRICES,
  IDLE_CONTINUATION_PROBABILITY,
  MIN_EXPECTED_SAVINGS,
  buildWarmingRequest,
  evaluateCacheWarming,
  getCacheWarmingDelayMs,
  isCacheWarmingReplayable,
  parseTokenPrices,
} from "../business/warming.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
function close(a, b) {
  return Math.abs(a - b) < 1e-12;
}

// ---- 1. getCacheWarmingDelayMs：TTL 90%，至少 10s 裕量，ttl<=10s 不暖 ----

check("delay_5m_90pct", getCacheWarmingDelayMs(300000) === 270000);
check("delay_100s_90pct", getCacheWarmingDelayMs(100000) === 90000);
check("delay_12s_margin_wins", getCacheWarmingDelayMs(12000) === 2000);
check("delay_20s_min_equals_margin", getCacheWarmingDelayMs(20000) === 10000);
check("delay_10001ms_floor_one", getCacheWarmingDelayMs(10001) === 1);
check("delay_10s_undefined", getCacheWarmingDelayMs(10000) === undefined);
check("delay_5s_undefined", getCacheWarmingDelayMs(5000) === undefined);
check("delay_nonfinite_undefined",
  getCacheWarmingDelayMs(Number.NaN) === undefined &&
  getCacheWarmingDelayMs(Number.POSITIVE_INFINITY) === undefined);
check("delay_1h_90pct", getCacheWarmingDelayMs(3600000) === 3240000);

// ---- 2. isCacheWarmingReplayable：budget-based thinking 不可重放 ----

check("replay_no_thinking", isCacheWarmingReplayable({}) === true);
check("replay_thinking_undefined", isCacheWarmingReplayable({ thinking: undefined }) === true);
check("replay_disabled", isCacheWarmingReplayable({ thinking: { type: "disabled" } }) === true);
check("replay_adaptive", isCacheWarmingReplayable({ thinking: { type: "adaptive" } }) === true);
check("replay_enabled_without_budget",
  isCacheWarmingReplayable({ thinking: { type: "enabled" } }) === true);
check("replay_budget_thinking_blocked",
  isCacheWarmingReplayable({ thinking: { type: "enabled", budget_tokens: 8192 } }) === false);
check("replay_budget_zero_blocked",
  isCacheWarmingReplayable({ thinking: { type: "enabled", budget_tokens: 0 } }) === false);

// ---- 3. 常量（§20.3 / 任务口径）----

check("const_max_age", CACHE_WARMING_MAX_AGE_MS === 3600000);
check("const_max_idle_age", CACHE_WARMING_MAX_IDLE_AGE_MS === 1800000);
check("const_min_savings", MIN_EXPECTED_SAVINGS === 0.05);
check("const_idle_probability", IDLE_CONTINUATION_PROBABILITY === 0.15);

// ---- 4. evaluateCacheWarming：公式 / 阶段概率 / 阈值 / 可用性 ----

// 4a. 缺省价格 + 典型 prompt：可评估，但空闲期望收益不达标 → stop。
{
  const e = evaluateCacheWarming(150, "idle", DEFAULT_TOKEN_PRICES);
  check("default_economics_available", e.economicsAvailable === true);
  check("default_idle_probability", e.continuationProbability === 0.15);
  check("default_action_stop", e.action === "stop");
  check("default_hit_cost", close(e.warmCost - 1 * DEFAULT_TOKEN_PRICES.output, 150 * DEFAULT_TOKEN_PRICES.cacheRead));
  check("default_miss_cost",
    close(e.missCost, 150 * (DEFAULT_TOKEN_PRICES.cacheWrite - DEFAULT_TOKEN_PRICES.cacheRead)));
}

// 4b. cache read 远低于 cache write：空闲也划算（公式逐项核对）。
{
  const prices = { input: 0.003, output: 0.0001, cacheRead: 0.0001, cacheWrite: 0.01 };
  const e = evaluateCacheWarming(150, "idle", prices);
  check("warm_economics_available", e.economicsAvailable === true);
  check("warm_cost_formula", close(e.warmCost, 150 * 0.0001 + 0.0001));
  check("warm_miss_cost_formula", close(e.missCost, 150 * (0.01 - 0.0001)));
  check("warm_expected_savings_formula",
    close(e.expectedSavings, 0.15 * 150 * (0.01 - 0.0001) - (150 * 0.0001 + 0.0001)));
  check("warm_action_warm", e.action === "warm");
}

// 4c. 同一请求 streaming 必续（P=1），idle 摊薄后 stop。
{
  const prices = { input: 0.002, output: 0.1, cacheRead: 0.0004, cacheWrite: 0.0014 };
  const streaming = evaluateCacheWarming(1000, "streaming", prices);
  const idle = evaluateCacheWarming(1000, "idle", prices);
  check("phase_streaming_probability", streaming.continuationProbability === 1);
  check("phase_idle_probability", idle.continuationProbability === 0.15);
  check("phase_streaming_warm", streaming.action === "warm");
  check("phase_idle_stop", idle.action === "stop");
  check("phase_costs_identical",
    close(streaming.warmCost, idle.warmCost) && close(streaming.missCost, idle.missCost));
}

// 4d. cacheWrite=0 → miss 按普通 input 计价。
{
  const prices = { input: 0.002, output: 0.0001, cacheRead: 0.0004, cacheWrite: 0 };
  const e = evaluateCacheWarming(1000, "streaming", prices);
  check("cache_write_zero_uses_input", close(e.missCost, 1000 * 0.002 - 1000 * 0.0004));
  check("cache_write_zero_action_warm", e.action === "warm");
}

// 4e. 阈值边界：expectedSavings 在 0.05 上方 → warm；下方 → stop。
// （不构造数学上恰好 0.05 的浮点值：二进制表示会把边界压到略低，断言只覆盖两侧。）
{
  const above = evaluateCacheWarming(
    1000,
    "streaming",
    { input: 0.002, output: 0.1, cacheRead: 0.0004, cacheWrite: 0.000958 },
  );
  check("threshold_above_warm",
    above.expectedSavings > MIN_EXPECTED_SAVINGS && above.action === "warm");
  const below = evaluateCacheWarming(
    1000,
    "streaming",
    { input: 0.002, output: 0.1, cacheRead: 0.0004, cacheWrite: 0.00094 },
  );
  check("threshold_below_stop",
    below.expectedSavings < MIN_EXPECTED_SAVINGS && below.action === "stop");
}

// 4f. economicsAvailable：0 prompt / 全零价格 → false。
{
  const zeroPrompt = evaluateCacheWarming(0, "idle", DEFAULT_TOKEN_PRICES);
  check("economics_zero_prompt_unavailable", zeroPrompt.economicsAvailable === false);
  const zeroPrices = evaluateCacheWarming(
    1000,
    "idle",
    { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  );
  check("economics_zero_prices_unavailable", zeroPrices.economicsAvailable === false);
  check("economics_zero_prices_stop", zeroPrices.action === "stop");
}

// ---- 5. parseTokenPrices：容错合并 ----

{
  const defaults = parseTokenPrices("");
  check("prices_empty_default",
    close(defaults.input, DEFAULT_TOKEN_PRICES.input) &&
    close(defaults.output, DEFAULT_TOKEN_PRICES.output) &&
    close(defaults.cacheRead, DEFAULT_TOKEN_PRICES.cacheRead) &&
    close(defaults.cacheWrite, DEFAULT_TOKEN_PRICES.cacheWrite));

  const partial = parseTokenPrices('{"input":0.001,"cacheWrite":0}');
  check("prices_partial_override",
    close(partial.input, 0.001) &&
    partial.cacheWrite === 0 &&
    close(partial.output, DEFAULT_TOKEN_PRICES.output) &&
    close(partial.cacheRead, DEFAULT_TOKEN_PRICES.cacheRead));

  const bad = parseTokenPrices("not json");
  check("prices_bad_json_default", close(bad.input, DEFAULT_TOKEN_PRICES.input));

  const badField = parseTokenPrices('{"input":-1,"output":5}');
  check("prices_negative_field_default",
    close(badField.input, DEFAULT_TOKEN_PRICES.input) &&
    close(badField.output, 5));

  const nonObject = parseTokenPrices("[1,2]");
  check("prices_non_object_default", close(nonObject.input, DEFAULT_TOKEN_PRICES.input));
}

// ---- 6. buildWarmingRequest：仅 max_tokens=1，前缀逐字节保留 ----

{
  const lastBody = {
    model: "claude-test",
    max_tokens: 1024,
    stream: true,
    system: [
      { type: "text", text: "SYSTEM PROMPT", cache_control: { type: "ephemeral", ttl: "1h" } },
    ],
    tools: [
      { name: "get_weather", description: "weather", input_schema: { type: "object" },
        cache_control: { type: "ephemeral" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      { role: "assistant", content: [{ type: "text", text: "hello" }] },
      { role: "user", content: [{ type: "text", text: "again",
        cache_control: { type: "ephemeral" } }] },
    ],
    thinking: { type: "adaptive" },
  };
  const out = buildWarmingRequest(lastBody);
  check("warming_request_max_tokens_one", out.max_tokens === 1);
  check("warming_request_new_object", out !== lastBody);
  check("warming_request_stream_kept", out.stream === true);
  check("warming_request_model_kept", out.model === "claude-test");
  check("warming_request_thinking_kept",
    JSON.stringify(out.thinking) === JSON.stringify(lastBody.thinking));
  check("warming_request_system_byte_identical",
    JSON.stringify(out.system) === JSON.stringify(lastBody.system));
  check("warming_request_tools_byte_identical",
    JSON.stringify(out.tools) === JSON.stringify(lastBody.tools));
  check("warming_request_messages_byte_identical",
    JSON.stringify(out.messages) === JSON.stringify(lastBody.messages));
  check("warming_request_cache_control_preserved",
    JSON.stringify(out.system[0].cache_control) === JSON.stringify({ type: "ephemeral", ttl: "1h" }) &&
    JSON.stringify(out.messages[2].content[0].cache_control) === JSON.stringify({ type: "ephemeral" }));
  // 只改 max_tokens 一个字段：序列化整包与「原 body 替换 max_tokens」逐字节相同。
  check("warming_request_only_max_tokens_changed",
    JSON.stringify(out) === JSON.stringify(lastBody).replace('"max_tokens":1024', '"max_tokens":1'));
  check("warming_request_input_not_mutated", lastBody.max_tokens === 1024);
}

const ok = failures.length === 0;
print(
  JSON.stringify({
    kind: "selftest",
    suite: "warming",
    ok,
    failures,
    ...checks,
  }),
);
exit(ok ? 0 : 1);
