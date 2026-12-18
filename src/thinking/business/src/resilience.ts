// LLM 韧性纯函数（业务层，M11；architecture.md §20.3「retry / 流恢复」「重放字节一致前缀」）。
// 错误分类 / 有界重试退避 / 上下文溢出探测：无引擎依赖、无副作用，便于单测与复用。
//
// 重试的前提（§20 硬不变量）：请求体必须**逐字节一致**才能命中 prompt-cache 前缀。
// 本模块只回答「该不该重试、隔多久重试」；请求体构造仍是确定性的 buildBody（不含
// 时间戳/尝试计数），重发同一 body 由 agent loop 负责。

/** LLM 错误三分类：可重试（瞬态）/ 上下文溢出（需上层恢复）/ 致命（不重试）。 */
export type ErrorClass = "retryable" | "overflow" | "fatal";

/** 有界重试策略（attempt 为 1-based 的重试序号）。 */
export interface RetryPolicy {
  /** 首次失败后最多重试次数（0 = 不重试）。 */
  maxRetries: number;
  /** 首次重试基准延迟（毫秒）。 */
  baseDelayMs: number;
  /** 单次延迟上限（毫秒）。 */
  maxDelayMs: number;
  /** 是否叠加抖动（避免重试风暴同步）。 */
  jitter: boolean;
}

/** 缺省策略：最多 5 次重试，指数退避 1s→30s 上限，带抖动。 */
export const DEFAULT_RETRY_POLICY: RetryPolicy = {
  maxRetries: 5,
  baseDelayMs: 1000,
  maxDelayMs: 30000,
  jitter: true,
};

// 上下文窗口溢出信号（厂商文案各异，一律归 overflow；恢复策略属上层）。
const OVERFLOW_PATTERNS: readonly RegExp[] = [
  /context[ _-]?(?:window|length)/i,
  /maximum context/i,
  /prompt is too long/i,
  /prompt[ _-]?too[ _-]?long/i,
  /context[ _-]?length[ _-]?exceeded/i,
  /token limit (?:exceeded|reached)/i,
  /too many tokens/i,
  /\bcontext\b[^.]{0,40}\b(?:exceed(?:ed|s)?|limit|too long|overflow)\b/i,
  /\b(?:exceed(?:ed|s)?|limit|too long|overflow)\b[^.]{0,40}\bcontext\b/i,
];

// 配额/计费/余额类信号：即使是 429 也属致命（重试不会恢复额度）。
const QUOTA_PATTERNS: readonly RegExp[] = [
  /insufficient[ _-]?(?:quota|credits?|balance|funds)/i,
  /\bquota\b/i,
  /\bbilling\b/i,
  /credit balance/i,
  /out of credits?/i,
  /\b(?:spending|spend|usage)[ _-]?limit\b/i,
  /payment required/i,
];

// 瞬态错误文案（网络/服务端过载/限流）。
const RETRYABLE_PATTERNS: readonly RegExp[] = [
  /\boverload(?:ed)?\b/i,
  /rate[ _-]?limit/i,
  /\btry again\b/i,
  /\btimeout\b/i,
  /\btimed out\b/i,
  /\bECONNRESET\b/i,
  /\bECONNREFUSED\b/i,
  /\bETIMEDOUT\b/i,
  /\bsocket\b/i,
  /connection (?:reset|closed|refused|aborted)/i,
  /\btemporar(?:y|ily)\b/i,
  /service unavailable/i,
  /internal server error/i,
  /bad gateway/i,
  /gateway timeout/i,
  /\bupstream error\b/i,
  // 流终止事件缺失（干净 EOF / 非 SSE 200 / 代理截断）：可重试（同请求体字节一致重放）。
  /stream ended (?:before|without) terminal/i,
];

// engine:llm Error 事件的结构化 errorType：网络/流截断可重试；协议解析错误致命。
// HTTP 错误优先按 status 分类；provider 错误（SSE error 帧）仍走文案 pattern。
const RETRYABLE_ERROR_TYPES: ReadonlySet<string> = new Set(["network", "stream"]);
const FATAL_ERROR_TYPES: ReadonlySet<string> = new Set(["protocol"]);

