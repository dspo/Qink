/**
 * tool pruning 测试：原仓证据门槛/保护集/restore + 缓存优先冷边界应用。
 */

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  MemoryStorage,
  createRegistry,
  defineExtension,
  defineTool,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { resolveEconomizerOptions } from "./config";
import {
  EconomizerConvDoc,
  EconomizerRepoDoc,
  emptyConvState,
  normalizeRepoState,
  type RepoEconomizerState,
} from "./docs";
import {
  cacheTtlMs,
  detectColdBoundary,
  enoughEvidence,
  filterToolDeclarations,
  planRequestPrune,
  recordRunEvidence,
  restoreTool,
} from "./toolprune";
import { createPianoEconomizerExtension } from "../extensions/economizer";
import { repositoryTop } from "./repo-key";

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

function userMessage(text: string, timestamp: number): Message {
  return { role: "user", content: text, timestamp };
}

function assistantMessage(timestamp: number, provider = "faux", model = "faux-1"): Message {
  const message = fauxAssistantMessage("ok", { timestamp });
  return { ...message, provider, model };
}

function systemWithTool(name: string, timestamp = 0): Message {
  return {
    role: "system",
    content: "",
    toolsAdded: [{ name, description: name, parameters: { type: "object", properties: {} } }],
    timestamp,
  };
}

function toolsOffered(messages: readonly Message[]): string[] {
  const names = new Map<string, boolean>();
  for (const message of messages) {
    if (message.role !== "system") continue;
    for (const tool of message.toolsRemoved ?? []) names.delete(tool.name);
    for (const tool of message.toolsAdded ?? []) names.set(tool.name, true);
  }
  return [...names.keys()];
}

describe("冷边界检测（缓存优先底线）", () => {
  const model = { promptCache: { short: 300, long: 3600 } } as never;

  test("首次请求视为冷边界（从顶部开始）", () => {
    const result = detectColdBoundary([userMessage("hi", 1000), systemWithTool("read")], model, {
      retention: "short",
      quietMinutes: 60,
      now: 1000,
    });
    expect(result).toEqual({ cold: true, at: 1000, reason: "start" });
  });

  test("热对话连续请求不产生新冷边界（sticky，boundaryAt 仍是首个 user）", () => {
    const messages = [
      userMessage("one", 1000),
      systemWithTool("read", 1001),
      assistantMessage(1100),
      userMessage("two", 1200),
    ];
    const result = detectColdBoundary(messages, model, {
      retention: "short",
      quietMinutes: 60,
      now: 1200,
    });
    expect(result).toEqual({ cold: true, at: 1000, reason: "start" });
  });

  test("沉寂超过 promptCache TTL 的新请求 → 冷边界在该 user 时间", () => {
    const messages = [
      userMessage("one", 1000),
      assistantMessage(1100),
      userMessage("two", 1100 + 300_000),
    ];
    const result = detectColdBoundary(messages, model, {
      retention: "short",
      quietMinutes: 60,
      now: 1100 + 300_000,
    });
    expect(result).toEqual({ cold: true, at: 1100 + 300_000, reason: "idle" });
  });

  test("换 provider/model 视为冷边界", () => {
    const messages = [userMessage("one", 1000), assistantMessage(1100, "other", "m-1"), userMessage("two", 1200)];
    const result = detectColdBoundary(messages, model, {
      retention: "short",
      quietMinutes: 60,
      now: 1200,
      currentModel: { provider: "faux", modelId: "faux-1" },
    });
    expect(result.cold).toBe(true);
    expect(result.at).toBe(1200);
    expect(result.reason).toBe("model-switch");
  });

  test("模型没有 promptCache 时回落 quietMinutes；retention=none 恒冷", () => {
    expect(cacheTtlMs(undefined, "short", 60)).toBe(60 * 60_000);
    expect(cacheTtlMs(model, "long", 60)).toBe(3600_000);
    expect(cacheTtlMs(model, "none", 60)).toBe(0);
    const result = detectColdBoundary([userMessage("a", 10), assistantMessage(20), userMessage("b", 30)], undefined, {
      retention: "none",
      quietMinutes: 60,
      now: 30,
    });
    expect(result.cold).toBe(true);
    expect(result.reason).toBe("no-cache");
    expect(result.at).toBe(30);
  });

  test("TTL 之内的连续请求（无新 user 间隔）不剪；同一活跃期保持旧边界", () => {
    const messages = [
      userMessage("one", 1000),
      assistantMessage(1100),
      userMessage("two", 1200),
      assistantMessage(1300),
      userMessage("three", 1400),
    ];
    const result = detectColdBoundary(messages, model, {
      retention: "short",
      quietMinutes: 60,
      now: 1400,
    });
    expect(result.at).toBe(1000); // 仍是会话起点那一份冷边界
  });
});

