// MCP（Model Context Protocol）客户端（M15-b 工具面；M23 深度：resources + sampling）。
// 机制原语全在引擎：stdio 传输用 engine:process.spawn（M15-a 长活子进程行式交互），
// HTTP 传输用 engine:net.fetch；本文件只做 JSON-RPC 2.0 协议、工具/资源发现与调用、
// 入站请求分派与工具注册。
//
// 传输：
//   - stdio：`command args` 子进程，stdin/stdout 逐行一条 JSON-RPC 消息（newline framing）。
//     读循环 await handle.readLine()，按 id 匹配在途响应；EOF 视为断连。
//   - HTTP：每个请求 POST 到 server url；响应体为 application/json 的 JSON-RPC 消息，
//     或 text/event-stream（data: 帧）承载的消息（SSE 为 M15-b 加分面）。
//
// 入站消息三分（M23）：
//   - 响应：有 id、无 method → 匹配在途请求（未知 id = 迟到响应，丢弃）；
//   - 通知：无 id、有 method → 仅记录；
//   - 服务端请求：有 id 且有 method → 分派到请求处理器表；未知方法回 JSON-RPC
//     method-not-found；处理器异常回 JSON-RPC error。内置处理器 sampling/createMessage：
//     把服务端请求桥到 engine:llm.chat（provider 构造最小 Anthropic 请求），收流为文本后
//     回 `{role:"assistant", content:{type:"text",text}, model, stopReason}`。桥可注入
//     sampling handler 以便测试（缺省走宿主 __config 的 model/baseUrl/apiKey）。
//
// 资源（M23）：listResources 分页 resources/list；readResource 做 resources/read。
// 服务端 capabilities.resources 存在时，registerMcpTools 额外注册只读工具
// `mcp__<server>__list_resources` / `mcp__<server>__read_resource`（uri 参数），
// 让模型能发现并读取资源；与 server 自身工具同名时让位（不覆盖真实工具）。
//
// 工具注册（registerMcpTools）：发现到的每个 MCP tool → defineTool，模型可见名
// `mcp__<server>__<tool>`（净化 wire 允许字符集并限长）。MCP annotations.readOnlyHint →
// 调度 hint isReadOnly。执行 → client.callTool；content 的 text 块摊平为模型可见 output。
//
// 失败隔离（loadMcpServers）：一个 server 连接/发现失败只记录并 emit，不影响其他 server，
// 更不影响无 MCP 配置的既有行为（缺省空配置 = 完全不加载）。prompts/elicitation/OAuth
// 属宿主耦合面，延后（architecture.md §19.6 M23）。
import { clearTimeout, createAbortController, emit, log, setTimeout } from "engine:runtime";
import type { AbortSignal } from "engine:runtime";
import { spawn } from "engine:process";
import type { ProcessHandle } from "engine:process";
import * as net from "engine:net";
import { chat as llmChat } from "engine:llm";
import {
  buildRequestForWire,
  defaultBaseUrlForWire,
  endpointUrlForWire,
  headersForWire,
  resolveWire,
} from "./providers/wire.js";
import type { LlmWire } from "./providers/wire.js";
import type { ModelRoute } from "./router.js";
import { ensureFresh } from "./providers/opencode/auth_store.js";
import { resolveRouteApiKey, routeWireOptions } from "./providers/opencode/route_auth.js";
import type { ChatMessage, ContentBlock } from "./session.js";
import { defineTool } from "./tools.js";
import type { ToolResult, ToolSchema } from "./tools.js";

/** MCP 协议版本（initialize 协商；spec 2024-11-05）。 */
export const MCP_PROTOCOL_VERSION = "2024-11-05";
/** 单请求缺省超时（毫秒）：connect / tools/list / tools/call 共用，可被 config.timeoutMs 覆盖。 */
export const DEFAULT_MCP_TIMEOUT_MS = 30000;
/** 在途请求上限（防待发 Map 无界；超出即刻拒绝）。 */
export const MAX_PENDING_MCP_REQUESTS = 1024;
/** tools/list 分页上限（防 server 返回病态 nextCursor 序列）。 */
export const MAX_MCP_TOOL_PAGES = 1000;
/** resources/list 分页上限（同上）。 */
export const MAX_MCP_RESOURCE_PAGES = 1000;
/** 内置入站请求方法（server → client 的 LLM 采样桥）。 */
export const MCP_SAMPLING_METHOD = "sampling/createMessage";

/**
 * 一个 MCP server 的配置：有 command → stdio；有 url → HTTP（Streamable HTTP 的 JSON 响应面）。
 * name 是工具命名空间（`mcp__<name>__<tool>`）。headers 为 HTTP 附加请求头（可选）。
 */
export interface McpServerConfig {
  name: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  /** HTTP 附加请求头（如 Authorization）。 */
  headers?: Record<string, string>;
  /** 单请求超时毫秒（缺省 30000）。 */
  timeoutMs?: number;
}

// ---- 错误面（typed：调用方可区分超时 / 断连 / 服务端 JSON-RPC error）----

/** 单请求超时（在途请求已从表内移除；迟到响应按未知 id 丢弃）。 */
export class McpTimeoutError extends Error {
  readonly method: string;
  readonly timeoutMs: number;
  constructor(method: string, timeoutMs: number) {
    super("MCP request timed out after " + timeoutMs + "ms: " + method);
    this.name = "McpTimeoutError";
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

/** 连接已关闭（stdout EOF / 传输失败 / 客户端主动 close）；后续调用同样拒绝。 */
export class McpConnectionClosedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "McpConnectionClosedError";
  }
}

/** 服务端 JSON-RPC error 响应。 */
export class McpRpcError extends Error {
  readonly method: string;
  readonly code: number;
  readonly data: unknown;
  constructor(method: string, code: number, message: string, data?: unknown) {
    super("MCP " + method + " failed (" + code + "): " + message);
    this.name = "McpRpcError";
    this.method = method;
    this.code = code;
    this.data = data;
  }
}

// ---- MCP / JSON-RPC 值形状 ----

/** MCP content block（text/image 是 spec 核心；其余类型原样透传观察）。 */
export interface McpContentBlock {
  type: string;
  text?: string;
  data?: string;
  mimeType?: string;
  [key: string]: unknown;
}

/** tools/call 结果：content 恒为数组（畸形块已过滤）；isError 归一为 boolean。 */
export interface McpCallToolResult {
  content: McpContentBlock[];
  isError?: boolean;
}

/** MCP tool annotations（spec 2024-11-05 的 behavior hints 子集）。 */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
  [key: string]: unknown;
}

/** tools/list 归一后的工具描述。 */
export interface McpTool {
  name: string;
  description?: string;
  inputSchema?: ToolSchema;
  annotations?: McpToolAnnotations;
}

/** resources/list 归一后的资源描述（spec 2024-11-05 核心字段）。 */
export interface McpResource {
  uri: string;
  name: string;
  description?: string;
  mimeType?: string;
}

