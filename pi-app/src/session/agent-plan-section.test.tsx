/**
 * 合并计划节（1207 issue_3 / 旧批 19，阶段 B）的组件测试：plan-section.test 与
 * subagents-section.test 迁移合并 + 新增契约用例。覆盖——退场谓词并集、折叠摘要
 * ticker（帧序/暂停/reduceMotion/单帧静态/全完成绿点）、聚合去文本化、展开体分组
 * （主恒首/running 升序/settled 最新在前默认收起/组级开合）、组头元素同构与省略
 * 优先级、六态去文本化 chip 的 tooltip/aria 文案、狐獴状态映射、↗ 镜像单实例与
 * 三分交互（组头开合不误开页签/中止不冒泡）、sub 只读、无 plan 降级状态行、主 plan
 * 全部编辑能力、底栏添加/派发形、空态能力守恒、mascot 打包清单断言。
 * 双形态（Plan todos ⇄ agents-plan_todos）、树形竖线挂接、agent 身份色、running
 * 狐獴呼吸、标题两 chip 统计、三态图标守恒、默认展开到 agents 级的契约用例。
 * happy-dom 无布局：像素级观感（省略截断/垂直 slide 位移）留目视验收，不造假绿。
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useSignal } from "@preact/signals-react";
import { join } from "node:path";
import type { SubagentRun, TodoFile } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../bridge/fake";
import { AgentPlanSection, agentPlanSectionVisible } from "./composer/bars/agent-plan";
import { bindBridge, resetStore } from "../store/sessions";
import { useReactive } from "../ui/reactive";
import { reducedMotion } from "../ui/glyphs";
import { mascotState } from "../ui/mascot";
import { setLocale } from "../ui/i18n";

const SESSION = "test-session";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}
function respondFailure(bridge: FakeSessionBridge, commandType: string, error: string): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: false, error }));
}
function lastWrite(bridge: FakeSessionBridge): Record<string, unknown> {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/todos/write");
  if (!line) throw new Error("桥上没有发出过 _zu/todos/write");
  return JSON.parse(line);
}
const node = (testID: string): Element | null => document.body.querySelector(`[data-testid=${testID}]`);

const STATE_DATA = {
  model: {
    id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://example.invalid", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true,
  },
  thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all",
  sessionId: SESSION, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
};

/** 主计划：散件 t-1(done)/t-3(pending,user)；组 g-1 含 t-2(in_progress,user)/t-4(pending) */
const PLAN: TodoFile = {
  v: 1,
  todos: [
    { id: "t-1", title: "想清楚", status: "done", origin: "agent" },
    { id: "t-3", title: "散件草稿", status: "pending", origin: "user" },
  ],
  groups: [{ id: "g-1", title: "交付", todos: [
    { id: "t-2", title: "写计划面板", status: "in_progress", origin: "user" },
    { id: "t-4", title: "评审", status: "pending", origin: "agent" },
  ] }],
};
const PLAN_ALL_DONE: TodoFile = {
  v: 1, todos: [],
  groups: [{ id: "g-1", title: "交付", todos: [{ id: "t-2", title: "写计划面板", status: "done", origin: "agent" }] }],
};
const EMPTY_PLAN: TodoFile = { v: 1, todos: [], groups: [] };

/** sub plan 投影（只读）：散件 s-1(done) + 组 sg-1 含 s-2(in_progress)/s-3(pending) */
const SUB_PLAN: TodoFile = {
  v: 1,
  todos: [{ id: "s-1", title: "抓取三家定价页", status: "done", origin: "agent" }],
  groups: [{ id: "sg-1", title: "调研", todos: [
    { id: "s-2", title: "对齐口径做表", status: "in_progress", origin: "agent" },
    { id: "s-3", title: "结论摘要", status: "pending", origin: "agent" },
  ] }],
};
const SUB_PLAN_DONE: TodoFile = {
  v: 1, todos: [],
  groups: [{ id: "sg", title: "扫描", todos: [
    { id: "d-1", title: "扫旧文案", status: "done", origin: "agent" },
    { id: "d-2", title: "核对", status: "done", origin: "agent" },
    { id: "d-3", title: "收尾", status: "done", origin: "agent" },
  ] }],
};

