// Provider wire 公共接线（业务层，P3 泳道 M5-b 接线）：三种标准 wire 的统一
// endpoint / header / 请求体分派。agent / subagent / compaction / mcp sampling 共用，
// 避免各调用点各自硬编码 Anthropic 形状。
//
// 边界：只做「路线级」分派（wire → endpoint/headers/body builder），方言细节仍在
// ./anthropic.ts 与 ./openai.ts；纯函数、无引擎依赖（type-only import 可复用。
import type { ChatMessage } from "../session.js";
import type { AnthropicTool } from "../tools.js";
import { buildAnthropicBody } from "./anthropic.js";
import type { AnthropicThinking, CacheRetention, ToolDeltas } from "./anthropic.js";
import {
  buildOpenAIChatRequest,
  buildOpenAIResponsesRequest,
  openAIChatUrl,
  openAIHeaders,
  openAIResponsesUrl,
} from "./openai.js";
import type { ResponseFormat } from "./response_format.js";
import { base64Decode, normalizeImageData, validateImageBudget } from "../images.js";

/**
 * 图片预算门（issues-1222 #3）：三种 wire 同口径——user 消息顶层的 image 块逐张过
 * validateImageBudget（5 MiB / 8000px，与 read-image 工具同源），任一张超限或格式
 * 不可识别 → 抛 image_budget_exceeded（拒绝、不静默截断/丢弃）。放在统一入口而非
 * 各方言层：方言层只做形状映射，预算是「进入模型上下文」的横切约束。无图请求体
 * 不经过任何新分支（零开销、逐字节不变）。
 */
export function assertImageBudget(messages: readonly ChatMessage[]): void {
  for (const m of messages) {
    if (m.role !== "user" || typeof m.content === "string") continue;
    for (const block of m.content) {
      if (block.type !== "image") continue;
      const bytes = base64Decode(normalizeImageData(block.data));
      const verdict = validateImageBudget(bytes);
      if (!verdict.ok) {
        throw new Error("image_budget_exceeded: " + (verdict.reason ?? "rejected"));
      }
    }
  }
}

/** 与 engine:llm 的 LlmWire 同集合。 */
export type LlmWire = "anthropic-messages" | "openai-completions" | "openai-responses";

export const SUPPORTED_WIRES: readonly LlmWire[] = [
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
];

export function isLlmWire(value: unknown): value is LlmWire {
  return value === "anthropic-messages" || value === "openai-completions" || value === "openai-responses";
}

/** 归一 wire：空/未设 → fallback；未知值抛错（配错立即暴露，不静默降级）。 */
export function resolveWire(value: string | undefined, fallback: LlmWire = "anthropic-messages"): LlmWire {
  if (value === undefined || value === "") return fallback;
  if (isLlmWire(value)) return value;
  throw new Error("unsupported wire: " + value);
}

/** 无显式 baseUrl 时的厂商默认根。 */
export function defaultBaseUrlForWire(wire: LlmWire): string {
  return wire === "anthropic-messages" ? "https://api.anthropic.com" : "https://api.openai.com";
}

function messagesUrl(base: string): string {
  const trimmed = base.replace(/\/+$/, "");
  return trimmed.endsWith("/v1") ? trimmed + "/messages" : trimmed + "/v1/messages";
}

/** wire → 完整 endpoint URL（base 已含 /v1 则智能拼接，不重复）。 */
export function endpointUrlForWire(wire: LlmWire, baseUrl: string): string {
  if (wire === "anthropic-messages") return messagesUrl(baseUrl);
  if (wire === "openai-completions") return openAIChatUrl(baseUrl);
  return openAIResponsesUrl(baseUrl);
}

/** wire 请求头可选项（缺省完全不传 → 输出与旧版逐字节一致）。 */
export interface WireHeaderOptions {
  /** anthropic wire 的鉴权头风格：缺省 api-key（x-api-key）；bearer 用 Authorization Bearer。 */
  auth?: "api-key" | "bearer";
  /** 追加静态头行（libcurl 形状 "name: value"），位于末尾。 */
  headers?: string[];
}

