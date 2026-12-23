// OpenAI provider 方言（业务层，M5-b）：neutral pi 风格 messages/tools → OpenAI wire 请求体。
// 引擎只负责 SSE → 统一 StreamEvent（wire 由 engine:llm.chat 的 req.wire 选择）；请求体
// 构造属易变策略（provider dialect），与 Anthropic 方言（./anthropic.js）并列在本层。
// 两种 wire：
//   - openai-completions（Chat Completions）：system 消息 + assistant tool_calls +
//     role:"tool" 结果；tools = [{type:"function", function:{name,description,parameters}}]。
//   - openai-responses（Responses）：input items（message / function_call /
//     function_call_output）；tools = [{type:"function", name, description, parameters}]。
// M21：可选 responseFormat（JSON-schema constrained sampling）——Chat 映射 response_format，
// Responses 映射 text.format；它是请求参数，不进入 system/tools/messages 前缀（缓存稳定）。
// 图片（issues-1222 #3）：user 消息的 neutral image 块（{type:"image", data:<base64>,
// mimeType}）按 wire 映射为厂商形状——无图消息的 content 保持既有 string（逐字节不变）：
//   - openai-completions：content 变为块数组 [{type:"text",text}, {type:"image_url",
//     image_url:{url:"data:<mime>;base64,<data>"}}]——Chat Completions 的 image_url 内容
//     部分（官方 "Image inputs"：content 数组里的 image_url 块，url 可为 data URL）。
//   - openai-responses：content 为数组 [{type:"input_text",text}, {type:"input_image",
//     image_url:"data:<mime>;base64,<data>"}]——Responses API 的 input_image 内容部分
//     （官方 "Images"：image_url 直接吃 data URL 字符串）。
// 预算门不在方言层：三 wire 统一在 ./wire.ts buildRequestForWire 入口过
// validateImageBudget（与 read-image 工具同口径，超限拒绝不截断）。
// 纯函数、无引擎依赖（type-only import），可被任意业务/扩展直接复用。
import type { ChatMessage, ContentBlock, ProviderStateBlock } from "../session.js";
import type { AnthropicTool } from "../tools.js";
import type { ResponseFormat } from "./response_format.js";
import { normalizeImageData } from "../images.js";

export type OpenAIWire = "openai-completions" | "openai-responses";

/** 请求体构造选项（neutral 面；两种 wire 共用）。 */
export interface OpenAIRequestOptions {
  /** 模型 id（原样下发）。 */
  model: string;
  /** neutral 会话消息（pi 格式；tool_use / tool_result 块在 wire 上还原为 provider 方言）。 */
  messages: ChatMessage[];
  /** neutral system prompt（Chat：首条 system 消息；Responses：role:"system" 输入项）。 */
  system?: string;
  /** neutral 工具清单（Anthropic tool 形状；本模块转 OpenAI function tool）。 */
  tools?: AnthropicTool[];
  /** 输出上限（Chat：max_completion_tokens；Responses：max_output_tokens）。缺省 1024。 */
  maxTokens?: number;
  temperature?: number;
  /** 思考强度（Chat：reasoning_effort；Responses：reasoning.effort + summary:"auto"）。 */
  reasoningEffort?: "low" | "medium" | "high";
  /** Chat 的输出上限字段名（旧式兼容端点只认 max_tokens；缺省 max_completion_tokens）。 */
  maxTokensField?: "max_completion_tokens" | "max_tokens";
  /**
   * 约束式采样（M21）：JSON-schema structured outputs。
   * Chat → response_format；Responses → text.format（见 ./response_format.ts）。
   * 属请求参数，不进入前缀内容；配置稳定 → 请求体字节稳定（缓存不变量）。
   */
  responseFormat?: ResponseFormat;
  /** provider 私有字段逃生舱：浅合并进请求体（同名覆盖）。 */
  extra?: Record<string, unknown>;
}

/** OpenAI 请求体形状（wire 决定具体字段；构建时不做 schema 校验）。 */
type JsonObject = Record<string, unknown>;

const DEFAULT_MAX_TOKENS = 1024;

function blocksOf(content: string | ContentBlock[]): ContentBlock[] {
  return typeof content === "string" ? [{ type: "text", text: content }] : content;
}

/** user 消息是否含 image 块（无图 → content 保持 string，逐字节不变）。 */
function hasImage(blocks: readonly ContentBlock[]): boolean {
  for (const b of blocks) if (b.type === "image") return true;
  return false;
}

/** data URL（Chat image_url.url / Responses input_image.image_url 共用）。 */
function dataUrlOf(data: string, mimeType: string): string {
  return "data:" + mimeType + ";base64," + normalizeImageData(data);
}

