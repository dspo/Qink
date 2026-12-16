// 上下文管理（业务层，M12；architecture.md §19.2 M12 / §20.3「compaction 唯一被许可的
// 前缀重写」）。token 预算 / 阈值判定 / 切点选择 / 结构化摘要 / 会话级压缩在此（策略层）；
// token 计量与模型无关剪枝已抽为可换 seam（M18）：./tokenmeter.ts / ./pruner.ts。
// 引擎只提供 JSONL append 与 LLM 传输原语。
//
// 缓存不变量（§20）：
//   - summarization 请求恒 cacheRetention:"none"（无 cache_control 断点）——它是
//     sanctioned 前缀重写，不得污染正常 turn 的 prompt cache。
//   - 正常 turn 的请求体只由 agent loop 的 buildBody 构造，本模块只读会话/发摘要请求，
//     不改动历史字节。
//   - microcompact 走 append-only `context_edit` entry（M10）：持久前缀字节不变，投影期
//     替换旧 toolResult 内容。
//
// 持久化：compaction 结果落 `compaction` entry（M10 pi v3 格式），重建语义由
// ./session.ts 的 buildContextEntries/buildSessionContext 提供——本模块只负责「何时压、
// 压到哪、摘要什么」。
//
// 计量口径归 ./tokenmeter.ts（chars/4 近似 + provider usage 权威）：仅用于阈值与切点
// 决策，不作为计费/硬限制依据。真实用量优先消费 M9 usage（lastUsage 已计量前缀）。
import { chat } from "engine:llm";
import * as session from "./session.js";
import { buildRequestForWire } from "./providers/wire.js";
import type { LlmWire } from "./providers/wire.js";
import { UsageAccumulator } from "./usage.js";
import type { Usage } from "./usage.js";
import { DEFAULT_CAPACITY_RATIO, getPruner } from "./pruner.js";
import { estimateEntriesTokens, estimateEntryTokens, estimateTokens, getTokenMeter } from "./tokenmeter.js";

export { CLEARED_TOOL_RESULT } from "./pruner.js";
export { estimateTokens };

// 仅 text 块（字符串内容按整串处理）：不含 tool_use 参数与 tool_result 内容。
function textBlocksText(content: string | session.ContentBlock[]): string {
  if (typeof content === "string") return content;
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && block.text !== "") parts.push(block.text);
  }
  return parts.join("\n");
}

// ---- token 估算（委托 tokenMeter seam）----

/**
 * 上下文 token 估算（委托 getTokenMeter()）。默认 provider 以 provider usage 为权威
 * （input + cacheRead = 已计量前缀），尾部消息逐条本地估算；语义详见 ./tokenmeter.ts。
 */
export function estimateContextTokens(
  messages: readonly session.ChatMessage[],
  lastUsage?: Usage,
): number {
  return getTokenMeter().measure(messages, lastUsage);
}

/** 压缩阈值：上下文超过「窗口 − 预留」即触发（严格大于；预留输出/思考空间）。 */
export function shouldCompact(contextTokens: number, contextWindow: number, reserveTokens: number): boolean {
  return contextTokens > contextWindow - reserveTokens;
}

// ---- 会话 entry 级估算 / 切点 ----

/**
 * 合法切点：user/assistant 消息边界。toolResult 绝不作为切点（工具结果必须与其
 * tool_use 同侧保留）；含 tool_result 块的 user 消息同样不是边界（否则会留下无
 * tool_use 的孤立结果）。
 */
function isCutBoundary(entry: session.SessionEntry): boolean {
  if (entry.type !== "message") return false;
  if (entry.message.role === "assistant") return true;
  if (entry.message.role !== "user") return false;
  const content = entry.message.content;
  if (typeof content === "string") return true;
  return !content.some((block) => block.type === "tool_result");
}

// 从 i 向前（保留更多）找最近合法边界；全无则向后找第一条；再无可切 → entries.length。
function alignBoundary(entries: readonly session.SessionEntry[], i: number): number {
  for (let cut = i; cut >= 0; cut--) if (isCutBoundary(entries[cut])) return cut;
  for (let cut = i + 1; cut < entries.length; cut++) if (isCutBoundary(entries[cut])) return cut;
  return entries.length;
}

