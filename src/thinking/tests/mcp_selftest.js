// MCP 客户端 focused 自测（M15-b）：JSON-RPC id 匹配 / 通知忽略 / 畸形行跳过 /
// 超时与断连 typed error / 分页 tools/list / namespace 注册 + annotations → hints /
// dispatch 端到端 / 多 server 失败隔离。全程用内存假传输（不 spawn、不发网络）。
// 经 `harness run tests/mcp_selftest.js` 执行（ctest mcp）；结果 {"kind":"mcpselftest",...}
// raw JSON 写 stdout。
import { clearTimeout, print, setTimeout, sleep } from "engine:runtime";
import {
  McpClient,
  McpConnectionClosedError,
  McpTimeoutError,
  closeMcpServers,
  loadMcpServers,
  mcpToolName,
  registerMcpTools,
} from "../business/mcp.js";
import { allTools, dispatch, getTool } from "../business/tools.js";

const r = { kind: "mcpselftest" };

function response(id, result) {
  return { jsonrpc: "2.0", id, result };
}

// 内存假传输：send 记录消息；handler 非空时按消息即时回一条响应（auto=false 可停用）。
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
  raw(line) {
    this.onMessage(line);
  }
  fail(error) {
    this.onClosed(error instanceof Error ? error : new Error(String(error)));
  }
  close() {
    this.closed = true;
  }
}

// 假 MCP server 剧本：initialize / tools/list（两页，含畸形条目）/ tools/call。
function fakeServer() {
  return (msg) => {
    if (msg.id === undefined) return undefined; // notification：不响应
    switch (msg.method) {
      case "initialize":
        return response(msg.id, {
          protocolVersion: "2024-11-05",
          capabilities: { tools: { listChanged: true } },
          serverInfo: { name: "fake", version: "9.9" },
        });
      case "tools/list": {
        const cursor = msg.params && msg.params.cursor;
        if (cursor === "page2") {
          return response(msg.id, {
            tools: [{
              name: "read",
              description: "Read-only tool",
              inputSchema: { type: "object", properties: {} },
              annotations: { readOnlyHint: true },
            }],
          });
        }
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
            { name: "fail", description: "Always fails" },
            { bogus: true },      // 畸形：无 name
            { name: 42 },         // 畸形：name 非字符串
          ],
          nextCursor: "page2",
        });
      }
      case "tools/call": {
        const params = msg.params || {};
        if (params.name === "fail") {
          return response(msg.id, { content: [{ type: "text", text: "bad" }], isError: true });
        }
        const text = params.arguments && params.arguments.text ? params.arguments.text : "";
        return response(msg.id, {
          content: [
            { type: "text", text: "echo:" + text },
            { type: "image", data: "AA==", mimeType: "image/png" },
          ],
        });
      }
      default:
        return {
          jsonrpc: "2.0",
          id: msg.id,
          error: { code: -32601, message: "method not found" },
        };
    }
  };
}