describe("请求级工具声明过滤（不改 durable 存储）", () => {
  test("从 system.toolsAdded 移除被剪工具，原消息不被修改", () => {
    const messages = [systemWithTool("read"), systemWithTool("extra_tool")] as Message[];
    const before = JSON.stringify(messages);
    const filtered = filterToolDeclarations(messages, new Set(["extra_tool"]));
    expect(toolsOffered(filtered)).toEqual(["read"]);
    expect(JSON.stringify(messages)).toBe(before);
    expect(toolsOffered(messages)).toContain("extra_tool");
    const removed = [systemWithTool("read"), { ...systemWithTool("other", 1), toolsRemoved: [{ name: "extra_tool" }] }] as Message[];
    const filteredRemoved = filterToolDeclarations(removed, new Set(["extra_tool"]));
    expect(toolsOffered(filteredRemoved)).toEqual(["read", "other"]);
  });

  test("planRequestPrune：热请求原样、冷边界按 boundaryAt 取粘性决策", () => {
    const cfg = resolveEconomizerOptions({
      microskills: "off",
      loopguard: false,
      toolpruneEvidence: 1,
      toolpruneMinSessions: 1,
      toolpruneSessions: 1,
    });
    const state = normalizeRepoState(undefined, "/repo");
    recordRunEvidence(state, { offered: ["read", "extra_tool"], used: [], conversationId: 1, now: 3000 }, cfg);
    expect(state.toolprune.decisions).toEqual([{ at: 3000, remove: ["extra_tool"] }]);

    const model = { promptCache: { short: 60 } } as never;
    const options = { retention: "short" as const, quietMinutes: 60, now: 0 };
    // 活跃期开始于 1000 < 决策 3000：不应用；后续热请求仍是 1000，不应用
    const warm1 = planRequestPrune(state, [userMessage("a", 1000), systemWithTool("extra_tool")], model, {
      ...options,
      now: 1010,
    });
    expect(warm1.removed).toEqual([]);
    expect(toolsOffered(warm1.messages)).toContain("extra_tool");
    const warm2 = planRequestPrune(
      state,
      [userMessage("a", 1000), assistantMessage(2000), userMessage("b", 2050), systemWithTool("extra_tool")],
      model,
      { ...options, now: 2050 },
    );
    expect(warm2.removed).toEqual([]);
    // 沉寂 60s 后新请求 (ts=2100 >= 2000+60000? 不够) → 用 80s 后
    const cold = planRequestPrune(
      state,
      [userMessage("a", 1000), assistantMessage(2000), userMessage("c", 82_000), systemWithTool("extra_tool")],
      model,
      { ...options, now: 82_000 },
    );
    expect(cold.removed).toEqual(["extra_tool"]);
    expect(toolsOffered(cold.messages)).not.toContain("extra_tool");
    // 冷边界写出的缓存后续热请求保持同样剪裁
    const sticky = planRequestPrune(
      state,
      [
        userMessage("a", 1000),
        assistantMessage(2000),
        userMessage("c", 82_000),
        assistantMessage(82_100),
        userMessage("d", 82_200),
        systemWithTool("extra_tool"),
      ],
      model,
      { ...options, now: 82_200 },
    );
    expect(sticky.removed).toEqual(["extra_tool"]);
    expect(toolsOffered(sticky.messages)).not.toContain("extra_tool");
  });
});

