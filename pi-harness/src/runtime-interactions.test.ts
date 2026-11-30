/**
 * runtime 级的交互家族接线：`_zu/ask/*` 命令、prompt 取代待答、迟答案注入、
 * 重启修复，以及项目信任在装配期发出的 confirm。
 *
 * 前半段用假 session + 内存 SessionManager（照 runtime.test.ts 的模式）；
 * 重启与信任两条走真实 attach（临时 agent 目录与 cwd，不碰真实 ~/.pi）。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ProjectTrustStore,
  SessionManager,
  type AgentSession,
} from "@earendil-works/pi-coding-agent";
import { INTERACTIVE_TOOLS, AnswerRegistry, repairDanglingInteractiveCalls } from "./interactions";
import { PiSessionRuntime, lateAnswerInjector } from "./runtime";
import { deliverAttachUIResponse } from "./ui-channel";

type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

const settle = async (): Promise<void> => {
  for (let i = 0; i < 6; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

/** 最小假 session：订阅、空闲、释放；需要时记录自定义消息。 */
class FakeSession {
  messages: unknown[] = [];
  readonly customMessages: Array<{ message: Record<string, unknown>; options?: Record<string, unknown> }> = [];

  subscribe(): () => void {
    return () => {};
  }

  dispose(): void {}

  get isIdle(): boolean {
    return true;
  }

  async sendCustomMessage(message: Record<string, unknown>, options?: Record<string, unknown>): Promise<void> {
    this.customMessages.push({ message, options });
  }
}

/** prompt() 挂起，由测试显式受理/放行。 */
class FakePromptSession extends FakeSession {
  lastOptions: { preflightResult?: (d: "started" | "handled" | "queued") => void } | null = null;
  private resolvers: Array<() => void> = [];

  prompt(
    _text: string,
    options: { preflightResult?: (d: "started" | "handled" | "queued") => void },
  ): Promise<void> {
    this.lastOptions = options;
    return new Promise<void>((resolve) => {
      this.resolvers.push(resolve);
    });
  }

  accept(disposition: "started" | "handled" | "queued" = "started"): void {
    this.lastOptions?.preflightResult?.(disposition);
  }

  settlePrompt(): void {
    this.resolvers.shift()?.();
  }
}

function optionsOf(id: string, out: string[] = [], log: string[] = []) {
  return { id, cwd: "/tmp", out: (line: string) => out.push(line), log: (line: string) => log.push(line) };
}

function appendAssistantCall(manager: SessionManager, id: string): void {
  manager.appendMessage({
    role: "assistant",
    content: [{ type: "toolCall", id, name: "ask_user_question", arguments: { questions: [] } }],
    timestamp: Date.now(),
  } as unknown as AppendableMessage);
}

function makeRegistry(
  manager: SessionManager,
  inject: (text: string, meta: { toolCallId: string; response: unknown }) => Promise<void> = async () => {},
): AnswerRegistry {
  return new AnswerRegistry(manager, INTERACTIVE_TOOLS, { inject, log: () => {} });
}

function replyOf(line: string | undefined): Record<string, unknown> {
  if (!line) throw new Error("no reply line");
  return JSON.parse(line) as Record<string, unknown>;
}