/**
 * 切点选择：从末尾回溯累加每 entry 的 token 估算，达到 keepRecentTokens 后，
 * 向前对齐到最近的 user/assistant 消息边界（保留段不少于预算）。
 * 返回首个保留 entry 的下标；整段历史仍在预算内（无需压缩）→ entries.length。
 */
export function findCutPoint(entries: readonly session.SessionEntry[], keepRecentTokens: number): number {
  if (entries.length === 0) return 0;
  const budget = Math.max(0, Math.floor(keepRecentTokens));
  let accumulated = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    accumulated += estimateEntryTokens(entries[i]);
    if (accumulated >= budget) return alignBoundary(entries, i);
  }
  return entries.length;
}

// ---- 摘要请求序列化（防模型把摘要当对话继续）----

/** 单条 tool result 进摘要文本的截断上限（字符）；超出给省略标记。 */
const TOOL_RESULT_SERIALIZE_LIMIT = 2000;

/** 摘要输入消息面：pi AgentMessage 与兼容桥 ChatMessage 均可（只读结构）。 */
export type ConversationMessage = session.AgentMessage | session.ChatMessage;

function truncateToolResult(text: string): string {
  if (text.length <= TOOL_RESULT_SERIALIZE_LIMIT) return text;
  const omitted = text.length - TOOL_RESULT_SERIALIZE_LIMIT;
  return text.slice(0, TOOL_RESULT_SERIALIZE_LIMIT) + "\n[truncated " + omitted + " chars]";
}

/**
 * 把待总结的历史渲染为**时间线文本**（显式角色前缀，不是可继续的对话数组）：
 * `[User]: ...` / `[Assistant]: ...` / `[Assistant tool calls]: name(args)` /
 * `[Tool result]: ...`。tool result 截断到 2000 chars（省略标记），thinking 块省略
 * （推理过程不属可复用上下文）。
 */
export function serializeConversation(messages: readonly ConversationMessage[]): string {
  const lines: string[] = [];
  for (const message of messages) {
    const role = message.role as string;
    if (role === "system") continue;
    const content = message.content;
    if (role === "assistant") {
      const text = textBlocksText(content);
      if (text !== "") lines.push("[Assistant]: " + text);
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type !== "tool_use") continue;
          lines.push("[Assistant tool calls]: " + block.name + "(" + JSON.stringify(block.input ?? {}) + ")");
        }
      }
      continue;
    }
    if (role === "user") {
      const text = textBlocksText(content);
      if (text !== "") lines.push("[User]: " + text);
      if (Array.isArray(content)) {
        for (const block of content) {
          if (block.type === "tool_result")
            lines.push("[Tool result]: " + truncateToolResult(textBlocksText(block.content)));
        }
      }
      continue;
    }
    if (role === "toolResult" || role === "tool") {
      lines.push("[Tool result]: " + truncateToolResult(textBlocksText(content)));
    }
  }
  return lines.join("\n");
}

// ---- 结构化摘要 ----

/**
 * summarization prompt：固定分节（Goal / Constraints / Progress(Done/In Progress/Blocked)
 * / Key Decisions / Next Steps / Critical Context）。提供 previousSummary 时为**迭代合并**
 * 语义（更新而非重写），保证多次压缩不丢失长期约束。
 */