describe("原仓证据门槛 / 保护集 / restore", () => {
  test("p/m/s 门槛、protected/ever-used 保护、restore 后不再剪", () => {
    const cfg = resolveEconomizerOptions({
      microskills: "off",
      loopguard: false,
      toolpruneEvidence: 2,
      toolpruneMinSessions: 2,
      toolpruneSessions: 10,
    });
    const state = normalizeRepoState(undefined, "/repo");
    // 第一次（conv1）不足 m=2
    recordRunEvidence(state, { offered: ["read", "extra_tool"], used: [], conversationId: 1, now: 10 }, cfg);
    expect(state.toolprune.decisions).toEqual([]);
    // 第二次同一 conv：prompts=2 但 sessions=1 < 2 → 仍不足
    recordRunEvidence(state, { offered: ["read", "extra_tool"], used: [], conversationId: 1, now: 20 }, cfg);
    expect(state.toolprune.decisions).toEqual([]);
    // conv2 的第一次：prompts=3 >=2 且 sessions=2 >=2 → 剪 extra_tool，read 受保护
    recordRunEvidence(state, { offered: ["read", "extra_tool"], used: [], conversationId: 2, now: 30 }, cfg);
    expect(state.toolprune.decisions.at(-1)?.remove).toEqual(["extra_tool"]);
    // 用过的工具永久保护
    const usedState = normalizeRepoState(undefined, "/repo2");
    recordRunEvidence(usedState, { offered: ["extra_tool"], used: ["extra_tool"], conversationId: 1, now: 1 }, cfg);
    recordRunEvidence(usedState, { offered: ["extra_tool"], used: [], conversationId: 2, now: 2 }, cfg);
    expect(usedState.toolprune.decisions).toEqual([]);
    // restore：追加新快照移除该工具，且后续证据不再剪
    restoreTool(state, "extra_tool", 40);
    expect(state.toolprune.decisions.at(-1)).toEqual({ at: 40, remove: [] });
    expect(state.toolprune.restored).toContain("extra_tool");
    recordRunEvidence(state, { offered: ["extra_tool"], used: [], conversationId: 3, now: 50 }, cfg);
    recordRunEvidence(state, { offered: ["extra_tool"], used: [], conversationId: 4, now: 60 }, cfg);
    expect(state.toolprune.decisions.at(-1)?.remove).toEqual([]);
  });

  test("high-risk 倍率只乘 prompts/sessions 门槛，不乘 min_sessions（th_JS9EXE）", () => {
    const cfg = resolveEconomizerOptions({
      microskills: "off",
      loopguard: false,
      toolpruneEvidence: 2,
      toolpruneMinSessions: 2,
      toolpruneSessions: 10,
      toolpruneHighRiskFactor: 3,
    });
    expect(enoughEvidence(6, 2, cfg, true, 3)).toBe(true); // prompts 6 >= 2*3，sessions 2 >= min 2
    expect(enoughEvidence(5, 2, cfg, true, 3)).toBe(false);
    expect(enoughEvidence(1, 30, cfg, true, 3)).toBe(true); // sessions 30 >= 10*3
  });

  test("evidence 计数器：sessions 是 distinct conversation 数，prompts 是 run 数（th_QPS2G8）", () => {
    const cfg = resolveEconomizerOptions({ microskills: "off", loopguard: false });
    const state = normalizeRepoState(undefined, "/repo");
    recordRunEvidence(state, { offered: ["read"], used: [], conversationId: 7, now: 1 }, cfg);
    recordRunEvidence(state, { offered: ["read"], used: [], conversationId: 7, now: 2 }, cfg);
    expect(state.toolprune.sessions).toBe(1);
    expect(state.toolprune.prompts).toBe(2);
    expect(state.toolprune.seenConversations).toEqual(["7"]);
    recordRunEvidence(state, { offered: ["read"], used: [], conversationId: 8, now: 3 }, cfg);
    expect(state.toolprune.sessions).toBe(2);
    expect(state.toolprune.prompts).toBe(3);
  });

  test("repositoryTop(undefined) 不回落 process.cwd()（th_QBAZEF）", () => {
    expect(repositoryTop(undefined)).toBeUndefined();
    expect(repositoryTop("")).toBeUndefined();
  });
});

// ── 集成：真实 durable Harness + extension + faux provider ───────────────────

