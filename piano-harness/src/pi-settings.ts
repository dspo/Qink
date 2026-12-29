/**
 * pi 用户设置（<agentDir>/settings.json）与目录实况诊断。
 *
 * - `readPiSettings(dir)`：只取 pi CLI 约定的三个字符串默认项
 *   （defaultProvider / defaultModel / defaultThinkingLevel）；文件缺失不算
 *   错误，JSON 坏 / 顶层结构坏记录 error，绝不抛——与 credentials.ts 的
 *   models.json 同一口径。
 * - `resolveUserDefaults(settings, models)`：把 settings 默认对照模型目录
 *   解析成会话创建的用户默认；defaultModel 不在目录 → 不给 model，报告
 *   `modelMissing: true` 说明原因。thinkingLevel 只收 durable/pi-ai 的
 *   合法档位（Unknown 档位按未配置处理，报告里仍留原值）。
 * - `buildCatalogReport(...)`：models.list 的 `report` 字段（契约 §4）——
 *   agentDir、auth.json 实况 + 有凭据的 provider 清单、models.json 装载
 *   结果、settings 解析报告；传了 Models 再带 classifier 模型面
 *   （`classifiers: { count, providers[] }`）。Models 注入（测试）时
 *   `injected: true`，其余字段仍按 agentDir 实况如实报告。
 */

import { access, constants, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type { ClassifierApi, ClassifierModel, CredentialStore, ModelThinkingLevel, Models } from "@earendil-works/pi-ai";
import type { LoadedModelsConfig } from "./credentials";

/** settings.json 报告：路径、存在性、坏文件 error、三个字符串默认项。 */
export interface PiSettingsReport {
  path: string;
  exists: boolean;
  /** 文件读不到（非缺失）/ JSON 坏 / 顶层结构坏时的说明；在场时不给默认项。 */
  error?: string;
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  /** settings 声明了默认模型但没解析出 userDefaults.model（目录没有或字段不全）。 */
  modelMissing?: boolean;
}

/** auth.json 实况报告。 */
export interface AuthReport {
  path: string;
  exists: boolean;
  readable: boolean;
  /** 凭据清单读取失败（如 auth.json 不是合法 JSON）时的说明。 */
  error?: string;
  /** 有凭据的 provider id（credentials.list()）。 */
  providers: string[];
}

/** models.json 实况报告（自建模式带装载 error/warnings）。 */
export interface ModelsJsonReport {
  path: string;
  exists: boolean;
  error?: string;
  warnings: string[];
}

/** 目录里的 classifier 模型面（report.classifiers，契约 §4）：数量与所属 provider。 */
export interface ClassifiersReport {
  count: number;
  providers: string[];
}

/** models.list 的 `report`（契约 §4）：agentDir 实况诊断，供宿主 UI 说明「为什么没有可用模型」。 */
export interface CatalogReport {
  agentDir: string;
  /** true = Models 由调用方注入（测试形态）；其余字段仍按 agentDir 实况报告。 */
  injected?: boolean;
  auth: AuthReport;
  modelsJson: ModelsJsonReport;
  settings: PiSettingsReport;
  /**
   * 目录里可用的 classifier 模型面（鉴权已配置才算可用；Models 未传入时缺席）。
   * classifier 不进 getModels（chat 视图 / models.list / ModelPicker），宿主从
   * 这里读分类器装载实况。
   */
  classifiers?: ClassifiersReport;
}

/** 用户默认：pi settings 解析产物；会话创建未显式给 model/thinkingLevel 时应用。 */
export interface UserDefaults {
  /** 默认模型（settings 的 defaultProvider/defaultModel，且模型在目录里）。 */
  model?: { provider: string; modelId: string };
  /** 默认思考档位（settings 的 defaultThinkingLevel，合法档位才收）。 */
  thinkingLevel?: string;
  /** "settings" = 有生效默认；"none" = 无（文件缺、没配、没解析出）。 */
  source: "settings" | "none";
}

/** durable/pi-ai 的 ModelThinkingLevel 取值域（settings 默认的合法性判据）。 */
const MODEL_THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "max", "xhigh"];

