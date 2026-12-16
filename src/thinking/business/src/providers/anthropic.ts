// Anthropic Messages provider 方言（业务层，M9-b）：neutral pi 风格 messages/tools →
// Anthropic wire 请求体，前缀缓存布局稳定（architecture.md §20.2）。
// 与 openai.ts 并列：纯函数、无引擎依赖（type-only import），可被任意业务/扩展直接复用。
//
// 缓存稳定布局（请求体三段定序，前缀恒字节一致，新内容只追加尾部）：
//   1) system：text block 数组，cache_control 断点打在末块；
//   2) tools：固定数组顺序（不重排），断点打在末位 tool；
//   3) messages：经 normalizeMessages 确定性归一（相邻同角色合并），断点打在最后一条
//      user 消息的末块（tool_result 回填同属 user 角色）；历史 append-only，断点随
//      历史前移，断点之前的前缀字节不变。
// retention："short"（缺省，5m ephemeral）/ "long"（ephemeral + ttl:"1h"）/ "none"（无断点）。
// 请求体不含时间戳/随机数：相同输入恒字节相同输出（缓存命中的前提）。
//
// 工具装载 delta（M14-b，§20.2「工具增删不改数组」）：传 toolDeltas 时 `/tools` 恒取
// initialTools（首个请求的固定数组，断点仍在末位 tool），additions/removals 还原为
// tool_addition / tool_removal 内容块追加到尾部 user 消息。块若已由调用方 materialize
// 在同一条尾部 user 消息里（agent 的 live 历史），不重复追加（幂等）。不传 toolDeltas
// 时（静态工具，常见路径）输出与旧版逐字节一致。
// M21：Anthropic Messages 无原生 constrained sampling（response_format）字段，本方言
// 接受该选项但诚实忽略；结构化输出由工具 outputSchema / forced tool_use 在业务层达成。
import { normalizeMessages } from "../session.js";
import type { ChatMessage, ContentBlock } from "../session.js";
import type { AnthropicTool } from "../tools.js";
import { toolDeltaBlocks } from "../toolstate.js";
import type { ResponseFormat } from "./response_format.js";

/** prompt-cache 保留级别：short=5m / long=1h TTL / none=不注入断点。 */
export type CacheRetention = "short" | "long" | "none";

/** extended thinking 参数（原样下发；budget_tokens < max_tokens 由调用方保证）。 */
export interface AnthropicThinking {
  type: string;
  budget_tokens: number;
}

/**
 * 工具装载 delta（M14-b）：initialTools 固定为缓存前缀数组；additions/removals 以
 * append-only 内容块追加到尾部 user 消息，绝不改写 `/tools` 数组。
 */
export interface ToolDeltas {
  /** 首个请求的 tools 数组（本请求仍按它下发）。 */
  initialTools: AnthropicTool[];
  /** 本次要追加的新工具声明。 */
  additions: AnthropicTool[];
  /** 本次要移除的工具名。 */
  removals: string[];
}

/** 请求体构造选项（neutral 面；messages/tools 由本模块还原为 Anthropic 方言）。 */
export interface AnthropicRequestOptions {
  /** 模型 id（原样下发）。 */
  model: string;
  /** neutral 会话消息（pi 格式；wire 上统一为 block 数组）。 */
  messages: ChatMessage[];
  /** system prompt（以 text block 数组承载，便于缓存断点）。 */
  system: string;
  /** neutral 工具清单（Anthropic tool 形状；顺序即 wire 顺序，不重排）。 */
  tools?: AnthropicTool[];
  /** 工具装载 delta（M14-b）：提供时 `/tools` 恒用 initialTools，增删走尾部块。 */
  toolDeltas?: ToolDeltas;
  /** 输出上限（缺省 1024；Anthropic 要求 max_tokens > thinking.budget_tokens）。 */
  maxTokens?: number;
  /** extended thinking（缺省不下发）。 */
  thinking?: AnthropicThinking;
  /** 缓存断点保留级别（缺省 "short"）。 */
  cacheRetention?: CacheRetention;
  /**
   * 约束式采样（M21）：Anthropic Messages **没有原生 response_format**，本方言诚实忽略
   * 该选项（绝不注入臆造 wire 字段，请求体与不传时逐字节一致）。Anthropic 的结构化输出
   * 请在业务层用工具 outputSchema（+ forced tool_use）达成；OpenAI wire 见 ./openai.ts。
   */
  responseFormat?: ResponseFormat;
  /** provider 私有字段逃生舱：浅合并进请求体（同名覆盖）。 */
  extra?: Record<string, unknown>;
}

/** Anthropic Messages 请求体形状（构建时不做 schema 校验）。 */
type JsonObject = Record<string, unknown>;

const DEFAULT_MAX_TOKENS = 1024;

/** 断点标记：short → ephemeral；long → ephemeral + 1h TTL；none → 无。 */
function cacheControl(retention: CacheRetention): JsonObject | undefined {
  if (retention === "none") return undefined;
  if (retention === "long") return { type: "ephemeral", ttl: "1h" };
  return { type: "ephemeral" };
}

