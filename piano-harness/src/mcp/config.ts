/**
 * pi 约定的 mcp.json 装载（二期 #1，语义对齐 pi-coding-agent 的 MCP 扩展，自实现）：
 *   - 用户级 <agentDir>/mcp.json 总是读；项目级 <cwd>/.pi/mcp.json 只在项目被信任
 *     （projectTrust === "trusted"，读 <agentDir>/trust.json，pi 约定）时读；
 *     未信任且项目文件存在时产一条 report 并忽略。
 *   - 条目形状 = pi-mcp 的 mcpServers：stdio { command, args?, env?, cwd? } |
 *     http { url, headers?, oauth? }，公共字段 description? / enabled? /
 *     timeout?（秒）/ protocol?，pi 自己的 exposure? / toolExposure?。逐条目经
 *     pi-mcp 的 validateMcpServerConfig 校验（配置文件是信任边界），错误字符串
 *     进 report 并跳过该条目。
 *   - 项目级「覆盖条目」（无 command/url/type，pi-mcp isMcpServerOverride）只允许
 *     enabled/exposure/toolExposure，合并到同名用户级条目上（其余字段保留，
 *     包括项目自己设不了的凭据）。
 *   - 名字只差 - 和 _ 的服务器共享命名空间（mcpNamespace 相同）→ 冲突报错跳过
 *     （先装载者胜出）。
 *   - exposure 别名 codemode-deferred → codemode；exposure 取值四选一
 *     （codemode / deferred / direct / hidden）。
 *   - auth 只允许用户级；auth / oauth 条目二期直接 report「暂不支持」并跳过
 *     （Piano 二期不做 OAuth 登录）。
 *   - enabled: false 的条目保留在结果里但不连接（section 标 disabled）。
 *   - 顶层 autoEnableCodemode 解析记录但不产生实际影响（Piano 恒有 codemode）。
 *   - timeout 单位是秒（连接时换算毫秒）；坏文件、坏条目一律不抛，只 report；
 *     缺文件是常态，不 report。
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  isMcpServerOverride,
  mcpNamespace,
  validateMcpServerConfig,
  type McpServerConfig,
} from "@earendil-works/pi-mcp";
import { projectTrust } from "../pi-trust";

/** exposure 取值（pi 的四种）。 */
export type McpExposure = "codemode" | "deferred" | "direct" | "hidden";

export const MCP_EXPOSURES: readonly McpExposure[] = ["codemode", "deferred", "direct", "hidden"];

/** 旧名 → 现名（配置里接受，装载时替换）。 */
const EXPOSURE_ALIASES: Readonly<Record<string, McpExposure>> = { "codemode-deferred": "codemode" };

/** 项目级覆盖条目允许的字段（pi 约定）。 */
const OVERRIDE_KEYS: readonly string[] = ["enabled", "exposure", "toolExposure"];

/** 一个已解析的服务器条目（enabled: false 的也保留）。 */
export interface McpServerEntry {
  readonly name: string;
  /** pi-mcp 校验后的条目（校验器保留未知字段，exposure/toolExposure 原样在内）。 */
  readonly config: McpServerConfig;
  readonly description: string | undefined;
  /** enabled !== false。false 的条目不连接，仅展示为 disabled。 */
  readonly enabled: boolean;
  /** 别名已解析的服务器级 exposure（缺省 "codemode"）。 */
  readonly exposure: McpExposure;
  /** 别名已解析的 toolExposure（键是精确工具名或含 * 的模式）。 */
  readonly toolExposure: Readonly<Record<string, McpExposure>>;
  /** 条目来自哪一级配置。 */
  readonly scope: "user" | "project";
}

export interface McpConfigResult {
  /** 合并后的条目（含 enabled: false 的；用户级在前，项目级新增殿后）。 */
  readonly servers: readonly McpServerEntry[];
  /** 面向用户的诊断（已含路径，可直接 report）。 */
  readonly reports: readonly string[];
  /** 顶层 autoEnableCodemode（仅解析记录；Piano 恒有 codemode，不产生实际影响）。 */
  readonly autoEnableCodemode?: boolean;
}

/** 单文件装载的共享状态（跨用户级/项目级：namespace 冲突跨级比较）。 */
interface LoadState {
  readonly servers: Map<string, McpServerEntry>;
  readonly reports: string[];
  autoEnableCodemode: boolean | undefined;
}

