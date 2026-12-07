/**
 * 批注模型边界投影的端到端回归：本机假 provider 驱动真实主会话
 * （PiSessionRuntime.attach 全装配，常开守卫随会话装载），断言三件事——
 * 出站请求里 userselect 尾块换成 <conversation_quote> 材料块＋批注语义
 * 说明；持久化转录原样保留尾块（UI 历史解析吃它）；无批注的纯引用只换
 * 框架不加说明。不碰网络、不碰真实 ~/.pi / ~/.steer。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { appendUserSelectTail } from "@steer/pi-contracts";
import { PiSessionRuntime } from "./runtime";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 10_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

interface FakeProvider {
  port: number;
  close: () => void;
  requests: Array<{ messages: Array<{ role?: string; content?: unknown }> }>;
}

/** 恒回文本的假 provider：只记录请求，够投影断言用。 */
function startTextProvider(): FakeProvider {
  const requests: Array<{ messages: Array<{ role?: string; content?: unknown }> }> = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const body = (await request.json()) as { messages?: Array<{ role?: string; content?: unknown }> };
      requests.push({ messages: body.messages ?? [] });
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-quote", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta: { role: "assistant", content: "ok" }, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true), requests };
}

function writeModels(agentDir: string, port: number): void {
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        subs: {
          baseUrl: `http://127.0.0.1:${port}/v1`,
          api: "openai-completions",
          apiKey: "test-key",
          models: [
            {
              id: "subs-test",
              name: "Subs Test",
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
}

/** 请求里最后一条 user 消息的文本；没有 user 消息给空串。 */
function lastUserText(request: { messages: Array<{ role?: string; content?: unknown }> }): string {
  const user = request.messages.filter((message) => message.role === "user").pop();
  return user ? textOf(user.content) : "";
}

/** 出站消息的文本（openai-completions 的 content 可能是串或分段数组）。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
      .join("");
  }
  return "";
}

const WIRE = appendUserSelectTail("我在哪里能看到计划？", [
  { text: "#3 实施", comment: "我在哪里能看到 #3 的实施计划？" },
]);

describe("批注投影：真实主会话", () => {
  test("出站请求是材料块＋语义说明；持久化原样保留尾块", async () => {
    const root = tempDir("zu-quote-proj-");
    const provider = startTextProvider();
    const previousStateDir = process.env.STEER_STATE_DIR;
    process.env.STEER_STATE_DIR = join(root, "state");
    let runtime: PiSessionRuntime | null = null;
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      writeModels(agentDir, provider.port);

      runtime = await PiSessionRuntime.attach({
        id: "quote-proj-1",
        cwd,
        agentDir,
        out: () => {},
        log: () => {},
        trusted: true,
      });
      const session = (runtime as unknown as { session: AgentSession }).session;
      // 显式钉到假 provider：宿主环境可能带 PI_MODEL/PI_PROVIDER 或真实凭据，
      // 默认模型解析不可依赖（与 abort 分类集成测试显式传 model 同一纪律）。
      const model = session.modelRuntime?.getModel("subs", "subs-test");
      expect(model).toBeDefined();
      await session.setModel(model!);

      runtime.handleLetter(JSON.stringify({ id: "1", type: "prompt", message: WIRE }));
      // 标题 sidecar 也走同一假 provider（只吃可见正文）：按投影标记定位本轮请求。
      await waitFor(
        () => session.isIdle && provider.requests.some((request) => lastUserText(request).includes("<conversation_quote>")),
        "本轮投影请求与落定",
      );

      // 出站：本轮最后一条 user 消息已投影——材料块＋批注说明，裸尾块不在。
      const text = lastUserText(provider.requests.find((request) => lastUserText(request).includes("<conversation_quote>"))!);
      expect(text.startsWith("我在哪里能看到计划？")).toBe(true);
      expect(text).toContain("<conversation_quote>");
      expect(text).toContain('"comment":"我在哪里能看到 #3 的实施计划？"');
      expect(text).toContain("treat the comment as the user's question or instruction about that passage");
      expect(text).not.toContain("# userselect:");

      // 持久化：转录文件里的 user 消息原样带尾块（UI 历史解析吃它）。
      const entries = readFileSync(session.sessionFile!, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; content?: unknown } });
      const persisted = entries.filter((entry) => entry.type === "message" && entry.message?.role === "user").pop()!;
      expect(textOf(persisted.message!.content)).toBe(WIRE);
    } finally {
      runtime?.dispose();
      provider.close();
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
    }
  }, 30_000);

  test("纯引用（无批注）：出站只换框架，不加语义说明", async () => {
    const root = tempDir("zu-quote-proj-plain-");
    const provider = startTextProvider();
    const previousStateDir = process.env.STEER_STATE_DIR;
    process.env.STEER_STATE_DIR = join(root, "state");
    let runtime: PiSessionRuntime | null = null;
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      mkdirSync(cwd, { recursive: true });
      writeModels(agentDir, provider.port);

      runtime = await PiSessionRuntime.attach({
        id: "quote-proj-plain-1",
        cwd,
        agentDir,
        out: () => {},
        log: () => {},
        trusted: true,
      });
      const session = (runtime as unknown as { session: AgentSession }).session;
      const model = session.modelRuntime?.getModel("subs", "subs-test");
      expect(model).toBeDefined();
      await session.setModel(model!);
      const wire = appendUserSelectTail("这段怎么理解？", [{ text: "被引用的原文" }]);

      runtime.handleLetter(JSON.stringify({ id: "1", type: "prompt", message: wire }));
      await waitFor(
        () => session.isIdle && provider.requests.some((request) => lastUserText(request).includes("<conversation_quote>")),
        "本轮投影请求与落定",
      );

      const text = lastUserText(provider.requests.find((request) => lastUserText(request).includes("<conversation_quote>"))!);
      expect(text).toContain("<conversation_quote>");
      expect(text).not.toContain("treat the comment");
      expect(text).not.toContain("# userselect:");
    } finally {
      runtime?.dispose();
      provider.close();
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
    }
  }, 30_000);
});