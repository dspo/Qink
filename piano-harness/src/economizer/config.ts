/**
 * TokenEconomizer 三板斧在 Piano 的配置面（默认值对齐原仓 plugin 默认）：
 *   - microskills 缺省 off（原仓：付费 proposer 默认关；envfacts 可单独开）
 *   - toolprune 缺省 on
 *   - loopguard 缺省 on
 *
 * 阈值字段沿用原仓命名；toolprune 的证据门槛与原仓 `plugin/fold.py::enough_evidence`
 * 一致（prompts >= p×k 且 sessions >= m，或 sessions >= s×k）。
 */

export type MicroSkillsMode = "off" | "envfacts" | "distiller" | "envfacts+distiller";

export function microSkillsEnvFactsEnabled(mode: MicroSkillsMode): boolean {
  return mode === "envfacts" || mode === "envfacts+distiller";
}
export function microSkillsProposerEnabled(mode: MicroSkillsMode): boolean {
  return mode === "distiller" || mode === "envfacts+distiller";
}

export interface LoopGuardThresholds {
  minTurns: number;
  editChurn: number;
  distinctEditFiles: number;
  errorOutputs: number;
  stagnation: number;
  envelopeMargin: number;
  envelopePct: number;
  envelopeMinSamples: number;
  judgeConfidence: number;
  backstopMult: number;
  gateMinTurns: number;
  gateErrorOutputs: number;
  gateOverEnvelope: boolean;
  nudgeOnAmbiguous: boolean;
}

export const DEFAULT_LOOPGUARD_THRESHOLDS: LoopGuardThresholds = {
  minTurns: 20,
  editChurn: 4,
  distinctEditFiles: 3,
  errorOutputs: 6,
  stagnation: 0.2,
  envelopeMargin: 1.25,
  envelopePct: 90,
  envelopeMinSamples: 5,
  judgeConfidence: 0.7,
  backstopMult: 2.5,
  gateMinTurns: 18,
  gateErrorOutputs: 8,
  gateOverEnvelope: false,
  nudgeOnAmbiguous: false,
};

export interface EconomizerOptions {
  /** micro-skills 模式；缺省 off（原仓默认）。 */
  readonly microskills?: MicroSkillsMode;
  /** 工具剪裁；缺省 on（原仓默认）。 */
  readonly toolprune?: boolean;
  /** 失败循环干预；缺省 on（原仓默认）。 */
  readonly loopguard?: boolean;
  /** 工具剪裁证据阈值：p。缺省 10。 */
  readonly toolpruneEvidence?: number;
  /** 工具剪裁证据阈值：m（最少 session 数）。缺省 2。 */
  readonly toolpruneMinSessions?: number;
  /** 工具剪裁证据阈值：s（session 数或门槛）。缺省 5。 */
  readonly toolpruneSessions?: number;
  /** 高风险工具倍率（原仓 HIGH_RISK_FACTOR=3，高风险集 NotebookEdit；Piano 默认不额外指定）。 */
  readonly toolpruneHighRiskFactor?: number;
  /** 额外受保护工具名（相对内置保护集追加；支持 mcp__foo__* 这类简单的 * 通配）。 */
  readonly toolpruneProtect?: readonly string[];
  /** 原仓 toolprune_quiet_minutes：模型没有 promptCache 元数据时的冷边界兜底；缺省 60。 */
  readonly toolpruneQuietMinutes?: number;
  /** 缓存保留档位（对应 HarnessSettings.stream.cacheRetention）；缺省 short。 */
  readonly cacheRetention?: "short" | "long" | "none";
  /** loopguard judge 开关；缺省 true（原仓默认；无 judge 时走 strict heuristic 回退）。 */
  readonly loopguardJudge?: boolean;
  /** 每个 turn 的 redirect 次数上限；缺省 1（原仓 loopguard_nudges=1）。 */
  readonly loopguardNudges?: number;
  /** loopguard 阈值覆写（测试与用户配置用）。 */
  readonly loopguardThresholds?: Partial<LoopGuardThresholds>;
  /** microskills 渲染上限（原仓 MAX_FACTS=4 / MAX_TOKENS=150）。 */
  readonly microskillsMaxFacts?: number;
  readonly microskillsMaxTokens?: number;
  /** microskills proposer 间隔（原仓 propose_every=3）。 */
  readonly microskillsProposeEvery?: number;
  /** 非致命汇报；缺省 console.error 带 [economizer] 前缀。 */
  readonly report?: (message: string) => void;
}

