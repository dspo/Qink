/**
 * Tool pruning：证据按原仓 plugin/fold.py 的 repo 级跨会话累计（loaded-but-unused 的
 * prompt / session 门槛、protected / ever-used / restored 永久保护）；应用侧遵守缓存
 * 优先底线：
 *
 *   - 决策只是 repo doc 里带 `at` 的快照，不改 agent、不追加 pi.system；
 *   - 只在请求路径上判定「冷边界」（首次上下文、沉寂超模型 promptCache TTL、换
 *     provider/model、retention=none），取边界之前做出的最新决策快照；
 *   - 仅对该次请求的 `messages` 里的工具声明做过滤（beforeRequest 返回值只作用于
 *     本次请求）；同一活跃期内所有请求得到同一 boundaryAt → 同一剪裁集，缓存粘性；
 *   - 热缓存期间绝不改变工具集。
 */

import type { Message, Model, Api } from "@earendil-works/pi-ai";
import type { ResolvedEconomizerOptions } from "./config";
import type { RepoEconomizerState, ToolPruneDecision } from "./docs";

/** Piano 的工作面 + 用户工具：永不被剪（对齐原仓 plugin/adapter.py 的 protected 集）。 */
export const PROTECTED_TOOLS = new Set([
  "read",
  "write",
  "edit",
  "bash",
  "wait",
  "grep",
  "glob",
  "ast_grep",
  "ast_edit",
  "todo_read",
  "todo_write",
  "subagent",
  "tool_search",
  "codemode",
]);

/** 高风险工具：需要倍率门槛（原仓 NotebookEdit；Piano 默认不额外指定）。 */
export const HIGH_RISK_TOOLS = new Set<string>();

function matchesPattern(name: string, pattern: string): boolean {
  if (pattern === name) return true;
  if (!pattern.includes("*")) return false;
  const rx = new RegExp(`^${pattern.split("*").map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join(".*")}$`);
  return rx.test(name);
}

export function isProtectedTool(name: string, cfg: Pick<ResolvedEconomizerOptions, "toolpruneProtect">): boolean {
  if (PROTECTED_TOOLS.has(name)) return true;
  return cfg.toolpruneProtect.some((pattern) => matchesPattern(name, pattern));
}

export function enoughEvidence(
  prompts: number,
  sessions: number,
  cfg: Pick<ResolvedEconomizerOptions, "toolpruneEvidence" | "toolpruneMinSessions" | "toolpruneSessions">,
  highRisk: boolean,
  factor = 1,
): boolean {
  const k = highRisk ? factor : 1;
  // 对齐原仓 plugin/fold.py::enough_evidence：k 只乘 prompts 与 sessions 门槛，min_sessions 不乘。
  return (
    (sessions >= cfg.toolpruneMinSessions && prompts >= cfg.toolpruneEvidence * k) ||
    sessions >= cfg.toolpruneSessions * k
  );
}

/** 当前生效的 remove 集（repo doc 最后一份决策快照）。 */
export function currentRemove(state: RepoEconomizerState): string[] {
  const decisions = state.toolprune.decisions;
  return decisions.length === 0 ? [] : [...decisions[decisions.length - 1]!.remove];
}

function sameMembers(a: readonly string[], b: readonly string[]): boolean {
  const sa = [...new Set(a)].sort();
  const sb = [...new Set(b)].sort();
  return sa.length === sb.length && sa.every((v, i) => v === sb[i]);
}

function appendDecision(state: RepoEconomizerState, at: number, remove: readonly string[]): void {
  const sorted = [...new Set(remove)].sort();
  const last = state.toolprune.decisions[state.toolprune.decisions.length - 1];
  if (last === undefined) {
    if (sorted.length === 0) return;
  } else if (sameMembers(last.remove, sorted)) {
    return;
  }
  state.toolprune.decisions.push({ at, remove: sorted });
}

export type RunEvidenceInput = {
  /** 本轮模型可见（非 deferred）的工具名。 */
  readonly offered: readonly string[];
  /** 本轮模型实际调用过的工具名。 */
  readonly used: readonly string[];
  readonly conversationId: number;
  readonly now: number;
};

/**
 * 折叠一个 run 的 tool 使用证据并产出一份（可能新的）repo 级剪裁决策快照。
 * 语义对齐原仓 plugin/fold.py `_fold_toolprune` + enough_evidence：
 *   - 只对 never-used 工具做候选；ever-used / protected / restored 永不进入 remove；
 *   - prompts = 连续未使用 run 数；sessions = 未使用时被 offer 的不同 conversation 数；
 *   - 门槛：prompts >= p×k 且 sessions >= m×k，或 sessions >= s×k。
 */
