// Subagent 委派（M16-b）：`task` 工具在**同进程**内跑一个全新上下文的子 agent loop，
// 只把子 agent 的最终文本返回父 agent。architecture.md §20 缓存不变量：
//   - 子 agent 的 system / tools / messages 自成一套请求前缀，拥有**独立 prompt-cache**；
//   - 父 agent 的请求体（system/tools/已提交历史）逐字节不变——task 只是一次普通工具调用，
//     结果按既有 tool_result 尾部追加路径进入父历史；
//   - 子 agent 的嵌套工具结果只留在子 messages 里，**绝不进入父模型上下文**：返回面只有
//     task 工具 output 的最终文本（details 里的 turns/usage 也不进 wire）。
// 子 loop 不写父会话文件：上下文纯内存、进程/调用结束即丢弃（持久化属策略层，未在
// M16-b 定义；子 agent 的重放/审计可后续以独立 session 文件插拔）。
//
// 工具池（按 subagentType 白名单）：
//   - "general-purpose"（缺省）：全部已注册工具；
//   - "explore"：仅 hints.isReadOnly=true 的只读工具（Read/Ls/Grep/Glob 等）。
// 递归/控制面守卫：委派工具（task）与后台任务控制面（task_output/task_stop/send_message）
// 从所有子池结构性排除——子 agent 不能再委派（否则分支爆炸不可控），也不能操作父 agent
// 的后台任务注册表。
//
// 有界性：maxTurns（缺省 30）限制子 loop 轮数；LLM retry 走 ./resilience 的分类/退避，
// 最多 DEFAULT_RETRY_POLICY.maxRetries 次（可用 cfg.maxRetries 覆盖）；流级重试边界同父 agent
// （已流出非空 delta 后的失败不自动重放，错误带 streamedOutput 标记）；opts.signal 贯穿
// 流取消（chat.cancel）与工具 dispatch（Bash 等可取消原语）。
//
// M22 子代理变体（architecture.md §19.6 M22；worktree/跨进程随 B2 延后）：
//   1) history-seeded：opts.seedMessages 让子 messages 以父历史前缀开头（再接 task prompt）。
//      父历史来自 agent loop 的活序列；若无 seed 则退回 M16-b 的全新上下文。子请求的
//      messages 段与父已提交前缀逐字节一致（normalizeMessages 确定性 + 前缀不可变），
//      因此 provider 侧的 messages 前缀缓存可复用；子 system/tools 仍是子自有前缀
//      （缓存键不同，命中的边界由 provider 决定）。为保持 wire 合法，seed 会裁掉尾部
//      尚未配对 tool_result 的 assistant tool_use 消息（task 工具就在这批调用里）。
//   2) background：task(background:true) 立即返回 task id，不阻塞父 turn；子 loop 用独立
//      AbortController 异步跑，终态写回模块级注册表。完成/失败时经 currentRunScope()
//      的 follow-up 队列把一条 user 消息（子结果摘要）排给父 loop，父在自然停止点继续；
//      无活跃 run scope 时只存结果。取消（task_stop / 父 run 取消）不通知父。
//   3) messaging：send_message 把 user 消息推入后台子 agent 的 inbox；子 loop 在每个
//      模型请求边界 drain（尾部追加，已缓存前缀不动），支持运行中追加指令。
import { chat } from "engine:llm";
import type { ChatRequest, ChatStream, StreamEvent } from "engine:llm";
import { createAbortController, emit, sleep } from "engine:runtime";
import type { AbortController, AbortSignal } from "engine:runtime";
import {
  buildRequestForWire,
  defaultBaseUrlForWire,
  endpointUrlForWire,
  headersForWire,
  resolveWire,
} from "./providers/wire.js";
import type { LlmWire, WireHeaderOptions } from "./providers/wire.js";
import type { CacheRetention } from "./providers/anthropic.js";
import { ensureFresh, getCredential } from "./providers/opencode/auth_store.js";
import { opencodeSessionId } from "./providers/opencode/route_auth.js";
import { currentRunScope } from "./control.js";
import {
  DEFAULT_RETRY_POLICY,
  classifyError,
  errorMetaOf,
  isCommittedOutputEvent,
  markStreamedOutput,
  retryDelayMs,
} from "./resilience.js";
import type { LlmErrorMeta } from "./resilience.js";
import { ToolCallAccumulator } from "./stream-json.js";
import { allTools, defineTool, dispatch, getTool, toolResultContent } from "./tools.js";
import type { AnthropicTool, ToolResult } from "./tools.js";
import { UsageAccumulator, zeroUsage } from "./usage.js";
import type { Usage } from "./usage.js";
import type { ChatMessage, ContentBlock, ToolResultBlock } from "./session.js";

// ---- 子 agent 类型与工具池 ----

/** 可用的子 agent 类型（task 工具 subagent_type 的 enum 面）。 */
export const SUBAGENT_TYPES = ["general-purpose", "explore"] as const;

export type SubagentType = (typeof SUBAGENT_TYPES)[number];

/** 缺省类型：全工具子 agent。 */
export const DEFAULT_SUBAGENT_TYPE: SubagentType = "general-purpose";

/** 缺省轮数上限（子 loop 的安全兜底；数据驱动停止仍是主约束）。 */
export const DEFAULT_SUBAGENT_MAX_TURNS = 30;

/** 子 agent system prompt 的稳定开头（e2e 据此区分父子请求；不随类型变化）。 */
export const SUBAGENT_SYSTEM_MARKER = "You are a subagent";

const SUBAGENT_MAX_TOKENS = 4096;
const SUBAGENT_CACHE_RETENTION: CacheRetention = "short";