/** resources/read 单个内容块：text 与 blob（base64）至多其一，按 spec 语义由 server 选择。 */
export interface McpResourceContent {
  uri: string;
  mimeType?: string;
  text?: string;
  blob?: string;
}

/** resources/read 结果（spec 为 contents 数组；多块可能来自同一 uri 的不同表示）。 */
export interface McpResourceContents {
  contents: McpResourceContent[];
}

// ---- sampling（服务端 → 客户端 LLM 请求；M23）----

/** sampling 消息内容块（本客户端支持 text；image 原样转 provider 方言）。 */
export interface McpSamplingMessage {
  role: "user" | "assistant";
  content: McpContentBlock;
}

/** sampling/createMessage 参数（归一后；modelPreferences 保留但不参与缺省模型选择）。 */
export interface McpSamplingRequest {
  messages: McpSamplingMessage[];
  systemPrompt?: string;
  maxTokens: number;
  modelPreferences?: Record<string, unknown>;
  [key: string]: unknown;
}

/** sampling 桥返回值：收流后的 assistant 文本与产生它的物理模型。 */
export interface McpSamplingResult {
  text: string;
  model: string;
  stopReason?: string;
}

/**
 * sampling 桥（可注入）：把服务端 sampling 请求映射为一次宿主 LLM 调用。
 * signal 在客户端超时/关闭时 abort，实现方应尽快中断在途流。
 */
export type McpSamplingHandler = (
  request: McpSamplingRequest,
  signal?: AbortSignal,
) => Promise<McpSamplingResult>;

/**
 * 入站请求处理器（服务端 → 客户端）：返回值成为 JSON-RPC result；抛出 McpRpcError
 * 可指定 error code（其余异常收敛为 -32603）。signal 在客户端超时/关闭时 abort。
 */
export type McpIncomingRequestHandler = (
  params: unknown,
  signal: AbortSignal,
) => Promise<unknown>;

// ---- 传输抽象（可注入假传输做纯内存自测）----

/** 入站消息：stdio 交付原始行（字符串，由客户端解析并跳过畸形行）；HTTP 交付已解析值。 */
export interface McpTransportHandlers {
  onMessage(raw: string | unknown): void;
  onClosed(error: Error): void;
}

/** 传输面：start 后经 handlers 交付入站消息；send 发送一条 JSON-RPC 消息。
 *  signal 供可取消传输（HTTP）在请求超时/关闭时中断在途传输（stdio 同步写忽略）。 */
export interface McpTransport {
  start(handlers: McpTransportHandlers): void;
  send(message: Record<string, unknown>, signal?: AbortSignal): void | Promise<void>;
  close(): void | Promise<void>;
}

/** McpClient 选项（transport 仅供测试/嵌入方替换传输；生产路径按 config 选择）。 */
export interface McpClientOptions {
  transport?: McpTransport;
  /** 覆盖 config.timeoutMs（非法值回落缺省）。 */
  timeoutMs?: number;
  /** sampling 桥（缺省走 engine:llm + 宿主 __config；测试注入假 LLM）。 */
  sampling?: McpSamplingHandler;
  /** sampling 超时毫秒（缺省 = timeoutMs；到点 abort signal 并回 JSON-RPC error）。 */
  samplingTimeoutMs?: number;
}

/** 入站请求的 JSON-RPC error 载体（处理器可抛以指定 code；不导出为公共错误面）。 */
class McpRequestError extends Error {
  readonly code: number;
  constructor(code: number, message: string) {
    super(message);
    this.name = "McpRequestError";
    this.code = code;
  }
}

// ---- 内部工具函数 ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// JSON-RPC 响应（对服务端请求的回包）：无 method 且带 result/error。
function isRpcResponse(message: Record<string, unknown>): boolean {
  return message["method"] === undefined && ("result" in message || "error" in message);
}

function resolveTimeout(config: McpServerConfig, override?: number): number {
  const raw = override !== undefined ? override : config.timeoutMs;
  return typeof raw === "number" && Number.isFinite(raw) && raw > 0
    ? Math.floor(raw)
    : DEFAULT_MCP_TIMEOUT_MS;
}

// shell 单参数引用（spawn 经 `/bin/sh -c` 执行 command 串）：安全字符集原样，其余单引号
// 包裹并把内部 ' 转义为 '\''。command/args/env 都经此归一，避免注入。
function shellQuote(token: string): string {
  if (token === "") return "''";
  if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(token)) return token;
  return "'" + token.replace(/'/g, "'\\''") + "'";
}

// stdio 命令行：env 前缀 + command + args（全部 shell 引用）。
function buildStdioCommand(config: McpServerConfig): string {
  const parts: string[] = [];
  const env = config.env;
  if (env !== undefined && isRecord(env)) {
    const names = Object.keys(env);
    if (names.length > 0) parts.push("env");
    for (const name of names) {
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) {
        throw new Error("MCP server " + config.name + ": invalid env name: " + name);
      }
      parts.push(shellQuote(name + "=" + String(env[name])));
    }
  }
  parts.push(shellQuote(config.command ?? ""));
  const args = Array.isArray(config.args) ? config.args : [];
  for (const arg of args) parts.push(shellQuote(String(arg)));
  return parts.join(" ");
}