// 可重试 HTTP 状态：请求超时 / 冲突 / 限流 / 服务端过载（Anthropic 529 = overloaded）。
const RETRYABLE_STATUS: ReadonlySet<number> = new Set([408, 409, 429, 500, 502, 503, 529]);

// 明确的不可重试状态：鉴权失败 / 无效请求 / 不存在（400 的 overflow 文案已在前面捕获）。
const FATAL_STATUS: ReadonlySet<number> = new Set([400, 401, 403, 404]);

// engine:llm 的 HTTP 错误文案形如 "HTTP 503: {body}"；同时兼容 status/status_code 前缀。
const STATUS_IN_MESSAGE = /\b(?:HTTP|status(?:_code)?)\s*[:=]?\s*(\d{3})\b/i;

/** 从错误文案中提取 HTTP 状态码（无则 undefined）。 */
function statusFromMessage(message: string): number | undefined {
  const m = STATUS_IN_MESSAGE.exec(message);
  if (!m) return undefined;
  const code = Number(m[1]);
  return Number.isInteger(code) && code >= 100 && code <= 599 ? code : undefined;
}

/** engine:llm 错误事件附着在 JS Error 上的结构化字段（无则缺省）。 */
export interface LlmErrorMeta {
  errorType?: string;
  httpStatus?: number;
  retryAfterMs?: number;
  requestId?: string;
  /** 错误响应体原文（Engine Error 事件 errorBody）：http 响应体前 2KiB / provider SSE error 帧。 */
  errorBody?: string;
  /**
   * 流级重试边界（§20.3）：本次尝试失败前已向用户流出非空 delta。true 时默认策略
   * 不自动重试、不降级（由 agent loop 打标；hook 仍可显式 retry 覆盖）。
   */
  streamedOutput?: boolean;
  /**
   * 登录态失效（401 refresh 失败 / 重试后仍 401；agent 打标并 emit login expired）。
   * true 时降级链不切模型：凭证问题不是模型问题——静默换到带其它凭证的模型会让
   * 用户误以为仍在原模型上对话。
   */
  authExpired?: boolean;
}

/** 从任意抛出值提取结构化错误字段（非对象/缺字段 → 空对象；纯函数，不抛）。 */
export function errorMetaOf(e: unknown): LlmErrorMeta {
  if (e === null || typeof e !== "object") return {};
  const o = e as Record<string, unknown>;
  const meta: LlmErrorMeta = {};
  if (typeof o.errorType === "string") meta.errorType = o.errorType;
  if (typeof o.httpStatus === "number") meta.httpStatus = o.httpStatus;
  if (typeof o.retryAfterMs === "number") meta.retryAfterMs = o.retryAfterMs;
  if (typeof o.requestId === "string") meta.requestId = o.requestId;
  if (typeof o.errorBody === "string") meta.errorBody = o.errorBody;
  if (typeof o.streamedOutput === "boolean") meta.streamedOutput = o.streamedOutput;
  if (o.authExpired === true) meta.authExpired = true;
  return meta;
}

// ---- 流级重试边界（§20.3「retry / 流恢复」）：已提交输出后的错误不自动重放 ----

/**
 * 已提交输出后流失败的错误文案前缀（fatal 面 / 子 agent 错误面据此可辨识；测试断言锚点）。
 * 原错误文案保留在前缀之后，不覆盖具体原因。
 */
export const STREAMED_OUTPUT_NOT_RETRIED =
  "stream failed after partial output; not retried automatically";

/**
 * 流事件是否构成「已提交输出」：首个非空 text / thinking / toolcall delta，或 toolcall_start
 * （工具调用块一开，模型已选定调用；重放会换 id/改内容）。message_start / usage /
 * 空 delta 不算——尚无任何对用户可见的内容流出，重放无副作用。
 * 判据是**用户可见性**而非可回放性：thinking_delta 即使是 OpenAI reasoning summary 这类
 * 仅展示、不进可回放块的思考流，用户已经看到，同样算提交。
 */
