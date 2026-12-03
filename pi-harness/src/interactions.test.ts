/**
 * 交互工具信箱：重启修复、待答扫描、答案登记表。用真实 SessionManager 配临时
 * 会话文件——不起 pi agent、不调网络。夹具工具顶替 ask 的
 * `ask_user_question`，让本文件不依赖扩展装配。
 *
 * 另加一条
 * 证实 `append` 钩子优先于直写（页面靠 `pi.appendEntry` 才能收到
 * entry_appended）。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SessionManager, type CustomEntry, type SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  ASK_ANNOUNCE_TYPE,
  ASK_ANSWER_TYPE,
  AnswerRegistry,
  DISPOSED_RESPONSE,
  PENDING_ACK_DETAILS,
  PENDING_ACK_TEXT,
  SUPERSEDE_RESPONSE,
  isPendingAck,
  pendingAsksOf,
  repairDanglingInteractiveCalls,
  type InteractiveTool,
} from "./interactions";

/** 会话消息的类型（根入口不导出 AgentMessage，从条目上取） */
type Message = Extract<SessionEntry, { type: "message" }>["message"];
type AppendableMessage = Parameters<SessionManager["appendMessage"]>[0];

/** 会话文件名（首个消息落盘后才存在；测试都在写入之后取） */
function sessionFileOf(manager: SessionManager): string {
  const file = manager.getSessionFile();
  if (!file) throw new Error("session file not written");
  return file;
}

/** 指定 customType 的条目；过滤器显式收窄联合类型。 */
function customEntries(manager: SessionManager, customType: string): CustomEntry[] {
  return manager
    .getBranch()
    .filter((entry): entry is CustomEntry => entry.type === "custom" && entry.customType === customType);
}

const roots: string[] = [];

function makeManager(): SessionManager {
  const root = mkdtempSync(join(tmpdir(), "zu-interactions-"));
  roots.push(root);
  return SessionManager.create(join(root, "proj"), join(root, "sessions"));
}

afterEach(() => {
  while (roots.length > 0) {
    rmSync(roots.pop()!, { recursive: true, force: true });
  }
});

const FIXTURE_TOOL: InteractiveTool = {
  name: "ask_user_question",
  describeResponse: (_args, response) => `The user later answered: ${JSON.stringify(response)}`,
};
const FIXTURE_TOOLS: Record<string, InteractiveTool> = { ask_user_question: FIXTURE_TOOL };

function appendUser(manager: SessionManager, text: string): void {
  manager.appendMessage({
    role: "user",
    content: [{ type: "text", text }],
    timestamp: Date.now(),
  } as unknown as AppendableMessage);
}

function appendAssistantCalls(manager: SessionManager, calls: Array<{ id: string; name: string }>): void {
  manager.appendMessage({
    role: "assistant",
    content: calls.map((call) => ({ type: "toolCall", id: call.id, name: call.name, arguments: {} })),
    timestamp: Date.now(),
  } as unknown as AppendableMessage);
}

function appendResult(manager: SessionManager, toolCallId: string, toolName: string, details?: unknown): void {
  manager.appendMessage({
    role: "toolResult",
    toolCallId,
    toolName,
    content: [{ type: "text", text: "done" }],
    isError: false,
    ...(details === undefined ? {} : { details }),
    timestamp: Date.now(),
  } as unknown as AppendableMessage);
}

function tailMessages(manager: SessionManager): Message[] {
  return manager
    .getBranch()
    .filter((entry) => entry.type === "message")
    .map((entry) => entry.message as Message);
}