const RUN_BASE = { captainId: SESSION, task: "查一下入口", startedAt: 100 };
/** 六态夹具：在飞两行带世代+能力位；落定四行带世代不带能力位。run-r 带 plan 投影 */
const RUNS: SubagentRun[] = [
  { ...RUN_BASE, runId: "run-q", agent: "scout", status: "queued", startedAt: 50, execution: "exec-q", stopControl: { runId: "run-q", execution: "exec-q" } },
  { ...RUN_BASE, runId: "run-r", agent: "worker", status: "running", startedAt: 100, execution: "exec-r", stopControl: { runId: "run-r", execution: "exec-r" }, plan: SUB_PLAN },
  { ...RUN_BASE, runId: "run-s", agent: "planner", status: "settled", settledAt: 200, verdict: "pass", output: "方案在 docs/plan.md", collected: true, execution: "exec-s", plan: SUB_PLAN_DONE },
  { ...RUN_BASE, runId: "run-f", agent: "reviewer", status: "failed", settledAt: 210, verdict: "failed", output: "模型断了", execution: "exec-f" },
  { ...RUN_BASE, runId: "run-a", agent: "scout", status: "aborted", settledAt: 220, verdict: "aborted", execution: "exec-a" },
  { ...RUN_BASE, runId: "run-i", agent: "worker", status: "interrupted", settledAt: 230, verdict: "interrupted", execution: "exec-i" },
] as SubagentRun[];
/** running 无能力位（不画中止钮）；能力位 runId 错位（整字段丢） */
const RUN_ORPHAN: SubagentRun = { ...RUN_BASE, runId: "run-orphan", agent: "worker", status: "running", startedAt: 120, execution: "exec-orphan" };
const RUN_CROSS: SubagentRun = {
  ...RUN_BASE, runId: "run-cross", agent: "worker", status: "running", startedAt: 130, execution: "exec-cross",
  stopControl: { runId: "run-somebody-else", execution: "exec-cross" },
};
/** ticker 多帧：两个 running sub（startedAt 100/200 升序）+ 主（PLAN 有 in_progress） */
const RUN_A1: SubagentRun = { ...RUN_BASE, runId: "run-a1", agent: "Explore", task: "调研竞品定价", status: "running", startedAt: 100, plan: SUB_PLAN };
const RUN_A2: SubagentRun = { ...RUN_BASE, runId: "run-a2", agent: "general-purpose", task: "梳理冲突点", status: "running", startedAt: 200 };

interface BindOpts { plan?: TodoFile | null; enabled?: boolean; runs?: SubagentRun[]; streaming?: boolean }
async function bind(bridge: FakeSessionBridge, opts: BindOpts = {}): Promise<void> {
  const { plan = PLAN, enabled = true, runs = RUNS, streaming = false } = opts;
  bindBridge(bridge);
  respond(bridge, "get_state", { ...STATE_DATA, isStreaming: streaming });
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => { await tick(); });
  if (plan) respond(bridge, "_zu/todos/list", { enabled, plan });
  respond(bridge, "_zu/subagents/list", { runs });
  await act(async () => { await tick(); });
}

/** 开合受控的挂载壳（模拟 dock 风琴消费）：摘要点击真的开合；openSheet 递记录器 */
function Harness(props: { initialOpen?: boolean; opened?: string[][] }) {
  useReactive();
  const open = useSignal(props.initialOpen ?? false);
  return (
    <AgentPlanSection
      sessionId={SESSION}
      open={open.value}
      onToggle={() => (open.value = !open.value)}
      openSheet={(captainId, runId, title) => props.opened?.push([captainId, runId, title])}
    />
  );
}

beforeEach(() => { resetStore(); setLocale("zh-CN"); reducedMotion.value = false; });
afterEach(() => { cleanup(); setLocale("zh-CN"); reducedMotion.value = false; jest.useRealTimers(); });

describe("退场谓词并集（一节替两节）", () => {
  test("plan 有条目 ∨ runs 非空 ∨ open：任一成立即保留；投影未到不画", async () => {
    // 仅 plan 有条目（无名册）
    const b1 = new FakeSessionBridge(SESSION, "/tmp");
    bindBridge(b1);
    respond(b1, "get_state", STATE_DATA); respond(b1, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    respond(b1, "_zu/todos/list", { enabled: true, plan: PLAN });
    await act(async () => { await tick(); });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    cleanup(); resetStore();
    // 仅 runs 非空（plan 空）
    const b2 = new FakeSessionBridge(SESSION, "/tmp");
    await bind(b2, { plan: EMPTY_PLAN, runs: RUNS });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    cleanup(); resetStore();
    // 两清单全空且收起 → 退场
    const b3 = new FakeSessionBridge(SESSION, "/tmp");
    await bind(b3, { plan: EMPTY_PLAN, runs: [] });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(false);
    // 全空但 open → 保留（能力守恒）
    expect(agentPlanSectionVisible(SESSION, true)).toBe(true);
    cleanup(); resetStore();
    // 投影未到（enabled unknown / 名册缺席）且收起 → 不画
    const b4 = new FakeSessionBridge(SESSION, "/tmp");
    bindBridge(b4);
    respond(b4, "get_state", STATE_DATA); respond(b4, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(false);
  });

  test("空态能力守恒：节开着两清单全空仍保留（空态一句话 + 添加/派发两形可用），收起后退场", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: EMPTY_PLAN, runs: [] });
    const page = render(<Harness initialOpen />);
    expect(node("agent-plan-empty")).not.toBeNull();
    expect(node("plan-add-input")).not.toBeNull();
    expect(node("agent-dispatch-toggle")).not.toBeNull();
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    expect(node("subagent-dispatch-send")).not.toBeNull();
    // 收起 → 退场
    act(() => fireEvent.click(page.queryByTestId("agent-plan-banner")!));
    expect(page.queryByTestId("agent-plan-banner")).toBeNull();
  });
});