export function isCommittedOutputEvent(ev: { type: string; text?: string }): boolean {
  switch (ev.type) {
    case "text_delta":
    case "thinking_delta":
    case "toolcall_delta":
      return typeof ev.text === "string" && ev.text !== "";
    case "toolcall_start":
      return true;
    default:
      return false;
  }
}

/**
 * 给已提交输出后的失败错误打标：对象错误就地补 streamedOutput=true（保留结构化字段与
 * stack），非对象抛出值先包成 Error；Error 的 message 以 STREAMED_OUTPUT_NOT_RETRIED 作
 * 前缀（原具体文案保留在后，空文案则仅前缀）。
 */
export function markStreamedOutput(e: unknown): Error & LlmErrorMeta {
  const err = (e !== null && typeof e === "object" ? e : new Error(String(e))) as Error & LlmErrorMeta;
  err.streamedOutput = true;
  if (err instanceof Error) {
    const original = typeof err.message === "string" ? err.message : "";
    err.message = original === "" ? STREAMED_OUTPUT_NOT_RETRIED : `${STREAMED_OUTPUT_NOT_RETRIED}: ${original}`;
  }
  return err;
}

// ---- provider 业务码分类（§20.3）：错误响应体中的结构化码优先于文案正则 ----

/**
 * provider 业务码 → 错误分类的数据表。只收**可核实的协议事实**（公开文档 / 既有实现判定过
 * 的场景）；表里没有的码一律忽略（不猜，回退状态/文案分类）。键为小写化后的字符串。
 * 来源：OpenAI API error codes（error.code）；Anthropic error types（error.type）；
 * Z.AI / BigModel 余额配额码（Pi SDK `NON_RETRYABLE_PROVIDER_LIMIT_ERROR_PATTERN` 以 1308 判
 * 不可重试）。语义不明确/偏「请求体字节超限」之类的码不入表（如 Anthropic 413 request_too_large：
 * 不映射为 overflow——compaction 不保证缩小请求体；落默认 fatal）。
 */
export const PROVIDER_CODE_CLASS: Readonly<Record<string, ErrorClass>> = {
  // OpenAI
  insufficient_quota: "fatal",
  context_length_exceeded: "overflow",
  rate_limit_exceeded: "retryable",
  server_error: "retryable",
  invalid_api_key: "fatal",
  account_deactivated: "fatal",
  // Anthropic
  overloaded_error: "retryable",
  rate_limit_error: "retryable",
  api_error: "retryable",
  authentication_error: "fatal",
  permission_error: "fatal",
  not_found_error: "fatal",
  // Z.AI / BigModel（数字码，字符串化后比较）
  "1308": "fatal",
};

/**
 * 从 Error 事件的 errorBody（JSON 文本）提取 provider 业务码候选（小写）。
 * 兼容形状：OpenAI `{error:{code,type}}`、Anthropic `{error:{type}}`、Z.AI `{code}`（可为数字）、
 * OpenAI Responses `response.failed` 的 `{response:{error:{code,type}}}`、`error.status`、
 * 顶层 `{code,errcode,error_code}`。解析失败/非对象 → []（纯函数，不抛）。
 */
export function extractProviderCodes(errorBody: string | undefined): string[] {
  if (errorBody === undefined || errorBody === "") return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(errorBody);
  } catch {
    return [];
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
  const asRecord = (v: unknown): Record<string, unknown> =>
    v !== null && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
  const root = parsed as Record<string, unknown>;
  const err = asRecord(root.error);
  // OpenAI Responses `response.failed` 整帧形状：{type, response:{error:{code,type}}}
  const respErr = asRecord(asRecord(root.response).error);
  const out: string[] = [];
  const push = (v: unknown): void => {
    if (typeof v === "string" && v !== "") out.push(v.toLowerCase());
    else if (typeof v === "number" && Number.isFinite(v)) out.push(String(v));
  };
  push(err.code);
  push(err.type);
  push(err.status);
  push(respErr.code);
  push(respErr.type);
  push(root.code);
  push(root.errcode);
  push(root.error_code);
  return out;
}