// neutral 块 → wire block（浅拷贝：块字段随生成序稳定，且不回写调用方对象）。
// image（M16-c）→ Anthropic image source：{type:"base64", media_type, data}。
// thinking/redacted_thinking：仅当本次请求开启了 extended thinking 且 thinking 块带
// signature 时回传（工具循环必需）；否则剥离（关闭 thinking 时带 thinking 块会被 API 拒）。
// tool_result 的 rich 块数组递归还原（图像可嵌在 tool_result 内容里）；string 内容不变。
function wireBlock(block: ContentBlock, allowThinking: boolean): JsonObject | null {
  // 其它 wire 的协议级回放状态不注入 Anthropic Messages。
  if (block.type === "provider_state") return null;
  if (block.type === "thinking") {
    if (!allowThinking) return null;
    const signature = block.signature ?? "";
    if (signature === "") return null; // 无签名的展示块不可回传
    return { type: "thinking", thinking: block.thinking, signature };
  }
  if (block.type === "redacted_thinking") {
    if (!allowThinking) return null;
    return { type: "redacted_thinking", data: block.data };
  }
  if (block.type === "image") {
    return {
      type: "image",
      source: { type: "base64", media_type: block.mimeType, data: block.data },
    };
  }
  if (block.type === "tool_result" && typeof block.content !== "string") {
    const content = block.content
      .map((b) => wireBlock(b, allowThinking))
      .filter((b): b is JsonObject => b !== null);
    return { ...block, content };
  }
  return { ...block } as JsonObject;
}

// system → text block 数组；断点打在末块（只有一块 = 该块）。
function systemBlocks(system: string, retention: CacheRetention): JsonObject[] {
  const blocks: JsonObject[] = [{ type: "text", text: system }];
  const cc = cacheControl(retention);
  if (cc) blocks[blocks.length - 1].cache_control = cc;
  return blocks;
}

// tools → Anthropic tool 数组（顺序保持）；断点打在末位 tool，其余不带 cache_control。
function wireTools(tools: AnthropicTool[], retention: CacheRetention): JsonObject[] {
  return tools.map((tool, i) => {
    const out: JsonObject = {
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
    };
    const cc = i === tools.length - 1 ? cacheControl(retention) : undefined;
    if (cc) out.cache_control = cc;
    return out;
  });
}

// messages → wire 数组：确定性归一后逐块还原；断点打在最后一条 user 消息的末块。
// 前缀稳定性由「不重排 + 已提交消息不可变」保证：后续 turn 只在尾部追加。
function wireMessages(messages: ChatMessage[], retention: CacheRetention, allowThinking: boolean): JsonObject[] {
  const normalized = normalizeMessages(messages);
  let lastUser = -1;
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (normalized[i].role === "user") {
      lastUser = i;
      break;
    }
  }
  return normalized.map((msg, i) => {
    const blocks = msg.content
      .map((block) => wireBlock(block, allowThinking))
      .filter((block): block is JsonObject => block !== null);
    const cc = i === lastUser ? cacheControl(retention) : undefined;
    if (cc && blocks.length > 0) blocks[blocks.length - 1].cache_control = cc;
    return { role: msg.role, content: blocks };
  });
}

// delta 块去重键：type + name（同一次装载变更的同一工具声明只表达一次）。
function deltaBlockKey(block: ContentBlock): string {
  return block.type + ":" + ("name" in block ? block.name : "");
}

// 把工具装载 delta 还原为尾部 user 消息（append-only）。
// 幂等：调用方已把同一组 delta 块 materialize 在最后一条 user 消息里时不再追加——
// agent 的 live 历史正是如此（先落盘/追加历史，再构造请求体）。
function messagesWithToolDeltas(
  messages: ChatMessage[],
  additions: readonly AnthropicTool[],
  removals: readonly string[],
): ChatMessage[] {
  const blocks = toolDeltaBlocks(additions, removals);
  if (blocks.length === 0) return messages;
  const normalized = normalizeMessages(messages);
  let tail: ContentBlock[] = [];
  for (let i = normalized.length - 1; i >= 0; i--) {
    if (normalized[i].role === "user") {
      tail = normalized[i].content;
      break;
    }
  }
  const present = new Set<string>();
  for (const block of tail) {
    if (block.type === "tool_addition" || block.type === "tool_removal") {
      present.add(deltaBlockKey(block));
    }
  }
  const missing = blocks.filter((block) => !present.has(deltaBlockKey(block)));
  if (missing.length === 0) return messages;
  return [...messages, { role: "user", content: missing }];
}

/** 构造 Anthropic Messages 请求体（stream:true；agent loop 直接 JSON.stringify）。 */
export function buildAnthropicBody(o: AnthropicRequestOptions): JsonObject {
  const retention: CacheRetention = o.cacheRetention ?? "short";
  const deltas = o.toolDeltas;
  // 工具装载 delta：/tools 固定取 initialTools（缓存前缀），增删走尾部消息块。
  const tools = deltas !== undefined ? deltas.initialTools : (o.tools ?? []);
  const messages =
    deltas !== undefined
      ? messagesWithToolDeltas(o.messages, deltas.additions, deltas.removals)
      : o.messages;
  const body: JsonObject = {
    model: o.model,
    max_tokens: o.maxTokens ?? DEFAULT_MAX_TOKENS,
    stream: true, // 必需：否则 Anthropic 返回非流式 JSON，SSE 解析器拿不到帧
    system: systemBlocks(o.system, retention),
    messages: wireMessages(messages, retention, o.thinking !== undefined),
    tools: wireTools(tools, retention),
  };
  if (o.thinking !== undefined) {
    body.thinking = { type: o.thinking.type, budget_tokens: o.thinking.budget_tokens };
  }
  // M21：o.responseFormat 刻意不写入请求体——Anthropic Messages 无原生 response_format，
  // 结构化输出走工具 outputSchema / forced tool_use（见 AnthropicRequestOptions 注释）。
  return { ...body, ...(o.extra ?? {}) };
}
