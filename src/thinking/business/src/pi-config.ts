// pi-config（P3 泳道 K，模型来源）：读 Pi 配置真源（~/.pi/agent/{models.json,
// auth.json, settings.json}）→ 构建 agent 的 cfg{model, baseUrl, apiKey,
// contextWindow} + RouterConfig{routes, fallbacks}。
//
// Copyright courtesy：本模块语义 informed by @earendil-works/pi-coding-agent
// （MIT，https://github.com/earendil-works/pi）——models.json / auth.json /
// settings.json 的字段行为以 Pi SDK 的行为与 fixture 为参照做**独立实现**
// （clean-room：从行为出发写，不逐行 port 其表达式/结构）；署名 Pi SDK authors
// （Mario Zechner / Earendil Inc.）。漂移控制：tests/pi_config_diff_test.mjs 以
// Node 侧 Pi SDK 为参照对同一组 fixture 逐字段比对（见该文件的差分矩阵）。
//
// 覆盖缺口（如实记录，README 语义在测试矩阵断言）：
//   - 纳入三种标准 wire api：anthropic-messages / openai-completions / openai-responses
//     （与 engine:llm 的 wire 集合一致；其它 api 记 wire_dialect_unsupported skipped）。
//   - 内置 models catalog（Pi 自带 provider 目录）不纳入：models.json 的
//     modelOverrides-only provider（无 baseUrl/models）记 skipped。
//   - apiKey 只认 auth.json {type:"api", key}；OAuth（type:"oauth"，refresh 需
//     写 auth.json，与只读围栏冲突）与 "$ENV"/"!command" 插值（需 exec 面）
//     记缺口，对应 provider 的模型 hasKey=false 照常列出。
//   - settings 只读 defaultProvider/defaultModel 两键（settings-manager 全量
//     语义不纳入）。
//
// 缺省模型策略：settings.defaultProvider/defaultModel 可解析且命中 → 用之；
// 否则首个「有凭据」provider 的首个模型，再退首 provider 首模型。
// fallbacks（同 provider 兄弟模型，同 baseUrl/apiKey 语义安全，跨 provider 自动
// 降级易误花他人额度，刻意不做）。
//
// 纯函数 + 无 engine:* 依赖（bun/node 可直跑）——差分测试与 selftest 共用同一实现。
// key 不落任何输出面：模型清单/事件只带 hasKey 布尔，绝不带 key 值。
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

/** auth.json 条目：api key 形态 {type:"api_key", key}（兼容别名 "api"）/ OAuth（只识别不消费）。 */
interface PiAuthEntry {
  type?: string;
  key?: string;
}

interface PiSettings {
  defaultProvider?: string;
  defaultModel?: string;
}

// ── 输出面 ──

/** 模型清单项（ModelPicker 冻结契约字段 + hasKey/current 运维标注）。 */
export interface PickerModel {
  provider: string;
  id: string;
  name: string;
  contextWindow: number;
  reasoning: boolean;
  /** 该 provider 在 auth.json 有 {type:"api", key}（布尔，绝不含 key 值）。 */
  hasKey: boolean;
  /** 缺省模型（settings 可解析 or 首 provider 首模型策略）。 */
  current: boolean;
}

/** 路由键（虚拟模型名）→ 物理 route；wire 取 provider.api（三种标准 wire 之一）。 */
export type PiRoutes = Record<string, ModelRoute>;

/** 构建结果：ok=false 时 config 为空对象、error 说明原因（明确错误面，不抛异常）。 */
export interface ModelSourceResult {
  ok: boolean;
  error?: string;
  /** 注入 agent cfg 的键（agent.ts 消费：model/baseUrl/apiKey/contextWindow/virtualModels/fallbackModels）。 */
  config: Record<string, string>;
  /** 全量可选模型（含无凭据 provider，hasKey 标注）。 */
  models: PickerModel[];
  /** 未纳入的 provider 与原因（覆盖缺口的观测面）。 */
  skipped: Array<{ provider: string; reason: string }>;
  /** 缺省模型路由键（"provider/modelId"）。 */
  selected: string;
  /** 路由表（set_model 校验与 RouterConfig 同源）。 */
  routes: PiRoutes;
}

// 原型污染键：配置对象键出现时跳过（与 router.ts 同一口径）。
const UNSAFE_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

const SUPPORTED_WIRE_APIS: ReadonlySet<string> = new Set([
  "anthropic-messages",
  "openai-completions",
  "openai-responses",
]);
// Pi 缺省窗口/输出上限（models.json 未写字段时的行为参照）。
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

/**
 * 构建 Pi 模型来源（纯函数；损坏/缺失配置 → ok=false 错误面，绝不抛异常）。
 * 文本缺省传 ""（文件缺失）——models.json 缺失/损坏 → ok=false；auth/settings
 * 缺失可容忍（hasKey 全 false / 缺省策略退首 provider）。
 */
