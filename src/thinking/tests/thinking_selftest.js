// Anthropic extended thinking 回放纯函数自测（buildAnthropicBody）：
//   - thinking 开启：assistant 的 thinking 块（含 signature）与 redacted_thinking 块
//     原样回传，块序保持（thinking 在 text/tool_use 之前）；
//   - thinking 关闭：剥离 thinking/redacted_thinking 块（否则 Anthropic API 拒绝）；
//   - 无 signature 的 thinking 展示块：即使开启 thinking 也不注入 wire；
//   - OpenAI 方言忽略 thinking 块（不泄漏到输入）。
import { exit, print } from "engine:runtime";
import { buildAnthropicBody } from "../business/providers/anthropic.js";
import { buildOpenAIChatRequest, buildOpenAIResponsesRequest } from "../business/providers/openai.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}
function same(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

const messages = [
  { role: "user", content: "weather?" },
  {
    role: "assistant",
    content: [
      { type: "thinking", thinking: "step1", signature: "sig1" },
      { type: "redacted_thinking", data: "opaque==" },
      { type: "text", text: "Checking." },
      { type: "tool_use", id: "t1", name: "get_weather", input: { city: "Paris" } },
    ],
  },
  { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "21C" }] },
];

// ---- 1. 开启 thinking：回传 thinking + redacted_thinking，块序不变 ----
{
  const body = buildAnthropicBody({
    model: "m",
    system: "s",
    messages,
    thinking: { type: "enabled", budget_tokens: 2048 },
  });
  const assistant = body.messages.find((m) => m.role === "assistant");
  const blocks = assistant ? assistant.content : [];
  check(
    "on_replay_thinking_first",
    blocks[0] && blocks[0].type === "thinking" && blocks[0].thinking === "step1" && blocks[0].signature === "sig1",
  );
  check(
    "on_replay_redacted",
    blocks[1] && blocks[1].type === "redacted_thinking" && blocks[1].data === "opaque==",
  );
  check("on_replay_text_tool_use_after", blocks[2] && blocks[2].type === "text" && blocks[3] && blocks[3].type === "tool_use");
  check("on_replay_block_count", blocks.length === 4);
  check("on_thinking_param", body.thinking && body.thinking.budget_tokens === 2048);
}

// ---- 2. 关闭 thinking：剥离 thinking/redacted_thinking，text/tool_use 保留 ----
{
  const body = buildAnthropicBody({ model: "m", system: "s", messages });
  const assistant = body.messages.find((m) => m.role === "assistant");
  const blocks = assistant ? assistant.content : [];
  check("off_strips_thinking", blocks.every((b) => b.type !== "thinking" && b.type !== "redacted_thinking"));
  check("off_keeps_text_tool_use", blocks.length === 2 && blocks[0].type === "text" && blocks[1].type === "tool_use");
  check("off_no_thinking_param", body.thinking === undefined);
}

// ---- 3. 无 signature 的展示块不注入 wire ----
{
  const loose = [
    { role: "user", content: "q" },
    { role: "assistant", content: [{ type: "thinking", thinking: "no-signature" }, { type: "text", text: "x" }] },
  ];
  const body = buildAnthropicBody({
    model: "m",
    system: "s",
    messages: loose,
    thinking: { type: "enabled", budget_tokens: 1024 },
  });
  const assistant = body.messages.find((m) => m.role === "assistant");
  const blocks = assistant ? assistant.content : [];
  check("unsigned_thinking_dropped", blocks.length === 1 && blocks[0].type === "text" && blocks[0].text === "x");
}

// ---- 4. OpenAI 方言忽略 thinking 块（不泄漏思考文本/签名）----
{
  const chat = buildOpenAIChatRequest({ model: "m", system: "s", messages });
  const resp = buildOpenAIResponsesRequest({ model: "m", system: "s", messages });
  const chatJson = JSON.stringify(chat);
  const respJson = JSON.stringify(resp);
  check("openai_chat_ignores_thinking", chatJson.indexOf("step1") === -1 && chatJson.indexOf("sig1") === -1 && chatJson.indexOf("opaque==") === -1);
  check("openai_responses_ignores_thinking", respJson.indexOf("step1") === -1 && respJson.indexOf("sig1") === -1 && respJson.indexOf("opaque==") === -1);
  // 工具调用/文本仍完整
  check("openai_chat_keeps_tool_use", chatJson.indexOf("get_weather") !== -1 && chatJson.indexOf("Checking.") !== -1);
  check("openai_responses_keeps_function_call", respJson.indexOf("get_weather") !== -1 && respJson.indexOf("function_call_output") !== -1);
}

// ---- 5. normalizeMessages 合并后块顺序稳定（纯结构检查）----
{
  const body = buildAnthropicBody({
    model: "m",
    system: "s",
    messages,
    thinking: { type: "enabled", budget_tokens: 1024 },
  });
  const assistant = body.messages.find((m) => m.role === "assistant");
  const types = (assistant ? assistant.content : []).map((b) => b.type);
  check("wire_block_order_stable", same(types, ["thinking", "redacted_thinking", "text", "tool_use"]));
}

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "thinking", ok, failures, ...checks }));
exit(ok ? 0 : 1);