/** 业务码分类（表中首个命中的码生效；无命中 → undefined）。 */
function classifyProviderCodes(errorBody: string | undefined): ErrorClass | undefined {
  for (const code of extractProviderCodes(errorBody)) {
    // hasOwn：原型链键（constructor/__proto__ 等）不得命中表
    if (Object.hasOwn(PROVIDER_CODE_CLASS, code)) return PROVIDER_CODE_CLASS[code];
  }
  return undefined;
}

/**
 * 错误分类（结构化 errorType/status/业务码优先，缺失时回退文案 pattern 解析 "HTTP 503" 形态）。
 * 判定顺序：文案 overflow → 业务码 overflow → 业务码 fatal → 配额/计费文案 fatal →
 * 明确 fatal 状态 → 可重试状态 → errorType（network/stream 可重试、protocol 致命）→
 * 可重试文案 → 业务码 retryable → fatal。
 * errorBody 为 Error 事件的错误响应体原文（可选；缺省行为与旧版逐位一致）。
 */
export function classifyError(
  message: string,
  status?: number,
  errorType?: string,
  errorBody?: string,
): ErrorClass {
  const text = message ?? "";
  if (OVERFLOW_PATTERNS.some((re) => re.test(text))) return "overflow";
  const byCode = classifyProviderCodes(errorBody);
  if (byCode === "overflow") return "overflow";
  if (byCode === "fatal") return "fatal";
  if (QUOTA_PATTERNS.some((re) => re.test(text))) return "fatal";
  const code = status ?? statusFromMessage(text);
  if (code !== undefined && FATAL_STATUS.has(code)) return "fatal";
  if (code !== undefined && RETRYABLE_STATUS.has(code)) return "retryable";
  if (errorType !== undefined) {
    if (RETRYABLE_ERROR_TYPES.has(errorType)) return "retryable";
    if (FATAL_ERROR_TYPES.has(errorType)) return "fatal";
  }
  if (RETRYABLE_PATTERNS.some((re) => re.test(text))) return "retryable";
  if (byCode === "retryable") return "retryable";
  return "fatal";
}

/**
 * 重试延迟：指数退避 baseDelayMs * 2^(attempt-1)，上限 maxDelayMs；jitter 时取
 * 50%–100% 的抖动区间（下界不低于 retryAfter 请求值，仍受 maxDelayMs 约束）。
 * attempt 为 1-based 重试序号（首次重试用 1 → baseDelayMs）。
 */
export function retryDelayMs(attempt: number, policy: RetryPolicy, retryAfterMs?: number): number {
  const n = Number.isFinite(attempt) ? Math.max(1, Math.floor(attempt)) : 1;
  const exponential = policy.baseDelayMs * 2 ** (n - 1);
  const capped = Math.min(policy.maxDelayMs, exponential);
  // 全抖动偏保守：只向下抖动（0.5x–1.0x），保证不超过上限。
  let delay = policy.jitter ? capped * (0.5 + Math.random() * 0.5) : capped;
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    // 服务端 Retry-After 作为下界；超过 maxDelayMs 的极端值按上限截断（cap 仍有意义）。
    delay = Math.max(delay, Math.min(retryAfterMs, policy.maxDelayMs));
  }
  return Math.max(0, Math.round(delay));
}

/**
 * 上下文溢出探测：错误文案命中 overflow，或（静默溢出）本次请求用量已越过上下文窗口。
 * usage 取本次请求的 input + cacheRead（cacheWrite 属本请求新写入，不计入已占前缀）。
 */
export function isContextOverflow(
  message: string,
  usage?: { input: number; cacheRead: number },
  contextWindow?: number,
  errorBody?: string,
): boolean {
  if (classifyError(message, undefined, undefined, errorBody) === "overflow") return true;
  if (usage !== undefined && contextWindow !== undefined && contextWindow > 0) {
    return usage.input + usage.cacheRead > contextWindow;
  }
  return false;
}
