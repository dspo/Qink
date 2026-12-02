// MCP 深度 focused 自测（M23）：resources 分页 list/read、入站请求分派
// （请求 vs 响应 vs 通知）、sampling 桥（假 LLM）成功/失败/超时/非法参数、
// 资源工具注册与 dispatch。全程内存假传输（不 spawn、不发网络）。
// 经 `harness run tests/mcp_depth_selftest.js` 执行（ctest mcp_depth）；
// 结果 {"kind":"selftest","suite":"mcp_depth",...} raw JSON 写 stdout。
import { print, sleep } from "engine:runtime";
import {
  McpClient,
  MCP_SAMPLING_METHOD,
  registerMcpTools,
} from "../business/mcp.js";
import { allTools, dispatch, getTool } from "../business/tools.js";

const r = { kind: "selftest", suite: "mcp_depth" };

function response(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function errorResponse(id, code, message) {
  return { jsonrpc: "2.0", id, error: { code, message } };
}

// 内存假传输：send 记录消息；auto handler 按消息即时回响应（method 存在才回）。
class FakeTransport {
  constructor(handler = null) {
    this.handler = handler;
    this.onMessage = null;
    this.onClosed = null;
    this.sent = [];
    this.closed = false;
    this.auto = true;
  }
  start(handlers) {
    this.onMessage = handlers.onMessage;
    this.onClosed = handlers.onClosed;
  }
  send(message) {
    this.sent.push(message);
    if (this.auto && this.handler !== null && message.method !== undefined) {
      const reply = this.handler(message);
      if (reply !== undefined) this.onMessage(reply);
    }
  }
  deliver(value) {
    this.onMessage(value);
  }
  close() {
    this.closed = true;
  }
}

// 假 MCP server 剧本：tools（echo）+ resources 两页分页 + resources/read（text + blob）。
function depthServer() {
  return (msg) => {
    if (msg.id === undefined) return undefined; // 通知：不响应
    const params = msg.params || {};
    switch (msg.method) {
      case "initialize":
        return response(msg.id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: { listChanged: true }, resources: { listChanged: true } },
          serverInfo: { name: "depth", version: "1.0" },
        });
      case "tools/list":
        return response(msg.id, {
          tools: [
            {
              name: "echo",
              description: "Echo text",
              inputSchema: {
                type: "object",
                properties: { text: { type: "string" } },
                required: ["text"],
              },
            },
          ],
        });
      case "tools/call": {
        const text = (params.arguments && params.arguments.text) || "";
        return response(msg.id, { content: [{ type: "text", text: "echo:" + text }] });
      }
      case "resources/list": {
        if (params.cursor === "r2") {
          return response(msg.id, {
            resources: [
              { uri: "demo://three", name: "Three", mimeType: "application/json" },
            ],
          });
        }
        return response(msg.id, {
          resources: [
            { uri: "demo://one", name: "One", description: "first", mimeType: "text/plain" },
            { uri: "demo://two", name: "Two", mimeType: "text/plain" },
            { bad: true }, // 畸形：无 uri
          ],
          nextCursor: "r2",
        });
      }
      case "resources/read":
        return response(msg.id, {
          contents: [
            { uri: params.uri, mimeType: "text/plain", text: "hello " + params.uri },
            { uri: params.uri, mimeType: "application/octet-stream", blob: "AAEC" },
          ],
        });
      default:
        return errorResponse(msg.id, -32601, "method not found");
    }
  };
}

// 只声明 tools capability 的 server（资源工具不得注册）。
function toolsOnlyServer() {
  return (msg) => {
    if (msg.id === undefined) return undefined;
    if (msg.method === "initialize") {
      return response(msg.id, {
        protocolVersion: "2024-11-05",
        capabilities: { tools: {} },
        serverInfo: { name: "plain", version: "1.0" },
      });
    }
    if (msg.method === "tools/list") {
      return response(msg.id, {
        tools: [{ name: "echo", description: "Echo text" }],
      });
    }
    return errorResponse(msg.id, -32601, "method not found");
  };
}

async function waitFor(fn, timeoutMs = 1500) {
  const steps = Math.ceil(timeoutMs / 5);
  for (let i = 0; i < steps; i++) {
    const value = fn();
    if (value !== undefined) return value;
    await sleep(5);
  }
  return undefined;
}

function sentResult(t, id) {
  return t.sent.find((m) => m.id === id && m.result !== undefined);
}

function sentError(t, id) {
  return t.sent.find((m) => m.id === id && m.error !== undefined);
}

