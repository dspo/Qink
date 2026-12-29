/**
 * economizer 的 durable tasks：
 *   - `FoldRunTask`：afterRun 触发（hookTask，快，只做确定性折叠 + commit）；
 *     更新 repo doc 的 micro-skills / tool pruning 证据 / loopguard envelope。
 *   - `RecordNoticeTask`：afterTools 触发，把 loop guard 的「仍卡住」提示写入 conv doc。
 *   - `DispatchJudgeTask`（hookTask，快）创建一个 conversation-owned + background 的
 *     `JudgeTask`，并写 judgePending；judge 模型调用不阻塞工具轮次。
 *   - `JudgeTask`：后台调用 Models.complete 判 stuck/productive，结果写回 conv doc，
 *     usage 记入 pi.usage.tools。
 */

import { defineTask, recordUsage, type EntryId, type Task } from "@earendil-works/pi-durable";
import { microSkillsEnvFactsEnabled, microSkillsProposerEnabled, type ResolvedEconomizerOptions } from "./config";
import {
  EconomizerConvDoc,
  EconomizerRepoDoc,
  emptyConvState,
  normalizeConvState,
} from "./docs";
import {
  ENVELOPE_HISTORY,
  JUDGE_BASE_GAP,
  JUDGE_MAX_GAP,
  buildJudgePrompt,
  foldInvocations,
  parseJudgeResponse,
  resolvedProxy,
  snapshotOf,
} from "./loopguard";
import { PROPOSER_PROMPT, applyProposedFacts, factClaim, foldMicroSkillsRun, proposerDigest, renderFacts, selectFacts } from "./microskills";
import { repositoryTop } from "./repo-key";
import { recordRunEvidence } from "./toolprune";
import { assistantText, loadEntriesAscending, toolInvocations } from "./transcript";

/** 当前进程生效的配置（extension 装配时设置；与 ShellJobTask 的 module 状态同型）。 */
let activeConfig: ResolvedEconomizerOptions | undefined;

export function configureEconomizerRuntime(config: ResolvedEconomizerOptions): void {
  activeConfig = config;
}

function config(): ResolvedEconomizerOptions {
  if (activeConfig === undefined) throw new Error("economizer runtime 未配置（缺少 extension 装配）");
  return activeConfig;
}

// ── FoldRunTask ───────────────────────────────────────────────────────────────

export type FoldRunInput = {
  first: number;
  last: number;
  reason: string;
};

export type FoldRunState = { phase: "fold" | "done" };

