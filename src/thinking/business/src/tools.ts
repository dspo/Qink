// 工具框架（JS 策略层，M2-a2；M3-a 起带 hook 拦截面）。architecture.md §18 C 组：
// 引擎只提供机制原语（engine:fs），工具定义 / 参数校验 / 输出格式全部在此
// （可插拔业务，换掉即换工具策略）。
// 契约：defineTool 注册 { name, description, input_schema, execute }；execute(args, signal?) 为
// async，返回 { output: string, isError?: boolean, details? }；dispatch 统一收敛错误面
// （永不出参数外异常）并把可选的 run AbortSignal 原样下传 execute（M13-b）。
// M3-a 拦截面（hooks 见 ./hooks.js，模式为事件公开契约）：无 hooks 注册时行为与 M2 逐位一致。
//   tools/pre-execute  waterfall — {name,args}；listener 短路 deny/cancel → 不执行；
//                                undefined/allow → 放行（finalNext 默认 allow）。
//   tools/post-execute waterfall — {name,args,result}；listener 可 replace/block 改写结果；
//                                undefined/accept → 透传（finalNext 默认 accept）。
//   tools/result       emit      — dispatch 全部终态观察（含 unknown/校验/deny/异常收敛）。
// waterfall/serial/bail 监听器异常向分发方传播 → dispatch 收敛为 isError（错误面不变）。
// M3-b2 调度 hints + per-file 变异锁：变异工具（声明 extractPaths 且非只读）的 execute 段
// 经 scheduler.js 的 FileMutationQueue 按路径取排他锁（同路径写跨批次原子串行；多路径按
// 归一后排序取锁 → 无死锁）。hint 异常按全局伪路径保守串行。批次 DAG 调度见 ./scheduler.ts。
// 内置 FS 工具见 ./tools/fs.js（side-effect 注册）。
// M14-a：参数校验由 ./schema.js 的编译型 JSON-Schema 验证器承担（defineTool 时编译一次，
// 无 eval/动态代码生成）；dispatch 终态出口对 output 做有界截断（./truncate.js），
// 拦截面（pre/post-execute）仍看到完整结果，模型只看到截断后文本（details 不截断）。
// M19：配置了 spill 存储（./spill.js configureSpill，agent.js 启动即配置）后，超内联预算的
// output 改为「全文落盘 + 预览 + spill:// locator」，模型经 spill_read 取回；存储失败保持原文。
// M21：工具可声明 outputSchema 并返回 structuredContent（结构化结果）。它在 execute 出口按
// outputSchema 校验（编译一次，非法即收敛为工具错误面），仅供 codemode / 编程调用者消费，
// 不进模型上下文（toolResultContent 只取 output + rich content，details/structuredContent
// 均不上 wire）。约束式采样（response_format）属 provider 方言，见 ./providers/*。
import { hooks } from "./hooks.js";
import { mutationQueue } from "./scheduler.js";
import { currentApprovalGate, requestToolApproval } from "./control.js";
import { compile } from "./schema.js";
import type { Validator } from "./schema.js";
import { DEFAULT_MAX_CHARS, truncateText } from "./truncate.js";
import { getSpillMaxInlineChars, isSpillEnabled, spillOutput } from "./spill.js";

// spill 配置面（M19）：业务/测试可从工具框架统一取用（实现在 ./spill.js）。
export {
  getSpillMaxInlineChars,
  isSpillEnabled,
  setSpillEnabled,
  setSpillMaxInlineChars,
} from "./spill.js";
import type { ContentBlock } from "./session.js";
import { absolute_path } from "engine:fs";
import { endSpan, inc, startSpan } from "engine:obs";
import type { AbortSignal } from "engine:runtime";

// ---- 类型契约（Anthropic tool 形状为对外观）----

/**
 * 松散 JSON Schema（Anthropic tool input_schema 形状）。校验器认识 ./schema.js 的子集；
 * 其余关键字原样透传给模型/提供商。索引签名允许直接书写新关键字（向前兼容）。
 */
export interface ToolSchema {
  type?: string | string[];
  properties?: Record<string, ToolSchema>;
  required?: string[];
  [keyword: string]: unknown;
}

