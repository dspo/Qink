/**
 * 进程级操作（docs/piano-protocol.md §4）：`/process` 路由上的请求/应答，
 * 应答形状 `{ op, id, ok: true, ...result }`；抛错 → `{ ok:false, error }`。
 *
 * 依赖全部经 Deps 注入（durable Harness、pi-ai Models/凭据、登录注册表、
 * selfcheck 实现、推送回调），本模块不做 stdio——单元测试直接驱动。
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { AuthType, CredentialStore, ModelThinkingLevel, Models } from "@earendil-works/pi-ai";
import type { ConversationId, Harness, Report } from "@earendil-works/pi-durable";
import { errorMessage, errorName, isRecord } from "./util";
import { LoginRegistry } from "./login";
import { CHILD_SESSION_READ_ONLY, conversationSummary, ConversationKeyIndex, readKey, writeKey, writeTitle } from "./meta";
import { conversationGraph } from "./graph";
import { fetchGoUsage, type GoUsageOptions } from "./usage-go";
import type { CatalogReport, UserDefaults } from "../pi-settings";
import type { EconomizerAdmin } from "../harness";

/** 进程面依赖（openPianoServer 装配，测试可注入替身）。 */
export interface ProcessDeps {
  readonly harness: Harness;
  readonly models: Models;
  readonly credentials: CredentialStore;
  readonly login: LoginRegistry;
  /** 宿主会话键 → 会话 id 索引（create/attach-by-key 用）。 */
  readonly keys: ConversationKeyIndex;
  /** 用户默认（pi settings）；conversations.create 未显式给 model/thinkingLevel 时应用。 */
  readonly userDefaults: UserDefaults;
  /** 目录实况诊断（models.list 的 report 字段，契约 §4）。 */
  readonly catalogReport: CatalogReport;
  /** selfcheck op 的实现（进程级自检，不依赖已开的 harness）。 */
  readonly selfcheck: () => Promise<Record<string, unknown>>;
  /** economizer 管理面（状态/restore/forget）；缺省时不暴露 economizer.* op。 */
  readonly economizer?: EconomizerAdmin;
  /** usage.go 的注入项（faux fetch / origin 覆盖，测试用；缺省真实 fetch + env origin）。 */
  readonly goUsage?: GoUsageOptions;
  /** 进程级事件推送（login.*、report）。 */
  readonly push: (event: object) => void;
  readonly log: (line: string) => void;
}

/** 一次 /process 请求的解析结果。 */
export interface ProcessRequest {
  readonly op: string;
  readonly id: unknown;
  readonly body: Record<string, unknown>;
}

/** 请求对象解析：合法 JSON + `op` 字符串才成请求。 */
export function parseProcessRequest(payload: string): ProcessRequest | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(payload);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed) || typeof parsed.op !== "string") return undefined;
  const { op, ...rest } = parsed;
  const { id } = rest as { id?: unknown };
  return { op, id, body: rest };
}

/** pi-durable 版本（hello / selfcheck 应答的 pianoDurableVersion）。 */
export const PI_DURABLE_VERSION = "1.12.0";

/** 未知 op 的错误名（契约 §3：宿主按名字分支）。 */
export const UNKNOWN_OP = "UnknownOp";

/** 处理一个 /process 请求，返回应答行（hello 返回 undefined——SDK 代答）。 */
export async function handleProcessRequest(deps: ProcessDeps, payload: string): Promise<string | undefined> {
  const request = parseProcessRequest(payload);
  if (request === undefined) {
    return JSON.stringify({ op: null, ok: false, error: { name: "Error", message: "不是合法的 /process 请求（缺 op 字段或非 JSON）" } });
  }
  const { op, id } = request;
  try {
    const result = await dispatchProcessOp(deps, request);
    if (result === undefined) return undefined; // hello：SDK 代答
    return JSON.stringify({ op, ...(id !== undefined ? { id } : {}), ok: true, ...result });
  } catch (error) {
    deps.log(`/process ${op} 失败：${errorMessage(error)}`);
    return JSON.stringify({
      op,
      ...(id !== undefined ? { id } : {}),
      ok: false,
      error: { name: errorName(error), message: errorMessage(error) },
    });
  }
}

