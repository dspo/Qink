/**
 * zu launch 的配置面：读 Pi 的 `models.json` / `settings.json`，产出带协议
 * 标注的 provider / model 视图，供注入翻译层（inject/）挑选词汇。
 *
 * 只读、宽容、结构化：文件缺失或坏掉不抛异常，一律折成 `LauncherFailure`
 * 或 `ConfigIssue` 返回——launch 子命令要把「为什么没得注入」原样讲给用户，
 * 而不是让进程带着栈溢出气质死掉。读取口径沿 `settings.ts`：agent 目录走
 * SDK 的 `getAgentDir()`，状态根走 `zuStateDir()`。
 *
 * 协议（`api`）是注入资格的唯一裁决字段：claude 只吃 anthropic-messages，
 * codex 只吃 openai 系，copilot 三协议通吃（见 inject/index.ts 的过滤表）。
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { zuStateDir } from "../settings";

/** Pi 的 agent 目录下的配置文件名。 */
export const MODELS_FILE = "models.json";
export const PI_SETTINGS_FILE = "settings.json";
export const AUTH_FILE = "auth.json";

/** Pi 认识的四种 wire 协议（models.json `api` 字段）。 */
export type LauncherApi =
  | "anthropic-messages"
  | "openai-responses"
  | "openai-completions"
  | "google-generative-ai"
  | (string & {});

/** Pi 的思考档位，也是 models.json `thinkingLevelMap` 的键。 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** models.json 里一个模型的注入关心子集。 */
export interface LauncherModel {
  /** 发给 API 的模型 id。 */
  id: string;
  /** 展示名（`--model` 模式匹配也用它），注入只传 id，不参与。 */
  name?: string;
  /** 模型级协议覆盖；缺省沿 provider 的 `api`。 */
  api?: LauncherApi;
  /** 模型级端点覆盖；缺省沿 provider 的 `baseUrl`。 */
  baseUrl?: string;
  /** 是否支持思考。 */
  reasoning?: boolean;
  /** Pi 档位 → 供应商思考参数值；null 表示该档位不支持。 */
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
  /** 上下文窗口（tokens），注入翻译成各家的 context 类环境变量。 */
  contextWindow?: number;
  /** 最大输出 tokens。 */
  maxTokens?: number;
  /** 模型级请求头，值按 config value 插值（见 auth.ts）。 */
  headers?: Record<string, string>;
}

/** models.json 里一个 provider 的注入关心子集。 */
export interface LauncherProvider {
  /** providers 表的键，即凭据与 `defaultProvider` 使用的 id。 */
  id: string;
  /** 展示名。 */
  name?: string;
  /** provider 级协议。 */
  api?: LauncherApi;
  /** API 端点。 */
  baseUrl?: string;
  /** 静态 key（字面 / `$ENV` / `!command`），auth.json 无条目时的兜底。 */
  apiKey?: string;
  /** provider 级请求头，值按 config value 插值。 */
  headers?: Record<string, string>;
  /** 该 provider 名下的模型，按 models.json 顺序。 */
  models: LauncherModel[];
}

/** settings.json 里 launch 要的三个缺省键；其余键不关心。 */
export interface PiSettingsView {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
}

/** 一次配置读取的完整视图。issues 只记录「读了但没看懂」的部分。 */
export interface LauncherConfig {
  /** 实际读取所用的 agent 目录。 */
  agentDir: string;
  /** models.json 的 providers，按文件顺序；坏条目跳过并记入 issues。 */
  providers: LauncherProvider[];
  /** settings.json 的缺省键；坏文件给空视图。 */
  settings: PiSettingsView;
  /** 配置里没看懂、被丢弃的部分。 */
  issues: ConfigIssue[];
}

export interface ConfigIssue {
  code:
    | "models-json-unreadable"
    | "settings-unreadable"
    | "provider-skipped"
    | "model-skipped"
    | "field-ignored"
    | "catalog-unavailable";
  /** 出问题的文件。 */
  path: string;
  /** 人话描述，直接面向用户。 */
  detail: string;
}

