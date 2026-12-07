/**
 * ComposerDock 装配测试：proximity 阶梯顺序、列宽单一真源（结构断言）、
 * 风琴互斥（合并节与队列任意时刻至多一节展开）、AskCard 归输入道。
 * 1207 issue_3：plan bar × subagents bar 合并为按 Agent 分组的一节——dock 预算
 * 两格回收一格。结果暂存节（session-subagent-results）入列后 visibleCount 数
 * 三节：合并节 + 结果节 + 队列。节自身能力测试在
 * agent-plan-section / subagent-results / queue-dock 各文件。
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ComposerDock } from "./composer/dock";
import { bindBridge, queueMessage, resetStore, sessionSubagents } from "../store/sessions";
import { composerFor } from "../store/composer";

const SESSION = "dock-assembly";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const node = (testID: string): Element | null => document.body.querySelector(`[data-testid=${testID}]`);

const STATE_DATA = {
  model: {
    id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://example.invalid", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true,
  },
  thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all",
  sessionId: SESSION, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
};
const PLAN = {
  v: 1,
  todos: [],
  groups: [{ id: "g-1", title: "交付", todos: [{ id: "t-1", title: "写 dock", status: "in_progress", origin: "agent" }] }],
};
const RUNS = [{
  captainId: SESSION, task: "查入口", startedAt: 100, runId: "run-r", agent: "worker",
  status: "running", execution: "exec-r", stopControl: { runId: "run-r", execution: "exec-r" },
}];

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

/** 合并节 + 队列同现：快照落定后 plan/subagents 的 list 命令才上桥，顺序照启动序 */
async function mountDock() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => { await tick(); });
  respond(bridge, "_zu/todos/list", { enabled: true, plan: PLAN });
  respond(bridge, "_zu/subagents/list", { runs: RUNS });
  await act(async () => { await tick(); });
  const page = render(<ComposerDock sessionId={SESSION} />);
  // 运行中才排队（空闲直发）：与 queue-dock.test 同款 agent_start
  act(() => bridge.pushLine(JSON.stringify({ type: "agent_start" })));
  act(() => queueMessage("待发的一条"));
  await act(async () => { await tick(); });
  return { bridge, page };
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("ComposerDock 装配", () => {
  test("proximity 阶梯：合并计划节 → 队列 → 输入道（自上而下）", async () => {
    await mountDock();
    const plan = node("agent-plan-banner")!;
    const queue = node("session-staging")!;
    const input = node("session-composer")!;
    expect(plan.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(queue.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 一节替两节：不再有两个独立 banner
    expect(node("subagent-banner")).toBeNull();
    expect(node("plan-banner")).toBeNull();
  });

  test("列宽单一真源：dock 子树带 maxWidth 的元素恰好一个（COMPOSER_COLUMN）", async () => {
    await mountDock();
    const dock = node("composer")!;
    const withMaxWidth = [...dock.querySelectorAll("*")].filter((el) => (el as HTMLElement).style?.maxWidth);
    expect(withMaxWidth).toHaveLength(1);
    expect((withMaxWidth[0] as HTMLElement).style.maxWidth).toBe("820px");
  });

  test("风琴互斥：开合并节收队列；展队列收合并节", async () => {
    await mountDock();
    // 默认：入列回执展开队列，合并节收起
    expect(composerFor(SESSION).openSection === "queue").toBe(true);
    expect(node("plan-add-input")).toBeNull();

    act(() => fireEvent.click(node("agent-plan-banner")!));
    expect(node("plan-add-input")).not.toBeNull();
    expect(composerFor(SESSION).openSection === "plan").toBe(true);
    expect(composerFor(SESSION).openSection === "queue").toBe(false);

    act(() => fireEvent.click(node("session-staging-summary")!));
    expect(composerFor(SESSION).openSection === "queue").toBe(true);
    expect(node("plan-add-input")).toBeNull();
  });

  test("AskCard 归输入道：待答提问渲染在 session-composer 子树内（发丝线之下）", async () => {
    const { bridge } = await mountDock();
    act(() => bridge.pushLine(JSON.stringify({
      type: "entry_appended",
      entry: {
        type: "custom", id: "ask-announce-tc-1", parentId: null,
        timestamp: "2026-11-27T00:00:01.000Z", customType: "zu.ask",
        data: { toolCallId: "tc-1", args: { questions: [{ header: "形态", question: "选哪个？", options: [{ label: "甲", description: "甲案" }] }] } },
      },
    })));
    await act(async () => { await tick(); });
    const ask = node("ask-card");
    expect(ask).not.toBeNull();
    expect(node("session-composer")!.contains(ask)).toBe(true);
  });

  test("自适应体帽：两节同现（合并节 + 队列），展开体 maxHeight = min(240, max(96, 视口×35% − 刚性开销))", async () => {
    await mountDock();
    // 两节同现、队列展开（无底栏）：开销 = 2×29 + 1×8 = 66
    const vh = window.innerHeight;
    const expected = Math.min(240, Math.max(96, vh * 0.35 - 66));
    const body = node("session-staging")!.querySelector("[data-scroll-more]") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.style.maxHeight).toBe(`${expected}px`);
  });

  test("地板：预算装不下一个体时自动收起只留摘要；极矮视口 bar 区整体退场", async () => {
    const original = window.innerHeight;
    try {
      await mountDock();
      expect(composerFor(SESSION).openSection).toBe("queue");
      // 400px：raw = 140 − 66 = 74 < 96 → 自动收起
      Object.defineProperty(window, "innerHeight", { value: 400, configurable: true });
      await act(async () => { window.dispatchEvent(new Event("resize")); await tick(); });
      expect(composerFor(SESSION).openSection).toBeNull();
      expect(node("session-staging-summary")).not.toBeNull();
      // 200px < 240：bar 区整体不画，输入道仍在
      Object.defineProperty(window, "innerHeight", { value: 200, configurable: true });
      await act(async () => { window.dispatchEvent(new Event("resize")); await tick(); });
      expect(node("session-staging")).toBeNull();
      expect(node("agent-plan-banner")).toBeNull();
      expect(node("session-composer")).not.toBeNull();
    } finally {
      Object.defineProperty(window, "innerHeight", { value: original, configurable: true });
    }
  });

  test("P1 回归：vh=600 两节同现，点合并节摘要能展开（地板只看刚性开销，底栏不否决展开）", async () => {
    const original = window.innerHeight;
    try {
      Object.defineProperty(window, "innerHeight", { value: 600, configurable: true });
      await mountDock();
      // raw = 600×0.35 − 66 = 144 ≥ 96：可展开；底栏 38 从体预算扣（bodyMax = 106）
      act(() => fireEvent.click(node("agent-plan-banner")!));
      await act(async () => { await tick(); });
      expect(composerFor(SESSION).openSection).toBe("plan");
      expect(node("plan-add-input")).not.toBeNull();
      const planSection = node("agent-plan-banner")!.parentElement!;
      const body = planSection.querySelector("[data-scroll-more]") as HTMLElement;
      expect(body.style.maxHeight).toBe("106px");
    } finally {
      Object.defineProperty(window, "innerHeight", { value: original, configurable: true });
    }
  });

  test("完成态计划节常驻停靠坞：摘要占位、预算计入其刚性开销（issue_6）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    const done = { v: 1, todos: [], groups: [{ id: "g-1", title: "交付", todos: [{ id: "t-1", title: "写 dock", status: "done", origin: "agent" }] }] };
    respond(bridge, "_zu/todos/list", { enabled: true, plan: done });
    // 无 running sub：合并摘要才落「全完成绿点」态（任一 working 即转 spinner）
    respond(bridge, "_zu/subagents/list", { runs: [] });
    await act(async () => { await tick(); });
    render(<ComposerDock sessionId={SESSION} />);
    // 全 done 且收起：摘要仍在（完成态标识），展开体不在
    expect(node("agent-plan-banner")).not.toBeNull();
    expect(node("agent-plan-done")).not.toBeNull();
    expect(node("plan-add-input")).toBeNull();
    // 一节（合并节，无队列）：开合并节，刚性开销 = 1×29 = 29，底栏 38 从体预算扣
    act(() => fireEvent.click(node("agent-plan-banner")!));
    const vh = window.innerHeight;
    const expected = Math.min(240, Math.max(96, vh * 0.35 - 29 - 38));
    const body = node("agent-plan-banner")!.parentElement!.querySelector("[data-scroll-more]") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.style.maxHeight).toBe(`${expected}px`);
  });

  test("节草稿跨退场存活：极矮视口卸载后回来，计划添加框里的字还在", async () => {
    const original = window.innerHeight;
    try {
      await mountDock();
      act(() => fireEvent.click(node("agent-plan-banner")!));
      act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "写了一半的一步" } }));
      expect(composerFor(SESSION).planDraft).toBe("写了一半的一步");
      Object.defineProperty(window, "innerHeight", { value: 200, configurable: true });
      await act(async () => { window.dispatchEvent(new Event("resize")); await tick(); });
      expect(node("agent-plan-banner")).toBeNull();
      Object.defineProperty(window, "innerHeight", { value: original, configurable: true });
      await act(async () => { window.dispatchEvent(new Event("resize")); await tick(); });
      act(() => fireEvent.click(node("agent-plan-banner")!));
      expect((node("plan-add-input") as HTMLInputElement).value).toBe("写了一半的一步");
    } finally {
      Object.defineProperty(window, "innerHeight", { value: original, configurable: true });
    }
  });

  test("三节同现：结果暂存节在合并节与队列之间；预算计入其刚性开销；风琴互斥", async () => {
    await mountDock();
    // mountDock 的名册只有 running 运行（结果节退场）；播种一条待交付让它上场
    act(() => {
      sessionSubagents.value = {
        [SESSION]: {
          runs: [
            { runId: "run-p", captainId: SESSION, agent: "worker", task: "待交付", status: "settled", startedAt: 5 },
          ],
        },
      };
    });
    await act(async () => {
      await tick();
    });
    const plan = node("agent-plan-banner")!;
    const results = node("session-subagent-results")!;
    const queue = node("session-staging")!;
    expect(plan.compareDocumentPosition(results) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(results.compareDocumentPosition(queue) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 三节刚性开销 = 3×29 + 2×8 = 103；开结果节后体帽自适应（无底栏）
    act(() => fireEvent.click(node("session-subagent-results-summary")!));
    const vh = window.innerHeight;
    const expected = Math.min(240, Math.max(96, vh * 0.35 - 103));
    const body = results.querySelector("[data-scroll-more]") as HTMLElement;
    expect(body).not.toBeNull();
    expect(body.style.maxHeight).toBe(`${expected}px`);
    // 风琴互斥延伸到新节：开结果节收队列
    expect(composerFor(SESSION).openSection).toBe("subagent-results");
    expect(queue.querySelector("[data-scroll-more]")).toBeNull();
  });
});