/** execute 返回契约：output 必备（dispatch 负责收敛非契约返回与异常）。 */
export interface ToolResult {
  output: string;
  isError?: boolean;
  /**
   * rich content（M16-c，如 image blocks）：agent 构造 tool_result 时把它与 output
   * 文本块一起作为 tool_result 的块数组内容（见 toolResultContent）；不参与 output 截断。
   */
  content?: ContentBlock[];
  details?: unknown;
  /**
   * 结构化结果（M21）：工具声明 outputSchema 时必须通过其校验（execute 出口，非法 →
   * isError 错误面，绝不把未校验数据交给消费者）。仅面向 codemode / 编程调用者，
   * **不进入模型上下文**——不并入 output、不参与 tool_result wire 内容。
   */
  structuredContent?: unknown;
}

/**
 * execute 的参数面：schema 校验前的动态形状（校验器只做存在性/类型检查，
 * 精确形状由各工具以参数注解声明——any 在此边界是刻意的，运行时仍逐字段动态访问）。
 * 第二参数为可选的 run 取消信号（M13-b）：支持取消的工具（如 Bash）把它下传引擎
 * 可取消原语；不关心的工具忽略即可（缺省 undefined = 不可取消，既有行为不变）。
 */
export type ToolExecute = (args: any, signal?: AbortSignal) => Promise<ToolResult> | ToolResult;

/** 执行模式 hint：parallel（默认）可并发；sequential（如 Bash）与批内一切调用冲突。 */
export type ToolExecutionMode = "parallel" | "sequential";

/** 调度路径提取：返回本调用触达的路径（调度器/dispatch 锁再做 absolute_path 归一）。 */
export type ToolExtractPaths = (args: any) => string[];

export interface ToolDef {
  name: string;
  description?: string;
  input_schema?: ToolSchema;
  /**
   * 结构化结果 schema（M21）：声明后工具返回的 structuredContent 在 execute 出口校验；
   * 该 schema 不下发模型（provider 工具声明无此字段），只约束编程消费面。
   */
  outputSchema?: ToolSchema;
  execute: ToolExecute;
  // ---- 调度 hints（M3-b2，全部可选；缺省 = 保守：非只读、parallel、路径未知 wildcard）。
  // 消费方：./scheduler.ts 的 runBatch DAG（批内冲突边）+ 本文件 dispatch 的 per-file 变异锁。
  /** 只读工具（无副作用，如 Read/Ls/Grep/Glob）：read-only × read-only 永不冲突。 */
  isReadOnly?: boolean;
  /** 执行模式（缺省 parallel）。 */
  executionMode?: ToolExecutionMode;
  /** 路径提取（如 Write/Edit/Read → [args.path]）：同路径变异调用互斥 + 跨批 per-file 锁。 */
  extractPaths?: ToolExtractPaths;
  /**
   * 豁免 spill（M19）：取回类工具（如 spill_read）的输出不再落盘，只走常规输出预算截断，
   * 避免「取回全文 → 又被 spill 成同一 locator」的无效循环。
   */
  spillExempt?: boolean;
}

/** LLM 侧工具清单形状，即 Anthropic Messages `tools` 参数（agent.js 直接透传）。 */
export interface AnthropicTool {
  name: string;
  description: string;
  input_schema: ToolSchema;
}

// ---- Hook 拦截契约（M3-a）：事件名常量 + payload + 决策形状（模式见文件头）----

/** tools/pre-execute payload：校验通过、尚未执行的调用（args 为原始入参，可能为 undefined）。 */
export interface ToolPreExecute {
  name: string;
  args: unknown;
}

/** tools/post-execute payload：execute 已跑完（含异常收敛后的错误结果）。 */
export interface ToolPostExecute {
  name: string;
  args: unknown;
  result: ToolResult;
}

/** tools/result payload（emit 观察面）：dispatch 的最终出口结果。 */
export interface ToolResultEvent {
  name: string;
  args: unknown;
  result: ToolResult;
}

/**
 * pre-execute 决策（waterfall 值）：
 * - undefined / {kind:"allow"} → 放行（undefined = 观察者不表态直通，不拦后续监听器语义见 hooks.ts）；
 * - {kind:"deny", reason} → 不执行，dispatch 返回 {output: reason, isError:true}；
 * - {kind:"cancel"} → 不执行，返回规范取消文案（用户取消语义，区别于策略 deny）。
 */
export type ToolPreDecision =
  | { kind: "allow" }
  | { kind: "deny"; reason: string }
  | { kind: "cancel" };

