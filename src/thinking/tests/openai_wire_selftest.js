// Provider wire 公共接线纯函数自测（providers/wire.ts + effort 映射）：
//   - resolveWire / isLlmWire 校验；
//   - endpointUrlForWire / headersForWire / defaultBaseUrlForWire 三分支；
//   - buildRequestForWire 对 Anthropic 与直接 buildAnthropicBody 逐字节一致；
//     对 OpenAI 两种 wire 与直接 builder 逐字节一致；thinking/cacheRetention 不泄漏到
//     OpenAI 请求；toolDeltas 仅 Anthropic 生效；
//   - effort → Anthropic budget / OpenAI reasoning_effort 映射。
import { exit, print } from "engine:runtime";
import { buildAnthropicBody } from "../business/providers/anthropic.js";
import { buildOpenAIChatRequest, buildOpenAIResponsesRequest } from "../business/providers/openai.js";
import {
  DEFAULT_OPENAI_AGENT_MAX_TOKENS,
  buildRequestForWire,
  defaultBaseUrlForWire,
  endpointUrlForWire,
  headersForWire,
  isLlmWire,
  resolveWire,
} from "../business/providers/wire.js";
import { effortBudgetOf, effortReasoningOf } from "../business/effort.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---- 1. wire 校验 ----
check("resolve_default", resolveWire(undefined) === "anthropic-messages" && resolveWire("") === "anthropic-messages");
check(
  "resolve_all",
  resolveWire("anthropic-messages") === "anthropic-messages" &&
    resolveWire("openai-completions") === "openai-completions" &&
    resolveWire("openai-responses") === "openai-responses",
);
let unknownThrew = false;
try {
  resolveWire("openai-chat");
} catch (e) {
  unknownThrew = String((e && e.message) || e).indexOf("unsupported wire") !== -1;
}
check("resolve_unknown_throws", unknownThrew);
check("is_wire", isLlmWire("anthropic-messages") && !isLlmWire("google") && !isLlmWire(undefined));

// ---- 2. endpoint / headers / default base ----
check("endpoint_anthropic_plain", endpointUrlForWire("anthropic-messages", "https://api.x") === "https://api.x/v1/messages");
check("endpoint_anthropic_v1", endpointUrlForWire("anthropic-messages", "https://api.x/v1/") === "https://api.x/v1/messages");
check("endpoint_chat", endpointUrlForWire("openai-completions", "https://api.x") === "https://api.x/v1/chat/completions");
check("endpoint_chat_v1", endpointUrlForWire("openai-completions", "https://api.x/v1") === "https://api.x/v1/chat/completions");
check("endpoint_responses", endpointUrlForWire("openai-responses", "https://api.x") === "https://api.x/v1/responses");
check("endpoint_responses_v1", endpointUrlForWire("openai-responses", "https://api.x/v1") === "https://api.x/v1/responses");
check("default_base_anthropic", defaultBaseUrlForWire("anthropic-messages") === "https://api.anthropic.com");
check("default_base_openai", defaultBaseUrlForWire("openai-completions") === "https://api.openai.com" && defaultBaseUrlForWire("openai-responses") === "https://api.openai.com");

const ah = headersForWire("anthropic-messages", "k1");
check(
  "headers_anthropic",
  ah.length === 3 &&
    ah[0] === "content-type: application/json" &&
    ah[1] === "x-api-key: k1" &&
    ah[2] === "anthropic-version: 2023-06-01",
);
const oh = headersForWire("openai-completions", "k2");
check(
  "headers_openai",
  oh.length === 2 &&
    oh[0] === "content-type: application/json" &&
    oh[1] === "authorization: Bearer k2" &&
    !oh.some((h) => h.startsWith("x-api-key")),
);

