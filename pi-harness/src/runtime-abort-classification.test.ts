/**
 * Abort 分类守卫回归：setup 窗口（工具批结束 → 下一请求 auth/credential 解析）
 * 落到的 abort 必须以 aborted 收口，而不是红色 error。
 *
 * 事故形状：gracefulDispose 的 abort 打断在跑工具后，loop 进入下一请求的
 * lazyStream setup；signal 已 aborted，setup 以原生 abort reason（Bun
 * DOMException "The operation was aborted."）拒绝，pi-ai lazy.js 无条件落成
 * stopReason:"error"（空 content、零 usage、durationMs≈0）。守卫在公开
 * message_end 边界把同一规则补上（内层 provider 流本就有）。
 *
 * 单元段钉规则矩阵；集成段用本机假 provider 驱动真实 AgentSession 复现事故
 * ——不碰网络、不碰真实 ~/.pi。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAgentSessionFromServices,
  createAgentSessionServices,
  SessionManager,
  type AgentSession,
  type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { abortClassificationExtension } from "./extensions/abort-classification";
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

// ── 单元：规则矩阵 ──────────────────────────────────────────────────

/** 规则矩阵所需的最小消息形状（SDK 的 AgentMessage 未公开再导出，结构收窄）。 */
interface TestMessage {
  role: string;
  content: unknown[];
  stopReason?: string;
  errorMessage?: string;
  [key: string]: unknown;
}

type MessageEndHandler = (event: { type: "message_end"; message: TestMessage }) =>
  | { message?: TestMessage }
  | undefined
  | void;

function captureHandler(sessionOf: () => AgentSession | null | undefined): MessageEndHandler {
  let handler: MessageEndHandler | undefined;
  const pi = {
    on: (event: string, fn: MessageEndHandler) => {
      if (event === "message_end") handler = fn;
      return () => {};
    },
  } as unknown as ExtensionAPI;
  abortClassificationExtension(sessionOf)(pi);
  if (!handler) throw new Error("message_end handler not registered");
  return handler;
}

function assistantError(errorMessage: string): TestMessage {
  return {
    role: "assistant",
    content: [],
    api: "openai-completions",
    provider: "subs",
    model: "subs-test",
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    stopReason: "error",
    errorMessage,
    timestamp: Date.now(),
  };
}

function sessionWithSignal(signal: AbortSignal | undefined): AgentSession {
  return { agent: { signal } } as unknown as AgentSession;
}

describe("abort 分类守卫：规则矩阵", () => {
  test("signal 已 aborted：error 收口改判 aborted（错误文案任意）", () => {
    const controller = new AbortController();
    controller.abort();
    const handler = captureHandler(() => sessionWithSignal(controller.signal));
    const result = handler({ type: "message_end", message: assistantError("Connection error.") });
    expect(result?.message?.stopReason).toBe("aborted");
  });

  test("signal 未 aborted：真实 provider 错误原样保留", () => {
    const handler = captureHandler(() => sessionWithSignal(new AbortController().signal));
    const result = handler({ type: "message_end", message: assistantError("Connection error.") });
    expect(result).toBeUndefined();
  });

  test("signal 不可得：已知客户端 abort 措辞兜底改判", () => {
    const handler = captureHandler(() => null);
    for (const text of ["The operation was aborted.", "Request aborted", "Request was aborted"]) {
      const result = handler({ type: "message_end", message: assistantError(text) });
      expect(result?.message?.stopReason).toBe("aborted");
    }
  });

  test("非 assistant 消息与非 error 收口不碰", () => {
    const controller = new AbortController();
    controller.abort();
    const handler = captureHandler(() => sessionWithSignal(controller.signal));
    const toolResult: TestMessage = { role: "toolResult", content: [], stopReason: "error" };
    expect(handler({ type: "message_end", message: toolResult })).toBeUndefined();
    const stopped: TestMessage = { ...assistantError("x"), stopReason: "stop" };
    expect(handler({ type: "message_end", message: stopped })).toBeUndefined();
  });
});

// ── 集成：真实 loop 复现事故窗口 ────────────────────────────────────
//
// 受控工具 probe：execute 挂在 signal 上（abort 即拒），不依赖真实 bash/sleep
// 的环境行为。窗口复现与工具种类无关：工具在跑时 abort → 工具批结束 → loop
// 进入下一请求 setup → signal 已 aborted，setup 以原生 abort reason 拒绝。

interface FakeProvider {
  port: number;
  close: () => void;
  requests: unknown[];
}