describe("折叠摘要 ticker", () => {
  /** 多 working 挂载（主 PLAN in_progress + 两 running sub），fake timers 驱动帧 */
  async function mountTicker(runs: SubagentRun[] = [RUN_A1, RUN_A2], plan: TodoFile = PLAN) {
    jest.useFakeTimers();
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA); respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => { await flush(); });
    respond(bridge, "_zu/todos/list", { enabled: true, plan });
    respond(bridge, "_zu/subagents/list", { runs });
    await act(async () => { await flush(); });
    const page = render(<Harness />);
    await act(async () => { await flush(); });
    return { bridge, page };
  }
  const colTransform = () => (node("agent-plan-ticker-col") as HTMLElement).style.transform;

  test("帧序：主恒首、running sub 按 startedAt 升序；settled/queued 不播", async () => {
    await mountTicker([...RUNS, RUN_A1, RUN_A2]);
    const order = Array.from(document.body.querySelectorAll("[data-testid^=agent-frame-]")).map(
      (el) => el.getAttribute("data-testid")!.replace("agent-frame-", ""),
    );
    // 主 + running（run-r startedAt100, run-a1 100, run-a2 200；run-r 与 a1 同 startedAt 稳定序）
    expect(order[0]).toBe("main");
    expect(order).toContain("run-a1");
    expect(order).toContain("run-a2");
    expect(order).not.toContain("run-q"); // queued 不播
    expect(order).not.toContain("run-s"); // settled 不播
    expect(order.indexOf("run-a1")).toBeLessThan(order.indexOf("run-a2"));
    expect(node("agent-frame-main")!.textContent).toContain("Pi Agent");
  });

  test("约 3s/帧循环推进；hover 暂停离开续播；点击开合不受影响", async () => {
    const { page } = await mountTicker();
    expect(colTransform()).toBe("translateY(0px)");
    act(() => { jest.advanceTimersByTime(3000); });
    await act(async () => { await flush(); });
    expect(colTransform()).toBe(`translateY(-14px)`);
    // hover 暂停
    act(() => fireEvent.pointerEnter(node("agent-plan-ticker")!));
    act(() => { jest.advanceTimersByTime(6000); });
    await act(async () => { await flush(); });
    expect(colTransform()).toBe(`translateY(-14px)`);
    // 离开续播
    act(() => fireEvent.pointerLeave(node("agent-plan-ticker")!));
    act(() => { jest.advanceTimersByTime(3000); });
    await act(async () => { await flush(); });
    expect(colTransform()).toBe(`translateY(-28px)`);
    // 点击摘要开合不受 hover 影响
    act(() => fireEvent.click(page.queryByTestId("agent-plan-banner")!));
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("true");
  });

  test("相位按帧序键控：plan 内容更新（帧数不变）不重置播放相位", async () => {
    const { bridge } = await mountTicker();
    act(() => { jest.advanceTimersByTime(3000); });
    await act(async () => { await flush(); });
    expect(colTransform()).toBe("translateY(-14px)");
    // 主计划当前项标题变化（帧数不变）：todo_* 工具事件权威刷新投影
    const updated: TodoFile = { ...PLAN, groups: [{ id: "g-1", title: "交付", todos: [
      { id: "t-2", title: "改了标题的进行项", status: "in_progress", origin: "user" },
      { id: "t-4", title: "评审", status: "pending", origin: "agent" },
    ] }] };
    await act(async () => {
      bridge.pushLine(JSON.stringify({
        type: "tool_execution_end", toolCallId: "tc-todo", toolName: "todo_update",
        result: { content: [{ type: "text", text: "x" }], details: { plan: updated } }, isError: false, durationMs: 1,
      }));
      await flush();
    });
    // 相位不复位（仍 -14px），内容已更新
    expect(colTransform()).toBe("translateY(-14px)");
    expect(node("agent-frame-main")!.textContent).toContain("改了标题的进行项");
  });

  test("单 working 静态（不自动播）；无 working 静态摘要", async () => {
    // 单 working：主计划全 done（不 working）+ 单 running sub
    await mountTicker([RUN_A1], PLAN_ALL_DONE);
    expect(node("agent-plan-ticker")).not.toBeNull();
    const before = colTransform();
    act(() => { jest.advanceTimersByTime(6000); });
    await act(async () => { await flush(); });
    expect(colTransform()).toBe(before); // 单帧不推进
    cleanup(); jest.useRealTimers(); resetStore();
    // 无 working：主全 done + 无 running sub → 静态摘要 + 绿点
    const b2 = new FakeSessionBridge(SESSION, "/tmp");
    await bind(b2, { plan: PLAN_ALL_DONE, runs: [RUNS[2]!] });
    const p2 = render(<Harness />);
    expect(p2.queryByTestId("agent-plan-done")).not.toBeNull();
    expect(p2.queryByTestId("agent-plan-spinner")).toBeNull();
    expect(node("agent-plan-static")!.textContent).toContain("全部完成 1/1");
    expect(node("agent-plan-ticker")).toBeNull();
  });

  test("reduceMotion：不自动播（静态最近活动帧）、无过渡", async () => {
    reducedMotion.value = true;
    await mountTicker();
    const col = node("agent-plan-ticker-col") as HTMLElement;
    expect(col.style.transition).toBe("");
    const before = colTransform();
    act(() => { jest.advanceTimersByTime(9000); });
    await act(async () => { await flush(); });
    expect(colTransform()).toBe(before);
    // 帧列仍在（静态呈现最近活动帧），spinner 停帧
    expect(node("agent-plan-ticker")).not.toBeNull();
  });

  test("spinner 任一 working 即转；多 Agent 态标题两 chip「运行 n/m」「主任务 a/b」取代旧聚合", async () => {
    await mountTicker();
    expect(node("agent-plan-spinner")).not.toBeNull();
    // 旧聚合退役（✔ 定稿：两 chip 取代 n/m · ⠹k）
    expect(node("agent-plan-agg")).toBeNull();
    // 主 PLAN in_progress → 主 running 计 1 + 两 running sub = 3；名册全体 = 2 sub + 主 = 3
    const run = node("agent-plan-run-chip")!;
    expect(run.textContent).toContain("运行 3/3");
    expect(run.getAttribute("title")).toContain("正在运行的 agents");
    expect(run.getAttribute("aria-label")).toContain("正在运行的 agents");
    // 主任务：PLAN done 1 / total 4
    const main = node("agent-plan-main-chip")!;
    expect(main.textContent).toContain("主任务 1/4");
    expect(main.getAttribute("aria-label")).toContain("主 Agent 已完成任务数");
  });

  test("单 Agent 态（无子 agent）标题保留旧聚合 n/m，两 chip 不渲染", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    expect(node("agent-plan-agg")!.textContent).toContain("1/4");
    expect(node("agent-plan-run-chip")).toBeNull();
    expect(node("agent-plan-main-chip")).toBeNull();
  });
});

