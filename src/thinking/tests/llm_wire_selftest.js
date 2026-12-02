// engine:llm OpenAI wire 端到端自测（M5-b）：TS provider 方言构造请求体 →
// engine:llm.chat 以 wire=openai-completions / openai-responses 流式消费 mock SSE →
// 统一 StreamEvent 聚合（工具回合：assistant tool_use → 本地执行 → tool_result 回填）→
// 第二请求拿最终文本。经 `harness run tests/llm_wire_selftest.js --config mockBase=...`
// 执行（e2e_test.py 断言 mock 录制的请求体 + 本输出的聚合结果）。
// 结果以 {"kind":"llmwiretest",...} raw JSON 写 stdout（engine:runtime.print）。
import { print, sleep } from "engine:runtime";
import { chat } from "engine:llm";
import {
  buildOpenAIChatRequest,
  buildOpenAIResponsesRequest,
  openAIChatUrl,
  openAIResponsesUrl,
  openAIHeaders,
} from "../business/providers/openai.js";

const cfg = globalThis.__config || {};
const base = cfg.mockBase || "";
const model = "mock-model";
const SYSTEM = "You are a helpful assistant.";

const tools = [
  {
    name: "get_weather",
    description: "Get current weather for a city.",
    input_schema: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
  },
];

// 统一 StreamEvent 聚合（与 agent.js 的消费形状同构：text/thinking/toolcalls/usage/done/error）。
async function collect(stream) {
  const out = {
    text: "",
    thinking: "",
    calls: [],
    stop: "",
    done: 0,
    errors: [],
    inTok: 0,
    outTok: 0,
    dangling: false,
  };
  let cur = null;
  for await (const ev of stream) {
    if (ev.type === "text_delta") {
      out.text += ev.text || "";
    } else if (ev.type === "thinking_delta") {
      out.thinking += ev.text || "";
    } else if (ev.type === "toolcall_start") {
      cur = { id: ev.toolCallId || "", name: ev.toolName || "", args: "" };
    } else if (ev.type === "toolcall_delta") {
      if (cur) cur.args += ev.text || "";
    } else if (ev.type === "toolcall_end") {
      if (cur) {
        out.calls.push(cur);
        cur = null;
      }
    } else if (ev.type === "usage") {
      if (ev.stopReason) out.stop = ev.stopReason;
      if (ev.inputTokens) out.inTok = ev.inputTokens;
      if (ev.outputTokens) out.outTok = ev.outputTokens;
    } else if (ev.type === "done") {
      out.done++;
    } else if (ev.type === "error") {
      out.errors.push(ev.error || "error");
    }
  }
  out.dangling = cur !== null;  // toolcall_start 无对应 end（adapter 契约破坏）
  return out;
}

function parseArgs(call) {
  if (!call) return null;
  try {
    return JSON.parse(call.args || "{}");
  } catch {
    return null;
  }
}