export interface ResolvedEconomizerOptions {
  readonly microskills: MicroSkillsMode;
  readonly toolprune: boolean;
  readonly loopguard: boolean;
  readonly toolpruneEvidence: number;
  readonly toolpruneMinSessions: number;
  readonly toolpruneSessions: number;
  readonly toolpruneHighRiskFactor: number;
  readonly toolpruneProtect: readonly string[];
  readonly toolpruneQuietMinutes: number;
  readonly cacheRetention: "short" | "long" | "none";
  readonly loopguardJudge: boolean;
  readonly loopguardNudges: number;
  readonly loopguardThresholds: LoopGuardThresholds;
  readonly microskillsMaxFacts: number;
  readonly microskillsMaxTokens: number;
  readonly microskillsProposeEvery: number;
  readonly report: (message: string) => void;
}

export function resolveEconomizerOptions(options?: EconomizerOptions): ResolvedEconomizerOptions {
  const thresholds = { ...DEFAULT_LOOPGUARD_THRESHOLDS, ...(options?.loopguardThresholds ?? {}) };
  return {
    microskills: options?.microskills ?? "off",
    toolprune: options?.toolprune ?? true,
    loopguard: options?.loopguard ?? true,
    toolpruneEvidence: Math.max(1, Math.floor(options?.toolpruneEvidence ?? 10)),
    toolpruneMinSessions: Math.max(1, Math.floor(options?.toolpruneMinSessions ?? 2)),
    toolpruneSessions: Math.max(1, Math.floor(options?.toolpruneSessions ?? 5)),
    toolpruneHighRiskFactor: Math.max(1, Math.floor(options?.toolpruneHighRiskFactor ?? 3)),
    toolpruneProtect: options?.toolpruneProtect ?? [],
    toolpruneQuietMinutes: Math.max(0, options?.toolpruneQuietMinutes ?? 60),
    cacheRetention: options?.cacheRetention ?? "short",
    loopguardJudge: options?.loopguardJudge ?? true,
    loopguardNudges: Math.max(1, Math.floor(options?.loopguardNudges ?? 1)),
    loopguardThresholds: thresholds,
    microskillsMaxFacts: Math.max(1, Math.floor(options?.microskillsMaxFacts ?? 4)),
    microskillsMaxTokens: Math.max(1, Math.floor(options?.microskillsMaxTokens ?? 150)),
    microskillsProposeEvery: Math.max(1, Math.floor(options?.microskillsProposeEvery ?? 3)),
    report: options?.report ?? ((message: string) => console.error(`[economizer] ${message}`)),
  };
}

// ── 生产配置面：<agentDir>/economizer.json 与 STEER_ECONOMIZER_* 环境变量 ─────

import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface EconomizerOptionsFileResult {
  readonly options: EconomizerOptions;
  readonly warnings: string[];
}