// 递归/控制面守卫：委派工具自身与后台任务控制面不进任何子池（子 agent 不能再委派，
// 也不能操作父 agent 的后台任务注册表）。
const RECURSION_GUARD_TOOLS: ReadonlySet<string> = new Set([
  "task",
  "task_output",
  "task_stop",
  "send_message",
]);

/** 类型归一：未知/缺省一律回落到 general-purpose（配置面容错）。 */
export function normalizeSubagentType(raw: string | undefined): SubagentType {
  return raw === "explore" ? "explore" : DEFAULT_SUBAGENT_TYPE;
}

/** 单个工具是否属于某类型的白名单（供测试与池装配共用同一判据）。 */
export function isToolAllowedFor(type: SubagentType, name: string): boolean {
  if (RECURSION_GUARD_TOOLS.has(name)) return false;
  const tool = getTool(name);
  if (tool === null) return false;
  if (type === "explore") return tool.isReadOnly === true;
  return true; // general-purpose：全部已注册工具
}

/**
 * 按类型构造子 agent 的 AnthropicTool[]（调用时快照当前注册表；顺序即 allTools 顺序，
 * 与父请求同样稳定，子前缀跨 turn 字节一致）。只读过滤用注册表 hints，不硬编码名字。
 */
export function subagentToolPool(subagentType?: string): AnthropicTool[] {
  const type = normalizeSubagentType(subagentType);
  return allTools().filter((tool) => isToolAllowedFor(type, tool.name));
}

/**
 * 子 agent 缺省 system prompt：聚焦单一任务 + 只回传最终结果。类型差异只追加一行
 * 行为约束（explore 只读），开头 marker 稳定（父子请求可区分）。
 */
export function defaultSubagentSystemPrompt(type: SubagentType): string {
  const lines = [
    SUBAGENT_SYSTEM_MARKER + " delegated a single task by a main assistant.",
    "Work autonomously and keep your context focused on that task.",
    "Your final response becomes the task result the main assistant sees: return a",
    "concise, self-contained answer (findings/decisions/diffs), not a transcript of",
    "your intermediate work or tool output.",
  ];
  if (type === "explore") {
    lines.push(
      "You are an explore subagent: only read-only tools are available; never modify files.",
    );
  }
  return lines.join("\n");
}

// ---- 子 agent LLM 设置 ----

/** 父 agent 当前物理 route 的投影（configureSubagentLlm 的入参）。 */
export interface SubagentLlmDefaults {
  model: string;
  baseUrl: string;
  apiKey: string;
  wire?: LlmWire;
  /** 与 ModelRoute 同义的鉴权/请求头扩展（OpenCode 等 provider；缺省零变化）。 */
  auth?: "api-key" | "bearer";
  credential?: string;
  sessionHeader?: boolean;
  headers?: string[];
}

// 父 agent 当前物理 route 的投影（M15-c 虚拟模型解析/降级切换后由 agent.ts 更新）。
// 未设置时回落 cfg（model/baseUrl/apiKey），保证直接调用 runSubagent 也有可用缺省。
let routeDefaults: SubagentLlmDefaults | null = null;

/** 由父 agent 注入当前物理 route 缺省值（虚拟模型 → 物理模型/端点/密钥）。 */
export function configureSubagentLlm(defaults: SubagentLlmDefaults | null): void {
  routeDefaults = defaults;
}

const cfg: Record<string, string | undefined> = globalThis.__config || {};

interface SubagentLlmSettings {
  model: string;
  url: string;
  headerList: string[];
  wire: LlmWire;
}

function llmSettings(opts: SubagentOptions): SubagentLlmSettings {
  const wire =
    opts.wire !== undefined
      ? resolveWire(opts.wire)
      : resolveWire(routeDefaults?.wire ?? cfg.wire);
  const model = opts.model || routeDefaults?.model || cfg.model || "claude-sonnet-4-5";
  const baseUrl =
    opts.baseUrl || routeDefaults?.baseUrl || cfg.baseUrl || defaultBaseUrlForWire(wire);
  let apiKey: string;
  if (opts.apiKey !== undefined) {
    apiKey = opts.apiKey;
  } else if (routeDefaults?.credential !== undefined && routeDefaults.credential !== "") {
    // 凭证引用优先（auth_store 现取）；取不到只回落该 route 的 apiKey（不泄全局 cfg key）。
    const cred = getCredential(routeDefaults.credential);
    apiKey = cred !== null && cred !== "" ? cred : (routeDefaults.apiKey ?? "");
  } else {
    apiKey = routeDefaults?.apiKey ?? cfg.apiKey ?? "";
  }
  const headerOpts: WireHeaderOptions = {};
  if (routeDefaults?.auth !== undefined) headerOpts.auth = routeDefaults.auth;
  const extraHeaders: string[] =
    routeDefaults?.headers !== undefined ? [...routeDefaults.headers] : [];
  if (routeDefaults?.sessionHeader === true) {
    const spath = typeof cfg.sessionPath === "string" ? cfg.sessionPath : "";
    if (spath !== "") extraHeaders.push("x-opencode-session: " + opencodeSessionId(spath));
  }
  if (extraHeaders.length > 0) headerOpts.headers = extraHeaders;
  return {
    model,
    wire,
    url: endpointUrlForWire(wire, baseUrl),
    headerList: headersForWire(wire, apiKey, headerOpts),
  };
}

// 有界重试次数：与父 agent 同源（cfg.maxRetries；缺省 5，非法回落缺省）。
function configuredMaxRetries(): number {
  const raw = (cfg.maxRetries ?? "").trim();
  if (raw === "") return DEFAULT_RETRY_POLICY.maxRetries;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_RETRY_POLICY.maxRetries;
}

function normalizeMaxTurns(raw: number | undefined): number {
  return typeof raw === "number" && Number.isInteger(raw) && raw >= 1
    ? raw
    : DEFAULT_SUBAGENT_MAX_TURNS;
}

