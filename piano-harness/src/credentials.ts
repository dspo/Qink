/**
 * 共享凭据存储 + models.json 装载：Piano 的模型接入面。
 *
 * - `FileCredentialStore`：pi-ai `CredentialStore` 的持久实现，落盘
 *   `<agentDir>/auth.json`（`Record<providerId, Credential>`），与 pi CLI、
 *   `zu` sidecar 共用同一份文件，格式与**锁协议**都保持兼容。写入只有
 *   `modify` 一条通道，实现为「proper-lockfile（pi 同款同版本）锁内的
 *   读-改-写 + 临时文件原子替换」：锁是 `<file>.lock` **目录**，锁在
 *   realpath(auth.json) 上（symlink 别名共用一把锁），stale 阈值 30s
 *   自动接管陈锁；auth.json 是符号链接时原子写落到真实文件，不替换链接。
 * - `loadModelsConfig(dir)`：解析 `<dir>/models.json` 为 createModels 可用
 *   的 provider 清单。schema 只取 Piano 消费的子集（chat/classifier 模型 +
 *   provider 级 apiKey/baseUrl/api/headers），文件缺失不算错误；JSON 坏、结构
 *   坏、不认识的形态一律**报告**（warnings/error），绝不在 open 路径上抛。
 *   apiKey 支持 字面量/"$ENV"/"!command" 三种形态（插值与命令执行收口在
 *   config-value，resolve 只发生在 apply 阶段）；image 条目与
 *   imageModelOverrides 仍记为不支持（出图本期不做）；classifier 条目按最小
 *   范围装载——自建 provider 进目录 + 诊断报告（不进 chat 视图、不进
 *   ModelPicker），内置 provider 的 classifier 条目替换/追加仍不支持。
 * - `applyModelsConfig(models, config)`：把 provider 注册进 Models 集合。
 *   自建 provider（models + api/baseUrl）按三种标准 wire api（openai-completions
 *   / openai-responses / anthropic-messages，懒加载实现）注册；provider id 命中
 *   pi 内置目录（providers/all）时走**内置合并**路径：chat 的 modelOverrides
 *   逐字段并入内置模型条目（命中内置 classifier 条目同样合并，只换 classifier
 *   有的字段），models 条目按 (type,id) 替换或追加（pi CLI 的
 *   provider-composer 行为）；auth 优先级 = auth.json 存储凭据（api_key 的
 *   key；oauth 的 access 当 bearer）→ models.json 的 apiKey（$ENV 插值 /
 *   "!command" 执行，见 resolveConfiguredApiKey）→ 内置 provider 自己的解析
 *   （环境变量等）。
 *
 * 行为参照（MIT，读源码只取格式与语义，不拷代码）：pi coding-agent 的
 * core/auth-storage.ts（auth.json 形状、0600 权限、BOM 处理）与
 * core/model-config.ts（models.json schema、坏文件报告不抛）。
 */

import { mkdir, open, readFile, realpath, rename, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import lockfile from "proper-lockfile";
import {
  type Api,
  type AuthOperationOptions,
  type ClassifierApi,
  type ClassifierModel,
  type Credential,
  type CredentialInfo,
  type CredentialStore,
  type Model,
  type Models,
  type MutableModels,
  type ProviderClassifier,
  type ProviderStreams,
  createProvider,
  isModelType,
  lazyApi,
} from "@earendil-works/pi-ai";
import { resolveConfigValueOrThrow } from "./config-value";

// ── auth.json 凭据存储 ────────────────────────────────────────────────────────

/** auth.json 数据形状：providerId → 单条凭据（api_key | oauth）。 */
type AuthFileData = Record<string, Credential>;

/**
 * 锁参数（与 pi CLI 的 FileAuthStorageBackend 同口径）：proper-lockfile 的
 * stale 判定（mtime 超过阈值即视为陈锁接管）+ 有界重试。pi 的同步路径是
 * 10 次 × 20ms 硬重试、异步路径是 30s 截止的指数退避——这里统一用
 * proper-lockfile 的 retries（指数退避 + 随机化，总量约数秒），stale 用
 * pi 同款 30s。proper-lockfile 的锁是 `<file>.lock` **目录**，与 pi CLI、
 * `zu` sidecar 互相排斥，互不误删。
 */
const LOCK_STALE_MS = 30_000;
const LOCK_RETRIES = 10;
const LOCK_MIN_TIMEOUT_MS = 50;
const LOCK_MAX_TIMEOUT_MS = 2_000;

export interface FileCredentialStoreOptions {
  /** proper-lockfile 的 stale 阈值（陈锁接管判定，测试注入缩短）；缺省 30s。 */
  lockStaleMs?: number;
  /** 锁重试次数预算（测试注入缩短）；缺省 10（指数退避，总量约数秒）。 */
  lockRetries?: number;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

/** 解析 auth.json 文本；坏 JSON 报成存储错误（与 pi CLI 同口径，不静默当空表）。 */
function parseAuthFile(text: string, path: string): AuthFileData {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    throw new Error(`无法解析 auth.json：${error instanceof Error ? error.message : String(error)}（${path}）`);
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`auth.json 顶层必须是对象（${path}）`);
  }
  return parsed as AuthFileData;
}