function numberField(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function booleanField(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined;
}

/** 从 `<agentDir>/economizer.json` 读取配置（缺失/坏文件不抛；坏字段进 warnings）。 */
export async function loadEconomizerConfigFile(agentDir: string): Promise<EconomizerOptionsFileResult> {
  const path = join(agentDir, "economizer.json");
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ENOENT") return { options: {}, warnings: [] };
    return { options: {}, warnings: [`${path}: 读取失败（${error instanceof Error ? error.message : String(error)}）`] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { options: {}, warnings: [`${path}: 不是合法 JSON，已忽略`] };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { options: {}, warnings: [`${path}: 顶层必须是 JSON 对象，已忽略`] };
  }
  const value = parsed as Record<string, unknown>;
  const warnings: string[] = [];
  const options: {
    -readonly [K in keyof EconomizerOptions]: EconomizerOptions[K];
  } = {};
  if (value.microskills !== undefined) {
    if (value.microskills === "off" || value.microskills === "envfacts" || value.microskills === "distiller" || value.microskills === "envfacts+distiller") {
      options.microskills = value.microskills;
    } else {
      warnings.push(`${path}: microskills 非法（应为 off/envfacts/distiller/envfacts+distiller），已忽略`);
    }
  }
  for (const key of ["toolprune", "loopguard", "loopguardJudge"] as const) {
    if (value[key] === undefined) continue;
    const bool = booleanField(value[key]);
    if (bool === undefined) warnings.push(`${path}: ${key} 必须是 boolean，已忽略`);
    else options[key] = bool;
  }
  for (const key of [
    "toolpruneEvidence",
    "toolpruneMinSessions",
    "toolpruneSessions",
    "toolpruneHighRiskFactor",
    "toolpruneQuietMinutes",
    "loopguardNudges",
    "microskillsMaxFacts",
    "microskillsMaxTokens",
    "microskillsProposeEvery",
  ] as const) {
    if (value[key] === undefined) continue;
    const num = numberField(value[key]);
    if (num === undefined) warnings.push(`${path}: ${key} 必须是数字，已忽略`);
    else options[key] = num;
  }
  if (value.cacheRetention !== undefined) {
    if (value.cacheRetention === "short" || value.cacheRetention === "long" || value.cacheRetention === "none") {
      options.cacheRetention = value.cacheRetention;
    } else {
      warnings.push(`${path}: cacheRetention 非法（应为 short/long/none），已忽略`);
    }
  }
  if (Array.isArray(value.toolpruneProtect)) {
    const list = value.toolpruneProtect.filter((item): item is string => typeof item === "string");
    if (list.length !== value.toolpruneProtect.length) warnings.push(`${path}: toolpruneProtect 含非字符串项，已忽略非字符串项`);
    options.toolpruneProtect = list;
  }
  if (typeof value.loopguardThresholds === "object" && value.loopguardThresholds !== null && !Array.isArray(value.loopguardThresholds)) {
    const rawThresholds = value.loopguardThresholds as Record<string, unknown>;
    const thresholds: Partial<LoopGuardThresholds> = {};
    for (const key of [
      "minTurns",
      "editChurn",
      "distinctEditFiles",
      "errorOutputs",
      "stagnation",
      "envelopeMargin",
      "envelopePct",
      "envelopeMinSamples",
      "judgeConfidence",
      "backstopMult",
      "gateMinTurns",
      "gateErrorOutputs",
    ] as const) {
      if (rawThresholds[key] === undefined) continue;
      const num = numberField(rawThresholds[key]);
      if (num === undefined) warnings.push(`${path}: loopguardThresholds.${key} 必须是数字，已忽略`);
      else thresholds[key] = num;
    }
    for (const key of ["gateOverEnvelope", "nudgeOnAmbiguous"] as const) {
      if (rawThresholds[key] === undefined) continue;
      const bool = booleanField(rawThresholds[key]);
      if (bool === undefined) warnings.push(`${path}: loopguardThresholds.${key} 必须是 boolean，已忽略`);
      else thresholds[key] = bool;
    }
    options.loopguardThresholds = thresholds;
  }
  return { options, warnings };
}

function envBool(value: string | undefined): boolean | undefined {
  if (value === undefined) return undefined;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "on", "yes"].includes(normalized)) return true;
  if (["0", "false", "off", "no"].includes(normalized)) return false;
  return undefined;
}

/** 进程环境变量覆盖：STEER_ECONOMIZER_MICROSKILLS / _TOOLPRUNE / _LOOPGUARD / _JUDGE。 */
export function economizerOptionsFromEnv(env: NodeJS.ProcessEnv = process.env): EconomizerOptions {
  const options: { -readonly [K in keyof EconomizerOptions]: EconomizerOptions[K] } = {};
  const mode = env.STEER_ECONOMIZER_MICROSKILLS?.trim();
  if (mode === "off" || mode === "envfacts" || mode === "distiller" || mode === "envfacts+distiller") {
    options.microskills = mode;
  }
  const toolprune = envBool(env.STEER_ECONOMIZER_TOOLPRUNE);
  if (toolprune !== undefined) options.toolprune = toolprune;
  const loopguard = envBool(env.STEER_ECONOMIZER_LOOPGUARD);
  if (loopguard !== undefined) options.loopguard = loopguard;
  const judge = envBool(env.STEER_ECONOMIZER_JUDGE);
  if (judge !== undefined) options.loopguardJudge = judge;
  return options;
}
