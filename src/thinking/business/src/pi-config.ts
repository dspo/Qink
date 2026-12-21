// pi-config（P3 泳道 K，模型来源）：读 Pi 配置真源（~/.pi/agent/{models.json,
// auth.json, settings.json, models-store.json}）→ 构建 agent 的 cfg{model, baseUrl,
// apiKey, contextWindow} + RouterConfig{routes, fallbacks} + 模型清单元信息。
//
// Copyright courtesy：本模块语义 informed by @earendil-works/pi-coding-agent
// （MIT，https://github.com/earendil-works/pi）——models.json / auth.json /
// settings.json 的字段行为以 Pi SDK 的行为与 fixture 为参照做**独立实现**
// （clean-room：从行为出发写，不逐行 port 其表达式/结构）；署名 Pi SDK authors
// （Mario Zechner / Earendil Inc.）。漂移控制：tests/pi_config_diff_test.mjs 以
// Node 侧 Pi SDK 为参照对同一组 fixture 逐字段比对（见该文件的差分矩阵）。
//
// 输入面（两份 Pi 配置源 + 组合构建）：
//   - models.json：用户自建 provider（api + baseUrl + models 齐全）与 modelOverrides。
//   - models-store.json：Pi 内置/动态目录（provider → models[]，每模型自带 api/baseUrl）。
//   - auth.json：api_key / api（key）与 oauth（access，bearer 鉴权）凭据。
//   - settings.json：defaultProvider / defaultModel 缺省模型策略。
//
// 覆盖缺口（如实记录，README 语义在测试矩阵断言）：
//   - 纳入三种标准 wire api：anthropic-messages / openai-completions / openai-responses
//     （与 engine:llm 的 wire 集合一致；其它 api 记 wire_dialect_unsupported skipped）。
//   - models.json 中 api+baseUrl+models 齐全的自建 provider 沿用既有语义；models.json
//     未完整定义的 provider 若 models-store.json 有目录则取 store 模型（store 逐模型
//     自带 api/baseUrl/contextWindow/maxTokens/reasoning；models.json 的 modelOverrides
//     仍可覆盖 name/reasoning/contextWindow/maxTokens）。
//   - apiKey 认 auth.json {type:"api_key"|"api", key} 与 {type:"oauth", access}
//     （oauth 有 access → route.apiKey=access 且 route.auth="bearer"）；"$ENV"/"!command"
//     插值（需 exec 面）仍为缺口，对应 provider 的模型 hasKey=false 照常列出。
//   - settings 只读 defaultProvider/defaultModel 两键（settings-manager 全量语义不纳入）。
//
// 缺省模型策略：settings.defaultProvider/defaultModel 可解析且命中 → 用之；
// 否则首个「有凭据」provider 的首个模型，再退首 provider 首模型。
// fallbacks（同 provider 兄弟模型，同 baseUrl/apiKey 语义安全，跨 provider 自动
// 降级易误花他人额度，刻意不做）。
//
// 纯函数 buildModelSource/buildPiCatalog 无 engine:* 依赖（bun/node 可直跑；差分测试与
// selftest 共用同一实现）；bootstrapModelSource 经 engine:granted 读取 cfg.piAgentDir
// 下文件（宿主授予的只读配置面；harness 运行时走引擎原生模块；bun 直跑测试时经
// business/tsconfig.json paths 映射到 engine-fs-bun-shim.ts 的 node:fs 最小实现）。
// key 不落任何输出面：模型清单/事件只带 hasKey 布尔，绝不带 key 值。
import { read } from "engine:granted";
import type { ModelRoute, RouterConfig } from "./router.js";

// ── 输入面（thinkingjs 侧形状；与 Pi 配置文件字段同名同义） ──

/** models.json 的 model 条目（本实现消费的字段子集）。 */
interface PiModelDef {
  id: string;
  name?: string;
  reasoning?: boolean;
  contextWindow?: number;
  maxTokens?: number;
}

/** models.json 的 provider 条目（本实现消费的字段子集）。 */
interface PiProviderDef {
  name?: string;
  api?: string;
  baseUrl?: string;
  models?: PiModelDef[];
  modelOverrides?: Record<string, PiModelDef>;
}

interface PiModelsJson {
  providers?: Record<string, PiProviderDef>;
}