async function makeRig(options: {
  workspace: string;
  responses: Parameters<ReturnType<typeof fauxProvider>["setResponses"]>[0];
  economizer: Parameters<typeof resolveEconomizerOptions>[0];
}) {
  const faux = fauxProvider();
  faux.setResponses(options.responses);
  const models = createModels();
  models.setProvider(faux.provider);
  const registry = createRegistry();
  const extraTool = defineTool({
    name: "extra_tool",
    description: "extra tool",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [fauxText("ok")] }),
  });
  const readTool = defineTool({
    name: "read",
    description: "read",
    parameters: { type: "object", properties: {} },
    execute: async () => ({ output: [fauxText("ok")] }),
  });
  registry.install(defineExtension({ name: "test-tools", tools: [extraTool, readTool] }));
  const cfg = resolveEconomizerOptions(options.economizer);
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
  return { harness, models, faux };
}

async function repoState(harness: Harness, workspace: string): Promise<RepoEconomizerState> {
  const key = repositoryTop(workspace);
  const snap = await harness.snapshot(EconomizerRepoDoc, key, context);
  return normalizeRepoState(snap, key);
}

async function waitTurn(harness: Harness, conversation: { submit: Function; id: number }, text: string): Promise<void> {
  const submission = await conversation.submit({ type: "input", content: text }, context);
  await submission.wait(context);
  await new Promise((resolve) => setTimeout(resolve, 25));
  await harness.waitForIdle(context);
}

describe("tool pruning 集成（beforeRequest 请求级过滤 + 缓存粘性）", () => {
  test("新会话直接带 deny；沉寂超 TTL 后的新请求剪掉；热请求保持原工具集；restore 冷边界恢复", async () => {
    const workspace = await tempDir("piano-econ-tp-");
    const requests: string[][] = [];
    const response = (ctx: { messages: Message[] }) => {
      requests.push(toolsOffered(ctx.messages));
      return fauxAssistantMessage("ok");
    };
    const rig = await makeRig({
      workspace,
      responses: Array.from({ length: 8 }, () => response),
      economizer: {
        microskills: "off",
        loopguard: false,
        toolprune: true,
        toolpruneEvidence: 1,
        toolpruneMinSessions: 1,
        toolpruneSessions: 1,
        toolpruneQuietMinutes: 0.01, // 600ms 兜底 TTL（faux 模型无 promptCache 元数据）
      },
    });
    try {
      const c1 = await rig.harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      // run1：offer extra_tool 且未使用 → fold 产生决策（decidedAt > 会话起点）
      await waitTurn(rig.harness, c1, "one");
      expect(requests[0]).toContain("extra_tool");
      expect((await repoState(rig.harness, workspace)).toolprune.decisions.length).toBe(1);
      // 热请求（间隔 < 600ms）：不应用 decision，extra_tool 仍在
      await waitTurn(rig.harness, c1, "two");
      expect(requests[1]).toContain("extra_tool");
      // 沉寂超过 600ms 后的新请求：冷边界 >= decidedAt → 请求级剪掉 extra_tool
      await new Promise((resolve) => setTimeout(resolve, 700));
      await waitTurn(rig.harness, c1, "three");
      expect(requests[2]).toContain("read");
      expect(requests[2]).not.toContain("extra_tool");
      // 紧接的热请求：同一冷边界 → 保持同样剪裁集（缓存粘性）
      await waitTurn(rig.harness, c1, "four");
      expect(requests[3]).not.toContain("extra_tool");
      // 新会话是冷边界，直接带 deny
      const c2 = await rig.harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      await waitTurn(rig.harness, c2, "fresh");
      expect(requests[4]).not.toContain("extra_tool");
      expect(requests[4]).toContain("read");
      // restore 工具：追加新决策快照；之后的新会话恢复 extra_tool
      await rig.harness.commit(async (tx) => {
        const key = repositoryTop(workspace);
        const doc = await tx.doc(EconomizerRepoDoc, key, { repo: key });
        restoreTool(doc, "extra_tool", Date.now());
      }, context);
      const c3 = await rig.harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      await waitTurn(rig.harness, c3, "restored");
      expect(requests[5]).toContain("extra_tool");
    } finally {
      await rig.harness.close(context);
    }
  });
});