export const SUMMARIZATION_PROMPT = `You are compacting a conversation so that another assistant can continue the work without the original messages. Write a structured summary using exactly these sections, in this order:

## Goal
What the user is trying to accomplish, including explicit success criteria.

## Constraints & Preferences
Rules, conventions, preferences, corrections, and environment facts that must be honored.

## Progress
### Done
Completed work with verified results.
### In Progress
Work underway and its current state.
### Blocked
Problems, errors, and open questions.

## Key Decisions
Decisions already made and their rationale (so they are not revisited).

## Next Steps
Concrete next actions, in order.

## Critical Context
Facts that would be expensive to rediscover: file paths, identifiers, commands, values, and relevant tool results.

Rules:
- Summarize only. Do not continue the conversation and do not answer the user.
- Preserve exact file paths, identifiers, commands, and numbers.
- Be concise but complete: this summary replaces the original messages.
- Omit thinking/reasoning blocks and tool-call chatter; keep conclusions and outcomes.
- If a previous summary is provided, UPDATE it instead of starting over: keep still-valid content, revise outdated facts, and merge new progress into the same sections.`;

/** summarization 请求的 system prompt（严格摘要、不复述对话）。 */
export const SUMMARIZATION_SYSTEM_PROMPT =
  "You compress conversations into structured summaries. Output only the requested summary.";

/** generateSummary 的 provider 面（agent 装配；本模块不读全局配置）。 */
export interface SummaryOptions {
  /** 模型 id（原样下发）。 */
  model: string;
  /** 完整 LLM endpoint URL（按 wire 拼接后的 Messages/Chat/Responses）。 */
  url: string;
  /** header 列表（"name: value"，与正常 turn 同源）。 */
  headerList?: string[];
  /** wire 方言（缺省 anthropic-messages；与当前 route 同源）。 */
  wire?: LlmWire;
  /** summary 输出上限（缺省 4096）。 */
  maxSummaryTokens?: number;
}

export interface SummaryResult {
  summary: string;
  usage: Usage;
}

/**
 * 生成（或迭代合并）结构化摘要：单条 user 消息承载 prompt + 时间线文本，
 * cacheRetention:"none"（无 cache_control 断点，§20.3 sanctioned 前缀重写）。
 * 空摘要 / 只有 tool_use 无文本 → reject（摘要必须可用）。
 */
export async function generateSummary(
  messagesToSummarize: readonly ConversationMessage[],
  previousSummary: string | undefined,
  opts: SummaryOptions,
): Promise<SummaryResult> {
  let prompt = SUMMARIZATION_PROMPT;
  const previous = (previousSummary ?? "").trim();
  if (previous !== "") {
    prompt += "\n\nPrevious summary (merge into the new summary):\n" + previous;
  }
  const conversation = serializeConversation(messagesToSummarize);
  prompt += "\n\nConversation to summarize:\n" + (conversation === "" ? "(no messages)" : conversation);

  const wire: LlmWire = opts.wire ?? "anthropic-messages";
  const body = JSON.stringify(
    buildRequestForWire({
      wire,
      model: opts.model,
      messages: [{ role: "user", content: prompt }],
      system: SUMMARIZATION_SYSTEM_PROMPT,
      tools: [], // 摘要请求不带工具：纯文本输出，且不与正常 turn 的缓存键混淆
      maxTokens: opts.maxSummaryTokens ?? 4096,
      cacheRetention: "none", // §20.3：不得在摘要请求上注入缓存断点
    }),
  );

  const usage = new UsageAccumulator();
  let text = "";
  let toolCalls = 0;
  const stream = chat({ url: opts.url, headerList: opts.headerList, wire, body });
  for await (const ev of stream) {
    usage.observe(ev);
    if (ev.type === "text_delta") text += ev.text || "";
    else if (ev.type === "toolcall_start") toolCalls++;
    else if (ev.type === "error") throw new Error("summarization failed: " + (ev.error || "llm stream error"));
  }

  const summary = text.trim();
  if (summary === "") {
    throw new Error(
      toolCalls > 0
        ? "summarization returned tool calls instead of a summary"
        : "summarization returned an empty summary",
    );
  }
  return { summary, usage: usage.endTurn() };
}

// ---- 会话级压缩 ----