// SSE 响应体 → JSON-RPC 消息（仅 data: 字段；多行 data 以 '\n' 拼接；注释/其他字段忽略）。
function parseSseMessages(body: string): unknown[] {
  const out: unknown[] = [];
  let data: string[] = [];
  const flush = (): void => {
    if (data.length === 0) return;
    const text = data.join("\n");
    data = [];
    try {
      out.push(JSON.parse(text) as unknown);
    } catch {
      // 单帧畸形不影响其余帧（best-effort 观察面）
    }
  };
  for (const line of body.split(/\r?\n/)) {
    if (line === "") {
      flush();
      continue;
    }
    if (line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon < 0 ? line : line.slice(0, colon);
    let value = colon < 0 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
  }
  flush();
  return out;
}

// ---- stdio 传输 ----

class StdioMcpTransport implements McpTransport {
  private readonly config: McpServerConfig;
  private handle: ProcessHandle | null = null;
  private handlers: McpTransportHandlers | null = null;
  private closed = false;

  constructor(config: McpServerConfig) {
    this.config = config;
  }

  start(handlers: McpTransportHandlers): void {
    if (this.handle !== null) throw new Error("MCP stdio transport already started");
    this.handlers = handlers;
    this.handle = spawn(buildStdioCommand(this.config));
    void this.readLoop(this.handle);
  }

  // 读循环：逐行 await，原始行交给客户端解析（畸形行在客户端跳过）；EOF/读错误 → 断连。
  private async readLoop(handle: ProcessHandle): Promise<void> {
    try {
      for (;;) {
        const line = await handle.readLine();
        if (line === null) break;
        if (this.closed) return;
        this.handlers?.onMessage(line);
      }
      if (this.closed) return;
      this.closed = true;
      this.handlers?.onClosed(
        new McpConnectionClosedError(
          "MCP stdio server " + this.config.name + " closed its stdout",
        ),
      );
      // stdout 已 EOF：协议通道不可用，回收整组（自然退出时 kill 为幂等 no-op）。
      try {
        handle.kill();
      } catch {
        // 已退出
      }
    } catch (e) {
      if (this.closed) return;
      this.closed = true;
      this.handlers?.onClosed(
        new McpConnectionClosedError(
          "MCP stdio read failed for " + this.config.name + ": " + errorMessage(e),
        ),
      );
      try {
        handle.kill();
      } catch {
        // 已退出
      }
    }
  }

  send(message: Record<string, unknown>): void {
    if (this.closed || this.handle === null) {
      throw new McpConnectionClosedError("MCP stdio transport is closed: " + this.config.name);
    }
    // JSON.stringify 恒不产生裸换行 → 一条消息一行（stdio framing）。
    this.handle.write(JSON.stringify(message));
  }

  async close(): Promise<void> {
    if (this.closed && this.handle === null) return;
    this.closed = true;
    const handle = this.handle;
    this.handle = null;
    if (handle === null) return;
    try {
      handle.kill();
    } catch {
      // 已退出
    }
    try {
      await handle.exited;
    } catch {
      // 退出码不可得：回收已尽力（finalizer 兜底）
    }
  }
}

// ---- HTTP 传输（POST JSON-RPC；JSON 或 SSE 响应体）----

class HttpMcpTransport implements McpTransport {
  private readonly config: McpServerConfig;
  private readonly url: string;
  private handlers: McpTransportHandlers | null = null;
  private closed = false;
  private sessionId = "";

  constructor(config: McpServerConfig, url: string) {
    this.config = config;
    this.url = url;
  }

  start(handlers: McpTransportHandlers): void {
    this.handlers = handlers;
  }

  async send(message: Record<string, unknown>, signal?: AbortSignal): Promise<void> {
    if (this.closed) {
      throw new McpConnectionClosedError("MCP HTTP transport is closed: " + this.config.name);
    }
    const headers: string[] = [
      "content-type: application/json",
      "accept: application/json, text/event-stream",
    ];
    if (isRecord(this.config.headers)) {
      for (const [name, value] of Object.entries(this.config.headers)) {
        headers.push(name + ": " + String(value));
      }
    }
    // Streamable HTTP：initialize 响应可下发 Mcp-Session-Id，后续请求须回带。
    if (this.sessionId !== "") headers.push("mcp-session-id: " + this.sessionId);

    let response: net.NetResponse;
    try {
      const request: net.NetRequest = {
        url: this.url,
        method: "POST",
        headers,
        body: JSON.stringify(message),
      };
      // 请求超时/关闭时由客户端 abort：net.fetch 中断 curl 传输并 reject AbortError，
      // 不留下 300s 的在途请求拖住会话 drain。
      if (signal !== undefined) request.signal = signal;
      response = await net.fetch(request);
    } catch (e) {
      throw new McpConnectionClosedError(
        "MCP HTTP transport failed for " + this.config.name + ": " + errorMessage(e),
      );
    }
    const sid = response.headers["mcp-session-id"];
    if (typeof sid === "string" && sid !== "") this.sessionId = sid;

    const body = response.body;
    if (body.trim() === "") {
      // 通知 / 对服务端请求的响应 / 202 Accepted 无响应体是合法面；我方请求（有 id、
      // 无 result/error）缺响应体立即判协议错误。
      const sent = message;
      const idless = typeof sent["id"] !== "number" && typeof sent["id"] !== "string";
      if ((idless || isRpcResponse(sent)) && response.status >= 200 && response.status < 300) {
        return;
      }
      throw new McpConnectionClosedError(
        "MCP HTTP " + response.status + " (empty body) from " + this.config.name,
      );
    }
    const delivered = this.deliver(body, response.headers["content-type"] ?? "");
    if (delivered) return;
    if (response.status < 200 || response.status >= 300) {
      throw new McpConnectionClosedError(
        "MCP HTTP " + response.status + " from " + this.config.name + ": " + body.slice(0, 200),
      );
    }
    throw new Error(
      "MCP HTTP response from " + this.config.name + " is not a JSON-RPC message",
    );
  }

  // 解析并交付响应体：JSON（或 JSON-RPC batch 数组）优先；解析失败再按 SSE 帧尝试。
  private deliver(body: string, contentType: string): boolean {
    const messages: unknown[] = [];
    if (contentType.toLowerCase().includes("text/event-stream")) {
      messages.push(...parseSseMessages(body));
    } else {
      try {
        const parsed = JSON.parse(body) as unknown;
        if (Array.isArray(parsed)) messages.push(...parsed);
        else messages.push(parsed);
      } catch {
        messages.push(...parseSseMessages(body));
      }
    }
    if (messages.length === 0) return false;
    for (const message of messages) this.handlers?.onMessage(message);
    return true;
  }

  close(): void {
    this.closed = true;
  }
}

// ---- McpClient ----

interface PendingMcpRequest {
  method: string;
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: number;
  /** 取消在途传输（HTTP signal；stdio no-op）。 */
  abort: () => void;
  settled: boolean;
}

/**
 * 单个 MCP server 的 JSON-RPC 客户端。connect 做 initialize + notifications/initialized；
 * listTools 分页 tools/list；listResources 分页 resources/list；readResource 做
 * resources/read；callTool 做 tools/call。所有出站请求按 id 匹配、单请求可超时，
 * 断连时在途请求统一 reject McpConnectionClosedError；入站服务端请求按 method 分派
 * （内置 sampling/createMessage 桥到宿主 LLM）。
 */
export class McpClient {
  readonly name: string;
  readonly config: McpServerConfig;
  private readonly transport: McpTransport;
  private readonly timeoutMs: number;
  private readonly samplingHandler: McpSamplingHandler;
  private readonly samplingTimeoutMs: number;
  private readonly pending = new Map<number, PendingMcpRequest>();
  private readonly requestHandlers = new Map<string, McpIncomingRequestHandler>();
  private readonly incomingControllers = new Set<ReturnType<typeof createAbortController>>();
  private incomingInFlight = 0;
  private nextId = 1;
  private closed = false;
  private connected = false;
  private connectPromise: Promise<void> | null = null;
  private discoveredTools: McpTool[] = [];
  private discoveredResources: McpResource[] = [];
  private protocol = "";
  private info: Record<string, unknown> | null = null;
  private caps: Record<string, unknown> | null = null;

  constructor(config: McpServerConfig, options: McpClientOptions = {}) {
    if (!isRecord(config) || typeof config.name !== "string" || config.name === "") {
      throw new Error("MCP server config requires a non-empty name");
    }
    this.config = config;
    this.name = config.name;
    this.timeoutMs = resolveTimeout(config, options.timeoutMs);
    this.transport = options.transport ?? createTransport(config);
    this.samplingHandler = options.sampling ?? defaultSamplingHandler;
    this.samplingTimeoutMs =
      options.samplingTimeoutMs !== undefined
        ? resolveTimeout(config, options.samplingTimeoutMs)
        : this.timeoutMs;
    // 内置 sampling 处理器：入站请求表按 method 分派（扩展方可 registerRequestHandler 追加）。
    this.requestHandlers.set(MCP_SAMPLING_METHOD, (params, signal) =>
      this.handleSampling(params, signal),
    );
  }

  /** 协商出的协议版本（connect 前为空串）。 */
  get protocolVersion(): string {
    return this.protocol;
  }

  /** 服务端 serverInfo（initialize result；缺省 null）。 */
  get serverInfo(): Record<string, unknown> | null {
    return this.info;
  }

  /** 服务端 capabilities（initialize result；缺省 null）。 */
  get capabilities(): Record<string, unknown> | null {
    return this.caps;
  }

  /** 最近一次 listTools 发现的工具（顺序 = server 返回序）。 */
  get tools(): McpTool[] {
    return this.discoveredTools.slice();
  }

  /** 最近一次 listResources 发现的资源（顺序 = server 返回序）。 */
  get resources(): McpResource[] {
    return this.discoveredResources.slice();
  }

  get isConnected(): boolean {
    return this.connected && !this.closed;
  }

  /** 启动传输 + initialize 握手（幂等：并发调用共享同一 promise）。 */
  async connect(): Promise<void> {
    if (this.connected) return;
    if (this.closed) {
      throw new McpConnectionClosedError("MCP client is closed: " + this.name);
    }
    if (this.connectPromise !== null) return this.connectPromise;
    const promise = this.doConnect();
    this.connectPromise = promise;
    try {
      await promise;
    } catch (e) {
      this.connectPromise = null;
      throw e;
    }
  }

  private async doConnect(): Promise<void> {
    this.transport.start({
      onMessage: (raw) => this.handleIncoming(raw),
      onClosed: (error) => this.handleClosed(error),
    });
    const result = await this.request("initialize", {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "thinking.js", version: "0.1" },
    });
    const record = isRecord(result) ? result : {};
    this.protocol =
      typeof record["protocolVersion"] === "string" ? record["protocolVersion"] : "";
    this.info = isRecord(record["serverInfo"]) ? record["serverInfo"] : null;
    this.caps = isRecord(record["capabilities"]) ? record["capabilities"] : null;
    await this.notify("notifications/initialized");
    this.connected = true;
  }

  /** 分页取 tools/list 全量（nextCursor 驱动；畸形 tool 条目跳过；重复 cursor 防死循环）。 */
  async listTools(): Promise<McpTool[]> {
    const tools: McpTool[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_TOOL_PAGES; page++) {
      const params: Record<string, unknown> = {};
      if (cursor !== undefined) params["cursor"] = cursor;
      const result = await this.request("tools/list", params);
      if (!isRecord(result)) throw new Error("MCP tools/list result is not an object");
      const rawTools = result["tools"];
      if (Array.isArray(rawTools)) {
        for (const raw of rawTools) {
          const tool = normalizeTool(raw);
          if (tool !== null) tools.push(tool);
        }
      }
      const next = result["nextCursor"];
      if (typeof next !== "string" || next === "") break;
      if (seenCursors.has(next)) {
        log("warn", "MCP " + this.name + ": tools/list repeated cursor; stopping pagination");
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }
    this.discoveredTools = tools;
    return tools.slice();
  }

  /**
   * 分页取 resources/list 全量（nextCursor 驱动；缺 uri 的畸形条目跳过；重复 cursor 防死循环）。
   * 不要求 server 声明 resources capability：调用方决定是否尝试（工具注册按 capability 门控）。
   */
  async listResources(): Promise<McpResource[]> {
    const resources: McpResource[] = [];
    const seenCursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_MCP_RESOURCE_PAGES; page++) {
      const params: Record<string, unknown> = {};
      if (cursor !== undefined) params["cursor"] = cursor;
      const result = await this.request("resources/list", params);
      if (!isRecord(result)) throw new Error("MCP resources/list result is not an object");
      const rawResources = result["resources"];
      if (Array.isArray(rawResources)) {
        for (const raw of rawResources) {
          const resource = normalizeResource(raw);
          if (resource !== null) resources.push(resource);
        }
      }
      const next = result["nextCursor"];
      if (typeof next !== "string" || next === "") break;
      if (seenCursors.has(next)) {
        log("warn", "MCP " + this.name + ": resources/list repeated cursor; stopping pagination");
        break;
      }
      seenCursors.add(next);
      cursor = next;
    }
    this.discoveredResources = resources;
    return resources.slice();
  }

  /** 读一个资源（per-request timeout；畸形 contents 收敛为可捕获 Error）。 */
  async readResource(uri: string): Promise<McpResourceContents> {
    const result = await this.request("resources/read", { uri });
    if (!isRecord(result)) throw new Error("MCP resources/read result is not an object");
    const rawContents = result["contents"];
    if (!Array.isArray(rawContents)) {
      throw new Error("MCP resources/read result has no contents array");
    }
    const contents: McpResourceContent[] = [];
    for (const raw of rawContents) {
      const content = normalizeResourceContent(raw, uri);
      if (content !== null) contents.push(content);
    }
    if (contents.length === 0) {
      throw new Error("MCP resources/read returned no valid content for " + uri);
    }
    return { contents };
  }

  /** 调一个 MCP 工具（per-request timeout；超时/断连分别以 typed error reject）。 */
  async callTool(name: string, args?: unknown): Promise<McpCallToolResult> {
    const result = await this.request("tools/call", {
      name,
      arguments: args === undefined ? {} : args,
    });
    if (!isRecord(result)) throw new Error("MCP tools/call result is not an object");
    const content: McpContentBlock[] = [];
    const rawContent = result["content"];
    if (Array.isArray(rawContent)) {
      for (const block of rawContent) {
        if (isRecord(block) && typeof block["type"] === "string") {
          content.push(block as McpContentBlock);
        }
      }
    }
    const out: McpCallToolResult = { content, isError: result["isError"] === true };
    return out;
  }

  /**
   * 注册入站请求处理器（服务端 → 客户端）。内置 sampling/createMessage；同一 method
   * 重复注册以最后一次为准。处理器返回值作为 result；抛 McpRpcError 可指定 JSON-RPC
   * error code（其余异常收敛为 -32603）。
   */
  registerRequestHandler(method: string, handler: McpIncomingRequestHandler): void {
    if (typeof method !== "string" || method === "") {
      throw new Error("MCP incoming request method required");
    }
    if (typeof handler !== "function") {
      throw new Error("MCP incoming request handler required");
    }
    this.requestHandlers.set(method, handler);
  }

  /** sampling/createMessage 处理器：校验参数 → 桥到 LLM → 组装 spec 响应。 */
  private async handleSampling(
    params: unknown,
    signal: AbortSignal,
  ): Promise<Record<string, unknown>> {
    const request = parseSamplingRequest(params);
    const sampled = await this.samplingHandler(request, signal);
    const text = typeof sampled.text === "string" ? sampled.text : "";
    const model =
      typeof sampled.model === "string" && sampled.model !== "" ? sampled.model : "unknown";
    const result: Record<string, unknown> = {
      role: "assistant",
      content: { type: "text", text },
      model,
    };
    if (typeof sampled.stopReason === "string" && sampled.stopReason !== "") {
      result["stopReason"] = sampled.stopReason;
    }
    return result;
  }

  /** 关闭：拒绝全部在途请求 + 回收传输（stdio kill 整组；幂等）。 */
  async close(): Promise<void> {
    if (this.closed) {
      try {
        await this.transport.close();
      } catch {
        // 幂等
      }
      return;
    }
    this.closed = true;
    this.connected = false;
    this.abortIncomingRequests();
    const error = new McpConnectionClosedError("MCP client closed: " + this.name);
    for (const id of [...this.pending.keys()]) this.settleRejected(id, error);
    try {
      await this.transport.close();
    } catch (e) {
      log("warn", "MCP " + this.name + ": close failed: " + errorMessage(e));
    }
  }

  // ---- JSON-RPC 请求/通知 ----

  private request(
    method: string,
    params?: unknown,
    timeoutMs: number = this.timeoutMs,
  ): Promise<unknown> {
    if (this.closed) {
      return Promise.reject(new McpConnectionClosedError("MCP client is closed: " + this.name));
    }
    if (this.pending.size >= MAX_PENDING_MCP_REQUESTS) {
      return Promise.reject(
        new Error(
          "MCP " + this.name + ": too many pending requests (" + MAX_PENDING_MCP_REQUESTS + ")",
        ),
      );
    }
    const id = this.nextId++;
    const message: Record<string, unknown> = { jsonrpc: "2.0", id, method };
    if (params !== undefined) message["params"] = params;
    return new Promise<unknown>((resolve, reject) => {
      const controller = createAbortController();
      const entry: PendingMcpRequest = {
        method,
        resolve,
        reject,
        timer: 0,
        abort: () => controller.abort(),
        settled: false,
      };
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        this.pending.delete(id);
        controller.abort(); // 中止在途 HTTP 传输（stdio no-op）
        reject(new McpTimeoutError(method, timeoutMs));
      }, timeoutMs);
      this.pending.set(id, entry);
      let sent: void | Promise<void>;
      try {
        sent = this.transport.send(message, controller.signal);
      } catch (e) {
        this.settleRejected(
          id,
          new McpConnectionClosedError(
            "MCP " + this.name + ": transport send failed: " + errorMessage(e),
          ),
        );
        return;
      }
      Promise.resolve(sent).catch((e: unknown) => {
        this.settleRejected(
          id,
          new McpConnectionClosedError(
            "MCP " + this.name + ": transport send failed: " + errorMessage(e),
          ),
        );
      });
    });
  }

  private async notify(method: string, params?: unknown): Promise<void> {
    const message: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined) message["params"] = params;
    const controller = createAbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      await this.transport.send(message, controller.signal);
    } catch (e) {
      if (controller.signal.aborted) throw new McpTimeoutError(method, this.timeoutMs);
      throw new McpConnectionClosedError(
        "MCP " + this.name + ": notification failed: " + errorMessage(e),
      );
    } finally {
      clearTimeout(timer);
    }
  }

  // 入站：字符串先 JSON.parse（畸形行跳过并告警）；带 method 的是通知/服务端请求；
  // 否则按 id 匹配在途响应（未知 id = 超时后的迟到响应，静默丢弃）。
  private handleIncoming(raw: string | unknown): void {
    let message: unknown = raw;
    if (typeof raw === "string") {
      const text = raw.trim();
      if (text === "") return;
      try {
        message = JSON.parse(text) as unknown;
      } catch {
        log("warn", "MCP " + this.name + ": skipping malformed message: " + text.slice(0, 200));
        return;
      }
    }
    if (!isRecord(message)) return;
    const method = message["method"];
    if (typeof method === "string") {
      const requestId = message["id"];
      if (requestId === undefined) {
        // 通知（无 id）：只记录（notifications/initialized、progress、resources/updated 等）。
        log("debug", "MCP " + this.name + ": notification " + method);
        return;
      }
      if (typeof requestId !== "number" && typeof requestId !== "string") {
        // 服务端请求 id 必须是 string | number；畸形请求回 invalid request（id null）。
        this.sendRaw({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32600, message: "invalid JSON-RPC request id" },
        });
        return;
      }
      this.dispatchIncomingRequest(method, requestId, message["params"]);
      return;
    }
    const id = message["id"];
    if (typeof id !== "number") {
      log("warn", "MCP " + this.name + ": response with non-numeric id ignored");
      return;
    }
    const entry = this.pending.get(id);
    if (entry === undefined) {
      log("debug", "MCP " + this.name + ": response for unknown id " + id + " ignored");
      return;
    }
    const rpcError = message["error"];
    if (isRecord(rpcError)) {
      const code = typeof rpcError["code"] === "number" ? rpcError["code"] : -32603;
      const text =
        typeof rpcError["message"] === "string" ? rpcError["message"] : "MCP RPC error";
      this.settleRejected(id, new McpRpcError(entry.method, code, text, rpcError["data"]));
      return;
    }
    if ("result" in message) {
      this.settleResolved(id, message["result"]);
      return;
    }
    this.settleRejected(
      id,
      new Error("MCP " + this.name + ": response missing result/error for " + entry.method),
    );
  }

  // 服务端请求分派：未知 method 立即回 -32601；已知 method 异步执行，结果/错误都以
  // JSON-RPC 响应回送。超时（samplingTimeoutMs）abort signal 并回 -32603。
  private dispatchIncomingRequest(
    method: string,
    id: number | string,
    params: unknown,
  ): void {
    const handler = this.requestHandlers.get(method);
    if (handler === undefined) {
      this.sendErrorResponse(id, -32601, "method not found: " + method);
      return;
    }
    if (this.closed) {
      log("debug", "MCP " + this.name + ": request " + method + " ignored (client closed)");
      return;
    }
    if (this.incomingInFlight >= MAX_PENDING_MCP_REQUESTS) {
      this.sendErrorResponse(id, -32603, "too many in-flight MCP requests: " + this.name);
      return;
    }
    this.incomingInFlight++;
    const controller = createAbortController();
    this.incomingControllers.add(controller);
    void this.runIncomingRequest(handler, method, id, params, controller);
  }

  private async runIncomingRequest(
    handler: McpIncomingRequestHandler,
    method: string,
    id: number | string,
    params: unknown,
    controller: ReturnType<typeof createAbortController>,
  ): Promise<void> {
let timer = 0;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        // 先以 timeout 拒绝（保 message），再 abort 让桥中断在途 LLM 流。
        reject(new McpTimeoutError(method, this.samplingTimeoutMs));
        controller.abort();
      }, this.samplingTimeoutMs);
    });
    // 关闭/断连 abort 时立即收尾（不等待 handler 自行响应 signal；timer 随 finally 清理）。
    const aborted = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new Error("aborted"));
        return;
      }
      controller.signal.addEventListener("abort", () => reject(new Error("aborted")));
    });
    try {
      const work = handler(params, controller.signal);
      // 超时/关闭后 handler 的迟到 rejection 仍需被观察（避免 unhandled rejection）。
      work.catch(() => undefined);
      const result = await Promise.race([work, timeout, aborted]);
      if (!this.closed) this.sendResultResponse(id, result);
    } catch (e) {
      const code =
        e instanceof McpRequestError || e instanceof McpRpcError ? e.code : -32603;
      if (!this.closed) this.sendErrorResponse(id, code, errorMessage(e));
    } finally {
      clearTimeout(timer);
      this.incomingControllers.delete(controller);
      this.incomingInFlight--;
    }
  }

  private sendResultResponse(id: number | string, result: unknown): void {
    // JSON-RPC 响应必须有 result 成员：处理器返回 undefined 时归一为 null。
    this.sendRaw({ jsonrpc: "2.0", id, result: result === undefined ? null : result });
  }

  private sendErrorResponse(
    id: number | string | null,
    code: number,
    message: string,
  ): void {
    this.sendRaw({ jsonrpc: "2.0", id, error: { code, message } });
  }

  private sendRaw(message: Record<string, unknown>): void {
    try {
      Promise.resolve(this.transport.send(message)).catch((e: unknown) => {
        log("warn", "MCP " + this.name + ": send failed: " + errorMessage(e));
      });
    } catch (e) {
      log("warn", "MCP " + this.name + ": send failed: " + errorMessage(e));
    }
  }

  private settleResolved(id: number, value: unknown): void {
    const entry = this.pending.get(id);
    if (entry === undefined || entry.settled) return;
    this.pending.delete(id);
    entry.settled = true;
    clearTimeout(entry.timer);
    entry.abort(); // 响应已到达：确保没有残留在途传输（HTTP abort 幂等无害）
    entry.resolve(value);
  }

  private settleRejected(id: number, error: Error): void {
    const entry = this.pending.get(id);
    if (entry === undefined || entry.settled) return;
    this.pending.delete(id);
    entry.settled = true;
    clearTimeout(entry.timer);
    entry.abort();
    entry.reject(error);
  }

  // 关闭/断连时中断全部在途入站请求（sampling 的 LLM 流随 signal abort 取消）；
  // 迟到结果由 closed 标志抑制，回包不会打到已断开的传输上。
  private abortIncomingRequests(): void {
    for (const controller of [...this.incomingControllers]) controller.abort();
  }

  private handleClosed(error: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.connected = false;
    this.abortIncomingRequests();
    const closedError =
      error instanceof McpConnectionClosedError
        ? error
        : new McpConnectionClosedError("MCP " + this.name + " closed: " + errorMessage(error));
    for (const id of [...this.pending.keys()]) this.settleRejected(id, closedError);
  }
}