// ---- 3. buildRequestForWire：Anthropic 与直接 builder 逐字节一致 ----
const messages = [
  { role: "user", content: "weather?" },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "t", signature: "sig" },
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "t1", name: "get_weather", input: { city: "Paris" } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "21C" }] },
];
const tools = [
  { name: "get_weather", description: "weather", input_schema: { type: "object", properties: {} } },
];
const anthropicDirect = buildAnthropicBody({
  model: "m",
  messages,
  system: "sys",
  tools,
  maxTokens: 4096,
  thinking: { type: "enabled", budget_tokens: 2048 },
  cacheRetention: "short",
});
const anthropicViaWire = buildRequestForWire({
  wire: "anthropic-messages",
  model: "m",
  messages,
  system: "sys",
  tools,
  maxTokens: 4096,
  thinking: { type: "enabled", budget_tokens: 2048 },
  cacheRetention: "short",
  reasoningEffort: "high", // Anthropic wire 忽略
  toolDeltas: {
    initialTools: tools,
    additions: [{ name: "extra", description: "e", input_schema: { type: "object" } }],
    removals: [],
  },
});
check("anthropic_wire_matches_direct_minus_deltas", (() => {
  // 传了 toolDeltas 时 Anthropic 语法会追加尾部 delta 块；不带 deltas 时须逐字节一致
  const a = buildRequestForWire({
    wire: "anthropic-messages",
    model: "m",
    messages,
    system: "sys",
    tools,
    maxTokens: 4096,
    thinking: { type: "enabled", budget_tokens: 2048 },
    cacheRetention: "short",
  });
  return same(a, anthropicDirect);
})());
check(
  "anthropic_wire_tool_deltas_applied",
  Array.isArray(anthropicViaWire.messages) &&
    JSON.stringify(anthropicViaWire.messages).indexOf("tool_addition") !== -1 &&
    anthropicViaWire.thinking &&
    anthropicViaWire.thinking.budget_tokens === 2048,
);

// ---- 4. buildRequestForWire：OpenAI 两种 wire 与直接 builder 一致 ----
const chatDirect = buildOpenAIChatRequest({
  model: "m",
  messages,
  system: "sys",
  tools,
  maxTokens: 8192,
  reasoningEffort: "high",
});
const chatViaWire = buildRequestForWire({
  wire: "openai-completions",
  model: "m",
  messages,
  system: "sys",
  tools,
  maxTokens: 8192,
  reasoningEffort: "high",
  thinking: { type: "enabled", budget_tokens: 2048 },
  cacheRetention: "short",
  toolDeltas: { initialTools: [], additions: [], removals: [] },
});
check("openai_chat_wire_matches_direct", same(chatViaWire, chatDirect));
check("openai_chat_reasoning_effort", chatViaWire.reasoning_effort === "high");
check("openai_chat_no_anthropic_fields", chatViaWire.thinking === undefined && chatViaWire.system === undefined);

const respDirect = buildOpenAIResponsesRequest({
  model: "m",
  messages,
  system: "sys",
  tools,
  maxTokens: 6144,
  reasoningEffort: "low",
});
const respViaWire = buildRequestForWire({
  wire: "openai-responses",
  model: "m",
  messages,
  system: "sys",
  tools,
  maxTokens: 6144,
  reasoningEffort: "low",
  thinking: { type: "enabled", budget_tokens: 2048 },
  cacheRetention: "short",
});
check("openai_responses_wire_matches_direct", same(respViaWire, respDirect));
check(
  "openai_responses_reasoning_shape",
  same(respViaWire.reasoning, { effort: "low", summary: "auto" }) && respViaWire.store === false,
);
check("openai_thinking_not_leaked", JSON.stringify(respViaWire).indexOf("thinking") === -1);
check("openai_default_agent_max_tokens", DEFAULT_OPENAI_AGENT_MAX_TOKENS === 8192);

// ---- 5. effort 映射 ----
check("effort_budget_anthropic", effortBudgetOf("high") === 16384 && effortBudgetOf("off") === undefined && effortBudgetOf(undefined) === undefined);
check("effort_reasoning_off", effortReasoningOf("off") === undefined && effortReasoningOf(undefined) === undefined && effortReasoningOf("bogus") === undefined);
check(
  "effort_reasoning_levels",
  effortReasoningOf("low") === "low" &&
    effortReasoningOf("medium") === "medium" &&
    effortReasoningOf("high") === "high" &&
    effortReasoningOf("max") === "high",
);