export interface CompactionOptions {
  /** 保留段最小 token 预算（从末尾回溯；只在 user/assistant 边界切）。 */
  keepRecentTokens: number;
  /** 模型 id（summarization 请求）。 */
  model: string;
  /** 完整 LLM endpoint URL。 */
  url: string;
  /** header 列表（与正常 turn 同源）。 */
  headerList?: string[];
  /** wire 方言（缺省 anthropic-messages；与当前 route 同源）。 */
  wire?: LlmWire;
  /** 触发原因（"threshold" / "overflow"；仅用于观测，不落盘）。 */
  reason?: string;
  /** summary 输出上限（缺省 4096）。 */
  maxSummaryTokens?: number;
  /** 可选：最近一次成功请求的 usage（把已计量前缀折算进 tokensBefore）。 */
  lastUsage?: Usage;
}

export interface CompactionResult {
  compacted: boolean;
  /** 压缩前上下文 token 估算（entry 估算合计；有 lastUsage 时取与已计量前缀的较大者）。 */
  tokensBefore: number;
  /** 首个保留 entry 的 id（compacted=false 时缺省）。 */
  firstKeptEntryId?: string;
}

// 待总结 entry → 摘要输入消息（system 不进；branch_summary/custom_message 按 user 语义）。
function conversationOf(entries: readonly session.SessionEntry[]): session.AgentMessage[] {
  const messages: session.AgentMessage[] = [];
  for (const entry of entries) {
    if (entry.type === "message") {
      if (entry.message.role !== "system") messages.push(entry.message);
    } else if (entry.type === "branch_summary") {
      messages.push({ role: "user", content: entry.summary });
    } else if (entry.type === "custom_message") {
      messages.push({ role: "user", content: entry.content });
    }
  }
  return messages;
}

// 既有 compaction 的摘要（迭代合并的基底；buildContextEntries 把 latest 放在首位）。
function previousSummaryOf(entries: readonly session.SessionEntry[]): string | undefined {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.type === "compaction") return entry.summary;
  }
  return undefined;
}

// 文件清单（details）：只读工具 → readFiles；变异工具 → modifiedFiles（去重保序）。
const READ_FILE_TOOLS: ReadonlySet<string> = new Set(["Read", "Ls", "Grep", "Glob"]);
const MODIFIED_FILE_TOOLS: ReadonlySet<string> = new Set(["Write", "Edit"]);

function toolFileDetails(entries: readonly session.SessionEntry[]): {
  readFiles: string[];
  modifiedFiles: string[];
} {
  const readFiles: string[] = [];
  const modifiedFiles: string[] = [];
  const seenRead = new Set<string>();
  const seenModified = new Set<string>();
  for (const entry of entries) {
    if (entry.type !== "message" || entry.message.role !== "assistant") continue;
    for (const block of entry.message.content) {
      if (block.type !== "tool_use") continue;
      const input = block.input;
      if (typeof input !== "object" || input === null) continue;
      const path = (input as { path?: unknown }).path;
      if (typeof path !== "string" || path === "") continue;
      if (READ_FILE_TOOLS.has(block.name) && !seenRead.has(path)) {
        seenRead.add(path);
        readFiles.push(path);
      } else if (MODIFIED_FILE_TOOLS.has(block.name) && !seenModified.has(path)) {
        seenModified.add(path);
        modifiedFiles.push(path);
      }
    }
  }
  return { readFiles, modifiedFiles };
}

// system prompt/tools 检查点：仅当会话真有 replay 出的 sections/tools 时落盘
// （空 checkpoint 无信息量，且会平白插入一条 system 消息）。
function systemCheckpoint(ctx: session.SessionContext): session.SystemAgentMessage | undefined {
  const sections = ctx.sections;
  const tools = ctx.tools;
  const hasSections = Object.keys(sections).length > 0;
  if (!hasSections && tools.length === 0) return undefined;
  const message: session.SystemAgentMessage = { role: "system", content: "", sections: { ...sections } };
  if (tools.length > 0) message.toolsAdded = tools;
  return message;
}

/**
 * 会话级压缩：按 M10 entry 选择（尊重既有 compaction）→ token 估算 → 消息边界切点 →
 * 序列化切点前历史 → LLM 结构化摘要（迭代合并既有摘要）→ 落 `compaction` entry。
 *
 * 切点前无任何消息（或整个选择段均在保留预算内）→ 不压缩（compacted=false）。
 * 摘要请求失败向上抛出（调用方决定降级/保留原错误路径）。
 */
