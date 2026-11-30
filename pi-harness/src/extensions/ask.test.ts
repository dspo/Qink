/**
 * `ask_user_question`：schema、envelope、保留标签与桥契约。工具本身只提问和
 * 等待；信箱行为（interactions.test.ts）在工具已登记的前提下另行验证。
 *
 * 搬自  的 extensions/ask.test.ts；注释改中文，断言原样保留。
 */

import { describe, expect, test } from "bun:test";
import {
  ASK_CANCELLED_TEXT,
  ASK_TOOL_NAME,
  askEnvelopeText,
  askExtension,
  buildAskResult,
  describeAskResponse,
  findReservedLabel,
  type AskAnswer,
  type AskBridge,
  type AskQuestion,
} from "./ask";
import { INTERACTIVE_TOOLS, PENDING_ACK_TEXT } from "../interactions";

// ── 夹具 ────────────────────────────────────────────────────────────

function questions(count = 1, multi = false): AskQuestion[] {
  const base: AskQuestion = {
    question: "Which database should we use?",
    header: "Database",
    multiSelect: multi,
    options: [
      { label: "Postgres", description: "Boring and proven", recommendedReason: "Team knows it" },
      { label: "SQLite", description: "Zero ops" },
    ],
  };
  return count === 1 ? [base] : [base, { ...base, question: "Second question?", header: "Second" }];
}

/** 按脚本队列捕获提问并回答。 */
function scriptedBridge(responses: unknown[]): { bridge: { current: AskBridge | null }; asks: unknown[] } {
  const asks: unknown[] = [];
  let i = 0;
  return {
    asks,
    bridge: {
      current: {
        ask: (request) => {
          asks.push(request);
          return Promise.resolve(responses[i++]);
        },
      },
    },
  };
}

/** 在捕获桩上注册扩展并返回工具。 */
function capture(bridge: { current: AskBridge | null }): any {
  let tool: any;
  const install = askExtension(bridge)(undefined);
  install({ registerTool: (t: any) => (tool = t), appendEntry: () => {} } as any);
  return tool;
}

// ── 注册 ────────────────────────────────────────────────────────────

describe("ask_user_question registration", () => {
  test("登记进信箱的交互工具注册表", () => {
    expect(INTERACTIVE_TOOLS[ASK_TOOL_NAME]?.name).toBe(ASK_TOOL_NAME);
    expect(typeof INTERACTIVE_TOOLS[ASK_TOOL_NAME]?.describeResponse).toBe("function");
  });

  test("execute 是 sequential 工具，形状符合规格", () => {
    const tool = capture(scriptedBridge([]).bridge);
    expect(tool.name).toBe(ASK_TOOL_NAME);
    expect(tool.executionMode).toBe("sequential");
    expect(tool.parameters.properties.questions).toBeTruthy();
  });
});

// ── execute ─────────────────────────────────────────────────────────

