/**
 * micro-skills 测试：envfacts lifecycle、repo 级跨会话确认、按 conversation createdAt 冻结注入。
 */

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import {
  Harness,
  MemoryStorage,
  SystemEntry,
  UsageDoc,
  createRegistry,
  defineExtension,
  defineTool,
  type Conversation,
} from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { resolveEconomizerOptions } from "./config";
import {
  EconomizerConvDoc,
  EconomizerRepoDoc,
  emptyConvState,
  normalizeRepoState,
  type MicroFactState,
  type RepoEconomizerState,
} from "./docs";
import {
  FIRE_MIN_N,
  applyProposedFacts,
  foldMicroSkillsRun,
  forgetFact,
  renderFacts,
  selectFacts,
  updateLifecycle,
} from "./microskills";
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

function newFact(id: string): MicroFactState {
  return {
    id,
    family: "env_value",
    claim: "claim",
    high: false,
    drift: true,
    state: "CANDIDATE",
    confirms: [],
    contradicts: [],
    fireNum: 0,
    fireDen: 0,
    params: { var: "FOO", good: { bar: 1 }, bad: {} },
  };
}

describe("micro-skills lifecycle（对齐原仓 lifecycle.py）", () => {
  test("3 次不同文件确认晋升 ACTIVE；fire gate 需要 >=4 次 exercised 且 >=40%", () => {
    const fact = newFact("f1");
    updateLifecycle(fact, 1, "confirm", true, true, ["a.ts"]);
    updateLifecycle(fact, 2, "confirm", true, true, ["a.ts"]); // 同文件不算 drift 确认
    expect(fact.state).toBe("CANDIDATE");
    updateLifecycle(fact, 3, "confirm", true, true, ["b.ts"]);
    expect(fact.state).toBe("CANDIDATE");
    updateLifecycle(fact, 4, "confirm", true, true, ["c.ts"]);
    expect(fact.state).toBe("ACTIVE");
    expect(fact.promotedAt).toBe(4);
    expect(fact.fireDen).toBe(4);
    expect(fact.fireNum).toBe(4);
    expect(renderFacts([fact])).toContain("FOO=bar");
  });

  test("lifecycle 衰减用 per-fold tick，墙体时间单独用于 promotedAt/retiredAt（th_QSPJR9）", () => {
    const fact = newFact("tick");
    fact.drift = false;
    updateLifecycle(fact, 0, "confirm", true, true, [], 1000);
    updateLifecycle(fact, 1, "confirm", true, true, [], 2000);
    updateLifecycle(fact, 2, "confirm", true, true, [], 3000);
    expect(fact.state).toBe("ACTIVE");
    expect(fact.promotedAt).toBe(3000);
    expect(fact.confirms.map((c) => c.at)).toEqual([0, 1, 2]);
    // 1 个旧 tick 的 contradiction 被 LAMBDA 抵消；用 tick 距离而不是毫秒 epoch
    updateLifecycle(fact, 3, "contradict", false, false, [], 4000);
    expect(fact.state).toBe("RETIRED");
    expect(fact.retiredAt).toBe(4000);
  });

  test("矛盾按衰减分数退役；high-stakes 一次矛盾即退役", () => {
    const fact = newFact("f2");
    fact.drift = false;
    updateLifecycle(fact, 1, "confirm", true, true, []);
    updateLifecycle(fact, 2, "confirm", true, true, []);
    updateLifecycle(fact, 3, "confirm", true, true, []);
    expect(fact.state).toBe("ACTIVE");
    updateLifecycle(fact, 4, "contradict", false, false, []);
    expect(fact.state).toBe("RETIRED");
    const high = newFact("f3");
    high.high = true;
    high.drift = false;
    updateLifecycle(high, 1, "confirm", true, true, []);
    updateLifecycle(high, 2, "confirm", true, true, []);
    updateLifecycle(high, 3, "confirm", true, true, []);
    expect(high.state).toBe("ACTIVE");
    updateLifecycle(high, 4, "contradict", false, false, []);
    expect(high.state).toBe("RETIRED");
  });

  test("envfacts fold：pytest command not found + python -m pytest 成功 → form_repair fact；4 轮可注入", () => {
    const state = normalizeRepoState(undefined, "/tmp/repo");
    const invocations = [
      {
        callId: "1",
        name: "bash",
        arguments: { command: "pytest" },
        resultText: "bash: pytest: command not found",
        isError: true,
        timestamp: 1,
      },
      {
        callId: "2",
        name: "bash",
        arguments: { command: "python -m pytest" },
        resultText: "1 passed in 0.01s",
        isError: false,
        timestamp: 2,
      },
    ];
    for (let i = 0; i < FIRE_MIN_N; i++) {
      foldMicroSkillsRun(state, invocations, { now: i + 1 });
    }
    const facts = Object.values(state.microskills.facts);
    expect(facts.length).toBe(1);
    const fact = facts[0]!;
    expect(fact.family).toBe("form_repair");
    expect(fact.state).toBe("ACTIVE");
    expect(fact.claim).toContain("`pytest …` fails here with command not found");
    expect(fact.claim).toContain("`python -m pytest …` works");
    expect(renderFacts(facts)).toContain("python -m pytest");
    // as-of 冻结：晋升之前创建的会话拿不到；晋升之后创建才拿得到
    expect(renderFacts(facts, { asOf: 1 })).toBe("");
    expect(renderFacts(facts, { asOf: 10 })).toContain("python -m pytest");
  });

  test("LLM proposer 输出经 applyProposedFacts 进入候选，后续 run 确认后才可注入", () => {
    const state = normalizeRepoState(undefined, "/tmp/repo");
    const proposed = JSON.stringify([
      { family: "form_repair", intent: "run_tests", a: "pytest", b: "python -m pytest", error: "command_missing" },
      { family: "env_value", var: "FOO", value: "bar" },
      { family: "absent_tool", tool: "ruff", intent: "run_build" },
    ]);
    expect(applyProposedFacts(state, proposed)).toBe(3);
    const facts = Object.values(state.microskills.facts);
    expect(facts.length).toBe(3);
    expect(facts.every((fact) => fact.state === "CANDIDATE")).toBe(true);
    // 未经确认不渲染
    expect(renderFacts(facts, { asOf: Date.now() })).toBe("");
    // 重复 propose 不重复建 / forgotten 的不重建
    expect(applyProposedFacts(state, proposed)).toBe(0);
  });

  test("forget 后再次出现同证据不会重新学习（回归：blocking th_3NQ5MK）", () => {
    const state = normalizeRepoState(undefined, "/tmp/repo");
    const invocations = [
      { callId: "1", name: "bash", arguments: { command: "pytest" }, resultText: "bash: pytest: command not found", isError: true, timestamp: 1 },
      { callId: "2", name: "bash", arguments: { command: "python -m pytest" }, resultText: "1 passed in 0.01s", isError: false, timestamp: 2 },
    ];
    foldMicroSkillsRun(state, invocations, { now: 1000 });
    const id = "form_repair:run_tests:pytest";
    expect(state.microskills.facts[id]).toBeDefined();
    expect(forgetFact(state, id)).toBe(true);
    foldMicroSkillsRun(state, invocations, { now: 2000 });
    expect(state.microskills.facts[id]).toBeUndefined();
    expect(state.microskills.forgotten[id]).toBeDefined();
  });

  test("asOf 选择：firing rate 跌破 FIRE_GATE 后新会话不再注入（回归：th_Z9Y84M）", () => {
    const base: MicroFactState = {
      id: "env_value:FOO",
      family: "env_value",
      claim: "",
      high: false,
      drift: false,
      source: "envfacts",
      state: "ACTIVE",
      confirms: [{ at: 0, files: [] }, { at: 1, files: [] }, { at: 2, files: [] }],
      contradicts: [],
      fireNum: 4,
      fireDen: 4,
      promotedAt: 1000,
      params: { var: "FOO", good: { bar: 1 }, bad: {} },
    };
    expect(renderFacts([base], { asOf: 2000 })).toContain("FOO=bar");
    // 后续 7 次 exercised 都未 fired：fire rate 4/11 < 0.4 → 新会话不再注入
    const degraded = { ...base, fireDen: 11 };
    expect(renderFacts([degraded], { asOf: 2000 })).toBe("");
  });

  test("microskills 模式矩阵：distiller 不自动发现 envfacts；source 决定注入", () => {
    const invocations = [
      { callId: "1", name: "bash", arguments: { command: "pytest" }, resultText: "bash: pytest: command not found", isError: true, timestamp: 1 },
      { callId: "2", name: "bash", arguments: { command: "python -m pytest" }, resultText: "1 passed in 0.01s", isError: false, timestamp: 2 },
    ];
    const state = normalizeRepoState(undefined, "/tmp/repo");
    // distiller 模式（envfacts=false）：不发现 form_repair
    foldMicroSkillsRun(state, invocations, { now: 1000, envfacts: false });
    expect(Object.keys(state.microskills.facts)).toEqual([]);
    // proposer 输出进 proposer source
    applyProposedFacts(state, JSON.stringify([{ family: "env_value", var: "FOO", value: "bar" }]));
    const proposed = state.microskills.facts["env_value:FOO"]!;
    expect(proposed.source).toBe("proposer");
    proposed.state = "ACTIVE";
    proposed.promotedAt = 1;
    proposed.fireNum = 4;
    proposed.fireDen = 4;
    expect(selectFacts([proposed], { asOf: 2, envfacts: false, proposer: true }).length).toBe(1);
    expect(selectFacts([proposed], { asOf: 2, envfacts: true, proposer: false }).length).toBe(0);
    // envfacts 模式自动发现并标 source=envfacts
    const envState = normalizeRepoState(undefined, "/tmp/repo2");
    foldMicroSkillsRun(envState, invocations, { now: 1000 });
    const discovered = Object.values(envState.microskills.facts)[0]!;
    expect(discovered.source).toBe("envfacts");
    expect(selectFacts([discovered], { envfacts: true, proposer: false }).length).toBe(0); // 仍 CANDIDATE
  });

  test("forgetFact 从 facts 移除并进 forgotten", () => {
    const state = normalizeRepoState(undefined, "/tmp/repo");
    foldMicroSkillsRun(
      state,
      [
        { callId: "1", name: "bash", arguments: { command: "pytest" }, resultText: "bash: pytest: command not found", isError: true, timestamp: 1 },
        { callId: "2", name: "bash", arguments: { command: "python -m pytest" }, resultText: "1 passed in 0.01s", isError: false, timestamp: 2 },
      ],
      { now: 1 },
    );
    const id = Object.keys(state.microskills.facts)[0]!;
    expect(forgetFact(state, id)).toBe(true);
    expect(state.microskills.facts[id]).toBeUndefined();
    expect(state.microskills.forgotten[id]).toBeDefined();
    expect(renderFacts(Object.values(state.microskills.facts), { asOf: 99 })).toBe("");
  });
});