// ---- history-seeded：父历史前缀（M22）----

// 父 agent 活消息序列的读取面（agent loop 进入时注入，退出时清空）。task 工具在
// inherit_history:true 时经它拿当前父历史；子 loop 只在启动时消费快照。
let parentHistoryProvider: (() => ChatMessage[]) | null = null;

/** 由 agent loop 注入父历史读取器（`() => messages`；undefined/null = 清空）。 */
export function configureSubagentParentHistory(
  provider: (() => ChatMessage[]) | null | undefined,
): void {
  parentHistoryProvider = provider ?? null;
}

// 消息是否携带 tool_use 块（assistant tool_use 必须由紧随其后的 user tool_result 配对）。
function hasToolUse(message: ChatMessage): boolean {
  if (!Array.isArray(message.content)) return false;
  return message.content.some((block) => block.type === "tool_use");
}

// 浅克隆（块对象按值复制）：seed 与父活序列解耦，子 loop 的追加不回写父数组。
function cloneMessage(message: ChatMessage): ChatMessage {
  if (typeof message.content === "string") {
    return { role: message.role, content: message.content };
  }
  return {
    role: message.role,
    content: message.content.map((block) => ({ ...block }) as ContentBlock),
  };
}

/**
 * 从父活消息序列构造 history-seeded 前缀（M22）。
 *
 * 缓存收益：返回的（浅克隆）前缀就是父已提交历史——子请求 normalize 后的 messages
 * 段与父请求逐字节一致，因此已缓存的 messages 前缀可被 provider 复用；新内容只接在
 * 尾部（task prompt）。子 system/tools 仍自成前缀，缓存键与父不同（独立子缓存）。
 *
 * wire 合法性：task 工具在工具批内执行，父消息序列尾部是「含本批 tool_use 的 assistant
 * 消息」，其 tool_result 尚未落盘。直接 seed 会造出无配对 tool_result 的 tool_use，真实
 * provider 会拒绝；故裁掉尾部未配对的 assistant tool_use 消息（其内容也从未进入任何已
 * 缓存请求前缀）。裁完后若为空，调用方按无 seed 处理。
 */
export function parentSeedMessages(messages: readonly ChatMessage[]): ChatMessage[] {
  const out = messages.map(cloneMessage);
  while (out.length > 0) {
    const last = out[out.length - 1];
    if (last.role !== "assistant" || !hasToolUse(last)) break;
    out.pop();
  }
  return out;
}

// inherit_history 的解析面：无 provider / 坏 provider / 空历史 → undefined（全新上下文）。
function inheritedSeedMessages(): ChatMessage[] | undefined {
  const provider = parentHistoryProvider;
  if (provider === null) return undefined;
  try {
    const history = provider();
    if (!Array.isArray(history)) return undefined;
    const seed = parentSeedMessages(history);
    return seed.length > 0 ? seed : undefined;
  } catch {
    return undefined; // 父历史读取失败不阻断委派：退回全新上下文
  }
}

// ---- 子 loop 契约 ----

export interface SubagentOptions {
  prompt: string;
  subagentType?: string;
  systemPrompt?: string;
  maxTurns?: number;
  signal?: AbortSignal;
  model?: string;
  baseUrl?: string;
  apiKey?: string;
  wire?: string;
  /**
   * history-seeded（M22）：子 messages 以该前缀开头（随后追加 prompt 作为 user 消息）。
   * 前缀不写回、不修改；应与父已提交历史逐字节一致（见 parentSeedMessages 的缓存收益）。
   */
  seedMessages?: ChatMessage[];
  /**
   * messaging（M22）：后台子 agent 的收件箱。子 loop 在每个模型请求边界 drain，
   * 追加为尾部 user 消息（send_message 写入；运行中追加指令）。
   */
  inbox?: ChatMessage[];
}

export interface SubagentResult {
  text: string;
  usage: Usage;
  turns: number;
  isError: boolean;
}

/**
 * 可注入依赖（纯测试面）：默认实现即引擎/注册表真身。测试以内存假流验证 loop
 * 语义（工具池限制、嵌套结果不泄漏、abort），无需网络或 mock server。
 */
export interface SubagentDeps {
  stream: (req: ChatRequest) => ChatStream;
  execute: (name: string, args: unknown, signal?: AbortSignal) => Promise<ToolResult>;
  toolPool: (type: SubagentType) => AnthropicTool[];
  sleep: (ms: number) => Promise<void>;
  maxRetries: number;
}

const defaultDeps: SubagentDeps = {
  stream: (req) => chat(req),
  execute: (name, args, signal) => dispatch(name, args, undefined, signal),
  toolPool: subagentToolPool,
  sleep: (ms) => sleep(ms),
  maxRetries: configuredMaxRetries(),
};

interface ToolCallAcc {
  id: string;
  name: string;
  argsJson: string;
}

interface ChildTurn {
  text: string;
  toolCalls: ToolCallAcc[];
  stopReason: string;
  /** 协议级回放状态（OpenAI Responses 等；用于子请求 provider_state 块回放）。 */
  providerStates: Array<{ provider: string; items: unknown[] }>;
}

interface ChildTurnRequest {
  body: string;
  settings: SubagentLlmSettings;
}

const TRUNCATED_TOOL_OUTPUT = "tool call truncated by output limit; not executed";

// ---- 子会话事件面（P3-H 下钻卡）----
// 子 loop 上下文纯内存、不落盘（M16-b 契约），UI 下钻卡消费的「子事件流」是本模块
// 发出的观察事件：subagent_start / subagent_progress（每轮一条）/ subagent_end，
// 全部携带 childSessionId（进程内稳定 id，"child-"+单调序号）供归约器聚合同一行。
// 摘要字段有界截断（事件负载是 UI 观察面，不进 wire、不进缓存）。

