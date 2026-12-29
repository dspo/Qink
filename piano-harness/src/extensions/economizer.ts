/**
 * Piano economizer 扩展：TokenEconomizer 三板斧（micro-skills / tool pruning /
 * failure-loop intervention）在 durable 扩展机制上的统一装配。
 *
 * 约定（架构事实）：
 *   - hook 只读 engaged 的 committed docs/entries，并在请求路径上做确定性变换
 *     （beforeRequest 过滤工具声明；afterTool 往工具结果追加 redirect）；
 *   - 所有持久状态更新都在 tasks 的 commit 里（FoldRunTask / JudgeTask / ...）；
 *   - tool pruning 只在新请求确认吃不到缓存（冷边界）时应用，工具集在同一活跃期
 *     保持粘性；热缓存期间绝不改工具声明。
 */

import type { Context } from "@earendil-works/chord/context";
import {
  GenerationTask,
  LiveDoc,
  ToolTask,
  defineExtension,
  hook,
  hookTask,
  section,
  type Extension,
  type HookApi,
  type HookTask,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import type { EntryId } from "@earendil-works/pi-durable";
import {
  microSkillsEnvFactsEnabled,
  microSkillsProposerEnabled,
  type ResolvedEconomizerOptions,
} from "../economizer/config";
import {
  EconomizerConvDoc,
  EconomizerRepoDoc,
  emptyConvState,
  normalizeConvState,
  normalizeRepoState,
  type RepoEconomizerState,
} from "../economizer/docs";
import {
  JUDGE_BASE_GAP,
  LOOPGUARD_MARKER,
  assessGuard,
  envelopeOf,
  foldInvocations,
  nudgeMarkers,
  nudgeText,
  recentDigest,
  segmentInvocations,
  shouldDispatchJudge,
  syntheticInvocation,
  noticeMessage,
  thresholdsFor,
  verdictUsable,
} from "../economizer/loopguard";
import { renderFacts } from "../economizer/microskills";
import { RunInvocationTracker } from "../economizer/run-cache";
import { repositoryTop } from "../economizer/repo-key";
import { configureEconomizerRuntime, DispatchJudgeTask, FoldRunTask, JudgeTask, ProposeFactsTask, RecordNoticeTask } from "../economizer/tasks";
import { planRequestPrune } from "../economizer/toolprune";
import {
  loadCurrentRunEntries,
  loadEntriesAscending,
  textOfContent,
} from "../economizer/transcript";

async function readConv(api: Pick<HookApi, "conversationId"> & Pick<HookApi, "snapshot">, context: Context) {
  const snap = await api.snapshot(EconomizerConvDoc, api.conversationId, context);
  return normalizeConvState(snap, emptyConvState(0, false));
}

async function readRepo(
  api: Pick<HookApi, "snapshot">,
  repoKey: string,
  context: Context,
): Promise<RepoEconomizerState> {
  const snap = await api.snapshot(EconomizerRepoDoc, repoKey, context);
  return normalizeRepoState(snap, repoKey);
}

function resultOutputContent(result: ToolExecutionResult): unknown {
  return result.output ?? [];
}

function appendRedirect(result: ToolExecutionResult, redirect: string): ToolExecutionResult {
  const existing = Array.isArray(result.output) ? result.output : [];
  return {
    ...result,
    output: [...existing, { type: "text", text: `${LOOPGUARD_MARKER}\n${redirect}` }],
    diagnostics: [
      ...(result.diagnostics ?? []),
      { severity: "info", code: "loopguard.nudge", message: "Loop guard redirect appended." },
    ],
  };
}

export function createPianoEconomizerExtension(cfg: ResolvedEconomizerOptions): Extension {
  configureEconomizerRuntime(cfg);
  /** 并行工具调用的 redirect 去重（同一轮多个 afterTool 可能并发；transcript 尚无 marker）。 */
  const tentativeNudges = new Map<number, { runTaskId: number; count: number }>(); // conversationId → 本轮已（含并发中）发出的 redirect 数
  const runTrackers = new Map<number, RunInvocationTracker>();
  const enabled = cfg.microskills !== "off" || cfg.toolprune || cfg.loopguard;

  /** 同步当前 run 的增量 fold 缓存（只加载上次之后的新 entries；首见/换 run 时从 run.first 建）。 */
  const syncRunTracker = async (api: HookApi, context: Context, run: { first?: EntryId }): Promise<RunInvocationTracker> => {
    const conversationId = api.conversationId as unknown as number;
    const runKey = (run.first as unknown as number | undefined) ?? 0;
    let tracker = runTrackers.get(conversationId);
    if (tracker === undefined || tracker.runKey !== runKey) {
      tracker = new RunInvocationTracker(runKey);
      if (run.first !== undefined) {
        const entries = await loadEntriesAscending(api, { minEntryId: run.first }, context);
        tracker.ingest(entries);
      } else {
        const entries = await loadCurrentRunEntries(api, context);
        tracker.ingest(entries);
      }
      runTrackers.set(conversationId, tracker);
      if (runTrackers.size > 128) {
        const oldest = runTrackers.keys().next().value;
        if (oldest !== undefined && oldest !== conversationId) runTrackers.delete(oldest);
      }
    } else if (tracker.lastEntryId > 0) {
      const entries = await loadEntriesAscending(
        api,
        { minEntryId: (tracker.lastEntryId + 1) as EntryId },
        context,
      );
      if (entries.length > 0) tracker.ingest(entries);
    }
    return tracker;
  };

  const sections = [];
  if (cfg.microskills !== "off") {
    sections.push(
      section("micro_skills", async (input, context) => {
        // 与 hooks/tasks 统一口径：只认 conversation 显式配置的 agent.cwd；没有 cwd 就跳过
        //（不用 env 的 stateRoot 默认值，也不回落 sidecar process.cwd()）。
        const cwd = input.agent.cwd;
        if (cwd === undefined) return undefined;
        const convSnap = await input.read.snapshot(EconomizerConvDoc, input.conversationId, context);
        const conv = normalizeConvState(convSnap, emptyConvState(0, false));
        if (conv.child || conv.createdAt <= 0) return undefined;
        if (conv.microSkillsText !== undefined) {
          const frozen = conv.microSkillsText.trimEnd();
          return frozen === "" ? undefined : frozen;
        }
        const repoKey = repositoryTop(cwd);
        if (repoKey === undefined) return undefined;
        const repoSnap = await input.read.snapshot(EconomizerRepoDoc, repoKey, context);
        if (repoSnap === undefined) return undefined;
        const repo = normalizeRepoState(repoSnap, repoKey);
        const text = renderFacts(Object.values(repo.microskills.facts), {
          asOf: conv.createdAt,
          maxFacts: cfg.microskillsMaxFacts,
          maxTokens: cfg.microskillsMaxTokens,
          envfacts: microSkillsEnvFactsEnabled(cfg.microskills),
          proposer: microSkillsProposerEnabled(cfg.microskills),
        });
        const trimmed = text.trimEnd();
        return trimmed === "" ? undefined : trimmed;
      }),
    );
  }

  const hooks = [];

  if (cfg.toolprune) {
    hooks.push(
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const agent = await api.agent(context);
          const repoKey = repositoryTop(agent.cwd);
          if (repoKey === undefined) return undefined;
          const repo = await readRepo(api, repoKey, context);
          if (repo.toolprune.decisions.length === 0) return undefined;
          const ref = agent.model;
          const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
          const plan = planRequestPrune(repo, request.messages, model, {
            retention: cfg.cacheRetention,
            quietMinutes: cfg.toolpruneQuietMinutes,
            now: api.now(),
            ...(ref !== undefined ? { currentModel: ref } : {}),
          });
          if (plan.removed.length === 0) return undefined;
          return { messages: plan.messages };
        },
      }),
    );
  }

  if (enabled) {
    hooks.push(
      hook(GenerationTask, {
        afterRun: async (run, api, context) => {
          const conversationId = api.conversationId as unknown as number;
          tentativeNudges.delete(conversationId);
          runTrackers.delete(conversationId);
          const conv = await readConv(api, context);
          if (conv.child) return undefined;
          return {
            tasks: [
              hookTask(FoldRunTask, {
                first: run.first as unknown as number,
                last: run.last as unknown as number,
                reason: run.reason,
              }),
            ],
          };
        },
      }),
    );
  }

  if (cfg.loopguard) {
    hooks.push(
      hook(ToolTask, {
        afterTool: async (call, result, api, context) => {
          if (call.parent !== undefined) return undefined; // nested codemode 调用不参与 turn 折叠
          const conv = await readConv(api, context);
          if (conv.child) return undefined;
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          const run = live?.run;
          if (run === undefined) return undefined;
          const tracker = await syncRunTracker(api, context, run.first !== undefined ? { first: run.first } : {});
          const current = syntheticInvocation(
            call.id,
            call.name,
            call.arguments as Record<string, unknown>,
            { output: resultOutputContent(result) as readonly unknown[], ...(result.details !== undefined ? { details: result.details } : {}), ...(result.isError === true ? { isError: true } : {}) },
            textOfContent,
            api.now(),
          );
          const view = tracker.viewWith(current);
          const segmentState = view.segment;
          const whole = view.whole;
          const markers = view.markers;
          const convId = api.conversationId as unknown as number;
          // generation taskId 每轮模型请求都会换（run 的 generation 在轮次间移交）；run.first 是
          // durable 记录的稳定 run 首条目 id，作为本轮 turn 的身份。
          const runKey = (run.first as unknown as number | undefined) ?? 0;
          const recorded = tentativeNudges.get(convId);
          const tentative = recorded !== undefined && recorded.runTaskId === runKey ? recorded.count : 0;
          const effectiveNudges = Math.max(markers, tentative);
          if (effectiveNudges >= cfg.loopguardNudges) return undefined;
          const agent = await api.agent(context);
          const repoKey = repositoryTop(agent.cwd);
          if (repoKey === undefined) return undefined;
          const repo = await readRepo(api, repoKey, context);
          const samples = repo.loopguard.samples;
          const thresholds = thresholdsFor(samples, cfg.loopguardThresholds, repo.loopguard.snapshots);
          const envelope = envelopeOf(samples, cfg.loopguardThresholds);
          const verdict = conv.loopguard.judge;
          const usable = verdictUsable(verdict, runKey, effectiveNudges, segmentState.turns);
          const judge = usable && verdict !== undefined
            ? { stuck: verdict.stuck, confidence: verdict.confidence, reason: verdict.reason }
            : undefined;
          const decision = assessGuard({
            segmentState,
            cumTurns: whole.turns,
            envelope,
            thresholds,
            ...(judge !== undefined ? { judge } : {}),
            judgeEnabled: cfg.loopguardJudge,
          });
          if (decision === undefined) return undefined;
          tentativeNudges.set(convId, { runTaskId: runKey, count: effectiveNudges + 1 });
          const redirect =
            usable && verdict?.nudge !== undefined && verdict.nudge.trim() !== ""
              ? verdict.nudge.trim()
              : nudgeText(segmentState);
          return appendRedirect(result, redirect);
        },
      }),
      hook(GenerationTask, {
        afterTools: async (_assistant, _results, api, context) => {
          const conv = await readConv(api, context);
          if (conv.child) return undefined;
          const live = await api.snapshot(LiveDoc, api.conversationId, context);
          const run = live?.run;
          if (run === undefined) return undefined;
          const tracker = await syncRunTracker(api, context, run.first !== undefined ? { first: run.first } : {});
          const view = tracker.viewWith();
          const markersCount = view.markers;
          const segmentState = view.segment;
          const whole = view.whole;
          const agent = await api.agent(context);
          const repoKey = repositoryTop(agent.cwd);
          if (repoKey === undefined) return undefined;
          const repo = await readRepo(api, repoKey, context);
          const samples = repo.loopguard.samples;
          const thresholds = thresholdsFor(samples, cfg.loopguardThresholds, repo.loopguard.snapshots);
          const envelope = envelopeOf(samples, cfg.loopguardThresholds);
          const runKey = (run.first as unknown as number | undefined) ?? 0;
          const verdict = conv.loopguard.judge;
          const usable = verdictUsable(verdict, runKey, markersCount, segmentState.turns);
          const judge = usable && verdict !== undefined
            ? { stuck: verdict.stuck, confidence: verdict.confidence, reason: verdict.reason }
            : undefined;
          const tasks: HookTask[] = [];

          // 二次卡死：redirect 用尽后仍判定 stuck → 写一条给用户的提示（绝不 abort）
          const decision = assessGuard({
            segmentState,
            cumTurns: whole.turns,
            envelope,
            thresholds,
            ...(judge !== undefined ? { judge } : {}),
            judgeEnabled: cfg.loopguardJudge,
          });
          if (
            decision !== undefined &&
            markersCount >= cfg.loopguardNudges &&
            conv.loopguard.notice?.runTaskId !== runKey
          ) {
            const message = noticeMessage(decision.reason, whole.turns);
            tasks.push(
              hookTask(RecordNoticeTask, {
                message,
                reason: decision.reason,
                turns: whole.turns,
                runTaskId: runKey,
              }),
            );
          }

          // 派发后台 judge（不阻塞本轮 / 不阻塞下一次请求）
          const sameScope = verdict !== undefined && verdict.segment === markersCount && verdict.runTaskId === runKey;
          const lastJudgeTurn = sameScope ? verdict.turns : undefined;
          if (
            shouldDispatchJudge({
              state: segmentState,
              thresholds,
              envelope,
              judgeEnabled: cfg.loopguardJudge,
              ...(lastJudgeTurn !== undefined ? { lastJudgeTurn } : {}),
              judgeGap: conv.loopguard.judgeGap ?? JUDGE_BASE_GAP,
              ...(conv.loopguard.judgePending !== undefined ? { pending: conv.loopguard.judgePending } : {}),
              now: api.now(),
            }) &&
            !usable
          ) {
            const digest = recentDigest(segmentState, envelope);
            if (digest.trim() !== "") {
              tasks.push(
                hookTask(DispatchJudgeTask, {
                  conversationId: api.conversationId as unknown as number,
                  digest,
                  turns: segmentState.turns,
                  segment: markersCount,
                  runTaskId: runKey,
                }),
              );
            }
          }
          return tasks.length > 0 ? { tasks } : undefined;
        },
      }),
    );
  }

  return defineExtension({
    name: "piano-economizer",
    ...(sections.length > 0 ? { sections } : {}),
    ...(hooks.length > 0 ? { hooks } : {}),
    tasks: [FoldRunTask, RecordNoticeTask, DispatchJudgeTask, JudgeTask, ProposeFactsTask],
  });
}