describe("展开体分组与组级开合", () => {
  async function mountOpen(runs: SubagentRun[] = RUNS, plan: TodoFile = PLAN) {
    const opened: string[][] = [];
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan, runs });
    const page = render(<Harness initialOpen opened={opened} />);
    return { bridge, opened, page };
  }

  test("主 Agent 恒首（Pi Agent literal）；running 升序、settled 最新在前默认收起", async () => {
    await mountOpen();
    const groups = Array.from(document.body.querySelectorAll("[data-testid^=agent-group-]")).map(
      (el) => el.getAttribute("data-testid")!.replace("agent-group-", ""),
    );
    expect(groups[0]).toBe("main");
    expect(node("agent-head-main")!.textContent).toContain("Pi Agent");
    // 在飞（queued+running）startedAt 升序：run-q(50) → run-r(100)
    expect(groups.indexOf("run-q")).toBeLessThan(groups.indexOf("run-r"));
    // 落定最新在前：run-i(230) → run-a(220) → run-f(210) → run-s(200)
    const finished = groups.filter((g) => ["run-s", "run-f", "run-a", "run-i"].includes(g));
    expect(finished).toEqual(["run-i", "run-a", "run-f", "run-s"]);
    // ✔ 多 Agent 态首次展开仅到 agents 级：全组默认收起（todos 须二次展开）
    expect(node("subplan-item-run-r-s-2")).toBeNull();
    expect(node("subplan-item-run-s-d-1")).toBeNull();
  });

  test("组开合 = 组级 local signal：点落定组头展开，再点收起；节开合仍单值风琴", async () => {
    const { page } = await mountOpen();
    expect(node("subplan-item-run-s-d-1")).toBeNull();
    act(() => fireEvent.click(node("agent-head-run-s")!));
    expect(node("subplan-item-run-s-d-1")).not.toBeNull();
    act(() => fireEvent.click(node("agent-caret-run-s")!));
    expect(node("subplan-item-run-s-d-1")).toBeNull();
    // 节摘要点击收整节（风琴单值归 store/dock）
    act(() => fireEvent.click(page.queryByTestId("agent-plan-banner")!));
    expect(node("agent-group-main")).toBeNull();
  });

  test("组头元素同构：狐獴 + 名 bold + 摘录 tooltip + verdict + chip + progress + ↗ + 中止 + caret", async () => {
    await mountOpen();
    const head = node("agent-head-run-r")!;
    expect(head.querySelector("svg")).not.toBeNull(); // 狐獴
    expect(head.textContent).toContain("worker");
    const excerpt = head.querySelector("[title]") as HTMLElement;
    expect(head.textContent).toContain("查一下入口");
    expect(node("subagent-chip-run-r")).not.toBeNull();
    expect(node("agent-prog-run-r")!.textContent).toBe("1/3");
    expect(node("subagent-mirror-run-r")).not.toBeNull();
    expect(node("subagent-abort-run-r")).not.toBeNull();
    expect(node("agent-caret-run-r")).not.toBeNull();
    // settled verdict 在组头
    expect(node("agent-verdict-run-s")!.textContent).toContain("pass");
    // 主组无 ↗、无中止
    expect(node("subagent-mirror-main")).toBeNull();
    expect(node("subagent-abort-main")).toBeNull();
    expect(excerpt).not.toBeNull();
  });

  test("无 plan 投影 → progress 0/0（tooltip 该运行无计划项）", async () => {
    await mountOpen();
    expect(node("agent-prog-run-q")!.textContent).toBe("0/0");
    expect(node("agent-prog-run-q")!.getAttribute("title")).toContain("无计划项");
  });
});