/** 子会话事件摘录上限（字符）：下钻卡单行可读，超长截断。 */
const SUBAGENT_EXCERPT_MAX = 160;

// 有界摘录（单行化 + 截断；undefined/null → ""）。
function excerptOf(text: unknown): string {
  const raw = typeof text === "string" ? text : "";
  const flat = raw.replace(/\s+/g, " ").trim();
  return flat.length > SUBAGENT_EXCERPT_MAX
    ? flat.slice(0, SUBAGENT_EXCERPT_MAX) + "…"
    : flat;
}

// 子会话 id（进程内单调；并发子 loop 各持其一，聚合键不串扰）。
let childSeq = 0;

function isTruncationStop(stopReason: string | undefined): boolean {
  return stopReason === "max_tokens" || stopReason === "length";
}

function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

// stream error 事件 → JS Error（携带结构化错误字段，供韧性层分类/退避）。
function streamErrorFromEvent(ev: StreamEvent): Error & LlmErrorMeta {
  const err = new Error(ev.error || "llm stream error") as Error & LlmErrorMeta;
  if (ev.errorType !== undefined) err.errorType = ev.errorType;
  if (ev.httpStatus !== undefined) err.httpStatus = ev.httpStatus;
  if (ev.retryAfterMs !== undefined) err.retryAfterMs = ev.retryAfterMs;
  if (ev.requestId !== undefined) err.requestId = ev.requestId;
  if (ev.errorBody !== undefined) err.errorBody = ev.errorBody;
  return err;
}

// tool_use 参数解析（子 loop 容错面）：坏 JSON 不掀翻整个子 loop——assistant block 以 {}
// 承载，执行面合成 isError 结果，保证 tool_use ↔ tool_result 仍成对（子对话 well-formed）。
function parseArgsJson(argsJson: string): { args: unknown; error: string | null } {
  if (argsJson === "") return { args: {}, error: null };
  try {
    return { args: JSON.parse(argsJson), error: null };
  } catch (e) {
    return { args: {}, error: errorMessage(e) };
  }
}

// 单轮流式（含有界 retry）：请求体每轮只构造一次并序列化，重试重发同一字符串
// （子前缀逐字节一致 → 子缓存命中）；usage 按事件喂子 accumulator。
// 流级重试边界（§20.3，与父 agent 同语义）：首个非空 delta 后失败不自动重放——子 loop
// 无 request-error hook / 降级面，只打标（streamedOutput）并以带标记的错误上抛，由
// runSubagentWith 收敛为 isError 结果。
async function streamChildTurn(
  request: ChildTurnRequest,
  deps: SubagentDeps,
  usage: UsageAccumulator,
  signal: AbortSignal | undefined,
  setActiveStream: (stream: ChatStream | null) => void,
): Promise<ChildTurn> {
  for (let attempt = 1; ; attempt++) {
    let text = "";
    const toolCallAcc = new ToolCallAccumulator();
    const providerStates: Array<{ provider: string; items: unknown[] }> = [];
    let stopReason = "end_turn";
    // 已提交输出：首个非空 text/thinking/toolcall delta 或 toolcall_start 之后不再自动重试。
    let committed = false;
    try {
      const stream = deps.stream({
        url: request.settings.url,
        headerList: request.settings.headerList,
        wire: request.settings.wire,
        body: request.body,
      });
      setActiveStream(stream);
      for await (const ev of stream) {
        usage.observe(ev);
        if (!committed && isCommittedOutputEvent(ev)) committed = true;
        if (ev.type === "text_delta") {
          text += ev.text || "";
        } else if (ev.type === "toolcall_start") {
          // 按 contentIndex 归并（并行工具调用块可交错）。
          toolCallAcc.start(ev.contentIndex ?? 0, String(ev.toolCallId ?? ""), String(ev.toolName ?? ""));
        } else if (ev.type === "toolcall_delta") {
          toolCallAcc.delta(ev.contentIndex ?? 0, ev.text || "");
        } else if (ev.type === "toolcall_end") {
          toolCallAcc.end(ev.contentIndex ?? 0);
        } else if (ev.type === "provider_state") {
          if (ev.provider && ev.providerData) {
            try {
              const items: unknown = JSON.parse(ev.providerData);
              if (Array.isArray(items) && items.length > 0) {
                providerStates.push({ provider: ev.provider, items });
              }
            } catch {
              // 畸形 provider 状态忽略：退回从 neutral 块重建请求体
            }
          }
        } else if (ev.type === "usage") {
          if (ev.stopReason) stopReason = ev.stopReason;
        } else if (ev.type === "error") {
          throw streamErrorFromEvent(ev);
        }
      }
      setActiveStream(null);
      const toolCalls: ToolCallAcc[] = toolCallAcc.finish().map((tc) => ({
        id: tc.id,
        name: tc.name,
        argsJson: tc.argsJson,
      }));
      return { text, toolCalls, stopReason, providerStates };
    } catch (e) {
      setActiveStream(null);
      if (signal !== undefined && signal.aborted) throw e; // 取消：不归类、不重试
      const err = committed ? markStreamedOutput(e) : e; // 已提交输出：打标后不重放
      const message = errorMessage(err);
      const meta = errorMetaOf(err);
      if (committed || classifyError(message, meta.httpStatus, meta.errorType, meta.errorBody) !== "retryable" || attempt > deps.maxRetries) throw err;
      usage.discardTurn(); // 失败尝试的半截用量不计入子 turn
      await deps.sleep(retryDelayMs(attempt, DEFAULT_RETRY_POLICY, meta.retryAfterMs));
      if (signal !== undefined && signal.aborted) throw e; // 退避期间取消：不重发
      // 同一 body 重发；text/toolCalls/stopReason 为新尝试的局部状态
    }
  }
}