describe("_zu/ask 命令", () => {
  test("pending 拉取待答；answer 唤醒活等待者并写收据", async () => {
    const manager = SessionManager.inMemory();
    const registry = makeRegistry(manager);
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(new FakeSession() as unknown as AgentSession, optionsOf("ask-1", emitted), undefined, registry);

    runtime.handleLetter('{"id":"1","type":"_zu/ask/pending"}');
    await settle();
    expect(replyOf(emitted[0])).toEqual({
      id: "1",
      type: "response",
      command: "_zu/ask/pending",
      success: true,
      data: { asks: [] },
    });

    // 停车形状：assistant 带调用、announce 落盘、本轮以 ack 收尾。
    appendAssistantCall(manager, "tc1");
    const resolved: unknown[] = [];
    registry.announce("tc1", { questions: [{ question: "which?" }] }, (response) => resolved.push(response));
    repairDanglingInteractiveCalls(manager, INTERACTIVE_TOOLS);
    runtime.handleLetter('{"id":"2","type":"_zu/ask/pending"}');
    await settle();
    const pending = replyOf(emitted[1]).data as { asks: Array<{ toolCallId: string }> };
    expect(pending.asks.map((ask) => ask.toolCallId)).toEqual(["tc1"]);

    runtime.handleLetter(
      '{"id":"3","type":"_zu/ask/answer","toolCallId":"tc1","response":{"action":"accept","answers":[{"kind":"custom","text":"sqlite"}]}}',
    );
    await settle();
    expect(replyOf(emitted[2])).toEqual({
      id: "3",
      type: "response",
      command: "_zu/ask/answer",
      success: true,
      data: { delivered: "live" },
    });
    expect(resolved).toEqual([{ action: "accept", answers: [{ kind: "custom", text: "sqlite" }] }]);
    // 收据让提问退休：再拉一次是空表。
    runtime.handleLetter('{"id":"4","type":"_zu/ask/pending"}');
    await settle();
    expect((replyOf(emitted[3]).data as { asks: unknown[] }).asks).toEqual([]);
    runtime.dispose();
  });

  test("未知提问回 none；缺 toolCallId 与未知 _zu 命令回失败", async () => {
    const manager = SessionManager.inMemory();
    const emitted: string[] = [];
    const throwing = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("ask-3", emitted),
      undefined,
      makeRegistry(manager),
    );
    throwing.handleLetter('{"id":"1","type":"_zu/ask/answer","toolCallId":"absent","response":{}}');
    await settle();
    expect((replyOf(emitted[0]).data as Record<string, unknown>).delivered).toBe("none");

    throwing.handleLetter('{"id":"2","type":"_zu/ask/answer","response":{}}');
    await settle();
    expect(replyOf(emitted[1])).toMatchObject({ command: "_zu/ask/answer", success: false });
    expect(String(replyOf(emitted[1]).error)).toContain("toolCallId");

    throwing.handleLetter('{"id":"3","type":"_zu/ask/nope"}');
    await settle();
    expect(replyOf(emitted[2])).toMatchObject({ command: "_zu/ask/nope", success: false });
    throwing.dispose();
  });

  test("没有信箱时两条命令都回失败（fromSession 的正常形状）", async () => {
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      new FakeSession() as unknown as AgentSession,
      optionsOf("ask-4", emitted),
    );
    runtime.handleLetter('{"id":"1","type":"_zu/ask/pending"}');
    runtime.handleLetter('{"id":"2","type":"_zu/ask/answer","toolCallId":"tc","response":{}}');
    await settle();
    expect(replyOf(emitted[0])).toMatchObject({ success: false, error: "ask mailbox unavailable" });
    expect(replyOf(emitted[1])).toMatchObject({ success: false, error: "ask mailbox unavailable" });
    runtime.dispose();
  });
});

describe("prompt 取代待答", () => {
  test("受理自己的消息之前 supersedeAll：等待者拿哨兵、卡片退休、工具回 ack", async () => {
    const manager = SessionManager.inMemory();
    const registry = makeRegistry(manager);
    const session = new FakePromptSession();
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, optionsOf("ask-5", emitted), undefined, registry);
    const resolved: unknown[] = [];
    registry.announce("tc1", { questions: [] }, (response) => resolved.push(response));

    runtime.handleLetter('{"id":"1","type":"prompt","message":"改主意了"}');
    await settle();
    expect(resolved).toEqual([{ action: "supersede" }]);
    // 受理之前不应答（与 prompt 的应答时机一致）。
    expect(emitted).toEqual([]);
    // 收据已写：这个提问不会再种成卡片。
    runtime.handleLetter('{"id":"2","type":"_zu/ask/pending"}');
    await settle();
    expect((replyOf(emitted[0]).data as { asks: unknown[] }).asks).toEqual([]);

    session.accept("started");
    await settle();
    expect(replyOf(emitted[1])).toMatchObject({ id: "1", command: "prompt", success: true });
    session.settlePrompt();
    await settle();
    runtime.dispose();
  });
});