/** auth.json 条目：api key 形态 {type:"api_key", key}（兼容别名 "api"）/ OAuth（access 可作 bearer）。 */
interface PiAuthEntry {
  type?: string;
  key?: string;
  access?: string;
}

interface PiSettings {
  defaultProvider?: string;
  defaultModel?: string;
}

/** models-store.json 的 provider 条目（本实现消费的 models 字段子集）。 */
interface PiStoreProviderDef {
  models?: unknown[];
}

/** 组合构建输入：四份配置文本（缺失/读取失败按 ""）。 */
export interface PiCatalogInput {
  modelsText: string;
  authText: string;
  settingsText: string;
  storeText?: string;
}

// ── 输出面 ──

/** 模型清单项（ModelPicker 冻结契约字段 + hasKey/current 运维标注）。 */
export interface PickerModel {
  provider: string;
  id: string;
  name: string;
  /** provider 展示名（来源：zu 帧 providerName / Pi models.json provider.name / OpenCode 固定 label）。 */
  providerName?: string;
  contextWindow: number;
  reasoning: boolean;
  /** 该 provider 有凭据（api_key 或 oauth access；布尔，绝不含 key 值）。 */
  hasKey: boolean;
  /** 输入模态（OpenCode 目录 modalities.input 透传，如 ["text","image"]）；Pi 源目录无此元数据，缺省视为纯文本。 */
  input?: string[];
  /** 缺省模型（settings 可解析 or 首 provider 首模型策略）。 */
  current: boolean;
}

/** 组合构建的 item 元信息（PickerModel + maxTokens；get_models 路由 join 用）。 */
export interface PiCatalogItem extends PickerModel {
  maxTokens: number;
}

/** 路由键（虚拟模型名）→ 物理 route；wire 取 provider/model 的 api（三种标准 wire 之一）。 */
export type PiRoutes = Record<string, ModelRoute>;

/** 构建结果：ok=false 时 config 为空对象、error 说明原因（明确错误面，不抛异常）。 */
export interface ModelSourceResult {
  ok: boolean;
  error?: string;
  /** 注入 agent cfg 的键（agent.ts 消费：model/baseUrl/apiKey/contextWindow/virtualModels/fallbackModels）。 */
  config: Record<string, string>;
  /** 全量可选模型（含无凭据 provider，hasKey 标注）。 */
  models: PickerModel[];
  /** 未纳入的 provider/model 与原因（覆盖缺口/无路由材料的观测面）。 */
  skipped: Array<{ provider: string; reason: string }>;
  /** 缺省模型路由键（"provider/modelId"）。 */
  selected: string;
  /** 路由表（set_model 校验与 RouterConfig 同源）。 */
  routes: PiRoutes;
}

/** 组合构建结果：既有 ModelSourceResult + items 元信息（含 maxTokens）。 */
export interface PiCatalogResult extends ModelSourceResult {
  items: PiCatalogItem[];
}

// 原型污染键：配置对象键出现时跳过（与 router.ts 同一口径）。
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

// Thinking 源独占的 provider id（OpenCode Go / Zen）：Pi 源必须跳过，避免两源路由键
// 相交（同一虚拟键互相覆盖）与 activeRoute 运行中被替换。
const THINKING_OWNED_PROVIDERS: ReadonlySet<string> = new Set(["opencode-go", "opencode"]);

export function isThinkingOwnedProvider(providerId: string): boolean {
  return THINKING_OWNED_PROVIDERS.has(providerId);
}

