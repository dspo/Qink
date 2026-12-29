/**
 * Failure-loop intervention（loop guard）：TokenEconomizer loopguard/{state,rules,envelope}
 * 的 TS 移植。
 *
 * 纯函数部分：把 run 的 tool invocations 折叠成 SpiralState（编辑 churn、错误密度、
 * 重复失败签名、验证状态、最近动作摘要），再按原仓阈值级联（hard backstop → 免费
 * gate → judge verdict / strict heuristic fallback）判断是否 stuck；redirect 文本只
 * 镜像 agent 自己的行为，绝不终止 turn。
 */

import { createHash } from "node:crypto";
import type { ResolvedEconomizerOptions, LoopGuardThresholds } from "./config";
import { percentile, type LoopGuardSnapshot } from "./docs";
import { isRecord, type ToolInvocation } from "./transcript";

export const LOOPGUARD_MARKER = "[loop-guard redirect]";
export const ENVELOPE_HISTORY = 500;
export const JUDGE_STALE_MS = 300_000;
export const JUDGE_BASE_GAP = 5;
export const JUDGE_MAX_GAP = 20;

export type EffectiveThresholds = LoopGuardThresholds & { backstopTurns?: number };

const TEST_RUN_RE =
  /(runtests(\.py)?|\bpytest\b|py\.test|manage\.py\s+test|python\s+-m\s+unittest|\btox\b|\bnox\b|\btrial\b|python\d?\s+-c\b)/i;
