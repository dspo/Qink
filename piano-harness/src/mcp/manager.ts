/**
 * MCP 连接管理（二期 #1，客户端换成 pi 自己的 @earendil-works/pi-mcp）：
 * 按 cwd 装载配置、惰性建立连接、把工具按 durable 配方发布进 registry。
 *
 * 结构与生命周期（durable 扩展机制没有生命周期回调，状态全部收在实例里，
 * 由宿主在 harness.close 后调 close()——与 codemode 沙箱同一收尾方式）：
 *   - 服务器条目按名字全局共享（名字经 mcpNamespace 归一即 codemode 命名空间
 *     身份）：同项目多会话复用同一条连接；不同 cwd 撞名且配置不同时首个配置
 *     胜出并 report 一条「复用首个配置」（点名两个 cwd）。
 *   - ensure(cwd) 并发去重；单个服务器失败不影响其他服务器，也不抛——失败记
 *     在条目上并 report。失败条目进入 60 s 冷却：冷却过后的下一次 ensure 对它
 *     重连一次（仍失败则重新计时）。
 *   - OAuth 二期不做：配置了 auth/oauth 的条目在装载阶段就被跳过（config.ts）；
 *     HTTP 401 且未配置 Authorization 头（pi 会走 OAuth 的场景）以明确错误失败。
 *   - 每次状态变化重建扩展并 registry.install 同名就地替换：namespaces 列全部
 *     已配置服务器（连接中/失败标 pending，disabled 不标），tools 只含已连接
 *     且非 hidden 的工具（codemode/deferred exposure 标 deferred: true，模型经
 *     tool_search 按需加载；direct 不标——像内置工具一样声明给模型）。
 *   - 工具 execute → client.callTool(name, args, { signal, timeoutMs,
 *     onProgress })；结果经 toMcpModelContent + limitMcpContent（超限文本首尾
 *     保留、全文落 os.tmpdir()/steer-mcp/）；structuredOutput = 去掉 _meta 的
 *     整个 CallToolResult（codemode 脚本拿到完整结果，与 pi 一致）；MCP isError
 *     透传，无文本时补一句错误文本；onProgress → api.details；cancel 经
 *     AbortController 中断在途请求。
 */