function createTransport(config: McpServerConfig): McpTransport {
  if (typeof config.command === "string" && config.command !== "") {
    return new StdioMcpTransport(config);
  }
  if (typeof config.url === "string" && config.url !== "") {
    return new HttpMcpTransport(config, config.url);
  }
  throw new Error(
    "MCP server " + config.name + ": requires command (stdio) or url (HTTP)",
  );
}

// ---- resources/list / resources/read 归一 ----

function normalizeResource(raw: unknown): McpResource | null {
  if (!isRecord(raw)) return null;
  const uri = raw["uri"];
  if (typeof uri !== "string" || uri === "") return null;
  const resource: McpResource = {
    uri,
    name: typeof raw["name"] === "string" && raw["name"] !== "" ? raw["name"] : uri,
  };
  if (typeof raw["description"] === "string") resource.description = raw["description"];
  if (typeof raw["mimeType"] === "string") resource.mimeType = raw["mimeType"];
  return resource;
}

function normalizeResourceContent(
  raw: unknown,
  fallbackUri: string,
): McpResourceContent | null {
  if (!isRecord(raw)) return null;
  const uri =
    typeof raw["uri"] === "string" && raw["uri"] !== "" ? raw["uri"] : fallbackUri;
  const content: McpResourceContent = { uri };
  if (typeof raw["mimeType"] === "string") content.mimeType = raw["mimeType"];
  if (typeof raw["text"] === "string") content.text = raw["text"];
  else if (typeof raw["blob"] === "string") content.blob = raw["blob"];
  else return null; // 既无 text 也无 blob：畸形内容块
  return content;
}