/** wire → 请求头（libcurl 形状，每行一条 "name: value"）。 */
export function headersForWire(
  wire: LlmWire,
  apiKey: string,
  opts?: WireHeaderOptions,
): string[] {
  let headers: string[];
  if (wire === "anthropic-messages") {
    headers =
      opts?.auth === "bearer"
        ? [
            "content-type: application/json",
            "authorization: Bearer " + apiKey,
            "anthropic-version: 2023-06-01",
          ]
        : [
            "content-type: application/json",
            "x-api-key: " + apiKey,
            "anthropic-version: 2023-06-01",
          ];
  } else {
    // 两种 OpenAI wire 本来就用 Authorization: Bearer；opts.auth 对它们不改变头面。
    headers = openAIHeaders(apiKey);
  }
  if (opts?.headers !== undefined && opts.headers.length > 0) {
    for (const h of opts.headers) headers.push(h);
  }
  return headers;
}

/** agent 业务对 OpenAI wire 的缺省输出上限（reasoning 未开启时；避免 1024 过小）。 */
export const DEFAULT_OPENAI_AGENT_MAX_TOKENS = 8192;

/** 一次请求的 neutral 参数（provider 方言各自取用所需子集）。 */
export interface WireRequestParams {
  wire: LlmWire;
  model: string;
  messages: ChatMessage[];
  system?: string;
  tools?: AnthropicTool[];
  maxTokens?: number;
  /** Anthropic extended thinking（OpenAI wire 忽略）。 */
  thinking?: AnthropicThinking;
  /** OpenAI reasoning effort（Anthropic wire 忽略）。 */
  reasoningEffort?: "low" | "medium" | "high";
  /** Anthropic 缓存断点保留级别（OpenAI 自动缓存，忽略）。 */
  cacheRetention?: CacheRetention;
  /** Anthropic 工具装载 append-only delta（OpenAI wire 忽略，直接用 tools 当前清单）。 */
  toolDeltas?: ToolDeltas;
  temperature?: number;
  responseFormat?: ResponseFormat;
  /** provider 私有字段逃生舱。 */
  extra?: Record<string, unknown>;
}

/** 构造指定 wire 的请求体（对象；调用方 JSON.stringify）。 */
export function buildRequestForWire(p: WireRequestParams): Record<string, unknown> {
  assertImageBudget(p.messages);
  if (p.wire === "anthropic-messages") {
    const options: Parameters<typeof buildAnthropicBody>[0] = {
      model: p.model,
      messages: p.messages,
      system: p.system ?? "",
      tools: p.tools,
    };
    if (p.maxTokens !== undefined) options.maxTokens = p.maxTokens;
    if (p.thinking !== undefined) options.thinking = p.thinking;
    if (p.cacheRetention !== undefined) options.cacheRetention = p.cacheRetention;
    if (p.toolDeltas !== undefined) options.toolDeltas = p.toolDeltas;
    if (p.responseFormat !== undefined) options.responseFormat = p.responseFormat;
    if (p.extra !== undefined) options.extra = p.extra;
    return buildAnthropicBody(options);
  }
  const options: Parameters<typeof buildOpenAIChatRequest>[0] = {
    model: p.model,
    messages: p.messages,
  };
  if (p.system !== undefined) options.system = p.system;
  if (p.tools !== undefined) options.tools = p.tools;
  if (p.maxTokens !== undefined) options.maxTokens = p.maxTokens;
  if (p.temperature !== undefined) options.temperature = p.temperature;
  if (p.reasoningEffort !== undefined) options.reasoningEffort = p.reasoningEffort;
  if (p.responseFormat !== undefined) options.responseFormat = p.responseFormat;
  if (p.extra !== undefined) options.extra = p.extra;
  return p.wire === "openai-completions"
    ? buildOpenAIChatRequest(options)
    : buildOpenAIResponsesRequest(options);
}