import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  createMcpResultSchema,
  createMcpToolName,
  isMcpInputSchemaDeclarable,
  limitMcpContent,
  mcpNamespace,
  mcpServerSummary,
  McpAuthRequiredError,
  McpClient,
  McpHttpError,
  normalizeMcpInputSchema,
  StdioTransport,
  StreamableHttpTransport,
  toMcpModelContent,
  type CallToolResult,
  type LlmContent,
  type ProgressNotification,
  type Tool,
} from "@earendil-works/pi-mcp";
import {
  defineExtension,
  defineTool,
  type Extension,
  type PromptSection,
  type Registry,
  type ToolExecutionResult,
  type ToolNamespace,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { resolveConfigValueOrThrow, resolveHeadersOrThrow } from "../config-value";
import { getMcpToolExposure, loadMcpConfig, type McpConfigResult, type McpServerEntry } from "./config";

/** 客户端标识（host 侧 MCP 客户端，随 initialize 握手发给服务器）。 */
const CLIENT_INFO = { name: "steer-piano", version: "0.1.0" } as const;
/** 连接超时缺省（配置 timeout 约束的是请求，不是握手）。 */
const CONNECT_TIMEOUT_MS = 20_000;
/** 请求超时缺省（配置 timeout 单位是秒，缺省 60 s）。 */
const DEFAULT_CALL_TIMEOUT_MS = 60_000;
/** 失败后的重连冷却（冷却过后的下一次 ensure 重连一次）。 */
const RETRY_COOLDOWN_MS = 60_000;
/** stdio 连接失败时附带的 stderr 尾部长度上限。 */
const STDERR_TAIL_CHARS = 1_000;
/** 命名空间描述长度上限（与 pi 一致）。 */
const MAX_NAMESPACE_DESCRIPTION_CHARS = 250;

/** 配置 timeout（秒）→ 请求超时毫秒。 */
function callTimeoutMsOf(entry: McpServerEntry): number {
  return (entry.config.timeout ?? DEFAULT_CALL_TIMEOUT_MS / 1000) * 1000;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(-max);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}

/** 超限全文的落盘目录：os.tmpdir()/steer-mcp/。 */
async function saveOutput(data: string | Uint8Array, extension: string): Promise<string> {
  const dir = join(tmpdir(), "steer-mcp");
  await mkdir(dir, { recursive: true });
  const path = join(dir, `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}${extension}`);
  await writeFile(path, data);
  return path;
}

function textOf(content: readonly LlmContent[]): string {
  return content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
}

/**
 * 工具结果 details 的形状（宿主 ToolCard 可消费 fullOutputPath）。用 type 而非
 * interface：对象字面量类型的隐式索引签名才能赋给 durable 的 JsonValue。
 */
type McpToolDetails = {
  readonly server: string;
  readonly tool: string;
  readonly fullOutputPath?: string;
  readonly progress?: string;
};

/**
 * MCP 结果 → durable 结果：模型内容（限幅 + 全文落盘）、脚本结构化输出
 * （整个 CallToolResult 去 _meta）、isError 透传（无文本补一句）。
 */
async function convertMcpResult(server: string, tool: string, result: CallToolResult): Promise<ToolExecutionResult> {
  const converted = await toMcpModelContent(server, result, { saveOutput });
  if (result.isError === true && textOf(converted) === "") {
    converted.push({ type: "text", text: `MCP tool ${server}/${tool} returned an error` });
  }
  const { content, fullOutputPath } = await limitMcpContent(converted, saveOutput);
  const { _meta: _ignored, ...scriptResult } = result;
  const details: McpToolDetails = { server, tool, ...(fullOutputPath !== undefined ? { fullOutputPath } : {}) };
  return {
    output: content,
    details,
    // CallToolResult 是纯 JSON 形状（类型系统无法表达，这里收敛为 JsonValue）
    structuredOutput: scriptResult as unknown as JsonValue,
    ...(result.isError === true ? { isError: true } : {}),
  };
}

/** 单个服务器的管理态（名字全局唯一，即命名空间身份；首个配置胜出）。 */
interface ServerEntry {
  readonly name: string;
  /** 首次装载的配置条目（跨 cwd 共享，不按后续 cwd 的配置重连）。 */
  readonly entry: McpServerEntry;
  /** 首个装载该服务器的 cwd（「复用首个配置」报告点名用）。 */
  readonly firstCwd: string;
  /** disabled → pending → connected / failed；failed 冷却后可再 pending 一次。 */
  status: "disabled" | "pending" | "connected" | "failed";
  /** 失败原因（status = failed 时有）。 */
  reason: string | undefined;
  /** 进入 failed 的时刻（冷却计时）。 */
  failedAt: number | undefined;
  /** 已连接时的客户端与服务器 instructions（initialize 带回）。 */
  client: McpClient | undefined;
  instructions: string | undefined;
  /** 连接成功时构建一次的 durable 工具注册（hidden/不可声明的已剔除）。 */
  published: readonly ToolRegistration[];
  /** 在途连接（并发 ensure 去重用）。 */
  connecting: Promise<void> | undefined;
  /** 已报过「复用首个配置」的其他 cwd（每对只报一次）。 */
  readonly ignoredCwds: Set<string>;
}

/** section 渲染用的服务器视图（模型可读，字段全英文）。 */
export interface McpServerView {
  readonly name: string;
  readonly description: string | undefined;
  readonly state: "connected" | "connecting" | "failed" | "disabled";
  /** state = connected 时有：该服务器的工具数。 */
  readonly toolCount: number | undefined;
  /** state = failed 时有：失败原因。 */
  readonly reason: string | undefined;
}

export interface McpManagerOptions {
  readonly agentDir: string;
  readonly registry: Registry;
  /** 非致命汇报（配置错误、连接失败）。 */
  readonly report: (message: string) => void;
  /** 扩展的 prompt sections；registry.install 就地替换时原样带上。 */
  readonly sections?: readonly PromptSection<ToolRegistration>[];
  /** 失败重连冷却（毫秒）；测试注入小值，缺省 60 s。 */
  readonly retryCooldownMs?: number;
}

export class McpManager {
  private readonly agentDir: string;
  private readonly registry: Registry;
  private readonly report: (message: string) => void;
  private readonly sections: readonly PromptSection<ToolRegistration>[];
  private readonly retryCooldownMs: number;
  /** 服务器条目（按名共享；跨 cwd 合并）。 */
  private readonly servers = new Map<string, ServerEntry>();
  /** 每个 cwd 已装载的配置（装载一次，生命周期内复用）。 */
  private readonly configs = new Map<string, McpConfigResult>();
  /** 在途 ensure（按 cwd 去重）。 */
  private readonly ensures = new Map<string, Promise<void>>();
  /** 已发布的工具名（createMcpToolName 消歧：净化可能把两个工具映射到一名）。 */
  private readonly usedToolNames = new Set<string>();
  /** close 之后的连接完成不再 publish。 */
  private closed = false;

  constructor(options: McpManagerOptions) {
    this.agentDir = options.agentDir;
    this.registry = options.registry;
    this.report = options.report;
    this.sections = options.sections ?? [];
    this.retryCooldownMs = options.retryCooldownMs ?? RETRY_COOLDOWN_MS;
  }

  /**
   * 惰性连接一个 cwd 的全部服务器（并发去重；重复调用合入在途 promise）。
   * 等到该 cwd 涉及的每个服务器都到达终态（连接成功或失败）才 resolve——单个
   * 服务器失败不抛。close 后调用直接返回。
   */
  async ensure(cwd: string): Promise<void> {
    if (this.closed) return;
    const inFlight = this.ensures.get(cwd);
    if (inFlight !== undefined) return inFlight;
    const promise = this.ensureOnce(cwd).finally(() => this.ensures.delete(cwd));
    this.ensures.set(cwd, promise);
    return promise;
  }

  /** cwd 已配置服务器的渲染视图（配置顺序；未 ensure 过返回空）。 */
  viewFor(cwd: string): readonly McpServerView[] {
    const loaded = this.configs.get(cwd);
    if (loaded === undefined) return [];
    const views: McpServerView[] = [];
    for (const entry of loaded.servers) {
      const server = this.servers.get(entry.name);
      if (server === undefined) continue;
      const state: McpServerView["state"] =
        server.status === "connected" ? "connected"
        : server.status === "failed" ? "failed"
        : server.status === "disabled" ? "disabled"
        : "connecting";
      views.push({
        name: server.name,
        description: server.entry.description,
        state,
        ...(server.status === "connected" ? { toolCount: server.published.length } : { toolCount: undefined }),
        ...(server.status === "failed" ? { reason: server.reason ?? "unknown error" } : { reason: undefined }),
      });
    }
    return views;
  }

  /** 关闭全部连接并清空状态；幂等。 */
  async close(): Promise<void> {
    this.closed = true;
    const clients = [...this.servers.values()].map((server) => server.client);
    this.servers.clear();
    this.configs.clear();
    this.ensures.clear();
    this.usedToolNames.clear();
    await Promise.allSettled(
      clients.filter((client) => client !== undefined).map((client) => client.close()),
    );
  }

  // ── 装载与连接 ──────────────────────────────────────────────────────────────

  private async ensureOnce(cwd: string): Promise<void> {
    let loaded = this.configs.get(cwd);
    if (loaded === undefined) {
      loaded = loadMcpConfig(this.agentDir, cwd);
      this.configs.set(cwd, loaded);
      // 配置诊断只在首次装载时报一次：ensure 每个请求都会来，缓存命中后再报就是
      // 每请求刷屏
      for (const message of loaded.reports) this.report(message);
    }

    const work: Promise<void>[] = [];
    for (const entry of loaded.servers) {
      const existing = this.servers.get(entry.name);
      if (existing === undefined) {
        const server: ServerEntry = {
          name: entry.name,
          entry,
          firstCwd: cwd,
          status: entry.enabled ? "pending" : "disabled",
          reason: undefined,
          failedAt: undefined,
          client: undefined,
          instructions: undefined,
          published: [],
          connecting: undefined,
          ignoredCwds: new Set(),
        };
        this.servers.set(entry.name, server);
        this.publish(); // pending/disabled 命名空间先可见（脚本此时调用会 park 等注册）
        if (entry.enabled) {
          const connection = this.connect(server);
          server.connecting = connection;
          work.push(connection);
        }
        continue;
      }
      // 名字共享：复用首个配置；配置不同时报一次（点名两个 cwd）
      if (fingerprint(entry) !== fingerprint(existing.entry) && !existing.ignoredCwds.has(cwd)) {
        existing.ignoredCwds.add(cwd);
        this.report(
          `MCP 服务器 ${entry.name} 在 ${existing.firstCwd} 与 ${cwd} 的配置不同，` +
            `复用首个配置（${existing.firstCwd}）`,
        );
      }
      if (!existing.entry.enabled) continue; // disabled：无连接可言
      if (existing.status === "failed") {
        // 冷却：距失败超过冷却期则重连一次（仍失败则重新计时）
        if (existing.failedAt !== undefined && Date.now() - existing.failedAt >= this.retryCooldownMs) {
          existing.status = "pending";
          existing.reason = undefined;
          this.publish();
          const connection = this.connect(existing);
          existing.connecting = connection;
          work.push(connection);
        }
        continue;
      }
      if (existing.connecting !== undefined) work.push(existing.connecting);
    }
    await Promise.allSettled(work);
  }

  /**
   * 连接单个服务器并列出工具；失败记条目状态并 report，绝不抛。
   * close() 只关已挂到条目上的 client：连接在途（connect / listTools 的 await
   * 期间）落进 close 的那份由这里的 finally 自己收——否则子进程 / 连接会泄漏到
   * 进程结束。
   */
  private async connect(server: ServerEntry): Promise<void> {
    let transport: StdioTransport | StreamableHttpTransport | undefined;
    let client: McpClient | undefined;
    try {
      client = new McpClient({
        name: CLIENT_INFO.name,
        version: CLIENT_INFO.version,
        // 配置 timeout（秒）约束请求；握手用独立的连接超时
        requestTimeoutMs: callTimeoutMsOf(server.entry),
        connectTimeoutMs: CONNECT_TIMEOUT_MS,
        // 配置的协议版本（"auto" | "2026-07-28"）原样透传（缺省 auto）
        protocol: server.entry.config.protocol ?? "auto",
      });
      transport = this.buildTransport(server.entry);
      await client.connect(transport);
      if (this.closed) return; // 握手期间被 close：不再白跑一次 tools/list
      // 无 tools 能力的服务器（只有 prompts/resources）不答 tools/list
      const tools = client.serverCapabilities?.tools ? await client.listTools() : [];
      if (this.closed) return; // listTools 在途被 close：不往已清空的表上挂 client
      server.client = client;
      server.instructions = client.instructions?.trim() || undefined;
      server.published = this.buildTools(server, tools);
      server.status = "connected";
      server.failedAt = undefined;
    } catch (error) {
      server.status = "failed";
      server.failedAt = Date.now();
      server.reason = this.failureReason(server, error, transport);
      server.client = undefined;
      server.instructions = undefined;
      server.published = [];
      this.report(`MCP 服务器 ${server.name} 连接失败：${server.reason}`);
    } finally {
      if (this.closed && server.client !== client) await client?.close().catch(() => undefined);
      server.connecting = undefined;
      this.publish();
    }
  }

  /** 失败原因：401 且未配 Authorization 头（pi 会走 OAuth）给二期明确错误。 */
  private failureReason(
    server: ServerEntry,
    error: unknown,
    transport: StdioTransport | StreamableHttpTransport | undefined,
  ): string {
    const { config } = server.entry;
    const headers = "url" in config ? config.headers : undefined;
    const hasAuthorization = Object.keys(headers ?? {}).some((key) => key.toLowerCase() === "authorization");
    if (
      !hasAuthorization &&
      (error instanceof McpAuthRequiredError || (error instanceof McpHttpError && error.status === 401))
    ) {
      return "需要 OAuth 登录，二期未支持（可在配置里提供 Authorization 头）";
    }
    const message = errorMessage(error);
    const stderr = transport instanceof StdioTransport ? transport.stderr.trim() : "";
    return stderr !== "" ? `${message}（stderr 尾部：${tail(stderr, STDERR_TAIL_CHARS)}）` : message;
  }

  /** 按配置形态造传输层（stdio / Streamable HTTP）；配置值解析失败会抛（→ 连接失败）。 */
  private buildTransport(entry: McpServerEntry): StdioTransport | StreamableHttpTransport {
    const { config, name } = entry;
    if ("url" in config) {
      return new StreamableHttpTransport({
        url: config.url,
        // headers 每个值支持 ${VAR}/$VAR/!命令 模板，解析后随每个请求带上
        headers: resolveHeadersOrThrow(config.headers, `MCP 服务器 "${name}"`),
      });
    }
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(config.env ?? {})) {
      env[key] = resolveConfigValueOrThrow(value, `MCP 服务器 "${name}" env "${key}"`);
    }
    return new StdioTransport({
      command: config.command,
      ...(config.args !== undefined ? { args: [...config.args] } : {}),
      ...(config.cwd !== undefined ? { cwd: config.cwd } : {}),
      // 条目 env 覆盖同名变量；StdioTransport 缺省合并 process.env（inheritEnv）
      env,
      stderr: "pipe",
    });
  }

  // ── 工具发布 ────────────────────────────────────────────────────────────────

  /** 把服务器的工具列表包成 durable 工具注册（hidden 不发布；不可声明的跳过并 report）。 */
  private buildTools(server: ServerEntry, tools: readonly Tool[]): ToolRegistration[] {
    const { entry } = server;
    const namespace = {
      name: mcpNamespace(entry.name),
      description: truncate(
        mcpServerSummary(entry.description, server.instructions) || `MCP server "${entry.name}"`,
        MAX_NAMESPACE_DESCRIPTION_CHARS,
      ),
    };
    const published: ToolRegistration[] = [];
    for (const tool of tools) {
      const exposure = getMcpToolExposure(entry, tool.name);
      if (exposure === "hidden") continue; // 不发布
      if (!isMcpInputSchemaDeclarable(tool.inputSchema)) {
        this.report(`MCP 服务器 ${entry.name} 的工具 ${tool.name} 参数含模型 API 不接受的属性名，跳过发布`);
        continue;
      }
      const name = createMcpToolName(entry.name, tool.name, (candidate) => this.usedToolNames.has(candidate));
      this.usedToolNames.add(name);
      published.push(this.buildMcpTool(server, tool, name, exposure, namespace));
    }
    return published;
  }

  /** 单个 MCP 工具 → durable 工具注册（codemode/deferred → deferred: true）。 */
  private buildMcpTool(
    server: ServerEntry,
    tool: Tool,
    name: string,
    exposure: "codemode" | "deferred" | "direct",
    namespace: ToolNamespace,
  ): ToolRegistration {
    const serverName = server.entry.name;
    const toolName = tool.name;
    const title = tool.title ?? tool.annotations?.title;
    const description = tool.description?.trim() || title || `MCP tool ${toolName} from server ${serverName}`;
    const timeoutMs = callTimeoutMsOf(server.entry);
    // 在途请求的 AbortController（按调用 id 索引，cancel 中断用）
    const inFlight = new Map<string, AbortController>();
    const clientOf = (): McpClient => {
      if (server.client === undefined) throw new Error(`MCP 服务器 ${serverName} 未连接`);
      return server.client;
    };
    return defineTool({
      name,
      description,
      // MCP inputSchema 归一成对象 schema（补 type/properties，其余关键字保留）
      parameters: normalizeMcpInputSchema(tool.inputSchema),
      namespace,
      // codemode/deferred：脚本可直接调，模型经 tool_search 加载后可直调；direct 像内置工具
      ...(exposure === "direct" ? {} : { deferred: true as const }),
      // codemode 脚本的完整结果 schema：整个 CallToolResult（structuredContent = 工具自己的 outputSchema）
      structuredOutputSchema: createMcpResultSchema(tool.outputSchema),
      execute: async (args, api, context) => {
        const controller = new AbortController();
        inFlight.set(api.callId, controller);
        try {
          const result = await clientOf().callTool(toolName, isRecord(args) ? args : {}, {
            signal: controller.signal,
            timeoutMs,
            onProgress: (progress: ProgressNotification) => {
              const total = progress.total === undefined ? "" : `/${progress.total}`;
              const text = progress.message ?? `Progress ${progress.progress}${total}`;
              void api.details({ server: serverName, tool: toolName, progress: text } satisfies McpToolDetails, context)
                .catch(() => undefined);
            },
          });
          return await convertMcpResult(serverName, toolName, result);
        } catch (error) {
          const interrupted = controller.signal.aborted;
          const text = interrupted
            ? `MCP tool call interrupted: ${name}`
            : `MCP tool call failed: ${errorMessage(error)}`;
          return { isError: true, output: [{ type: "text", text }] };
        } finally {
          inFlight.delete(api.callId);
        }
      },
      cancel: async (_args, api) => {
        inFlight.get(api.callId)?.abort();
      },
    });
  }

  // ── 发布 ────────────────────────────────────────────────────────────────────

  /** 当前状态的扩展对象（工厂初次 registry.install 用；此后每次 publish 就地替换）。 */
  currentExtension(): Extension {
    return this.buildExtension();
  }

  /** 重建扩展并 registry.install 同名就地替换（namespaces 全量、tools 只含已连接非 hidden）。 */
  private publish(): void {
    if (this.closed) return;
    this.registry.install(this.buildExtension());
  }

  /** 从当前服务器状态构建扩展对象。 */
  private buildExtension(): Extension {
    const namespaces: ToolNamespace[] = [];
    const tools: ToolRegistration[] = [];
    for (const server of this.servers.values()) {
      namespaces.push({
        name: mcpNamespace(server.entry.name),
        description: namespaceDescription(server),
        // 连接中 / 失败（未连上）标 pending：脚本此时调用 <ns>__<tool> 会 park
        // 等注册（最多一分钟）；disabled 不 park（未配置启用的命名空间快速失败）
        ...(server.status === "connected" || server.status === "disabled" ? {} : { pending: true }),
      });
      tools.push(...server.published);
    }
    return defineExtension({
      name: "mcp",
      namespaces,
      ...(tools.length > 0 ? { tools } : {}),
      sections: this.sections,
    });
  }
}

/** 命名空间描述（必填字段）：description/instructions 摘要优先，否则按状态给一句。 */
function namespaceDescription(server: ServerEntry): string {
  const summary = truncate(
    mcpServerSummary(server.entry.description, server.instructions),
    MAX_NAMESPACE_DESCRIPTION_CHARS,
  );
  if (summary !== "") return summary;
  switch (server.status) {
    case "failed":
      return `MCP server "${server.name}" (unavailable: ${server.reason ?? "error"})`;
    case "pending":
      return `MCP server "${server.name}" (connecting)`;
    case "disabled":
      return `MCP server "${server.name}" (disabled)`;
    case "connected":
      return `MCP server "${server.name}"`;
  }
}

/** 条目指纹（跨 cwd 比较配置是否相同；scope 不参与——同名即共享）。 */
function fingerprint(entry: McpServerEntry): string {
  return JSON.stringify({
    config: entry.config,
    enabled: entry.enabled,
    exposure: entry.exposure,
    toolExposure: entry.toolExposure,
  });
}