/**
 * post-execute 决策（waterfall 值）：
 * - undefined / {kind:"accept"} → 透传 execute 结果；
 * - {kind:"replace", result} → dispatch 返回替换结果；
 * - {kind:"block", reason} → dispatch 返回 {output: reason, isError:true}。
 */
export type ToolPostDecision =
  | { kind: "accept" }
  | { kind: "replace"; result: ToolResult }
  | { kind: "block"; reason: string };

// 事件名常量（harness 工具拦截面；扩展 hooks.on 时引用，避免字面量漂移）。
export const HOOK_PRE_EXECUTE = "tools/pre-execute";
export const HOOK_POST_EXECUTE = "tools/post-execute";
export const HOOK_RESULT = "tools/result";

// 变异锁的保守伪路径键：extractPaths 异常/无路径时用它把调用与一切变异串行。
const WILDCARD_LOCK_KEY = "*";

// 注册表内的条目（defineTool 归一后：description/input_schema 补默认值，hints 归一布尔/枚举，
// schema 预编译为可复用验证器；M21 的 outputSchema 同样编译一次）。
interface RegisteredTool {
  name: string;
  description: string;
  input_schema: ToolSchema;
  validate: Validator;
  outputSchema?: ToolSchema;
  validateOutput?: Validator;
  execute: ToolExecute;
  isReadOnly: boolean;
  executionMode: ToolExecutionMode;
  extractPaths?: ToolExtractPaths;
  spillExempt: boolean;
}

// 模块级注册表（每模块单例）。引擎 Normalize 已做词法归一（lexically_normal），
// 同一 tools.js 不论以何种相对拼接名加载都归一为同一模块实例，注册表不会分裂。
const registry = new Map<string, RegisteredTool>(); // name → RegisteredTool

// 注册工具；同名覆盖（demo / 测试可重复 define）。hints 只归一不校验语义：
// 消费方（scheduler / dispatch 锁）对异常形状按保守默认处理。
// input_schema 在注册时编译一次（schema.compile：闭包树，无动态代码生成）。
export function defineTool(def: ToolDef): void {
  const { name, description, input_schema, outputSchema, execute } = def;
  if (typeof name !== "string" || name === "") throw new Error("defineTool: name required");
  if (typeof execute !== "function") throw new Error("defineTool: execute required");
  const toolSchema = input_schema || { type: "object", properties: {} };
  registry.set(name, {
    name,
    description: description || "",
    input_schema: toolSchema,
    validate: compile(toolSchema),
    outputSchema,
    validateOutput: outputSchema !== undefined ? compile(outputSchema) : undefined,
    execute,
    isReadOnly: def.isReadOnly === true,
    executionMode: def.executionMode === "sequential" ? "sequential" : "parallel",
    extractPaths: typeof def.extractPaths === "function" ? def.extractPaths : undefined,
    spillExempt: def.spillExempt === true,
  });
}

// 取单个工具定义（含 execute；框架内部用），未注册 → null。
export function getTool(name: string): ToolDef | null {
  return registry.get(name) || null;
}

/**
 * 注销工具（M14-b 动态装载面）：返回是否命中。注销后 allTools() 不再暴露该工具，
 * 已发起的调用由 dispatch 收敛为 unknown tool（错误面与未注册工具一致）。
 * 静态工具集不调用本函数时，注册表行为与既有版本逐位一致。
 */
export function unregisterTool(name: string): boolean {
  return registry.delete(name);
}

// LLM 侧工具清单：只暴露 name/description/input_schema（execute 不出框架），
// 形状即 Anthropic Messages `tools` 参数，agent.js 直接透传。
// M21：outputSchema 刻意不在此暴露——provider 工具声明没有该字段（约束式采样走
// responseFormat 请求参数），结构化结果 schema 只约束编程消费面。
export function allTools(): AnthropicTool[] {
  const out: AnthropicTool[] = [];
  for (const t of registry.values()) {
    out.push({ name: t.name, description: t.description, input_schema: t.input_schema });
  }
  return out;
}

// execute 返回归一为 ToolResult（既有契约：output 缺省则字符串化整个返回，isError 归一 boolean，
// details 透传，rich content 原样保留；M21 的 structuredContent 同样保留——校验在 executeLocked
// 出口按工具声明的 outputSchema 进行）。
function normalizeResult(r: unknown): ToolResult {
  if (r && typeof (r as ToolResult).output === "string") {
    const t = r as ToolResult;
    const out: ToolResult = {
      output: t.output,
      isError: t.isError === true,
      details: t.details,
    };
    if (Array.isArray(t.content)) out.content = t.content;
    if (t.structuredContent !== undefined) out.structuredContent = t.structuredContent;
    return out;
  }
  const a = r as { output?: unknown } | null;
  return { output: a && a.output !== undefined ? String(a.output) : String(r), isError: false };
}