export function recordRunEvidence(state: RepoEconomizerState, input: RunEvidenceInput, cfg: ResolvedEconomizerOptions): void {
  const prune = state.toolprune;
  const convKey = String(input.conversationId);
  if (!prune.seenConversations.includes(convKey)) {
    prune.seenConversations.push(convKey);
    prune.sessions += 1; // 见过的 conversation 数（telemetry/status）
  }
  prune.prompts += 1; // 累计 run（prompt）数
  const usedSet = new Set(input.used);
  const offered = [...new Set(input.offered)];
  const catalog = new Set(prune.catalog);
  for (const name of offered) catalog.add(name);
  prune.catalog = [...catalog].sort();
  const usedEver = new Set(prune.used);
  for (const name of usedSet) usedEver.add(name);
  prune.used = [...usedEver].sort();
  const restored = new Set(prune.restored);

  for (const name of offered) {
    if (usedSet.has(name)) {
      prune.promptStreak[name] = 0;
      // 用过的工具已被 used 永久保护；session 列表无需继续增长
      continue;
    }
    prune.promptStreak[name] = (prune.promptStreak[name] ?? 0) + 1;
    if (isProtectedTool(name, cfg)) continue;
    const list = prune.sessionIds[name] ?? [];
    const id = String(input.conversationId);
    if (!list.includes(id)) list.push(id);
    // 门槛最大为 toolpruneSessions（或倍率后果）；保留上限 32 足够判定
    prune.sessionIds[name] = list.slice(-32);
  }

  const highFactor = Math.max(1, cfg.toolpruneHighRiskFactor);
  const next = new Set(currentRemove(state));
  for (const name of offered) {
    if (usedEver.has(name) || restored.has(name) || isProtectedTool(name, cfg)) continue;
    const prompts = prune.promptStreak[name] ?? 0;
    const sessions = prune.sessionIds[name]?.length ?? 0;
    if (enoughEvidence(prompts, sessions, cfg, HIGH_RISK_TOOLS.has(name), highFactor)) {
      next.add(name);
    }
  }
  for (const name of restored) next.delete(name);
  appendDecision(state, input.now, [...next]);
}

/** 手动恢复：追加一份新快照把工具从 remove 中拿掉，并记 restored 永不再剪。 */
export function restoreTool(state: RepoEconomizerState, tool: string, now: number): boolean {
  const prune = state.toolprune;
  if (!prune.restored.includes(tool)) prune.restored.push(tool);
  prune.restored.sort();
  const next = currentRemove(state).filter((name) => name !== tool);
  appendDecision(state, now, next);
  return !currentRemove(state).includes(tool);
}

// ── 冷边界判定 ────────────────────────────────────────────────────────────────

export type ColdBoundary = {
  readonly cold: boolean;
  readonly at: number;
  readonly reason: "start" | "idle" | "model-switch" | "no-cache" | "warm";
};

export type ModelRef = { provider: string; modelId: string };

export interface ColdBoundaryOptions {
  readonly retention: "short" | "long" | "none";
  readonly quietMinutes: number;
  readonly now: number;
  readonly currentModel?: ModelRef;
}