describe("迟答案注入", () => {
  test("_zu/ask/answer 对重启后的提问注入一条 zu.tool-response 并唤醒模型", async () => {
    const manager = SessionManager.inMemory();
    manager.appendMessage({
      role: "user",
      content: [{ type: "text", text: "which database?" }],
      timestamp: Date.now(),
    } as unknown as AppendableMessage);
    appendAssistantCall(manager, "tc-late");
    manager.appendCustomEntry("zu.ask", { toolCallId: "tc-late", args: { questions: [{ question: "which?" }] } });
    // 进程死掉留下的停车形状。
    expect(repairDanglingInteractiveCalls(manager, INTERACTIVE_TOOLS)).toBe(1);

    const session = new FakeSession();
    const registry = makeRegistry(manager, lateAnswerInjector(session as unknown as AgentSession));
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(session as unknown as AgentSession, optionsOf("ask-6", emitted), undefined, registry);

    runtime.handleLetter(
      '{"id":"1","type":"_zu/ask/answer","toolCallId":"tc-late","response":{"action":"accept","answers":[{"kind":"option","labels":["sqlite"]}]}}',
    );
    await settle();
    expect(replyOf(emitted[0])).toEqual({
      id: "1",
      type: "response",
      command: "_zu/ask/answer",
      success: true,
      data: { delivered: "late" },
    });
    expect(session.customMessages).toHaveLength(1);
    const { message, options } = session.customMessages[0]!;
    expect(message.customType).toBe("zu.tool-response");
    expect(message.display).toBe(true);
    const content = message.content as Array<{ type: string; text: string }>;
    expect(content[0]!.text).toContain("User has answered your questions:");
    expect(content[0]!.text).toContain("- which?: sqlite");
    expect(message.details).toEqual({
      toolCallId: "tc-late",
      response: { action: "accept", answers: [{ kind: "option", labels: ["sqlite"] }] },
    });
    // triggerTurn: 迟答案要唤醒模型去处理它。
    expect(options).toEqual({ triggerTurn: true });

    // 重复投递命中收据，不二次注入。
    runtime.handleLetter(
      '{"id":"2","type":"_zu/ask/answer","toolCallId":"tc-late","response":{"action":"accept","answers":[{"kind":"option","labels":["sqlite"]}]}}',
    );
    await settle();
    expect((replyOf(emitted[1]).data as Record<string, unknown>).delivered).toBe("late");
    expect(session.customMessages).toHaveLength(1);
    runtime.dispose();
  });
});

describe("重启修复走真实 attach", () => {
  test("附着时给悬空的 ask 调用补 ack，_zu/ask/pending 找回它", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-runtime-restart-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    const sessions = join(agentDir, "sessions");
    mkdirSync(cwd, { recursive: true });
    mkdirSync(sessions, { recursive: true });
    const prep = SessionManager.create(cwd, sessions, { id: "restart-1" });
    prep.appendMessage({
      role: "user",
      content: [{ type: "text", text: "which database?" }],
      timestamp: Date.now(),
    } as unknown as AppendableMessage);
    appendAssistantCall(prep, "tc-restart");
    prep.appendCustomEntry("zu.ask", { toolCallId: "tc-restart", args: { questions: [{ question: "which?" }] } });

    const emitted: string[] = [];
    const log: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "restart-1",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: (line) => log.push(line),
      trusted: true,
    });
    expect(log.some((line) => line.includes("repaired 1 dangling interactive call"))).toBe(true);
    runtime.handleLetter('{"id":"1","type":"_zu/ask/pending"}');
    await settle();
    const asks = (replyOf(emitted.find((line) => line.includes('"_zu/ask/pending"') && line.includes("response"))).data as {
      asks: Array<{ toolCallId: string; args: unknown }>;
    }).asks;
    expect(asks).toEqual([{ toolCallId: "tc-restart", args: { questions: [{ question: "which?" }] } }]);
    // 已登记进交互工具表：ask 扩展随会话装载了。
    expect(INTERACTIVE_TOOLS["ask_user_question"]?.name).toBe("ask_user_question");
    runtime.dispose();
  });
});

