/**
 * ask 扩展测试：faux provider 驱动完整 durable 路径——park / 信号答案 / 忽略 /
 * 让位 / abort 清理 / 重启恢复 / 分叉空白 / 保留标签。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { FauxProviderHandle, FauxResponseStep } from "@earendil-works/pi-ai/providers/faux";
import type { ConversationId, EntryRecord, JsonObject, TaskId } from "@earendil-works/pi-durable";
import { afterEach, describe, expect, test } from "bun:test";
import { PianoAskDoc } from "../ask/doc";
import { ASK_CANCELLED_TEXT, ASK_SUPERSEDED_TEXT, AskAnswerSignal, askSignalKey, pendingAskOf, type AskQuestion, type AskResponse } from "../ask/types";
import { openPianoHarness } from "../harness";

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

function fauxModels(responses: FauxResponseStep[] = []): { models: ReturnType<typeof createModels>; faux: FauxProviderHandle } {
  const faux = fauxProvider();
  faux.setResponses(responses);
  const models = createModels();
  models.setProvider(faux.provider);
  return { models, faux };
}

type Harness = Awaited<ReturnType<typeof openPianoHarness>>;

async function openHarness(stateRoot: string, agentDir: string, responses: FauxResponseStep[] = []): Promise<{ harness: Harness; faux: FauxProviderHandle }> {
  const { models, faux } = fauxModels(responses);
  const harness = await openPianoHarness({ stateRoot, agentDir, storage: "jsonl", models, userSkillsDir: "", mcp: false });
  return { harness, faux };
}

async function waitFor<T>(probe: () => T | undefined | Promise<T | undefined>, timeoutMs = 8000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error("waitFor 超时");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const QUESTIONS: AskQuestion[] = [
  {
    question: "数据库选哪一个？",
    header: "存储",
    multiSelect: false,
    options: [
      { label: "PostgreSQL", description: "事务成熟", recommendedReason: "团队已熟悉" },
      { label: "SQLite", description: "零运维" },
    ],
  },
  {
    question: "准备采用哪些迁移方式？",
    header: "迁移",
    multiSelect: true,
    options: [
      { label: "增量迁移", description: "可回滚" },
      { label: "双写切换", description: "短期并行" },
    ],
  },
];

function askToolCall(args: JsonObject = { questions: QUESTIONS as unknown as JsonObject }, id = "ask-1") {
  return fauxAssistantMessage([fauxToolCall("ask_user_question", args, { id })], { stopReason: "toolUse" });
}

async function pendingOf(harness: Harness, conversationId: ConversationId) {
  return pendingAskOf(await harness.harness.snapshot(PianoAskDoc, conversationId, context));
}

async function latestToolResult(harness: Harness, conversationId: ConversationId, toolName: string) {
  return harness.harness.commit(async (tx) => {
    const page = await tx.scanEntries({ conversationId, order: "descending" }, 60, undefined);
    for (const entry of page.items as readonly EntryRecord[]) {
      if (entry.kind !== "pi.tool-result") continue;
      const message = entry.model?.[0] as { toolName?: string; isError?: boolean; details?: unknown; content?: Array<{ type?: string; text?: string }> } | undefined;
      if (message?.toolName !== toolName) continue;
      const text = (message.content ?? []).map((block) => (block.type === "text" ? block.text ?? "" : "")).join("\n");
      return { isError: message.isError === true, text, details: message.details };
    }
    return undefined;
  }, context);
}

describe("ask 扩展（durable park + signal）", () => {
  test("park 写 pending；信号答案回 envelope + details；pending 清空", async () => {
    const stateRoot = await tempDir("piano-ask-state-");
    const agentDir = await tempDir("piano-ask-agent-");
    const { harness } = await openHarness(stateRoot, agentDir, [askToolCall(), fauxAssistantMessage("按 PostgreSQL 推进。")]);
    try {
      const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      const submitting = root.submit({ type: "input", content: "帮我定两个选型" }, context);
      const pending = await waitFor(async () => (await pendingOf(harness, root.id)) ?? undefined);
      expect(pending.callId).toBe("ask-1");
      expect(pending.questions).toEqual(QUESTIONS);
      expect(pending.taskId).toBeGreaterThan(0);

      const response: AskResponse = {
        action: "accept",
        answers: [
          { kind: "option", labels: ["PostgreSQL"], text: "沿用 15" },
          { kind: "option", labels: ["增量迁移", "双写切换"] },
        ],
      };
      const signalResult = await harness.harness.signal(
        pending.taskId as unknown as TaskId,
        AskAnswerSignal,
        askSignalKey(pending.callId),
        response,
        context,
      );
      expect(signalResult).toBe("delivered");
      const settled = await (await submitting).wait(context);
      expect(settled.status).toBe("done");
      expect(await pendingOf(harness, root.id)).toBeNull();

      const result = await latestToolResult(harness, root.id, "ask_user_question");
      expect(result?.isError).toBe(false);
      expect(result?.text).toContain("User has answered your questions:");
      expect(result?.text).toContain("- 数据库选哪一个？: PostgreSQL — additionally: 沿用 15");
      expect(result?.text).toContain("- 准备采用哪些迁移方式？: 增量迁移, 双写切换");
      expect(result?.details).toEqual({ kind: "answers", answers: response.action === "accept" ? response.answers : [] });
    } finally {
      await harness.close(context);
    }
  });

  test("cancel 应答：回 dismissed envelope，模型继续", async () => {
    const stateRoot = await tempDir("piano-ask-cancel-");
    const agentDir = await tempDir("piano-ask-cancel-agent-");
    const { harness } = await openHarness(stateRoot, agentDir, [askToolCall(), fauxAssistantMessage("好的，先按建议推进。")]);
    try {
      const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      const submitting = root.submit({ type: "input", content: "问一下" }, context);
      const pending = await waitFor(async () => (await pendingOf(harness, root.id)) ?? undefined);
      await harness.harness.signal(
        pending.taskId as unknown as TaskId,
        AskAnswerSignal,
        askSignalKey(pending.callId),
        { action: "cancel" },
        context,
      );
      const settled = await (await submitting).wait(context);
      expect(settled.status).toBe("done");
      const result = await latestToolResult(harness, root.id, "ask_user_question");
      expect(result?.text).toBe(ASK_CANCELLED_TEXT);
      expect(result?.details).toEqual({ kind: "cancelled" });
    } finally {
      await harness.close(context);
    }
  });

  test("supersede 应答：ack + terminate（不再发下一轮模型请求）", async () => {
    const stateRoot = await tempDir("piano-ask-supersede-");
    const agentDir = await tempDir("piano-ask-supersede-agent-");
    const { harness, faux } = await openHarness(stateRoot, agentDir, [askToolCall(), fauxAssistantMessage("不应到达的模型续答")]);
    try {
      const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      const submitting = root.submit({ type: "input", content: "问一下" }, context);
      const pending = await waitFor(async () => (await pendingOf(harness, root.id)) ?? undefined);
      await harness.harness.signal(
        pending.taskId as unknown as TaskId,
        AskAnswerSignal,
        askSignalKey(pending.callId),
        { action: "supersede" },
        context,
      );
      const settled = await (await submitting).wait(context);
      expect(settled.status).toBe("done");
      const result = await latestToolResult(harness, root.id, "ask_user_question");
      expect(result?.text).toBe(ASK_SUPERSEDED_TEXT);
      expect(result?.details).toEqual({ kind: "ack" });
      // terminate：不应有第二个模型请求的最终回答条目
      const page = await root.entries({ order: "descending" }, 20, undefined, context);
      expect(page.items.some((entry) => entry.kind === "pi.assistant" && entry.model?.[0]?.role === "assistant" && JSON.stringify(entry.model?.[0] ?? {}).includes("不应到达"))).toBe(false);
      void faux;
    } finally {
      await harness.close(context);
    }
  });

  test("abort 中止 park 中工具：取消钩子清 pending", async () => {
    const stateRoot = await tempDir("piano-ask-abort-");
    const agentDir = await tempDir("piano-ask-abort-agent-");
    const { harness } = await openHarness(stateRoot, agentDir, [askToolCall()]);
    try {
      const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      const submitting = root.submit({ type: "input", content: "问一下" }, context);
      await waitFor(async () => (await pendingOf(harness, root.id)) ?? undefined);
      await root.abort(context);
      const settled = await (await submitting).wait(context);
      expect(settled.status).toBe("unanswered");
      expect(await waitFor(async () => ((await pendingOf(harness, root.id)) === null ? true : undefined))).toBe(true);
    } finally {
      await harness.close(context);
    }
  });

  test("保留标签 / 畸形参数 fail-closed（不写 pending）", async () => {
    const stateRoot = await tempDir("piano-ask-invalid-");
    const agentDir = await tempDir("piano-ask-invalid-agent-");
    const { harness } = await openHarness(stateRoot, agentDir, [
      askToolCall({
        questions: [
          {
            question: "选一个",
            header: "选项",
            options: [{ label: "Other", description: "自定义入口" }],
          },
        ],
      }),
      fauxAssistantMessage("我换一种问法。"),
    ]);
    try {
      const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      const settled = await (await root.submit({ type: "input", content: "问一下" }, context)).wait(context);
      expect(settled.status).toBe("done");
      expect(await pendingOf(harness, root.id)).toBeNull();
      const result = await latestToolResult(harness, root.id, "ask_user_question");
      expect(result?.isError).toBe(true);
      expect(result?.text).toContain("reserved");
      expect(result?.details).toEqual({ kind: "error" });
    } finally {
      await harness.close(context);
    }
  });

  test("分叉 initial：子会话不继承待答提问", async () => {
    const stateRoot = await tempDir("piano-ask-fork-");
    const agentDir = await tempDir("piano-ask-fork-agent-");
    const { harness } = await openHarness(stateRoot, agentDir, [askToolCall()]);
    try {
      const root = await harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      const submitting = root.submit({ type: "input", content: "问一下" }, context);
      await waitFor(async () => (await pendingOf(harness, root.id)) ?? undefined);
      const page = await root.entries({ order: "descending" }, 10, undefined, context);
      const userEntry = page.items.find((entry) => entry.kind === "pi.user");
      expect(userEntry).toBeDefined();
      const child = await root.fork(userEntry!.id, { ownership: { kind: "ownerless" } }, context);
      expect(await pendingOf(harness, child.id)).toBeNull();
      await root.abort(context);
      await (await submitting).wait(context).catch(() => undefined);
    } finally {
      await harness.close(context);
    }
  });

  test("重启恢复：park 住的提问与 pending 文档保留，重开后仍可答", async () => {
    const stateRoot = await tempDir("piano-ask-restart-");
    const agentDir = await tempDir("piano-ask-restart-agent-");
    const first = await openHarness(stateRoot, agentDir, [askToolCall()]);
    let conversationId: number;
    try {
      const root = await first.harness.harness.root(context, { agent: { model: { provider: "faux", modelId: "faux-1" } } });
      conversationId = root.id;
      void root.submit({ type: "input", content: "问一下" }, context);
      await waitFor(async () => (await pendingOf(first.harness, root.id)) ?? undefined);
    } finally {
      await first.harness.close(context);
    }

    const second = await openHarness(stateRoot, agentDir, [fauxAssistantMessage("重开后完成回答。")]);
    try {
      const pending = await waitFor(async () => (await pendingOf(second.harness, conversationId as ConversationId)) ?? undefined);
      expect(pending.callId).toBe("ask-1");
      await second.harness.harness.signal(
        pending.taskId as unknown as TaskId,
        AskAnswerSignal,
        askSignalKey(pending.callId),
        { action: "accept", answers: [{ kind: "option", labels: ["PostgreSQL"] }, { kind: "option", labels: ["增量迁移"] }] },
        context,
      );
      await waitFor(async () => ((await pendingOf(second.harness, conversationId as ConversationId)) === null ? true : undefined));
      const result = await waitFor(async () => {
        const r = await latestToolResult(second.harness, conversationId as ConversationId, "ask_user_question");
        return r?.text.includes("PostgreSQL") ? r : undefined;
      });
      expect(result.details).toMatchObject({ kind: "answers" });
    } finally {
      await second.harness.close(context);
    }
  });
});