// 执行一批子工具调用：只跑白名单内工具；非白名单 → 固定错误面（绝不触达 execute）。
// 截断 turn 一律不执行（salvage 参数可能残缺）；坏 JSON 合成错误结果。结果恒模型序，
// 收敛为一条 user 消息的 tool_result 块。
async function executeChildToolCalls(
  toolCalls: readonly ToolCallAcc[],
  allowed: ReadonlySet<string>,
  truncated: boolean,
  deps: SubagentDeps,
  signal: AbortSignal | undefined,
): Promise<ToolResultBlock[]> {
  const out: ToolResultBlock[] = [];
  for (const tc of toolCalls) {
    let result: ToolResult;
    const parsed = parseArgsJson(tc.argsJson);
    if (!allowed.has(tc.name)) {
      result = { output: "tool not available to this subagent: " + tc.name, isError: true };
    } else if (truncated) {
      result = { output: TRUNCATED_TOOL_OUTPUT, isError: true };
    } else if (parsed.error !== null) {
      result = { output: "subagent: invalid tool arguments: " + parsed.error, isError: true };
    } else {
      try {
        result = await deps.execute(tc.name, parsed.args, signal);
      } catch (e) {
        result = { output: errorMessage(e), isError: true };
      }
    }
    out.push({
      type: "tool_result",
      tool_use_id: tc.id,
      content: toolResultContent(result),
      is_error: result.isError === true,
    });
  }
  return out;
}

/**
 * 可注入依赖的 runSubagent（测试面；语义与 runSubagent 完全一致）。
 * 失败不抛：LLM 错误 / 轮数耗尽 / abort 都收敛为 {isError:true, text}（tool 契约）。
 */
export async function runSubagentWith(
  opts: SubagentOptions,
  deps: SubagentDeps,
): Promise<SubagentResult> {
  const type = normalizeSubagentType(opts.subagentType);
  const prompt = typeof opts.prompt === "string" ? opts.prompt : "";
  const usage = new UsageAccumulator();
  let turns = 0;
  const signal = opts.signal;
  // 子会话 id（P3-H 下钻卡聚合键）：start/progress/end 三面事件同键归约成一行。
  const childSessionId = "child-" + ++childSeq;

  emit("subagent_start", {
    childSessionId,
    subagentType: type,
    promptChars: prompt.length,
    promptExcerpt: excerptOf(prompt),
  });

  const finish = (text: string, isError: boolean): SubagentResult => {
    const result: SubagentResult = { text, usage: usage.total, turns, isError };
    // 子 agent 用量独立核算（自有上下文/缓存）：观察事件归因，不进父 usage/会话总计。
    emit("subagent_end", {
      childSessionId,
      subagentType: type,
      turns,
      isError,
      usage: result.usage,
      summary: excerptOf(text), // P3-H：终态摘要（下钻卡末行；isError 时是错误面）
    });
    return result;
  };

  if (prompt === "") return finish("subagent: prompt is required", true);
  if (signal !== undefined && signal.aborted) return finish("aborted", true);

  const maxTurns = normalizeMaxTurns(opts.maxTurns);
  const system = opts.systemPrompt ?? defaultSubagentSystemPrompt(type);
  const pool = deps.toolPool(type);
  const allowed = new Set(pool.map((tool) => tool.name));
  // 凭证刷新检查（与父 agent runTurn 边界同口径；失败不阻断，后续 401 如实暴露）。
  if (routeDefaults?.credential !== undefined && routeDefaults.credential !== "") {
    try {
      await ensureFresh(routeDefaults.credential);
    } catch {
      // best-effort refresh; 沿用当前 token
    }
  }
  const settings = llmSettings(opts);
  const inbox = opts.inbox;
  // history-seeded：父前缀（已由调用方做 wire 合法性裁剪）在前，task prompt 接在尾部。
  // 前缀对象不在子 loop 内修改（只向 messages 数组本身追加），父活序列零回写。
  const messages: ChatMessage[] = [];
  if (opts.seedMessages !== undefined) {
    for (const message of opts.seedMessages) messages.push(message);
  }
  messages.push({ role: "user", content: prompt });

  // 取消映射：一个 run 只注册一个监听器，取消当前在途流（retry 间由 activeStream 引用
  // 切换；引擎 signal 只有注册面、无解绑——一次性监听避免按尝试累积）。
  let activeStream: ChatStream | null = null;
  if (signal !== undefined) {
    signal.addEventListener("abort", () => {
      activeStream?.cancel();
    });
  }

  try {
    for (let turn = 1; turn <= maxTurns; turn++) {
      turns = turn;
      if (signal !== undefined && signal.aborted) return finish("aborted", true);

      // messaging（M22）：模型请求边界 drain 收件箱——只在完整工具批结果之后（或首请求）
      // 尾部追加 user 消息，已提交前缀字节不变（§20.3 缓存不变量）。
      if (inbox !== undefined && inbox.length > 0) {
        const injected = inbox.splice(0, inbox.length);
        for (const message of injected) {
          messages.push({ role: "user", content: message.content });
        }
        emit("subagent_inbox", { count: injected.length });
      }

      // 子请求体：确定性构造（无时间戳/随机数）→ 子前缀跨 turn 字节稳定。
      const body = JSON.stringify(
        buildRequestForWire({
          wire: settings.wire,
          model: settings.model,
          messages,
          system,
          tools: pool,
          maxTokens: SUBAGENT_MAX_TOKENS,
          cacheRetention: SUBAGENT_CACHE_RETENTION,
        }),
      );
      const outcome = await streamChildTurn(
        { body, settings },
        deps,
        usage,
        signal,
        (stream) => {
          activeStream = stream;
        },
      );

      const truncated = isTruncationStop(outcome.stopReason);
      // 每轮一条 progress（P3-H 下钻卡迷你转录原料）：轮号 + 本批工具名 + 正文摘录。
      emit("subagent_progress", {
        childSessionId,
        turn,
        tools: outcome.toolCalls.map((tc) => tc.name),
        textChars: outcome.text.length,
        textExcerpt: excerptOf(outcome.text),
      });
      const assistantBlocks: ContentBlock[] = [];
      if (outcome.text) assistantBlocks.push({ type: "text", text: outcome.text });
      for (const tc of outcome.toolCalls) {
        assistantBlocks.push({
          type: "tool_use",
          id: tc.id,
          name: tc.name,
          input: parseArgsJson(tc.argsJson).args,
        });
      }
      for (const state of outcome.providerStates) {
        assistantBlocks.push({ type: "provider_state", provider: state.provider, items: state.items });
      }
      messages.push({ role: "assistant", content: assistantBlocks });
      usage.endTurn();

      // 无工具调用 = 自然收束：最终文本即 task 结果（子上下文到此丢弃）。
      if (outcome.toolCalls.length === 0) return finish(outcome.text, false);

      // 轮数耗尽：不再执行本批工具（避免为无终点的循环制造副作用）。
      if (turn >= maxTurns) {
        const prefix = outcome.text ? outcome.text + "\n\n" : "";
        return finish(
          prefix + "subagent reached max turns (" + maxTurns + ") without a final result",
          true,
        );
      }

      const toolResults = await executeChildToolCalls(
        outcome.toolCalls,
        allowed,
        truncated,
        deps,
        signal,
      );
      messages.push({ role: "user", content: toolResults });
      if (signal !== undefined && signal.aborted) return finish("aborted", true);
    }
    return finish("subagent stopped without a final result", true);
  } catch (e) {
    if (signal !== undefined && signal.aborted) return finish("aborted", true);
    return finish("subagent error: " + errorMessage(e), true);
  } finally {
    activeStream = null;
  }
}