export function buildModelSource(
  modelsText: string,
  authText: string,
  settingsText: string,
): ModelSourceResult {
  const empty: ModelSourceResult = {
    ok: false,
    config: {},
    models: [],
    skipped: [],
    selected: "",
    routes: {},
  };
  if (modelsText.trim() === "") return { ...empty, error: "models_missing" };
  const parsed = parseJsonText(modelsText);
  if (parsed === null) return { ...empty, error: "models_parse_failed" };
  const providersDef = parsed.providers;
  if (!isRecord(providersDef)) return { ...empty, error: "providers_missing" };

  // auth.json：api key 表（type 为 "api_key"——真实 Pi auth.json 形态；兼容别名
  // "api"，且 key 非空）；OAuth 条目记 skipped 面。
  const auth = parseJsonText(authText);
  const apiKeys = new Map<string, string>();
  const oauthProviders = new Set<string>();
  if (auth !== null) {
    for (const [providerId, entry] of Object.entries(auth)) {
      if (!isRecord(entry) || UNSAFE_KEYS.has(providerId)) continue;
      if (entry.type === "oauth") {
        oauthProviders.add(providerId);
      } else if (
        (entry.type === "api_key" || entry.type === "api") &&
        typeof entry.key === "string" &&
        entry.key !== ""
      ) {
        apiKeys.set(providerId, entry.key);
      }
    }
  }

  // settings.json：缺省模型策略第一优先。
  const settings = parseJsonText(settingsText);

  const models: PickerModel[] = [];
  const routes: PiRoutes = {};
  const skipped: Array<{ provider: string; reason: string }> = [];
  const providerOrder: string[] = [];
  const modelOrder = new Map<string, PiModelDef[]>(); // 路由键 → 归一模型（保序）
  for (const [providerId, rawProvider] of Object.entries(providersDef)) {
    if (UNSAFE_KEYS.has(providerId)) continue;
    const provider = isRecord(rawProvider) ? (rawProvider as unknown as PiProviderDef) : ({} as PiProviderDef);
    const providerName =
      typeof provider.name === "string" && provider.name !== "" ? provider.name : providerId;
    if (provider.api === undefined || provider.api === "") {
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
      skipped.push({
        provider: providerId,
        reason: oauthProviders.has(providerId) ? "oauth_only" : "no_models",
      });
      continue;
    }
    providerOrder.push(providerId);
    const hasKey = apiKeys.has(providerId);
    for (const model of normalized) {
      const key = providerId + "/" + model.id;
      models.push({
        provider: providerId,
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: model.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
        reasoning: model.reasoning === true,
        hasKey,
        current: false,
      });
      modelOrder.set(key, normalized);
      // route 自带 baseUrl/apiKey（空 key 落 inherit cfg.apiKey 的既有语义——
      // 认证失败是诚实错误面，不静默成功）。
      const route: ModelRoute = {
        model: model.id,
        baseUrl: provider.baseUrl,
        wire: provider.api,
      };
      if (hasKey) route.apiKey = apiKeys.get(providerId);
      routes[key] = route;
    }
  }

  if (models.length === 0) return { ...empty, error: "no_usable_providers", skipped };

  // 缺省模型：settings 命中 → 首「有凭据」provider 首模型 → 首 provider 首模型。
  const firstWithKey = models.find((m) => m.hasKey);
  let selectedKey = "";
  const defProvider = typeof settings?.defaultProvider === "string" ? settings.defaultProvider : "";
  const defModel = typeof settings?.defaultModel === "string" ? settings.defaultModel : "";
  if (defProvider !== "" && defModel !== "" && routes[defProvider + "/" + defModel] !== undefined) {
    selectedKey = defProvider + "/" + defModel;
  } else if (firstWithKey !== undefined) {
    selectedKey = firstWithKey.provider + "/" + firstWithKey.id;
  } else {
    selectedKey = models[0].provider + "/" + models[0].id;
  }
  for (const model of models) model.current = model.provider + "/" + model.id === selectedKey;
  const selectedRoute = routes[selectedKey];
  const selectedProviderId = selectedKey.slice(0, selectedKey.indexOf("/"));
  const selectedModelDef = (modelOrder.get(selectedKey) ?? []).find(
    (m) => m.id === selectedRoute?.model,
  );

  // fallbacks：同 provider 兄弟模型（保序，排除选中项）。
  const siblings = (modelOrder.get(selectedKey) ?? [])
    .map((m) => selectedProviderId + "/" + m.id)
    .filter((k) => k !== selectedKey);

  const config: Record<string, string> = {
    model: selectedKey,
    baseUrl: typeof selectedRoute?.baseUrl === "string" ? selectedRoute.baseUrl : "",
    apiKey: apiKeys.get(selectedProviderId) ?? "",
    wire: typeof selectedRoute?.wire === "string" ? selectedRoute.wire : "anthropic-messages",
    contextWindow: String(selectedModelDef?.contextWindow ?? DEFAULT_CONTEXT_WINDOW),
    virtualModels: JSON.stringify(routes),
    fallbackModels: JSON.stringify(siblings),
  };
  return { ok: true, config, models, skipped, selected: selectedKey, routes };
}

/**
 * 从宿主注入的 cfg（globalThis.__config 的 piModelsJson/piAuthJson/piSettingsJson
 * 原文）构建并应用模型来源：写派生键回 __config（agent.ts 顶层消费）。优先级语义：
 * 宿主注入 piModelsJson = 宿主声明「Pi 配置为模型真源」→ 派生键**恒覆盖**既有
 * cfg.model/baseUrl/apiKey（CLI/env 的缺省值不挡真源；宿主不注入 piModelsJson 时
 * 这些键照旧生效——无 Pi 来源场景零行为变化）。
 * 返回 null = 宿主未注入（非 Pi 来源场景，静默跳过）；错误结果不写 config。
 */
export function bootstrapModelSource(): ModelSourceResult | null {
  const cfg = (globalThis as { __config?: Record<string, string | undefined> }).__config ?? {};
  const modelsText = cfg.piModelsJson ?? "";
  if (modelsText === "") return null;
  const result = buildModelSource(modelsText, cfg.piAuthJson ?? "", cfg.piSettingsJson ?? "");
  if (result.ok) {
    for (const key of ["model", "baseUrl", "apiKey", "wire", "contextWindow", "virtualModels", "fallbackModels"] as const) {
      cfg[key] = result.config[key];
    }
  }
  return result;
}
