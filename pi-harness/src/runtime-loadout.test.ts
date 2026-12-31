/**
 * session 初始化 loadout（issue_21 阶段 A）：真 SDK + 本机假 provider。
 *
 * 覆盖：默认全量投影与 boot payload 三新面；set 移除/加回与校验拒绝（锁定
 * 扩展、未知名字、坏 override）；pending 在首条 prompt 一次性生效（工具排除、
 * 技能索引增删、上下文文件过滤、SKILL.md 全文不进 system prompt、模型/档位
 * 带过重建）；定稿后只读；无编辑快路径不重建；subagent override 的 spawn
 * 优先级；MCP server 名 → 排除模式的映射。
 *
 * 纪律：夹具全在临时目录（PI_CODING_AGENT_DIR / STEER_STATE_DIR / cwd），
 * 绝不写真实 ~/.pi。
 */
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession, AgentSessionServices } from "@earendil-works/pi-coding-agent";
import type { SessionLoadout } from "@steer/pi-contracts";
import { findPiSessionFile, PiSessionRuntime } from "./runtime";
import { sanitizeMcpServerSegment, SessionLoadoutState, type LoadoutCatalog } from "./loadout";
import { SubagentManager, type SubagentRun, type SubagentRunner, type SubagentRunnerInput } from "./subagents";
import { zuStateDir } from "./settings";

const roots: string[] = [];
const envKeys = ["PI_CODING_AGENT_DIR", "STEER_STATE_DIR"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};
let envBeforeUnitTests: Array<string | undefined>;