/** 运行一个子 agent loop（生产入口：引擎 chat + 全局 dispatch/注册表）。 */
export function runSubagent(opts: SubagentOptions): Promise<SubagentResult> {
  return runSubagentWith(opts, defaultDeps);
}

// ---- 后台子 agent（M22）：任务 id + 完成通知 + messaging ----

export type BackgroundSubagentStatus = "running" | "done" | "failed" | "cancelled";

/**
 * 后台子 agent 的注册表条目（模块级，单进程内；进程退出即丢弃——跨进程/持久化随 B2）。
 * - status 只由 finalizeBackground 迁移：running → done/failed/cancelled；
 * - result 在终态存在（取消也可能是 "aborted" 的 isError 结果）；
 * - inbox 由 send_message 写入、子 loop 在模型请求边界 drain；
 * - completion 供测试/宿主等待终态（runSubagentWith 契约不抛，resolve 恒有值）；
 * - notified 记录完成通知是否已排给父 run（无活跃 run scope 时为 false，结果仍保真）。
 */
export interface BackgroundSubagent {
  readonly id: string;
  status: BackgroundSubagentStatus;
  result?: SubagentResult;
  readonly controller: AbortController;
  readonly inbox: ChatMessage[];
  readonly subagentType: SubagentType;
  readonly prompt: string;
  readonly completion: Promise<SubagentResult>;
  notified: boolean;
}

let backgroundSeq = 0;
const backgroundSubagents = new Map<string, BackgroundSubagent>();

// 终态条目保留上限：长活宿主跨多次 run 不无限持有子结果（启动新任务时按插入序回收最老
// 终态条目；running 条目永不被回收——它们对应仍在执行的真实工作）。
const MAX_RETAINED_BACKGROUND = 100;

function pruneTerminalBackgroundSubagents(): void {
  if (backgroundSubagents.size < MAX_RETAINED_BACKGROUND) return;
  for (const [id, entry] of backgroundSubagents) {
    if (backgroundSubagents.size < MAX_RETAINED_BACKGROUND) break;
    if (entry.status !== "running") backgroundSubagents.delete(id);
  }
}

/** 按 id 读取后台子 agent 条目（task_output / 宿主观测）。 */
export function getBackgroundSubagent(id: string): BackgroundSubagent | undefined {
  return backgroundSubagents.get(id);
}

/** 当前进程内全部后台子 agent（启动序）。 */
export function listBackgroundSubagents(): BackgroundSubagent[] {
  return [...backgroundSubagents.values()];
}

/** 等待某个后台子 agent 终态（未知 id → undefined）；测试/宿主集成面。 */
export async function waitForBackgroundSubagent(
  id: string,
): Promise<SubagentResult | undefined> {
  const entry = backgroundSubagents.get(id);
  if (entry === undefined) return undefined;
  return entry.completion;
}

// 父 run 取消 → 子 controller 取消（后台子 agent 不成为孤儿）。引擎 AbortSignal 只有注册面、
// 无解绑（C ABI 契约）：每个后台任务一个一次性监听，任务数量有界。
function linkParentAbort(signal: AbortSignal | undefined, controller: AbortController): void {
  if (signal === undefined) return;
  if (signal.aborted) {
    controller.abort();
    return;
  }
  signal.addEventListener("abort", () => controller.abort());
}

// 终态判定：signal 已取消（task_stop / 父 run 取消）或子 loop 以 "aborted" 收敛 → cancelled；
// 其余按 isError 分 done/failed。取消不向父 run 发完成通知。
function backgroundStatusOf(
  entry: BackgroundSubagent,
  result: SubagentResult,
): BackgroundSubagentStatus {
  if (entry.controller.signal.aborted || (result.isError && result.text === "aborted")) {
    return "cancelled";
  }
  return result.isError ? "failed" : "done";
}