async function main() {
  // ---- connect：initialize 参数形状 + initialized 通知（无 id）+ serverInfo/capabilities ----
  const t1 = new FakeTransport(fakeServer());
  const c1 = new McpClient({ name: "srv", command: "fake", timeoutMs: 200 }, { transport: t1 });
  await c1.connect();
  const init = t1.sent.find((m) => m.method === "initialize");
  r.connectOk =
    init !== undefined && init.jsonrpc === "2.0" && typeof init.id === "number" &&
    init.params.protocolVersion === "2024-11-05" &&
    init.params.clientInfo.name === "thinking.js" &&
    init.params.clientInfo.version === "0.1";
  const initialized = t1.sent.find((m) => m.method === "notifications/initialized");
  r.notificationOk = initialized !== undefined && initialized.id === undefined;
  r.serverInfoOk =
    c1.serverInfo !== null && c1.serverInfo.name === "fake" &&
    c1.capabilities !== null && c1.capabilities.tools !== undefined &&
    c1.protocolVersion === "2024-11-05";

  // ---- tools/list 分页 + 畸形条目跳过 + annotations ----
  const tools = await c1.listTools();
  r.paginationOk =
    tools.length === 3 && tools[0].name === "echo" && tools[1].name === "fail" &&
    tools[2].name === "read";
  r.annotationsOk = tools[2].annotations !== undefined &&
    tools[2].annotations.readOnlyHint === true;

  // ---- id 匹配（乱序响应）+ 通知忽略 + 畸形行跳过 ----
  t1.auto = false;
  const pA = c1.callTool("echo", { text: "A" });
  const pB = c1.callTool("echo", { text: "B" });
  const calls = t1.sent.filter((m) => m.method === "tools/call");
  r.idsOk = calls.length === 2 && calls[0].id !== calls[1].id;
  // 先回第二个、插入通知与畸形行、再回第一个：按 id 而非顺序交付。
  t1.deliver(response(calls[1].id, { content: [{ type: "text", text: "B" }] }));
  t1.deliver(JSON.stringify({ jsonrpc: "2.0", method: "notifications/progress", params: {} }));
  t1.raw("{definitely not json");
  t1.deliver("not even an object");
  t1.deliver(response(calls[0].id, { content: [{ type: "text", text: "A" }] }));
  const [a, b] = await Promise.all([pA, pB]);
  r.outOfOrderOk = a.content[0].text === "A" && b.content[0].text === "B";
  r.malformedOk = true; // 走到这里未抛：畸形行/未知通知被跳过

  // ---- 超时 typed error（connect 与 tools/call 各一）----
  const t2 = new FakeTransport();
  const c2 = new McpClient({ name: "silent", timeoutMs: 20 }, { transport: t2 });
  let connectErr = null;
  try {
    await c2.connect();
  } catch (e) {
    connectErr = e;
  }
  r.timeoutConnectOk =
    connectErr instanceof McpTimeoutError && connectErr.name === "McpTimeoutError" &&
    connectErr.method === "initialize";
  await c2.close();

  const t3 = new FakeTransport(fakeServer());
  const c3 = new McpClient({ name: "silentcall", timeoutMs: 25 }, { transport: t3 });
  await c3.connect();
  t3.auto = false;
  let callErr = null;
  try {
    await c3.callTool("echo", { text: "never" });
  } catch (e) {
    callErr = e;
  }
  r.timeoutCallOk =
    callErr instanceof McpTimeoutError && callErr.method === "tools/call" &&
    callErr.timeoutMs === 25;
  await c3.close();

  // ---- 断连 typed error：在途请求 + 后续调用同样拒绝 ----
  const t4 = new FakeTransport(fakeServer());
  const c4 = new McpClient({ name: "drop", timeoutMs: 500 }, { transport: t4 });
  await c4.connect();
  t4.auto = false;
  const pending = c4.callTool("echo", { text: "lost" });
  t4.fail(new Error("socket gone"));
  let closedErr = null;
  try {
    await pending;
  } catch (e) {
    closedErr = e;
  }
  let afterErr = null;
  try {
    await c4.callTool("echo", {});
  } catch (e) {
    afterErr = e;
  }
  r.closedOk =
    closedErr instanceof McpConnectionClosedError &&
    afterErr instanceof McpConnectionClosedError;
  await c4.close();

  // ---- namespace 注册 + annotations → hints + dispatch 端到端 ----
  const t5 = new FakeTransport(fakeServer());
  const c5 = new McpClient({ name: "srv", timeoutMs: 200 }, { transport: t5 });
  await c5.connect();
  await c5.listTools();
  registerMcpTools(c5, "srv");
  const echoDef = getTool("mcp__srv__echo");
  const readDef = getTool("mcp__srv__read");
  r.namespaceOk =
    echoDef !== null && readDef !== null &&
    allTools().some((tool) => tool.name === "mcp__srv__echo");
  r.hintsOk = echoDef !== null && echoDef.isReadOnly === false &&
    readDef !== null && readDef.isReadOnly === true;
  r.schemaOk = echoDef !== null && echoDef.description === "Echo text" &&
    Array.isArray(echoDef.input_schema.required) && echoDef.input_schema.required[0] === "text";
  const result = await dispatch("mcp__srv__echo", { text: "hi" });
  r.dispatchOk =
    result.isError === false && result.output === "echo:hi\n[image image/png]" &&
    result.details !== undefined && result.details.mcpServer === "srv" &&
    result.details.mcpTool === "echo";
  const failed = await dispatch("mcp__srv__fail", {});
  r.isErrorPassthroughOk = failed.isError === true && failed.output === "bad";

  // ---- 工具名净化/限长 ----
  r.sanitizeOk = mcpToolName("my srv/v1", "do.thing") === "mcp__my_srv_v1__do_thing";
  const longName = mcpToolName("s".repeat(40), "t".repeat(40));
  r.nameLengthOk = longName.length <= 64 && longName.startsWith("mcp__");

  // ---- 多 server 失败隔离：坏配置 + tools/list RPC error 都不影响好 server ----
  const goodTransport = new FakeTransport(fakeServer());
  const goodClient = new McpClient({ name: "good", timeoutMs: 200 }, { transport: goodTransport });
  const brokenTransport = new FakeTransport((msg) => {
    if (msg.id !== undefined && msg.method === "tools/list") {
      return { jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "no tools" } };
    }
    return fakeServer()(msg);
  });
  const brokenClient = new McpClient({ name: "broken", timeoutMs: 200 }, { transport: brokenTransport });
  await loadMcpServers(
    [{ name: "bad" }, { name: "broken" }, { name: "good" }],
    {
      clientFor: (config) => {
        if (config.name === "good") return goodClient;
        if (config.name === "broken") return brokenClient;
        return new McpClient(config); // 无 command/url → 构造函数抛错（被隔离）
      },
    },
  );
  r.isolationOk =
    getTool("mcp__good__echo") !== null && getTool("mcp__broken__echo") === null &&
    getTool("mcp__bad__echo") === null;
  await closeMcpServers();
  r.closeOk = goodTransport.closed === true && brokenTransport.closed === true;

  // ---- engine:runtime.clearTimeout（HTTP/stdio 请求超时的取消面）：幂等 + 不触发 ----
  const fired = [];
  const timerId = setTimeout(() => fired.push("x"), 30);
  r.clearTimerOk =
    clearTimeout(timerId) === true && clearTimeout(timerId) === false &&
    clearTimeout(12345) === false;
  await sleep(50);
  r.clearTimerNoFire = fired.length === 0 && clearTimeout(timerId) === false;

  // 手工建的 client 收尾（不占用会话 drain）
  await c1.close();
  await c5.close();

  const failures = Object.entries(r)
    .filter(([key, value]) => key !== "kind" && value !== true)
    .map(([key]) => key);
  print(JSON.stringify({ ...r, ok: failures.length === 0, failures }));
  if (failures.length > 0) {
    throw new Error("mcp selftest failed: " + failures.join(","));
  }
}

await main();