/** 原子替换写：同目录临时文件（0600）+ rename；崩溃不留半个文件、不丢旧文件。 */
async function atomicWrite(path: string, data: string): Promise<void> {
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2)}`;
  const handle = await open(tmp, "w", 0o600);
  try {
    await handle.writeFile(data, "utf8");
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(tmp, path);
}

/** 读 auth.json 当前数据；文件缺失返回空表。 */
async function readAuthFile(path: string): Promise<AuthFileData> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return {};
    throw error;
  }
  return parseAuthFile(text, path);
}

/**
 * auth.json 背书的持久 CredentialStore，与 pi CLI / `zu` 互操作。
 * 实例内按 provider 串行化，实例间靠 proper-lockfile 目录锁互斥——
 * 两个 store、两个进程同时改也不丢写，也不会误删对方的活锁。
 */
export class FileCredentialStore implements CredentialStore {
  private readonly path: string;
  private readonly options: FileCredentialStoreOptions | undefined;
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(path: string, options?: FileCredentialStoreOptions) {
    this.path = path;
    this.options = options;
  }

  /** 默认落点：<agentDir>/auth.json（与 pi CLI 的 getAuthPath() 同构）。 */
  static defaultPath(agentDir: string): string {
    return join(agentDir, "auth.json");
  }

  /** 实例内按 providerId 串行（前序失败不释放链），实例间再加文件锁。 */
  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => undefined);
      return task();
    })();
    const tail = queued.catch(() => undefined);
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
    });
    return queued;
  }

  /** 锁前准备：父目录 + 目标文件在场（缺则写 `{}`，0600，pi 同款），返回锁与写共用的 resolved 真实路径。 */
  private async ensureTarget(): Promise<string> {
    const parent = dirname(this.path);
    await mkdir(parent, { recursive: true, mode: 0o700 });
    try {
      await stat(this.path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException | undefined)?.code !== "ENOENT") throw error;
      await writeFile(this.path, "{}\n", { encoding: "utf8", mode: 0o600 });
    }
    // symlink 别名共用同一真实文件的锁；realpath 失败回落原路径
    return realpath(this.path).catch(() => this.path);
  }

  /**
   * 锁内执行一段读-改-写（proper-lockfile 目录锁，pi 互操作）。onCompromised
   * 只置旗（pi 同款）：读到 compromise 后本轮结果作废、不再写盘；释放时的
   * unlock 错误吞掉（锁已不属于我们）。
   */
  private async withFileLock<T>(task: (resolvedPath: string) => Promise<T>): Promise<T> {
    const resolvedPath = await this.ensureTarget();
    let compromised = false;
    let compromisedError: Error | undefined;
    const throwIfCompromised = () => {
      if (compromised) {
        throw compromisedError ?? new Error("凭据锁已被接管（compromised），本轮操作作废");
      }
    };
    let release: (() => Promise<void>) | undefined;
    try {
      release = await lockfile.lock(resolvedPath, {
        stale: this.options?.lockStaleMs ?? LOCK_STALE_MS,
        retries: {
          retries: this.options?.lockRetries ?? LOCK_RETRIES,
          factor: 2,
          minTimeout: LOCK_MIN_TIMEOUT_MS,
          maxTimeout: LOCK_MAX_TIMEOUT_MS,
          randomize: true,
        },
        onCompromised: (error: Error) => {
          compromised = true;
          compromisedError = error;
        },
      });
      throwIfCompromised();
      const result = await task(resolvedPath);
      throwIfCompromised();
      return result;
    } finally {
      if (release !== undefined) {
        await release().catch(() => undefined);
      }
    }
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return (await readAuthFile(this.path))[providerId];
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    const data = await readAuthFile(this.path);
    return Object.entries(data).map(([id, credential]) => ({ providerId: id, type: credential.type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return this.enqueue(providerId, () =>
      this.withFileLock(async (resolvedPath) => {
        const data = await readAuthFile(resolvedPath);
        const next = await fn(data[providerId]);
        options?.signal?.throwIfAborted();
        if (next !== undefined) data[providerId] = next;
        else delete data[providerId];
        await atomicWrite(resolvedPath, `${JSON.stringify(data, null, 2)}\n`);
        return next;
      }),
    );
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    await this.enqueue(providerId, () =>
      this.withFileLock(async (resolvedPath) => {
        const data = await readAuthFile(resolvedPath);
        if (!(providerId in data)) return;
        delete data[providerId];
        await atomicWrite(resolvedPath, `${JSON.stringify(data, null, 2)}\n`);
      }),
    );
  }
}

// ── 内存凭据存储（注入 Models 时的缺省句柄；login/凭据测试可直用） ─────────────

/**
 * 进程内 CredentialStore（pi-ai 同款语义：按 provider 串行的读-改-写）。
 * 注入现成 Models 而不给持久凭据时，PianoHarness 用它作 credentials 句柄——
 * login / models.list 的凭据面照样工作，但不落盘。
 */
export class MemoryCredentialStore implements CredentialStore {
  private readonly credentials = new Map<string, Credential>();
  private readonly chains = new Map<string, Promise<unknown>>();

  private enqueue<T>(providerId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.chains.get(providerId) ?? Promise.resolve();
    const queued = (async () => {
      await previous.catch(() => undefined);
      return task();
    })();
    const tail = queued.catch(() => undefined);
    this.chains.set(providerId, tail);
    void tail.then(() => {
      if (this.chains.get(providerId) === tail) this.chains.delete(providerId);
    });
    return queued;
  }

  async read(providerId: string, options?: AuthOperationOptions): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return this.credentials.get(providerId);
  }

  async list(options?: AuthOperationOptions): Promise<readonly CredentialInfo[]> {
    options?.signal?.throwIfAborted();
    return [...this.credentials.entries()].map(([providerId, credential]) => ({ providerId, type: credential.type }));
  }

  async modify(
    providerId: string,
    fn: (current: Credential | undefined) => Promise<Credential | undefined>,
    options?: AuthOperationOptions,
  ): Promise<Credential | undefined> {
    options?.signal?.throwIfAborted();
    return this.enqueue(providerId, async () => {
      const next = await fn(this.credentials.get(providerId));
      options?.signal?.throwIfAborted();
      if (next !== undefined) this.credentials.set(providerId, next);
      else this.credentials.delete(providerId);
      return next;
    });
  }

  async delete(providerId: string, options?: AuthOperationOptions): Promise<void> {
    options?.signal?.throwIfAborted();
    await this.enqueue(providerId, async () => {
      this.credentials.delete(providerId);
    });
  }
}

// ── models.json 装载 ──────────────────────────────────────────────────────────

/** models.json 的 chat 模型条目（Piano 消费的子集；缺省字段在 apply 阶段补齐）。 */
export interface ModelsJsonModelEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly string[];
  cost?: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
  headers?: Record<string, string>;
}

/**
 * models.json 的 classifier 模型条目（`type: "classifier"`，pi 同 schema 的消费
 * 子集）。`api`/`contextWindow` pi 要求必填（缺了在 apply 阶段警告跳过）；
 * provider `api` 只描述 chat 模型，不回落到 classifier 条目（pi 同口径）。
 */
export interface ModelsJsonClassifierEntry {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  contextWindow?: number;
  input?: readonly string[];
  cost?: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
  headers?: Record<string, string>;
}

/**
 * chat 模型的 modelOverrides 条目（按模型 id 合并进既有条目，pi CLI 同语义）。
 * 高级字段（thinkingLevelMap/promptCache/samplingParams/compat）按上游 schema
 * 形状透传——models.json 是受信配置，这里不做逐字段校验。
 */
export interface ModelsJsonChatOverride {
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  input?: readonly string[];
  cost?: Partial<{ input: number; output: number; cacheRead: number; cacheWrite: number }>;
  headers?: Record<string, string>;
  thinkingLevelMap?: Record<string, string | null>;
  promptCache?: { short?: number; long?: number };
  samplingParams?: Record<string, unknown>;
  samplingParamsByThinkingLevel?: Record<string, Record<string, unknown>>;
  compat?: Record<string, unknown>;
  baseUrl?: string;
  api?: string;
}

/** models.json 的 provider 条目（Piano 消费的子集）。 */
export interface ModelsJsonProviderEntry {
  id: string;
  name?: string;
  baseUrl?: string;
  /** 原样保留：字面量 / "$ENV" 模板 / "!command"；apply 阶段才插值，load 阶段绝不执行命令。 */
  apiKey?: string;
  api?: string;
  authHeader?: boolean;
  headers?: Record<string, string>;
  models: ModelsJsonModelEntry[];
  /** `type: "classifier"` 的模型条目（最小范围：自建 provider 进目录 + 诊断报告）。 */
  classifiers: ModelsJsonClassifierEntry[];
  /**
   * chat 模型的 modelOverrides（按 id 合并；内置路径命中 classifier 条目同样
   * 合并，image 覆盖仍不支持、警告）。
   */
  chatModelOverrides: Record<string, ModelsJsonChatOverride>;
}

/** 一次 models.json 装载的结果：providers + 报告。error 在场时 providers 为空。 */
export interface LoadedModelsConfig {
  providers: ModelsJsonProviderEntry[];
  /** 文件读不到/JSON 坏/顶层结构坏时的单条错误说明（装载继续，不抛）。 */
  error?: string;
  /** 结构性问题（不认识的 api、image 条目、modelOverrides 等）逐条报告。 */
  warnings: string[];
}

/** 装载 <dir>/models.json。文件缺失不是错误；坏文件报告 error，绝不抛。 */
export async function loadModelsConfig(dir: string): Promise<LoadedModelsConfig> {
  const path = join(dir, "models.json");
  const warnings: string[] = [];
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") {
      return { providers: [], warnings };
    }
    return { providers: [], error: `无法读取 models.json：${String(error)}（${path}）`, warnings };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    return {
      providers: [],
      error: `models.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
      warnings,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { providers: [], error: "models.json 顶层必须是对象", warnings };
  }
  const rawProviders = (parsed as { providers?: unknown }).providers;
  if (rawProviders === undefined) return { providers: [], warnings };
  if (typeof rawProviders !== "object" || rawProviders === null || Array.isArray(rawProviders)) {
    return { providers: [], error: "models.json 的 providers 必须是对象", warnings };
  }
  const providers: ModelsJsonProviderEntry[] = [];
  for (const [id, value] of Object.entries(rawProviders as Record<string, unknown>)) {
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      warnings.push(`providers.${id}：必须是对象，已跳过`);
      continue;
    }
    const entry = value as Record<string, unknown>;
    const provider: ModelsJsonProviderEntry = {
      id,
      ...(typeof entry.name === "string" ? { name: entry.name } : {}),
      ...(typeof entry.baseUrl === "string" ? { baseUrl: entry.baseUrl } : {}),
      ...(typeof entry.apiKey === "string" ? { apiKey: entry.apiKey } : {}),
      ...(typeof entry.api === "string" ? { api: entry.api } : {}),
      ...(entry.authHeader === true ? { authHeader: true } : {}),
      ...(isStringRecord(entry.headers) ? { headers: entry.headers } : {}),
      models: [],
      classifiers: [],
      chatModelOverrides: parseChatOverrides(id, entry.modelOverrides, warnings),
    };
    if (Array.isArray(entry.models)) {
      for (const [index, rawModel] of entry.models.entries()) {
        if (isRecord(rawModel) && rawModel.type === "classifier") {
          const classifier = parseClassifierEntry(id, index, rawModel, warnings);
          if (classifier !== undefined) provider.classifiers.push(classifier);
          continue;
        }
        const model = parseModelEntry(id, index, rawModel, warnings);
        if (model !== undefined) provider.models.push(model);
      }
    }
    if (entry.imageModelOverrides !== undefined && isRecord(entry.imageModelOverrides)
        && Object.keys(entry.imageModelOverrides).length > 0) {
      warnings.push(`providers.${id}：imageModelOverrides Piano 暂不支持，已忽略`);
    }
    providers.push(provider);
  }
  return { providers, warnings };
}