export async function compactSession(
  sessionPath: string,
  opts: CompactionOptions,
): Promise<CompactionResult> {
  const entries = session.buildContextEntries(sessionPath);
  // 压缩前上下文规模：entry 估算合计；有 M9 usage 时取「已计量前缀 + 尾部估算」的更贴近值。
  let tokensBefore = estimateEntriesTokens(entries);
  if (opts.lastUsage !== undefined) {
    const fromUsage = estimateContextTokens(session.loadContext(sessionPath), opts.lastUsage);
    tokensBefore = Math.max(tokensBefore, fromUsage);
  }

  let cut = findCutPoint(entries, opts.keepRecentTokens);
  if (cut <= 0) {
    // 不能把全部历史都归纳掉：至少保留一条消息（从首个合法边界起保留）。
    cut = entries.length;
    for (let i = 1; i < entries.length; i++) {
      if (isCutBoundary(entries[i])) {
        cut = i;
        break;
      }
    }
  }
  if (cut <= 0 || cut >= entries.length) return { compacted: false, tokensBefore };

  const pre = entries.slice(0, cut);
  const messagesToSummarize = conversationOf(pre);
  const previousSummary = previousSummaryOf(pre);
  // 没有可归纳的新消息（只剩旧 compaction）→ 不动：既有摘要继续生效。
  if (messagesToSummarize.length === 0) return { compacted: false, tokensBefore };

  const { summary, usage } = await generateSummary(messagesToSummarize, previousSummary, {
    model: opts.model,
    url: opts.url,
    headerList: opts.headerList,
    wire: opts.wire,
    maxSummaryTokens: opts.maxSummaryTokens,
  });

  const firstKeptEntryId = entries[cut].id;
  const details = toolFileDetails(pre);
  const input: session.CompactionInput = {
    summary,
    firstKeptEntryId,
    tokensBefore,
    usage,
    details,
  };
  const checkpoint = systemCheckpoint(session.buildSessionContext(sessionPath));
  if (checkpoint !== undefined) input.systemMessage = checkpoint;

  session.appendCompaction(sessionPath, input);
  return { compacted: true, tokensBefore, firstKeptEntryId };
}

// ---- 保守 microcompact（委托 pruner seam）----

export interface MicrocompactOptions {
  /** 模型上下文窗口（tokens）。 */
  contextWindow: number;
  /** 保留最近 N 条工具结果原文（缺省 5）。 */
  keepRecentToolResults?: number;
  /** 触发比例（缺省 0.9）：仅当估算上下文 > window × ratio 才清理。 */
  triggerRatio?: number;
}

/**
 * 保守 microcompact（委托 getPruner()）：上下文贴近容量（> window × ratio）时，把
 * **较旧**的 toolResult 内容替换为 CLEARED_TOOL_RESULT（append-only `context_edit`，
 * 原始 entry 不变、持久前缀字节不变，§20.3）。最近 keepRecentToolResults 条原文保留。
 * 小上下文 / 未越阈值 → 不动作（返回 0）；返回本次清空的条目数。
 *
 * triggerRatio 折算为显式 maxContextTokens 传入 pruner（保持既有调用面与阈值语义）。
 */
export function microcompact(sessionPath: string, opts: MicrocompactOptions): number {
  const ratio = opts.triggerRatio ?? DEFAULT_CAPACITY_RATIO;
  if (!(opts.contextWindow > 0) || !Number.isFinite(ratio) || ratio <= 0) return 0;
  const maxContextTokens = opts.contextWindow * ratio;
  if (!Number.isFinite(maxContextTokens)) return 0; // 无限容量 → 永不触发（与旧阈值语义一致）
  return getPruner().prune(sessionPath, {
    keepRecent: opts.keepRecentToolResults,
    maxContextTokens,
    contextWindow: opts.contextWindow,
  });
}