describe("六态去文本化 chip + 狐獴状态映射", () => {
  test("chip 去文本但 tooltip/aria 保留六态文案（a11y/SC 不回归）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge);
    render(<Harness initialOpen />);
    const labels: Record<string, string> = {
      "run-q": "排队中", "run-r": "运行中", "run-s": "已交付",
      "run-f": "失败", "run-a": "已停止", "run-i": "已中断",
    };
    for (const [runId, label] of Object.entries(labels)) {
      const chip = node(`subagent-chip-${runId}`)!;
      expect(chip.getAttribute("aria-label")).toBe(label);
      expect(chip.getAttribute("title")).toBe(label);
      // 去文本：chip 不渲染状态文案（仅图标——braille/○/⊘ 符号或 ✓/✕ SVG）
      expect(chip.textContent).not.toContain(label);
    }
  });

  test("狐獴状态映射照 README：working→thinking/settled→happy/failed→dead/aborted·interrupted→sleepy/queued→default", () => {
    expect(mascotState("running")).toBe("thinking");
    expect(mascotState("settled")).toBe("happy");
    expect(mascotState("failed")).toBe("dead");
    expect(mascotState("aborted")).toBe("sleepy");
    expect(mascotState("interrupted")).toBe("sleepy");
    expect(mascotState("queued")).toBe("default");
  });

  test("主 Agent 同映射：在飞 thinking、全完成 happy（多 Agent 态才有主组头）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: PLAN, runs: [RUN_A1] });
    const { container } = render(<Harness initialOpen />);
    // 主组头狐獴存在（状态映射由 mascotState 单测覆盖，这里验主组也画狐獴）
    expect(node("agent-head-main")!.querySelector("svg")).not.toBeNull();
    cleanup(); resetStore();
    const b2 = new FakeSessionBridge(SESSION, "/tmp");
    await bind(b2, { plan: PLAN_ALL_DONE, runs: [RUNS[2]!] });
    render(<Harness initialOpen />);
    expect(node("agent-head-main")!.querySelector("svg")).not.toBeNull();
    expect(container).not.toBeNull();
  });
});

describe("↗ 镜像入口与三分交互（§7）", () => {
  async function mountOpen(runs: SubagentRun[] = RUNS) {
    const opened: string[][] = [];
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { runs });
    render(<Harness initialOpen opened={opened} />);
    return { bridge, opened };
  }

  test("↗ 开/聚焦只读镜像页签：递 captainId/runId/task；同 run 单实例（宿主幂等），页面每次点击都递", async () => {
    const { opened, bridge } = await mountOpen();
    act(() => fireEvent.click(node("subagent-mirror-run-r")!));
    expect(opened).toEqual([[SESSION, "run-r", "查一下入口"]]);
    expect(bridge.sent.some((l) => JSON.parse(l).type === "_zu/subagents/transcript")).toBe(false);
    act(() => fireEvent.click(node("subagent-mirror-run-r")!));
    expect(opened).toHaveLength(2); // 单实例归宿主 focus-or-create，页面如实再递
    const mirror = node("subagent-mirror-run-r")!;
    expect(mirror.getAttribute("role")).toBe("button");
    expect(mirror.getAttribute("aria-label")).toContain("打开只读镜像页签");
    expect(mirror.getAttribute("title")).toContain("打开只读镜像页签");
  });

  test("组头主体/caret = 组开合，不误开页签；↗ 键盘可达", async () => {
    const { opened } = await mountOpen();
    act(() => fireEvent.click(node("agent-head-run-s")!));
    expect(opened).toHaveLength(0); // 开合不开页签
    expect(node("subplan-item-run-s-d-1")).not.toBeNull();
    act(() => fireEvent.click(node("agent-caret-run-s")!));
    expect(opened).toHaveLength(0);
    const mirror = node("subagent-mirror-run-s")!;
    expect(mirror.getAttribute("tabindex")).toBe("0");
    act(() => fireEvent.keyDown(mirror, { key: "Enter" }));
    expect(opened).toEqual([[SESSION, "run-s", "查一下入口"]]);
  });

  test("中止方点独立不冒泡：点中止不开页签、不收合组；带 execution 上桥、在途不重发", async () => {
    const { bridge, opened } = await mountOpen();
    const abortLines = () => bridge.sent.filter((l) => JSON.parse(l).type === "_zu/subagents/abort");
    act(() => fireEvent.click(node("agent-head-run-r")!)); // ✔ 默认收起：先二次展开
    expect(node("subplan-item-run-r-s-2")).not.toBeNull();
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(abortLines()).toHaveLength(1);
    expect(JSON.parse(abortLines()[0]!)).toMatchObject({ runId: "run-r", execution: "exec-r" });
    expect(opened).toHaveLength(0); // 不冒泡开页签
    expect(node("subplan-item-run-r-s-2")).not.toBeNull(); // 组仍展开（不收合）
    expect(node("subagent-abort-run-r")!.getAttribute("aria-disabled")).toBe("true");
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(abortLines()).toHaveLength(1); // 在途不重发
  });

  test("中止只跟 stopControl 能力位：running 无能力位/错位不画钮；落定无钮", async () => {
    await mountOpen([...RUNS, RUN_ORPHAN, RUN_CROSS]);
    expect(node("subagent-abort-run-q")).not.toBeNull();
    expect(node("subagent-abort-run-r")).not.toBeNull();
    expect(node("subagent-abort-run-orphan")).toBeNull();
    expect(node("subagent-abort-run-cross")).toBeNull();
    expect(node("subagent-abort-run-s")).toBeNull();
    expect(node("subagent-chip-run-orphan")!.getAttribute("aria-label")).toBe("运行中");
  });

  test("no-plan 状态行 ↗ 同动作；settled 收起态组头仍有 ↗", async () => {
    const { opened } = await mountOpen();
    // run-q 无 plan → 展开后状态行 ↗（✔ 默认收起）
    act(() => fireEvent.click(node("agent-head-run-q")!));
    expect(node("subagent-noplan-run-q")).not.toBeNull();
    act(() => fireEvent.click(node("subagent-noplan-mirror-run-q")!));
    expect(opened).toEqual([[SESSION, "run-q", "查一下入口"]]);
    // run-s 落定默认收起，组头 ↗ 仍在
    expect(node("subplan-item-run-s-d-1")).toBeNull();
    expect(node("subagent-mirror-run-s")).not.toBeNull();
  });

  test("世代不匹配被拒：原因落安静行，不乐观改状态，在途门随结论放开", async () => {
    const { bridge } = await mountOpen();
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/abort")!;
    await act(async () => {
      bridge.pushLine(JSON.stringify({
        id: JSON.parse(line).id, type: "response", command: "_zu/subagents/abort",
        success: false, error: "stale execution for run run-r: expected exec-r, live exec-r2",
      }));
      await tick();
    });
    expect(node("subagent-op-failed")!.textContent).toContain("stale execution for run run-r");
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("运行中");
    expect(node("subagent-abort-run-r")!.getAttribute("aria-disabled")).toBeNull();
  });
});

