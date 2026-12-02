// M21 结构化输出自测（业务 + provider 方言）：
//   1) ToolDef.outputSchema + ToolResult.structuredContent：合法结果透传、非法结果在 execute
//      出口收敛为 isError（带 JSON Pointer 路径，绝不泄漏未校验数据）；未声明 schema 的
//      工具向前兼容（structuredContent 原样保留）；truncate 重建结果时 structuredContent
//      不丢；allTools() 不向模型暴露 outputSchema。
//   2) structuredContent 不进模型上下文：toolResultContent 只有 output（+ rich content）；
//      codemode 嵌套调用能拿到 structuredContent（编程消费面）。
//   3) provider constrained sampling：OpenAI Chat → response_format:{type:"json_schema",
//      json_schema:{name,schema,strict?}}；Responses → text.format；缺省/未知 type no-op；
//      Anthropic Messages 无原生字段 → 诚实忽略（请求体与不传时逐字节一致）。
//      该参数是请求参数，system/tools/messages 前缀不因它变化（缓存稳定）。
// 经 `harness run tests/structured_selftest.js` 执行（ctest structured）；
// 结果以 {"kind":"selftest","suite":"structured",...} raw JSON 写 stdout。
import { exit, print } from "engine:runtime";
import { execute as executeCodemode } from "engine:codemode";
import {
  allTools,
  defineTool,
  dispatch,
  getTool,
  setToolOutputBudget,
  toolResultContent,
} from "../business/tools.js";
import { buildAnthropicBody } from "../business/providers/anthropic.js";
import { buildOpenAIChatRequest, buildOpenAIResponsesRequest } from "../business/providers/openai.js";

const failures = [];
const checks = {};
function check(name, cond) {
  checks[name] = cond === true;
  if (!checks[name]) failures.push(name);
}

function jsonEqual(a, b) {
  return JSON.stringify(a) === JSON.stringify(b);
}

// 工具结构化结果 schema（覆盖 required / 类型 / 数组元素 / additionalProperties）。
const WEATHER_SCHEMA = {
  type: "object",
  properties: {
    city: { type: "string" },
    tempC: { type: "number" },
    tags: { type: "array", items: { type: "string" } },
  },
  required: ["city", "tempC"],
  additionalProperties: false,
};

const IMAGE_BLOCK = { type: "image", data: "QUJD", mimeType: "image/png" };

