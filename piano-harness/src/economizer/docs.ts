/**
 * economizer 的 durable 文档：
 *   - `EconomizerRepoDoc`：session-scoped document family，key = repoKey（仓库检出根），
 *     跨 conversation 保存 micro-skills facts、tool pruning 证据/决策、loop guard envelope。
 *   - `EconomizerConvDoc`：conversation 级文档，保存创建时间（micro-skills 冻结时点）、
 *     是否子会话（子会话不计入 repo 证据）、loop guard judge 状态/用户提示。
 *
 * 原仓把状态散在 ~/.tokeneconomizer 的 JSON 文件；Piano 统一放 sessions.sqlite 的
 * durable 文档（事务化、随 storage 迁移）。
 */

import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineDoc,
  defineDocFamily,
  type ConversationDocToken,
  type JsonObject,
  type SessionDocFamilyToken,
} from "@earendil-works/pi-durable";

/** micro-skill fact 的生命周期（对齐原仓 lifecycle.py 的字段语义）。 */
export type MicroFactState = {
  id: string;
  family: string;
  claim: string;
  high: boolean;
  drift: boolean;
  state: "CANDIDATE" | "ACTIVE" | "RETIRED";
  confirms: Array<{ at: number; files: string[] }>;
  contradicts: number[];
  fireNum: number;
  fireDen: number;
  promotedAt?: number;
  retiredAt?: number;
  /** fact 来源：envfacts 自动学习 / proposer 模型提案（按 microskills 模式分别注入）。 */
  source?: "envfacts" | "proposer";
  /** family 特有参数（form_repair 的 a/b_counts/error_counts 等）。 */
  params: JsonObject;
};

/** tool pruning 的决策快照：at 之后在冷边界生效的模型可见工具集（cumulative）。 */
export type ToolPruneDecision = {
  at: number;
  remove: string[];
};

export type ToolPruneState = {
  used: string[];
  catalog: string[];
  promptStreak: Record<string, number>;
  /** 每个工具在哪些 conversation 里被 offer 且未用过（只保留最近若干，够门槛即可）。 */
  sessionIds: Record<string, string[]>;
  decisions: ToolPruneDecision[];
  restored: string[];
  /** telemetry/status：见过的 conversation id 与累计 prompt（run）数。 */
  seenConversations: string[];
  sessions: number;
  prompts: number;
};

export type LoopGuardSnapshot = {
  editChurn: number;
  distinctEditFiles: number;
  errorOutputs: number;
  stagnation: number;
};

export type LoopGuardRepoState = {
  /** ended-green turn 的工具调用数样本（保留最近 500，同原仓 ENVELOPE_HISTORY）。 */
  samples: number[];
  /** 与 samples 同序的 resolved SpiralState 快照（信号门槛自适应用）。 */
  snapshots: LoopGuardSnapshot[];
};

export type RepoEconomizerState = {
  repo: string;
  microskills: {
    facts: Record<string, MicroFactState>;
    forgotten: Record<string, string>;
    runs: number;
    /** 距离上次 LLM proposer 的 run 数（有 proposer 时用）。 */
    sincePropose: number;
    /** lifecycle 衰减用的 per-fold task tick（与墙体时间 ms 分离）。 */
    tick: number;
  };
  toolprune: ToolPruneState;
  loopguard: LoopGuardRepoState;
  updatedAt: number;
};

export type JudgeVerdict = {
  stuck: boolean | null;
  confidence: number;
  reason: string;
  nudge?: string;
  turns: number;
  segment: number;
  at: number;
  runTaskId?: number;
  status: "ok" | "error";
};

export type LoopGuardJudgePending = {
  turns: number;
  segment: number;
  since: number;
  runTaskId?: number;
};

export type LoopGuardNotice = {
  message: string;
  reason: string;
  at: number;
  turns: number;
  runTaskId?: number;
};

export type LoopGuardConvState = {
  judge?: JudgeVerdict;
  judgePending?: LoopGuardJudgePending;
  lastJudgeTurn?: number;
  judgeGap?: number;
  notice?: LoopGuardNotice;
};

export type ConvEconomizerState = {
  /** 会话创建时间（ms）；micro-skills section 按此时点冻结 facts，保护 prompt cache。 */
  createdAt: number;
  /** 子会话（subagent 派生）不参与 repo 级证据/学习/envelope。 */
  child: boolean;
  /** 首次 fold 时冻结的 micro-skills 渲染块（含空串）；保护 conversation 内 prompt cache。 */
  microSkillsText?: string;
  /** 与 microSkillsText 同时冻结的 fact ids（作为 fold 的 injectedIds，与当前 gate 脱钩）。 */
  microSkillsIds?: string[];
  loopguard: LoopGuardConvState;
};