/** 模型 promptCache 秒数（pi-ai 模型目录）→ TTL ms；无元数据回落原仓 quiet_minutes。 */
export function cacheTtlMs(
  model: Pick<Model<Api>, "promptCache"> | undefined,
  retention: "short" | "long" | "none",
  quietMinutes: number,
): number {
  if (retention === "none") return 0;
  const seconds = model?.promptCache?.[retention];
  if (typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  return Math.max(0, quietMinutes) * 60_000;
}

/**
 * 判定本次请求是否处于冷边界（sticky：同一活跃期内必返回同一个历史冷边界）：
 *   - 非 system 消息序列里，首个 user 消息（会话/上下文起点）；
 *   - 沉寂后的新 user 请求：与前一条 assistant/toolResult 的 timestamp 差 >= TTL；
 *   - 换 provider/model：与最后一条 assistant 消息的 provider/model 不同；
 *   - retention=none（缓存关闭）。
 * 最新模型为 undefined（未配置/测试）时按 TTL fallback 判断。
 */
export function detectColdBoundary(
  messages: readonly Message[],
  model: Pick<Model<Api>, "promptCache"> | undefined,
  options: ColdBoundaryOptions,
): ColdBoundary {
  const ttl = cacheTtlMs(model, options.retention, options.quietMinutes);
  const nonSystem = messages.filter((m) => m.role !== "system");
  let boundaryAt: number | undefined;
  let reason: ColdBoundary["reason"] = "warm";

  let previous: Message | undefined;
  for (const message of nonSystem) {
    if (message.role === "user") {
      const ts = typeof message.timestamp === "number" ? message.timestamp : 0;
      if (previous === undefined) {
        if (ts > 0) {
          boundaryAt = ts;
          reason = "start";
        }
      } else if (previous.role !== "user") {
        const prevTs = typeof previous.timestamp === "number" ? previous.timestamp : 0;
        if (ts > 0 && prevTs > 0 && ts - prevTs >= ttl) {
          // 同一历史里取更晚的冷边界；sticky 由扫描自然保证
          if (boundaryAt === undefined || ts >= boundaryAt) {
            boundaryAt = ts;
            reason = "idle";
          }
        }
      }
    }
    previous = message;
  }

  const lastAssistant = [...nonSystem].reverse().find((m) => m.role === "assistant");
  if (options.currentModel !== undefined && lastAssistant !== undefined && lastAssistant.role === "assistant") {
    if (lastAssistant.provider !== options.currentModel.provider || lastAssistant.model !== options.currentModel.modelId) {
      const latest = nonSystem[nonSystem.length - 1];
      const ts = latest !== undefined && typeof latest.timestamp === "number" && latest.timestamp > 0 ? latest.timestamp : options.now;
      if (boundaryAt === undefined || ts >= boundaryAt) {
        boundaryAt = ts;
        reason = "model-switch";
      }
    }
  }
  if (options.retention === "none") {
    const latestUser = [...nonSystem].reverse().find((m) => m.role === "user");
    const ts =
      latestUser !== undefined && typeof latestUser.timestamp === "number" && latestUser.timestamp > 0
        ? latestUser.timestamp
        : options.now;
    if (boundaryAt === undefined || ts >= boundaryAt) {
      boundaryAt = ts;
      reason = "no-cache";
    }
  }
  if (boundaryAt === undefined) {
    return { cold: false, at: 0, reason: "warm" };
  }
  return { cold: true, at: boundaryAt, reason };
}

/** 取 boundaryAt 时点之前最新的一份决策快照（at <= boundaryAt）。 */
export function decisionAt(state: RepoEconomizerState, boundaryAt: number): ToolPruneDecision | undefined {
  let found: ToolPruneDecision | undefined;
  for (const decision of state.toolprune.decisions) {
    if (decision.at <= boundaryAt) found = decision;
  }
  return found;
}

/** 把一份决策快照映射为实际移除集（restored 永远兜底排除）。 */
export function removedForRequest(state: RepoEconomizerState, boundaryAt: number): string[] {
  if (state.toolprune.decisions.length === 0) return [];
  const decision = decisionAt(state, boundaryAt);
  if (decision === undefined) return [];
  // 不在请求路径读实时 restored：restore 已作为新决策快照按 at 生效，避免热缓存期变工具集
  return [...decision.remove];
}

/** 请求级过滤：克隆 system 消息并移除被剪工具声明；不改 durable 存储。 */
export function filterToolDeclarations(messages: readonly Message[], removed: ReadonlySet<string>): Message[] {
  if (removed.size === 0) return [...messages];
  return messages.map((message) => {
    if (message.role !== "system") return message;
    const next = { ...message };
    if (Array.isArray(next.toolsAdded)) {
      const tools = next.toolsAdded.filter((tool) => !removed.has(tool.name));
      if (tools.length === 0) delete next.toolsAdded;
      else next.toolsAdded = tools;
    }
    if (Array.isArray(next.toolsRemoved)) {
      const tools = next.toolsRemoved.filter((tool) => !removed.has(tool.name));
      if (tools.length === 0) delete next.toolsRemoved;
      else next.toolsRemoved = tools;
    }
    return next;
  });
}

/** 规划一次请求的工具声明剪裁；热缓存或无可应用决策时原样返回。 */
export function planRequestPrune(
  state: RepoEconomizerState,
  messages: readonly Message[],
  model: Pick<Model<Api>, "promptCache"> | undefined,
  options: ColdBoundaryOptions,
): { messages: readonly Message[]; removed: string[]; boundary: ColdBoundary } {
  const boundary = detectColdBoundary(messages, model, options);
  if (!boundary.cold) return { messages, removed: [], boundary };
  const removed = removedForRequest(state, boundary.at);
  if (removed.length === 0) return { messages, removed: [], boundary };
  return {
    messages: filterToolDeclarations(messages, new Set(removed)),
    removed,
    boundary,
  };
}

/** 管理面：清空所有决策并保留 restored（仅测试/运维用）。 */
export function resetDecisions(state: RepoEconomizerState): void {
  state.toolprune.decisions = [];
  state.toolprune.promptStreak = {};
  state.toolprune.sessionIds = {};
}