describe("sub 组只读 + 无 plan 降级", () => {
  test("sub plan 投影勾选不可点（防跨会话误写）：无 role=button、点击不发 write", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge);
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-head-run-r")!)); // ✔ 默认收起：先二次展开
    const tog = node("subplan-toggle-run-r-s-2")!;
    expect(tog.getAttribute("role")).not.toBe("button");
    expect(tog.getAttribute("aria-checked")).toBe("false");
    const before = bridge.sent.filter((l) => JSON.parse(l).type === "_zu/todos/write").length;
    act(() => fireEvent.click(tog));
    expect(bridge.sent.filter((l) => JSON.parse(l).type === "_zu/todos/write")).toHaveLength(before);
    // 只读行无 promote/remove
    expect(node("subplan-item-run-r-s-2")!.querySelector("[data-testid^=plan-promote]")).toBeNull();
    expect(node("subplan-item-run-r-s-2")!.querySelector("[data-testid^=plan-remove]")).toBeNull();
    // 只读计划结构在（散件道 + 组）
    expect(node("subplan-item-run-r-s-1")).not.toBeNull();
    expect(node("subplan-group-run-r-sg-1")).not.toBeNull();
  });

  test("无 plan 投影 → 状态行「时长 · 摘录 ↗」（running 与 settled 都降级）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge);
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-head-run-q")!)); // ✔ 默认收起：先二次展开
    const line = node("subagent-noplan-run-q")!;
    expect(line.textContent).toContain("s"); // 时长
    expect(line.textContent).toContain("查一下入口"); // 摘录回退任务
    expect(node("subagent-noplan-mirror-run-q")).not.toBeNull();
    expect(node("subplan-item-run-q-s-1")).toBeNull();
    // 落定无 plan 也降级（展开后）
    act(() => fireEvent.click(node("agent-head-run-f")!));
    expect(node("subagent-noplan-run-f")).not.toBeNull();
  });

  test("终态 run 带 plan 投影：settled 组展开显示终态进度 3/3", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge);
    render(<Harness initialOpen />);
    expect(node("agent-prog-run-s")!.textContent).toBe("3/3");
    act(() => fireEvent.click(node("agent-head-run-s")!));
    expect(node("subplan-item-run-s-d-1")).not.toBeNull();
    expect(node("subplan-toggle-run-s-d-1")!.getAttribute("aria-checked")).toBe("true");
  });
});