export const FoldRunTask: Task<FoldRunInput, FoldRunState, null, object> = defineTask({
  name: "piano.economizer.fold",
  version: 1,
  initial: (_input: FoldRunInput): FoldRunState => ({ phase: "fold" }),
  phases: {
    fold: async (task, runtime, context) => {
      const cfg = config();
      const conv = normalizeConvState(
        await runtime.snapshot(EconomizerConvDoc, runtime.conversationId, context),
        emptyConvState(runtime.now(), false),
      );
      if (conv.child) {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
        return;
      }
      const agent = await runtime.agent(context);
      const repoKey = repositoryTop(agent.cwd);
      if (repoKey === undefined) {
        // 会话没有显式 cwd：跳过 economizer（不静默归到 sidecar 的 process.cwd()）。
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
          context,
        );
        return;
      }
      const entries = await loadEntriesAscending(
        runtime,
        { minEntryId: task.input.first as EntryId, maxEntryId: task.input.last as EntryId },
        context,
      );
      const invocations = toolInvocations(entries);
      const offered = agent.tools.map((tool) => tool.name);
      const used = [...new Set(invocations.map((inv) => inv.name))];
      const now = runtime.now();
      await runtime.commit(async (tx) => {
        const convDoc = await tx.doc(EconomizerConvDoc, runtime.conversationId);
        const repo = await tx.doc(EconomizerRepoDoc, repoKey, { repo: repoKey });
        if (cfg.microskills !== "off") {
          const envfactsEnabled = microSkillsEnvFactsEnabled(cfg.microskills);
          const proposerEnabled = microSkillsProposerEnabled(cfg.microskills);
          const sourceFilter = { envfacts: envfactsEnabled, proposer: proposerEnabled };
          // 首次 fold 前冻结会话的 micro-skills 块（含空串）：之后 repo 变化不再改它，
          // 保证同一 conversation 的 section 文本稳定（prompt cache 粘性）。
          if (convDoc.microSkillsText === undefined) {
            const chosen = selectFacts(Object.values(repo.microskills.facts), {
              asOf: conv.createdAt,
              maxFacts: cfg.microskillsMaxFacts,
              maxTokens: cfg.microskillsMaxTokens,
              ...sourceFilter,
            });
            convDoc.microSkillsText = renderFacts(Object.values(repo.microskills.facts), {
              asOf: conv.createdAt,
              maxFacts: cfg.microskillsMaxFacts,
              maxTokens: cfg.microskillsMaxTokens,
              ...sourceFilter,
            });
            convDoc.microSkillsIds = chosen.map((fact) => fact.id);
          } else if (convDoc.microSkillsIds === undefined) {
            // 兼容 5d9a246a 时期只有冻结文本、尚无 ids 的会话：按冻结文本里的 claim 行反推，
            // 不用当前 firing gate/source 重算历史会话的注入集。
            const frozen = convDoc.microSkillsText;
            convDoc.microSkillsIds = Object.values(repo.microskills.facts)
              .filter((fact) => {
                const claim = factClaim(fact);
                return claim !== "" && frozen.includes(`- ${claim}`);
              })
              .map((fact) => fact.id);
          }
          const injected = convDoc.microSkillsIds;
          foldMicroSkillsRun(repo, invocations, {
            now,
            maxFacts: cfg.microskillsMaxFacts,
            maxTokens: cfg.microskillsMaxTokens,
            injectedIds: new Set(injected),
            envfacts: envfactsEnabled,
          });
          if (proposerEnabled) {
            repo.microskills.sincePropose = (repo.microskills.sincePropose ?? 0) + 1;
            if (repo.microskills.sincePropose >= cfg.microskillsProposeEvery) {
              repo.microskills.sincePropose = 0;
              const digest = proposerDigest(invocations);
              if (digest.trim() !== "") {
                await tx.createTask(
                  ProposeFactsTask,
                  { conversationId: runtime.conversationId as unknown as number, repoKey, digest },
                  { ownership: { kind: "conversation" }, conversationId: runtime.conversationId, background: true },
                );
              }
            }
          }
        }
        if (cfg.toolprune) {
          recordRunEvidence(
            repo,
            { offered, used, conversationId: runtime.conversationId, now },
            cfg,
          );
        }
        if (cfg.loopguard && invocations.length > 0) {
          const whole = foldInvocations(invocations);
          if (resolvedProxy(whole, true)) {
            repo.loopguard.samples.push(whole.turns);
            repo.loopguard.snapshots.push(snapshotOf(whole));
            if (repo.loopguard.samples.length > ENVELOPE_HISTORY) {
              repo.loopguard.samples = repo.loopguard.samples.slice(-ENVELOPE_HISTORY);
            }
            if (repo.loopguard.snapshots.length > ENVELOPE_HISTORY) {
              repo.loopguard.snapshots = repo.loopguard.snapshots.slice(-ENVELOPE_HISTORY);
            }
          }
        }
        repo.updatedAt = now;
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
    done: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", result: null } }),
      context,
    );
  },
});

// ── RecordNoticeTask ─────────────────────────────────────────────────────────

export type NoticeInput = {
  message: string;
  reason: string;
  turns: number;
  runTaskId?: number;
};

export type NoticeState = { phase: "write" | "done" };

export const RecordNoticeTask: Task<NoticeInput, NoticeState, null, object> = defineTask({
  name: "piano.economizer.notice",
  version: 1,
  initial: (_input: NoticeInput): NoticeState => ({ phase: "write" }),
  phases: {
    write: async (task, runtime, context) => {
      await runtime.commit(async (tx) => {
        const conv = await tx.doc(EconomizerConvDoc, runtime.conversationId);
        conv.loopguard.notice = {
          message: task.input.message,
          reason: task.input.reason,
          turns: task.input.turns,
          at: runtime.now(),
          ...(task.input.runTaskId !== undefined ? { runTaskId: task.input.runTaskId } : {}),
        };
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
    done: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", result: null } }),
      context,
    );
  },
});

// ── ProposeFactsTask（microskills 含 distiller 时的后台 LLM proposer）─────────

export type ProposeInput = {
  conversationId: number;
  repoKey: string;
  digest: string;
};

export type ProposeState = { phase: "run" | "done" };

export const ProposeFactsTask: Task<ProposeInput, ProposeState, null, object> = defineTask({
  name: "piano.economizer.propose",
  version: 1,
  initial: (_input: ProposeInput): ProposeState => ({ phase: "run" }),
  phases: {
    run: async (task, runtime, context) => {
      const cfg = config();
      const now = runtime.now();
      let message: Awaited<ReturnType<typeof runtime.models.complete>> | undefined;
      try {
        if (!microSkillsProposerEnabled(cfg.microskills)) throw new Error("microskills proposer disabled");
        const agent = await runtime.agent(context);
        const ref = agent.model;
        if (ref === undefined) throw new Error("no model configured");
        const model = runtime.models.getModel(ref.provider, ref.modelId);
        if (model === undefined) throw new Error(`model not found: ${ref.provider}/${ref.modelId}`);
        const prompt = `${PROPOSER_PROMPT}\n\nRecent shell activity digest:\n${task.input.digest}\n\nReturn the JSON array:`;
        message = await runtime.models.complete(
          model,
          { messages: [{ role: "user", content: prompt, timestamp: now }] },
          { signal: runtime.signal, maxTokens: 512 },
        );
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          throw new Error(message.errorMessage ?? `proposer stopReason=${message.stopReason}`);
        }
        const raw = assistantText(message.content);
        await runtime.commit(async (tx) => {
          const repo = await tx.doc(EconomizerRepoDoc, task.input.repoKey, { repo: task.input.repoKey });
          applyProposedFacts(repo, raw);
          repo.updatedAt = now;
          if (message?.usage !== undefined) {
            await recordUsage(tx, runtime.conversationId, "tools", "pianoeconomizer.proposer", message.usage);
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        cfg.report(`microskills proposer failed: ${text}`);
        await runtime.commit(async (tx) => {
          if (message?.usage !== undefined) {
            await recordUsage(tx, runtime.conversationId, "tools", "pianoeconomizer.proposer", message.usage);
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      }
    },
    done: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", result: null } }),
      context,
    );
  },
});

// ── JudgeDispatchTask / JudgeTask ─────────────────────────────────────────────

export type JudgeInput = {
  conversationId: number;
  digest: string;
  turns: number;
  segment: number;
  runTaskId?: number;
};

export type JudgeState = { phase: "run" | "done" };

export const JudgeTask: Task<JudgeInput, JudgeState, null, object> = defineTask({
  name: "piano.economizer.judge",
  version: 1,
  initial: (_input: JudgeInput): JudgeState => ({ phase: "run" }),
  phases: {
    run: async (task, runtime, context) => {
      const cfg = config();
      const now = runtime.now();
      const finish = async (
        verdict: {
          stuck: boolean | null;
          confidence: number;
          reason: string;
          nudge?: string;
          status: "ok" | "error";
        },
        usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; totalTokens: number; cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number } },
      ): Promise<void> => {
        await runtime.commit(async (tx) => {
          const conv = await tx.doc(EconomizerConvDoc, runtime.conversationId);
          const priorGap = conv.loopguard.judgeGap ?? JUDGE_BASE_GAP;
          conv.loopguard.judge = {
            stuck: verdict.stuck,
            confidence: verdict.confidence,
            reason: verdict.reason,
            ...(verdict.nudge !== undefined ? { nudge: verdict.nudge } : {}),
            turns: task.input.turns,
            segment: task.input.segment,
            at: now,
            ...(task.input.runTaskId !== undefined ? { runTaskId: task.input.runTaskId } : {}),
            status: verdict.status,
          };
          delete conv.loopguard.judgePending;
          conv.loopguard.lastJudgeTurn = task.input.turns;
          conv.loopguard.judgeGap =
            verdict.stuck === false ? Math.min(JUDGE_MAX_GAP, priorGap + JUDGE_BASE_GAP) : JUDGE_BASE_GAP;
          if (usage !== undefined) {
            await recordUsage(tx, runtime.conversationId, "tools", "pianoeconomizer.judge", usage);
          }
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      };

      if (!cfg.loopguardJudge) {
        await finish({ stuck: null, confidence: 0, reason: "judge-disabled", status: "error" });
        return;
      }
      let message: Awaited<ReturnType<typeof runtime.models.complete>> | undefined;
      try {
        const agent = await runtime.agent(context);
        const ref = agent.model;
        if (ref === undefined) throw new Error("no model configured");
        const model = runtime.models.getModel(ref.provider, ref.modelId);
        if (model === undefined) throw new Error(`model not found: ${ref.provider}/${ref.modelId}`);
        message = await runtime.models.complete(
          model,
          {
            messages: [{ role: "user", content: buildJudgePrompt(task.input.digest), timestamp: now }],
          },
          { signal: runtime.signal, maxTokens: 512 },
        );
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          throw new Error(message.errorMessage ?? `judge stopReason=${message.stopReason}`);
        }
        const parsed = parseJudgeResponse(assistantText(message.content));
        await finish({ ...parsed, status: "ok" }, message.usage);
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        await finish(
          { stuck: null, confidence: 0, reason: `judge-error:${text}`.slice(0, 160), status: "error" },
          message?.usage,
        );
      }
    },
    done: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: async (task, runtime, context) => {
    await runtime.commit(async (tx) => {
      const conv = await tx.doc(EconomizerConvDoc, runtime.conversationId);
      // 只清理本任务对应的 pending；更新后的 pending 留给新任务
      if (
        conv.loopguard.judgePending !== undefined &&
        conv.loopguard.judgePending.turns === task.input.turns &&
        conv.loopguard.judgePending.segment === task.input.segment
      ) {
        delete conv.loopguard.judgePending;
      }
      return { status: "terminal", outcome: { status: "aborted", result: null } };
    }, context);
  },
});

export const DispatchJudgeTask: Task<JudgeInput, JudgeState, null, object> = defineTask({
  name: "piano.economizer.judge-dispatch",
  version: 1,
  initial: (_input: JudgeInput): JudgeState => ({ phase: "run" }),
  phases: {
    run: async (task, runtime, context) => {
      const input = task.input;
      await runtime.commit(async (tx) => {
        const conv = await tx.doc(EconomizerConvDoc, runtime.conversationId);
        conv.loopguard.judgePending = {
          turns: input.turns,
          segment: input.segment,
          since: runtime.now(),
          ...(input.runTaskId !== undefined ? { runTaskId: input.runTaskId } : {}),
        };
        await tx.createTask(
          JudgeTask,
          {
            conversationId: input.conversationId,
            digest: input.digest,
            turns: input.turns,
            segment: input.segment,
            ...(input.runTaskId !== undefined ? { runTaskId: input.runTaskId } : {}),
          },
          {
            ownership: { kind: "conversation" },
            conversationId: runtime.conversationId,
            background: true,
          },
        );
        return { status: "terminal", outcome: { status: "completed", result: null } };
      }, context);
    },
    done: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: null } }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal", outcome: { status: "aborted", result: null } }),
      context,
    );
  },
});