async function main() {
  const t = new FakeTransport(depthServer());
  const samplingCalls = [];
  const c = new McpClient(
    { name: "depth", timeoutMs: 300 },
    {
      transport: t,
      sampling: async (request) => {
        samplingCalls.push(request);
        const first = request.messages[0];
        return {
          text: "sampled:" + first.content.text,
          model: "fake-model",
          stopReason: "end_turn",
        };
      },
    },
  );
  await c.connect();

  // ---- resources/list 分页 + 畸形条目跳过 ----
  const resources = await c.listResources();
  r.resourcesPaginationOk =
    resources.length === 3 &&
    resources[0].uri === "demo://one" &&
    resources[0].description === "first" &&
    resources[1].uri === "demo://two" &&
    resources[2].uri === "demo://three";
  r.resourcesGetterOk = c.resources.length === 3 && c.resources[2].name === "Three";

  // ---- resources/read（text + blob 归一）----
  const contents = await c.readResource("demo://one");
  r.resourceReadOk =
    contents.contents.length === 2 &&
    contents.contents[0].text === "hello demo://one" &&
    contents.contents[1].blob === "AAEC" &&
    contents.contents[1].mimeType === "application/octet-stream";

  // ---- 资源工具注册（capability 门控）+ dispatch ----
  await c.listTools();
  registerMcpTools(c, "depth");
  const readDef = getTool("mcp__depth__read_resource");
  const listDef = getTool("mcp__depth__list_resources");
  r.resourceToolsOk =
    readDef !== null && readDef.isReadOnly === true &&
    listDef !== null && listDef.isReadOnly === true &&
    allTools().some((tool) => tool.name === "mcp__depth__read_resource") &&
    allTools().some((tool) => tool.name === "mcp__depth__list_resources");
  r.resourceToolSchemaOk =
    readDef !== null && Array.isArray(readDef.input_schema.required) &&
    readDef.input_schema.required[0] === "uri";

  const readResult = await dispatch("mcp__depth__read_resource", { uri: "demo://one" });
  r.resourceToolDispatchOk =
    readResult.isError === false &&
    readResult.output ===
      "hello demo://one\n[blob demo://one (application/octet-stream), 4 base64 chars]" &&
    readResult.details !== undefined &&
    readResult.details.mcpServer === "depth" &&
    readResult.details.mcpResourceUri === "demo://one";

  const listResult = await dispatch("mcp__depth__list_resources", {});
  r.resourceListDispatchOk =
    listResult.isError === false &&
    listResult.output.includes("demo://one (One) text/plain — first") &&
    listResult.output.includes("demo://two (Two)") &&
    listResult.output.includes("demo://three (Three)") &&
    listResult.details.mcpResourceCount === 3;

  // ---- 既有工具行为不变 ----
  const echoResult = await dispatch("mcp__depth__echo", { text: "hi" });
  r.toolsUnchangedOk = echoResult.isError === false && echoResult.output === "echo:hi";

  // ---- 入站分派：请求（有 id+method）/ 响应（有 id 无 method）/ 通知（无 id）----
  t.auto = false;
  const pendingCall = c.callTool("echo", { text: "wire" });
  const callMsg = t.sent[t.sent.length - 1];
  t.deliver({
    jsonrpc: "2.0",
    id: "srv-1",
    method: MCP_SAMPLING_METHOD,
    params: {
      messages: [{ role: "user", content: { type: "text", text: "hello sampling" } }],
      systemPrompt: "be brief",
      maxTokens: 64,
      modelPreferences: { hints: [{ name: "claude" }] },
    },
  });
  t.deliver({ jsonrpc: "2.0", method: "notifications/progress", params: { progress: 1 } });
  t.deliver(response(callMsg.id, { content: [{ type: "text", text: "echo:wire" }] }));
  const wireResult = await pendingCall;
  const samplingReply = await waitFor(() => sentResult(t, "srv-1"));
  r.responseMatchOk = wireResult.content[0].text === "echo:wire";
  r.samplingBridgeOk =
    samplingReply !== undefined &&
    samplingReply.jsonrpc === "2.0" &&
    samplingReply.result.role === "assistant" &&
    samplingReply.result.content.type === "text" &&
    samplingReply.result.content.text === "sampled:hello sampling" &&
    samplingReply.result.model === "fake-model" &&
    samplingReply.result.stopReason === "end_turn";
  r.samplingRequestOk =
    samplingCalls.length === 1 &&
    samplingCalls[0].systemPrompt === "be brief" &&
    samplingCalls[0].maxTokens === 64 &&
    samplingCalls[0].modelPreferences.hints[0].name === "claude" &&
    samplingCalls[0].messages[0].role === "user";

  // 通知（有 method 无 id）绝不回包。
  const sentBeforeNotification = t.sent.length;
  t.deliver({
    jsonrpc: "2.0",
    method: MCP_SAMPLING_METHOD,
    params: { messages: [], maxTokens: 1 },
  });
  await sleep(10);
  r.notificationIgnoredOk = t.sent.length === sentBeforeNotification;

  // 未知方法 → -32601。
  t.deliver({ jsonrpc: "2.0", id: 77, method: "roots/list", params: {} });
  const unknownError = await waitFor(() => sentError(t, 77));
  r.unknownMethodOk =
    unknownError !== undefined && unknownError.error.code === -32601 &&
    String(unknownError.error.message).includes("roots/list");

  // 扩展处理器注册（registerRequestHandler）：返回值成为 result。
  c.registerRequestHandler("test/custom", async (params) => ({ echoed: params }));
  t.deliver({ jsonrpc: "2.0", id: "srv-custom", method: "test/custom", params: { x: 1 } });
  const customReply = await waitFor(() => sentResult(t, "srv-custom"));
  r.customHandlerOk =
    customReply !== undefined && customReply.result.echoed.x === 1;

  // 非法 sampling 参数 → -32602（不调用 LLM）。
  const callsBeforeInvalid = samplingCalls.length;
  t.deliver({
    jsonrpc: "2.0",
    id: 78,
    method: MCP_SAMPLING_METHOD,
    params: { messages: [{ role: "user", content: { type: "text", text: "x" } }] },
  });
  const invalidError = await waitFor(() => sentError(t, 78));
  r.invalidParamsOk =
    invalidError !== undefined && invalidError.error.code === -32602 &&
    samplingCalls.length === callsBeforeInvalid;

  // 数值 id 原样回带。
  t.deliver({
    jsonrpc: "2.0",
    id: 79,
    method: MCP_SAMPLING_METHOD,
    params: {
      messages: [{ role: "assistant", content: { type: "text", text: "y" } }],
      maxTokens: 8,
    },
  });
  const numericReply = await waitFor(() => sentResult(t, 79));
  r.numericIdOk = numericReply !== undefined && numericReply.id === 79;

  await c.close();

  // ---- sampling 桥失败 → -32603 ----
  const tFail = new FakeTransport(depthServer());
  const cFail = new McpClient(
    { name: "fail", timeoutMs: 300 },
    {
      transport: tFail,
      sampling: async () => {
        throw new Error("llm exploded");
      },
    },
  );
  await cFail.connect();
  tFail.deliver({
    jsonrpc: "2.0",
    id: "srv-fail",
    method: MCP_SAMPLING_METHOD,
    params: {
      messages: [{ role: "user", content: { type: "text", text: "z" } }],
      maxTokens: 8,
    },
  });
  const failReply = await waitFor(() => sentError(tFail, "srv-fail"));
  r.samplingFailureOk =
    failReply !== undefined && failReply.error.code === -32603 &&
    String(failReply.error.message).includes("llm exploded");
  await cFail.close();

  // ---- sampling 超时 → abort signal + -32603 ----
  const tSlow = new FakeTransport(depthServer());
  let slowSignal = null;
  const cSlow = new McpClient(
    { name: "slow", timeoutMs: 20 },
    {
      transport: tSlow,
      sampling: (_request, signal) => {
        slowSignal = signal;
        return new Promise(() => {}); // 永不返回：由客户端超时收尾
      },
    },
  );
  await cSlow.connect();
  tSlow.deliver({
    jsonrpc: "2.0",
    id: "srv-slow",
    method: MCP_SAMPLING_METHOD,
    params: {
      messages: [{ role: "user", content: { type: "text", text: "slow" } }],
      maxTokens: 8,
    },
  });
  const slowReply = await waitFor(() => sentError(tSlow, "srv-slow"), 1500);
  r.samplingTimeoutOk =
    slowReply !== undefined && slowReply.error.code === -32603 &&
    String(slowReply.error.message).includes("timed out") &&
    slowSignal !== null && slowSignal.aborted === true;
  await cSlow.close();

  // ---- 关闭时 abort 在途 sampling（LLM signal 取消；不回包）----
  const tClose = new FakeTransport(depthServer());
  let closeSignal = null;
  const cClose = new McpClient(
    { name: "close", timeoutMs: 5000 },
    {
      transport: tClose,
      sampling: (_request, signal) => {
        closeSignal = signal;
        return new Promise(() => {});
      },
    },
  );
  await cClose.connect();
  tClose.deliver({
    jsonrpc: "2.0",
    id: "srv-close",
    method: MCP_SAMPLING_METHOD,
    params: {
      messages: [{ role: "user", content: { type: "text", text: "bye" } }],
      maxTokens: 8,
    },
  });
  await cClose.close();
  await sleep(10);
  r.closeAbortsSamplingOk =
    closeSignal !== null && closeSignal.aborted === true &&
    sentResult(tClose, "srv-close") === undefined &&
    sentError(tClose, "srv-close") === undefined;

  // ---- 无 resources capability：不注册资源工具 ----
  const tPlain = new FakeTransport(toolsOnlyServer());
  const cPlain = new McpClient({ name: "plain", timeoutMs: 300 }, { transport: tPlain });
  await cPlain.connect();
  await cPlain.listTools();
  registerMcpTools(cPlain, "plain");
  r.capabilityGateOk =
    getTool("mcp__plain__read_resource") === null &&
    getTool("mcp__plain__list_resources") === null &&
    getTool("mcp__plain__echo") !== null;
  await cPlain.close();

  const failures = Object.entries(r)
    .filter(([key, value]) => key !== "kind" && key !== "suite" && value !== true)
    .map(([key]) => key);
  print(JSON.stringify({ ...r, ok: failures.length === 0, failures }));
  if (failures.length > 0) {
    throw new Error("mcp depth selftest failed: " + failures.join(","));
  }
}

await main();