describe("主 plan 编辑能力守恒（原 PlanPanel 内迁）", () => {
  async function mountOpen(plan: TodoFile = PLAN) {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan, runs: [] });
    render(<Harness initialOpen />);
    return bridge;
  }

  test("勾选发 update op；应答的计划回画（无乐观补丁）；再点重开", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-toggle-t-4")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "update", id: "t-4", status: "done" } });
    expect(node("plan-toggle-t-4")!.getAttribute("aria-checked")).toBe("false");
    const after: TodoFile = { ...PLAN, groups: [{ id: "g-1", title: "交付", todos: [
      PLAN.groups[0]!.todos[0]!, { ...PLAN.groups[0]!.todos[1]!, status: "done", verification: "看过" },
    ] }] };
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: after }); await tick(); });
    expect(node("plan-toggle-t-4")!.getAttribute("aria-checked")).toBe("true");
    act(() => fireEvent.click(node("plan-toggle-t-4")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "update", id: "t-4", status: "pending" } });
  });

  test("promote 与 remove 各发各的 op；promote 应答让草稿进组（入口消失）", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "promote", id: "t-3" } });
    act(() => fireEvent.click(node("plan-remove-t-1")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "remove", id: "t-1" } });
    const after: TodoFile = { v: 1, todos: [PLAN.todos[0]!], groups: [...PLAN.groups, { id: "g-2", title: "散件草稿", todos: [{ ...PLAN.todos[1]!, status: "pending" }] }] };
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: after }); await tick(); });
    expect(node("plan-item-t-3")).not.toBeNull();
    expect(node("plan-promote-t-3")).toBeNull();
    expect(node("plan-group-g-2")).not.toBeNull();
  });

  test("添加：+ 钮与回车都发 add op（origin user），草稿清空；+ 钮 tooltip 全文案", async () => {
    const bridge = await mountOpen();
    expect(node("plan-add")!.getAttribute("title")).toContain("添加计划项");
    expect(node("plan-add")!.getAttribute("aria-label")).toContain("添加计划项");
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "  新的步骤  " } }));
    act(() => fireEvent.click(node("plan-add")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "新的步骤", origin: "user" } });
    expect((node("plan-add-input") as HTMLInputElement).value).toBe("");
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "回车加的" } }));
    act(() => fireEvent.keyDown(node("plan-add-input")!, { key: "Enter" }));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "回车加的", origin: "user" } });
  });

  test("user 来源标记；写失败原因安静一行，成功即清", async () => {
    const bridge = await mountOpen();
    expect(node("plan-item-t-3")!.textContent).toContain("你添加的");
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    await act(async () => { respondFailure(bridge, "_zu/todos/write", "grouped-step"); await tick(); });
    expect(node("plan-op-failed")!.textContent).toContain("grouped-step");
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: PLAN }); await tick(); });
    expect(node("plan-op-failed")).toBeNull();
  });

  test("enabled false 给 faint 提示；全 done 折叠摘要常驻绿勾 + 全部完成 n/n", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: PLAN, enabled: false, runs: [] });
    const page = render(<Harness />);
    expect(page.queryByTestId("plan-banner-disabled")!.textContent).toContain("已关");
    cleanup(); resetStore();
    const b2 = new FakeSessionBridge(SESSION, "/tmp");
    await bind(b2, { plan: PLAN_ALL_DONE, runs: [] });
    const p2 = render(<Harness />);
    expect(p2.queryByTestId("agent-plan-done")).not.toBeNull();
    expect(p2.queryByTestId("agent-plan-banner")!.textContent).toContain("全部完成 1/1");
    // 收起态列表不在；点开完整列表回来（重开/删除/添加能力守恒）
    expect(node("plan-item-t-2")).toBeNull();
    act(() => fireEvent.click(p2.queryByTestId("agent-plan-banner")!));
    expect(node("plan-item-t-2")).not.toBeNull();
    expect(node("plan-remove-t-2")).not.toBeNull();
    expect(node("plan-add-input")).not.toBeNull();
  });
});

describe("底栏派发形（现 subagents 节派发形迁入）", () => {
  test("➤ 展开派发形；agent/task 原样上桥（trim），成功清空任务草稿；空白不发", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge);
    render(<Harness initialOpen />);
    expect(node("subagent-dispatch-agent")).toBeNull();
    expect(node("agent-dispatch-toggle")!.getAttribute("title")).toContain("派发子代理");
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    expect(node("subagent-dispatch-agent")).not.toBeNull();
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "  worker  " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "  修一下门禁  " } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    expect(JSON.parse(line)).toMatchObject({ agent: "worker", task: "修一下门禁" });
    expect((node("subagent-dispatch-task") as HTMLInputElement).value).toBe("");
    const before = bridge.sent.length;
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "   " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "任务" } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    expect(bridge.sent.length).toBe(before);
  });

  test("派发失败原因安静一行；名册动作失败与主 plan 写失败各行其道", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { runs: [] });
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "ghost" } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "任务" } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    await act(async () => {
      const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
      bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/subagents/dispatch", success: false, error: "unknown agent: ghost" }));
      await tick();
    });
    expect(node("subagent-op-failed")!.textContent).toContain("unknown agent: ghost");
  });
});