const SUPPORTED_WIRE_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
]);
// Pi 缺省窗口/输出上限（models.json / models-store.json 未写字段时的行为参照）。
const DEFAULT_CONTEXT_WINDOW = 128000;
const DEFAULT_MAX_TOKENS = 16384;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读配置文件文本 → 解析对象；BOM 容忍；解析失败返回 null（错误面由调用方给）。 */
function parseJsonText(text: string): Record<string, unknown> | null {
  let content = text;
  if (content.startsWith("\uFEFF")) content = content.slice(1);
  try {
    const parsed: unknown = JSON.parse(content);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

// 正数字段归一：非正/非数字 → 缺省。
function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

// 模型条目归一 + modelOverrides 浅覆盖（同 id 字段覆盖；无 override 的内置目录
// 模型不在 custom providers 面内——覆盖缺口见文件头）。
function normalizeModels(provider: PiProviderDef): PiModelDef[] {
  const overrides = isRecord(provider.modelOverrides) ? provider.modelOverrides : {};
  const models: PiModelDef[] = [];
  for (const raw of Array.isArray(provider.models) ? provider.models : []) {
    if (!isRecord(raw)) continue;
    const id = typeof raw.id === "string" ? raw.id.trim() : "";
    if (id === "" || UNSAFE_KEYS.has(id)) continue;
    const contextWindow = positiveNumber(raw.contextWindow, DEFAULT_CONTEXT_WINDOW);
    const maxTokens = positiveNumber(raw.maxTokens, DEFAULT_MAX_TOKENS);
    let name = typeof raw.name === "string" && raw.name !== "" ? raw.name : id;
    let reasoning = raw.reasoning === true;
    const override = overrides[id];
    if (isRecord(override)) {
      if (typeof override.name === "string" && override.name !== "") name = override.name;
      if (typeof override.reasoning === "boolean") reasoning = override.reasoning;
    }
    models.push({
      id,
      name,
      reasoning,
      contextWindow: isRecord(override) ? positiveNumber(override.contextWindow, contextWindow) : contextWindow,
      maxTokens: isRecord(override) ? positiveNumber(override.maxTokens, maxTokens) : maxTokens,
    });
  }
  return models;
}

interface PiAuthTables {
  apiKeys: Map<string, string>;
  oauthAccess: Map<string, string>;
  oauthProviders: Set<string>;
}

// auth.json：api key 表（type "api_key" 真实形态；兼容别名 "api"）；OAuth 仅在有
// access 时消费为 bearer 凭据（refresh 需写 auth.json，与只读围栏冲突，不做）。
function parseAuthTables(authText: string): PiAuthTables {
  const apiKeys = new Map<string, string>();
  const oauthAccess = new Map<string, string>();
  const oauthProviders = new Set<string>();
  const auth = parseJsonText(authText);
  if (auth === null) return { apiKeys, oauthAccess, oauthProviders };
  for (const [providerId, entry] of Object.entries(auth)) {
    if (!isRecord(entry) || UNSAFE_KEYS.has(providerId)) continue;
    const typed = entry as unknown as PiAuthEntry;
    if (typed.type === "oauth") {
      oauthProviders.add(providerId);
      if (typeof typed.access === "string" && typed.access !== "") {
        oauthAccess.set(providerId, typed.access);
      }
    } else if (
      (typed.type === "api_key" || typed.type === "api") &&
      typeof typed.key === "string" &&
      typed.key !== ""
    ) {
      apiKeys.set(providerId, typed.key);
    }
  }
  return { apiKeys, oauthAccess, oauthProviders };
}

function providerHasCredential(providerId: string, auth: PiAuthTables): boolean {
  return auth.apiKeys.has(providerId) || auth.oauthAccess.has(providerId);
}

// route 鉴权字段：api_key 优先；否则 oauth access → apiKey=access + auth="bearer"
// （anthropic wire 的 bearer 走 Authorization 头，见 providers/wire.ts headersForWire）。
function applyRouteAuth(route: ModelRoute, providerId: string, auth: PiAuthTables): void {
  const key = auth.apiKeys.get(providerId);
  if (key !== undefined) {
    route.apiKey = key;
    return;
  }
  const access = auth.oauthAccess.get(providerId);
  if (access !== undefined) {
    route.apiKey = access;
    route.auth = "bearer";
  }
}

/**
 * 组合构建 Pi 模型目录：models.json 自建 provider + models-store.json 内置/动态
 * 目录（models.json 未完整定义者）→ routes + items 元信息 + 缺省策略 + cfg 派生键。
 * 纯函数：损坏/缺失配置 → ok=false 错误面，绝不抛异常（文本缺省 "" 表示文件缺失）。
 */
export function buildPiCatalog(input: PiCatalogInput): PiCatalogResult {
  const empty = (
    error: string,
    skipped: Array<{ provider: string; reason: string }> = [],
  ): PiCatalogResult => ({
    ok: false,
    error,
    config: {},
    models: [],
    items: [],
    skipped,
    selected: "",
    routes: {},
  });
  const modelsText = input.modelsText;
  const storeText = input.storeText ?? "";
  if (modelsText.trim() === "") return empty("models_missing");
  const parsed = parseJsonText(modelsText);
  if (parsed === null) return empty("models_parse_failed");
  const providersDef = parsed.providers;
  if (!isRecord(providersDef)) return empty("providers_missing");

  const auth = parseAuthTables(input.authText);
  const settings = parseJsonText(input.settingsText) as PiSettings | null;
  const store = parseJsonText(storeText);

  const items: PiCatalogItem[] = [];
  const routes: PiRoutes = {};
  const skipped: Array<{ provider: string; reason: string }> = [];
  const providerModels = new Map<string, string[]>(); // providerId → 路由键（保序）
  const consumedStore = new Set<string>();
  const skippedOwned = new Set<string>();
  const skipThinkingOwned = (providerId: string): boolean => {
    if (!isThinkingOwnedProvider(providerId)) return false;
    if (!skippedOwned.has(providerId)) {
      skippedOwned.add(providerId);
      skipped.push({ provider: providerId, reason: "source_owned:thinking" });
    }
    return true;
  };

  const addRoute = (
    providerId: string,
    model: PiModelDef,
    baseUrl: string,
    api: string,
    providerName: string,
  ): void => {
    const key = providerId + "/" + model.id;
    if (routes[key] !== undefined) return; // 重名模型保序去重
    const contextWindow = model.contextWindow ?? DEFAULT_CONTEXT_WINDOW;
    const maxTokens = model.maxTokens ?? DEFAULT_MAX_TOKENS;
    const route: ModelRoute = {
      model: model.id,
      baseUrl,
      wire: api,
      contextWindow,
    };
    applyRouteAuth(route, providerId, auth);
    routes[key] = route;
    const item: PiCatalogItem = {
      provider: providerId,
      id: model.id,
      name: model.name ?? model.id,
      contextWindow,
      reasoning: model.reasoning === true,
      maxTokens,
      hasKey: providerHasCredential(providerId, auth),
      current: false,
    };
    if (providerName !== "") item.providerName = providerName;
    items.push(item);
    let keys = providerModels.get(providerId);
    if (keys === undefined) {
      keys = [];
      providerModels.set(providerId, keys);
    }
    keys.push(key);
  };

  // models-store provider：逐模型取 {baseUrl, api, contextWindow, maxTokens, reasoning}；
  // wire=api（不支持的 api 跳过并计入 skipped）；auth 同自建 provider。
  const addStoreProvider = (
    providerId: string,
    rawStoreProvider: unknown,
    overrides: Record<string, unknown>,
    providerName: string,
  ): void => {
    if (skipThinkingOwned(providerId)) return;
    const before = skipped.length;
    if (!isRecord(rawStoreProvider)) {
      skipped.push({ provider: providerId, reason: "no_models" });
      return;
    }
    const storeProvider = rawStoreProvider as PiStoreProviderDef;
    const rawModels = Array.isArray(storeProvider.models) ? storeProvider.models : [];
    if (rawModels.length === 0) {
      skipped.push({ provider: providerId, reason: "no_models" });
      return;
    }
    let added = 0;
    for (const raw of rawModels) {
      if (!isRecord(raw)) continue;
      const id = typeof raw.id === "string" ? raw.id.trim() : "";
      if (id === "" || UNSAFE_KEYS.has(id)) continue;
      const api = typeof raw.api === "string" ? raw.api.trim() : "";
      if (api === "") {
        skipped.push({ provider: providerId, reason: "no_api" });
        continue;
      }
      if (!SUPPORTED_WIRE_APIS.has(api)) {
        skipped.push({ provider: providerId, reason: "wire_dialect_unsupported:" + api });
        continue;
      }
      const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim() : "";
      if (baseUrl === "") {
        skipped.push({ provider: providerId, reason: "no_base_url" });
        continue;
      }
      let name = typeof raw.name === "string" && raw.name !== "" ? raw.name : id;
      let reasoning = raw.reasoning === true;
      let contextWindow = positiveNumber(raw.contextWindow, DEFAULT_CONTEXT_WINDOW);
      let maxTokens = positiveNumber(raw.maxTokens, DEFAULT_MAX_TOKENS);
      const override = overrides[id];
      if (isRecord(override)) {
        if (typeof override.name === "string" && override.name !== "") name = override.name;
        if (typeof override.reasoning === "boolean") reasoning = override.reasoning;
        contextWindow = positiveNumber(override.contextWindow, contextWindow);
        maxTokens = positiveNumber(override.maxTokens, maxTokens);
      }
      const key = providerId + "/" + id;
      if (routes[key] !== undefined) continue;
      addRoute(providerId, { id, name, reasoning, contextWindow, maxTokens }, baseUrl, api, providerName);
      added++;
    }
    if (added === 0 && skipped.length === before) {
      skipped.push({ provider: providerId, reason: "no_models" });
    }
  };

  // ① models.json 自建 provider（沿用既有语义：api+baseUrl+models 齐全者）。
  for (const [providerId, rawProvider] of Object.entries(providersDef)) {
    if (UNSAFE_KEYS.has(providerId)) continue;
    if (skipThinkingOwned(providerId)) continue;
    const provider = isRecord(rawProvider) ? (rawProvider as unknown as PiProviderDef) : ({} as PiProviderDef);
    const providerName = typeof provider.name === "string" ? provider.name.trim() : "";
    const overrides = isRecord(provider.modelOverrides) ? provider.modelOverrides : {};
    const hasStore = store !== null && Object.prototype.hasOwnProperty.call(store, providerId);
    if (provider.api === undefined || provider.api === "") {
      // models.json 未完整定义（如 modelOverrides-only）：store 有目录则用 store。
      if (hasStore) {
        consumedStore.add(providerId);
        addStoreProvider(providerId, (store as Record<string, unknown>)[providerId], overrides, providerName);
        continue;
      }
      skipped.push({ provider: providerId, reason: "no_api" });
      continue;
    }
    if (!SUPPORTED_WIRE_APIS.has(provider.api)) {
      skipped.push({ provider: providerId, reason: "wire_dialect_unsupported:" + provider.api });
      continue;
    }
    if (typeof provider.baseUrl !== "string" || provider.baseUrl === "") {
      skipped.push({ provider: providerId, reason: "no_base_url" });
      continue;
    }
    const normalized = normalizeModels(provider);
    if (normalized.length === 0) {
      if (hasStore) {
        consumedStore.add(providerId);
        addStoreProvider(providerId, (store as Record<string, unknown>)[providerId], overrides, providerName);
        continue;
      }
      skipped.push({
        provider: providerId,
        reason: auth.oauthProviders.has(providerId) ? "oauth_only" : "no_models",
      });
      continue;
    }
    for (const model of normalized) {
      addRoute(providerId, model, provider.baseUrl, provider.api, providerName);
    }
  }

  // ② models-store.json provider（models.json 未定义/未完整定义者）。
  if (store !== null) {
    for (const [providerId, rawStoreProvider] of Object.entries(store)) {
      if (UNSAFE_KEYS.has(providerId) || consumedStore.has(providerId)) continue;
      if (Object.prototype.hasOwnProperty.call(providersDef, providerId)) continue;
      if (skipThinkingOwned(providerId)) continue;
      const rawProvider = providersDef[providerId];
      const providerName =
        isRecord(rawProvider) && typeof (rawProvider as PiProviderDef).name === "string"
          ? ((rawProvider as PiProviderDef).name as string).trim()
          : "";
      const overrides =
        isRecord(rawProvider) && isRecord((rawProvider as PiProviderDef).modelOverrides)
          ? ((rawProvider as PiProviderDef).modelOverrides as Record<string, unknown>)
          : {};
      addStoreProvider(providerId, rawStoreProvider, overrides, providerName);
    }
  }

  if (items.length === 0) return empty("no_usable_providers", skipped);

  // 缺省模型：settings 命中 → 首「有凭据」provider 首模型 → 首 provider 首模型。
  const firstWithKey = items.find((m) => m.hasKey);
  let selectedKey = "";
  const defProvider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider : "";
  const defModel = typeof settings?.defaultModel === "string" ? settings.defaultModel : "";
  if (defProvider !== "" && defModel !== "" && routes[defProvider + "/" + defModel] !== undefined) {
    selectedKey = defProvider + "/" + defModel;
  } else if (firstWithKey !== undefined) {
    selectedKey = firstWithKey.provider + "/" + firstWithKey.id;
  } else {
    selectedKey = items[0].provider + "/" + items[0].id;
  }
  for (const item of items) item.current = item.provider + "/" + item.id === selectedKey;
  const selectedRoute = routes[selectedKey];
  const selectedProviderId = selectedKey.slice(0, selectedKey.indexOf("/"));
  const selectedItem = items.find((m) => m.provider + "/" + m.id === selectedKey);

  // fallbacks：同 provider 兄弟模型（保序，排除选中项）。
  const siblings = (providerModels.get(selectedProviderId) ?? []).filter((k) => k !== selectedKey);

  const config: Record<string, string> = {
    model: selectedKey,
    baseUrl: typeof selectedRoute?.baseUrl === "string" ? selectedRoute.baseUrl : "",
    apiKey:
      typeof selectedRoute?.apiKey === "string"
        ? selectedRoute.apiKey
        : auth.apiKeys.get(selectedProviderId) ?? "",
    wire: typeof selectedRoute?.wire === "string" ? selectedRoute.wire : "anthropic-messages",
    contextWindow: String(selectedItem?.contextWindow ?? selectedRoute?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
    virtualModels: JSON.stringify(routes),
    fallbackModels: JSON.stringify(siblings),
  };
  const models: PickerModel[] = items.map((item) => ({
    provider: item.provider,
    id: item.id,
    name: item.name,
    contextWindow: item.contextWindow,
    reasoning: item.reasoning,
    hasKey: item.hasKey,
    current: item.current,
  }));
  return { ok: true, config, models, items, skipped, selected: selectedKey, routes };
}

/**
 * 构建 Pi 模型来源（纯函数；损坏/缺失配置 → ok=false 错误面，绝不抛异常）。
 * 文本缺省传 ""（文件缺失）——models.json 缺失/损坏 → ok=false；auth/settings
 * 缺失可容忍（hasKey 全 false / 缺省策略退首 provider）。
 * 语义与签名保持既有（models-store.json 不参与；组合构建走 buildPiCatalog）。
 */
export function buildModelSource(
  modelsText: string,
  authText: string,
  settingsText: string,
): ModelSourceResult {
  const catalog = buildPiCatalog({ modelsText, authText, settingsText, storeText: "" });
  const result: ModelSourceResult = {
    ok: catalog.ok,
    config: catalog.config,
    models: catalog.models,
    skipped: catalog.skipped,
    selected: catalog.selected,
    routes: catalog.routes,
  };
  if (catalog.error !== undefined) result.error = catalog.error;
  return result;
}

// ── 运行时文件读取（engine:granted：宿主授予只读配置面；缺失/不可读返回 ""） ──
function readConfigText(path: string): string {
  try {
    return read(path);
  } catch {
    return ""; // 文件缺失/不可读 → ""（错误面由 buildPiCatalog 给）
  }
}

function joinPath(dir: string, name: string): string {
  return dir.endsWith("/") ? dir + name : dir + "/" + name;
}

/**
 * 从宿主注入的 cfg.piAgentDir 经 engine:granted 读四个 Pi 配置文件（models.json /
 * auth.json / settings.json / models-store.json；缺失/读取失败按 ""），调组合构建
 * buildPiCatalog，并把派生键写回 __config（agent.ts 顶层消费）。优先级语义：
 * 宿主注入 piAgentDir = 宿主声明「Pi 配置为模型真源」→ 派生键**恒覆盖**既有
 * cfg.model/baseUrl/apiKey（CLI/env 的缺省值不挡真源；cfg.piAgentDir 缺失/为空时
 * 静默跳过返回 null——无 Pi 来源场景零行为变化）。错误结果不写 config。
 * 注意：piAgentDir 存在但 models.json 缺失 → buildPiCatalog 返回 models_missing
 * 错误面（ok:false + error，不崩）。
 */
export function bootstrapModelSource(): PiCatalogResult | null {
  const cfg = (globalThis as { __config?: Record<string, string | undefined> }).__config ?? {};
  const piAgentDir = typeof cfg.piAgentDir === "string" ? cfg.piAgentDir.trim() : "";
  if (piAgentDir === "") return null;
  const result = buildPiCatalog({
    modelsText: readConfigText(joinPath(piAgentDir, "models.json")),
    authText: readConfigText(joinPath(piAgentDir, "auth.json")),
    settingsText: readConfigText(joinPath(piAgentDir, "settings.json")),
    storeText: readConfigText(joinPath(piAgentDir, "models-store.json")),
  });
  if (result.ok) {
    for (const key of ["model", "baseUrl", "apiKey", "wire", "contextWindow", "virtualModels", "fallbackModels"] as const) {
      cfg[key] = result.config[key];
    }
  }
  return result;
}