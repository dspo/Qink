/**
 * 真 SDK：skill 命令展开形的漂移防护（pi-app v2 §6）。
 *
 * pi-app 的转录从落盘文本反解 skill 调用（@steer/pi-contracts 的
 * parseSkillInvocation），只显示命令与参数；前提是 SDK 的展开形状不变。
 * contracts 与 scripted 后端的样例都是手写的展开形——SDK 哪天改了拼接，那些
 * 测试照样绿，界面上却会退回「skill 全文展开」。这里过真 SDK（与 app 同一条
 * RPC 路径）把依据钉住：
 * - 展开后落盘的用户消息能被逐字还原，事件（message_end）与快照（get_entries）
 *   同文；
 * - get_commands 的 skill 广告与展开读同一份技能目录——乐观行据它判断「已知
 *   技能」，认领前的显示才与落盘后一致。
 *
 * SDK 升级改了形状时这里先红：先修 parseSkillInvocation，再放行升级。
 *
 * 纪律：夹具全在临时目录；HOME / PI_CODING_AGENT_DIR / STEER_STATE_DIR 都指到
 * 临时根，绝不读真实 ~/.pi 与 ~/.steer。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSkillInvocation } from "@steer/pi-contracts";
import { PiSessionRuntime } from "./runtime";
import { ZU_SETTINGS_FILE, zuStateDir } from "./settings";

const roots: string[] = [];
const envKeys = ["PI_CODING_AGENT_DIR", "STEER_STATE_DIR", "HOME"] as const;
let savedEnv: Partial<Record<(typeof envKeys)[number], string | undefined>> = {};

afterEach(() => {
  // 只在本次测试保存过时恢复：不经过保存的用例（纯函数断言）跑完后 savedEnv 为空，
  // 无条件恢复会把上一轮恢复好的值（含预载钉的 PI_CODING_AGENT_DIR）当"原本不存在"
  // 删掉，殃及同 worker 里后续文件——bun test 的文件共享 process.env。
  if (Object.keys(savedEnv).length > 0) {
    for (const key of envKeys) {
      const previous = savedEnv[key];
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    }
    savedEnv = {};
  }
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

// ── 本机假 provider：任何请求都回一条简单 completion，不碰网络 ──

function startProvider(): { port: number; close: () => void } {
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-skill", object: "chat.completion.chunk", created: 0, model: "subs-test" };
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

/** SKILL.md 去 frontmatter 后的正文（SDK 拼 `<skill>` 时取的就是这一段，首尾 trim） */
const SKILL_BODY = "评审时先看并发：共享状态、锁的边界、取消路径。";

interface Fixture {
  agentDir: string;
  cwd: string;
  demoSkill: string;
  close: () => void;
}