async function main() {
  const r = { configOk: base !== "" };
  const chatUrl = openAIChatUrl(base);
  const respUrl = openAIResponsesUrl(base);
  r.urlsOk = chatUrl === base.replace(/\/+$/, "") + "/v1/chat/completions" &&
    respUrl === base.replace(/\/+$/, "") + "/v1/responses";
  const headers = openAIHeaders("test-key");
  r.headersOk = headers.includes("authorization: Bearer test-key") && headers.includes("content-type: application/json");

  const userTurn = [{ role: "user", content: "What's the weather in Paris?" }];

  // ---- Chat Completions：turn 1（工具调用）→ 本地执行 → turn 2（最终文本）----
  const c1 = await collect(
    chat({
      url: chatUrl,
      headerList: headers,
      body: JSON.stringify(buildOpenAIChatRequest({ model, system: SYSTEM, messages: userTurn, tools })),
      wire: "openai-completions",
    })
  );
  await sleep(0);
  const c1Args = parseArgs(c1.calls[0]);
  r.chatToolOk = c1.calls.length === 1 && c1.calls[0].name === "get_weather" && c1.calls[0].id === "call_abc";
  r.chatArgsOk = c1Args !== null && c1Args.city === "Paris";
  r.chatStopOk = c1.stop === "tool_use";
  r.chatDoneOk = c1.done === 1 && !c1.dangling && c1.errors.length === 0;
  r.chatUsageOk = c1.inTok === 21 && c1.outTok === 13;

  const call = c1.calls[0] || { id: "", name: "", args: "{}" };
  const chatHistory = userTurn.concat([
    { role: "assistant", content: [{ type: "tool_use", id: call.id, name: call.name, input: c1Args }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: call.id, content: "21C sunny", is_error: false }],
    },
  ]);
  const c2 = await collect(
    chat({
      url: chatUrl,
      headerList: headers,
      body: JSON.stringify(buildOpenAIChatRequest({ model, system: SYSTEM, messages: chatHistory, tools })),
      wire: "openai-completions",
    })
  );
  await sleep(0);
  r.chatFinalOk = c2.text.indexOf("and sunny in Paris.") !== -1;
  r.chatFinalStopOk = c2.stop === "end_turn" && c2.done === 1 && c2.errors.length === 0 && !c2.dangling;

  // ---- Responses：同样的两回合（思考摘要 + function_call）----
  const p1 = await collect(
    chat({
      url: respUrl,
      headerList: headers,
      body: JSON.stringify(buildOpenAIResponsesRequest({ model, system: SYSTEM, messages: userTurn, tools })),
      wire: "openai-responses",
    })
  );
  await sleep(0);
  const p1Args = parseArgs(p1.calls[0]);
  r.responsesToolOk = p1.calls.length === 1 && p1.calls[0].name === "get_weather" && p1.calls[0].id === "call_xyz";
  r.responsesArgsOk = p1Args !== null && p1Args.city === "Paris";
  r.responsesThinkingOk = p1.thinking.indexOf("Checking the weather.") !== -1;
  r.responsesStopOk = p1.stop === "tool_use";
  r.responsesDoneOk = p1.done === 1 && !p1.dangling && p1.errors.length === 0;
  r.responsesUsageOk = p1.inTok === 30 && p1.outTok === 12;

  const pcall = p1.calls[0] || { id: "", name: "", args: "{}" };
  const respHistory = userTurn.concat([
    { role: "assistant", content: [{ type: "tool_use", id: pcall.id, name: pcall.name, input: p1Args }] },
    {
      role: "user",
      content: [{ type: "tool_result", tool_use_id: pcall.id, content: "21C sunny", is_error: false }],
    },
  ]);
  const p2 = await collect(
    chat({
      url: respUrl,
      headerList: headers,
      body: JSON.stringify(buildOpenAIResponsesRequest({ model, system: SYSTEM, messages: respHistory, tools })),
      wire: "openai-responses",
    })
  );
  await sleep(0);
  r.responsesFinalOk = p2.text.indexOf("and sunny in Paris.") !== -1;
  r.responsesFinalStopOk = p2.stop === "end_turn" && p2.done === 1 && p2.errors.length === 0 && !p2.dangling;

  // ---- wire 校验：未知方言抛可捕获 TypeError（不发起请求）----
  let wireRejectOk = false;
  try {
    chat({ url: chatUrl, headerList: headers, body: "{}", wire: "openai-chat" });
  } catch (e) {
    wireRejectOk = String(e).indexOf("unknown wire") !== -1;
  }
  r.wireRejectOk = wireRejectOk;

  const ok =
    r.configOk && r.urlsOk && r.headersOk &&
    r.chatToolOk && r.chatArgsOk && r.chatStopOk && r.chatDoneOk && r.chatUsageOk &&
    r.chatFinalOk && r.chatFinalStopOk &&
    r.responsesToolOk && r.responsesArgsOk && r.responsesThinkingOk && r.responsesStopOk &&
    r.responsesDoneOk && r.responsesUsageOk && r.responsesFinalOk && r.responsesFinalStopOk &&
    r.wireRejectOk;
  print(JSON.stringify({ kind: "llmwiretest", ...r, ok }));
}

try {
  await main();
} catch (e) {
  print(JSON.stringify({ kind: "llmwiretest", ok: false, fatal: String(e) }));
}