// ---- 工具输出预算（M14-a/M19）：dispatch 终态出口的 output 有界化 ----
// 缺省 30000 字符（中间截断：保头尾 + omission marker）；可用 setToolOutputBudget 调整。
// 只作用于模型可见的 output；details 不截断，但附加 {truncated:true, originalChars} 标记，
// 使截断对 tools/result 观察面可观测。M19 spill 成功时额外带 {spilled:true, locator}。
/** 缺省工具输出字符预算（模块级默认）。 */
export const DEFAULT_TOOL_OUTPUT_MAX_CHARS = DEFAULT_MAX_CHARS;

let toolOutputMaxChars = DEFAULT_TOOL_OUTPUT_MAX_CHARS;

/** 调整工具输出字符预算（非有限/小于 1 的值忽略；缺省 30000）。 */
export function setToolOutputBudget(maxChars: number): void {
  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars >= 1) {
    toolOutputMaxChars = Math.floor(maxChars);
  }
}

/** 当前工具输出字符预算。 */
export function getToolOutputBudget(): number {
  return toolOutputMaxChars;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

// 预算标记的 details 合并：原 details 为对象时展开保留，否则包进 toolDetails（不丢信息）。
function withBudgetDetails(original: unknown, mark: Record<string, unknown>): unknown {
  if (original === undefined) return mark;
  if (isPlainRecord(original)) return { ...original, ...mark };
  return { toolDetails: original, ...mark };
}

// 终端出口的 output 有界化：
//   - M19 spill（默认在宿主配置了存储目录后启用，agent.js 启动即配置）：超过内联预算的
//     output 全文落盘，模型只看到 head+tail 预览 + locator + spill_read 指引；正文字节
//     稳定性由内容寻址 locator 保证。spill 只改写 output，isError/rich content 原样保留。
//   - 存储失败 → 保持原内联全文（绝不丢数据；spillOutput 负责日志）。
//   - 未启用 spill（纯库/测试）或工具声明 spillExempt（如 spill_read）→ M14 纯截断路径
//     逐位不变。
function applyOutputBudget(result: ToolResult, spillExempt: boolean): ToolResult {
  if (typeof result.output !== "string") return result;
  if (!spillExempt && isSpillEnabled()) {
    // 内联预算不超过工具输出预算（防宿主配置把预览撑破上下文）。
    const inlineBudget = Math.min(getSpillMaxInlineChars(), toolOutputMaxChars);
    if (result.output.length > inlineBudget) {
      const spilled = spillOutput(result.output, { maxInlineChars: inlineBudget });
      if (spilled.spilled && spilled.locator !== null) {
        const details = withBudgetDetails(result.details, {
          truncated: true,
          originalChars: spilled.originalChars,
          spilled: true,
          locator: spilled.locator,
        });
        const out: ToolResult = { output: spilled.inline, isError: result.isError, details };
        if (result.content !== undefined) out.content = result.content;
        if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent;
        return out;
      }
      // 存储失败：保持原内联（spec 的不变量；日志已由 spillOutput 记录）。
      return result;
    }
    return result;
  }
  const t = truncateText(result.output, { maxChars: toolOutputMaxChars });
  if (!t.truncated) return result;
  const details = withBudgetDetails(result.details, {
    truncated: true,
    originalChars: t.originalChars,
  });
  const out: ToolResult = { output: t.text, isError: result.isError, details };
  if (result.content !== undefined) out.content = result.content;
  if (result.structuredContent !== undefined) out.structuredContent = result.structuredContent;
  return out;
}

/**
 * tool_result 内容（M16-c）：有 rich content 时返回 `[text(output), ...content]`——output
 * 是模型可见摘要，content 携带图像等非文本块；缺 content 时沿用纯文本 output（既有
 * wire 形状逐字节不变）。output 为空串时不额外造空 text 块。
 * M21：structuredContent（与 details）刻意不参与——结构化结果只给编程消费者，模型只看
 * output + rich content。
 */
export function toolResultContent(result: ToolResult): string | ContentBlock[] {
  if (result.content === undefined || result.content.length === 0) return result.output;
  const blocks: ContentBlock[] = [];
  if (result.output !== "") blocks.push({ type: "text", text: result.output });
  for (const block of result.content) blocks.push(block);
  return blocks;
}

// 变异调用要取的锁键：extractPaths 归一绝对路径（同文件不同拼写同一键），升序取锁
// （多路径调用间无死锁）；hint 异常 → 全局伪路径（保守串行）。只读/未声明 → 空表（不取锁）。
function mutationLockKeys(tool: RegisteredTool, args: unknown): string[] {
  if (tool.isReadOnly || typeof tool.extractPaths !== "function") return [];
  try {
    const raw = tool.extractPaths(args === undefined ? {} : args);
    if (!Array.isArray(raw)) return [WILDCARD_LOCK_KEY];
    const keys = raw
      .filter((p) => typeof p === "string" && p !== "")
      .map((p) => absolute_path(p))
      .sort();
    return keys.length === 0 ? [WILDCARD_LOCK_KEY] : keys;
  } catch {
    return [WILDCARD_LOCK_KEY];
  }
}

// 结构化结果校验（M21）：仅当工具声明 outputSchema 且返回了 structuredContent 时生效。
// 校验失败 → 收敛为工具错误面（与参数校验同形：无 structuredContent 泄漏），错误消息带
// JSON Pointer 路径；未声明 outputSchema 的工具保持既有行为（structuredContent 原样透传，
// 向前兼容）。校验发生在 execute 出口、post-execute hook 之前：拦截面看到的是已收敛结果。
function validateStructuredContent(tool: RegisteredTool, result: ToolResult): ToolResult {
  if (tool.validateOutput === undefined || result.structuredContent === undefined) return result;
  const verdict = tool.validateOutput(result.structuredContent);
  if (verdict.valid) return result;
  return {
    output: tool.name + ": invalid structured content: " + verdict.errors.join("; "),
    isError: true,
  };
}

// execute 段（M3-b2）：变异工具先按路径取 FileMutationQueue 排他锁再执行（同路径跨批次
// 原子串行）；锁仅围 execute——pre/post hook 拦截面与错误收敛形状不变。
// M13-b：run 取消信号原样转交工具 execute（工具自行决定是否可取消）。
async function executeLocked(
  tool: RegisteredTool,
  args: unknown,
  signal?: AbortSignal,
): Promise<ToolResult> {
  const invoke = async (): Promise<ToolResult> =>
    validateStructuredContent(
      tool,
      normalizeResult(await tool.execute(args === undefined ? {} : args, signal)),
    );
  const keys = mutationLockKeys(tool, args);
  if (keys.length === 0) return invoke();
  const releases: (() => void)[] = [];
  try {
    for (const k of keys) releases.push(await mutationQueue.acquire(k));
    return await invoke();
  } finally {
    for (let i = releases.length - 1; i >= 0; i--) releases[i]();
  }
}

// dispatch 终态出口：先做 output 预算截断（M14-a：pre/post-execute 已看到完整结果，
// 此处收敛为模型可见文本），再发 tools/result（emit 观察面，错误已 contain，永不抛）并返回。
// unknown / 校验失败 / deny / cancel / 异常收敛 / 正常结果一律经过（观察面完整）。
async function finish(name: string, args: unknown, result: ToolResult): Promise<ToolResult> {
  const bounded = applyOutputBudget(result, registry.get(name)?.spillExempt === true);
  const evt: ToolResultEvent = { name, args, result: bounded };
  await hooks.emit(HOOK_RESULT, evt);
  return bounded;
}

// 分发：未知工具 / 校验失败 / execute 抛异常 统一收敛为 { output, isError:true }；
// execute 返回缺 output 时收敛为字符串化结果。永不向 agent loop 泄漏异常。
// M3-a 拦截面（无 hooks 注册时行为不变）：校验通过后先走 tools/pre-execute waterfall
// （deny/cancel 短路则不执行），执行后走 tools/post-execute waterfall（可改写结果）。
// M8-a observability：每次 dispatch 记 tool.execute span（parentSpanId 供并发批次指定父
// turn）+ tool.calls_total/tool.errors_total；行为面（返回值/hook/锁）逐位不变。
// M13-b：可选的 run 取消信号原样下传 execute；已取消则不执行（直接收敛为 aborted 错误面，
// 保证「取消后不再产生副作用」）。
// P3a（方案 §3.3）：execute 前审批询问（callId 沿调度链下传作待决请求 id——UI 审批卡
// 与工具行同 rowId 配对）。默认 sandbox gate 无/自动放行，本步零行为变化；ask 模式
// deny → error 分类、等待中取消 → aborted 错误面（与取消语义同形）。
export async function dispatch(
  name: string,
  args?: unknown,
  parentSpanId?: string,
  signal?: AbortSignal,
  callId?: string,
): Promise<ToolResult> {
  const spanId = startSpan("tool.execute", { "tool.name": name }, parentSpanId);
  let result: ToolResult;
  try {
    result = await dispatchImpl(name, args, signal, callId);
  } catch (e) {
    // dispatchImpl 契约上不抛（兜底路径）；异常仍要留下 span/计数痕迹再上抛。
    inc("tool.calls_total");
    inc("tool.errors_total");
    endSpan(spanId, { "tool.is_error": "true" }, "error");
    throw e;
  }
  inc("tool.calls_total");
  if (result.isError === true) inc("tool.errors_total");
  endSpan(
    spanId,
    { "tool.is_error": String(result.isError === true) },
    result.isError === true ? "error" : "ok",
  );
  return result;
}

async function dispatchImpl(
  name: string,
  args?: unknown,
  signal?: AbortSignal,
  callId?: string,
): Promise<ToolResult> {
  try {
    const tool = registry.get(name);
    if (!tool) return finish(name, args, { output: "unknown tool: " + name, isError: true });
    const verdict = tool.validate(args);
    if (!verdict.valid) {
      return finish(name, args, {
        output: name + ": invalid arguments: " + verdict.errors.join("; "),
        isError: true,
      });
    }

    // 已取消：不再走拦截面/执行（取消后不产生副作用）；错误面与其他取消路径同形。
    if (signal !== undefined && signal.aborted) {
      return finish(name, args, { output: "aborted", isError: true });
    }

    // pre-execute（waterfall）：finalNext 默认 allow；listener 短路 deny/cancel → 不执行。
    const pre = await hooks.waterfall<ToolPreExecute, ToolPreDecision | undefined>(
      HOOK_PRE_EXECUTE,
      { name, args },
      () => ({ kind: "allow" }),
    );
    if (pre && pre.kind === "deny") {
      return finish(name, args, { output: pre.reason, isError: true });
    }
    if (pre && pre.kind === "cancel") {
      return finish(name, args, { output: "tool call cancelled: " + name, isError: true });
    }

    // 审批 gate（P3a，方案 §3.3）：execute 前询问（hooks 拦截之后——hook 已 deny 的
    // 调用不必劳烦用户）。同步快路径先判 ask（无 ask gate 连 await 都不插——默认模式
    // 逐位不变）；ask 模式 await 宿主决策：deny → error 分类、等待期间取消 → aborted
    // 错误面（与取消语义同形）。
    const gate = currentApprovalGate();
    if (gate !== undefined && gate.approvalMode === "ask") {
      const approval = await requestToolApproval(name, args, { id: callId, signal });
      if (approval === "deny") {
        return finish(name, args, {
          output: "user denied approval for tool: " + name,
          isError: true,
        });
      }
      if (approval === "aborted") {
        return finish(name, args, { output: "aborted", isError: true });
      }
    }

    // execute：异常收敛为 isError（既有契约，hooks 不改变工具自身错误面）；
    // 变异工具经 per-file mutation lock 串行（M3-b2）。
    let result: ToolResult;
    try {
      result = await executeLocked(tool, args, signal);
    } catch (e) {
      result = { output: String(e), isError: true };
    }

    // post-execute（waterfall）：finalNext 默认 accept；listener 可 replace/block 改写结果。
    const post = await hooks.waterfall<ToolPostExecute, ToolPostDecision | undefined>(
      HOOK_POST_EXECUTE,
      { name, args, result },
      () => ({ kind: "accept" }),
    );
    if (post && post.kind === "block") {
      return finish(name, args, { output: post.reason, isError: true });
    }
    if (post && post.kind === "replace") {
      return finish(name, args, post.result);
    }
    return finish(name, args, result);
  } catch (e) {
    // waterfall 监听器异常向分发方传播（hooks 裁决模式契约）→ 收敛为 isError。
    return finish(name, args, { output: String(e), isError: true });
  }
}