/** launch 面向用户的结构化失败：有 code 可编程，有 message 可直接展示。 */
export interface LauncherFailure {
  code:
    | "no-default-provider"
    | "no-default-model"
    | "provider-unknown"
    | "model-unknown"
    | "provider-api-unset"
    | "api-unsupported"
    | "base-url-missing"
    | "credential-missing"
    | "credential-key-unset"
    | "credential-malformed"
    | "config-value-env-missing"
    | "config-value-command-failed"
    | "oauth-needs-refresh"
    | "oauth-refresh-failed"
    | "oauth-not-injectable"
    | "codex-home-error";
  /** 中文一句话，面向用户。 */
  message: string;
  /** 补充上下文：涉及的 provider/model/变量名/命令输出等。 */
  detail?: string;
}

export type Result<T> = { ok: true; value: T } | { ok: false; failure: LauncherFailure };

/** 一次读取某个 agent 目录的配置；agentDir 缺省沿 SDK 口径。 */
export function readLauncherConfig(agentDir: string = getAgentDir()): LauncherConfig {
  const issues: ConfigIssue[] = [];
  const providers = readProviders(join(agentDir, MODELS_FILE), issues);
  const settings = readPiSettings(join(agentDir, PI_SETTINGS_FILE), issues);
  return { agentDir, providers, settings, issues };
}

/** provider + model 的成对解析结果。 */
export interface ProviderModelPair {
  provider: LauncherProvider;
  model: LauncherModel;
}

/**
 * 挑出要注入的 provider 与 model。
 *
 * providerId 缺省用 settings 的 `defaultProvider`；modelId 缺省用
 * `defaultModel`，两者都没有而 provider 恰好只挂一个模型时取那一个
 * （单模型 provider 无歧义，值得这个便利）。
 */
export function resolveProviderModel(
  config: LauncherConfig,
  providerId?: string,
  modelId?: string,
): Result<ProviderModelPair> {
  const pid = providerId ?? config.settings.defaultProvider;
  if (!pid) {
    return {
      ok: false,
      failure: { code: "no-default-provider", message: "没有指定 provider，settings.json 里也没有 defaultProvider" },
    };
  }
  const provider = config.providers.find((p) => p.id === pid);
  if (!provider) {
    return {
      ok: false,
      failure: {
        code: "provider-unknown",
        message: `models.json 里没有 provider「${pid}」`,
        detail: `已配置：${config.providers.map((p) => p.id).join(", ") || "（无）"}`,
      },
    };
  }
  const mid = modelId ?? config.settings.defaultModel ?? (provider.models.length === 1 ? provider.models[0]!.id : undefined);
  if (!mid) {
    return {
      ok: false,
      failure: { code: "no-default-model", message: `provider「${pid}」有多个模型，但没有指定要哪个` },
    };
  }
  const model = provider.models.find((m) => m.id === mid);
  if (!model) {
    return {
      ok: false,
      failure: {
        code: "model-unknown",
        message: `provider「${pid}」下没有模型「${mid}」`,
        detail: `已配置：${provider.models.map((m) => m.id).join(", ") || "（无）"}`,
      },
    };
  }
  return { ok: true, value: { provider, model } };
}

/** 模型的生效协议：模型级覆盖优先，退回 provider 级。 */
export function effectiveApi(provider: LauncherProvider, model: LauncherModel): LauncherApi | undefined {
  return model.api ?? provider.api;
}

/** 模型的生效端点：模型级覆盖优先，退回 provider 级。 */
export function effectiveBaseUrl(provider: LauncherProvider, model: LauncherModel): string | undefined {
  return model.baseUrl ?? provider.baseUrl;
}

/**
 * models.json 的宽容读取：文件缺失给空表（issues 里不记——没有自定义
 * provider 是正常状态），存在但读不了才记。返回的数组保序。
 */