function parametersOf(tool: AnthropicTool): JsonObject {
  return (tool.input_schema as unknown as JsonObject) ?? { type: "object", properties: {} };
}

// 缺省 json_schema 名：固定常量（不取随机/时间）→ 同配置请求体字节稳定。
const DEFAULT_RESPONSE_FORMAT_NAME = "structured_output";

// 中性 responseFormat → OpenAI 的 json_schema 规格（name/schema/strict?）。
// 只映射 type:"json_schema"；未提供 schema 或未知 type 一律不生成字段（不发明 wire 形状）。
function responseFormatSpec(rf: ResponseFormat | undefined): JsonObject | undefined {
  if (rf === undefined || rf.type !== "json_schema" || rf.jsonSchema === undefined) return undefined;
  const spec: JsonObject = {
    name: rf.name !== undefined && rf.name !== "" ? rf.name : DEFAULT_RESPONSE_FORMAT_NAME,
    schema: rf.jsonSchema,
  };
  if (rf.strict !== undefined) spec.strict = rf.strict;
  return spec;
}

/** Chat Completions 的 response_format（json_schema 嵌一层）。 */
function chatResponseFormat(rf: ResponseFormat | undefined): JsonObject | undefined {
  const spec = responseFormatSpec(rf);
  return spec === undefined ? undefined : { type: "json_schema", json_schema: spec };
}

/** Responses 的 text.format（json_schema 字段直接平铺在 format 上）。 */
function responsesText(rf: ResponseFormat | undefined): JsonObject | undefined {
  const spec = responseFormatSpec(rf);
  return spec === undefined ? undefined : { format: { type: "json_schema", ...spec } };
}

function chatTools(tools: AnthropicTool[] | undefined): JsonObject[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: parametersOf(t) },
  }));
}

