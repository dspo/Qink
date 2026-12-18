/**
 * 上下文组成的单一计算：数据面落在 pi SDK 的分段 system prompt /
 * tool exposure / 压缩条目上。
 *
 * 纯函数：sections + tools + messages → 细类别（下钻）与粗投影（面板/分段
 * 条）。只产出类别、条目名与大小，不携带正文。token 估算与 pi 压缩同口径
 * （chars/4 向上取整）：消息逐条用 SDK 的 `estimateTokens`，section/工具
 * 文本用 `Math.ceil(chars / 4)`；chars 用与 SDK 相同的字符计数规则镜像，
 * 保证 tokens === ceil(chars/4) 恒等。
 *
 * 落点（设计文档 §2.1）：
 * - sections：preamble/rules/docs/addendum/model → system_prompt；tools →
 *   tool_prompt；skills → skills；project_context → instructions；其余
 *   （cwd/env/zu-* 等）→ reminders。
 * - tools：direct 与 model-only 都声明给模型（SDK ToolExposure 文档），按
 *   来源进 system/extension/mcp schema 类别，计全部 schema 文本；
 *   deferred/codemode 不声明、只计 {name, description}，粗投影按来源归
 *   system/mcp；hidden 不可达，不计。
 * - messages：compactionSummary → compact_summary；首条 system 消息的大小
 *   已由 sections 表达，跳过；其后的 system 消息 content 是追加指令，归
 *   reminders；其余逐条 estimateTokens 归 messages。
 */

import { estimateTokens, type SessionMessageEntry, type ToolInfo } from "@earendil-works/pi-coding-agent";
import type {
  ContextCategoryItem,
  ContextCoarseCategory,
  ContextCoarseCategoryId,
  ContextFineCategory,
  ContextFineCategoryId,
} from "@steer/pi-contracts";

/** 会话消息类型（根入口不导出 AgentMessage，从条目上取，照 interactions.ts） */
export type ContextMessage = SessionMessageEntry["message"];

export interface ClassifyInput {
  /** 当前生效的命名节（转录 system 消息回放或 systemPrompt 解析而来）；null = 已移除 */
  sections?: Record<string, string | null>;
  /** 会话配置的全部工具（带 exposure 与来源元数据） */
  tools: readonly ToolInfo[];
  /** 转录消息；可含 system 消息（request 快照）或不含（会话当前状态） */
  messages: readonly ContextMessage[];
  /** 未以 compactionSummary 消息出现在 messages 里的压缩摘要文本 */
  compactionSummaries?: readonly string[];
}

export interface Classification {
  /** 细类别，按契约顺序（即展示顺序）；0 值类别省略 */
  categories: ContextFineCategory[];
  /** 粗投影，按契约顺序；0 值类别省略；chars = 归属细类别 chars 之和 */
  coarse: ContextCoarseCategory[];
  /** 各细类别估算 token 之和 */
  estimatedTokens: number;
}

/** items 上限与名字上限（契约：top-50 降序、名 ≤200 字符） */
const ITEM_LIMIT = 50;
const NAME_LIMIT = 200;

/** 与 SDK estimateTokens 相同的图片字符当量 */
const ESTIMATED_IMAGE_CHARS = 4800;

/** 细类别展示顺序（契约 ContextFineCategoryId 的声明序） */
const FINE_ORDER: readonly ContextFineCategoryId[] = [
  "system_prompt",
  "tool_prompt",
  "skills",
  "instructions",
  "reminders",
  "system_tool_schemas",
  "extension_tool_schemas",
  "mcp_tool_schemas",
  "deferred_tool_schemas",
  "compact_summary",
  "messages",
];

/** 粗类别展示顺序（契约 ContextCoarseCategoryId 的声明序） */
const COARSE_ORDER: readonly ContextCoarseCategoryId[] = [
  "messages",
  "system_tools",
  "mcp_tools",
  "other",
  "skills",
  "system_prompt",
];

/** 细 → 粗的固定投影（deferred 例外：按来源在累计时直接分流） */
const COARSE_OF: Record<Exclude<ContextFineCategoryId, "deferred_tool_schemas">, ContextCoarseCategoryId> = {
  system_prompt: "system_prompt",
  tool_prompt: "system_tools",
  skills: "skills",
  instructions: "other",
  reminders: "other",
  system_tool_schemas: "system_tools",
  extension_tool_schemas: "system_tools",
  mcp_tool_schemas: "mcp_tools",
  compact_summary: "messages",
  messages: "messages",
};

