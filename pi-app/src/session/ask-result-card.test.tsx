/**
 * ask 结果卡的测试：解析（五种 details 形状、缺字段兜底）、开合协议（isLast
 * 默认展开、变非最后自动折叠、手动状态优先）、组件渲染（逐题 chip、补充
 * 文字、discuss、未回答、跳过/会话关闭/让位/失败），以及真实事件流里的注册
 * 分发——不再落回通用工具块，也不把裸 JSON / envelope 文本画进转录。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";
import { setLocale } from "../ui/i18n";
import {
  AskResultCard,
  askResultOpen,
  answerSummary,
  parseAskResult,
  resetAskResultExpansion,
  summaryOf,
  toggleAskResult,
} from "./ask-result-card";
import { toolCardFor } from "./tool-cards";

const SESSION = "test-session";

const QUESTIONS = [
  {
    question: "v1 要覆盖哪些端？",
    header: "范围",
    multiSelect: true,
    options: [
      { label: "桌面端", description: "macOS / Windows / Linux" },
      { label: "CLI", description: "命令行" },
    ],
  },
  {
    question: "认证方式怎么走？",
    header: "认证",
    multiSelect: false,
    options: [{ label: "沿用现有 token", description: "不新增账号体系" }],
  },
  {
    question: "离线编辑怎么处理？",
    header: "离线",
    options: [{ label: "先排队", description: "" }],
  },
  {
    question: "调度器要不要现在迁移？",
    header: "调度器",
    options: [{ label: "现在迁移", description: "" }],
  },
  {
    question: "要不要加埋点？",
    header: "埋点",
    options: [{ label: "加", description: "" }],
  },
];

const ANSWERS = {
  kind: "answers",
  answers: [
    { kind: "option", labels: ["桌面端", "CLI"], text: "Web 端先留接口，不在这一版做。" },
    { kind: "option", labels: ["沿用现有 token"] },
    { kind: "custom", text: "先排队，重连后按时间戳合并。" },
    { kind: "discuss", notes: "得先确认 cron 依赖；倾向等到 Q1。", labels: ["现在迁移"] },
  ],
};

function card(overrides: Partial<Parameters<typeof AskResultCard>[0]> = {}) {
  return (
    <AskResultCard
      name="ask_user_question"
      entryId="ask-1"
      rawInput={{ questions: QUESTIONS }}
      details={ANSWERS}
      state="done"
      isLast
      {...overrides}
    />
  );
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
  resetAskResultExpansion();
});
afterEach(() => cleanup());

describe("解析", () => {
  test("answers：逐题三态、打字补充、未回答补齐", () => {
    const parsed = parseAskResult({ questions: QUESTIONS }, ANSWERS);
    expect(parsed.kind).toBe("answers");
    if (parsed.kind !== "answers") return;
    expect(parsed.questions.map((q) => q.question)).toEqual(QUESTIONS.map((q) => q.question));
    expect(parsed.questions[0].multiSelect).toBe(true);
    expect(parsed.answers[0]).toEqual({ kind: "option", labels: ["桌面端", "CLI"], text: "Web 端先留接口，不在这一版做。" });
    expect(parsed.answers[1]).toEqual({ kind: "option", labels: ["沿用现有 token"] });
    expect(parsed.answers[2]).toEqual({ kind: "custom", text: "先排队，重连后按时间戳合并。" });
    expect(parsed.answers[3]).toEqual({ kind: "discuss", notes: "得先确认 cron 依赖；倾向等到 Q1。", labels: ["现在迁移"] });
    // 答案数组短于题目：后面的题是未回答
    expect(parsed.answers[4]).toBeUndefined();
  });

  test("answers 缺字段兜底：空选项表、空 custom、畸形条目一律未回答", () => {
    const parsed = parseAskResult(
      { questions: QUESTIONS },
      {
        kind: "answers",
        answers: [
          { kind: "option", labels: [] },
          { kind: "custom", text: "   " },
          "nope",
          { kind: "option", labels: [], text: "只有打字" },
          { kind: "unknown" },
        ],
      },
    );
    expect(parsed.kind).toBe("answers");
    if (parsed.kind !== "answers") return;
    expect(parsed.answers[0]).toBeUndefined();
    expect(parsed.answers[1]).toBeUndefined();
    expect(parsed.answers[2]).toBeUndefined();
    // 后端允许空选项表 + 补充文字：按自由文本呈现
    expect(parsed.answers[3]).toEqual({ kind: "custom", text: "只有打字" });
    expect(parsed.answers[4]).toBeUndefined();
  });

  test("cancelled / disposed / ack / error 保留题目（header 的问题数用）", () => {
    for (const kind of ["cancelled", "disposed", "ack", "error"] as const) {
      const parsed = parseAskResult({ questions: QUESTIONS }, { kind });
      expect(parsed.kind).toBe(kind);
      expect(parsed.questions).toHaveLength(QUESTIONS.length);
    }
  });

  test("题目缺字段兜底：非数组、非对象、空题干跳过、畸形选项丢弃", () => {
    expect(parseAskResult(undefined, { kind: "cancelled" }).questions).toEqual([]);
    expect(parseAskResult({ questions: "x" }, { kind: "cancelled" }).questions).toEqual([]);
    const parsed = parseAskResult(
      { questions: ["nope", { header: "只有标题" }, { question: "  ", options: [null, { label: 7 }, { label: "OK" }] }] },
      { kind: "cancelled" },
    );
    expect(parsed.questions).toEqual([
      { question: "只有标题", header: "只有标题", multiSelect: false, options: [] },
    ]);
  });

  test("details 不是对象、kind 不认识：落回 error（绝不画裸 JSON）", () => {
    for (const details of [undefined, null, "answers", { kind: "weird" }, { answers: [] }]) {
      expect(parseAskResult({ questions: QUESTIONS }, details).kind).toBe("error");
    }
  });

  test("摘要：首题 header + 答案；非答案结果用状态文案", () => {
    const parsed = parseAskResult({ questions: QUESTIONS }, ANSWERS);
    expect(summaryOf(parsed)).toBe("范围：桌面端 + CLI · Web 端先留接口，不在这一版做。");
    expect(answerSummary(undefined)).toBe("（未回答）");
    expect(summaryOf(parseAskResult({ questions: QUESTIONS }, { kind: "cancelled" }))).toBe(
      "用户跳过了这次提问，模型继续执行。",
    );
    expect(summaryOf(parseAskResult({ questions: QUESTIONS }, { kind: "disposed" }))).toBe(
      "会话关闭时提问还未作答，已取消。",
    );
    expect(summaryOf(parseAskResult({ questions: [] }, ANSWERS))).toBe("没有可显示的问题。");
  });
});

describe("开合状态", () => {
  test("没有手动态：跟随 isLast（最后一行展开，之后折叠）", () => {
    expect(askResultOpen("a", true)).toBe(true);
    expect(askResultOpen("a", false)).toBe(false);
  });

  test("手动收起后，新行到达不折回", () => {
    toggleAskResult("a", true);
    expect(askResultOpen("a", true)).toBe(false);
    expect(askResultOpen("a", false)).toBe(false);
  });

  test("手动展开后保持展开，即使已不是最后一行", () => {
    toggleAskResult("a", false);
    expect(askResultOpen("a", false)).toBe(true);
    expect(askResultOpen("a", true)).toBe(true);
  });

  test("状态按 toolCallId 隔离", () => {
    toggleAskResult("a", true);
    expect(askResultOpen("a", true)).toBe(false);
    expect(askResultOpen("b", true)).toBe(true);
  });
});

describe("组件渲染", () => {
  test("isLast 时默认展开：问题、chip（带勾）、补充文字、discuss、未回答", () => {
    const page = render(card());
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("true");
    expect(page.getByTestId("ask-result-title").textContent).toBe("ask_user_question");
    expect(page.getByTestId("ask-result-count").textContent).toBe("5 个问题");
    expect(page.getByTestId("ask-result-body")).not.toBeNull();
    expect(page.getByTestId("ask-result-card").textContent).toContain("v1 要覆盖哪些端？");
    // 选项 chip：勾 + 文案
    const chip = page.getByTestId("ask-result-chip-0-0");
    expect(chip.textContent).toBe("桌面端");
    expect(chip.querySelector("svg")).not.toBeNull();
    expect(page.getByTestId("ask-result-chip-0-1").textContent).toBe("CLI");
    // 打字补充降一档
    expect(page.getByTestId("ask-result-supplement-0").textContent).toBe("Web 端先留接口，不在这一版做。");
    // 自由文本
    expect(page.getByTestId("ask-result-custom-2").textContent).toBe("先排队，重连后按时间戳合并。");
    // discuss：标记 + 倾向 chip + notes
    expect(page.getByTestId("ask-result-discuss-3").textContent).toBe("想先讨论");
    expect(page.getByTestId("ask-result-lean-chip-3-0").textContent).toBe("现在迁移");
    expect(page.getByTestId("ask-result-notes-3").textContent).toBe("得先确认 cron 依赖；倾向等到 Q1。");
    // 未回答
    expect(page.getByTestId("ask-result-unanswered-4").textContent).toBe("（未回答）");
    // 不出现裸 JSON / envelope 文本
    const body = page.getByTestId("ask-result-card").textContent ?? "";
    expect(body).not.toContain("User has answered");
    expect(body).not.toContain('{"kind"');
    expect(body).not.toContain('"questions"');
  });

  test("非最后一行时默认折叠，只露首题摘要；点 header 展开", () => {
    const page = render(card({ isLast: false }));
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("false");
    expect(page.queryByTestId("ask-result-body")).toBeNull();
    expect(page.getByTestId("ask-result-summary").textContent).toBe("范围：桌面端 + CLI · Web 端先留接口，不在这一版做。");
    act(() => fireEvent.click(page.getByTestId("ask-result-toggle")));
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("true");
    expect(page.getByTestId("ask-result-body")).not.toBeNull();
  });

  test("自动折叠：从最后一行变成非最后一行，无手动态就收起", () => {
    const page = render(card());
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("true");
    page.rerender(card({ isLast: false }));
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("false");
    expect(page.getByTestId("ask-result-summary")).not.toBeNull();
  });

  test("手动态优先：手动展开后 rerender 成非最后一行仍保持展开", () => {
    const page = render(card({ isLast: false }));
    act(() => fireEvent.click(page.getByTestId("ask-result-toggle")));
    page.rerender(card({ isLast: false }));
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("true");
    expect(page.queryByTestId("ask-result-summary")).toBeNull();
  });

  for (const [kind, text] of [
    ["cancelled", "用户跳过了这次提问，模型继续执行。"],
    ["disposed", "会话关闭时提问还未作答，已取消。"],
    ["ack", "用户直接输入了新消息，这轮提问已让位。"],
    ["error", "提问没有完成。"],
  ] as const) {
    test(`${kind}：折叠摘要与展开态用对应文案`, () => {
      const page = render(card({ details: { kind } }));
      expect(page.getByTestId("ask-result-count").textContent).toBe("5 个问题");
      expect(page.getByTestId(`ask-result-state-${kind}`).textContent).toBe(text);
      // 折叠态摘要同一句，展开态的正文不再存在
      cleanup();
      const collapsed = render(card({ details: { kind }, isLast: false }));
      expect(collapsed.getByTestId("ask-result-summary").textContent).toBe(text);
      expect(collapsed.queryByTestId(`ask-result-state-${kind}`)).toBeNull();
    });
  }

  test("畸形 details 落回 error，不画裸 JSON", () => {
    const page = render(card({ details: { kind: "weird", answers: [1, 2] } }));
    expect(page.getByTestId("ask-result-state-error")).not.toBeNull();
    const text = page.getByTestId("ask-result-card").textContent ?? "";
    expect(text).not.toContain("weird");
    expect(text).not.toContain("[1,2]");
  });

  test("注册表命中：toolCardFor('ask_user_question') 就是本卡", () => {
    expect(toolCardFor("ask_user_question")).toBe(AskResultCard);
  });
});

describe("真实事件流里的注册分发", () => {
  function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
    if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
    const command = JSON.parse(line);
    bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
  }

  function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
    bridge.pushLine(JSON.stringify(payload));
  }

  async function mount() {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", {
      thinkingLevel: "off",
      isStreaming: false,
      isCompacting: false,
      steeringMode: "all",
      followUpMode: "all",
      sessionId: SESSION,
      autoCompactionEnabled: true,
      messageCount: 0,
      pendingMessageCount: 0,
    });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    return { bridge, page };
  }

  test("ask 结果带 details：走结果卡，不落通用工具块，无 envelope 文本", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "ask-1", toolName: "ask_user_question", args: { questions: QUESTIONS } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "ask-1",
        toolName: "ask_user_question",
        result: {
          content: [{ type: "text", text: "User has answered your questions:\n- v1 要覆盖哪些端？: 桌面端, CLI" }],
          details: ANSWERS,
        },
        isError: false,
        durationMs: 900,
      });
    });
    expect(page.getByTestId("ask-result-card")).not.toBeNull();
    expect(page.queryByTestId("tool-call")).toBeNull();
    expect(page.queryByTestId("tool-body")).toBeNull();
    expect(page.getByTestId("ask-result-chip-0-0").textContent).toBe("桌面端");
    const text = page.getByTestId("ask-result-card").textContent ?? "";
    expect(text).not.toContain("User has answered");
    expect(text).not.toContain('"questions"');
  });

  test("后面出现新转录行：结果卡自动折叠成摘要", async () => {
    const { bridge, page } = await mount();
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "ask-2", toolName: "ask_user_question", args: { questions: QUESTIONS } });
      event(bridge, {
        type: "tool_execution_end",
        toolCallId: "ask-2",
        toolName: "ask_user_question",
        result: { content: [{ type: "text", text: "ok" }], details: { kind: "cancelled" } },
        isError: false,
        durationMs: 20,
      });
    });
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("true");
    // 流式草稿就是一条新转录行
    act(() => {
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "继续。" } });
    });
    expect(page.getByTestId("ask-result-collapsible").getAttribute("data-open")).toBe("false");
    expect(page.getByTestId("ask-result-summary").textContent).toBe("用户跳过了这次提问，模型继续执行。");
  });
});