/** models.json 的 provider 条目是否为对象（装载面共用的小谓词）。 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 解析 chat 的 modelOverrides；条目不是对象或缺 id 记警告跳过。 */
function parseChatOverrides(
  providerId: string,
  raw: unknown,
  warnings: string[],
): Record<string, ModelsJsonChatOverride> {
  if (raw === undefined) return {};
  if (!isRecord(raw)) {
    warnings.push(`providers.${providerId}：modelOverrides 必须是对象，已忽略`);
    return {};
  }
  const out: Record<string, ModelsJsonChatOverride> = {};
  for (const [modelId, value] of Object.entries(raw)) {
    if (!isRecord(value)) {
      warnings.push(`providers.${providerId}.modelOverrides.${modelId}：必须是对象，已跳过`);
      continue;
    }
    out[modelId] = value as ModelsJsonChatOverride;
  }
  return out;
}

function isStringRecord(value: unknown): value is Record<string, string> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return Object.values(value).every((item) => typeof item === "string");
}

/** 单条 chat 模型条目解析：image 条目报告跳过（出图本期不做），缺 id 报告跳过。 */
function parseModelEntry(
  providerId: string,
  index: number,
  raw: unknown,
  warnings: string[],
): ModelsJsonModelEntry | undefined {
  const where = `providers.${providerId}.models[${index}]`;
  if (typeof raw !== "object" || raw === null) {
    warnings.push(`${where}：必须是对象，已跳过`);
    return undefined;
  }
  const entry = raw as Record<string, unknown>;
  if (entry.type === "image") {
    warnings.push(`${where}：type "image" 条目出图本期不支持，已跳过`);
    return undefined;
  }
  if (typeof entry.id !== "string" || entry.id.length === 0) {
    warnings.push(`${where}：缺 id，已跳过`);
    return undefined;
  }
  return {
    id: entry.id,
    ...(typeof entry.name === "string" ? { name: entry.name } : {}),
    ...(typeof entry.api === "string" ? { api: entry.api } : {}),
    ...(typeof entry.baseUrl === "string" ? { baseUrl: entry.baseUrl } : {}),
    ...(entry.reasoning === true ? { reasoning: true } : {}),
    ...(typeof entry.contextWindow === "number" ? { contextWindow: entry.contextWindow } : {}),
    ...(typeof entry.maxTokens === "number" ? { maxTokens: entry.maxTokens } : {}),
    ...(Array.isArray(entry.input)
      ? { input: entry.input.filter((m): m is string => typeof m === "string") }
      : {}),
    ...(typeof entry.cost === "object" && entry.cost !== null
      ? { cost: entry.cost as ModelsJsonModelEntry["cost"] }
      : {}),
    ...(isStringRecord(entry.headers) ? { headers: entry.headers } : {}),
  };
}