describe("repairDanglingInteractiveCalls", () => {
  test("给悬空交互调用补一条 ack，且幂等", () => {
    const manager = makeManager();
    appendUser(manager, "which database?");
    appendAssistantCalls(manager, [{ id: "tc1", name: "ask_user_question" }]);
    expect(repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS)).toBe(1);
    const results = tailMessages(manager).filter((message) => message.role === "toolResult");
    expect(results.length).toBe(1);
    const ack = results[0] as Record<string, unknown>;
    expect(ack.toolCallId).toBe("tc1");
    expect(JSON.stringify(ack.content)).toContain(PENDING_ACK_TEXT);
    expect(ack.details).toEqual(PENDING_ACK_DETAILS);
    expect(isPendingAck(ack)).toBe(true);
    // 第二遍看到 ack 已在。
    expect(repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS)).toBe(0);
    // 标记经 pi 自己的投影扛过重开。
    const reopened = SessionManager.open(sessionFileOf(manager), join(sessionFileOf(manager), ".."));
    const projected = reopened
      .buildSessionProjection()
      .messages.filter((message) => (message as Record<string, unknown>).role === "toolResult");
    expect((projected[0] as Record<string, unknown>).details).toEqual(PENDING_ACK_DETAILS);
  });

  test("非交互调用与已答调用不碰", () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc2", name: "read" }]);
    appendAssistantCalls(manager, [{ id: "tc3", name: "ask_user_question" }]);
    appendResult(manager, "tc3", "ask_user_question");
    expect(repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS)).toBe(0);
    expect(tailMessages(manager).filter((message) => message.role === "toolResult").length).toBe(1);
  });

  test("fail-closed：不是活跃尾最后一轮的缺口保持原样", () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc4", name: "ask_user_question" }]);
    // 后面又有 assistant 条目，说明那一轮没等答案就往前走；此时补 ack 是伪造历史。
    appendAssistantCalls(manager, [{ id: "tc5", name: "read" }]);
    expect(repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS)).toBe(0);
  });

  test("混合批次只修交互调用", () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [
      { id: "tc6", name: "ask_user_question" },
      { id: "tc7", name: "read" },
    ]);
    appendResult(manager, "tc7", "read");
    expect(repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS)).toBe(1);
    const ids = tailMessages(manager)
      .filter((message) => message.role === "toolResult")
      .map((message) => (message as Record<string, unknown>).toolCallId);
    expect(ids).toEqual(["tc7", "tc6"]);
  });

  test("不跨越压缩边界", () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc8", name: "ask_user_question" }]);
    manager.appendCompaction("summary of the ask", null, 100);
    expect(repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS)).toBe(0);
  });
});

describe("pendingAsksOf", () => {
  test("列出已 ack 且已公告的提问；跳过未公告与已回执的", () => {
    const manager = makeManager();
    appendUser(manager, "plan?");
    appendAssistantCalls(manager, [
      { id: "tc9", name: "ask_user_question" },
      { id: "tc10", name: "ask_user_question" },
    ]);
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc9", args: { question: "which?" } });
    // 还没有 ack——只有公告不构成卡片。
    expect(pendingAsksOf(manager, FIXTURE_TOOLS)).toEqual([]);
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    const asks = pendingAsksOf(manager, FIXTURE_TOOLS);
    expect(asks.length).toBe(1);
    expect(asks[0]).toEqual({ toolCallId: "tc9", args: { question: "which?" } });
    // 收据让卡片退休；未公告的 tc10 永不出现。
    manager.appendCustomEntry(ASK_ANSWER_TYPE, { toolCallId: "tc9", response: { kind: "custom", text: "sqlite" } });
    expect(pendingAsksOf(manager, FIXTURE_TOOLS)).toEqual([]);
  });

  test("空注册表什么都不列", () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc11", name: "ask_user_question" }]);
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc11", args: {} });
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    expect(pendingAsksOf(manager, {})).toEqual([]);
  });
});