/** 临时根：一个技能目录（demo）+ 一个本机假 provider 的模型；关掉 title 扩展 */
function fixture(): Fixture {
  const root = tempDir("zu-skill-expansion-");
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const demoSkill = join(root, "skills", "demo");
  mkdirSync(agentDir, { recursive: true });
  mkdirSync(cwd, { recursive: true });
  mkdirSync(demoSkill, { recursive: true });
  writeFileSync(
    join(demoSkill, "SKILL.md"),
    `---\nname: demo\ndescription: demo skill for expansion tests\n---\n\n${SKILL_BODY}\n`,
  );
  for (const key of envKeys) savedEnv[key] = process.env[key];
  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.STEER_STATE_DIR = join(root, "state");
  process.env.HOME = join(root, "home");
  mkdirSync(join(root, "home"), { recursive: true });
  const stateDir = zuStateDir(agentDir);
  mkdirSync(stateDir, { recursive: true });
  writeFileSync(join(stateDir, ZU_SETTINGS_FILE), JSON.stringify({ disabledExtensions: ["title"] }));
  const provider = startProvider();
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: {
          baseUrl: `http://127.0.0.1:${provider.port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [
            {
              id: "subs-test",
              name: "subs-test",
              reasoning: false,
              input: ["text"],
              contextWindow: 128000,
              maxTokens: 1024,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          ],
        },
      },
    }),
  );
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ defaultProvider: "subs", defaultModel: "subs-test" }));
  return { agentDir, cwd, demoSkill, close: provider.close };
}

// ── 线上的形状 ──

interface WireMessage {
  role?: string;
  /** 纯文本消息是字符串；带图片时是内容块的数组 */
  content?: string | Array<{ type?: string; text?: string }>;
}

interface WirePaper {
  id?: string;
  type?: string;
  command?: string;
  success?: boolean;
  data?: Record<string, unknown>;
  message?: WireMessage;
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

function textOf(message: WireMessage): string {
  if (typeof message.content === "string") return message.content;
  return (message.content ?? []).map((block) => block.text ?? "").join("");
}

/** 已落盘的用户消息文本（message_end 事件面），按到达顺序 */
function userTexts(emitted: string[]): string[] {
  return papers(emitted)
    .filter((paper) => paper.type === "message_end" && paper.message?.role === "user")
    .map((paper) => textOf(paper.message!));
}

let rpcSeq = 0;

/** 发一条命令并等它的应答（handleLetter 异步 dispatch，应答按 id 配对）。 */
async function rpc(runtime: PiSessionRuntime, emitted: string[], payload: Record<string, unknown>): Promise<WirePaper> {
  const id = `rpc-${++rpcSeq}`;
  runtime.handleLetter(JSON.stringify({ id, ...payload }));
  await waitFor(
    () => papers(emitted).some((paper) => paper.type === "response" && paper.id === id),
    `response for ${String(payload.type)}`,
  );
  return papers(emitted).find((paper) => paper.type === "response" && paper.id === id)!;
}

/** 发一条消息、等本轮收口，回它落盘后的用户消息文本 */
async function promptAndSettle(runtime: PiSessionRuntime, emitted: string[], message: string): Promise<string> {
  runtime.handleLetter(JSON.stringify({ id: `prompt-${++rpcSeq}`, type: "prompt", message }));
  await waitFor(() => papers(emitted).some((paper) => paper.type === "agent_settled"), "本轮收口");
  const texts = userTexts(emitted);
  expect(texts).toHaveLength(1);
  return texts[0]!;
}

describe("真 SDK：skill 命令的展开形（pi-app 反解的依据）", () => {
  test("带参数：落盘文本逐字还原成 name / location / body / args，事件与快照同文", async () => {
    const fx = fixture();
    try {
      const emitted: string[] = [];
      const runtime = await PiSessionRuntime.attach({
        id: "skill-expansion",
        cwd: fx.cwd,
        agentDir: fx.agentDir,
        out: (line) => emitted.push(line),
        log: () => {},
        trusted: true,
        additionalSkillPaths: [fx.demoSkill],
      });
      const command = "/skill:demo 评审时重点看并发";
      const text = await promptAndSettle(runtime, emitted, command);
      // 确实展开了（不是把命令透传）——否则下面这条断言什么都没钉
      expect(text).not.toBe(command);
      expect(text).toContain(SKILL_BODY);
      expect(parseSkillInvocation(text)).toEqual({
        name: "demo",
        location: join(fx.demoSkill, "SKILL.md"),
        args: "评审时重点看并发",
        body: SKILL_BODY,
      });
      // 快照路同文：get_entries 回放的是同一段文本，旧会话重载得到同样的还原
      const snapshot = await rpc(runtime, emitted, { type: "get_entries" });
      const entries = snapshot.data!.entries as Array<{ type?: string; message?: WireMessage }>;
      const users = entries.filter((entry) => entry.type === "message" && entry.message?.role === "user");
      expect(users).toHaveLength(1);
      expect(textOf(users[0]!.message!)).toBe(text);
      runtime.dispose();
    } finally {
      fx.close();
    }
  }, 30_000);

  test("裸命令：args 是空串，同样还原", async () => {
    const fx = fixture();
    try {
      const emitted: string[] = [];
      const runtime = await PiSessionRuntime.attach({
        id: "skill-expansion-bare",
        cwd: fx.cwd,
        agentDir: fx.agentDir,
        out: (line) => emitted.push(line),
        log: () => {},
        trusted: true,
        additionalSkillPaths: [fx.demoSkill],
      });
      const text = await promptAndSettle(runtime, emitted, "/skill:demo");
      expect(parseSkillInvocation(text)).toEqual({
        name: "demo",
        location: join(fx.demoSkill, "SKILL.md"),
        args: "",
        body: SKILL_BODY,
      });
      runtime.dispose();
    } finally {
      fx.close();
    }
  }, 30_000);

  test("未知技能：SDK 原样透传，反解得 null（按普通消息显示）", async () => {
    const fx = fixture();
    try {
      const emitted: string[] = [];
      const runtime = await PiSessionRuntime.attach({
        id: "skill-expansion-unknown",
        cwd: fx.cwd,
        agentDir: fx.agentDir,
        out: (line) => emitted.push(line),
        log: () => {},
        trusted: true,
        additionalSkillPaths: [fx.demoSkill],
      });
      const text = await promptAndSettle(runtime, emitted, "/skill:nope 不是技能");
      expect(text).toBe("/skill:nope 不是技能");
      expect(parseSkillInvocation(text)).toBeNull();
      runtime.dispose();
    } finally {
      fx.close();
    }
  }, 30_000);

  test("命令清单广告 skill:<name>（source skill）：与展开读同一份技能目录", async () => {
    const fx = fixture();
    try {
      const emitted: string[] = [];
      const runtime = await PiSessionRuntime.attach({
        id: "skill-expansion-commands",
        cwd: fx.cwd,
        agentDir: fx.agentDir,
        out: (line) => emitted.push(line),
        log: () => {},
        trusted: true,
        additionalSkillPaths: [fx.demoSkill],
      });
      const listed = await rpc(runtime, emitted, { type: "get_commands" });
      const commands = listed.data!.commands as Array<{ name?: string; source?: string }>;
      // 乐观行据这条广告判断「已知技能」：广告得到的名字，展开必然找得到
      expect(commands.some((entry) => entry.name === "skill:demo" && entry.source === "skill")).toBe(true);
      expect(commands.some((entry) => entry.name === "skill:nope")).toBe(false);
      runtime.dispose();
    } finally {
      fx.close();
    }
  }, 30_000);
});