/**
 * 单条 classifier 模型条目解析（schema 同 pi 的 classifier 定义，只取 Piano 消费
 * 的子集）：`api`/`contextWindow` 的必填性在 apply 阶段裁决（pi 的 schema 在
 * load 阶段整体拒绝，这里保持逐条警告跳过的宽容口径）。
 */
function parseClassifierEntry(
  providerId: string,
  index: number,
  entry: Record<string, unknown>,
  warnings: string[],
): ModelsJsonClassifierEntry | undefined {
  const where = `providers.${providerId}.models[${index}]`;
  if (typeof entry.id !== "string" || entry.id.length === 0) {
    warnings.push(`${where}：classifier 条目缺 id，已跳过`);
    return undefined;
  }
  return {
    id: entry.id,
    ...(typeof entry.name === "string" ? { name: entry.name } : {}),
    ...(typeof entry.api === "string" ? { api: entry.api } : {}),
    ...(typeof entry.baseUrl === "string" ? { baseUrl: entry.baseUrl } : {}),
    ...(typeof entry.contextWindow === "number" ? { contextWindow: entry.contextWindow } : {}),
    ...(Array.isArray(entry.input)
      ? { input: entry.input.filter((m): m is string => typeof m === "string") }
      : {}),
    ...(typeof entry.cost === "object" && entry.cost !== null
      ? { cost: entry.cost as ModelsJsonClassifierEntry["cost"] }
      : {}),
    ...(isStringRecord(entry.headers) ? { headers: entry.headers } : {}),
  };
}
/** 三种标准 wire api 的懒加载实现（首流才装载模块；bun 编译产物静态可打包）。 */
const API_IMPLEMENTATIONS: Record<string, () => ProviderStreams> = {
  "openai-completions": () =>
    lazyApi(async () => {
      const module = await import("@earendil-works/pi-ai/api/openai-completions.lazy");
      return module.openAICompletionsApi();
    }),
  "openai-responses": () =>
    lazyApi(async () => {
      const module = await import("@earendil-works/pi-ai/api/openai-responses.lazy");
      return module.openAIResponsesApi();
    }),
  "anthropic-messages": () =>
    lazyApi(async () => {
      const module = await import("@earendil-works/pi-ai/api/anthropic-messages.lazy");
      return module.anthropicMessagesApi();
    }),
};

/**
 * classifier api 实现：现成 `{ classify }` 对象原样透传，或返回它的工厂（懒加载）。
 * 自定义实现（测试注入等）给对象即可；内置表给工厂。
 */
export type ClassifierImplementation = ProviderClassifier | (() => ProviderClassifier);

/** 归一 classifier 实现：工厂就地调用，对象原样返回。 */
function resolveClassifierImplementation(impl: ClassifierImplementation): ProviderClassifier {
  return typeof impl === "function" ? impl() : impl;
}

/**
 * classifier 实现的懒加载包装：工厂立即返回 `{ classify }`，重模块在首次
 * classify 才装载；装载失败不缓存，下次调用重试。
 */
function lazyClassifier(load: () => Promise<ProviderClassifier>): () => ProviderClassifier {
  let impl: Promise<ProviderClassifier> | undefined;
  return () => ({
    classify: async (model, context, options) => {
      impl ??= load().catch((error: unknown) => {
        impl = undefined;
        throw error;
      });
      return (await impl).classify(model, context, options);
    },
  });
}

/**
 * 已知 classifier api 的懒加载实现表（pi-ai 的 `<api>.lazy` 入口；bun 编译产物
 * 静态可打包）。不在表内也不是注入对象的字符串 api，其条目警告跳过——chat 的
 * wire api（openai-completions 等）不是 classifier 实现，天然被拒（pi 的
 * checkApiType 同口径）。
 */