function isModelThinkingLevel(value: string): value is ModelThinkingLevel {
  return (MODEL_THINKING_LEVELS as readonly string[]).includes(value);
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 读字符串默认项：null / 非字符串一律当缺省（容忍缺失）。 */
function stringField(entry: Record<string, unknown>, key: string): string | undefined {
  const value = entry[key];
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** 装载 <dir>/settings.json 的三个字符串默认项。文件缺失不是错误；坏文件报告 error，绝不抛。 */
export async function readPiSettings(dir: string): Promise<PiSettingsReport> {
  const path = join(dir, "settings.json");
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return { path, exists: false };
    return { path, exists: true, error: `无法读取 settings.json：${String(error)}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    return {
      path,
      exists: true,
      error: `settings.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!isRecord(parsed)) return { path, exists: true, error: "settings.json 顶层必须是对象" };
  return {
    path,
    exists: true,
    ...(stringField(parsed, "defaultProvider") !== undefined
      ? { defaultProvider: stringField(parsed, "defaultProvider") }
      : {}),
    ...(stringField(parsed, "defaultModel") !== undefined ? { defaultModel: stringField(parsed, "defaultModel") } : {}),
    ...(stringField(parsed, "defaultThinkingLevel") !== undefined
      ? { defaultThinkingLevel: stringField(parsed, "defaultThinkingLevel") }
      : {}),
  };
}

/**
 * settings 默认对照模型目录解析成用户默认。defaultProvider/defaultModel 都在
 * 且该模型在目录（models.getModels(provider) 含 modelId）才给 `model`；声明了
 * 默认模型却没解析出 → 报告副本带 `modelMissing: true`。thinkingLevel 只收
 * 合法档位（原值仍留在报告里）。返回的 settings 是（可能加了 modelMissing 的）
 * 报告副本，调用方直接放进 CatalogReport。
 */
export function resolveUserDefaults(
  settings: PiSettingsReport,
  models: Models,
): { userDefaults: UserDefaults; settings: PiSettingsReport } {
  const provider = settings.defaultProvider;
  const modelId = settings.defaultModel;
  let model: { provider: string; modelId: string } | undefined;
  if (provider !== undefined && modelId !== undefined) {
    const known = models.getModels(provider).some((candidate) => candidate.id === modelId);
    if (known) model = { provider, modelId };
  }
  const thinkingLevel =
    settings.defaultThinkingLevel !== undefined && isModelThinkingLevel(settings.defaultThinkingLevel)
      ? settings.defaultThinkingLevel
      : undefined;
  const userDefaults: UserDefaults = {
    ...(model !== undefined ? { model } : {}),
    ...(thinkingLevel !== undefined ? { thinkingLevel } : {}),
    source: model !== undefined || thinkingLevel !== undefined ? "settings" : "none",
  };
  const enrichedSettings = model === undefined && modelId !== undefined ? { ...settings, modelMissing: true } : settings;
  return { userDefaults, settings: enrichedSettings };
}

export interface CatalogReportInput {
  agentDir: string;
  /** Models 为注入形态时置 true。 */
  injected?: boolean;
  credentials: CredentialStore;
  /** 自建模式的 models.json 装载结果；注入模式（未装载）为 undefined。 */
  modelsJson?: LoadedModelsConfig;
  settings: PiSettingsReport;
  /** 传入 Models 才计算 report.classifiers（diagnostics 需要目录实况）。 */
  models?: Models;
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** auth.json 实况 + 凭据清单（list 失败记 error，providers 为空）。 */
async function buildAuthReport(path: string, credentials: CredentialStore): Promise<AuthReport> {
  const providers: string[] = [];
  let error: string | undefined;
  try {
    providers.push(...(await credentials.list()).map((info) => info.providerId));
  } catch (cause) {
    error = `无法读取凭据清单：${cause instanceof Error ? cause.message : String(cause)}`;
  }
  const exists = await fileExists(path);
  let readable = false;
  if (exists) {
    try {
      await access(path, constants.R_OK);
      readable = true;
    } catch {
      readable = false;
    }
  }
  return { path, exists, readable, ...(error !== undefined ? { error } : {}), providers };
}

/**
 * 汇总目录里的 classifier 模型面：可用面（getAvailableOfType，鉴权已配置）为准，
 * 查询失败回落全量目录——诊断面绝不抛。
 */
async function buildClassifiersReport(models: Models): Promise<ClassifiersReport> {
  let classifiers: readonly ClassifierModel<ClassifierApi>[] = [];
  try {
    classifiers = await models.getAvailableOfType("classifier");
  } catch {
    // 回落全量目录；这一路同样不抛（注入的残缺 Models 会让诊断面盖掉真正的 open 失败原因）
    try {
      classifiers = models.getAllModels().filter((model): model is ClassifierModel<ClassifierApi> =>
        model.type === "classifier",
      );
    } catch {
      classifiers = [];
    }
  }
  const providers = [...new Set(classifiers.map((model) => model.provider))].sort();
  return { count: classifiers.length, providers };
}

/** 装配 models.list 的 `report`（契约 §4）。全部字段按 agentDir 实况如实报告。 */
export async function buildCatalogReport(input: CatalogReportInput): Promise<CatalogReport> {
  const { agentDir, credentials, settings } = input;
  const modelsJsonPath = join(agentDir, "models.json");
  const modelsJson: ModelsJsonReport = {
    path: modelsJsonPath,
    exists: await fileExists(modelsJsonPath),
    ...(input.modelsJson?.error !== undefined ? { error: input.modelsJson.error } : {}),
    warnings: input.modelsJson?.warnings ?? [],
  };
  return {
    agentDir,
    ...(input.injected === true ? { injected: true } : {}),
    auth: await buildAuthReport(join(agentDir, "auth.json"), credentials),
    modelsJson,
    settings,
    ...(input.models !== undefined ? { classifiers: await buildClassifiersReport(input.models) } : {}),
  };
}