describe("双形态 + 树形挂接 + agent 身份色 + 呼吸（✔ 定稿）", () => {
  test("仅主 Agent 退化为 Plan todos：无组头平铺直达，无缩进引导容器", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    expect(node("agent-group-main")).toBeNull();
    expect(node("agent-head-main")).toBeNull();
    expect(node("plan-item-t-1")).not.toBeNull();
    expect(node("plan-flat")).not.toBeNull();
    expect(node("agent-tree-main")).toBeNull();
  });

  test("有子 agent 升级为 agents-plan_todos：主恒首、todos 二次展开、竖线引导容器", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    const groups = Array.from(document.body.querySelectorAll("[data-testid^=agent-group-]")).map(
      (el) => el.getAttribute("data-testid")!.replace("agent-group-", ""),
    );
    expect(groups[0]).toBe("main");
    // ✔ 默认收起：todos 不画；二次展开后树形容器在（含竖线引导 border-left）
    expect(node("plan-item-t-1")).toBeNull();
    act(() => fireEvent.click(node("agent-head-main")!));
    const tree = node("agent-tree-main")!;
    expect(node("plan-item-t-1")).not.toBeNull();
    expect((tree as HTMLElement).style.borderLeft).toContain("var(--line)");
    // 组标题微型行在（原 border-b 组头行的紧凑化，testID 守恒）
    expect(node("plan-group-g-1")).not.toBeNull();
  });

  test("agent 身份色：主 0、子按 startedAt 升序；组头挂 --agent-h/--agent-s 变量", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: EMPTY_PLAN, runs: [RUN_A1, RUN_A2] });
    render(<Harness initialOpen />);
    const styleOf = (id: string) => (node(`agent-group-${id}`) as HTMLElement).getAttribute("style") ?? "";
    expect(styleOf("main")).toContain("--agent-h");
    expect(styleOf("run-a1")).toContain("--agent-s");
    // 主 0 / 子 1、2：色相彼此不同（startedAt 100/200 升序分配）
    expect(styleOf("main")).not.toBe(styleOf("run-a1"));
    expect(styleOf("run-a1")).not.toBe(styleOf("run-a2"));
    // 组头名着色引用（AGENT_COLOR = hsl(var(--agent-h) …)）
    expect(node("agent-head-main")!.textContent).toContain("Pi Agent");
  });

  test("狐獴着身份色走 CSS：stroke 恒 currentColor，tint 落 style.color（展示属性吃不了 var()）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: EMPTY_PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    const svg = node("agent-head-main")!.querySelector("svg")!;
    // tint 是 hsl(var(--agent-h) …)：只有 CSS 属性（style.color）能解析 var()，
    // 写成展示属性 stroke="var(...)" 会被忽略并回落到 none（狐獴整个隐形）；
    // 早期就这么踩过，故两件一起断言（只查 svg 存在盖不住这类退化）。
    expect(svg.style.color).toContain("var(--agent-h)");
    expect(svg.style.color).toContain("var(--agent-shift)");
    expect(svg.querySelector("g")?.getAttribute("stroke")).toBe("currentColor");
  });

  test("running 狐獴呼吸动画：running 挂 pulse、settled 不挂；reduceMotion 关停", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: EMPTY_PLAN, runs: [RUN_A1, RUNS[2]!] });
    render(<Harness initialOpen />);
    expect((node("agent-pulse-run-a1") as HTMLElement).style.animation).toContain("pulse");
    expect((node("agent-pulse-run-s") as HTMLElement).style.animation).toBe("");
    cleanup(); resetStore();
    reducedMotion.value = true;
    const b2 = new FakeSessionBridge(SESSION, "/tmp");
    await bind(b2, { plan: EMPTY_PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    expect((node("agent-pulse-run-a1") as HTMLElement).style.animation).toBe("");
  });

  test("todo 三态图标守恒：done 绿底白勾 / in_progress 蓝点 / pending 空心（树形改造不动 PlanToggle）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp");
    await bind(bridge, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    // t-1 done：aria-checked=true 且有白勾 svg
    expect(node("plan-toggle-t-1")!.getAttribute("aria-checked")).toBe("true");
    expect(node("plan-toggle-t-1")!.querySelector("svg")).not.toBeNull();
    // t-2 in_progress：非 checked 但有蓝点（内部元素）
    expect(node("plan-toggle-t-2")!.getAttribute("aria-checked")).toBe("false");
    expect(node("plan-toggle-t-2")!.children.length).toBeGreaterThan(0);
    // t-4 pending：空心（无内部元素）
    expect(node("plan-toggle-t-4")!.children.length).toBe(0);
  });
});

describe("mascot 打包清单断言（资产进 CMake/QRC）", () => {
  test("全五态 meerkat SVG 登记进 CMakeLists.txt 的 brand-mascot 段", async () => {
    const cmake = await Bun.file(join(import.meta.dir, "..", "..", "..", "CMakeLists.txt")).text();
    const block = cmake.slice(cmake.indexOf('qt_add_resources(Steer "brand-mascot"'));
    const end = block.indexOf(")");
    const segment = block.slice(0, end);
    for (const name of ["meerkat-default", "meerkat-thinking", "meerkat-happy", "meerkat-dead", "meerkat-sleepy"]) {
      expect(segment).toContain(`resources/brand/mascot/${name}.svg`);
    }
  });
});
