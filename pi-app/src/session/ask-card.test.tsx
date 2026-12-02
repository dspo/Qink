/**
 * 问题卡的组件测试：分页与 1/n、单选/多选（再点取消）、自定义输入、
 * 「先聊聊这个」的 discuss 答案、Skip 的 cancel，以及收据条目到达后卡片
 * 退休。答案经 store 的 answerAsk 真的发上桥，断言的是线上的 payload。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { AskCard } from "./composer/ask-card";
import { bindBridge, resetStore } from "../store/sessions";

const SESSION = "test-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
  bridge.pushLine(JSON.stringify(payload));
}

const STATE_DATA = {
  model: {
    id: "claude-x",
    name: "Claude X",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text"],
    cost: {},
    contextWindow: 200000,
    maxTokens: 8192,
    reasoning: true,
  },
  thinkingLevel: "medium",
  isStreaming: false,
  isCompacting: false,
  steeringMode: "all",
  followUpMode: "all",
  sessionId: SESSION,
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

const QUESTIONS = [
  {
    question: "用哪个数据库？",
    header: "数据库",
    multiSelect: false,
    options: [
      { label: "SQLite", description: "零运维" },
      { label: "Postgres", description: "更强", recommendedReason: "并发更好" },
    ],
  },
  {
    question: "要不要加缓存？",
    header: "缓存",
    multiSelect: true,
    options: [
      { label: "Redis", description: "外部缓存" },
      { label: "不加", description: "先简单" },
    ],
  },
];

function announce(toolCallId: string, questions = QUESTIONS): Record<string, unknown> {
  return {
    type: "custom",
    id: `ask-announce-${toolCallId}`,
    parentId: null,
    timestamp: "2026-11-27T00:00:01.000Z",
    customType: "zu.ask",
    data: { toolCallId, args: { questions } },
  };
}

function receipt(toolCallId: string): Record<string, unknown> {
  return {
    type: "custom",
    id: `ask-receipt-${toolCallId}`,
    parentId: null,
    timestamp: "2026-11-27T00:00:02.000Z",
    customType: "zu.ask.answer",
    data: { toolCallId, response: { action: "cancel" } },
  };
}

function lastAskCommand(bridge: FakeSessionBridge): Record<string, unknown> {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/ask/answer");
  if (!line) throw new Error("桥上没有发出过 _zu/ask/answer");
  return JSON.parse(line);
}

async function mount(questions = QUESTIONS, toolCallId = "tc-1") {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<AskCard sessionId={SESSION} />);
  act(() => event(bridge, { type: "entry_appended", entry: announce(toolCallId, questions) }));
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("AskCard", () => {
  test("分页 1/n：每题各自作答，Submit 送 accept 与逐题答案", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("ask-card")).not.toBeNull();
    expect(page.queryByTestId("ask-progress")!.textContent).toContain("1");
    expect(page.queryByTestId("ask-progress")!.textContent).toContain("2");
    expect(page.getByText("用哪个数据库？")).not.toBeNull();
    expect(page.getByText("并发更好", { exact: false })).not.toBeNull();

    act(() => fireEvent.click(page.queryByTestId("ask-option-1")!));
    act(() => fireEvent.click(page.queryByTestId("ask-next")!));
    expect(page.getByText("要不要加缓存？")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-option-1")!));
    act(() => fireEvent.click(page.queryByTestId("ask-submit")!));

    expect(lastAskCommand(bridge)).toMatchObject({
      type: "_zu/ask/answer",
      toolCallId: "tc-1",
      response: {
        action: "accept",
        answers: [
          { kind: "option", labels: ["Postgres"] },
          { kind: "option", labels: ["Redis", "不加"] },
        ],
      },
    });
  });

  test("翻页回来草稿还在；Back 在第一页禁用", async () => {
    const { page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-next")!));
    act(() => fireEvent.click(page.queryByTestId("ask-back")!));
    // 选中态经 aria-checked 可观察
    expect(page.queryByTestId("ask-option-0")!.getAttribute("aria-checked")).toBe("true");
    expect(page.queryByTestId("ask-option-1")!.getAttribute("aria-checked")).toBe("false");
    // 回到第一页后 Back 不做事（disabled），至少仍在第一页
    act(() => fireEvent.click(page.queryByTestId("ask-back")!));
    expect(page.getByText("用哪个数据库？")).not.toBeNull();
  });

  test("单选与多选都能再点取消", async () => {
    const { bridge, page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-next")!));
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(bridge)).toMatchObject({
      response: {
        action: "accept",
        answers: [{ kind: "option", labels: [] }, { kind: "option", labels: [] }],
      },
    });
  });

  test("只打字是 custom 答案；选了选项再打字是 option + text 补充", async () => {
    const one = [QUESTIONS[0]!];
    const first = await mount(one, "tc-custom");
    act(() => fireEvent.change(first.page.queryByTestId("ask-other")!, { target: { value: "  用 Mongo  " } }));
    act(() => fireEvent.click(first.page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(first.bridge)).toMatchObject({
      toolCallId: "tc-custom",
      response: { action: "accept", answers: [{ kind: "custom", text: "用 Mongo" }] },
    });
    // 收据让第一张卡退休，再挂第二张
    act(() => event(first.bridge, { type: "entry_appended", entry: receipt("tc-custom") }));
    await act(async () => {
      await tick();
    });
    cleanup();

    const second = await mount(one, "tc-option-text");
    act(() => fireEvent.click(second.page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.change(second.page.queryByTestId("ask-other")!, { target: { value: "先小规模" } }));
    act(() => fireEvent.click(second.page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(second.bridge)).toMatchObject({
      toolCallId: "tc-option-text",
      response: { action: "accept", answers: [{ kind: "option", labels: ["SQLite"], text: "先小规模" }] },
    });
  });

  test("Chat about this：discuss 带上笔记与倾向的选项", async () => {
    const { bridge, page } = await mount([QUESTIONS[0]!], "tc-discuss");
    act(() => fireEvent.click(page.queryByTestId("ask-option-1")!));
    act(() => fireEvent.click(page.queryByTestId("ask-discuss-toggle")!));
    expect(page.queryByTestId("ask-discuss-toggle")!.getAttribute("aria-checked")).toBe("true");
    act(() => fireEvent.change(page.queryByTestId("ask-other")!, { target: { value: "想先聊聊迁移成本" } }));
    act(() => fireEvent.click(page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(bridge)).toMatchObject({
      toolCallId: "tc-discuss",
      response: {
        action: "accept",
        answers: [{ kind: "discuss", notes: "想先聊聊迁移成本", labels: ["Postgres"] }],
      },
    });
  });

  test("Skip 发 cancel；收据条目到达后卡片撤下", async () => {
    const { bridge, page } = await mount([QUESTIONS[0]!], "tc-skip");
    act(() => fireEvent.click(page.queryByTestId("ask-cancel")!));
    expect(lastAskCommand(bridge)).toMatchObject({
      toolCallId: "tc-skip",
      response: { action: "cancel" },
    });
    expect(page.queryByTestId("ask-card")).not.toBeNull();
    act(() => event(bridge, { type: "entry_appended", entry: receipt("tc-skip") }));
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("ask-card")).toBeNull();
  });
});