async function dispatchProcessOp(deps: ProcessDeps, request: ProcessRequest): Promise<Record<string, unknown> | undefined> {
  const { body } = request;
  switch (request.op) {
    case "hello":
      return undefined; // sidecar-sdk 编排，应用不复答
    case "conversations.list":
      return { conversations: await conversationsList(deps, body) };
    case "conversations.create":
      return { conversation: await conversationsCreate(deps, body) };
    case "conversations.setTitle":
      return await conversationsSetTitle(deps, body);
    case "conversations.graph": {
      const conversationId = requireId(body.conversationId, "conversationId");
      return { ...(await conversationGraph(deps.harness, conversationId)) };
    }
    case "models.list":
      return { providers: await modelsList(deps), report: deps.catalogReport };
    case "login.providers":
      return { providers: await loginProviderCatalog(deps) };
    case "login.start":
      return loginStart(deps, body);
    case "login.answer":
      return loginAnswer(deps, body);
    case "login.cancel":
      return loginCancel(deps, body);
    case "login.logout":
      return await loginLogout(deps, body);
    case "usage":
      return { ...(await deps.harness.usage(BACKGROUND_CONTEXT)) };
    case "usage.go":
      return { ...(await fetchGoUsage(deps.credentials, deps.goUsage)) };
    case "selfcheck":
      return { piDurableVersion: PI_DURABLE_VERSION, ...(await deps.selfcheck()) };
    case "economizer.status":
      return { ...(await economizerStatus(deps, body)) };
    case "economizer.restoreTool":
      return { ...(await economizerRestoreTool(deps, body)) };
    case "economizer.forgetFact":
      return { ...(await economizerForgetFact(deps, body)) };
    default: {
      const error = new Error(`未知 op：${request.op}`);
      error.name = UNKNOWN_OP;
      throw error;
    }
  }
}

// ── economizer 管理面 ────────────────────────────────────────────────────────

function requireEconomizer(deps: ProcessDeps): EconomizerAdmin {
  if (deps.economizer === undefined) throw new Error("economizer 管理面未配置");
  return deps.economizer;
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string" || value === "") throw new Error(`${key} 必须是非空字符串`);
  return value;
}

async function economizerStatus(deps: ProcessDeps, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const cwd = requireString(body, "cwd");
  const state = await requireEconomizer(deps).status(cwd, BACKGROUND_CONTEXT);
  return { ...state };
}

async function economizerRestoreTool(deps: ProcessDeps, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const cwd = requireString(body, "cwd");
  const tool = requireString(body, "tool");
  const restored = await requireEconomizer(deps).restoreTool(cwd, tool, BACKGROUND_CONTEXT);
  return { restored };
}

async function economizerForgetFact(deps: ProcessDeps, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const cwd = requireString(body, "cwd");
  const factId = requireString(body, "factId");
  const forgotten = await requireEconomizer(deps).forgetFact(cwd, factId, BACKGROUND_CONTEXT);
  return { forgotten };
}

// ── 会话面 ────────────────────────────────────────────────────────────────────

/**
 * 全量会话列表：按 newestEntryId 降序（契约 §4）。子会话（ConversationRecord.owner
 * 在场，subagent 派生）缺省排除，`{ includeChildren: true }` 才包含。
 */
async function conversationsList(deps: ProcessDeps, body: Record<string, unknown>): Promise<unknown[]> {
  const includeChildren = body.includeChildren === true;
  return deps.harness.commit(async (tx) => {
    const page = await tx.scanConversations({ order: "ascending" }, 10_000, undefined);
    const summaries = [];
    for (const record of page.items) {
      if (record.owner !== undefined && !includeChildren) continue;
      summaries.push(await conversationSummary(tx, record));
    }
    summaries.sort((a, b) => (b.newestEntryId ?? -1) - (a.newestEntryId ?? -1));
    return summaries;
  }, BACKGROUND_CONTEXT);
}