/** 资源清单 → 模型可见文本（每行：uri (name) mime — description）。 */
export function mcpResourcesToText(resources: McpResource[]): string {
  return resources
    .map((resource) => {
      let line = resource.uri + " (" + resource.name + ")";
      if (resource.mimeType !== undefined) line += " " + resource.mimeType;
      if (resource.description !== undefined && resource.description !== "") {
        line += " — " + resource.description;
      }
      return line;
    })
    .join("\n");
}

/** resources/read 结果 → 模型可见文本：text 原样；blob 只给占位（不内联二进制）。 */
export function mcpResourceContentsToText(contents: McpResourceContents): string {
  const parts: string[] = [];
  for (const content of contents.contents) {
    if (typeof content.text === "string") {
      parts.push(content.text);
    } else {
      parts.push(
        "[blob " +
          content.uri +
          " (" +
          (content.mimeType ?? "unknown") +
          "), " +
          (content.blob !== undefined ? content.blob.length : 0) +
          " base64 chars]",
      );
    }
  }
  return parts.length === 0 ? "[empty resource]" : parts.join("\n");
}

// ---- sampling 参数归一 + 缺省 LLM 桥 ----

// sampling/createMessage params → 归一请求；畸形参数以 -32602 拒绝（spec 要求 maxTokens
// 与 messages；本客户端支持 text/image 单块，其余 content 类型显式拒绝）。
function parseSamplingRequest(params: unknown): McpSamplingRequest {
  if (!isRecord(params)) {
    throw new McpRequestError(-32602, "sampling/createMessage requires params object");
  }
  const rawMessages = params["messages"];
  if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
    throw new McpRequestError(
      -32602,
      "sampling/createMessage requires a non-empty messages array",
    );
  }
  const messages: McpSamplingMessage[] = [];
  for (const raw of rawMessages) {
    if (!isRecord(raw)) {
      throw new McpRequestError(-32602, "sampling message must be an object");
    }
    const role = raw["role"];
    if (role !== "user" && role !== "assistant") {
      throw new McpRequestError(-32602, "sampling message role must be user or assistant");
    }
    messages.push({ role, content: samplingContentBlock(raw["content"]) });
  }
  const rawMaxTokens = params["maxTokens"];
  if (typeof rawMaxTokens !== "number" || !Number.isFinite(rawMaxTokens) || rawMaxTokens <= 0) {
    throw new McpRequestError(-32602, "sampling/createMessage requires positive maxTokens");
  }
  const rawSystem = params["systemPrompt"];
  if (rawSystem !== undefined && typeof rawSystem !== "string") {
    throw new McpRequestError(-32602, "sampling systemPrompt must be a string");
  }
  const request: McpSamplingRequest = {
    messages,
    maxTokens: Math.max(1, Math.floor(rawMaxTokens)),
  };
  if (typeof rawSystem === "string") request.systemPrompt = rawSystem;
  const preferences = params["modelPreferences"];
  if (isRecord(preferences)) request.modelPreferences = preferences;
  return request;
}