// ---- 6. OpenAI Responses provider_state 回放（items 原样透传；其它 wire 忽略）----
{
  const stateItems = [
    { id: "rs_1", type: "reasoning", summary: [], encrypted_content: "enc_1" },
    {
      id: "fc_1",
      type: "function_call",
      call_id: "call_xyz",
      name: "get_weather",
      arguments: '{"city":"Paris"}',
    },
  ];
  const stateMessages = [
    { role: "user", content: "weather?" },
    {
      role: "assistant",
      content: [
        { type: "thinking", thinking: "ignored" },
        { type: "text", text: "ignored-rebuild" },
        { type: "tool_use", id: "call_xyz", name: "get_weather", input: { city: "Paris" } },
        { type: "provider_state", provider: "openai-responses", items: stateItems },
      ],
    },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "call_xyz", content: "21C" }] },
  ];
  const resp = buildOpenAIResponsesRequest({ model: "m", system: "s", messages: stateMessages });
  const input = resp.input;
  const reasoningIdx = input.findIndex((i) => i.type === "reasoning");
  const callIdx = input.findIndex((i) => i.type === "function_call");
  const fcalls = input.filter((i) => i.type === "function_call");
  const fouts = input.filter((i) => i.type === "function_call_output");
  check(
    "responses_state_reasoning_replayed",
    reasoningIdx >= 0 && input[reasoningIdx].encrypted_content === "enc_1",
  );
  check(
    "responses_state_function_call_replayed_once",
    fcalls.length === 1 && fcalls[0].id === "fc_1" && fcalls[0].call_id === "call_xyz",
  );
  check("responses_state_reasoning_before_call", reasoningIdx >= 0 && callIdx >= 0 && reasoningIdx < callIdx);
  check(
    "responses_state_skips_neutral_rebuild",
    !JSON.stringify(input).includes("ignored-rebuild") &&
      !JSON.stringify(input).includes("ignored") &&
      fouts.length === 1 && fouts[0].call_id === "call_xyz",
  );

  // 无 provider_state 时回退 neutral 重建（向后兼容）
  const neutralMessages = stateMessages.map((m) =>
    m.role === "assistant"
      ? { ...m, content: m.content.filter((b) => b.type !== "provider_state") }
      : m,
  );
  const fallback = buildOpenAIResponsesRequest({ model: "m", system: "s", messages: neutralMessages });
  const fbText = fallback.input.find(
    (i) => i.type === "message" && JSON.stringify(i).includes("ignored-rebuild"),
  );
  const fbCall = fallback.input.find((i) => i.type === "function_call");
  check(
    "responses_state_fallback_neutral",
    fbText !== undefined && fbCall !== undefined && fbCall.id === undefined &&
      fbCall.call_id === "call_xyz",
  );

  // 其它 wire 忽略 provider_state（不泄漏原始状态/加密内容）
  const anth = buildAnthropicBody({
    model: "m",
    system: "s",
    messages: stateMessages,
    thinking: { type: "enabled", budget_tokens: 1024 },
  });
  const anthJson = JSON.stringify(anth);
  check(
    "anthropic_ignores_provider_state",
    anthJson.indexOf("provider_state") === -1 && anthJson.indexOf("enc_1") === -1 &&
      anthJson.indexOf("call_xyz") !== -1,
  );
  const chat = buildOpenAIChatRequest({ model: "m", system: "s", messages: stateMessages });
  const chatJson = JSON.stringify(chat);
  check(
    "openai_chat_ignores_provider_state",
    chatJson.indexOf("provider_state") === -1 && chatJson.indexOf("enc_1") === -1 &&
      chat.messages.some((m) => m.role === "assistant" && Array.isArray(m.tool_calls)),
  );
}

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "provider-wire", ok, failures, ...checks }));
exit(ok ? 0 : 1);