describe("ask 的公告与推送（真 SDK）", () => {
  test("公告条目经原生 entry_appended 到页面；回答唤醒工具并回 envelope 与收据", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-runtime-ask-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });

    const emitted: string[] = [];
    const runtime = await PiSessionRuntime.attach({
      id: "ask-live-1",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: () => {},
      trusted: true,
    });
    const session = (runtime as unknown as { session: AgentSession }).session;
    const tool = session.getToolDefinition("ask_user_question") as
      | { execute: (id: string, params: unknown) => Promise<Record<string, unknown>> }
      | undefined;
    expect(tool).toBeDefined();

    const questions = [
      {
        question: "Which database?",
        header: "DB",
        options: [{ label: "SQLite", description: "Zero ops" }],
      },
    ];
    // 直接驱动工具的 execute：不经过模型，但走完整的公告 → 等待 → 应答路径。
    const execution = tool!.execute("tc-live", { questions });
    await waitFor(
      () => emitted.some((line) => line.includes('"customType":"zu.ask"')),
      "announce entry_appended",
    );
    const announceLine = emitted.find((line) => line.includes('"customType":"zu.ask"'))!;
    const announce = JSON.parse(announceLine) as {
      type: string;
      entry: { customType: string; data: { toolCallId: string; args: { questions: unknown[] } } };
    };
    expect(announce.type).toBe("entry_appended");
    expect(announce.entry.customType).toBe("zu.ask");
    expect(announce.entry.data.toolCallId).toBe("tc-live");
    expect(announce.entry.data.args.questions).toHaveLength(1);

    runtime.handleLetter(
      '{"id":"1","type":"_zu/ask/answer","toolCallId":"tc-live","response":{"action":"accept","answers":[{"kind":"option","labels":["SQLite"]}]}}',
    );
    const result = await execution;
    expect(result.details).toEqual({ kind: "answers", answers: [{ kind: "option", labels: ["SQLite"] }] });
    expect(String((result.content as Array<{ text: string }>)[0]!.text)).toContain("- Which database?: SQLite");
    expect(result.terminate).toBeUndefined();
    // 活答案也写收据，且收据同样经 entry_appended 推到页面。
    await waitFor(
      () => emitted.some((line) => line.includes('"customType":"zu.ask.answer"')),
      "receipt entry_appended",
    );
    runtime.dispose();
  });
});

describe("项目信任的 confirm（装配期）", () => {
  test("请求在会话建立前发出；应答投给附着通道后判定继续并按信任落库", async () => {
    const root = mkdtempSync(join(tmpdir(), "zu-runtime-trust-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    mkdirSync(join(cwd, ".pi"), { recursive: true });
    writeFileSync(join(cwd, ".pi", "settings.json"), "{}");
    mkdirSync(agentDir, { recursive: true });

    const emitted: string[] = [];
    const log: string[] = [];
    let settled = false;
    const attaching = PiSessionRuntime.attach({
      id: "trust-1",
      cwd,
      agentDir,
      out: (line) => emitted.push(line),
      log: (line) => log.push(line),
      askProjectTrust: true,
    });
    void attaching.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );

    await waitFor(() => emitted.some((line) => line.includes('"method":"confirm"')), "trust confirm request");
    expect(settled).toBe(false);
    const request = replyOf(emitted.find((line) => line.includes('"method":"confirm"')));
    expect(request).toMatchObject({ type: "extension_ui_request", method: "confirm", title: "项目信任" });
    expect(String(request.message)).toContain(cwd);
    expect(String(request.message)).toContain("信任此项目的本地资源？");

    // 复用器在附着期间把这行直投给登记中的通道（mux 的同一入口）。
    const delivered = deliverAttachUIResponse(
      "trust-1",
      JSON.stringify({ type: "extension_ui_response", id: request.id, confirmed: true }),
    );
    expect(delivered).toBe(true);
    const runtime = await attaching;
    expect(settled).toBe(true);
    expect(new ProjectTrustStore(agentDir).get(cwd)).toBe(true);
    expect(log.some((line) => line.includes("trusted by the client"))).toBe(true);
    runtime.dispose();
  });
});