/**
 * 新建会话：cwd / title / model / key 进创建提交（title、key 写 piano.meta）。
 * 未显式给 model/thinkingLevel 时应用用户默认（pi settings，契约 §5）——
 * 默认模型已对照目录解析过（不存在的不在 userDefaults 里）。
 */
async function conversationsCreate(deps: ProcessDeps, body: Record<string, unknown>): Promise<unknown> {
  const cwd = typeof body.cwd === "string" ? body.cwd : undefined;
  const title = typeof body.title === "string" && body.title !== "" ? body.title : undefined;
  const model = (isRecord(body.model) ? body.model : undefined) ?? deps.userDefaults.model;
  const thinkingLevel = deps.userDefaults.thinkingLevel;
  const key = typeof body.key === "string" && body.key !== "" ? body.key : undefined;
  if (key !== undefined) {
    await deps.keys.ensureBuilt();
    if (deps.keys.has(key)) throw namedError("Conflict", `会话键已存在：${key}`);
  }
  const conversation = await deps.harness.createConversation(
    {
      ownership: { kind: "ownerless" },
      agent: {
        ...(model !== undefined ? { model: model as { provider: string; modelId: string } } : {}),
        // thinkingLevel 档位合法性已由 pi-settings 的解析收口，这里只是 JSON 边界的类型过桥
        ...(thinkingLevel !== undefined ? { thinkingLevel: thinkingLevel as ModelThinkingLevel } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      },
      ...(title !== undefined || key !== undefined
        ? {
            init: async (tx, conversationId: ConversationId) => {
              if (key !== undefined) await writeKey(tx, conversationId, key);
              if (title !== undefined) await writeTitle(tx, conversationId, title);
            },
          }
        : {}),
    },
    BACKGROUND_CONTEXT,
  );
  if (key !== undefined) deps.keys.register(key, conversation.id);
  return deps.harness.commit((tx) => conversationSummary(tx, conversation), BACKGROUND_CONTEXT);
}

/** 带线上错误名的构造（Conflict / NotFound 等宿主分支名）。 */
export function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

/** 读取 piano.meta.key（attach 应答与频道层共用）。 */
export { readKey };

/** 改会话标题（写 piano.meta；进程级版本按 conversationId 寻址；子会话 Forbidden）。 */
async function conversationsSetTitle(deps: ProcessDeps, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const conversationId = requireId(body.conversationId, "conversationId");
  const title = typeof body.title === "string" ? body.title : undefined;
  if (title === undefined) throw new Error("title 必须是字符串");
  await deps.harness.commit(async (tx) => {
    const record = await tx.conversation(conversationId);
    if (record === undefined) throw namedError("NotFound", `conversation not found: ${conversationId}`);
    if (record.owner !== undefined) throw namedError("Forbidden", CHILD_SESSION_READ_ONLY);
    await writeTitle(tx, conversationId, title);
  }, BACKGROUND_CONTEXT);
  return {};
}

// ── 模型面 ────────────────────────────────────────────────────────────────────

/** 契约 §4 的 ProviderSummary：providers × auth 方法 × 当前凭据 × 模型清单。 */
async function modelsList(deps: ProcessDeps): Promise<unknown[]> {
  const stored = new Map<string, "api_key" | "oauth">();
  for (const info of await deps.credentials.list()) stored.set(info.providerId, info.type);
  return deps.models.getProviders().map((provider) => ({
    id: provider.id,
    name: provider.name,
    auth: [
      ...(provider.auth.apiKey !== undefined ? ["api_key"] : []),
      ...(provider.auth.oauth !== undefined ? ["oauth"] : []),
    ],
    ...(stored.has(provider.id) ? { credential: { type: stored.get(provider.id) } } : {}),
    models: deps.models.getModels(provider.id).map((model) => ({
      id: model.id,
      // 类型随线上走（chat 为缺省）：getModels 是 chat 视图，但宿主按它过滤不依赖这一实现细节
      type: model.type ?? "chat",
      name: model.name,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      reasoning: model.reasoning,
      input: [...model.input],
      cost: { ...model.cost },
    })),
  }));
}

/**
 * 可登录 provider 清单（契约 §4 login.providers）：登录入口的 provider 面。
 * 与模型目录（models.list：只收可用的模型）不同——未登录的内置 provider
 * （如 opencode-go）不在目录里，但也必须有登录入口，否则登录卡只能列目录
 * 里已经存在的 provider（先有凭据才能登录，鸡生蛋）。
 * 来源 = 目录已注册的 provider（models.json 自建 + 有凭据/env 的内置）
 *      ∪ pi-ai 内置目录里的其余 provider。
 */
async function loginProviderCatalog(deps: ProcessDeps): Promise<unknown[]> {
  const stored = new Map<string, "api_key" | "oauth">();
  for (const info of await deps.credentials.list()) stored.set(info.providerId, info.type);
  const out: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  const add = (id: string, name: string, apiKey: boolean, oauth: boolean): void => {
    if (id === "" || seen.has(id) || (!apiKey && !oauth)) return;
    seen.add(id);
    const credential = stored.get(id);
    out.push({
      id,
      name,
      auth: [...(apiKey ? ["api_key"] : []), ...(oauth ? ["oauth"] : [])],
      ...(credential !== undefined ? { credential: { type: credential } } : {}),
    });
  };
  for (const provider of deps.models.getProviders()) {
    add(provider.id, provider.name, provider.auth.apiKey !== undefined, provider.auth.oauth !== undefined);
  }
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  for (const builtin of builtinProviders()) {
    add(builtin.id, builtin.name, builtin.auth.apiKey !== undefined, builtin.auth.oauth !== undefined);
  }
  return out;
}

function loginStart(deps: ProcessDeps, body: Record<string, unknown>): Record<string, unknown> {
  const provider = body.provider;
  const method = body.method;
  if (typeof provider !== "string" || provider === "") throw new Error("provider 必须是非空字符串");
  if (method !== "oauth" && method !== "api_key") throw new Error(`method 必须是 "oauth" | "api_key"，收到：${String(method)}`);
  const loginId = deps.login.start(deps.models, provider, method satisfies AuthType, (event) => deps.push(event));
  return { loginId };
}

function loginAnswer(deps: ProcessDeps, body: Record<string, unknown>): Record<string, unknown> {
  const loginId = body.loginId;
  const promptId = body.promptId;
  const value = body.value;
  if (typeof loginId !== "string" || typeof promptId !== "string" || typeof value !== "string") {
    throw new Error("loginId / promptId / value 都必须是字符串");
  }
  if (!deps.login.answer(loginId, promptId, value)) throw new Error(`未在等待的登录应答：${loginId}/${promptId}`);
  return {};
}

function loginCancel(deps: ProcessDeps, body: Record<string, unknown>): Record<string, unknown> {
  const loginId = body.loginId;
  if (typeof loginId !== "string") throw new Error("loginId 必须是字符串");
  if (!deps.login.cancel(loginId)) throw new Error(`未知的 loginId：${loginId}`);
  return {};
}

async function loginLogout(deps: ProcessDeps, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const provider = body.provider;
  if (typeof provider !== "string" || provider === "") throw new Error("provider 必须是非空字符串");
  await deps.models.logout(provider);
  return {};
}

// ── 小工具 ────────────────────────────────────────────────────────────────────

/** 请求里的 durable 数值 id（branded Id 线上就是数字）。 */
export function requireId(value: unknown, field: string): ConversationId {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`${field} 必须是会话/条目数值 id`);
  }
  return value as ConversationId;
}

/** 可选 id（entries 的 minEntryId / maxEntryId 等）。 */
export function optionalId(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? (value as number) : undefined;
}

/** report 事件（HarnessOptions.onReport 原样）推给宿主。 */
export function reportEvent(push: (event: object) => void, report: Report): void {
  push({ event: "report", report });
}