export function emptyRepoState(repo: string): RepoEconomizerState {
  return {
    repo,
    microskills: { facts: {}, forgotten: {}, runs: 0, sincePropose: 0, tick: 0 },
    toolprune: {
      used: [],
      catalog: [],
      promptStreak: {},
      sessionIds: {},
      decisions: [],
      restored: [],
      seenConversations: [],
      sessions: 0,
      prompts: 0,
    },
    loopguard: { samples: [], snapshots: [] },
    updatedAt: 0,
  };
}

export function emptyConvState(createdAt: number, child: boolean): ConvEconomizerState {
  return { createdAt, child, loopguard: {} };
}

/** 防御性补齐老/缺字段的已存值。 */
export function normalizeRepoState(value: Readonly<Partial<RepoEconomizerState>> | undefined, repo: string): RepoEconomizerState {
  const base = emptyRepoState(repo);
  if (value === undefined) return base;
  const v = value as Record<string, unknown>;
  const micro = (v.microskills ?? {}) as Record<string, unknown>;
  const prune = (v.toolprune ?? {}) as Record<string, unknown>;
  const loop = (v.loopguard ?? {}) as Record<string, unknown>;
  const facts = (micro.facts ?? {}) as Record<string, MicroFactState>;
  const forgotten = (micro.forgotten ?? {}) as Record<string, string>;
  const asStringArray = (input: unknown): string[] =>
    Array.isArray(input) ? input.filter((item): item is string => typeof item === "string") : [];
  const asNumberRecord = (input: unknown): Record<string, number> => {
    const out: Record<string, number> = {};
    if (typeof input === "object" && input !== null && !Array.isArray(input)) {
      for (const [key, entry] of Object.entries(input as Record<string, unknown>)) {
        if (typeof entry === "number" && Number.isFinite(entry)) out[key] = entry;
      }
    }
    return out;
  };
  const sessionIds: Record<string, string[]> = {};
  if (typeof prune.sessionIds === "object" && prune.sessionIds !== null && !Array.isArray(prune.sessionIds)) {
    for (const [key, entry] of Object.entries(prune.sessionIds as Record<string, unknown>)) {
      sessionIds[key] = asStringArray(entry);
    }
  }
  const decisions = Array.isArray(prune.decisions)
    ? (prune.decisions as unknown[])
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
        .map((item) => ({
          at: typeof item.at === "number" ? item.at : 0,
          remove: asStringArray(item.remove),
        }))
        .filter((item) => Number.isFinite(item.at))
    : [];
  const samples = Array.isArray(loop.samples)
    ? (loop.samples as unknown[]).filter((item): item is number => typeof item === "number" && Number.isFinite(item))
    : [];
  const snapshots = Array.isArray(loop.snapshots)
    ? (loop.snapshots as unknown[])
        .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null && !Array.isArray(item))
        .map((item) => ({
          editChurn: typeof item.editChurn === "number" ? item.editChurn : 0,
          distinctEditFiles: typeof item.distinctEditFiles === "number" ? item.distinctEditFiles : 0,
          errorOutputs: typeof item.errorOutputs === "number" ? item.errorOutputs : 0,
          stagnation: typeof item.stagnation === "number" ? item.stagnation : 0,
        }))
    : [];
  return {
    repo: typeof v.repo === "string" && v.repo !== "" ? v.repo : repo,
    microskills: {
      facts,
      forgotten,
      runs: typeof micro.runs === "number" ? micro.runs : 0,
      sincePropose: typeof micro.sincePropose === "number" ? micro.sincePropose : 0,
      tick: typeof micro.tick === "number" ? micro.tick : 0,
    },
    toolprune: {
      used: asStringArray(prune.used),
      catalog: asStringArray(prune.catalog),
      promptStreak: asNumberRecord(prune.promptStreak),
      sessionIds,
      decisions,
      restored: asStringArray(prune.restored),
      seenConversations: asStringArray(prune.seenConversations),
      sessions: typeof prune.sessions === "number" ? prune.sessions : 0,
      prompts: typeof prune.prompts === "number" ? prune.prompts : 0,
    },
    loopguard: { samples: samples.slice(-500), snapshots: snapshots.slice(-500) },
    updatedAt: typeof v.updatedAt === "number" ? v.updatedAt : 0,
  };
}

