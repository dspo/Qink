/**
 * loop guard 测试：SpiralState/rules/envelope/judge 解析单测 + durable 集成
 * （afterTool 追加 redirect、二次卡死写 notice、后台 judge 判 stuck）。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  MemoryStorage,
  ToolResultEntry,
  UsageDoc,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
  type EntryRecord,
  type JsonObject,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { DEFAULT_LOOPGUARD_THRESHOLDS, resolveEconomizerOptions } from "./config";
import {
  EconomizerConvDoc,
  EconomizerRepoDoc,
  emptyConvState,
  normalizeConvState,
  normalizeRepoState,
  percentile,
} from "./docs";
import {
  LOOPGUARD_MARKER,
  envelopeOf,
  foldInvocations,
  isStuck,
  nudgeText,
  parseJudgeResponse,
  resolvedProxy,
  shouldDispatchJudge,
  thresholdsFor,
} from "./loopguard";
import { RunInvocationTracker } from "./run-cache";
import { toolCallsOfEntry } from "./transcript";
import { repositoryTop } from "./repo-key";
import { createPianoEconomizerExtension } from "../extensions/economizer";

const context = BACKGROUND_CONTEXT;
const dirs: string[] = [];

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
});

function inv(
  name: string,
  args: JsonObject,
  resultText: string,
  isError: boolean,
  n = 1,
): {
  callId: string;
  name: string;
  arguments: JsonObject;
  resultText: string;
  isError: boolean;
  timestamp: number;
  resultTimestamp: number;
} {
  return { callId: `c${n}`, name, arguments: args, resultText, isError, timestamp: n, resultTimestamp: n };
}

describe("loop guard rules / envelope 单测", () => {
  test("foldInvocations 统计编辑 churn / 错误 / 重复失败签名 / 验证状态", () => {
    const fail = "Traceback (most recent call last):\nAssertionError: boom";
    const state = foldInvocations([
      inv("edit", { path: "src/a.ts" }, "ok", false, 1),
      inv("edit", { path: "src/a.ts" }, "ok", false, 2),
      inv("bash", { command: "pytest" }, fail, true, 3),
      inv("bash", { command: "pytest" }, fail, true, 4),
    ]);
    expect(state.turns).toBe(4);
    expect(state.editCounts["a.ts"]).toBe(2);
    expect(state.errorOutputs).toBe(2);
    expect(state.repeatedFailSigs).toBe(1);
    expect(state.testRuns).toBe(2);
    expect(state.lastVerify).toBe(4);
    expect(state.lastVerifyFailed).toBe(true);
    expect(resolvedProxy(state, true)).toBe(false);
    expect(isStuck(state, DEFAULT_LOOPGUARD_THRESHOLDS)).toBe(false); // minTurns=20
    const aggressive = { ...DEFAULT_LOOPGUARD_THRESHOLDS, minTurns: 2, editChurn: 2, errorOutputs: 2, stagnation: 0.4 };
    expect(isStuck(state, aggressive)).toBe(true);
    expect(nudgeText(state)).toContain("2 edits across 1 file(s)");
    expect(nudgeText(state)).toContain("MATERIALLY DIFFERENT");
  });

  test("shell 编辑（sed -i / 重定向）计入 edit churn；成功的验证让 turn 算 ended-green", () => {
    const state = foldInvocations([
      inv("bash", { command: "sed -i 's/a/b/' src/a.ts && pytest" }, "1 passed in 0.01s", false, 1),
    ]);
    expect(state.editCounts["a.ts"]).toBe(1);
    expect(state.lastEdit).toBe(1);
    expect(state.lastVerify).toBe(1);
    expect(state.lastVerifyFailed).toBe(false);
    expect(resolvedProxy(state, true)).toBe(true);
  });

  test("envelope = p90 * margin；样本不足不信任；thresholdsFor 学习 turn-scale 门槛", () => {
    const thr = { ...DEFAULT_LOOPGUARD_THRESHOLDS, envelopeMinSamples: 5, envelopeMargin: 1.25, envelopePct: 90 };
    expect(envelopeOf([1, 2, 3, 4], thr)).toBeUndefined();
    expect(percentile([1, 2, 3], 50)).toBe(2);
    const env = envelopeOf([1, 2, 3, 4, 5], thr);
    expect(env).toBeGreaterThan(4 * 1.25);
    const adaptive = thresholdsFor([10, 10, 10, 10, 10], thr);
    expect(adaptive.backstopTurns).toBeGreaterThan(0);
    expect(adaptive.gateMinTurns).toBeLessThanOrEqual(thr.gateMinTurns);
  });

  test("成功的非 content 工具输出含 assert/Error 不计 errorOutput（th_VXXRXM）", () => {
    const okWithErrorText = foldInvocations([
      inv("bash", { command: "sed -n 1,50p test.py" }, "self.assert Error Traceback FAILED", false, 1),
      inv("edit", { path: "a.py" }, "AssertionError in diff", false, 2),
    ]);
    expect(okWithErrorText.errorOutputs).toBe(0);
    expect(okWithErrorText.repeatedFailSigs).toBe(0);
    // 失败的调用（isError=true）仍按 ERR_RE 计入
    const failed = foldInvocations([
      inv("bash", { command: "pytest" }, "AssertionError: boom", true, 1),
    ]);
    expect(failed.errorOutputs).toBe(1);
  });

  test("验证命令 exit 0 但输出 runner summary 失败（pytest || true）仍判验证失败（th_4TDTCV）", () => {
    const state = foldInvocations([
      inv("edit", { path: "a.py" }, "ok", false, 1),
      inv("bash", { command: "pytest || true" }, "1 failed, 2 passed in 0.1s", false, 2),
    ]);
    expect(state.lastVerifyFailed).toBe(true);
    expect(resolvedProxy(state, true)).toBe(false);
  });

  test("toolCallsOfEntry 透传 assistant message.timestamp，tracker invocation 字段一致（th_KZX6ZZ）", () => {
    const entry = {
      id: 1,
      conversationId: 1,
      kind: "pi.assistant",
      model: [
        {
          role: "assistant",
          content: [{ type: "toolCall", id: "c1", name: "edit", arguments: { path: "a.py" } }],
          timestamp: 4242,
        },
      ],
    } as unknown as EntryRecord;
    expect(toolCallsOfEntry(entry)[0]?.timestamp).toBe(4242);
  });

  test("thresholdsFor 学习 resolved-snapshot 信号门槛（th_NH7AYC）", () => {
    const base = { ...DEFAULT_LOOPGUARD_THRESHOLDS, envelopeMinSamples: 1 };
    const samples = [10, 10, 10, 10, 10];
    const snapshots = Array.from({ length: 5 }, () => ({
      editChurn: 10,
      distinctEditFiles: 8,
      errorOutputs: 12,
      stagnation: 0.6,
    }));
    const learned = thresholdsFor(samples, base, snapshots);
    expect(learned.editChurn).toBe(11); // max(4, p90+1)
    expect(learned.distinctEditFiles).toBe(9);
    expect(learned.errorOutputs).toBe(13);
    expect(learned.gateErrorOutputs).toBe(13);
    expect(learned.stagnation).toBe(0.6);
  });

  test("gateOverEnvelope 配置生效（th_C8K18B）：超 envelope 可触发 judge 派发", () => {
    const state = foldInvocations([
      inv("edit", { path: "a.py" }, "ok", false, 1),
      inv("bash", { command: "pytest" }, "AssertionError: boom", true, 2),
    ]);
    const base = {
      ...DEFAULT_LOOPGUARD_THRESHOLDS,
      minTurns: 2,
      gateMinTurns: 100, // 常规 gate 关闭
      gateOverEnvelope: true,
    };
    const thresholds = thresholdsFor([1], { ...base, envelopeMinSamples: 1, envelopeMargin: 1 });
    const envelope = envelopeOf([1], { ...base, envelopeMinSamples: 1, envelopeMargin: 1 });
    expect(envelope).toBe(1);
    expect(
      shouldDispatchJudge({
        state,
        thresholds,
        envelope,
        judgeEnabled: true,
        judgeGap: 5,
        now: 1000,
      }),
    ).toBe(true);
    expect(
      shouldDispatchJudge({
        state,
        thresholds: { ...thresholds, gateOverEnvelope: false },
        envelope,
        judgeEnabled: true,
        judgeGap: 5,
        now: 1000,
      }),
    ).toBe(false);
  });

  test("RunInvocationTracker 增量配对：未完成的 sibling 不计入；分块 ingest 与全量 fold 等价（th_T63AC0/th_DEWJKJ）", () => {
    const assistant = (calls: Array<{ id: string; name: string; args: Record<string, unknown> }>, id: number) =>
      ({
        id,
        conversationId: 1,
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: call.args })),
            timestamp: id,
          },
        ],
      }) as unknown as EntryRecord;
    const result = (id: number, callId: string, name: string, text: string, isError: boolean) =>
      ({
        id,
        conversationId: 1,
        kind: "pi.tool-result",
        model: [
          {
            role: "toolResult",
            toolCallId: callId,
            toolName: name,
            content: [{ type: "text", text }],
            isError,
            timestamp: id,
          },
        ],
      }) as unknown as EntryRecord;
    const tracker = new RunInvocationTracker(1);
    // 并行轮：assistant 一次发两个 call，尚无 result → 两个都不计入
    tracker.ingest([assistant([
      { id: "a", name: "edit", args: { path: "a.py" } },
      { id: "b", name: "bash", args: { command: "pytest" } },
    ], 1)]);
    expect(tracker.viewWith().whole.turns).toBe(0);
    const current = inv("bash", { command: "pytest" }, "AssertionError: boom", true, 99);
    // 对 current 的 afterTool 视角：只应看到 current 自己（turns=1），不含未完成 sibling edit
    const view = tracker.viewWith(current);
    expect(view.whole.turns).toBe(1);
    expect(view.segment.turns).toBe(1);
    // 结果落定后按调用顺序 emit（分块 ingest 等价于一次 foldInvocations）
    tracker.ingest([result(2, "b", "bash", "AssertionError: boom", true)]);
    expect(tracker.viewWith().whole.turns).toBe(0); // 等更早的 a 落定，保持 call 顺序
    tracker.ingest([result(3, "a", "edit", "ok", false)]);
    const final = tracker.viewWith().whole;
    expect(final.turns).toBe(2);
    const direct = foldInvocations([
      inv("edit", { path: "a.py" }, "ok", false, 1),
      inv("bash", { command: "pytest" }, "AssertionError: boom", true, 2),
    ]);
    expect(final.turns).toBe(direct.turns);
    expect(final.editCounts).toEqual(direct.editCounts);
    expect(final.errorOutputs).toBe(direct.errorOutputs);
  });

  test("parseJudgeResponse 解析 JSON；非法输入 fail-open 为 ambiguous", () => {
    expect(parseJudgeResponse('{"stuck":true,"confidence":0.82,"reason":"same failing test","nudge":"Try another file."}')).toEqual({
      stuck: true,
      confidence: 0.82,
      reason: "same failing test",
      nudge: "Try another file.",
    });
    expect(parseJudgeResponse("not json")).toEqual({ stuck: null, confidence: 0, reason: "invalid-judge-json" });
    expect(parseJudgeResponse('{"stuck":false,"confidence":0.9,"reason":"progress","nudge":"x"}')).toEqual({
      stuck: false,
      confidence: 0.9,
      reason: "progress",
    });
  });
});

// ── 集成 ─────────────────────────────────────────────────────────────────────

function textOfResult(entry: ToolResultEntryLike): string {
  const message = (entry as { model?: Array<{ role: string; content?: unknown }> }).model?.[0];
  if (message === undefined || !Array.isArray(message.content)) return "";
  return message.content
    .map((block: unknown) => {
      const b = block as { type?: string; text?: string };
      return b.type === "text" && typeof b.text === "string" ? b.text : "";
    })
    .join("\n");
}

type ToolResultEntryLike = unknown;

async function makeLoopRig(options: {
  workspace: string;
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
  economizer: Parameters<typeof resolveEconomizerOptions>[0];
}) {
  const faux = fauxProvider();
  faux.setResponses(options.responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const editTool = defineTool({
    name: "edit",
    description: "edit",
    parameters: { type: "object", properties: { path: { type: "string" } } },
    execute: async () => ({ output: [fauxText("ok")] }),
  });
  const bashTool = defineTool({
    name: "bash",
    description: "bash",
    parameters: { type: "object", properties: { command: { type: "string" } } },
    execute: async (args: unknown) => {
      const command = (args as { command?: string }).command ?? "";
      if (command === "echo ok") return { output: [fauxText("ok")] };
      return {
        isError: true,
        output: [fauxText("Traceback (most recent call last):\nAssertionError: boom")],
      };
    },
  });
  registry.install(defineExtension({ name: "test-tools", tools: [editTool, bashTool] }));
  const cfg = resolveEconomizerOptions({ microskills: "off", toolprune: false, ...options.economizer });
  registry.install(createPianoEconomizerExtension(cfg));
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models,
      registry,
      env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? options.workspace }),
      conversationCreated: async (tx, conversation) => {
        const conv = await tx.doc(EconomizerConvDoc, conversation.id);
        const fresh = emptyConvState(Date.now(), conversation.owner !== undefined);
        conv.createdAt = fresh.createdAt;
        conv.child = fresh.child;
        if (conv.loopguard === undefined) conv.loopguard = {};
      },
    },
    context,
  );
  return { harness, faux, models };
}

const FAST_THRESHOLDS = {
  minTurns: 2,
  editChurn: 1,
  distinctEditFiles: 1,
  errorOutputs: 1,
  stagnation: 0.5,
  envelopeMinSamples: 1,
  envelopeMargin: 1,
  envelopePct: 90,
  gateMinTurns: 2,
  gateErrorOutputs: 1,
  judgeConfidence: 0.7,
  backstopMult: 10,
};

async function runTurn(
  harness: Harness,
  conversation: Conversation,
  text: string,
  delayAfterMs = 25,
): Promise<void> {
  const sub = await conversation.submit({ type: "input", content: text }, context);
  await sub.wait(context);
  await new Promise((resolve) => setTimeout(resolve, delayAfterMs));
  await harness.waitForIdle(context);
}

describe("loop guard 集成（afterTool redirect / notice）", () => {
  test("strict heuristic fallback：同一 run 只追加一次 redirect；二次卡死写 notice 且不 abort", async () => {
    const workspace = await tempDir("piano-econ-lg-");
    const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
      fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
    const responses = [
      // 绿 turn 热启动 envelope：1 个成功工具调用（snapshot 信号全 0，不抬高信号门槛）
      toolCall("bash", { command: "echo ok" }, "g1"),
      fauxAssistantMessage([fauxText("green")]),
      // 卡死 turn：edit → 两次同错 pytest → 追加 redirect；之后再次 edit + 两次同错 → notice
      toolCall("edit", { path: "b.py" }, "s1"),
      toolCall("bash", { command: "pytest" }, "s2"),
      toolCall("bash", { command: "pytest" }, "s3"),
      toolCall("edit", { path: "b.py" }, "s4"),
      toolCall("bash", { command: "pytest" }, "s5"),
      toolCall("bash", { command: "pytest" }, "s6"),
      fauxAssistantMessage([fauxText("done")]),
    ];
    const rig = await makeLoopRig({
      workspace,
      responses,
      economizer: {
        loopguard: true,
        loopguardJudge: false,
        loopguardThresholds: FAST_THRESHOLDS,
      },
    });
    try {
      const conv = await rig.harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      await runTurn(rig.harness, conv, "green run");
      // 绿 turn 进入 envelope
      const key = repositoryTop(workspace);
      const repo = normalizeRepoState(await rig.harness.snapshot(EconomizerRepoDoc, key, context), key);
      expect(repo.loopguard.samples).toEqual([1]);

      const sub = await conv.submit({ type: "input", content: "stuck run" }, context);
      const settled = await sub.wait(context);
      expect(settled.status).toBe("done");
      await new Promise((resolve) => setTimeout(resolve, 30));
      await rig.harness.waitForIdle(context);

      const entries = (await conv.entries({}, 200, undefined, context)).items;
      const results = entries.filter((entry) => ToolResultEntry.is(entry));
      const bashResults = results
        .map((entry) => textOfResult(entry))
        .filter((text) => text.includes("AssertionError"));
      expect(bashResults.length).toBe(4);
      const redirected = bashResults.filter((text) => text.includes(LOOPGUARD_MARKER));
      expect(redirected.length).toBe(1);
      expect(redirected[0]).toContain("Process check (automated)");
      // 第二次卡死（redirect 用尽后）写用户提示，turn 正常结束而非被中止
      const convSnap = normalizeConvState(
        await rig.harness.snapshot(EconomizerConvDoc, conv.id, context),
        emptyConvState(0, false),
      );
      expect(convSnap.loopguard.notice).toBeDefined();
      expect(convSnap.loopguard.notice?.message).toContain("Press Stop to interrupt");
      expect(convSnap.loopguard.notice?.message).toContain("tool calls");
    } finally {
      await rig.harness.close(context);
    }
  }, 30_000);

  test("judge 后台判 stuck：下轮 afterTool 用 judge 写的 nudge 注入；usage 记入 pi.usage.tools", async () => {
    const workspace = await tempDir("piano-econ-lg-judge-");
    const toolCall = (name: string, args: Parameters<typeof fauxToolCall>[1], id: string) =>
      fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" });
    const mainResponses = [
      // 绿 turn 热启动 envelope
      toolCall("bash", { command: "echo ok" }, "g1"),
      fauxAssistantMessage([fauxText("green")]),
      // stuck turn：两次失败后 afterTools 派 judge；下一条 toolCall 前等待后台 judge 完成
      toolCall("edit", { path: "b.py" }, "s1"),
      toolCall("bash", { command: "pytest" }, "s2"),
      async () => {
        await new Promise((resolve) => setTimeout(resolve, 150));
        return toolCall("bash", { command: "pytest" }, "s3");
      },
      toolCall("bash", { command: "pytest" }, "s4"),
      fauxAssistantMessage([fauxText("recovered")]),
    ];
    const faux = fauxProvider();
    const queue = [...mainResponses];
    const factory = (ctx: { messages: Array<{ role?: string; content?: unknown }> }) => {
      const text = ctx.messages
        .map((m) => {
          if (typeof m.content === "string") return m.content;
          if (Array.isArray(m.content)) {
            return m.content.map((b: unknown) => (b as { text?: string }).text ?? "").join("");
          }
          return "";
        })
        .join("\n");
      if (text.includes("You monitor an AI coding agent")) {
        return fauxAssistantMessage(
          [fauxText('{"stuck":true,"confidence":0.9,"reason":"same failing test","nudge":"Try a materially different file."}')],
          { timestamp: Date.now() },
        );
      }
      const next = queue.shift();
      if (next === undefined) return fauxAssistantMessage([fauxText("fallback")]);
      return typeof next === "function" ? next() : next;
    };
    faux.setResponses(Array.from({ length: 12 }, () => factory as never));
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const editTool = defineTool({
      name: "edit",
      description: "edit",
      parameters: { type: "object", properties: { path: { type: "string" } } },
      execute: async () => ({ output: [fauxText("ok")] }),
    });
    const bashTool = defineTool({
      name: "bash",
      description: "bash",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      execute: async (args: unknown) => {
        const command = (args as { command?: string }).command ?? "";
        if (command === "echo ok") return { output: [fauxText("ok")] };
        return {
          isError: true,
          output: [fauxText("Traceback (most recent call last):\nAssertionError: boom")],
        };
      },
    });
    registry.install(defineExtension({ name: "test-tools", tools: [editTool, bashTool] }));
    const cfg = resolveEconomizerOptions({
      microskills: "off",
      toolprune: false,
      loopguard: true,
      loopguardJudge: true,
      loopguardThresholds: FAST_THRESHOLDS,
    });
    registry.install(createPianoEconomizerExtension(cfg));
    const harness = await Harness.open(
      new MemoryStorage(),
      {
        models,
        registry,
        env: (target) => new NodeExecutionEnv({ cwd: target.cwd ?? workspace }),
        conversationCreated: async (tx, conversation) => {
          const conv = await tx.doc(EconomizerConvDoc, conversation.id);
          const fresh = emptyConvState(Date.now(), conversation.owner !== undefined);
          conv.createdAt = fresh.createdAt;
          conv.child = fresh.child;
          if (conv.loopguard === undefined) conv.loopguard = {};
        },
      },
      context,
    );
    try {
      const conv = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      await runTurn(harness, conv, "green run");
      const sub = await conv.submit({ type: "input", content: "stuck run" }, context);
      const settled = await sub.wait(context);
      expect(settled.status).toBe("done");
      await new Promise((resolve) => setTimeout(resolve, 150));
      await harness.waitForIdle(context);
      const entries = (await conv.entries({}, 200, undefined, context)).items;
      const texts = entries.filter((entry) => ToolResultEntry.is(entry)).map((entry) => textOfResult(entry));
      const redirected = texts.filter((text) => text.includes(LOOPGUARD_MARKER));
      expect(redirected.length).toBe(1);
      expect(redirected[0]).toContain("Try a materially different file.");
      const usage = await harness.snapshot(UsageDoc, conv.id, context);
      expect(usage?.tools["pianoeconomizer.judge"]).toBeDefined();
    } finally {
      await harness.close(context);
    }
  }, 30_000);
});