describe("AnswerRegistry", () => {
  test("活答案唤醒等待者，收据让提问退休", async () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc12", name: "ask_user_question" }]);
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, {
      inject: async () => {
        throw new Error("live answers must not inject");
      },
      log: () => {},
    });
    const delivered: unknown[] = [];
    registry.announce("tc12", { question: "which?" }, (response) => delivered.push(response));
    // 停车形状：本轮以 ack toolResult 收尾，所以提问是待答的——重启后会种成卡片。
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    expect(registry.pending().map((ask) => ask.toolCallId)).toEqual(["tc12"]);
    const reply = await registry.answer("tc12", { kind: "option", labels: ["postgres"] });
    expect(reply).toEqual({ delivered: "live" });
    expect(delivered).toEqual([{ kind: "option", labels: ["postgres"] }]);
    // 收据——不是 ack——让提问退休；没有它下次打开会重种，回答卡片又会二次注入。
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts.length).toBe(1);
    expect(receipts[0]!.data).toEqual({ toolCallId: "tc12", response: { kind: "option", labels: ["postgres"] } });
    expect(registry.pending()).toEqual([]);
    const reopened = SessionManager.open(sessionFileOf(manager), join(sessionFileOf(manager), ".."));
    expect(pendingAsksOf(reopened, FIXTURE_TOOLS)).toEqual([]);
  });

  test("迟答案只注入一次、写一条收据", async () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc13", name: "ask_user_question" }]);
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc13", args: { question: "which?" } });
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    const injected: Array<{ text: string; meta: unknown }> = [];
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, {
      inject: async (text, meta) => {
        injected.push({ text, meta });
      },
      log: () => {},
    });
    const first = await registry.answer("tc13", { kind: "option", labels: ["sqlite"] });
    expect(first).toEqual({ delivered: "late" });
    expect(injected.length).toBe(1);
    expect(injected[0]!.text).toBe('The user later answered: {"kind":"option","labels":["sqlite"]}');
    expect(injected[0]!.meta).toEqual({ toolCallId: "tc13", response: { kind: "option", labels: ["sqlite"] } });
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts.length).toBe(1);
    // 重复投递命中收据，不二次注入。
    const second = await registry.answer("tc13", { kind: "option", labels: ["sqlite"] });
    expect(second).toEqual({ delivered: "late" });
    expect(injected.length).toBe(1);
    expect(customEntries(manager, ASK_ANSWER_TYPE).length).toBe(1);
  });

  test("线上到达的 supersede 让种出来的提问退休且不注入", async () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc17", name: "ask_user_question" }]);
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc17", args: { question: "which?" } });
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    const injected: string[] = [];
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, {
      inject: async (text) => {
        injected.push(text);
      },
      log: () => {},
    });
    expect(registry.pending().map((ask) => ask.toolCallId)).toEqual(["tc17"]);
    // 跨线到达的哨兵是刚 parse 出来的对象——必须按值匹配，不能靠引用相等。
    const reply = await registry.answer("tc17", { action: "supersede" });
    expect(reply).toEqual({ delivered: "late" });
    expect(injected).toEqual([]);
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts.length).toBe(1);
    expect(receipts[0]!.data).toEqual({ toolCallId: "tc17", response: { action: "supersede" } });
    expect(registry.pending()).toEqual([]);
    const reopened = SessionManager.open(sessionFileOf(manager), join(sessionFileOf(manager), ".."));
    expect(pendingAsksOf(reopened, FIXTURE_TOOLS)).toEqual([]);
    // 第二个哨兵命中收据，不写第二条。
    expect(await registry.answer("tc17", SUPERSEDE_RESPONSE)).toEqual({ delivered: "late" });
    expect(customEntries(manager, ASK_ANSWER_TYPE).length).toBe(1);
    // 对未知提问的哨兵仍是错误，不留下野收据。
    expect(await registry.answer("tc-absent", SUPERSEDE_RESPONSE)).toEqual({ delivered: "none" });
  });

  test("未知工具调用 id 回 none", async () => {
    const manager = makeManager();
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, {
      inject: async () => {
        throw new Error("must not inject");
      },
      log: () => {},
    });
    expect(await registry.answer("tc-absent", {})).toEqual({ delivered: "none" });
  });

  test("supersedeAll 让每个等待者以哨兵结算并让提问退休", async () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [
      { id: "tc14", name: "ask_user_question" },
      { id: "tc15", name: "ask_user_question" },
    ]);
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, { inject: async () => {}, log: () => {} });
    const resolved: unknown[] = [];
    registry.announce("tc14", { question: "a?" }, (response) => resolved.push(response));
    registry.announce("tc15", { question: "b?" }, (response) => resolved.push(response));
    // 停车：两个提问重启后都会种成卡片。
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    expect(registry.pending().length).toBe(2);
    registry.supersedeAll();
    expect(resolved).toEqual([SUPERSEDE_RESPONSE, SUPERSEDE_RESPONSE]);
    // 每个被跳过的提问都留收据：ack 本身不退休，没有收据下次打开会把用户
    // 自己已经回答（打字跳过）的问题重新种出来。
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts.length).toBe(2);
    expect(registry.pending()).toEqual([]);
    const reopened = SessionManager.open(sessionFileOf(manager), join(sessionFileOf(manager), ".."));
    expect(pendingAsksOf(reopened, FIXTURE_TOOLS)).toEqual([]);
    // 再 supersede 是 no-op；新的等待照常工作。
    const fresh: unknown[] = [];
    registry.announce("tc16", {}, (response) => fresh.push(response));
    registry.supersedeAll();
    expect(fresh).toEqual([SUPERSEDE_RESPONSE]);
  });

  test("append 钩子优先于直写：页面靠它收到 entry_appended", () => {
    const manager = makeManager();
    const written: Array<{ customType: string; data: unknown }> = [];
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, {
      inject: async () => {},
      append: (customType, data) => written.push({ customType, data }),
      log: () => {},
    });
    registry.announce("tc18", { question: "?" }, () => {});
    expect(written).toEqual([{ customType: ASK_ANNOUNCE_TYPE, data: { toolCallId: "tc18", args: { question: "?" } } }]);
    // 钩子接管后，会话文件里没有直写出来的公告。
    expect(customEntries(manager, ASK_ANNOUNCE_TYPE).length).toBe(0);
  });

  test("cancelAll 以已取消结算活等待者并写收据；之后投递命中收据不注入", async () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc19", name: "ask_user_question" }]);
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, {
      inject: async () => {
        throw new Error("cancelled asks must not inject");
      },
      log: () => {},
    });
    const resolved: unknown[] = [];
    registry.announce("tc19", { question: "which?" }, (response) => resolved.push(response));
    registry.cancelAll();
    expect(resolved).toEqual([DISPOSED_RESPONSE]);
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.data).toEqual({ toolCallId: "tc19", response: DISPOSED_RESPONSE });
    // 重复 cancelAll 是 no-op；迟到的答案命中收据，不注入。
    registry.cancelAll();
    expect(customEntries(manager, ASK_ANSWER_TYPE).length).toBe(1);
    expect(await registry.answer("tc19", { kind: "option", labels: ["sqlite"] })).toEqual({ delivered: "late" });
    expect(customEntries(manager, ASK_ANSWER_TYPE).length).toBe(1);
  });

  test("cancelAll 给停车无等待者的提问补收据：主动关闭后重开不再种卡", async () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [{ id: "tc20", name: "ask_user_question" }]);
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc20", args: { question: "which?" } });
    repairDanglingInteractiveCalls(manager, FIXTURE_TOOLS);
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, { inject: async () => {}, log: () => {} });
    expect(registry.pending().map((ask) => ask.toolCallId)).toEqual(["tc20"]);
    registry.cancelAll();
    // 没有活等待者也要留收据：pendingAsksOf 只认收据。
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.data).toEqual({ toolCallId: "tc20", response: DISPOSED_RESPONSE });
    expect(registry.pending()).toEqual([]);
    const reopened = SessionManager.open(sessionFileOf(manager), join(sessionFileOf(manager), ".."));
    expect(pendingAsksOf(reopened, FIXTURE_TOOLS)).toEqual([]);
  });

  test("cancelAll 混合形状：活等待与停车提问各结算一次，互不重复", () => {
    const manager = makeManager();
    appendUser(manager, "go");
    appendAssistantCalls(manager, [
      { id: "tc21", name: "ask_user_question" },
      { id: "tc22", name: "ask_user_question" },
    ]);
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc21", args: { question: "live?" } });
    manager.appendCustomEntry(ASK_ANNOUNCE_TYPE, { toolCallId: "tc22", args: { question: "parked?" } });
    const registry = new AnswerRegistry(manager, FIXTURE_TOOLS, { inject: async () => {}, log: () => {} });
    const resolved: unknown[] = [];
    registry.announce("tc21", { question: "live?" }, (response) => resolved.push(response));
    // tc21 在跑（本轮还没收尾），tc22 已停车（ack 收尾）。
    const ackFor = (toolCallId: string): void => {
      manager.appendMessage({
        role: "toolResult",
        toolCallId,
        toolName: "ask_user_question",
        content: [{ type: "text", text: PENDING_ACK_TEXT }],
        isError: false,
        details: PENDING_ACK_DETAILS,
        timestamp: Date.now(),
      } as unknown as AppendableMessage);
    };
    ackFor("tc22");
    registry.cancelAll();
    expect(resolved).toEqual([DISPOSED_RESPONSE]);
    const receipts = customEntries(manager, ASK_ANSWER_TYPE);
    expect(receipts.map((receipt) => (receipt.data as { toolCallId: string }).toolCallId).sort()).toEqual(["tc21", "tc22"]);
    expect(registry.pending()).toEqual([]);
  });
});