function readProviders(path: string, issues: ConfigIssue[]): LauncherProvider[] {
  const raw = readJsonObject(path, issues, "models-json-unreadable");
  const table = raw?.["providers"];
  if (!table || typeof table !== "object" || Array.isArray(table)) {
    if (raw && (!table || typeof table !== "object")) {
      issues.push({ code: "field-ignored", path, detail: "providers 不是对象，当作没有自定义 provider" });
    }
    return [];
  }
  const providers: LauncherProvider[] = [];
  for (const [id, value] of Object.entries(table as Record<string, unknown>)) {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      issues.push({ code: "provider-skipped", path, detail: `provider「${id}」不是对象，跳过` });
      continue;
    }
    const entry = value as Record<string, unknown>;
    const models: LauncherModel[] = [];
    const listed = entry["models"];
    if (listed !== undefined && !Array.isArray(listed)) {
      issues.push({ code: "field-ignored", path, detail: `provider「${id}」的 models 不是数组，忽略` });
    } else if (Array.isArray(listed)) {
      for (const item of listed) {
        const model = readModel(item, path, id, issues);
        if (model) models.push(model);
      }
    }
    providers.push({
      id,
      ...stringField(entry, "name"),
      ...stringField(entry, "api"),
      ...stringField(entry, "baseUrl"),
      ...stringField(entry, "apiKey"),
      ...stringRecordField(entry, "headers", path, `provider「${id}」的 headers`, issues),
      models,
    });
  }
  return providers;
}

/** models 数组里的一个条目；没有 id 的条目丢弃并记 issue。 */
function readModel(item: unknown, path: string, providerId: string, issues: ConfigIssue[]): LauncherModel | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) {
    issues.push({ code: "model-skipped", path, detail: `provider「${providerId}」的某个模型条目不是对象，跳过` });
    return undefined;
  }
  const entry = item as Record<string, unknown>;
  const id = entry["id"];
  if (typeof id !== "string" || id.length === 0) {
    issues.push({ code: "model-skipped", path, detail: `provider「${providerId}」的某个模型没有 id，跳过` });
    return undefined;
  }
  return {
    id,
    ...stringField(entry, "name"),
    ...stringField(entry, "api"),
    ...stringField(entry, "baseUrl"),
    ...booleanField(entry, "reasoning"),
    ...numberField(entry, "contextWindow"),
    ...numberField(entry, "maxTokens"),
    ...stringRecordField(entry, "headers", path, `模型「${id}」的 headers`, issues),
    ...thinkingLevelMapField(entry, path, id, issues),
  };
}

/** thinkingLevelMap 只收认识档位上的字符串或 null，其余条目丢弃。 */
function thinkingLevelMapField(
  entry: Record<string, unknown>,
  path: string,
  modelId: string,
  issues: ConfigIssue[],
): { thinkingLevelMap?: LauncherModel["thinkingLevelMap"] } {
  const raw = entry["thinkingLevelMap"];
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    issues.push({ code: "field-ignored", path, detail: `模型「${modelId}」的 thinkingLevelMap 不是对象，忽略` });
    return {};
  }
  const map: Partial<Record<ThinkingLevel, string | null>> = {};
  for (const [level, value] of Object.entries(raw as Record<string, unknown>)) {
    if (value === null || typeof value === "string") {
      map[level as ThinkingLevel] = value;
    } else {
      issues.push({ code: "field-ignored", path, detail: `模型「${modelId}」thinkingLevelMap.${level} 不是字符串，忽略` });
    }
  }
  return Object.keys(map).length > 0 ? { thinkingLevelMap: map } : {};
}

/** settings.json 的宽容读取：缺失给空视图；坏文件才记 issue。 */
function readPiSettings(path: string, issues: ConfigIssue[]): PiSettingsView {
  const raw = readJsonObject(path, issues, "settings-unreadable");
  if (!raw) return {};
  const view: PiSettingsView = {};
  for (const key of ["defaultProvider", "defaultModel", "defaultThinkingLevel"] as const) {
    const value = raw[key];
    if (typeof value === "string" && value.length > 0) view[key] = value;
  }
  return view;
}

/** 文件读成一个对象；缺文件给 undefined（正常状态），坏文件记 issue。 */
function readJsonObject(
  path: string,
  issues: ConfigIssue[],
  code: "models-json-unreadable" | "settings-unreadable",
): Record<string, unknown> | undefined {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    issues.push({ code, path, detail: `JSON 解析失败：${error instanceof Error ? error.message : String(error)}` });
    return undefined;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    issues.push({ code, path, detail: "顶层不是 JSON 对象" });
    return undefined;
  }
  return parsed as Record<string, unknown>;
}