function samplingContentBlock(raw: unknown): McpContentBlock {
  if (!isRecord(raw)) {
    throw new McpRequestError(-32602, "sampling message content must be an object");
  }
  const type = raw["type"];
  if (type === "text") {
    if (typeof raw["text"] !== "string") {
      throw new McpRequestError(-32602, "sampling text content requires text string");
    }
    return { type, text: raw["text"] };
  }
  if (type === "image") {
    if (typeof raw["data"] !== "string" || typeof raw["mimeType"] !== "string") {
      throw new McpRequestError(-32602, "sampling image content requires data and mimeType");
    }
    return { type, data: raw["data"], mimeType: raw["mimeType"] };
  }
  throw new McpRequestError(-32602, "unsupported sampling content type: " + String(type));
}

// sampling 消息 → neutral ChatMessage（Anthropic provider 再还原为 wire 块）。
function samplingChatMessages(messages: McpSamplingMessage[]): ChatMessage[] {
  return messages.map((message) => {
    let block: ContentBlock;
    if (message.content.type === "text") {
      block = { type: "text", text: message.content.text ?? "" };
    } else {
      block = {
        type: "image",
        data: message.content.data ?? "",
        mimeType: message.content.mimeType ?? "application/octet-stream",
      };
    }
    return { role: message.role, content: [block] };
  });
}