const CLASSIFIER_IMPLEMENTATIONS: Record<string, () => ProviderClassifier> = {
  "typesafe-system-one": lazyClassifier(async () => {
    const module = await import("@earendil-works/pi-ai/api/typesafe-system-one.lazy");
    return module.typesafeSystemOneApi();
  }),
  "cloudflare-workers-ai-system-one": lazyClassifier(async () => {
    const module = await import("@earendil-works/pi-ai/api/cloudflare-workers-ai-system-one.lazy");
    return module.cloudflareWorkersAISystemOneApi();
  }),
  "llama-cpp-classify": lazyClassifier(async () => {
    const module = await import("@earendil-works/pi-ai/api/llama-cpp-classify.lazy");
    return module.llamaCppClassifyApi();
  }),
  "openai-decisions": lazyClassifier(async () => {
    const module = await import("@earendil-works/pi-ai/api/openai-decisions.lazy");
    return module.openAIDecisionsApi();
  }),
  "pi-decision": lazyClassifier(async () => {
    const module = await import("@earendil-works/pi-ai/api/pi-decision.lazy");
    return module.piDecisionApi();
  }),
};

/**
 * 解析 models.json 的 apiKey（config-value 委托，pi 同口径）：字面量原样；
 * "${NAME}"/"$NAME" 模板查环境（"$$"/"$!" 转义字面量）；"!command" 以
 * $SHELL（回落 /bin/sh）执行取 stdout（10 s 超时；成功结果进程内缓存，失败不
 * 缓存、下次解析重试）。解析只发生在 apply 阶段——load 阶段绝不执行命令。
 * 失败（命令非零退出/超时/空输出、环境变量缺失）→ 警告 + 未配置；警告只提
 * 命令文本与变量名，绝不携带 key 值。
 */
export function resolveConfiguredApiKey(
  value: string | undefined,
  warnings: string[],
  where: string,
): string | undefined {
  if (value === undefined) return undefined;
  try {
    return resolveConfigValueOrThrow(value, where);
  } catch (error) {
    warnings.push(`${where}：${error instanceof Error ? error.message : String(error)}，按未配置处理`);
    return undefined;
  }
}

export interface ApplyModelsConfigOptions {
  /** 额外的 wire api 实现（测试注入）；缺省只认三种标准 api。 */
  apiImplementations?: Record<string, () => ProviderStreams>;
  /**
   * 额外的 classifier api 实现，并置在内置表之上（同名覆盖；值为现成
   * `{ classify }` 对象或懒工厂）。缺省只认五个内置 classifier api。
   */
  classifierImplementations?: Record<string, ClassifierImplementation>;
  /**
   * 凭据存储：给了就按「有存储凭据」把 models.json 没提的内置 provider 也注册
   *（见 registerUnconfiguredBuiltins）。
   */
  credentials?: CredentialStore;
  /** 环境 key 探针的 env 源（缺省 process.env；测试注入隔离宿主环境）。 */
  env?: NodeJS.ProcessEnv;
}

/** auth.json 存储凭据折算成 bearer key：api_key 用 key；oauth 用 access。 */
function storedCredentialKey(credential: Credential | undefined): string | undefined {
  if (credential?.type === "api_key" && credential.key !== undefined && credential.key !== "") return credential.key;
  if (credential?.type === "oauth" && credential.access !== "") return credential.access;
  return undefined;
}

/**
 * chat 模型条目的 modelOverrides 合并（pi CLI 的 provider-composer 同语义）：
 * override 的在场字段逐个替换；cost 是部分合并（只换在场速率）；provider 级
 * baseUrl/api 同样适用于合并后的条目。
 */