/** 提取一个非空字符串字段；字段存在但类型不对时记 issue。 */
function stringField(entry: Record<string, unknown>, key: string): { [k: string]: string } | {} {
  const value = entry[key];
  if (value === undefined) return {};
  if (typeof value === "string" && value.length > 0) return { [key]: value };
  return {};
}

/** 提取一个布尔 / 数值字段，类型不对就当没有。 */
function booleanField(entry: Record<string, unknown>, key: string): { [k: string]: boolean } | {} {
  const value = entry[key];
  return typeof value === "boolean" ? { [key]: value } : {};
}

function numberField(entry: Record<string, unknown>, key: string): { [k: string]: number } | {} {
  const value = entry[key];
  return typeof value === "number" && Number.isFinite(value) ? { [key]: value } : {};
}

/** 提取一个字符串到字符串的记录，类型不对记 issue。 */
function stringRecordField(
  entry: Record<string, unknown>,
  key: string,
  path: string,
  label: string,
  issues: ConfigIssue[],
): { [k: string]: Record<string, string> } | {} {
  const value = entry[key];
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    issues.push({ code: "field-ignored", path, detail: `${label}不是对象，忽略` });
    return {};
  }
  const out: Record<string, string> = {};
  for (const [name, headerValue] of Object.entries(value as Record<string, unknown>)) {
    if (typeof headerValue === "string") out[name] = headerValue;
  }
  return Object.keys(out).length > 0 ? { [key]: out } : {};
}

// ── 内置目录富化（github-copilot→claude 的地基） ─────────────────────

/**
 * pi-ai Model 的注入关心子集（结构化视图；不 import pi-ai 的类型面——
 * pi-ai 不是 pi-harness 的声明依赖）。
 */
interface CatalogModelShape {
  id: string;
  name?: string;
  api?: string;
  baseUrl?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
  headers?: Record<string, string>;
  thinkingLevelMap?: Partial<Record<ThinkingLevel, string | null>>;
}

/** 内置目录的查询面（ModelRuntime 驱动的生产实现 / 测试假目录共用）。 */
export interface BuiltinCatalog {
  models(providerId: string): LauncherModel[];
  /**
   * 已配置（凭据仓库里有条目）的 provider 全集——**含 models.json 之外的
   * 内置/动态目录 provider**（如 opencode-go：pi 登录后目录动态刷新落
   * models-store.json，models.json 里没有键）。enrich 用它合成 models.json
   * 缺席的 provider。按 zu 的凭据面（auth.json + models.json apiKey）这个
   * 集合才是可注入的诚实全集，env 来源的「已配置」合成出来也注不了。
   */
  configuredProviders(): readonly string[];
}

/**
 * ModelRuntime 驱动的生产目录：读 models.json + Pi 内置模型目录（含
 * github-copilot 的 anthropic-messages 模型与请求头）。默认不触发网络
 * （不传 refreshOnCreate）；创建失败向上抛，由 enrichLauncherConfig 兜。
 */
export async function productionCatalog(
  agentDir: string = getAgentDir(),
  authPath?: string,
): Promise<BuiltinCatalog> {
  const runtime = await ModelRuntime.create({
    authPath: authPath ?? join(agentDir, AUTH_FILE),
    modelsPath: join(agentDir, MODELS_FILE),
  });
  // 凭据仓库快照在创建期取一次（launcher 存活以秒计，陈旧可忽略）。
  const configured = new Set(
    (await runtime.listCredentials()).map((entry) => entry.providerId),
  );
  // create() 的本地目录刷新可能已触发后台 OAuth 刷新写回；launcher 进程很短，
  // 返回前等在途写入落盘，避免退出时丢掉轮换后的 refresh token。
  await runtime.settleCredentialWrites();
  return {
    models(providerId: string): LauncherModel[] {
      const models = runtime.getModels(providerId) as unknown as CatalogModelShape[];
      return models.map(toLauncherModel);
    },
    configuredProviders(): readonly string[] {
      return [...configured];
    },
  };
}