describe("ask_user_question execute", () => {
  test("没有界面 → 报错让模型改用纯文本提问", async () => {
    const tool = capture({ current: null });
    const result = await tool.execute("tc1", { questions: questions() }, undefined, undefined, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("UI is attached");
  });

  test("活答案渲染答案 envelope", async () => {
    const scripted = scriptedBridge([
      { action: "accept", answers: [{ kind: "option", labels: ["Postgres"] }] },
    ]);
    const tool = capture(scripted.bridge);
    const result = await tool.execute("tc1", { questions: questions() }, undefined, undefined, {});
    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toBe(
      askEnvelopeText(questions(), [{ kind: "option", labels: ["Postgres"] }]),
    );
    expect(result.details).toEqual({ kind: "answers", answers: [{ kind: "option", labels: ["Postgres"] }] });
    // 桥收到的是归一化后的提问（multiSelect 补全）
    expect((scripted.asks[0] as any).toolCallId).toBe("tc1");
    expect((scripted.asks[0] as any).questions[0].multiSelect).toBe(false);
  });

  test("multiSelect 以 boolean 上桥", async () => {
    const scripted = scriptedBridge([{ action: "cancel" }]);
    const tool = capture(scripted.bridge);
    await tool.execute(
      "tc2",
      { questions: [{ ...questions()[0], multiSelect: true }] },
      undefined,
      undefined,
      {},
    );
    expect((scripted.asks[0] as any).questions[0].multiSelect).toBe(true);
  });

  test("驳回渲染「无答案继续」文案", async () => {
    const tool = capture(scriptedBridge([{ action: "cancel" }]).bridge);
    const result = await tool.execute("tc3", { questions: questions() }, undefined, undefined, {});
    expect(result.content[0].text).toBe(ASK_CANCELLED_TEXT);
    expect(result.details).toEqual({ kind: "cancelled" });
  });

  test("supersede 渲染信箱 ack 并结束本轮", async () => {
    const tool = capture(scriptedBridge([{ action: "supersede" }]).bridge);
    const result = await tool.execute("tc4", { questions: questions() }, undefined, undefined, {});
    expect(result.content[0].text).toBe(PENDING_ACK_TEXT);
    expect(result.details).toEqual({ kind: "ack" });
    expect(result.terminate).toBe(true);
  });

  test("畸形 accept 按驳回处理，绝不卡死一轮", async () => {
    const tool = capture(scriptedBridge([{ action: "accept", answers: [] }]).bridge);
    const result = await tool.execute("tc5", { questions: questions() }, undefined, undefined, {});
    expect(result.content[0].text).toBe(ASK_CANCELLED_TEXT);
  });
});

// ── 保留标签 ────────────────────────────────────────────────────────

describe("reserved labels", () => {
  test("规格列的保留集被拒绝", () => {
    for (const label of ["Other", "Type something.", "Chat about this", "Discuss this…", "None of these", "Next →"]) {
      const probe = questions();
      probe[0].options[0].label = label;
      expect(findReservedLabel(probe)?.label).toBe(label);
    }
  });

  test("大小写、空白与省略号变体都能抓到", () => {
    const probe = questions();
    probe[0].options[1].label = "  discuss this...  ";
    expect(findReservedLabel(probe)?.option).toBe(1);
  });

  test("execute 拒绝保留标签且不调用桥", async () => {
    const scripted = scriptedBridge([{ action: "cancel" }]);
    const tool = capture(scripted.bridge);
    const probe = questions();
    probe[0].options[0].label = "Other";
    const result = await tool.execute("tc6", { questions: probe }, undefined, undefined, {});
    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain("reserved");
    expect(scripted.asks).toHaveLength(0);
  });

  test("模型自造的标签通过", () => {
    const probe = questions();
    probe[0].options[0].label = "otherwise";
    expect(findReservedLabel(probe)).toBeNull();
  });
});

// ── envelope ────────────────────────────────────────────────────────

describe("envelope", () => {
  test("每题一行，选项用逗号连，末尾附 coda", () => {
    const answers: AskAnswer[] = [
      { kind: "option", labels: ["Postgres", "SQLite"] },
      { kind: "custom", text: "whichever is faster" },
    ];
    const text = askEnvelopeText(questions(2, true), answers);
    expect(text).toContain("- Which database should we use?: Postgres, SQLite");
    expect(text).toContain("- Second question?: whichever is faster");
    expect(text.endsWith("You can now continue with the user's answers in mind.")).toBe(true);
  });

  test("未作答的问题读作 (no answer)", () => {
    // 每个问题都是可选的：卡片提交空选项表，读起来要像「没答」，而不是冒号后空行。
    const text = askEnvelopeText(questions(2), [
      { kind: "option", labels: [] },
      { kind: "option", labels: ["SQLite"] },
    ]);
    expect(text).toContain("- Which database should we use?: (no answer)");
    expect(text).toContain("- Second question?: SQLite");
  });

  test("带打字补充的选择两者都保留", () => {
    // 补充是补充，绝不替换所选。
    const text = askEnvelopeText(questions(), [
      { kind: "option", labels: ["Postgres"], text: "but check with the team first" },
    ]);
    expect(text).toContain(
      "- Which database should we use?: Postgres — additionally: but check with the team first",
    );
  });

  test("discuss 答案带「别猜」指令", () => {
    const text = askEnvelopeText(questions(), [{ kind: "discuss", notes: "pricing first" }]);
    expect(text).toContain("wants to discuss: pricing first. Do not guess; ask again in a later round.");
  });

  test("不带备注的 discuss 仍告诉模型别猜", () => {
    // 卡片的 toggle 是一种模式：备注为空也仍是讨论（模型必须再问，不能编答案）。
    const text = askEnvelopeText(questions(), [{ kind: "discuss", notes: "" }]);
    expect(text).toContain("wants to discuss. Do not guess; ask again in a later round.");
  });

  test("discuss 保留倾向的选项", () => {
    const text = askEnvelopeText(questions(), [
      { kind: "discuss", notes: "pricing first", labels: ["SQLite"] },
    ]);
    expect(text).toContain(
      "wants to discuss: pricing first. Leaning toward: SQLite. Do not guess; ask again in a later round.",
    );
  });

  test("迟答案注入也用同一个 envelope", () => {
    const args = { questions: questions() };
    const response = { action: "accept", answers: [{ kind: "option", labels: ["SQLite"] }] };
    expect(describeAskResponse(args, response)).toBe(
      askEnvelopeText(questions(), [{ kind: "option", labels: ["SQLite"] }]),
    );
  });

  test("describeAnswer 绝不回显 pending-ack 哨兵", () => {
    expect(describeAskResponse({ questions: questions() }, { action: "supersede" })).not.toContain(PENDING_ACK_TEXT);
    expect(describeAskResponse(null, { action: "cancel" })).toBe(ASK_CANCELLED_TEXT);
    expect(describeAskResponse({ questions: questions() }, undefined)).toBe(ASK_CANCELLED_TEXT);
  });
});