// 完成通知（user 消息，进入父 follow-up 队列；不含嵌套工具输出，只有子最终文本摘要）。
function backgroundNotification(entry: BackgroundSubagent): ChatMessage {
  const summary =
    entry.result !== undefined && entry.result.text !== "" ? entry.result.text : "(no output)";
  const state = entry.status === "failed" ? "failed" : "completed";
  return {
    role: "user",
    content:
      "[background subagent " + entry.id + " " + state + "]\n" +
      summary +
      "\n\nUse task_output with id \"" +
      entry.id +
      "\" for status/turns; this notification carries the child's final result.",
  };
}

// 有活跃父 run → 经 M13 follow-up 队列投递（父在自然停止点继续）；无 → 只存结果
//（entry.result / completion 仍可读）。
function notifyParentCompletion(entry: BackgroundSubagent): void {
  const scope = currentRunScope();
  if (scope === undefined || scope.aborted) return;
  scope.pending.followUp(backgroundNotification(entry));
  entry.notified = true;
}

function finalizeBackground(entry: BackgroundSubagent, result: SubagentResult): void {
  entry.status = backgroundStatusOf(entry, result);
  entry.result = result;
  emit("subagent_background_end", {
    id: entry.id,
    status: entry.status,
    turns: result.turns,
    isError: result.isError,
    usage: result.usage,
  });
  if (entry.status !== "cancelled") notifyParentCompletion(entry);
}

/**
 * 启动一个后台子 agent（测试面：可注入 deps；语义与 launchBackgroundSubagent 一致）。
 * 立即返回注册表条目——不等待子 loop。opts.signal 视为**父 run 信号**（取消联动），
 * 子 loop 使用条目自己的 controller.signal（task_stop 可单独取消）。
 */
export function launchBackgroundSubagentWith(
  opts: SubagentOptions,
  deps: SubagentDeps,
): BackgroundSubagent {
  pruneTerminalBackgroundSubagents();
  const id = "subagent-" + ++backgroundSeq;
  const inbox: ChatMessage[] = [];
  const controller = createAbortController();
  let resolveCompletion: (result: SubagentResult) => void = () => {};
  const completion = new Promise<SubagentResult>((resolve) => {
    resolveCompletion = resolve;
  });
  const entry: BackgroundSubagent = {
    id,
    status: "running",
    controller,
    inbox,
    subagentType: normalizeSubagentType(opts.subagentType),
    prompt: typeof opts.prompt === "string" ? opts.prompt : "",
    completion,
    notified: false,
  };
  backgroundSubagents.set(id, entry);
  linkParentAbort(opts.signal, controller);
  emit("subagent_background_start", {
    id,
    subagentType: entry.subagentType,
    promptChars: entry.prompt.length,
    seeded: opts.seedMessages !== undefined,
  });
  const run = runSubagentWith({ ...opts, signal: controller.signal, inbox }, deps).then(
    (result) => {
      finalizeBackground(entry, result);
      resolveCompletion(result);
      return result;
    },
  );
  // runSubagentWith 契约不抛（内部全收敛）；兜底保证 completion 永不悬挂。
  void run.catch((e: unknown) => {
    const result: SubagentResult = {
      text: "subagent error: " + errorMessage(e),
      usage: zeroUsage(),
      turns: 0,
      isError: true,
    };
    finalizeBackground(entry, result);
    resolveCompletion(result);
  });
  return entry;
}

/** 启动后台子 agent（生产入口：引擎 chat + 全局 dispatch/注册表）。 */
export function launchBackgroundSubagent(opts: SubagentOptions): BackgroundSubagent {
  return launchBackgroundSubagentWith(opts, defaultDeps);
}

/**
 * 取消后台子 agent（abort 子 controller；终态在子 loop 收敛后由 finalizeBackground 落定）。
 * 未知 id → undefined；已终态 → no-op（幂等）。
 */
export function stopBackgroundSubagent(id: string): BackgroundSubagent | undefined {
  const entry = backgroundSubagents.get(id);
  if (entry === undefined) return undefined;
  if (entry.status === "running") entry.controller.abort();
  return entry;
}

export interface SendMessageResult {
  ok: boolean;
  output: string;
}

/** 向运行中的后台子 agent 投递一条 user 消息（下一次模型请求边界 drain）。 */
export function sendMessageToBackgroundSubagent(
  id: string,
  message: string,
): SendMessageResult {
  const entry = backgroundSubagents.get(id);
  if (entry === undefined) return { ok: false, output: "unknown background subagent: " + id };
  if (entry.status !== "running") {
    return {
      ok: false,
      output: "background subagent " + id + " is not running (" + entry.status + ")",
    };
  }
  entry.inbox.push({ role: "user", content: message });
  emit("subagent_message", { id, chars: message.length });
  return {
    ok: true,
    output: "message queued for background subagent " + id + " (delivered next turn)",
  };
}

// ---- task / 后台任务控制面工具（side-effect 注册）----

interface TaskArgs {
  prompt: string;
  subagent_type?: string;
  description?: string;
  inherit_history?: boolean;
  background?: boolean;
}

// task 的 seed 解析：inherit_history 只在父历史 provider 可用且非空时生效。
function taskSeedMessages(inherit: boolean | undefined): ChatMessage[] | undefined {
  return inherit === true ? inheritedSeedMessages() : undefined;
}