function applyChatOverride(
  model: Model<Api>,
  override: ModelsJsonChatOverride | undefined,
  provider: ModelsJsonProviderEntry,
): Model<Api> {
  if (override === undefined) {
    return provider.baseUrl !== undefined || provider.api !== undefined
      ? {
          ...model,
          ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
          ...(provider.api !== undefined ? { api: provider.api } : {}),
        }
      : model;
  }
  return {
    ...model,
    ...(override.name !== undefined ? { name: override.name } : {}),
    ...(override.reasoning !== undefined ? { reasoning: override.reasoning } : {}),
    ...(override.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
    ...(override.maxTokens !== undefined ? { maxTokens: override.maxTokens } : {}),
    ...(override.input !== undefined
      ? {
          input: override.input.filter(
            (modality): modality is "text" | "image" => modality === "text" || modality === "image",
          ),
        }
      : {}),
    ...(override.thinkingLevelMap !== undefined
      ? { thinkingLevelMap: override.thinkingLevelMap as Model<Api>["thinkingLevelMap"] }
      : {}),
    ...(override.promptCache !== undefined
      ? { promptCache: override.promptCache as Model<Api>["promptCache"] }
      : {}),
    ...(override.samplingParams !== undefined ? { samplingParams: { ...override.samplingParams } } : {}),
    ...(override.samplingParamsByThinkingLevel !== undefined
      ? { samplingParamsByThinkingLevel: { ...override.samplingParamsByThinkingLevel } }
      : {}),
    ...(override.compat !== undefined ? { compat: override.compat as Model<Api>["compat"] } : {}),
    cost: { ...model.cost, ...(override.cost ?? {}) },
    headers: mergeRecords(model.headers, override.headers),
    ...(override.baseUrl !== undefined || provider.baseUrl !== undefined
      ? { baseUrl: override.baseUrl ?? provider.baseUrl }
      : {}),
    ...(override.api !== undefined || provider.api !== undefined
      ? { api: (override.api ?? provider.api)! }
      : {}),
  };
}

/** 内置 provider 的 auth 组合：存储凭据 → models.json 的 apiKey → 内置自己的解析。 */
function composeBuiltinAuth(
  builtinAuth: import("@earendil-works/pi-ai").ProviderAuth,
  provider: ModelsJsonProviderEntry,
  configuredKey: string | undefined,
): import("@earendil-works/pi-ai").ProviderAuth {
  const builtinApiKey = builtinAuth.apiKey;
  const authHeader = provider.authHeader ?? false;
  type ResolveInput = Parameters<NonNullable<import("@earendil-works/pi-ai").ApiKeyAuth["resolve"]>>[0];
  return {
    ...(builtinAuth.oauth !== undefined ? { oauth: builtinAuth.oauth } : {}),
    apiKey: {
      name: builtinApiKey?.name ?? `${provider.name ?? provider.id} API key`,
      ...(builtinApiKey?.login !== undefined ? { login: builtinApiKey.login } : {}),
      ...(builtinApiKey?.check !== undefined ? { check: builtinApiKey.check } : {}),
      resolve: async (input: ResolveInput) => {
        const stored = storedCredentialKey(input.credential);
        if (stored !== undefined) {
          return { auth: withAuthHeader({ apiKey: stored }, authHeader), source: "stored credential" };
        }
        if (configuredKey !== undefined) {
          return { auth: withAuthHeader({ apiKey: configuredKey }, authHeader), source: "configured API key" };
        }
        return builtinApiKey?.resolve !== undefined ? builtinApiKey.resolve(input) : undefined;
      },
    },
  };
}

/** 把内置目录的 provider 派生成合并后的新 Provider（保留原对象的全部字段与方法）。 */
async function builtinProviderFor(
  id: string,
): Promise<import("@earendil-works/pi-ai").Provider<Api> | undefined> {
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  return (builtinProviders() as import("@earendil-works/pi-ai").Provider<Api>[]).find((candidate) => candidate.id === id);
}

/**
 * 把装载好的 providers 注册进一个 Models 集合。逐 provider 报告不认识的
 * wire api / 无效条目；provider id 命中 pi 内置目录时走内置合并（见文件头
 * 注释）。报告写入 config.warnings（load 与 apply 的报告合流在一处）。
 */
export async function applyModelsConfig(
  models: MutableModels,
  config: LoadedModelsConfig,
  options?: ApplyModelsConfigOptions,
): Promise<void> {
  const impls = options?.apiImplementations ?? API_IMPLEMENTATIONS;
  const classifierImpls: Record<string, ClassifierImplementation> = {
    ...CLASSIFIER_IMPLEMENTATIONS,
    ...(options?.classifierImplementations ?? {}),
  };
  const builtins = new Map<string, import("@earendil-works/pi-ai").Provider<Api>>();
  for (const provider of config.providers) {
    const warnings: string[] = [];
    const providerName = provider.name ?? provider.id;
    const configuredKey = resolveConfiguredApiKey(provider.apiKey, warnings, `providers.${provider.id}`);
    const builtin = builtins.get(provider.id) ?? (await builtinProviderFor(provider.id));
    if (builtin !== undefined) builtins.set(provider.id, builtin);
    const overrides = provider.chatModelOverrides;

    if (builtin !== undefined) {
      // ── 内置合并路径：overrides 并入内置条目，models 条目按 (type,id) 替换/追加 ──
      // provider 级 api 覆盖：内置 stream 分发按 model.api 查表——表里已有的 api
      // 直接应用（单实现形态的 provider 服务一切 api）；表里没有的 api 用 Piano
      // 的标准实现桥接（extraApis），没有标准实现才忽略并报告。
      const builtinChatApis = (builtin as { chatApis?: readonly string[] }).chatApis;
      const extraApis = new Map<string, ProviderStreams>();
      const bridgeable = (api: string | undefined): boolean => {
        if (api === undefined) return false;
        if (builtinChatApis === undefined || builtinChatApis.includes(api)) return true;
        const factory = impls[api];
        if (factory === undefined) return false;
        if (!extraApis.has(api)) extraApis.set(api, factory());
        return true;
      };
      const apiOverrideApplicable = provider.api === undefined || bridgeable(provider.api);
      const chatById = new Map<string, Model<Api>>();
      const mergedChat: Model<Api>[] = [];
      for (const model of builtin.getModels()) {
        const merged = applyChatOverride(
          model,
          overrides[model.id],
          apiOverrideApplicable ? provider : { ...provider, api: undefined },
        );
        chatById.set(model.id, merged);
        mergedChat.push(merged);
      }
      for (const entry of provider.models) {
        const built = buildCustomModel(entry, provider, impls, warnings, builtin.baseUrl);
        if (built === undefined) continue;
        if (!bridgeable(built.api)) {
          warnings.push(`providers.${provider.id}：模型 ${entry.id} 的 api "${built.api}" 无实现且不在内置分发表（${(builtinChatApis ?? []).join("/")}）内，已跳过`);
          continue;
        }
        const existing = chatById.get(entry.id);
        if (existing !== undefined) {
          const position = mergedChat.indexOf(existing);
          mergedChat[position] = built;
          chatById.set(entry.id, built);
        } else {
          mergedChat.push(built);
          chatById.set(entry.id, built);
        }
      }
      // 内置 provider 的 classifier 条目替换/追加本期不支持：内置分类器目录照旧
      // 经 getAllModels 原样进目录（诊断报告可见）
      for (const entry of provider.classifiers) {
        warnings.push(
          `providers.${provider.id}：内置 provider 的 classifier 条目 ${entry.id} Piano 本期不支持替换/追加（内置分类器模型保持原样），已跳过`,
        );
      }
      const allBase = builtin.getAllModels?.() ?? [];
      const builtinClassifierIds = new Set(
        allBase.filter((model) => isModelType(model, "classifier")).map((model) => model.id),
      );
      for (const modelId of Object.keys(overrides)) {
        if (chatById.has(modelId) || builtinClassifierIds.has(modelId)) continue;
        warnings.push(`providers.${provider.id}：modelOverrides.${modelId} 在内置目录没有对应 chat 模型，已忽略`);
      }
      const mergedAll = allBase.map((model) => {
        if (isModelType(model, "chat")) {
          const replaced = chatById.get(model.id);
          return replaced !== undefined ? replaced : model;
        }
        if (isModelType(model, "classifier")) {
          const override = overrides[model.id];
          return override !== undefined ? applyClassifierOverride(model, override, provider) : model;
        }
        if (overrides[model.id] !== undefined) {
          warnings.push(`providers.${provider.id}：modelOverrides.${model.id} 命中 image 条目（出图本期不支持），已保持原样`);
        }
        return model;
      });
      if (!apiOverrideApplicable) {
        warnings.push(`providers.${provider.id}：provider 级 api 覆盖 "${provider.api ?? ""}" 无实现且不在内置分发表（${(builtinChatApis ?? []).join("/")}）内，已忽略`);
      }
      // 分发桥：api 命中内置表走内置 stream，配置的额外 api 走 Piano 标准实现
      const builtinStream = builtin.stream.bind(builtin);
      const builtinStreamSimple = builtin.streamSimple.bind(builtin);
      models.setProvider({
        ...builtin,
        name: providerName,
        ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
        headers: { ...builtin.headers, ...provider.headers },
        auth: composeBuiltinAuth(builtin.auth, provider, configuredKey),
        getModels: () => mergedChat,
        ...(builtin.getAllModels !== undefined ? { getAllModels: () => mergedAll } : {}),
        stream: (model, context, options) => {
          const extra = extraApis.get(model.api);
          return extra !== undefined ? extra.stream(model, context, options) : builtinStream(model, context, options);
        },
        streamSimple: (model, context, options) => {
          const extra = extraApis.get(model.api);
          return extra !== undefined ? extra.streamSimple(model, context, options) : builtinStreamSimple(model, context, options);
        },
      });
      config.warnings.push(...warnings);
      continue;
    }

    // ── 自建 provider 路径：models 条目全量构建 + overrides 就地合并 ──
    const modelsOut: Model<Api>[] = [];
    const classifiersOut: ClassifierModel<ClassifierApi>[] = [];
    const apis = new Map<string, () => ProviderStreams>();
    const classifierApis = new Map<string, ProviderClassifier>();
    for (const entry of provider.models) {
      const built = buildCustomModel(entry, provider, impls, warnings, undefined);
      if (built === undefined) continue;
      apis.set(built.api, impls[built.api]!);
      modelsOut.push(applyChatOverride(built, overrides[entry.id], provider));
    }
    for (const entry of provider.classifiers) {
      const built = buildCustomClassifierModel(entry, provider, classifierImpls, warnings);
      if (built === undefined) continue;
      if (!classifierApis.has(built.api)) {
        classifierApis.set(built.api, resolveClassifierImplementation(classifierImpls[built.api]!));
      }
      classifiersOut.push(built);
    }
    if (modelsOut.length === 0 && classifiersOut.length === 0) {
      warnings.push(`providers.${provider.id}：没有可用模型，整个 provider 未注册`);
      config.warnings.push(...warnings);
      continue;
    }
    models.setProvider(
      createProvider({
        id: provider.id,
        name: providerName,
        ...(provider.baseUrl !== undefined ? { baseUrl: provider.baseUrl } : {}),
        auth: {
          apiKey: {
            name: `${providerName} API key`,
            resolve: async (input: { credential?: Credential }) => {
              const stored = storedCredentialKey(input.credential);
              if (stored !== undefined) {
                return { auth: withAuthHeader({ apiKey: stored }, provider.authHeader ?? false), source: "stored credential" };
              }
              if (configuredKey !== undefined) {
                return { auth: withAuthHeader({ apiKey: configuredKey }, provider.authHeader ?? false), source: "configured API key" };
              }
              return undefined;
            },
          },
        },
        // classifier 条目与 chat 同住 models 数组（pi-ai createProvider 按类型
        // 分拣：getModels 是 chat 视图，classifier 只在 getAllModels/classify 面）
        models: [...modelsOut, ...classifiersOut],
        ...(apis.size > 0 ? { api: Object.fromEntries([...apis].map(([api, factory]) => [api, factory()])) } : {}),
        ...(classifierApis.size > 0 ? { classifiers: Object.fromEntries(classifierApis) } : {}),
      }),
    );
    config.warnings.push(...warnings);
  }
  await registerUnconfiguredBuiltins(models, config, options);
}

type BuiltinProvider = import("@earendil-works/pi-ai").Provider<Api>;

/**
 * 内置 provider 兜底注册：models.json 没提、但有存储凭据或环境 key 的内置 provider
 * 也进目录——pi 的内置目录是事实源，models.json 只是覆盖层（实跑：auth.json 里有
 * opencode-go 的 key，目录里却看不到）。环境 key 探针只读 env（不执行 "!command"
 * 形态）；oauth 面只认存储凭据（不走刷新）。
 */
async function registerUnconfiguredBuiltins(
  models: MutableModels,
  config: LoadedModelsConfig,
  options?: ApplyModelsConfigOptions,
): Promise<void> {
  const { builtinProviders } = await import("@earendil-works/pi-ai/providers/all");
  const configured = new Set(config.providers.map((provider) => provider.id));
  const stored = new Set(
    (options?.credentials !== undefined ? await options.credentials.list() : []).map((info) => info.providerId),
  );
  const env = options?.env ?? process.env;
  const probeCtx = {
    env: async (name: string) => env[name],
    fileExists: async () => false,
  };
  for (const builtin of builtinProviders() as BuiltinProvider[]) {
    if (configured.has(builtin.id) || models.getProvider(builtin.id) !== undefined) continue;
    let usable = stored.has(builtin.id);
    if (!usable && builtin.auth.apiKey !== undefined) {
      usable = await builtin.auth.apiKey
        .resolve({ ctx: probeCtx, credential: undefined, signal: new AbortController().signal })
        .then((result) => result !== undefined, () => false);
    }
    if (usable) models.setProvider(builtin);
  }
}


/** 自建 models 条目构建（内置路径的追加条目同样用它）；不支持形态返回 undefined 并报告。 */
function buildCustomModel(
  entry: ModelsJsonModelEntry,
  provider: ModelsJsonProviderEntry,
  impls: Record<string, () => ProviderStreams>,
  warnings: string[],
  fallbackBaseUrl: string | undefined,
): Model<Api> | undefined {
  const api = entry.api ?? provider.api;
  const baseUrl = entry.baseUrl ?? provider.baseUrl ?? fallbackBaseUrl;
  if (api === undefined || impls[api] === undefined) {
    warnings.push(`providers.${provider.id}：模型 ${entry.id} 的 wire api "${api ?? "（缺）"}" 不支持，已跳过`);
    return undefined;
  }
  if (baseUrl === undefined) {
    warnings.push(`providers.${provider.id}：模型 ${entry.id} 缺 baseUrl（条目、provider、内置目录都未给），已跳过`);
    return undefined;
  }
  return {
    id: entry.id,
    name: entry.name ?? entry.id,
    api,
    provider: provider.id,
    baseUrl,
    input: (entry.input ?? ["text"]).filter(
      (modality): modality is "text" | "image" => modality === "text" || modality === "image",
    ),
    cost: {
      input: entry.cost?.input ?? 0,
      output: entry.cost?.output ?? 0,
      cacheRead: entry.cost?.cacheRead ?? 0,
      cacheWrite: entry.cost?.cacheWrite ?? 0,
    },
    reasoning: entry.reasoning ?? false,
    contextWindow: entry.contextWindow ?? 128_000,
    maxTokens: entry.maxTokens ?? 16_384,
    headers: mergeRecords(provider.headers, entry.headers),
  };
}

/**
 * 自建 classifier 条目构建（pi 的 nonChatModelFromJson 同语义，镜像
 * buildCustomModel）：`api` 必须是可用的 classifier 实现（provider `api` 只描述
 * chat 模型，不回落）；`contextWindow` pi 要求必填（缺/非正数警告跳过）；
 * cost 缺省 0，headers 按 provider+条目合并。仅自建 provider 路径使用——
 * 内置 provider 的 classifier 条目在 applyModelsConfig 里警告跳过。
 */
function buildCustomClassifierModel(
  entry: ModelsJsonClassifierEntry,
  provider: ModelsJsonProviderEntry,
  impls: Record<string, ClassifierImplementation>,
  warnings: string[],
): ClassifierModel<ClassifierApi> | undefined {
  const api = entry.api;
  if (api === undefined || impls[api] === undefined) {
    warnings.push(
      `providers.${provider.id}：classifier 条目 ${entry.id} 的 api "${api ?? "（缺）"}" 不是可用的 classifier 实现，已跳过`,
    );
    return undefined;
  }
  if (typeof entry.contextWindow !== "number" || entry.contextWindow <= 0) {
    warnings.push(`providers.${provider.id}：classifier 条目 ${entry.id} 缺有效 contextWindow（pi 要求必填），已跳过`);
    return undefined;
  }
  const baseUrl = entry.baseUrl ?? provider.baseUrl;
  if (baseUrl === undefined) {
    warnings.push(`providers.${provider.id}：classifier 条目 ${entry.id} 缺 baseUrl（条目、provider 都未给），已跳过`);
    return undefined;
  }
  return {
    type: "classifier",
    id: entry.id,
    name: entry.name ?? entry.id,
    api,
    provider: provider.id,
    baseUrl,
    input: (entry.input ?? ["text"]).filter(
      (modality): modality is "text" | "image" => modality === "text" || modality === "image",
    ),
    cost: {
      input: entry.cost?.input ?? 0,
      output: entry.cost?.output ?? 0,
      cacheRead: entry.cost?.cacheRead ?? 0,
      cacheWrite: entry.cost?.cacheWrite ?? 0,
    },
    contextWindow: entry.contextWindow,
    headers: mergeRecords(provider.headers, entry.headers),
  };
}

/**
 * 内置 classifier 条目的 modelOverrides 合并（chat 的 applyChatOverride 在
 * classifier 面上的镜像，pi 的 applyClassifierModelOverride 同语义）：只换
 * classifier 有的字段（name/contextWindow/input/cost 部分合并/headers/baseUrl），
 * reasoning/maxTokens 等 chat 专属字段不适用、忽略；其余字段保持内置原样。
 */
function applyClassifierOverride(
  model: ClassifierModel<ClassifierApi>,
  override: ModelsJsonChatOverride,
  provider: ModelsJsonProviderEntry,
): ClassifierModel<ClassifierApi> {
  return {
    ...model,
    ...(override.name !== undefined ? { name: override.name } : {}),
    ...(override.contextWindow !== undefined ? { contextWindow: override.contextWindow } : {}),
    ...(override.input !== undefined
      ? {
          input: override.input.filter(
            (modality): modality is "text" | "image" => modality === "text" || modality === "image",
          ),
        }
      : {}),
    cost: { ...model.cost, ...(override.cost ?? {}) },
    headers: mergeRecords(model.headers, override.headers),
    ...(override.baseUrl !== undefined || provider.baseUrl !== undefined
      ? { baseUrl: override.baseUrl ?? provider.baseUrl }
      : {}),
  };
}

/** authHeader=true 时把已解析 key 包成 Authorization: Bearer（pi CLI 同语义）。 */
function withAuthHeader(
  auth: { apiKey?: string },
  authHeader: boolean,
): { apiKey?: string; headers?: Record<string, string> } {
  if (!authHeader || auth.apiKey === undefined) return auth;
  return { ...auth, headers: { Authorization: `Bearer ${auth.apiKey}` } };
}

function mergeRecords(
  base: Record<string, string> | undefined,
  override: Record<string, string> | undefined,
): Record<string, string> | undefined {
  if (base === undefined && override === undefined) return undefined;
  return { ...base, ...override };
}
