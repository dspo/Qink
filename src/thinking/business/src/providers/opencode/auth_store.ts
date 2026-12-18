// OpenCode 凭证存储（业务层）：cfg.opencodeAuthPath 指向的 auth.json（与 opencode 生态互通）。
//
// 格式：顶层 map providerId → 条目。三种共存（未知字段一律原样保留）：
//   {"type":"oauth","access","refresh","expires"(ms),"accountId"?,"email"?,"orgId"?,"orgName"?,"server"?}
//   {"type":"api","key"}
//   {"type":"wellknown", ...}（不识别类型不改动）
//
// 读取优先级：cfg.opencodeAuthContent（非空 → 解析整份 JSON 文本，替代文件；宿主从
// env OPENCODE_AUTH_CONTENT 注入）> auth.json 文件 > cfg.opencodeApiKey 兜底（该
// provider 无条目时返回它；适用于 opencode-go 与 opencode/Zen；宿主从 env
// OPENCODE_API_KEY 注入）。
//
// 写路径：read-modify-write —— 只整体替换目标 provider 键（保留该条目内的未知字段），
// 其余 provider 键与字段原样保留；文件不存在则创建。engine:granted.write 在宿主授予
// rw 路径上为原子替换 + 0600；解析失败/为空按空对象处理（不崩溃）。若读取走
// opencodeAuthContent（只读视图），写操作仍写 auth 文件并同步更新内存镜像（路径为空
// 则仅更新内存镜像）。
// 安全：key/token 材料绝不出现在日志/事件/模型清单；本模块只提供 getCredential 给请求层。
import { read, write } from "engine:granted";
import { now } from "engine:runtime";
import type { AbortSignal } from "engine:runtime";
import { refreshToken } from "./console.js";

export interface OAuthCredential {
  type: "oauth";
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
  email?: string;
  orgId?: string;
  orgName?: string;
  server?: string;
  [key: string]: unknown;
}

export interface ApiCredential {
  type: "api";
  key: string;
  [key: string]: unknown;
}

export type AuthEntry = OAuthCredential | ApiCredential | Record<string, unknown>;
export type AuthStore = Record<string, unknown>;

export interface OAuthCredentialInput {
  access: string;
  refresh: string;
  expires: number;
  accountId?: string;
  email?: string;
  orgId?: string;
  orgName?: string;
  server?: string;
}

/** 登录表单/注册表用摘要（绝不含 key/token 值）。 */
export interface AuthSummary {
  authed: boolean;
  type?: string;
  email?: string;
  orgName?: string;
}

/** OAuth 距过期不足 5 分钟即刷新（与生态约定一致）。 */
export const REFRESH_MARGIN_MS = 5 * 60 * 1000;

const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);
// opencodeApiKey env 兜底只适用于 Thinking 源独占的两个 provider。
const API_KEY_FALLBACK_PROVIDERS: ReadonlySet<string> = new Set(["opencode-go", "opencode"]);

// 内存缓存：路径 → 已解析存储（写后同步更新，读路径一致）。
const storeCache = new Map<string, AuthStore>();
// 刷新去重：同 provider 并发 ensureFresh 共享一个在途 Promise（防 refresh_token 轮换竞态）。
const refreshInFlight = new Map<string, Promise<string | null>>();
// opencodeAuthContent 内存镜像：raw 文本变化即重解析；写操作同步更新镜像。
let contentMirror: { raw: string; store: AuthStore } | null = null;