afterEach(() => {
  for (const key of envKeys) {
    if (!(key in savedEnv)) continue;
    const previous = savedEnv[key];
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
  savedEnv = {};
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** 本机假 provider：任何请求都回一条简单 completion，不碰网络。 */
function startProvider(): { port: number; close: () => void } {
  const server = Bun.serve({
    port: 0,
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-loadout", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache" },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true) };
}

const CONTEXT_MARKER = "LOADOUT-CONTEXT-MARKER 祖传上下文正文";
const ALPHA_BODY = "ALPHA-SKILL-Body-Marker：这一段全文绝不能进 system prompt。";

interface Fixture {
  root: string;
  agentDir: string;
  cwd: string;
  agentsMdPath: string;
  alphaSkill: string;
  betaSkill: string;
  close: () => void;
}

/** 临时根：两个技能、一份 AGENTS.md、两个 reasoning 模型。全局用户技能目录会一并进 catalog，断言一律集合成员式。 */
function fixture(prefix: string): Fixture {
  const root = tempDir(prefix);
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const skillsDir = join(root, "skills");
  mkdirSync(join(agentDir, "agents"), { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(join(skillsDir, "alpha"), { recursive: true });
  mkdirSync(join(skillsDir, "beta"), { recursive: true });
  writeFileSync(join(skillsDir, "alpha", "SKILL.md"), `---\nname: alpha\ndescription: alpha skill for loadout tests\n---\n\n${ALPHA_BODY}\n`);
  writeFileSync(join(skillsDir, "beta", "SKILL.md"), `---\nname: beta\ndescription: beta skill for loadout tests\n---\n\nBeta body text.\n`);
  const agentsMdPath = join(cwd, "AGENTS.md");
  writeFileSync(agentsMdPath, `# 项目约定\n\n${CONTEXT_MARKER}\n`);
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.STEER_STATE_DIR = join(root, "state");
  const stateDir = zuStateDir(agentDir);
  mkdirSync(stateDir, { recursive: true });
  const provider = startProvider();
  const model = (id: string) => ({
    id,
    name: id,
    reasoning: true,
    input: ["text"],
    contextWindow: 128000,
    maxTokens: 1024,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: {
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [model("subs-test"), model("subs-alt")],
        },
      },
    }),
  );
  return { root, agentDir, cwd, agentsMdPath, alphaSkill: join(skillsDir, "alpha"), betaSkill: join(skillsDir, "beta"), close: provider.close };
}

interface WirePaper {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  error?: string;
}

function papers(emitted: string[]): WirePaper[] {
  return emitted.map((line) => {
    try {
      return JSON.parse(line) as WirePaper;
    } catch {
      return {};
    }
  });
}

let rpcSeq = 0;

/** 发一条命令并等它的应答（handleLetter 异步 dispatch，应答按 id 配对）。 */
async function rpc(
  runtime: PiSessionRuntime,
  emitted: string[],
  payload: Record<string, unknown>,
): Promise<WirePaper> {
  const id = `rpc-${++rpcSeq}`;
  runtime.handleLetter(JSON.stringify({ id, ...payload }));
  await waitFor(
    () => papers(emitted).some((paper) => paper.type === "response" && paper.id === id),
    `response for ${String(payload.type)}`,
  );
  return papers(emitted).find((paper) => paper.type === "response" && paper.id === id)!;
}

interface ProgressRecord {
  phase: string;
  data: Record<string, unknown>;
}

async function attach(fx: Fixture, id: string, emitted: string[]): Promise<{ runtime: PiSessionRuntime; progress: ProgressRecord[] }> {
  const progress: ProgressRecord[] = [];
  const runtime = await PiSessionRuntime.attach({
    id,
    cwd: fx.cwd,
    agentDir: fx.agentDir,
    out: (line) => emitted.push(line),
    log: () => {},
    trusted: true,
    additionalSkillPaths: [fx.alphaSkill, fx.betaSkill],
    onProgress: (phase, data) => progress.push({ phase, data: { ...data } as Record<string, unknown> }),
  });
  return { runtime, progress };
}

/** runtime 的当前会话对象（重建后指向新会话）；测试直读内部引用 */
function sessionOf(runtime: PiSessionRuntime): AgentSession {
  return (runtime as unknown as { session: AgentSession }).session;
}

function loadoutOf(runtime: PiSessionRuntime): SessionLoadout {
  return (runtime as unknown as { loadoutProjection(): SessionLoadout }).loadoutProjection();
}

describe("初始化 loadout（issue_21 阶段 A）", () => {
  beforeAll(() => {
    envBeforeUnitTests = envKeys.map((key) => process.env[key]);
  });

  test("默认全量目录：六面投影 editable，boot payload 带三新面", async () => {
    const fx = fixture("zu-loadout-default-");
    try {
      const emitted: string[] = [];
      const { runtime, progress } = await attach(fx, "loadout-default", emitted);
      const resources = progress.find((record) => record.phase === "resources");
      expect(resources).toBeDefined();
      // 三新面形状（pi-app history-loading 后续消费）：数组，内容来自各自目录
      expect(Array.isArray(resources!.data.tools)).toBe(true);
      expect(resources!.data.tools).toContain("read");
      expect(resources!.data.tools).not.toContain("mcp__x__y");
      expect(Array.isArray(resources!.data.mcps)).toBe(true);
      expect(resources!.data.mcps).toEqual([]);
      expect(Array.isArray(resources!.data.subagents)).toBe(true);
      expect(resources!.data.subagents).toEqual(expect.arrayContaining(["worker", "scout", "planner", "reviewer"]));
      // 技能面（既有字段不回归）
      expect(resources!.data.skills).toEqual(expect.arrayContaining(["alpha", "beta"]));

      const paper = await rpc(runtime, emitted, { type: "_zu/loadout/get" });
      expect(paper.success).toBe(true);
      const loadout = paper.data as unknown as SessionLoadout;
      expect(loadout.editable).toBe(true);
      // 默认 = 全量：items === available，removed 空
      for (const face of ["context", "skills", "tools", "mcps", "extensions", "subagents"] as const) {
        expect(loadout.faces[face].removed).toEqual([]);
        expect(loadout.faces[face].items).toEqual(loadout.faces[face].available);
      }
      expect(loadout.faces.skills.available).toEqual(expect.arrayContaining(["alpha", "beta"]));
      expect(loadout.faces.context.available).toEqual([fx.agentsMdPath]);
      expect(loadout.faces.tools.available).toEqual(expect.arrayContaining(["read", "bash", "edit", "write"]));
      expect(loadout.faces.subagents.available).toEqual(expect.arrayContaining(["worker", "scout"]));
      // 锁定集只在扩展面：五个核心 zu 扩展 + 宿主门禁 inline 都锁，title 可移
      expect(loadout.faces.extensions.locked).toEqual(expect.arrayContaining(["<inline:zu:visualize>", "<inline:zu:ask>", "<inline:zu:todos>", "<inline:zu:queue>", "<inline:zu:context>"]));
      expect(loadout.faces.extensions.locked).not.toContain("<inline:zu:title>");
      for (const face of ["context", "skills", "tools", "mcps", "subagents"] as const) {
        expect(loadout.faces[face].locked).toEqual([]);
      }
      // 来源随面带出（真 SDK 的 sourceInfo）：临时目录里的 alpha/beta 与宿主随包
      // 的 todos 技能没有安装位置 → 内置；核心工具 → 内置；todo_* 归注册它的宿主
      // 扩展；内置子代理与宿主 inline 扩展 → 内置；上下文面不带
      expect(loadout.faces.skills.origins?.alpha).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
      expect(loadout.faces.skills.origins?.todos).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
      expect(loadout.faces.tools.origins?.read).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
      expect(loadout.faces.tools.origins?.todo_add).toEqual({ scope: "builtin", kind: "extension", id: "<inline:zu:todos>" });
      expect(loadout.faces.tools.origins?.tool_search).toEqual({ scope: "builtin", kind: "extension", id: "builtin:tool-search" });
      expect(loadout.faces.subagents.origins?.scout).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
      expect(loadout.faces.extensions.origins?.["<inline:zu:visualize>"]).toEqual({ scope: "builtin", kind: "builtin", id: "builtin" });
      expect(loadout.faces.context.origins).toBeUndefined();
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("set 移除/加回：投影即时折叠；boot 不重发 resources", async () => {
    const fx = fixture("zu-loadout-edit-");
    try {
      const emitted: string[] = [];
      const { runtime, progress } = await attach(fx, "loadout-edit", emitted);
      const resourcesCount = () => progress.filter((record) => record.phase === "resources").length;

      const removed = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { remove: ["alpha"] } });
      expect(removed.success).toBe(true);
      let loadout = removed.data as unknown as SessionLoadout;
      expect(loadout.faces.skills.removed).toEqual(["alpha"]);
      expect(loadout.faces.skills.items).toContain("beta");
      expect(loadout.faces.skills.items).not.toContain("alpha");
      // 页面重开拿同一投影：get 与 set 成功应答同形
      const fetched = await rpc(runtime, emitted, { type: "_zu/loadout/get" });
      expect((fetched.data as unknown as SessionLoadout).faces.skills).toEqual(loadout.faces.skills);
      // 编辑是本地投影：pending 不重跑 resources 阶段
      expect(resourcesCount()).toBe(1);

      const added = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { add: ["alpha"] } });
      expect(added.success).toBe(true);
      loadout = added.data as unknown as SessionLoadout;
      expect(loadout.faces.skills.removed).toEqual([]);
      expect(loadout.faces.skills.items).toEqual(loadout.faces.skills.available);
      // 加回一个活跃 item 是幂等 no-op
      const noop = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { add: ["beta"] } });
      expect(noop.success).toBe(true);
      expect(resourcesCount()).toBe(1);
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("拒绝：锁定核心扩展、未知名字、坏 override", async () => {
    const fx = fixture("zu-loadout-reject-");
    try {
      const emitted: string[] = [];
      const { runtime } = await attach(fx, "loadout-reject", emitted);

      // 核心 zu 扩展锁定（harness 侧强制）
      const locked = await rpc(runtime, emitted, { type: "_zu/loadout/set", extensions: { remove: ["<inline:zu:visualize>"] } });
      expect(locked.success).toBe(false);
      expect(locked.error).toContain("锁定");
      // 宿主门禁同样锁（匿名 inline）
      const gate = await rpc(runtime, emitted, { type: "_zu/loadout/set", extensions: { remove: ["<inline:zu:queue>"] } });
      expect(gate.success).toBe(false);
      // title 可移（有原生回落）
      const titleRemoval = await rpc(runtime, emitted, { type: "_zu/loadout/set", extensions: { remove: ["<inline:zu:title>"] } });
      expect(titleRemoval.success).toBe(true);
      // 未知名字（remove 与 add 同）
      const unknownRemove = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { remove: ["nope"] } });
      expect(unknownRemove.success).toBe(false);
      expect(unknownRemove.error).toContain("nope");
      const unknownAdd = await rpc(runtime, emitted, { type: "_zu/loadout/set", tools: { add: ["teleport"] } });
      expect(unknownAdd.success).toBe(false);
      // override 校验：未知子代理、模型形式、档位
      const unknownAgent = await rpc(runtime, emitted, {
        type: "_zu/loadout/set",
        subagents: { overrides: { ghost: { model: "subs/subs-alt" } } },
      });
      expect(unknownAgent.success).toBe(false);
      const badModel = await rpc(runtime, emitted, {
        type: "_zu/loadout/set",
        subagents: { overrides: { scout: { model: "subs-alt" } } },
      });
      expect(badModel.success).toBe(false);
      expect(badModel.error).toContain("provider/model-id");
      const badThinking = await rpc(runtime, emitted, {
        type: "_zu/loadout/set",
        subagents: { overrides: { scout: { thinking: "ultra" } } },
      });
      expect(badThinking.success).toBe(false);
      // 合法 override 进投影；null 清除
      const setOverride = await rpc(runtime, emitted, {
        type: "_zu/loadout/set",
        subagents: { overrides: { scout: { model: "subs/subs-alt", thinking: "high" } } },
      });
      expect(setOverride.success).toBe(true);
      expect((setOverride.data as unknown as SessionLoadout).faces.subagents.overrides).toEqual({
        scout: { model: "subs/subs-alt", thinking: "high" },
      });
      const cleared = await rpc(runtime, emitted, {
        type: "_zu/loadout/set",
        subagents: { overrides: { scout: null } },
      });
      expect(cleared.success).toBe(true);
      expect((cleared.data as unknown as SessionLoadout).faces.subagents.overrides).toEqual({});
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("pending 在首条 prompt 一次性生效：工具排除、技能索引增删、上下文过滤、全文不预载", async () => {
    const fx = fixture("zu-loadout-apply-");
    try {
      const emitted: string[] = [];
      const { runtime } = await attach(fx, "loadout-apply", emitted);
      // 定稿前的选择（issue_9 同窗口）：模型/档位要带过重建
      const setModel = await rpc(runtime, emitted, { type: "set_model", provider: "subs", modelId: "subs-alt" });
      expect(setModel.success).toBe(true);
      const setLevel = await rpc(runtime, emitted, { type: "set_thinking_level", level: "high" });
      expect(setLevel.success).toBe(true);
      // pending：移除 alpha 技能、read 工具、AGENTS.md 上下文；scout 配 override
      const edit = await rpc(runtime, emitted, {
        type: "_zu/loadout/set",
        skills: { remove: ["alpha"] },
        tools: { remove: ["read"] },
        context: { remove: [fx.agentsMdPath] },
        subagents: { overrides: { scout: { model: "subs/subs-alt", thinking: "high" } } },
      });
      expect(edit.success).toBe(true);
      expect(findPiSessionFile("loadout-apply", fx.agentDir)).toBeUndefined();

      const promptReply = await rpc(runtime, emitted, { type: "prompt", message: "hi" });
      expect(promptReply.success).toBe(true);
      await waitFor(() => findPiSessionFile("loadout-apply", fx.agentDir) !== undefined, "session file");

      const session = sessionOf(runtime);
      // 工具面：read 被排除，其余默认工具仍在
      expect(session.getActiveToolNames()).not.toContain("read");
      expect(session.getActiveToolNames()).toEqual(expect.arrayContaining(["bash", "edit", "write"]));
      // 技能面 = 索引增删：beta 在、alpha 不在（条目级断言，防其他技能名误伤）；
      // SKILL.md 全文绝不进 system prompt（索引-only 语义）
      const systemPrompt = session.systemPrompt;
      expect(systemPrompt).toContain("<name>beta</name>");
      expect(systemPrompt).not.toContain("<name>alpha</name>");
      expect(systemPrompt).not.toContain("ALPHA-SKILL-Body-Marker");
      // read 被移除 → 索引引导句改指 bash（索引语义随工具面联动）
      expect(systemPrompt).toContain("Use bash to load a skill's file when the task matches its description");
      // 上下文面：被移除的 AGENTS.md 正文不再进 system prompt
      expect(systemPrompt).not.toContain(CONTEXT_MARKER);
      // 模型/档位带过重建
      const state = await rpc(runtime, emitted, { type: "get_state" });
      expect((state.data!.model as { id?: string }).id).toBe("subs-alt");
      expect(state.data!.thinkingLevel).toBe("high");
      // 定稿：首条后只读，set 一律拒绝；get 如实报 editable:false
      const after = await rpc(runtime, emitted, { type: "_zu/loadout/get" });
      expect((after.data as unknown as SessionLoadout).editable).toBe(false);
      const rejected = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { remove: ["beta"] } });
      expect(rejected.success).toBe(false);
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("无编辑首条 prompt 走快路径：会话对象不重建；历史会话 attach 即只读", async () => {
    const fx = fixture("zu-loadout-fast-");
    try {
      const emitted: string[] = [];
      const { runtime } = await attach(fx, "loadout-fast", emitted);
      const before = sessionOf(runtime);
      const promptReply = await rpc(runtime, emitted, { type: "prompt", message: "hi" });
      expect(promptReply.success).toBe(true);
      await waitFor(() => findPiSessionFile("loadout-fast", fx.agentDir) !== undefined, "session file");
      expect(sessionOf(runtime)).toBe(before);
      runtime.dispose();

      // 历史会话（有会话文件）重附着：定稿态，立即只读
      const second: string[] = [];
      const reattached = await attach(fx, "loadout-fast", second);
      const paper = await rpc(reattached.runtime, second, { type: "_zu/loadout/get" });
      expect((paper.data as unknown as SessionLoadout).editable).toBe(false);
      const rejected = await rpc(reattached.runtime, second, { type: "_zu/loadout/set", skills: { remove: ["beta"] } });
      expect(rejected.success).toBe(false);
      reattached.runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("MCP 目录活读：投影与 set 校验用当前 getAllTools 重算；登记表里晚注册的 server 进目录", async () => {
    // fromSession 直构：假会话的 getAllTools 就是「bindExtensions 完成后」的
    // 活工具表——底稿捕捉期没有它，投影/set 必须现算；装载器的结果是当下的
    // 登记表——session_start 才注册的 server（late）在捕捉之后才出现
    const fakeSession = {
      sessionFile: undefined,
      subscribe: () => () => {},
      getAllTools: () => [{ name: "read" }, { name: "mcp__docs__search" }, { name: "mcp__docs__fetch" }, { name: "mcp__late__lookup" }],
    } as unknown as AgentSession;
    // agentDir 用临时目录：活读会读它的 mcp.json，夹具不碰真实的 ~/.pi
    const services = {
      agentDir: tempDir("zu-loadout-mcp-live-"),
      modelRuntime: { getAvailableSnapshot: () => [] },
      resourceLoader: {
        getExtensions: () => ({
          extensions: [{ path: "<inline:zu:late>", sourceInfo: { scope: "temporary", origin: "top-level", source: "inline" } }],
          runtime: { mcpServers: { list: () => [{ name: "late", extensionPath: "<inline:zu:late>" }] } },
        }),
      },
    } as unknown as AgentSessionServices;
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      fakeSession,
      { id: "loadout-mcp-live", cwd: "/tmp", out: (line) => emitted.push(line), log: () => {} },
      services,
    );
    // 底稿：mcps 只有 server 名，工具目录缺席（捕捉早于 bindExtensions 的形状）
    (runtime as unknown as { loadoutCatalog: LoadoutCatalog }).loadoutCatalog = {
      context: [],
      skills: [],
      tools: [],
      mcps: ["docs"],
      extensions: [],
      subagents: [],
    };
    const catalog = (runtime as unknown as { loadoutCatalog: LoadoutCatalog }).loadoutCatalog;
    (runtime as unknown as { loadoutState: SessionLoadoutState }).loadoutState = new SessionLoadoutState(catalog);
    // 投影活读：per-server 工具目录重算进投影；晚注册的 server 排在捕捉值之后，
    // 归到注册它的扩展
    const fetched = await rpc(runtime, emitted, { type: "_zu/loadout/get" });
    const mcps = (fetched.data as unknown as SessionLoadout).faces.mcps;
    expect(mcps.tools).toEqual({
      docs: ["mcp__docs__search", "mcp__docs__fetch"],
      late: ["mcp__late__lookup"],
    });
    expect(mcps.available).toEqual(["docs", "late"]);
    expect(mcps.origins).toEqual({ late: { scope: "builtin", kind: "extension", id: "<inline:zu:late>" } });
    // set 校验活读：工具粒度 remove 可受理（底稿期会按未知名字拒绝）；晚注册的
    // server 整个可移除
    const removed = await rpc(runtime, emitted, { type: "_zu/loadout/set", mcps: { remove: ["docs/search", "late"] } });
    expect(removed.success).toBe(true);
    expect((removed.data as unknown as SessionLoadout).faces.mcps.removedTools).toEqual(["docs/search"]);
    expect((removed.data as unknown as SessionLoadout).faces.mcps.removed).toEqual(["late"]);
    runtime.dispose();
  });

  test("set 竞速（review 修复）：finalize 挂起期到达的 set 排到链后，按定稿只读拒绝", async () => {
    const fx = fixture("zu-loadout-race-");
    try {
      const emitted: string[] = [];
      const { runtime } = await attach(fx, "loadout-race", emitted);
      const edit = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { remove: ["alpha"] } });
      expect(edit.success).toBe(true);
      // prompt 派发不等应答：finalize（重建）挂起；set 紧随其后同步派发
      runtime.handleLetter(JSON.stringify({ id: "race-prompt", type: "prompt", message: "hi" }));
      runtime.handleLetter(JSON.stringify({ id: "race-set", type: "_zu/loadout/set", skills: { remove: ["beta"] } }));
      await waitFor(
        () => papers(emitted).some((p) => p.id === "race-prompt") && papers(emitted).some((p) => p.id === "race-set"),
        "race replies",
      );
      const setReply = papers(emitted).find((p) => p.id === "race-set")!;
      expect(setReply.success).toBe(false);
      expect(setReply.error).toContain("已定稿");
      // 重建照常完成、会话落盘（竞速不影响定稿本身）
      await waitFor(() => findPiSessionFile("loadout-race", fx.agentDir) !== undefined, "session file");
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("close 竞速（review 修复）：finalize 挂起期 dispose——重建中止，不绑新会话不落盘", async () => {
    const fx = fixture("zu-loadout-dispose-race-");
    try {
      const emitted: string[] = [];
      const { runtime } = await attach(fx, "loadout-dispose-race", emitted);
      const edit = await rpc(runtime, emitted, { type: "_zu/loadout/set", skills: { remove: ["alpha"] } });
      expect(edit.success).toBe(true);
      const before = sessionOf(runtime);
      // prompt 派发后同步 dispose：必落在重建的 await 窗口内
      runtime.handleLetter(JSON.stringify({ id: "dispose-prompt", type: "prompt", message: "hi" }));
      runtime.dispose();
      // 收口安静：prompt 应答到达（失败应答），无挂起无未处理拒绝
      await waitFor(() => papers(emitted).some((p) => p.id === "dispose-prompt"), "prompt reply after dispose");
      // 守卫中止：新会话未换绑（this.session 仍是原会话）、重建未落盘
      expect(sessionOf(runtime)).toBe(before);
      expect(findPiSessionFile("loadout-dispose-race", fx.agentDir)).toBeUndefined();
    } finally {
      fx.close();
    }
  });

  test("subagents 移除生效（review 修复）：定稿后 dispatch 命中移除集按未知拒绝，名单剔除已移除者", async () => {
    const fx = fixture("zu-loadout-agent-removal-");
    try {
      const emitted: string[] = [];
      const { runtime } = await attach(fx, "loadout-agent-removal", emitted);
      const edit = await rpc(runtime, emitted, { type: "_zu/loadout/set", subagents: { remove: ["scout"] } });
      expect(edit.success).toBe(true);
      const promptReply = await rpc(runtime, emitted, { type: "prompt", message: "hi" });
      expect(promptReply.success).toBe(true);
      await waitFor(() => findPiSessionFile("loadout-agent-removal", fx.agentDir) !== undefined, "session file");
      const manager = (runtime as unknown as { subagents?: { manager: SubagentManager } }).subagents?.manager;
      expect(manager).toBeDefined();
      let failure: Error | undefined;
      try {
        manager!.spawn("loadout-agent-removal", "scout", "task");
      } catch (error) {
        failure = error as Error;
      }
      expect(failure?.message).toContain("unknown agent: scout");
      // unknown 名单剔除已移除者（重试不会看到幽灵选项），未移除者照列
      expect(failure?.message).not.toMatch(/available:.*scout/);
      expect(failure?.message).toContain("worker");
      runtime.dispose();
    } finally {
      fx.close();
    }
  });

  test("MCP server 名 → 排除模式：名字消毒与 SDK 工具命名同式", () => {
    const state = new SessionLoadoutState({
      context: [],
      skills: [],
      tools: ["read"],
      mcps: ["docs", "a-b", "weird name.x"],
      extensions: [],
      subagents: [],
    });
    const applied = state.apply({ tools: { remove: ["read"] }, mcps: { remove: ["a-b", "weird name.x"] } });
    expect(applied).toEqual({ ok: true });
    expect(state.excludeTools()).toEqual(["read", "mcp__a_b__*", "mcp__weird_name_x__*"]);
    expect(state.excludeTools()).toContain(`mcp__${sanitizeMcpServerSegment("weird name.x")}__*`);
  });

  test("refreshMcp：活工具表重算 per-server 分组覆盖底稿；名单是捕捉值 ∪ 活登记表，来源合并；planMcpName 吃活数据", () => {
    const state = new SessionLoadoutState({
      context: [],
      skills: [],
      tools: [],
      mcps: ["docs", "bare"],
      extensions: [],
      subagents: [],
    });
    // 底稿期（捕捉早于 bindExtensions）：工具目录缺席，双粒度不可编辑
    expect(state.projection(true).faces.mcps.tools).toBeUndefined();
    expect(state.apply({ mcps: { remove: ["docs/search"] } }).ok).toBe(false);
    // 活读晚注册的 mcp__ 工具：目录、投影与校验同时吃到
    state.refreshMcp({ servers: ["docs", "bare"] }, ["read", "mcp__docs__search", "mcp__docs__fetch"]);
    expect(state.projection(true).faces.mcps.tools).toEqual({ docs: ["mcp__docs__search", "mcp__docs__fetch"] });
    expect(state.apply({ mcps: { remove: ["docs/search"] } })).toEqual({ ok: true });
    expect(state.projection(true).faces.mcps.removedTools).toEqual(["docs/search"]);
    // 登记表里新出现的 server 追加在捕捉值之后并带上来源；捕捉值里已移除的
    // server 即使从登记表消失也留着（移除集里的名字不能凭空变未知）
    state.apply({ mcps: { remove: ["bare"] } });
    state.refreshMcp(
      { servers: ["docs", "late"], origins: { late: { scope: "user", kind: "extension", id: "/x/ext.ts" }, docs: { scope: "user", kind: "ecosystem", id: "/a/mcp.json" } } },
      ["read", "mcp__docs__search", "mcp__late__lookup"],
    );
    expect(state.projection(true).faces.mcps.available).toEqual(["docs", "bare", "late"]);
    expect(state.projection(true).faces.mcps.origins).toEqual({
      docs: { scope: "user", kind: "ecosystem", id: "/a/mcp.json" },
      late: { scope: "user", kind: "extension", id: "/x/ext.ts" },
    });
    expect(state.apply({ mcps: { add: ["bare"] } })).toEqual({ ok: true });
    // 活表里工具消失（重算）即收窄，无工具 server 是叶子
    state.refreshMcp({ servers: ["docs", "late"] }, ["read"]);
    expect(state.projection(true).faces.mcps.tools).toEqual({});
    expect(state.apply({ mcps: { remove: ["docs/search"] } }).ok).toBe(false);
  });

  test("set 失败原子性：一条命令里后面的名字非法，前面的面不留半截状态", () => {
    const state = new SessionLoadoutState({
      context: [],
      skills: ["alpha", "beta"],
      tools: ["read"],
      mcps: [],
      extensions: [],
      subagents: ["scout"],
    });
    const failed = state.apply({ skills: { remove: ["alpha"] }, tools: { remove: ["ghost"] } });
    expect(failed.ok).toBe(false);
    expect(state.removedOf("skills").size).toBe(0);
    expect(state.isEmpty()).toBe(true);
    // override 同理：坏取值不落盘，合法项也不落
    const badOverride = state.apply({
      subagents: { overrides: { scout: { model: "subs/subs-alt" }, ghost: null } },
    });
    expect(badOverride.ok).toBe(false);
    expect(state.getOverrides().size).toBe(0);
  });

  test("未使用环境夹具的用例不改变进程环境", () => {
    expect(envKeys.map((key) => process.env[key])).toEqual(envBeforeUnitTests);
  });
});

describe("subagent per-session override（loadout 定稿 → spawn 消费）", () => {
  /** 捕获 definition 的 runner：优先级断言只看传给 runner 的有效定义 */
  function capturingRunner(): { runner: SubagentRunner; inputs: SubagentRunnerInput[] } {
    const inputs: SubagentRunnerInput[] = [];
    return {
      inputs,
      runner: {
        async run(input) {
          inputs.push(input);
          return { output: "done", aborted: false, sessionPath: join(tmpdir(), `${input.run.runId}.jsonl`) };
        },
      },
    };
  }

  test("优先级：本对话 override > 定义 frontmatter；清除后回落 frontmatter；无定义值 = captain 默认", async () => {
    const root = tempDir("zu-loadout-override-");
    const agentsDir = join(root, "agent", "agents");
    mkdirSync(agentsDir, { recursive: true });
    // frontmatter 带模型与档位的定义（名字避开 builtin，否则 builtin 先到先得）
    writeFileSync(
      join(agentsDir, "loader.md"),
      "---\nname: loader\ndescription: fixture loader\nmodel: subs/subs-test\nthinking: low\n---\n\nLoad things.\n",
    );
    const cwd = join(root, "project");
    mkdirSync(cwd, { recursive: true });
    const captainSession = {
      sessionFile: "",
      model: undefined,
      thinkingLevel: "medium",
    };
    const host = {
      agentDir: join(root, "agent"),
      log: () => {},
      captainFor: () => ({
        id: "cap-1",
        path: "",
        cwd,
        session: captainSession as unknown as SubagentRunnerInput["captain"]["session"],
      }),
      settledRuns: () => [],
      saveSettled: () => {},
      appendCaptainNote: () => {},
      projectTrusted: () => true,
    };
    const { runner, inputs } = capturingRunner();
    const manager = new SubagentManager(host, runner);

    // 本对话 override 压过 frontmatter
    manager.applyAgentOverrides({ loader: { model: "subs/subs-alt", thinking: "high" } });
    const first = manager.spawn("cap-1", "loader", "task one");
    await manager.wait(first.runId);
    expect(inputs[0]!.definition.model).toBe("subs/subs-alt");
    expect(inputs[0]!.definition.thinking).toBe("high");

    // 清除（null）：回落定义 frontmatter
    manager.applyAgentOverrides({ loader: null });
    const second = manager.spawn("cap-1", "loader", "task two");
    await manager.wait(second.runId);
    expect(inputs[1]!.definition.model).toBe("subs/subs-test");
    expect(inputs[1]!.definition.thinking).toBe("low");

    // 无 override 也无 frontmatter 值（builtin worker）：定义原样（captain 默认由 runner 兜底）
    const third = manager.spawn("cap-1", "worker", "task three");
    await manager.wait(third.runId);
    expect(inputs[2]!.definition.model).toBeUndefined();
    expect(inputs[2]!.definition.thinking).toBeUndefined();
  });

  test("applyAgentRemovals（review 修复）：移除集命中 spawn/resume 按未知拒绝，名单剔除已移除者", async () => {
    const root = tempDir("zu-loadout-removal-");
    const agentsDir = join(root, "agent", "agents");
    mkdirSync(agentsDir, { recursive: true });
    writeFileSync(
      join(agentsDir, "loader.md"),
      "---\nname: loader\ndescription: fixture loader\n---\n\nLoad things.\n",
    );
    const cwd = join(root, "project");
    mkdirSync(cwd, { recursive: true });
    const captainSession = {
      sessionFile: "",
      model: undefined,
      thinkingLevel: "medium",
    };
    const settled: SubagentRun[] = [];
    const host = {
      agentDir: join(root, "agent"),
      log: () => {},
      captainFor: () => ({
        id: "cap-1",
        path: "",
        cwd,
        session: captainSession as unknown as SubagentRunnerInput["captain"]["session"],
      }),
      settledRuns: () => settled,
      saveSettled: () => {},
      appendCaptainNote: () => {},
      projectTrusted: () => true,
    };
    const { runner } = capturingRunner();
    const manager = new SubagentManager(host, runner);
    manager.applyAgentRemovals(new Set(["Loader "])); // 命名口径 trim+小写

    // spawn 命中移除集：unknownAgent 形状拒绝，可用名单剔除已移除者
    let spawnError: Error | undefined;
    try {
      manager.spawn("cap-1", "loader", "task");
    } catch (error) {
      spawnError = error as Error;
    }
    expect(spawnError?.message).toContain("unknown agent: loader");
    expect(spawnError?.message).not.toMatch(/available:.*loader/);

    // resume 同口径：落定的 loader 运行重开也被拒
    settled.push({
      runId: "run-removed",
      captainId: "cap-1",
      agent: "loader",
      task: "earlier",
      status: "settled",
      startedAt: Date.now(),
      collected: false,
      sessionPath: join(root, "captain.jsonl"),
    });
    let resumeError: Error | undefined;
    try {
      manager.resume("cap-1", "run-removed", "again");
    } catch (error) {
      resumeError = error as Error;
    }
    expect(resumeError?.message).toContain("unknown agent: loader");

    // 未移除的 agent 照常可派
    const ok = manager.spawn("cap-1", "worker", "task ok");
    await manager.wait(ok.runId);
  });
});