/** 首轮回落 probe 工具调用，其余轮回落文本。 */
function startProbeProvider(): FakeProvider {
  const requests: unknown[] = [];
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      if (!url.pathname.endsWith("/chat/completions")) return new Response("not found", { status: 404 });
      requests.push(await request.json());
      const chunk = (payload: unknown): string => `data: ${JSON.stringify(payload)}\n\n`;
      const base = { id: "chatcmpl-abort", object: "chat.completion.chunk", created: 0, model: "subs-test" };
      const first = requests.length === 1;
      const delta = first
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "call_probe",
                type: "function",
                function: { name: "probe", arguments: "{}" },
              },
            ],
          }
        : { role: "assistant", content: "done" };
      const bodyText =
        chunk({ ...base, choices: [{ index: 0, delta, finish_reason: null }] }) +
        chunk({ ...base, choices: [{ index: 0, delta: {}, finish_reason: first ? "tool_calls" : "stop" }] }) +
        "data: [DONE]\n\n";
      return new Response(bodyText, {
        headers: { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" },
      });
    },
  });
  return { port: server.port ?? 0, close: () => server.stop(true), requests };
}

/** 受控工具：起跑置位旗标，abort 即拒（与 bash 的 signal 语义同款）。 */
function probeExtension(gate: { started: boolean }) {
  return (pi: ExtensionAPI): void => {
    pi.registerTool({
      name: "probe",
      label: "Probe",
      description: "Controlled long-running probe for abort-window tests.",
      parameters: Type.Object({}),
      execute: async (_toolCallId, _params, signal) => {
        gate.started = true;
        await new Promise<void>((_resolve, reject) => {
          if (signal?.aborted) {
            reject(new Error("aborted"));
            return;
          }
          signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
        });
        return { content: [{ type: "text" as const, text: "probe done" }], details: {} };
      },
    });
  };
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

describe("abort 分类守卫：真实 loop", () => {
  test("gracefulDispose 打断在跑工具：下一请求 setup 窗口的 abort 以 aborted 落盘", async () => {
    const root = tempDir("zu-abort-class-");
    const provider = startProbeProvider();
    const previousStateDir = process.env.STEER_STATE_DIR;
    process.env.STEER_STATE_DIR = join(root, "state");
    try {
      const agentDir = join(root, "agent");
      const cwd = join(root, "project");
      const sessionsDir = join(root, "sessions");
      mkdirSync(cwd, { recursive: true });
      mkdirSync(sessionsDir, { recursive: true });
      writeModels(agentDir, provider.port);

      const ref: { session: AgentSession | null } = { session: null };
      const gate = { started: false };
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        resourceLoaderOptions: {
          noExtensions: true,
          extensionFactories: [abortClassificationExtension(() => ref.session), probeExtension(gate)],
        },
      });
      const model = services.modelRuntime.getModel("subs", "subs-test");
      expect(model).toBeDefined();
      const manager = SessionManager.create(cwd, sessionsDir, { id: "abort-class" });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager: manager,
        model: model!,
        thinkingLevel: "off",
      });
      const session = created.session;
      ref.session = session;
      expect(session.getToolDefinition("probe")).toBeDefined();

      const emitted: string[] = [];
      const runtime = PiSessionRuntime.fromSession(
        session,
        { id: "abort-class", cwd, out: (line) => emitted.push(line), log: () => {}, agentDir, trusted: true },
        services,
      );

      void session.prompt("run the probe").catch(() => {});
      await waitFor(() => gate.started, "probe 起跑");

      await runtime.gracefulDispose(2000);
      expect(session.isIdle).toBe(true);

      // 事故窗口证据：第二轮请求死在 setup（auth 解析），没有第二次 HTTP。
      expect(provider.requests).toHaveLength(1);

      // 线上事件：最后一条 assistant message_end 是 aborted，且全程无 error 收口。
      const assistantEnds = emitted
        .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string; errorMessage?: string } })
        .filter((event) => event.type === "message_end" && event.message?.role === "assistant");
      expect(assistantEnds.length).toBeGreaterThan(0);
      expect(assistantEnds[assistantEnds.length - 1]!.message!.stopReason).toBe("aborted");
      expect(assistantEnds.some((event) => event.message!.stopReason === "error")).toBe(false);

      // 转录落盘同形：最后一条 assistant 条目 aborted（页面重放/续聊读到的事实）。
      const entries = readFileSync(manager.getSessionFile()!, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as { type?: string; message?: { role?: string; stopReason?: string } });
      const transcriptAssistants = entries.filter((entry) => entry.type === "message" && entry.message?.role === "assistant");
      expect(transcriptAssistants.length).toBeGreaterThan(0);
      expect(transcriptAssistants[transcriptAssistants.length - 1]!.message!.stopReason).toBe("aborted");
    } finally {
      provider.close();
      if (previousStateDir === undefined) delete process.env.STEER_STATE_DIR;
      else process.env.STEER_STATE_DIR = previousStateDir;
    }
  }, 30_000);
});