function cfg(): Record<string, string | undefined> {
  return (globalThis as { __config?: Record<string, string | undefined> }).__config ?? {};
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 当前凭证文件路径（cfg.opencodeAuthPath；空 = 无凭证文件，但 authContent 仍可生效）。 */
export function authStorePath(): string {
  const raw = cfg().opencodeAuthPath;
  return typeof raw === "string" ? raw.trim() : "";
}

function authContentRaw(): string {
  const raw = cfg().opencodeAuthContent;
  return typeof raw === "string" ? raw : "";
}

function parseStoreText(text: string): AuthStore {
  let content = text;
  if (content.startsWith("\uFEFF")) content = content.slice(1);
  const trimmed = content.trim();
  if (trimmed === "") return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return isRecord(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// opencodeAuthContent 启动/变更解析（内存镜像写后原地更新，raw 未变不重解析）。
function currentContentStore(): AuthStore | null {
  const raw = authContentRaw();
  if (raw.trim() === "") return null;
  if (contentMirror === null || contentMirror.raw !== raw) {
    contentMirror = { raw, store: parseStoreText(raw) };
  }
  return contentMirror.store;
}

// 从磁盘读取（绕过缓存；原生写入用，保证 read-modify-write 保留外部最新内容）。
function readStoreFresh(path: string): AuthStore {
  try {
    return parseStoreText(read(path));
  } catch {
    return {};
  }
}

// 读路径：内存缓存优先；坏文件/缺失按空对象。
function readStore(path: string): AuthStore {
  if (path === "") return {};
  const cached = storeCache.get(path);
  if (cached !== undefined) return cached;
  const loaded = readStoreFresh(path);
  storeCache.set(path, loaded);
  return loaded;
}

function activeStore(): AuthStore {
  const content = currentContentStore();
  if (content !== null) return content;
  return readStore(authStorePath());
}

function apiKeyFallback(providerId: string): string | null {
  if (!API_KEY_FALLBACK_PROVIDERS.has(providerId)) return null;
  const raw = cfg().opencodeApiKey;
  if (typeof raw !== "string") return null;
  const key = raw.trim();
  return key !== "" ? key : null;
}

/** 清空内存缓存（测试/宿主重置用；正常路径无需调用）。 */
export function resetAuthStoreCache(): void {
  storeCache.clear();
  refreshInFlight.clear();
  contentMirror = null;
}

/** 读取原始凭证条目副本（未知字段保留；不存在时对 opencode-go/opencode 回落 env API key）。 */
export function readCredentialEntry(providerId: string): AuthEntry | null {
  if (providerId === "" || UNSAFE_KEYS.has(providerId)) return null;
  const store = activeStore();
  const entry = store[providerId];
  if (isRecord(entry)) return { ...entry } as AuthEntry;
  const fallback = apiKeyFallback(providerId);
  if (fallback !== null) return { type: "api", key: fallback };
  return null;
}

/** 取可用的 key/token 字符串（oauth→access；api→key；其它/缺失 → null）。 */
export function getCredential(providerId: string): string | null {
  if (providerId === "" || UNSAFE_KEYS.has(providerId)) return null;
  const entry = readCredentialEntry(providerId);
  if (entry === null) return null;
  if (entry.type === "oauth") {
    const access = entry.access;
    return typeof access === "string" && access !== "" ? access : null;
  }
  if (entry.type === "api") {
    const key = entry.key;
    return typeof key === "string" && key !== "" ? key : null;
  }
  return null;
}

/** 是否有可用凭证（oauth 有 access 或 refresh；api 有 key；env API key 兜底算有）。 */
export function hasCredential(providerId: string): boolean {
  return getAuthSummary(providerId).authed;
}

/** 凭证摘要（登录表单 providers 与模型 hasKey 用；不含任何密钥材料）。 */
export function getAuthSummary(providerId: string): AuthSummary {
  const entry = readCredentialEntry(providerId);
  if (entry === null) return { authed: false };
  const type = typeof entry.type === "string" ? entry.type : undefined;
  if (entry.type === "oauth") {
    const access = typeof entry.access === "string" ? entry.access : "";
    const refresh = typeof entry.refresh === "string" ? entry.refresh : "";
    const summary: AuthSummary = { authed: access !== "" || refresh !== "" };
    if (type !== undefined) summary.type = type;
    if (typeof entry.email === "string" && entry.email !== "") summary.email = entry.email;
    if (typeof entry.orgName === "string" && entry.orgName !== "") summary.orgName = entry.orgName;
    return summary;
  }
  if (entry.type === "api") {
    const key = typeof entry.key === "string" ? entry.key : "";
    const summary: AuthSummary = { authed: key !== "" };
    if (type !== undefined) summary.type = type;
    return summary;
  }
  return type !== undefined ? { authed: false, type } : { authed: false };
}

/** 原样写入整个存储（仅测试/迁移；生产走 read-modify-write 的 updateCredential）。 */
export function writeAuthStore(store: AuthStore): void {
  const content = currentContentStore();
  if (content !== null && contentMirror !== null) {
    contentMirror.store = store;
  }
  const path = authStorePath();
  if (path === "") return;
  write(path, JSON.stringify(store, null, 2) + "\n");
  storeCache.set(path, store);
}

function definedFields(patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) out[key] = value;
  }
  return out;
}

/**
 * read-modify-write 更新单个 provider 条目：合并 patch（保留该条目已有未知字段与
 * 其它 provider 键）；文件缺失则创建。文件路径为空且无 authContent → no-op；
 * 使用 authContent（只读视图）时写 auth 文件并同步更新内存镜像（路径为空仅内存）。
 */
export function updateCredential(providerId: string, patch: Record<string, unknown>): void {
  if (providerId === "" || UNSAFE_KEYS.has(providerId)) return;
  const content = currentContentStore();
  const path = authStorePath();
  let base: AuthStore;
  let contentMode = false;
  if (content !== null) {
    // 只读视图覆盖文件读取；写回仍以 auth 文件为盘上真源做 RMW（保留文件其它键），
    // content 视图条目优先，随后同步更新内存镜像。
    const fileBase = path !== "" ? readStoreFresh(path) : {};
    base = { ...fileBase, ...content };
    contentMode = true;
  } else {
    if (path === "") return;
    base = readStoreFresh(path);
  }
  const existing = isRecord(base[providerId]) ? base[providerId] : {};
  const next = { ...existing, ...definedFields(patch) };
  // 写回前清掉值为 undefined 的键（JSON 会省略；保持内存对象一致）
  for (const key of Object.keys(next)) {
    if (next[key] === undefined) delete next[key];
  }
  base[providerId] = next;
  if (contentMode && contentMirror !== null) {
    contentMirror.store = base; // 只读视图内存镜像随写更新
  }
  if (path !== "") {
    write(path, JSON.stringify(base, null, 2) + "\n");
    storeCache.set(path, base);
  }
}

/** 保存 oauth 凭证（登录成功 / 刷新后写回；保留未知字段）。 */
export function saveOAuthCredential(providerId: string, oauth: OAuthCredentialInput): void {
  const patch: Record<string, unknown> = {
    type: "oauth",
    access: oauth.access,
    refresh: oauth.refresh,
    expires: oauth.expires,
  };
  if (oauth.accountId !== undefined && oauth.accountId !== "") patch.accountId = oauth.accountId;
  if (oauth.email !== undefined && oauth.email !== "") patch.email = oauth.email;
  if (oauth.orgId !== undefined && oauth.orgId !== "") patch.orgId = oauth.orgId;
  if (oauth.orgName !== undefined && oauth.orgName !== "") patch.orgName = oauth.orgName;
  if (oauth.server !== undefined && oauth.server !== "") patch.server = oauth.server;
  updateCredential(providerId, patch);
}

/** 保存 api key 凭证（保留未知字段）。 */
export function saveApiCredential(providerId: string, key: string): void {
  updateCredential(providerId, { type: "api", key });
}

function needsRefresh(expires: unknown): boolean {
  if (typeof expires !== "number" || !Number.isFinite(expires)) return true;
  return expires - now() < REFRESH_MARGIN_MS;
}

export interface EnsureFreshOptions {
  signal?: AbortSignal;
  /** true = 跳过「距过期 < 5min」余量判断，直接 refresh（401 强制刷新重试用）。 */
  force?: boolean;
}

/**
 * 确保 provider 凭证新鲜：oauth 且距过期 < 5min（或 force）→ refresh → 写回 +
 * 更新内存缓存。返回当前可用 key/token；无凭证 → null；刷新失败 → reject（调用方
 * 可降级用旧 token）。并发调用共享同一在途刷新（refresh_token 轮换场景不双花/不竞态）。
 */
export function ensureFresh(
  providerId: string,
  opts: EnsureFreshOptions = {},
): Promise<string | null> {
  if (providerId === "" || UNSAFE_KEYS.has(providerId)) return Promise.resolve(null);
  const path = authStorePath();
  if (path === "" && currentContentStore() === null) return Promise.resolve(null);
  const inflightKey = path + "|" + providerId;
  const existing = refreshInFlight.get(inflightKey);
  if (existing !== undefined) {
    if (opts.force !== true) return existing;
    // 强制刷新不共享可能未真正刷新的普通在途任务：等其落定后再强制一次。
    return existing.then(
      () => ensureFresh(providerId, opts),
      () => ensureFresh(providerId, opts),
    );
  }
  let tracked: Promise<string | null>;
  const task = (async (): Promise<string | null> => {
    const entry = readCredentialEntry(providerId);
    if (entry === null) return null;
    if (entry.type !== "oauth") return getCredential(providerId);
    const access = typeof entry.access === "string" ? entry.access : "";
    const refresh = typeof entry.refresh === "string" ? entry.refresh : "";
    if (opts.force !== true && !needsRefresh(entry.expires) && access !== "") return access;
    if (refresh === "") return access !== "" ? access : null;
    const server = typeof entry.server === "string" && entry.server !== "" ? entry.server : undefined;
    const grant = await refreshToken(refresh, {
      ...(server !== undefined ? { baseUrl: server } : {}),
      ...(opts.signal !== undefined ? { signal: opts.signal } : {}),
    });
    const expires = now() + grant.expiresIn * 1000;
    updateCredential(providerId, {
      access: grant.accessToken,
      refresh: grant.refreshToken,
      expires,
    });
    return grant.accessToken;
  })();
  tracked = task.finally(() => {
    if (refreshInFlight.get(inflightKey) === tracked) refreshInFlight.delete(inflightKey);
  });
  refreshInFlight.set(inflightKey, tracked);
  return tracked;
}