/**
 * dispose 与 interrupt 的分界回归（关闭待答页签卡 ~10s 的事故形状）：
 *
 * ask 的 execute 故意忽略 abort（见 extensions/ask.ts 头注释），所以
 * gracefulDispose 里的 abort 永远等不到 idle——除非先把待答提问以「已取消」
 * 结算（AnswerRegistry.cancelAll）。本文件用本机假 provider 驱动真实
 * AgentSession（同 runtime-abort-classification.test.ts 的模式，不碰网络、
 * 不碰真实 ~/.pi）钉两条规则：
 *
 * - dispose：有活等待的提问时，gracefulDispose 远小于宽限地落定，取消收据落盘；
 * - interrupt：单纯 session.abort()（`_zu/abort`/abortHandler 的语义）不结算
 *   提问——turn 挂着，答案到达时照常活投递，原语义不变。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  type AgentSession,
  type CustomEntry,
} from "@earendil-works/pi-coding-agent";
import {
  ASK_ANNOUNCE_TYPE,
  ASK_ANSWER_TYPE,
  AnswerRegistry,
  DISPOSED_RESPONSE,
  INTERACTIVE_TOOLS,
} from "./interactions";
import { askExtension, type AskExtensionHost } from "./extensions/ask";
import { PiSessionRuntime, lateAnswerInjector } from "./runtime";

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
}

/** 首轮回 ask_user_question 工具调用，其余轮回落文本。每台服务器独立计次。 */
function startAskProvider(): FakeProvider {
  const args = JSON.stringify({
    questions: [
      {
        question: "Which database?",
        header: "DB",
        multiSelect: false,
        options: [{ label: "SQLite", description: "Zero ops" }],
      },
    ],
  });
  let prompted = false;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      const first = !prompted;
      prompted = true;
      const delta = first
        ? {
            role: "assistant",
            tool_calls: [
              { index: 0, id: "call_ask", type: "function", function: { name: "ask_user_question", arguments: args } },
            ],
          }
        : { role: "assistant", content: "done" };
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-ask-dispose", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true) };
}

function customEntries(manager: SessionManager, customType: string): CustomEntry[] {
  return manager
    .getBranch()
    .filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === customType);
}

function receiptsOf(manager: SessionManager): Array<{ toolCallId: string; response: unknown }> {
  return customEntries(manager, ASK_ANSWER_TYPE).map((entry) => entry.data as { toolCallId: string; response: unknown });
}

interface AskHarness {
  provider: FakeProvider;
  manager: SessionManager;
  session: AgentSession;
  answers: AnswerRegistry;
  runtime: PiSessionRuntime;
}

/**
 * 起一个真实会话并 prompt 到 ask 挂起（公告落盘即工具在等答案）。装配照
 * runtime.ts 的生产形状（信箱 + 桥）；条目走直写（无推送，只适合测试）。
 */
async function startHangingAsk(id: string): Promise<AskHarness> {
  const root = tempDir(`zu-ask-dispose-${id}`);
  const provider = startAskProvider();
  const agentDir = join(root, "agent");
  const cwd = join(root, "project");
  const sessionsDir = join(root, "sessions");
  mkdirSync(cwd, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  mkdirSync(agentDir, { recursive: true });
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

  const bridge: AskExtensionHost = { current: null };
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    resourceLoaderOptions: {
      noExtensions: true,
      extensionFactories: [{ name: "zu:ask", factory: askExtension(bridge)({}) }],
    },
  });
  const model = services.modelRuntime.getModel("subs", "subs-test");
  expect(model).toBeDefined();
  const manager = SessionManager.create(cwd, sessionsDir, { id });
  const created = await createAgentSessionFromServices({
    services,
    sessionManager: manager,
    model: model!,
    thinkingLevel: "off",
  });
  const answers = new AnswerRegistry(manager, INTERACTIVE_TOOLS, {
    inject: lateAnswerInjector(created.session),
    log: () => {},
  });
  bridge.current = {
    ask: (request) =>
      new Promise((resolve) => {
        answers.announce(request.toolCallId, { questions: request.questions }, resolve);
      }),
  };
  const runtime = PiSessionRuntime.fromSession(
    created.session,
    { id, cwd, out: () => {}, log: () => {}, agentDir, trusted: true },
    services,
    answers,
  );

  void created.session.prompt("which database?").catch(() => {});
  await waitFor(
    () =>
      customEntries(manager, ASK_ANNOUNCE_TYPE).some(
        (entry) => (entry.data as { toolCallId?: string }).toolCallId === "call_ask",
      ),
    "ask announced",
  );
  expect(created.session.isIdle).toBe(false);

  return { provider, manager, session: created.session, answers, runtime };
}

describe("dispose 与 interrupt 的分界（真实 loop）", () => {
  test("有活等待的提问时 gracefulDispose 远小于宽限地落定并写取消收据", async () => {
    const previousStateDir = process.env.STEER_STATE_DIR;
    const h = await startHangingAsk("dispose");
    try {
      // 修复后毫秒级落定；无修复时 ask 的 execute 永不返回，这里等满 graceMs。
      const started = Date.now();
      await h.runtime.gracefulDispose(3000);
      const elapsed = Date.now() - started;
      expect(elapsed).toBeLessThan(1500);
      expect(h.session.isIdle).toBe(true);

      // 收据落盘：该会话的待答提问以「已取消」退休，重开不会重新种卡。
      expect(receiptsOf(h.manager)).toEqual([{ toolCallId: "call_ask", response: DISPOSED_RESPONSE }]);
      // 公告条目保留：历史不改写。
      expect(customEntries(h.manager, ASK_ANNOUNCE_TYPE)).toHaveLength(1);
    } finally {
      h.provider.close();
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
    }
  }, 30_000);

  test("单纯 abort 不结算提问：turn 挂着，答案到达时照常活投递", async () => {
    const previousStateDir = process.env.STEER_STATE_DIR;
    const h = await startHangingAsk("abort");
    try {
      // `_zu/abort`/abortHandler 的语义：裸 abort 不碰信箱。
      const aborting = h.session.abort();
      const raced = await Promise.race([
        aborting.then(() => "settled" as const),
        new Promise((resolve) => setTimeout(() => resolve("pending" as const), 400)),
      ]);
      // abort 等不到 idle：提问仍待答，无任何收据。
      expect(raced).toBe("pending");
      expect(receiptsOf(h.manager)).toEqual([]);

      // 之后的答案照常活投递：写收据、唤醒工具，turn 落定，abort 随之返回。
      await h.answers.answer("call_ask", { action: "accept", answers: [{ kind: "option", labels: ["SQLite"] }] });
      await aborting;
      expect(h.session.isIdle).toBe(true);
      expect(receiptsOf(h.manager)).toEqual([
        { toolCallId: "call_ask", response: { action: "accept", answers: [{ kind: "option", labels: ["SQLite"] }] } },
      ]);
      // 转录里答案 envelope 落地（被中断一轮的提问仍拿到答案——原语义）。
      const texts = h.manager
        .getBranch()
        .filter((entry) => entry.type === "message")
        .map((entry) => entry.message as { role?: string; content?: Array<{ type?: string; text?: string }> })
        .filter((message) => message.role === "toolResult")
        .map((message) =>
          (message.content ?? [])
            .filter((block) => block.type === "text")
            .map((block) => block.text ?? "")
            .join("\n"),
        );
      expect(texts.some((text) => text.includes("Which database?: SQLite"))).toBe(true);
    } finally {
      h.provider.close();
      h.runtime.dispose();
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
    }
  }, 30_000);
});