const VERIFY_RE =
  /(?:^|[\s;&|(])(?:(?:~?\/)?(?:[\w.\-]+\/)*)?(?:pytest|py\.test|tox|nox|vitest|jest|mocha|playwright\s+test|go\s+test|cargo\s+(?:test|nextest)|bun\s+(?:run\s+)?test|npm\s+(?:run\s+)?test|pnpm\s+(?:run\s+)?test|yarn\s+(?:run\s+)?test|mvn(?:\s+\S+)*\s+test|gradlew?(?:\s+\S+)*\s+test|make(?:\s+\S+)*\s+(?:test|check)|ctest|rspec|phpunit|dotnet\s+test|swift\s+test|mix\s+test|rake\s+test|nosetests|trial|coverage\s+run|python\d?\s+-m\s+(?:pytest|unittest|nose|django\s+test)|(?:\.\/)?bin\/test)(?![\w.\-/])/i;
const ERR_RE =
  /Traceback \(most recent call last\)|\b\w*Error\b|\bFAILED\b|\bassert\b|Exception|errors during collection|^# fail [1-9]|^not ok \d|\b[1-9]\d* (?:failing|failures?)\b|Failures: [1-9]|^--- FAIL: |^FAIL\t|^FAIL$/im;
const RUN_FAILED_RE =
  /\b[1-9]\d* (?:failed|errors?)\b|^FAILED \(|^# fail [1-9]|^Tests:.*\b[1-9]\d* failed\b|^\s*[1-9]\d* failing\b|^(?:--- FAIL: |FAIL\t|FAIL$)|^test result: FAILED|^FAILURES!?\s*$|^ERRORS!\s*$|BUILD FAIL/i;
const SOURCE_FILE_RE =
  /\.(?:py|pyi|pyx|pxd|js|jsx|mjs|cjs|ts|tsx|rs|go|java|kt|kts|scala|c|cc|cpp|cxx|h|hh|hpp|rb|php|cs|swift|m|mm|sh|bash|zsh|lua|jl|ex|exs|erl|hs|ml|clj|sql|toml|ya?ml|json|cfg|ini|conf|md|rst|html?|css|scss|vue|svelte|xml|gradle|properties|in)$/i;

export type SpiralState = {
  turns: number;
  editCounts: Record<string, number>;
  errorOutputs: number;
  testRuns: number;
  failSigs: Record<string, number>;
  repeatedFailSigs: number;
  recent: string[];
  /** 最近一次编辑 / 验证的 turn 序号（resolved_proxy 用）。 */
  lastEdit: number;
  lastVerify: number;
  lastVerifyFailed: boolean;
  edits: number;
  verifications: number;
};

export type SpiralSnapshot = {
  editChurn: number;
  distinctEditFiles: number;
  errorOutputs: number;
  stagnation: number;
};

export function emptySpiralState(): SpiralState {
  return {
    turns: 0,
    editCounts: {},
    errorOutputs: 0,
    testRuns: 0,
    failSigs: {},
    repeatedFailSigs: 0,
    recent: [],
    lastEdit: 0,
    lastVerify: 0,
    lastVerifyFailed: false,
    edits: 0,
    verifications: 0,
  };
}

export function editChurn(state: SpiralState): number {
  return Object.values(state.editCounts).reduce((max, n) => Math.max(max, n), 0);
}

export function distinctEditFiles(state: SpiralState): number {
  return Object.keys(state.editCounts).length;
}

export function stagnation(state: SpiralState): number {
  const total = Object.values(state.failSigs).reduce((sum, n) => sum + n, 0);
  return total > 0 ? state.repeatedFailSigs / total : 0;
}

export function snapshotOf(state: SpiralState): SpiralSnapshot {
  return {
    editChurn: editChurn(state),
    distinctEditFiles: distinctEditFiles(state),
    errorOutputs: state.errorOutputs,
    stagnation: stagnation(state),
  };
}

const TOOL_CANON: Record<string, string> = {
  bash: "bash",
  shell: "bash",
  powershell: "bash",
  read: "view",
  view: "view",
  grep: "grep",
  glob: "glob",
  edit: "edit",
  multiedit: "edit",
  str_replace: "edit",
  apply_patch: "edit",
  ast_edit: "edit",
  write: "create",
  create: "create",
};

export function canonTool(name: string): string {
  const lower = (name ?? "").toLowerCase();
  return TOOL_CANON[lower] ?? lower ?? "?";
}

export function basename(path: string): string {
  if (path === "") return "";
  return path.replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? path;
}

function failureSig(text: string): string | undefined {
  if (text === "") return undefined;
  let first: string | undefined;
  for (const line of text.split("\n")) {
    if (ERR_RE.test(line)) {
      first = line;
      break;
    }
  }
  if (first === undefined) return undefined;
  const norm = first.replace(/0x[0-9a-f]+|\d+|\/\S+/gi, "").trim();
  return createHash("md5").update(norm, "utf8").digest("hex").slice(0, 10);
}

/** 从 shell 命令里读出源码文件写入（sed -i / perl -pi / redirect / tee）。 */
export function shellEditTargets(command: string): string[] {
  if (command === "") return [];
  const out = new Set<string>();
  const add = (raw: string): void => {
    const path = raw.replace(/^['"]|['"]$/g, "");
    if (path !== "" && SOURCE_FILE_RE.test(path) && !path.startsWith("/dev/") && !path.startsWith("/tmp/")) {
      out.add(basename(path));
    }
  };
  const sed = /(?:^|[\s;&|(])(?:sed|gsed)\s+[^\n;&|]*?-i[^\s]*\s+(?:-e\s+)?(?:'[^']*'|"[^"]*"|\S+)\s+([^\s;&|]+)/g;
  for (const m of command.matchAll(sed)) add(m[1] ?? "");
  const perl = /(?:^|[\s;&|(])perl\s+[^\n;&|]*?-[a-zA-Z]*i[a-zA-Z]*\s+(?:-e\s+)?(?:'[^']*'|"[^"]*"|\S+)\s+([^\s;&|]+)/g;
  for (const m of command.matchAll(perl)) add(m[1] ?? "");
  const redirect = /(?:^|[\s;&|(])>>?\s*([^\s;&|]+)/g;
  for (const m of command.matchAll(redirect)) add(m[1] ?? "");
  const tee = /\|\s*tee\s+(?:-a\s+)?([^\s;&|]+)/g;
  for (const m of command.matchAll(tee)) add(m[1] ?? "");
  return [...out];
}

function editPaths(inv: ToolInvocation): string[] {
  const args = inv.arguments;
  const paths: string[] = [];
  if (Array.isArray(args.paths)) {
    for (const p of args.paths) if (typeof p === "string") paths.push(basename(p));
  }
  for (const key of ["path", "file_path", "filePath", "relative_path"]) {
    const p = args[key];
    if (typeof p === "string" && p !== "") paths.push(basename(p));
  }
  return [...new Set(paths.filter((p) => p !== ""))];
}

function failureKnown(inv: ToolInvocation): boolean | undefined {
  const details = inv.resultDetails;
  if (isRecord(details) && typeof details.exitCode === "number") return details.exitCode !== 0;
  if (inv.resultTimestamp === undefined && !inv.isError) return undefined;
  return inv.isError;
}

/** 折叠一个工具调用到 SpiralState（原地更新）。 */
export function foldInvocation(state: SpiralState, inv: ToolInvocation): void {
  state.turns += 1;
  const tool = canonTool(inv.name);
  const args = inv.arguments;
  let action = tool || "?";
  if (tool === "edit" || tool === "create") {
    const names = editPaths(inv);
    for (const name of names) {
      state.editCounts[name] = (state.editCounts[name] ?? 0) + 1;
      state.edits += 1;
    }
    if (names.length > 0) {
      state.lastEdit = state.turns;
      action = `edit ${names.join(", ")}`;
    }
  }
  const command = tool === "bash" && typeof args.command === "string" ? args.command : "";
  let verifies = false;
  if (command !== "") {
    const short = command.replace(/\s+/g, " ").trim().slice(0, 90);
    action = `$ ${short}`;
    if (TEST_RUN_RE.test(command) || VERIFY_RE.test(command)) state.testRuns += 1;
    const shellEdits = shellEditTargets(command);
    if (shellEdits.length > 0) {
      state.lastEdit = state.turns;
      state.edits += 1;
      for (const name of shellEdits) state.editCounts[name] = (state.editCounts[name] ?? 0) + 1;
    }
    verifies = VERIFY_RE.test(command);
  } else if (tool === "grep" || tool === "glob") {
    action = `${tool} ${String(args.pattern ?? "").slice(0, 40)}`;
  } else if (tool === "view") {
    action = `view ${basename(String(args.path ?? args.file_path ?? ""))}`;
  }
  const text = inv.resultText ?? "";
  const failed = failureKnown(inv);
  const contentTool = tool === "view" || tool === "grep" || tool === "glob";
  // 对齐上游：content tool 只在失败的调用上读错误标记；非 content 工具明确成功（false）时
  // 不计错误，只有失败或未知才看输出里的错误标记。
  const canFail = contentTool ? failed === true : failed !== false;
  if (verifies) {
    state.lastVerify = state.turns;
    state.verifications += 1;
    // 即使命令退出 0（如 `pytest || true` / `pytest; echo done` 屏蔽了退出码），
    // runner summary 里的失败计数仍判验证失败，避免污染 ended-green envelope。
    const verdict = failed === true ? true : RUN_FAILED_RE.test(text) || (failed === undefined && ERR_RE.test(text));
    state.lastVerifyFailed = verdict;
  }
  if (text !== "" && canFail && ERR_RE.test(text)) {
    state.errorOutputs += 1;
    const sig = failureSig(text);
    if (sig !== undefined) {
      if (sig in state.failSigs) state.repeatedFailSigs += 1;
      state.failSigs[sig] = (state.failSigs[sig] ?? 0) + 1;
      action = `${action}  [err#${sig}]`;
    }
  }
  state.recent.push(`${String(state.turns).padStart(3, " ")}: ${action}`);
  if (state.recent.length > 20) state.recent = state.recent.slice(-20);
}

export function foldInvocations(invocations: readonly ToolInvocation[]): SpiralState {
  const state = emptySpiralState();
  for (const inv of invocations) foldInvocation(state, inv);
  return state;
}

/** 从 transcript 视角拼一条当前 afterTool 的 synthetic invocation（保留结果）。 */
export function syntheticInvocation(
  callId: string,
  name: string,
  args: Record<string, unknown>,
  result: { output?: readonly ({ type: string; text?: string } | unknown)[]; details?: unknown; isError?: boolean },
  contentToText: (content: unknown) => string,
  now: number,
): ToolInvocation {
  return {
    callId,
    name,
    arguments: args as ToolInvocation["arguments"],
    resultText: contentToText(result.output),
    ...(result.details !== undefined ? { resultDetails: result.details } : {}),
    isError: result.isError === true,
    timestamp: now,
    resultTimestamp: now,
  };
}

/** 统计 redirect marker；返回总次数与最后一个 marker 所在 invocation 下标。 */
export function nudgeMarkers(invocations: readonly ToolInvocation[]): { count: number; lastIndex: number } {
  let count = 0;
  let lastIndex = -1;
  invocations.forEach((inv, index) => {
    if (inv.resultText.includes(LOOPGUARD_MARKER)) {
      count += 1;
      lastIndex = index;
    }
  });
  return { count, lastIndex };
}

/** 当前 segment 的 invocations（最后一次 redirect 之后的调用）。 */
export function segmentInvocations(invocations: readonly ToolInvocation[]): ToolInvocation[] {
  const { lastIndex } = nudgeMarkers(invocations);
  return lastIndex < 0 ? [...invocations] : invocations.slice(lastIndex + 1);
}

export function cloneSpiralState(state: SpiralState): SpiralState {
  return {
    turns: state.turns,
    editCounts: { ...state.editCounts },
    errorOutputs: state.errorOutputs,
    testRuns: state.testRuns,
    failSigs: { ...state.failSigs },
    repeatedFailSigs: state.repeatedFailSigs,
    recent: [...state.recent],
    lastEdit: state.lastEdit,
    lastVerify: state.lastVerify,
    lastVerifyFailed: state.lastVerifyFailed,
    edits: state.edits,
    verifications: state.verifications,
  };
}

/**
 * 一个 run 的增量 fold 缓存：按 completed invocation 顺序累积 whole / 当前 segment
 * （redirect marker 之后的状态重置）与 nudge 计数，避免每个 afterTool 全量重扫 run。
 */
export class TurnAccumulator {
  whole: SpiralState = emptySpiralState();
  segment: SpiralState = emptySpiralState();
  markers = 0;

  addCompleted(inv: ToolInvocation): void {
    foldInvocation(this.whole, inv);
    if (inv.resultText.includes(LOOPGUARD_MARKER)) {
      this.markers += 1;
      this.segment = emptySpiralState();
    } else {
      foldInvocation(this.segment, inv);
    }
  }

  viewWith(current?: ToolInvocation): { whole: SpiralState; segment: SpiralState; markers: number } {
    if (current === undefined) {
      return { whole: cloneSpiralState(this.whole), segment: cloneSpiralState(this.segment), markers: this.markers };
    }
    const whole = cloneSpiralState(this.whole);
    foldInvocation(whole, current);
    const segment = cloneSpiralState(this.segment);
    foldInvocation(segment, current);
    return { whole, segment, markers: this.markers };
  }
}

// ── rules（对齐原仓 loopguard/rules.py）──────────────────────────────────────

export function gateForJudge(state: SpiralState, thr: LoopGuardThresholds): boolean {
  if (state.turns < thr.gateMinTurns) return false;
  return state.repeatedFailSigs >= 1 || state.errorOutputs >= thr.gateErrorOutputs;
}

export function isStuck(state: SpiralState, thr: LoopGuardThresholds): boolean {
  if (state.turns < thr.minTurns) return false;
  const churny = editChurn(state) >= thr.editChurn || distinctEditFiles(state) >= thr.distinctEditFiles;
  const noisy = state.errorOutputs >= thr.errorOutputs;
  const repeating = stagnation(state) >= thr.stagnation;
  return churny && noisy && repeating;
}

export function envelopeOf(samples: readonly number[], thr: LoopGuardThresholds): number | undefined {
  if (samples.length < thr.envelopeMinSamples) return undefined;
  const p = percentile(samples, thr.envelopePct);
  return p === undefined ? undefined : p * thr.envelopeMargin;
}

function clamp(value: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, value));
}

/** 对齐原仓 EnvelopeTracker.thresholds：turn-scale 门槛 + resolved-snapshot 信号门槛自适应。 */
export function thresholdsFor(
  samples: readonly number[],
  base: LoopGuardThresholds,
  snapshots: readonly LoopGuardSnapshot[] = [],
): EffectiveThresholds {
  const env = envelopeOf(samples, base);
  const thr: EffectiveThresholds = { ...base };
  if (env !== undefined) {
    thr.backstopTurns = env * base.backstopMult;
  }
  if (samples.length < base.envelopeMinSamples) return thr;
  const p90 = percentile(samples, 90) ?? 0;
  if (base.gateMinTurns >= 6) thr.gateMinTurns = clamp(Math.round(0.6 * p90), 6, base.gateMinTurns);
  if (base.minTurns >= 8) thr.minTurns = clamp(Math.round(0.6 * p90), 8, base.minTurns);
  // resolved-snapshot 信号门槛自适应（原仓 EnvelopeTracker.thresholds）：取 max(base, p90+1)，
  // 让 churn/错误本就偏高的仓库不早于原仓被 nudge。
  if (snapshots.length > 0) {
    const values = (key: keyof LoopGuardSnapshot): number[] => snapshots.map((snap) => snap[key] ?? 0);
    thr.editChurn = Math.max(base.editChurn, Math.ceil((percentile(values("editChurn"), 90) ?? 0) + 1));
    thr.distinctEditFiles = Math.max(
      base.distinctEditFiles,
      Math.ceil((percentile(values("distinctEditFiles"), 90) ?? 0) + 1),
    );
    thr.errorOutputs = Math.max(base.errorOutputs, Math.ceil((percentile(values("errorOutputs"), 90) ?? 0) + 1));
    thr.gateErrorOutputs = Math.max(base.gateErrorOutputs, thr.errorOutputs);
    const p90Stagnation = percentile(values("stagnation"), 90) ?? 0;
    thr.stagnation = Math.max(base.stagnation, Math.round(p90Stagnation * 1000) / 1000);
  }
  return thr;
}

export function resolvedProxy(state: SpiralState, stoppedNormally = true): boolean {
  if (!stoppedNormally || state.turns === 0) return false;
  return !(state.lastVerifyFailed && state.lastVerify > state.lastEdit);
}

export function recentDigest(state: SpiralState, envelope?: number): string {
  const lines = [...state.recent];
  if (envelope !== undefined) lines.push(`(this repository's usual resolved turn is ~${Math.round(envelope)} tool calls)`);
  return lines.join("\n");
}

export function nudgeText(state: SpiralState): string {
  const busiestEntry = Object.entries(state.editCounts).sort((a, b) => b[1] - a[1])[0];
  const busiest = busiestEntry?.[0] ?? "one file";
  const edits = Object.values(state.editCounts).reduce((sum, n) => sum + n, 0);
  return (
    "Process check (automated): so far you've made " +
    `${edits} edits across ${distinctEditFiles(state)} file(s) (most to \`${busiest}\`) and run ` +
    `${state.testRuns} verification(s), and the same failure has recurred ` +
    `${state.repeatedFailSigs} time(s) without the tests going green. This ` +
    "looks like a repetitive loop. Do NOT stop — instead step back and try a " +
    "MATERIALLY DIFFERENT hypothesis: re-read the failing test's expectation, " +
    "consider a different file or root cause than the ones you've been editing, " +
    "and verify the new hypothesis directly before editing again."
  );
}

export type GuardVerdict = {
  stuck: boolean;
  reason: string;
  via: "backstop" | "judge" | "heuristic";
};

export type JudgeLike = {
  stuck: boolean | null;
  confidence: number;
  reason: string;
};

/** 一次 afterTool / afterTools 的判定（不含 rate-limit：调用方提供当前有效 judge 结果）。 */
export function assessGuard(input: {
  segmentState: SpiralState;
  cumTurns: number;
  envelope: number | undefined;
  thresholds: EffectiveThresholds;
  judge?: JudgeLike;
  judgeEnabled: boolean;
}): GuardVerdict | undefined {
  const { segmentState, cumTurns, envelope, thresholds: thr, judge, judgeEnabled } = input;
  const backstop = thr.backstopTurns;
  if (backstop !== undefined && cumTurns >= backstop && isStuck(segmentState, thr)) {
    return {
      stuck: true,
      reason: `cum-backstop:${cumTurns}>=${Math.round(backstop)}t`,
      via: "backstop",
    };
  }
  if (envelope === undefined) return undefined; // 冷启动：repo 还没有足够 ended-green 样本
  if (judgeEnabled) {
    if (judge === undefined) return undefined; // judge 还没给出 verdict
    if (judge.stuck === true && judge.confidence >= thr.judgeConfidence) {
      return {
        stuck: true,
        reason: `judge-stuck@${judge.confidence.toFixed(2)}:${judge.reason.slice(0, 60)}`,
        via: "judge",
      };
    }
    if (judge.stuck === null && thr.nudgeOnAmbiguous && segmentState.turns >= envelope) {
      return { stuck: true, reason: "judge-ambiguous-past-envelope", via: "judge" };
    }
    return undefined;
  }
  if (!isStuck(segmentState, thr)) return undefined;
  if (segmentState.turns >= envelope) return { stuck: true, reason: `envelope:${segmentState.turns}>=${Math.round(envelope)}`, via: "heuristic" };
  return undefined;
}

/** judge verdict 是否仍适用于当前 run/segment。 */
export function verdictUsable(
  verdict: { runTaskId?: number; segment: number; status: "ok" | "error"; turns: number } | undefined,
  runTaskId: number | undefined,
  segment: number,
  currentTurns: number,
): boolean {
  if (verdict === undefined || verdict.status !== "ok") return false;
  if (runTaskId !== undefined && verdict.runTaskId !== undefined && verdict.runTaskId !== runTaskId) return false;
  if (verdict.segment !== segment) return false;
  return verdict.turns <= currentTurns;
}

/** 是否该派发新的 judge（rate-limit + gate + envelope 已冷启动）。 */
export function shouldDispatchJudge(input: {
  state: SpiralState;
  thresholds: EffectiveThresholds;
  envelope: number | undefined;
  judgeEnabled: boolean;
  lastJudgeTurn?: number;
  judgeGap: number;
  pending?: { segment: number; since: number; runTaskId?: number };
  now: number;
}): boolean {
  if (!input.judgeEnabled || input.envelope === undefined) return false;
  const overEnvelope =
    input.thresholds.gateOverEnvelope && input.state.turns >= input.envelope;
  if (!gateForJudge(input.state, input.thresholds) && !overEnvelope) return false;
  if (input.pending !== undefined && input.now - input.pending.since < JUDGE_STALE_MS) return false;
  if (input.lastJudgeTurn !== undefined && input.state.turns - input.lastJudgeTurn < input.judgeGap) return false;
  return true;
}

export const STUCK_JUDGE_SYSTEM = (
  "You monitor an AI coding agent that is partway through ONE task in a software repo. " +
  "A cheap heuristic flagged its recent process as a possible UNPRODUCTIVE LOOP. Read " +
  "the leakage-safe digest of its RECENT actions and judge whether it is genuinely " +
  "STUCK — repeating the same kind of edit/test/failure with no progress toward green " +
  "tests, unlikely to recover if it keeps going the same way — versus still making " +
  "real progress (changing failures, narrowing the problem, exploring new hypotheses).\n\n" +
  "Judge ONLY the workflow from the digest; do NOT infer the task's solution or which " +
  "lines to change. Favor SPARING (stuck=false) when there is any sign of progress; " +
  "only return stuck=true with high confidence for a clear, repetitive dead-end.\n\n" +
  "When stuck is true, also write a SHORT redirect (2-4 sentences) addressed to the agent " +
  "that: (1) names the specific repetitive pattern you actually see in the digest; " +
  "(2) proposes a MATERIALLY DIFFERENT next step. HARD CONSTRAINTS for \"nudge\": Do NOT " +
  "tell it to stop, give up, or reduce effort — only redirect. Do NOT infer the task's " +
  "solution, name specific line numbers to change, or reference any code/identifier you " +
  "cannot see in the digest. Set \"nudge\" to \"\" when stuck is false.\n" +
  "Return ONLY a JSON object: {\"stuck\": bool, \"confidence\": <0.0-1.0>, " +
  "\"reason\": \"<short leakage-safe justification>\", \"nudge\": \"<redirect or empty>\"}."
);

export type JudgeParse = { stuck: boolean | null; confidence: number; reason: string; nudge?: string };

export function parseJudgeResponse(raw: string): JudgeParse {
  const match = /\{[\s\S]*\}/.exec(raw ?? "");
  if (match === null) return { stuck: null, confidence: 0, reason: "invalid-judge-json" };
  try {
    const obj: unknown = JSON.parse(match[0]);
    if (!isRecord(obj)) return { stuck: null, confidence: 0, reason: "invalid-judge-json" };
    const stuck = typeof obj.stuck === "boolean" ? obj.stuck : null;
    const confidence = Math.max(0, Math.min(1, typeof obj.confidence === "number" ? obj.confidence : 0));
    const reason = typeof obj.reason === "string" ? obj.reason.slice(0, 160) : "";
    const nudge = stuck === true && typeof obj.nudge === "string" && obj.nudge.trim() !== "" ? obj.nudge.trim().slice(0, 1200) : undefined;
    return { stuck, confidence, reason, ...(nudge !== undefined ? { nudge } : {}) };
  } catch {
    return { stuck: null, confidence: 0, reason: "invalid-judge-json" };
  }
}

export function buildJudgePrompt(digest: string): string {
  return `${STUCK_JUDGE_SYSTEM}\n\nRecent process digest:\n${digest}\n\nReturn the JSON verdict:`;
}

export function noticeMessage(reason: string, turns: number): string {
  return `Loop guard: this turn still looks stuck after a redirect (${reason}, ${turns} tool calls). Press Stop to interrupt it.`;
}

export type { ResolvedEconomizerOptions };