async function main() {
  // ---- 1. 合法 structuredContent：原样保留，output/details 行为不变 ----

  defineTool({
    name: "tjs_structured_weather",
    description: "weather with structured content",
    input_schema: {
      type: "object",
      properties: { city: { type: "string" } },
      required: ["city"],
    },
    outputSchema: WEATHER_SCHEMA,
    execute: async (args) => ({
      output: "weather: " + args.city,
      details: { source: "selftest" },
      structuredContent: { city: args.city, tempC: 21.5, tags: ["sunny"] },
    }),
  });

  const ok = await dispatch("tjs_structured_weather", { city: "Paris" });
  check("valid_not_error", ok.isError === false);
  check("valid_output_unchanged", ok.output === "weather: Paris");
  check(
    "valid_structured_preserved",
    jsonEqual(ok.structuredContent, { city: "Paris", tempC: 21.5, tags: ["sunny"] }),
  );
  check("valid_details_preserved", jsonEqual(ok.details, { source: "selftest" }));

  // 模型上下文面：只有 output 文本，structuredContent 不进 tool_result 内容。
  check("model_output_is_string", typeof toolResultContent(ok) === "string");
  check(
    "structured_not_in_model_output",
    toolResultContent(ok) === "weather: Paris" &&
      !String(toolResultContent(ok)).includes("tempC"),
  );

  // 工具声明面：outputSchema 只给编程消费者，不进 LLM 工具清单（provider 无此字段）。
  const listed = allTools().find((t) => t.name === "tjs_structured_weather");
  check("output_schema_not_exposed", listed !== undefined && !("outputSchema" in listed));
  const registered = getTool("tjs_structured_weather");
  check(
    "output_schema_introspectable",
    registered !== null && jsonEqual(registered.outputSchema, WEATHER_SCHEMA),
  );

  // ---- 2. 非法 structuredContent：收敛为错误面，不泄漏数据 ----

  defineTool({
    name: "tjs_structured_invalid",
    description: "returns invalid structured content",
    input_schema: { type: "object", properties: {} },
    outputSchema: WEATHER_SCHEMA,
    execute: async () => ({
      output: "RAW-OUTPUT-SHOULD-NOT-SURVIVE",
      structuredContent: { city: 42, tags: ["ok", 7] },
    }),
  });

  const bad = await dispatch("tjs_structured_invalid", {});
  check("invalid_is_error", bad.isError === true);
  check(
    "invalid_message",
    bad.output.startsWith("tjs_structured_invalid: invalid structured content: ") &&
      bad.output.includes("/city: expected string, got number") &&
      bad.output.includes('/: missing required property "tempC"') &&
      bad.output.includes("/tags/1: expected string, got number"),
  );
  check("invalid_no_structured_leak", !("structuredContent" in bad));
  check("invalid_model_output_is_error", toolResultContent(bad) === bad.output);

  // 已声明 schema 但未返回 structuredContent：合法（结构化结果可选）。
  defineTool({
    name: "tjs_structured_optional",
    description: "schema declared but no structured content",
    input_schema: { type: "object", properties: {} },
    outputSchema: WEATHER_SCHEMA,
    execute: () => ({ output: "text-only" }),
  });
  const optional = await dispatch("tjs_structured_optional", {});
  check(
    "structured_optional",
    optional.isError === false && optional.output === "text-only" &&
      !("structuredContent" in optional),
  );

  // 未声明 outputSchema：向前兼容——structuredContent 原样保留、不做校验。
  defineTool({
    name: "tjs_structured_unchecked",
    description: "no output schema",
    input_schema: { type: "object", properties: {} },
    execute: () => ({ output: "unchecked", structuredContent: { anything: [1, 2, 3] } }),
  });
  const unchecked = await dispatch("tjs_structured_unchecked", {});
  check(
    "unchecked_structured_preserved",
    unchecked.isError === false && jsonEqual(unchecked.structuredContent, { anything: [1, 2, 3] }),
  );

  // ---- 3. rich content 与 structuredContent 并存：wire 只取 output + content ----

  defineTool({
    name: "tjs_structured_rich",
    description: "rich content plus structured content",
    input_schema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: { answer: { type: "integer" } },
      required: ["answer"],
    },
    execute: () => ({
      output: "rich-ok",
      content: [IMAGE_BLOCK],
      structuredContent: { answer: 42 },
    }),
  });
  const rich = await dispatch("tjs_structured_rich", {});
  const richContent = toolResultContent(rich);
  check("rich_structured_preserved", rich.isError === false && rich.structuredContent.answer === 42);
  check(
    "rich_wire_only_output_and_content",
    Array.isArray(richContent) && richContent.length === 2 &&
      richContent[0].type === "text" && richContent[0].text === "rich-ok" &&
      richContent[1] === IMAGE_BLOCK && !JSON.stringify(richContent).includes("answer"),
  );

  // ---- 4. output 截断重建结果时 structuredContent 不丢 ----

  setToolOutputBudget(10);
  defineTool({
    name: "tjs_structured_long",
    description: "long output with structured content",
    input_schema: { type: "object", properties: {} },
    outputSchema: {
      type: "object",
      properties: { answer: { type: "integer" } },
      required: ["answer"],
    },
    execute: () => ({
      output: "HEAD-" + "x".repeat(200) + "-TAIL",
      details: { marker: "kept" },
      structuredContent: { answer: 7 },
    }),
  });
  const long = await dispatch("tjs_structured_long", {});
  check(
    "truncated_output_bounded",
    long.output.includes("characters truncated") && long.output.length < 200 &&
      long.output.startsWith("HEAD-") && long.output.endsWith("-TAIL"),
  );
  check("truncated_structured_preserved", long.structuredContent.answer === 7);
  check(
    "truncated_details_marked",
    long.details.marker === "kept" && long.details.truncated === true &&
      typeof long.details.originalChars === "number",
  );
  setToolOutputBudget(30000);

  // ---- 5. codemode：结构化结果可编程消费（不进顶层模型上下文）----

  const cm = await executeCodemode(
    "const r = await tools.tjs_structured_weather({ city: 'Rome' });" +
      " if (!r.structuredContent || r.structuredContent.tempC !== 21.5) throw new Error('missing structured');" +
      " text('script:' + r.output);",
    undefined,
    (name, args) => dispatch(name, args),
  );
  check("codemode_no_error", cm.error === null);
  check("codemode_structured_available", cm.text === "script:weather: Rome");

  // ---- 6. OpenAI Chat：response_format:{type:"json_schema", json_schema:{...}} ----

  const SYSTEM = "You are a structured-output test.";
  const MESSAGES = [{ role: "user", content: "Return JSON." }];
  const OUT_SCHEMA = {
    type: "object",
    properties: { answer: { type: "string" } },
    required: ["answer"],
    additionalProperties: false,
  };
  const RF = { type: "json_schema", jsonSchema: OUT_SCHEMA, strict: true };
  const TOOLS = [
    {
      name: "lookup",
      description: "Lookup a fact",
      input_schema: { type: "object", properties: { q: { type: "string" } }, required: ["q"] },
    },
  ];
  const CHAT_BASE = { model: "gpt-test", system: SYSTEM, messages: MESSAGES, tools: TOOLS };

  const chat = buildOpenAIChatRequest({ ...CHAT_BASE, responseFormat: RF });
  check(
    "chat_response_format_shape",
    jsonEqual(chat.response_format, {
      type: "json_schema",
      json_schema: { name: "structured_output", schema: OUT_SCHEMA, strict: true },
    }),
  );
  check("chat_default_name_stable", chat.response_format.json_schema.name === "structured_output");

  const chatNamed = buildOpenAIChatRequest({
    ...CHAT_BASE,
    responseFormat: { type: "json_schema", jsonSchema: OUT_SCHEMA, name: "weather_report" },
  });
  check(
    "chat_custom_name_no_strict",
    chatNamed.response_format.json_schema.name === "weather_report" &&
      !("strict" in chatNamed.response_format.json_schema),
  );

  const chatPlain = buildOpenAIChatRequest(CHAT_BASE);
  check("chat_absent_no_field", !("response_format" in chatPlain));
  check(
    "chat_unknown_type_noop",
    !("response_format" in buildOpenAIChatRequest({
      ...CHAT_BASE,
      responseFormat: { type: "json_object" },
    })),
  );
  check(
    "chat_missing_schema_noop",
    !("response_format" in buildOpenAIChatRequest({
      ...CHAT_BASE,
      responseFormat: { type: "json_schema" },
    })),
  );

  // 请求参数不是前缀内容：system/tools/messages 字节稳定；重复构造请求体字节一致。
  check(
    "chat_prefix_unaffected",
    jsonEqual(chat.messages, chatPlain.messages) && jsonEqual(chat.tools, chatPlain.tools),
  );
  const chatAgain = buildOpenAIChatRequest({ ...CHAT_BASE, responseFormat: RF });
  check("chat_deterministic", JSON.stringify(chatAgain) === JSON.stringify(chat));

  // ---- 7. OpenAI Responses：text.format（json_schema 字段平铺）----

  const resp = buildOpenAIResponsesRequest({ ...CHAT_BASE, responseFormat: RF });
  check(
    "responses_text_format_shape",
    jsonEqual(resp.text, {
      format: {
        type: "json_schema",
        name: "structured_output",
        schema: OUT_SCHEMA,
        strict: true,
      },
    }),
  );
  check("responses_no_chat_field", !("response_format" in resp));

  const respNamed = buildOpenAIResponsesRequest({
    ...CHAT_BASE,
    responseFormat: { type: "json_schema", jsonSchema: OUT_SCHEMA, name: "answer" },
  });
  check(
    "responses_custom_name_no_strict",
    respNamed.text.format.name === "answer" && !("strict" in respNamed.text.format),
  );

  const respPlain = buildOpenAIResponsesRequest(CHAT_BASE);
  check("responses_absent_no_text", !("text" in respPlain));
  check(
    "responses_prefix_unaffected",
    jsonEqual(resp.input, respPlain.input) && jsonEqual(resp.tools, respPlain.tools),
  );
  check(
    "responses_deterministic",
    JSON.stringify(buildOpenAIResponsesRequest({ ...CHAT_BASE, responseFormat: RF })) ===
      JSON.stringify(resp),
  );

  // ---- 8. Anthropic：无原生 response_format → 诚实忽略（请求体逐字节一致）----

  const ANTH_BASE = { model: "claude-test", system: SYSTEM, messages: MESSAGES, tools: TOOLS };
  const anthPlain = buildAnthropicBody(ANTH_BASE);
  const anthWith = buildAnthropicBody({ ...ANTH_BASE, responseFormat: RF });
  check(
    "anthropic_no_native_field",
    !("response_format" in anthWith) && !("text" in anthWith),
  );
  check(
    "anthropic_response_format_noop",
    JSON.stringify(anthWith) === JSON.stringify(anthPlain),
  );
  check(
    "anthropic_schema_not_leaked",
    !JSON.stringify(anthWith).includes("json_schema") &&
      !JSON.stringify(anthWith).includes("additionalProperties"),
  );
}

try {
  await main();
} catch (e) {
  failures.push("unexpected_exception");
  checks.unexpected_exception = false;
  print(JSON.stringify({ kind: "selftest", suite: "structured", error: String(e) }));
}

const ok = failures.length === 0;
print(JSON.stringify({ kind: "selftest", suite: "structured", ok, failures, ...checks }));
exit(ok ? 0 : 1);