function toLauncherModel(m: CatalogModelShape): LauncherModel {
  const out: LauncherModel = { id: m.id };
  if (typeof m.name === "string" && m.name.length > 0) out.name = m.name;
  if (typeof m.api === "string") out.api = m.api;
  if (typeof m.baseUrl === "string" && m.baseUrl.length > 0) out.baseUrl = m.baseUrl;
  if (m.reasoning === true) out.reasoning = true;
  if (typeof m.contextWindow === "number" && Number.isFinite(m.contextWindow)) out.contextWindow = m.contextWindow;
  if (typeof m.maxTokens === "number" && Number.isFinite(m.maxTokens)) out.maxTokens = m.maxTokens;
  if (m.headers !== undefined && Object.keys(m.headers).length > 0) out.headers = m.headers;
  if (m.thinkingLevelMap !== undefined && Object.keys(m.thinkingLevelMap).length > 0) {
    out.thinkingLevelMap = m.thinkingLevelMap;
  }
  return out;
}

export interface EnrichOptions {
  /**
   * 目录来源：缺省 `productionCatalog(agentDir)`；显式 `false` 关闭富化
   * （测试），或注入假目录。
   */
  catalog?: BuiltinCatalog | false;
}

/**
 * 内置目录富化（始终访问 catalog，不设快路径——凭据仓库里有而 models.json
 * 缺席的 provider 也要靠它合成补入，见下）：
 *
 * 1. models.json 里 `models` 为空的 provider 按「用内置目录」理解（用户本机
 *    的 github-copilot 键就是这形态），从 ModelRuntime 补全模型清单（含各自
 *    的 baseUrl / headers / api，正是 OAuth 注 claude 需要的端点与请求头）；
 * 2. 凭据仓库里有而 models.json 缺席的 provider（内置/动态目录型，如
 *    opencode-go）合成补入；无目录模型的不合成。
 *
 * 目录不可用记 issue 不打断（自定义 provider 的注入不依赖内置目录）。
 * 无变化时返回原 config（identity 保留，调用方的引用相等判断依赖这一点，
 * 不要改成无条件新建对象）。
 */
export async function enrichLauncherConfig(
  config: LauncherConfig,
  options: EnrichOptions = {},
): Promise<LauncherConfig> {
  // 注意不能「全部 provider 都有 models 就快路径返回」：凭据仓库里有而
  // models.json 缺席的 provider（内置/动态目录型，如 opencode-go）也要靠
  // 目录补合成，必须先见到 catalog。
  let catalog: BuiltinCatalog | undefined;
  if (options.catalog === false) return config;
  if (options.catalog !== undefined) catalog = options.catalog;
  else {
    try {
      catalog = await productionCatalog(config.agentDir);
    } catch (error) {
      config.issues.push({
        code: "catalog-unavailable",
        path: join(config.agentDir, MODELS_FILE),
        detail: `内置模型目录不可用，空 models 的 provider 保持原样：${error instanceof Error ? error.message : String(error)}`,
      });
      return config;
    }
  }
  const providers = config.providers.map((provider) => {
    if (provider.models.length !== 0) return provider;
    const models = catalog!.models(provider.id);
    return models.length > 0 ? { ...provider, models } : provider;
  });
  // 凭据仓库里有而 models.json 缺席的 provider → 合成补入；无目录模型的
  // 不合成（不可注入，列出来只是噪音）。
  const known = new Set(providers.map((provider) => provider.id));
  for (const id of catalog!.configuredProviders()) {
    if (known.has(id)) continue;
    const models = catalog!.models(id);
    if (models.length > 0) providers.push({ id, models });
  }
  const changed =
    providers.length !== config.providers.length ||
    providers.some((provider, index) => provider !== config.providers[index]);
  return changed ? { ...config, providers } : config;
}

/** launch 关心的状态根（codex 假 CODEX_HOME 落在它下面），沿 settings.ts 口径。 */
export function launcherStateDir(agentDir: string = getAgentDir()): string {
  return zuStateDir(agentDir);
}