export function normalizeConvState(
  value: Readonly<Partial<ConvEconomizerState>> | undefined,
  fallback: ConvEconomizerState,
): ConvEconomizerState {
  if (value === undefined) return fallback;
  const v = value as Record<string, unknown>;
  const loop = (v.loopguard ?? {}) as Record<string, unknown>;
  const loopguard: LoopGuardConvState = {};
  if (typeof loop.judge === "object" && loop.judge !== null && !Array.isArray(loop.judge)) {
    loopguard.judge = loop.judge as JudgeVerdict;
  }
  if (typeof loop.judgePending === "object" && loop.judgePending !== null && !Array.isArray(loop.judgePending)) {
    loopguard.judgePending = loop.judgePending as LoopGuardJudgePending;
  }
  if (typeof loop.lastJudgeTurn === "number") loopguard.lastJudgeTurn = loop.lastJudgeTurn;
  if (typeof loop.judgeGap === "number") loopguard.judgeGap = loop.judgeGap;
  if (typeof loop.notice === "object" && loop.notice !== null && !Array.isArray(loop.notice)) {
    loopguard.notice = loop.notice as LoopGuardNotice;
  }
  return {
    createdAt: typeof v.createdAt === "number" ? v.createdAt : fallback.createdAt,
    child: v.child === true,
    ...(typeof v.microSkillsText === "string" ? { microSkillsText: v.microSkillsText } : {}),
    ...(Array.isArray(v.microSkillsIds)
      ? { microSkillsIds: v.microSkillsIds.filter((id): id is string => typeof id === "string") }
      : {}),
    loopguard,
  };
}

/**
 * v1 → v2 迁移：补齐新增字段（snapshots / seenConversations / tick / source），并把 v1
 * facts 里以毫秒 epoch 记的 confirms/contradicts 归一到 per-fold tick 口径（按出现顺序
 * 压缩为 0..n-1）。同时兼容缺失字段的旧快照（防御性补齐，不抛）。
 */
export function migrateRepoState(value: JsonObject, fromVersion: number): RepoEconomizerState {
  const record = value as Record<string, unknown>;
  const repo = typeof record.repo === "string" && record.repo !== "" ? record.repo : "";
  const normalized = normalizeRepoState(value as Partial<RepoEconomizerState>, repo);
  if (fromVersion < 2) {
    for (const fact of Object.values(normalized.microskills.facts)) {
      if (fact.source === undefined) fact.source = "envfacts";
      const all = [...fact.confirms.map((c) => c.at), ...fact.contradicts];
      if (all.some((tick) => tick > 10_000)) {
        const unique = [...new Set(all)].sort((a, b) => a - b);
        const tickOf = new Map(unique.map((value, index) => [value, index]));
        fact.confirms = fact.confirms.map((c) => ({ ...c, at: tickOf.get(c.at) ?? 0 }));
        fact.contradicts = fact.contradicts.map((t) => tickOf.get(t) ?? 0);
        normalized.microskills.tick = Math.max(normalized.microskills.tick, unique.length);
      }
    }
  }
  return normalized;
}

/**
 * session doc family 令牌。`defineDocFamily` 的泛型约束是 strict JsonObject，
 * 与 PianoTodoDoc 同一处理：以 JsonObject 定义、令牌按业务状态断言，读写值经
 * normalize* 守卫收口。version 2：loopguard snapshots、toolprune seenConversations、
 * microskills tick / fact source。
 */
export const EconomizerRepoDoc = defineDocFamily<JsonObject, { repo: string }>({
  kind: "piano.economizer.repo",
  version: 2,
  scope: "session",
  family: true,
  initial: (seed) => emptyRepoState(typeof seed.repo === "string" ? seed.repo : "") as unknown as JsonObject,
  migrate: (value, fromVersion) => migrateRepoState(value, fromVersion) as unknown as JsonObject,
  // 状态是累计的小型文档；delta 足够，无需定期 base checkpoint（与 piano.todo 同判据）。
  checkpointWhen: () => false,
}) as unknown as SessionDocFamilyToken<RepoEconomizerState, { repo: string }>;

export const EconomizerConvDoc = defineDoc<JsonObject>({
  kind: "piano.economizer.conv",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => emptyConvState(0, false) as unknown as JsonObject,
  checkpointWhen: () => false,
}) as unknown as ConversationDocToken<ConvEconomizerState>;

/** 百分位（线性插值；与 TokenEconomizer loopguard/envelope.py::_percentile 同式）。 */
export function percentile(xs: readonly number[], p: number): number | undefined {
  if (xs.length === 0) return undefined;
  const sorted = [...xs].sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 1) return sorted[0]!;
  const i = (p / 100) * (n - 1);
  const lo = Math.floor(i);
  const frac = i - lo;
  if (lo + 1 >= n) return sorted[n - 1]!;
  return sorted[lo]! + frac * (sorted[lo + 1]! - sorted[lo]!);
}