// neutral 消息 → Chat Completions messages（system 消息由调用方前置）。
// assistant：文本拼为 content 字符串，tool_use → tool_calls（arguments 为 JSON 文本）；
// 非 assistant（user/tool）：tool_result → role:"tool" 消息（按 tool_call_id 配对），
// 文本 → role:"user" 消息；块序保持（tool_result 与文本交替时按序切开）。
function chatMessages(messages: ChatMessage[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (const m of messages) {
    const blocks = blocksOf(m.content);
    if (m.role === "assistant") {
      let text = "";
      const calls: JsonObject[] = [];
      for (const b of blocks) {
        if (b.type === "text") {
          text += b.text;
        } else if (b.type === "tool_use") {
          calls.push({
            id: b.id,
            type: "function",
            function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
          });
        }
      }
      const msg: JsonObject = { role: "assistant", content: text.length > 0 ? text : null };
      if (calls.length > 0) msg.tool_calls = calls;
      out.push(msg);
      continue;
    }
    let text = "";
    let parts: JsonObject[] | null = hasImage(blocks) ? [] : null; // 含图 → 块数组
    const flushText = (): void => {
      if (text.length === 0) return;
      if (parts !== null) {
        parts.push({ type: "text", text });
        text = "";
        return;
      }
      out.push({ role: "user", content: text });
      text = "";
    };
    for (const b of blocks) {
      if (b.type === "tool_result") {
        flushText();
        out.push({ role: "tool", tool_call_id: b.tool_use_id, content: b.content });
      } else if (b.type === "text") {
        text += b.text;
      } else if (b.type === "image") {
        flushText(); // 相邻文本仍合并为一块；图保持原相对顺序
        (parts as JsonObject[]).push({
          type: "image_url",
          image_url: { url: dataUrlOf(b.data, b.mimeType) },
        });
      }
    }
    flushText();
    if (parts !== null && parts.length > 0) out.push({ role: "user", content: parts });
  }
  return out;
}

// neutral 消息 → Responses input items；assistant 文本 = message(output_text)，
// tool_use = function_call(call_id/name/arguments)，tool_result = function_call_output。
// 若 assistant 消息带 provider_state（openai-responses）块，则**整段原样回放** provider
// 返回的 output items（reasoning/encrypted_content、function_call id、message phase 等），
// 不再从 neutral 块重建（避免重复且保持与推理项配对）。
function responsesInput(messages: ChatMessage[]): JsonObject[] {
  const out: JsonObject[] = [];
  for (const m of messages) {
    const blocks = blocksOf(m.content);
    if (m.role === "assistant") {
      const state = blocks.find(
        (b): b is ProviderStateBlock =>
          b.type === "provider_state" && b.provider === "openai-responses" && Array.isArray(b.items),
      );
      if (state !== undefined && state.items.length > 0) {
        for (const item of state.items) out.push(item as JsonObject);
        continue;
      }
      for (const b of blocks) {
        if (b.type === "text" && b.text.length > 0) {
          out.push({
            type: "message",
            role: "assistant",
            content: [{ type: "output_text", text: b.text, annotations: [] }],
            status: "completed",
          });
        } else if (b.type === "tool_use") {
          out.push({
            type: "function_call",
            call_id: b.id,
            name: b.name,
            arguments: JSON.stringify(b.input ?? {}),
          });
        }
      }
      continue;
    }
    const imaged = hasImage(blocks);
    let text = "";
    let parts: JsonObject[] = [];
    // 无图：沿用既有「每 text 块一条 input_text」形状（逐字节不变）；含图：文本合并为
    // 一块 input_text + input_image，图按原相对顺序。
    const flushText = (): void => {
      if (text.length === 0) return;
      parts.push({ type: "input_text", text });
      text = "";
    };
    const flushParts = (): void => {
      flushText();
      if (parts.length === 0) return;
      out.push({ role: "user", content: parts });
      parts = [];
    };
    for (const b of blocks) {
      if (b.type === "tool_result") {
        flushParts();
        out.push({ type: "function_call_output", call_id: b.tool_use_id, output: b.content });
      } else if (b.type === "text") {
        if (imaged) text += b.text;
        else parts.push({ type: "input_text", text: b.text });
      } else if (b.type === "image") {
        flushText();
        parts.push({ type: "input_image", image_url: dataUrlOf(b.data, b.mimeType) });
      }
    }
    flushParts();
  }
  return out;
}

function responsesTools(tools: AnthropicTool[] | undefined): JsonObject[] | undefined {
  if (!tools || tools.length === 0) return undefined;
  return tools.map((t) => ({
    type: "function",
    name: t.name,
    description: t.description,
    parameters: parametersOf(t),
  }));
}

/** 构造 OpenAI Chat Completions 请求体（stream:true + include_usage，agent loop 直接 JSON.stringify）。 */
export function buildOpenAIChatRequest(o: OpenAIRequestOptions): JsonObject {
  const messages: JsonObject[] = [];
  if (o.system) messages.push({ role: "system", content: o.system });
  for (const m of chatMessages(o.messages)) messages.push(m);

  const body: JsonObject = {
    model: o.model,
    messages,
    stream: true,
    stream_options: { include_usage: true },
    [o.maxTokensField ?? "max_completion_tokens"]: o.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
  const tools = chatTools(o.tools);
  if (tools) body.tools = tools;
  const responseFormat = chatResponseFormat(o.responseFormat);
  if (responseFormat) body.response_format = responseFormat;
  if (o.temperature !== undefined) body.temperature = o.temperature;
  if (o.reasoningEffort !== undefined) body.reasoning_effort = o.reasoningEffort;
  return { ...body, ...(o.extra ?? {}) };
}

/** 构造 OpenAI Responses 请求体（stream:true，store:false；input items 为中性消息的还原）。 */
export function buildOpenAIResponsesRequest(o: OpenAIRequestOptions): JsonObject {
  const input: JsonObject[] = [];
  if (o.system) input.push({ role: "system", content: o.system });
  for (const item of responsesInput(o.messages)) input.push(item);

  const body: JsonObject = {
    model: o.model,
    input,
    stream: true,
    store: false,
    max_output_tokens: o.maxTokens ?? DEFAULT_MAX_TOKENS,
  };
  const tools = responsesTools(o.tools);
  if (tools) body.tools = tools;
  const text = responsesText(o.responseFormat);
  if (text) body.text = text;
  if (o.temperature !== undefined) body.temperature = o.temperature;
  if (o.reasoningEffort !== undefined) {
    body.reasoning = { effort: o.reasoningEffort, summary: "auto" };
  }
  return { ...body, ...(o.extra ?? {}) };
}

// ---- endpoint / header 方言（与 agent.ts 的 Anthropic messagesUrl 同款智能拼接）----

function joinPath(base: string, path: string): string {
  const b = base.replace(/\/+$/, "");
  return b.endsWith("/v1") ? b + path : b + "/v1" + path;
}

/** Chat Completions endpoint（base 已含 /v1 则不再重复拼接）。 */
export function openAIChatUrl(base: string): string {
  return joinPath(base, "/chat/completions");
}

/** Responses endpoint（base 已含 /v1 则不再重复拼接）。 */
export function openAIResponsesUrl(base: string): string {
  return joinPath(base, "/responses");
}

/** 标准 OpenAI 请求头（libcurl 形状：数组、每行一条 "name: value"）。 */
export function openAIHeaders(apiKey: string, extra?: string[]): string[] {
  return ["content-type: application/json", "authorization: Bearer " + apiKey, ...(extra ?? [])];
}