/** 命名节 → 细类别。model 是 Pi 1.9.1+ 随模型切换的模型身份节（基础提示的一部分）。未知节名（cwd/env/zu-* 等自定义节）归 reminders。 */
function sectionCategory(name: string): Exclude<ContextFineCategoryId, "deferred_tool_schemas"> {
  switch (name) {
    case "preamble":
    case "rules":
    case "docs":
    case "addendum":
    case "model":
      return "system_prompt";
    case "tools":
      return "tool_prompt";
    case "skills":
      return "skills";
    case "project_context":
      return "instructions";
    default:
      return "reminders";
  }
}

/** 工具来源：MCP 命名空间优先（其 sourceInfo 也可能是 builtin 路径），再看 builtin 前缀 */
function toolSource(tool: ToolInfo): "system" | "extension" | "mcp" {
  if (tool.namespace?.name.startsWith("mcp__")) return "mcp";
  if (tool.sourceInfo.path.startsWith("builtin:")) return "system";
  return "extension";
}

/** 内容块的字符数：文本计长度，图片按 SDK 当量（与 estimateTokens 同规则） */
function contentChars(content: unknown): number {
  if (typeof content === "string") return content.length;
  if (!Array.isArray(content)) return 0;
  let chars = 0;
  for (const block of content as Array<{ type?: string; text?: string }>) {
    if (block.type === "text" && block.text) chars += block.text.length;
    else if (block.type === "image") chars += ESTIMATED_IMAGE_CHARS;
  }
  return chars;
}

/**
 * 消息字符数：与 SDK estimateTokens 的计数规则逐条对齐（tokens 恒等于
 * ceil(chars/4)）。system 消息只计 content——sections 的大小由调用方以
 * sections 输入单独表达，不在此重复计。
 */
export function messageChars(message: ContextMessage): number {
  switch (message.role) {
    case "system":
      return contentChars(message.content);
    case "user":
    case "toolResult":
    case "custom":
      return contentChars(message.content);
    case "assistant": {
      let chars = 0;
      for (const block of message.content) {
        if (block.type === "text") chars += block.text.length;
        else if (block.type === "thinking") chars += block.thinking.length;
        else if (block.type === "toolCall") chars += block.name.length + JSON.stringify(block.arguments).length;
      }
      return chars;
    }
    case "bashExecution":
      // `!!` 输出不进 LLM 上下文（SDK 1.7+ estimateTokens 同口径返回 0）
      return message.excludeFromContext ? 0 : message.command.length + message.output.length;
    case "branchSummary":
    case "compactionSummary":
      return message.summary.length;
    default:
      return 0;
  }
}

/** 一个细类别的累计器：tokens/chars 与按名聚合的条目 */
interface Bucket {
  tokens: number;
  chars: number;
  items: Map<string, number>;
}

function bucket(): Bucket {
  return { tokens: 0, chars: 0, items: new Map() };
}

function add(bucket: Bucket, name: string, tokens: number, chars: number): void {
  bucket.tokens += tokens;
  bucket.chars += chars;
  bucket.items.set(name, (bucket.items.get(name) ?? 0) + tokens);
}

/** 文本块的估算 token：与压缩同式 */
function textTokens(chars: number): number {
  return Math.ceil(chars / 4);
}

/** 工具声明的字符数：schema JSON + 描述 + 准则 bullets（direct/model-only） */
function toolSchemaChars(tool: ToolInfo): number {
  const schema = JSON.stringify(tool.parameters ?? {}).length;
  const description = (tool.description ?? "").length;
  const guidelines = (tool.promptGuidelines ?? []).join("\n").length;
  return schema + description + guidelines;
}

/** 消息条目名：toolResult 细到工具名，其余按角色聚合 */
function messageItemName(message: ContextMessage): string {
  if (message.role === "toolResult") return `toolResult:${message.toolName}`;
  return message.role;
}

/**
 * 分类主入口。纯函数：不读会话、不改输入。
 */