defineTool({
  name: "task",
  description:
    "Delegate a task to a subagent. Runs an in-process child agent with its own tool pool; " +
    "only the child's final result comes back as this tool's output (its intermediate tool " +
    "results never enter your context). " +
    "subagent_type: \"general-purpose\" (default, all tools) or \"explore\" (read-only tools " +
    "only). " +
    "inherit_history: true seeds the child with your committed history prefix (shared prompt " +
    "cache prefix) instead of a fresh context—use it when the child needs your conversation " +
    "context. background: true launches the child asynchronously and returns a task id " +
    "immediately (do not block); its result arrives later as a completion notification, and " +
    "you can poll with task_output, stop with task_stop, or steer with send_message.",
  input_schema: {
    type: "object",
    properties: {
      prompt: {
        type: "string",
        description: "Complete, self-contained task description for the subagent.",
      },
      subagent_type: {
        type: "string",
        enum: [...SUBAGENT_TYPES],
        description: "\"general-purpose\" (default) or \"explore\" (read-only tools).",
      },
      description: {
        type: "string",
        description: "Short label for the delegation (observability only).",
      },
      inherit_history: {
        type: "boolean",
        description:
          "Seed the child's messages with the current conversation history prefix (default " +
          "false: fresh context). Shares the parent's prompt-cache message prefix.",
      },
      background: {
        type: "boolean",
        description:
          "Launch asynchronously and return {id} immediately (default false: wait for the " +
          "child's final result in this tool call).",
      },
    },
    required: ["prompt"],
  },
  isReadOnly: false,
  // 多个 task 调用可并发（彼此独立上下文）；与变异工具的冲突由各自 dispatch 的 hints
  // 与 per-file 锁兜底。
  executionMode: "parallel",
  async execute(args: TaskArgs, signal?: AbortSignal): Promise<ToolResult> {
    const seedMessages = taskSeedMessages(args.inherit_history);
    if (args.background === true) {
      const entry = launchBackgroundSubagent({
        prompt: args.prompt,
        subagentType: args.subagent_type,
        signal, // 父 run 信号：取消联动（子另有自己的 controller 供 task_stop）
        seedMessages,
      });
      return {
        output: "launched background subagent " + entry.id,
        details: {
          id: entry.id,
          background: true,
          subagentType: entry.subagentType,
          description: args.description,
          inheritedHistory: seedMessages !== undefined,
        },
      };
    }
    const result = await runSubagent({
      prompt: args.prompt,
      subagentType: args.subagent_type,
      signal,
      seedMessages,
    });
    return {
      output: result.text,
      isError: result.isError,
      details: {
        subagentType: normalizeSubagentType(args.subagent_type),
        description: args.description,
        turns: result.turns,
        usage: result.usage,
        inheritedHistory: seedMessages !== undefined,
      },
    };
  },
});

interface TaskIdArgs {
  id: string;
}

function taskDetails(entry: BackgroundSubagent): Record<string, unknown> {
  const details: Record<string, unknown> = {
    id: entry.id,
    status: entry.status,
    subagentType: entry.subagentType,
  };
  if (entry.result !== undefined) {
    details.turns = entry.result.turns;
    details.isError = entry.result.isError;
    details.usage = entry.result.usage;
  }
  return details;
}

// 只读状态读取：终态失败不把「读状态」本身当错误（output 明示 failed），未知 id 才是错误。
defineTool({
  name: "task_output",
  description:
    "Read the status and result of a background subagent launched with task(background:true). " +
    "Known id → always succeeds: status is running/done/failed/cancelled and, once terminal, " +
    "the child's final result text. Unknown id → error.",
  input_schema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Background task id returned by task." },
    },
    required: ["id"],
  },
  isReadOnly: true,
  execute(args: TaskIdArgs): ToolResult {
    const entry = getBackgroundSubagent(args.id);
    if (entry === undefined) {
      return { output: "unknown background subagent: " + args.id, isError: true };
    }
    const lines = ["id: " + entry.id, "status: " + entry.status];
    if (entry.result !== undefined) {
      lines.push("turns: " + entry.result.turns, "is_error: " + String(entry.result.isError));
      lines.push("", entry.result.text === "" ? "(no output)" : entry.result.text);
    } else {
      lines.push("", "(still running; result not available yet)");
    }
    return { output: lines.join("\n"), details: taskDetails(entry) };
  },
});

// 取消：abort 子 controller（幂等；终态由子 loop 收敛后落定）。
defineTool({
  name: "task_stop",
  description:
    "Stop a running background subagent (aborts its loop; no completion notification is sent " +
    "for cancelled tasks). Idempotent for already-terminal tasks.",
  input_schema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Background task id returned by task." },
    },
    required: ["id"],
  },
  isReadOnly: false,
  execute(args: TaskIdArgs): ToolResult {
    const entry = stopBackgroundSubagent(args.id);
    if (entry === undefined) {
      return { output: "unknown background subagent: " + args.id, isError: true };
    }
    if (entry.status !== "running") {
      return {
        output: "background subagent " + entry.id + " is already " + entry.status,
        details: taskDetails(entry),
      };
    }
    return {
      output: "stop requested for background subagent " + entry.id,
      details: taskDetails(entry),
    };
  },
});

interface SendMessageArgs {
  id: string;
  message: string;
}

// messaging：运行中子 agent 的收件箱（模型请求边界 drain 为尾部 user 消息）。
defineTool({
  name: "send_message",
  description:
    "Send a user message to a RUNNING background subagent. The message is queued in its inbox " +
    "and delivered at its next model request boundary (steer mid-run). Unknown or non-running " +
    "id → error.",
  input_schema: {
    type: "object",
    properties: {
      id: { type: "string", description: "Background task id returned by task." },
      message: { type: "string", description: "Message to deliver to the subagent." },
    },
    required: ["id", "message"],
  },
  isReadOnly: false,
  execute(args: SendMessageArgs): ToolResult {
    const sent = sendMessageToBackgroundSubagent(args.id, args.message);
    const entry = getBackgroundSubagent(args.id);
    return {
      output: sent.output,
      isError: !sent.ok,
      details: entry !== undefined ? taskDetails(entry) : undefined,
    };
  },
});