/** 单条目校验产物：undefined = 已 report 的坏条目（跳过）。 */
type ValidatedEntry = McpServerEntry | undefined;

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, "");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `*` 匹配任意字符的工具名模式（转义其余元字符，整串锚定）。 */
function toolPatternRegExp(pattern: string): RegExp {
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`);
}

/** exposure 别名解析：其余值原样返回（合法性由调用方检查）。 */
function resolveExposureAlias(value: unknown): unknown {
  if (typeof value !== "string") return value;
  return EXPOSURE_ALIASES[value] ?? value;
}

function isExposure(value: unknown): value is McpExposure {
  return typeof value === "string" && (MCP_EXPOSURES as readonly string[]).includes(value);
}

/**
 * 单工具的 exposure：toolExposure 精确名优先，其次首个含 `*` 的命中模式，
 * 否则服务器 exposure（装载时已带缺省 "codemode"）。
 */
export function getMcpToolExposure(
  entry: Pick<McpServerEntry, "exposure" | "toolExposure">,
  toolName: string,
): McpExposure {
  const exact = entry.toolExposure[toolName];
  if (exact !== undefined) return exact;
  for (const [pattern, exposure] of Object.entries(entry.toolExposure)) {
    if (pattern.includes("*") && toolPatternRegExp(pattern).test(toolName)) return exposure;
  }
  return entry.exposure;
}

/** 从校验后的 config 组装条目（exposure/toolExposure 的取值检查在此）。 */
function buildEntry(
  name: string,
  config: McpServerConfig & Record<string, unknown>,
  scope: "user" | "project",
  bad: (message: string) => undefined,
): ValidatedEntry {
  const description = typeof config.description === "string" && config.description.trim() !== ""
    ? config.description.trim()
    : undefined;
  const exposureValue = resolveExposureAlias(config.exposure);
  if (config.exposure !== undefined && !isExposure(exposureValue)) {
    return bad(`exposure 必须是 ${MCP_EXPOSURES.map((value) => `"${value}"`).join("、")} 之一`);
  }
  const toolExposure: Record<string, McpExposure> = {};
  if (config.toolExposure !== undefined) {
    if (!isRecord(config.toolExposure)) return bad("toolExposure 必须是工具名 → exposure 的映射");
    for (const [tool, value] of Object.entries(config.toolExposure)) {
      const resolved = resolveExposureAlias(value);
      if (!isExposure(resolved)) {
        return bad(`toolExposure "${tool}" 必须是 ${MCP_EXPOSURES.map((value) => `"${value}"`).join("、")} 之一`);
      }
      toolExposure[tool] = resolved;
    }
  }
  return {
    name,
    config,
    description,
    enabled: config.enabled !== false,
    exposure: isExposure(exposureValue) ? exposureValue : "codemode",
    toolExposure,
    scope,
  };
}

/**
 * 校验一个非覆盖条目：auth/oauth 二期不支持（先于 pi-mcp 校验，报告语义更明确）；
 * 然后过 pi-mcp validateMcpServerConfig（错误原样进 report），最后检查 exposure。
 */
function validateEntry(
  name: string,
  raw: unknown,
  scope: "user" | "project",
  path: string,
  reports: string[],
): ValidatedEntry {
  const bad = (message: string): undefined => {
    reports.push(`${path}: 服务器 "${name}" ${message}`);
    return undefined;
  };
  if (!isRecord(raw)) return bad("条目不是 JSON 对象，跳过");
  if (raw.auth !== undefined) {
    return bad(scope === "project"
      ? "auth 只允许用户级 mcp.json（且二期不支持，跳过）"
      : "auth 暂不支持（二期未实现 provider 凭据），跳过");
  }
  if (raw.oauth !== undefined) {
    return bad("oauth 暂不支持（二期未实现 OAuth 登录），跳过");
  }
  // 别名解析在 pi-mcp 校验之前做：校验器保留未知字段，解析后的值原样带出
  const aliasless: Record<string, unknown> = { ...raw };
  if (aliasless.exposure !== undefined) aliasless.exposure = resolveExposureAlias(aliasless.exposure);
  if (isRecord(aliasless.toolExposure)) {
    aliasless.toolExposure = Object.fromEntries(
      Object.entries(aliasless.toolExposure).map(([tool, value]) => [tool, resolveExposureAlias(value)]),
    );
  }
  const result = validateMcpServerConfig(name, aliasless);
  if (result.kind === "invalid") return bad(`校验失败：${result.error}，跳过`);
  return buildEntry(name, result.config, scope, bad);
}

/** 装载一份 mcp.json（缺文件静默；坏文件/坏条目 report 不抛）。 */
function readConfigFile(path: string, scope: "user" | "project", state: LoadState): void {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException | undefined)?.code === "ENOENT") return; // 没有配置是常态
    state.reports.push(`${path}: 读取失败（${errorMessage(error)}）`);
    return;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stripBom(text));
  } catch (error) {
    state.reports.push(`${path}: 不是合法 JSON（${errorMessage(error)}）`);
    return;
  }
  if (!isRecord(parsed) || (parsed.mcpServers !== undefined && !isRecord(parsed.mcpServers))) {
    state.reports.push(`${path}: 顶层应是含 mcpServers 对象的 JSON 对象，整个文件跳过`);
    return;
  }
  if (parsed.autoEnableCodemode !== undefined) {
    if (typeof parsed.autoEnableCodemode === "boolean") state.autoEnableCodemode = parsed.autoEnableCodemode;
    else state.reports.push(`${path}: autoEnableCodemode 必须是布尔值，已忽略`);
  }
  const servers = isRecord(parsed.mcpServers) ? parsed.mcpServers : {};
  for (const [name, raw] of Object.entries(servers)) {
    // 项目级覆盖条目：无 command/url/type，只允许 enabled/exposure/toolExposure
    if (scope === "project" && isRecord(raw) && isMcpServerOverride(raw)) {
      const base = state.servers.get(name);
      const extra = Object.keys(raw).filter((key) => !OVERRIDE_KEYS.includes(key));
      if (base === undefined) {
        state.reports.push(`${path}: 服务器 "${name}" 需要 command/url，或存在可覆盖的同名用户级条目，跳过`);
      } else if (extra.length > 0) {
        state.reports.push(`${path}: 服务器 "${name}" 覆盖条目只允许 ${OVERRIDE_KEYS.join("、")}，跳过`);
      } else {
        // 合并到用户级条目上再整体校验（与 pi 一致：值合并、字段保留）
        const merged = validateEntry(name, { ...base.config, ...raw }, "project", path, state.reports);
        if (merged !== undefined) state.servers.set(name, { ...merged, scope: "project" });
      }
      continue;
    }
    const entry = validateEntry(name, raw, scope, path, state.reports);
    if (entry === undefined) continue;
    // 名字只差 - 和 _ 的服务器共享命名空间：冲突报错跳过（先装载者胜出）
    const clash = [...state.servers.keys()].find(
      (other) => other !== name && mcpNamespace(other) === mcpNamespace(name),
    );
    if (clash !== undefined) {
      state.reports.push(`${path}: 服务器 "${name}" 与 "${clash}" 只差 - 和 _（共享同一命名空间），跳过`);
      continue;
    }
    state.servers.set(name, entry);
  }
}

/** 装载用户级 + 项目级配置并合并（同名项目级覆盖用户级；位次保持用户级首现）。 */
export function loadMcpConfig(agentDir: string, cwd: string): McpConfigResult {
  const state: LoadState = { servers: new Map(), reports: [], autoEnableCodemode: undefined };
  readConfigFile(userMcpConfigPath(agentDir), "user", state);
  const projectPath = projectMcpConfigPath(cwd);
  if (projectTrust(agentDir, cwd) === "trusted") {
    readConfigFile(projectPath, "project", state);
  } else if (existsSync(projectPath)) {
    state.reports.push(
      `${projectPath}: 项目未被信任，已忽略项目级 MCP 配置` +
        `（在 pi 里信任本项目，或在 ${join(agentDir, "trust.json")} 中把该项目路径设为 true）`,
    );
  }
  return {
    servers: [...state.servers.values()],
    reports: state.reports,
    ...(state.autoEnableCodemode === undefined ? {} : { autoEnableCodemode: state.autoEnableCodemode }),
  };
}

/** 用户级 mcp.json 的绝对路径（诊断用）。 */
export function userMcpConfigPath(agentDir: string): string {
  return join(agentDir, "mcp.json");
}

/** 项目级 mcp.json 的绝对路径。 */
export function projectMcpConfigPath(cwd: string): string {
  return join(cwd, ".pi", "mcp.json");
}