export function classify(input: ClassifyInput): Classification {
  const fine = new Map<ContextFineCategoryId, Bucket>();
  const coarse = new Map<ContextCoarseCategoryId, { tokens: number; chars: number }>();
  const fineOf = (id: ContextFineCategoryId): Bucket => {
    let existing = fine.get(id);
    if (!existing) {
      existing = bucket();
      fine.set(id, existing);
    }
    return existing;
  };
  const addCoarse = (id: ContextCoarseCategoryId, tokens: number, chars: number): void => {
    const existing = coarse.get(id) ?? { tokens: 0, chars: 0 };
    existing.tokens += tokens;
    existing.chars += chars;
    coarse.set(id, existing);
  };
  /** 记一笔细类别并同步粗投影 */
  const record = (id: Exclude<ContextFineCategoryId, "deferred_tool_schemas">, name: string, tokens: number, chars: number): void => {
    if (chars <= 0) return;
    add(fineOf(id), name, tokens, chars);
    addCoarse(COARSE_OF[id], tokens, chars);
  };

  // ── sections ──
  for (const [name, text] of Object.entries(input.sections ?? {})) {
    if (!text) continue;
    record(sectionCategory(name), name, textTokens(text.length), text.length);
  }

  // ── 工具声明 ──
  for (const tool of input.tools) {
    const source = toolSource(tool);
    if (tool.exposure === "hidden") continue;
    if (tool.exposure === "deferred" || tool.exposure === "codemode") {
      // 不声明给模型：只计名字与描述；粗投影按来源归 system/mcp
      const chars = tool.name.length + (tool.description ?? "").length;
      if (chars <= 0) continue;
      const tokens = textTokens(chars);
      add(fineOf("deferred_tool_schemas"), tool.name, tokens, chars);
      addCoarse(source === "mcp" ? "mcp_tools" : "system_tools", tokens, chars);
      continue;
    }
    // direct 与 model-only 都声明给模型（SDK ToolExposure 契约）
    const id: Exclude<ContextFineCategoryId, "deferred_tool_schemas"> =
      source === "mcp" ? "mcp_tool_schemas" : source === "system" ? "system_tool_schemas" : "extension_tool_schemas";
    const chars = toolSchemaChars(tool);
    record(id, tool.name, textTokens(chars), chars);
  }

  // ── 消息 ──
  let sawLeadingSystem = false;
  for (const message of input.messages) {
    if (message.role === "system") {
      // 首条 system 的大小已由 sections 表达；其后的 system content 是追加指令
      if (!sawLeadingSystem) {
        sawLeadingSystem = true;
        continue;
      }
      const chars = contentChars(message.content);
      record("reminders", "system-update", textTokens(chars), chars);
      continue;
    }
    const tokens = estimateTokens(message);
    const chars = messageChars(message);
    if (message.role === "compactionSummary") {
      record("compact_summary", "summary", tokens, chars);
      continue;
    }
    record("messages", messageItemName(message), tokens, chars);
  }

  // ── 显式压缩摘要（未以消息形式出现在转录里时） ──
  for (const summary of input.compactionSummaries ?? []) {
    record("compact_summary", "summary", textTokens(summary.length), summary.length);
  }

  // ── 产出：0 值类别省略；items top-50 降序、名截断 ──
  const categories: ContextFineCategory[] = [];
  let estimatedTokens = 0;
  for (const id of FINE_ORDER) {
    const acc = fine.get(id);
    if (!acc || acc.tokens <= 0) continue;
    estimatedTokens += acc.tokens;
    const items: ContextCategoryItem[] = [...acc.items.entries()]
      .filter(([, tokens]) => tokens > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, ITEM_LIMIT)
      .map(([name, tokens]) => ({ name: name.length > NAME_LIMIT ? name.slice(0, NAME_LIMIT) : name, tokens }));
    categories.push({ id, tokens: acc.tokens, chars: acc.chars, ...(items.length > 0 ? { items } : {}) });
  }
  const coarseCategories: ContextCoarseCategory[] = [];
  for (const id of COARSE_ORDER) {
    const acc = coarse.get(id);
    if (!acc || acc.tokens <= 0) continue;
    coarseCategories.push({ id, tokens: acc.tokens, chars: acc.chars });
  }
  return { categories, coarse: coarseCategories, estimatedTokens };
}