/**
 * 缺省 sampling 桥：用宿主 __config 的 model/baseUrl/apiKey/wire 构造最小 LLM 请求，
 * 经 engine:llm.chat 收流为纯文本。sampling 无工具、无缓存断点（一次性的 server 请求，
 * 不污染 agent 前缀缓存）。modelPreferences 是 server 的偏好提示，缺省策略保持宿主
 * 当前模型（不在采样路径做静默模型切换；注入自定义 sampling handler 可实现路由）。
 * signal abort → stream.cancel()。
 */
// 父 agent 当前物理 route（由 agent.ts 注入；未注入时回落宿主 __config 既有行为）。
// sampling 路径与父请求同鉴权/头口径（credential 现取、bearer、x-opencode-session）。
let samplingRouteDefaults: ModelRoute | null = null;

/** 由 agent 注入当前物理 route（降级/目录刷新后同步；null = 回落 cfg 缺省）。 */
export function configureMcpLlmRoute(route: ModelRoute | null): void {
  samplingRouteDefaults = route;
}

interface SamplingLlmSettings {
  wire: LlmWire;
  model: string;
  url: string;
  headerList: string[];
}

function samplingLlmSettings(
  cfg: Record<string, string | undefined>,
  route: ModelRoute | null,
): SamplingLlmSettings {
  const wire = resolveWire(route !== null ? (route.wire ?? cfg.wire) : cfg.wire);
  const model =
    route !== null && route.model !== ""
      ? route.model
      : cfg.model !== undefined && cfg.model !== ""
        ? cfg.model
        : "claude-sonnet-4-5";
  const base =
    route !== null && route.baseUrl !== undefined && route.baseUrl !== ""
      ? route.baseUrl
      : cfg.baseUrl !== undefined && cfg.baseUrl !== ""
        ? cfg.baseUrl
        : defaultBaseUrlForWire(wire);
  const spath = typeof cfg.sessionPath === "string" ? cfg.sessionPath : undefined;
  const apiKey =
    route !== null
      ? resolveRouteApiKey(route, cfg.apiKey ?? "")
      : (cfg.apiKey ?? "");
  const headerList =
    route !== null
      ? headersForWire(wire, apiKey, routeWireOptions(route, spath))
      : headersForWire(wire, apiKey);
  return {
    wire,
    model,
    url: endpointUrlForWire(wire, base),
    headerList,
  };
}

async function defaultSamplingHandler(
  request: McpSamplingRequest,
  signal?: AbortSignal,
): Promise<McpSamplingResult> {
  const cfg: Record<string, string | undefined> = globalThis.__config || {};
  const route = samplingRouteDefaults;
  if (route !== null && route.credential !== undefined && route.credential !== "") {
    try {
      await ensureFresh(route.credential);
    } catch {
      // best-effort refresh; 沿用当前 token
    }
  }
  const settings = samplingLlmSettings(cfg, route);
  const { wire, model } = settings;
  const body = buildRequestForWire({
    wire,
    model,
    messages: samplingChatMessages(request.messages),
    system: request.systemPrompt ?? "",
    maxTokens: request.maxTokens,
    tools: [],
    cacheRetention: "none",
  });
  // 无 system prompt / 无工具时不发空块（provider 恒写这两个字段，这里按 sampling 面收敛）。
  if (request.systemPrompt === undefined || request.systemPrompt === "") delete body["system"];
  if (Array.isArray(body["tools"]) && body["tools"].length === 0) delete body["tools"];

  const stream = llmChat({
    url: settings.url,
    headerList: settings.headerList,
    wire,
    body: JSON.stringify(body),
  });
  if (signal !== undefined) {
    // 已 abort 的 signal 不再触发监听（引擎语义）：先查 aborted，再登记。
    if (signal.aborted) stream.cancel();
    else signal.addEventListener("abort", () => stream.cancel());
  }

  let text = "";
  let stopReason = "";
  for await (const event of stream) {
    if (event.type === "text_delta") {
      text += event.text || "";
    } else if (event.type === "usage" && event.stopReason) {
      stopReason = event.stopReason;
    } else if (event.type === "error") {
      throw new Error(event.error || "sampling llm stream error");
    }
  }
  const result: McpSamplingResult = { text, model };
  if (stopReason !== "") result.stopReason = stopReason;
  return result;
}

// ---- tools/list 条目归一 ----

function normalizeTool(raw: unknown): McpTool | null {
  if (!isRecord(raw)) return null;
  const name = raw["name"];
  if (typeof name !== "string" || name === "") return null;
  const tool: McpTool = { name };
  if (typeof raw["description"] === "string") tool.description = raw["description"];
  if (isRecord(raw["inputSchema"])) tool.inputSchema = raw["inputSchema"] as ToolSchema;
  if (isRecord(raw["annotations"])) {
    tool.annotations = raw["annotations"] as McpToolAnnotations;
  }
  return tool;
}

// ---- 工具注册（namespace + annotations → hints）----

const WIRE_NAME_INVALID = /[^A-Za-z0-9_-]/g;
const MAX_WIRE_TOOL_NAME = 64;