// ── 集成：Harness + extension + faux，section 按会话 createdAt 冻结 ───────────

function systemText(conversation: Conversation): Promise<string> {
  return conversation.entries({}, 200, undefined, context).then((page) => {
    const texts: string[] = [];
    for (const entry of page.items) {
      if (!SystemEntry.is(entry)) continue;
      for (const message of entry.model ?? []) {
        const sections = (message as { sections?: Record<string, string> }).sections;
        if (sections !== undefined) texts.push(...Object.values(sections));
      }
    }
    return texts.join("\n---\n");
  });
}

async function repoState(harness: Harness, workspace: string): Promise<RepoEconomizerState> {
  const key = repositoryTop(workspace);
  return normalizeRepoState(await harness.snapshot(EconomizerRepoDoc, key, context), key);
}

describe("micro-skills 集成（section 冻结注入）", () => {
  test("跨会话确认后新会话注入 fact；老会话不变；forget 后新会话不再注入", async () => {
    const workspace = await tempDir("piano-econ-ms-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const faux = fauxProvider();
    const runResponses = () => [
      fauxAssistantMessage([fauxToolCall("bash", { command: "pytest" }, { id: "p1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command: "python -m pytest" }, { id: "p2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("done")]),
    ];
    const responses = [...runResponses(), ...runResponses(), ...runResponses(), ...runResponses(), fauxAssistantMessage("final")];
    faux.setResponses(responses);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const bashTool = defineTool({
      name: "bash",
      description: "bash",
      parameters: {
        type: "object",
        properties: { command: { type: "string" } },
        required: ["command"],
      },
      execute: async (args: unknown) => {
        const command = (args as { command?: string }).command ?? "";
        if (command === "pytest") {
          return { isError: true, output: [fauxText("bash: pytest: command not found")] };
        }
        if (command === "python -m pytest") {
          return { output: [fauxText("1 passed in 0.01s")] };
        }
        return { output: [fauxText("ok")] };
      },
    });
    registry.install(defineExtension({ name: "test-tools", tools: [bashTool] }));
    const cfg = resolveEconomizerOptions({ microskills: "envfacts", toolprune: false, loopguard: false });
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
      const c1 = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      for (let i = 0; i < 4; i++) {
        const sub = await c1.submit({ type: "input", content: `run ${i}` }, context);
        await sub.wait(context);
        await new Promise((resolve) => setTimeout(resolve, 25));
        await harness.waitForIdle(context);
      }
      const state = await repoState(harness, workspace);
      const facts = Object.values(state.microskills.facts);
      expect(facts.length).toBe(1);
      expect(facts[0]!.state).toBe("ACTIVE");
      // 老会话 c1 冻结在创建时点，不事后追加入侵
      const oldText = await systemText(c1);
      expect(oldText).not.toContain("python -m pytest");

      // 新会话拿到注入
      const c2 = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      const sub = await c2.submit({ type: "input", content: "hi" }, context);
      await sub.wait(context);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await harness.waitForIdle(context);
      const newText = await systemText(c2);
      expect(newText).toContain("<micro_skills>");
      expect(newText).toContain("python -m pytest");
      expect(newText).toContain("fails here with command not found");
      const convDoc = await harness.snapshot(EconomizerConvDoc, c2.id, context);
      expect(convDoc?.microSkillsIds).toEqual([facts[0]!.id]);

      // forget 后新会话不再注入
      await harness.commit(async (tx) => {
        const key = repositoryTop(workspace);
        const doc = await tx.doc(EconomizerRepoDoc, key, { repo: key });
        forgetFact(doc, facts[0]!.id);
      }, context);
      const c3 = await harness.createConversation(
        { ownership: { kind: "ownerless" }, agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: workspace } },
        context,
      );
      // 只有一条 faux 应答了；c3 的请求不会再调用模型（section 渲染即可），但 submit 会要一条响应，给它一个即可
      faux.appendResponses([fauxAssistantMessage("final3")]);
      const sub3 = await c3.submit({ type: "input", content: "hi3" }, context);
      await sub3.wait(context);
      const forgottenText = await systemText(c3);
      expect(forgottenText).not.toContain("<micro_skills>");
    } finally {
      await harness.close(context);
    }
  }, 30_000);
});


describe("micro-skills LLM proposer 后台任务", () => {
  test("envfacts+distiller 按 propose_every 建后台任务，proposer 输出写回 repo doc 候选并记 usage", async () => {
    const workspace = await tempDir("piano-econ-ms-prop-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const faux = fauxProvider();
    const main = [
      fauxAssistantMessage([fauxToolCall("bash", { command: "pytest" }, { id: "p1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("done")]),
    ];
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
      if (text.includes("You review recent shell activity")) {
        return fauxAssistantMessage([
          fauxText('[{"family":"env_value","var":"FOO","value":"bar"}]'),
        ]);
      }
      return main.shift() ?? fauxAssistantMessage([fauxText("fallback")]);
    };
    faux.setResponses(Array.from({ length: 6 }, () => factory as never));
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const bashTool = defineTool({
      name: "bash",
      description: "bash",
      parameters: { type: "object", properties: { command: { type: "string" } } },
      execute: async () => ({ isError: true, output: [fauxText("bash: pytest: command not found")] }),
    });
    registry.install(defineExtension({ name: "test-tools", tools: [bashTool] }));
    const cfg = resolveEconomizerOptions({
      microskills: "envfacts+distiller",
      microskillsProposeEvery: 1,
      toolprune: false,
      loopguard: false,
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
      const sub = await conv.submit({ type: "input", content: "fail then answer" }, context);
      await sub.wait(context);
      // 后台 proposer task：轮询直到 fact 落盘
      let proposed = false;
      for (let i = 0; i < 80 && !proposed; i++) {
        const state = await repoState(harness, workspace);
        proposed = state.microskills.facts["env_value:FOO"] !== undefined;
        if (!proposed) await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(proposed).toBe(true);
      const state = await repoState(harness, workspace);
      expect(state.microskills.facts["env_value:FOO"]?.state).toBe("CANDIDATE");
      const usage = await harness.snapshot(UsageDoc, conv.id, context);
      expect(usage?.tools["pianoeconomizer.proposer"]).toBeDefined();
      await harness.waitForIdle(context);
    } finally {
      await harness.close(context);
    }
  }, 30_000);
});


describe("micro-skills distiller-only 模式（模式矩阵集成）", () => {
  test("distiller 模式不自动学 envfacts、不渲染 envfacts section（th_FT8Q2B）", async () => {
    const workspace = await tempDir("piano-econ-ms-dist-");
    await mkdir(join(workspace, ".git"), { recursive: true });
    const faux = fauxProvider();
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: "pytest" }, { id: "p1" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxToolCall("bash", { command: "python -m pytest" }, { id: "p2" })], { stopReason: "toolUse" }),
      fauxAssistantMessage([fauxText("done")]),
      fauxAssistantMessage([fauxText("next")]),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const bashTool = defineTool({
      name: "bash",
      description: "bash",
      parameters: { type: "object", properties: { command: { type: "string" } }, required: ["command"] },
      execute: async (args: unknown) => {
        const command = (args as { command?: string }).command ?? "";
        if (command === "pytest") return { isError: true, output: [fauxText("bash: pytest: command not found")] };
        return { output: [fauxText("1 passed in 0.01s")] };
      },
    });
    registry.install(defineExtension({ name: "test-tools", tools: [bashTool] }));
    const cfg = resolveEconomizerOptions({
      microskills: "distiller",
      microskillsProposeEvery: 100, // 本用例不触发 proposer
      toolprune: false,
      loopguard: false,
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
      const sub = await conv.submit({ type: "input", content: "run" }, context);
      await sub.wait(context);
      await new Promise((resolve) => setTimeout(resolve, 25));
      await harness.waitForIdle(context);
      const state = await repoState(harness, workspace);
      expect(Object.keys(state.microskills.facts)).toEqual([]);
      const text = await systemText(conv);
      expect(text).not.toContain("<micro_skills>");
    } finally {
      await harness.close(context);
    }
  }, 30_000);
});