// FNV-1a 32 位：仅用于超长名截断时的稳定后缀（同名恒同值，不同名极少碰撞）。
function fnv1a(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash >>> 0;
}

/** 模型可见工具名：`mcp__<server>__<tool>`，净化 wire 字符集并限长 64。 */
export function mcpToolName(serverName: string, toolName: string): string {
  const cleaned = ("mcp__" + serverName + "__" + toolName).replace(WIRE_NAME_INVALID, "_");
  if (cleaned.length <= MAX_WIRE_TOOL_NAME) return cleaned;
  const suffix = fnv1a(cleaned).toString(36);
  const head = cleaned.slice(0, MAX_WIRE_TOOL_NAME - suffix.length - 1);
  return head + "_" + suffix;
}

/** MCP content 块 → 模型可见文本（text 原样；image 给占位；其他类型给 [type]）。 */
export function mcpContentToText(content: McpContentBlock[]): string {
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    } else if (block.type === "image") {
      parts.push("[image " + (block.mimeType ?? "unknown") + "]");
    } else {
      parts.push("[" + block.type + "]");
    }
  }
  return parts.join("\n");
}

/**
 * 把 client 最近一次 listTools() 发现的工具注册进本模块工具表（同名按 defineTool 语义覆盖）。
 * 命名空间 `mcp__<serverName>__<toolName>`；annotations.readOnlyHint=true → isReadOnly。
 * 执行失败（超时/断连/RPC error）按工具框架契约收敛为 isError 结果文本（异常不逃逸）。
 */
export function registerMcpTools(client: McpClient, serverName: string): void {
  for (const tool of client.tools) {
    const wireName = mcpToolName(serverName, tool.name);
    const readOnly = tool.annotations?.readOnlyHint === true;
    defineTool({
      name: wireName,
      description:
        tool.description ??
        "MCP tool " + tool.name + " from server " + serverName + ".",
      input_schema: tool.inputSchema ?? { type: "object", properties: {} },
      isReadOnly: readOnly,
      execute: async (args: unknown): Promise<ToolResult> => {
        try {
          const result = await client.callTool(tool.name, args === undefined ? {} : args);
          return {
            output: mcpContentToText(result.content),
            isError: result.isError === true,
            details: { mcpServer: serverName, mcpTool: tool.name },
          };
        } catch (e) {
          return { output: String(e), isError: true };
        }
      },
    });
  }
  registerMcpResourceTools(client, serverName);
}

/**
 * 资源工具（M23）：server 声明 resources capability 时，注册
 *   - `mcp__<server>__list_resources`（无参，只读）→ resources/list；
 *   - `mcp__<server>__read_resource`（uri，只读）→ resources/read。
 * 与 server 自身工具同名时让位（真实工具优先，绝不覆盖）。
 */
function registerMcpResourceTools(client: McpClient, serverName: string): void {
  const caps = client.capabilities;
  if (caps === null || !isRecord(caps["resources"])) return;
  const occupied = new Set(client.tools.map((tool) => mcpToolName(serverName, tool.name)));

  const readName = mcpToolName(serverName, "read_resource");
  if (!occupied.has(readName)) {
    defineTool({
      name: readName,
      description:
        "Read a resource from MCP server " +
        serverName +
        " by URI. Use " +
        mcpToolName(serverName, "list_resources") +
        " to discover available URIs.",
      input_schema: {
        type: "object",
        properties: {
          uri: { type: "string", description: "Resource URI (e.g. file:///path or custom://id)" },
        },
        required: ["uri"],
      },
      isReadOnly: true,
      execute: async (args: unknown): Promise<ToolResult> => {
        const uri =
          isRecord(args) && typeof args["uri"] === "string" ? args["uri"] : "";
        if (uri === "") {
          return { output: "MCP " + serverName + ": read_resource requires uri", isError: true };
        }
        try {
          const contents = await client.readResource(uri);
          return {
            output: mcpResourceContentsToText(contents),
            details: { mcpServer: serverName, mcpResourceUri: uri },
          };
        } catch (e) {
          return { output: String(e), isError: true };
        }
      },
    });
  }

  const listName = mcpToolName(serverName, "list_resources");
  if (!occupied.has(listName)) {
    defineTool({
      name: listName,
      description: "List resources available from MCP server " + serverName + ".",
      input_schema: { type: "object", properties: {} },
      isReadOnly: true,
      execute: async (): Promise<ToolResult> => {
        try {
          const resources = await client.listResources();
          return {
            output:
              resources.length === 0
                ? "[no resources]"
                : mcpResourcesToText(resources),
            details: { mcpServer: serverName, mcpResourceCount: resources.length },
          };
        } catch (e) {
          return { output: String(e), isError: true };
        }
      },
    });
  }
}

// ---- 多 server 装载（失败隔离）----

// 成功装载的 client（进程级；closeMcpServers 在 run 收尾统一关闭）。
const activeClients: McpClient[] = [];

/** loadMcpServers 选项（clientFor 供测试注入假传输；生产缺省按 config 建真实 client）。 */
export interface LoadMcpServersOptions {
  clientFor?: (config: McpServerConfig) => McpClient;
}

/**
 * 连接并装载一组 MCP server：connect → listTools → registerMcpTools。单个 server 的
 * 连接/发现/注册失败只 emit mcp_server_error + log，随后关闭该 client 并继续下一个
 * （一个坏 server 不影响其他 server，也不影响 agent 主流程）。
 */
export async function loadMcpServers(
  configs: McpServerConfig[],
  options: LoadMcpServersOptions = {},
): Promise<void> {
  for (const config of configs) {
    const serverName =
      isRecord(config) && typeof config.name === "string" ? config.name : "";
    let client: McpClient | null = null;
    try {
      if (serverName === "") throw new Error("MCP server entry requires a non-empty name");
      client = options.clientFor !== undefined ? options.clientFor(config) : new McpClient(config);
      await client.connect();
      const tools = await client.listTools();
      registerMcpTools(client, serverName);
      activeClients.push(client);
      emit("mcp_server_connected", {
        server: serverName,
        protocolVersion: client.protocolVersion,
        tools: tools.map((tool) => tool.name),
      });
      log("info", "MCP server " + serverName + " connected (" + tools.length + " tool(s))");
    } catch (e) {
      const message = errorMessage(e);
      emit("mcp_server_error", { server: serverName, message });
      log("warn", "MCP server " + (serverName === "" ? "?" : serverName) + " failed: " + message);
      if (client !== null) {
        try {
          await client.close();
        } catch {
          // 失败面已记录；关闭失败不覆盖原始错误
        }
      }
    }
  }
}

/** 关闭全部已装载的 MCP client（run 收尾调用；幂等）。 */
export async function closeMcpServers(): Promise<void> {
  const clients = activeClients.splice(0);
  for (const client of clients) {
    try {
      await client.close();
    } catch (e) {
      log("warn", "MCP " + client.name + ": close failed: " + errorMessage(e));
    }
  }
}
