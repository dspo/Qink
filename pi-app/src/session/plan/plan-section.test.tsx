/**
 * 合并计划节的组件测试（v1 的 agent-plan-section.test.tsx 逐条移植到 v2 组件）：
 * 出场谓词（可操作会话节头常驻）、空态常驻（从零 add / 投影未到 / todos 关闭 /
 * 只读镜像）、折叠摘要 ticker（帧序/暂停/reduceMotion/单帧静态/全完成绿点）、
 * 聚合、展开体分组（主恒首/running 升序/已完成收纳「查看更多」后最新在前；
 * 默认开合：主与在飞开、落定收，已交付 sub 不显示 todos）、组头元素同构（左
 * caret + Bot/BotCheck 图标 + 名 + 摘录 + 状态文字 + 进度）、头行状态文字六态
 * 可见、头行不挂 hover 提示、无 plan 的 run 不可展开、状态色统一（进行中蓝/完成
 * 绿/失败红）、↗ 镜像单实例与三分交互（组头开合不误开页签/中止不冒泡）、sub
 * 只读、主 plan 全部编辑能力、底栏添加/派发形、空态能力守恒、品牌狐獴资产打包
 * 清单断言。双形态（Plan todos ⇄ agents-plan_todos）、归属的画法（组间分隔线 +
 * 每 agent 一条状态色竖线贯到末条待办圆心）、两级层级（分组标题/二级缩进/引导
 * 线/二级竖线）、标题两 chip 统计、todo 三态 lucide 图标（Circle /
 * CircleChevronsRight / CircleCheckBig）的契约用例。happy-dom 无
 * 布局：像素级观感（线的像素位置/省略截断/垂直 slide 位移）留目视验收，不造假绿。
 */
import { afterEach, beforeEach, describe, expect, jest, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useSignal } from "@preact/signals-react";
import { join } from "node:path";
import type { SubagentRun, TodoFile } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../../bridge/fake";
import { bindBridge, loadSessionModels, resetStore, views } from "../../store/sessions";
import { useReactive } from "../../ui/reactive";
import { setLocale } from "../../ui/i18n";
import { composerFor, setComposerDispatchDraft } from "@/store/composer";
import { AgentPlanSection, agentPlanSectionVisible } from "./plan-section";
import { reducedMotion } from "../../ui/motion";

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
const clickFinishedToggle = (): void => {
  act(() => fireEvent.click(node("agent-finished-toggle")!));
};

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
/** 终态但未交付（failed 未 collected）带计划：收纳展开后仍可二次展开看自己的 todos */
const RUN_F_PLAN: SubagentRun = {
  ...RUN_BASE,
  runId: "run-fp",
  agent: "reviewer",
  task: "查一下失败的计划",
  status: "failed",
  settledAt: 240,
  verdict: "failed",
  output: "模型断了",
  execution: "exec-fp",
  plan: SUB_PLAN,
};

/** loadout 投影夹具：subagents 面给名单（items）与各模型的支持档，其余五面给空 */
const LOADOUT_FACE = { available: [], items: [], removed: [], locked: [] };
function loadoutData() {
  const subagents = { ...LOADOUT_FACE, available: ["scout", "worker"], items: ["scout", "worker"] };
  return {
    editable: false,
    faces: {
      context: LOADOUT_FACE,
      skills: LOADOUT_FACE,
      tools: LOADOUT_FACE,
      mcps: LOADOUT_FACE,
      extensions: LOADOUT_FACE,
      subagents: { ...subagents, overrides: {}, levels: { "anthropic/claude-x": ["low", "medium", "high"] } },
    },
  };
}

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

/** 把视图的 readOnly 翻转（快照 get_state 的事实落视图后的效果；sessionReadOnly 是它的派生） */
function setReadOnly(value: boolean): void {
  const view = views.value[SESSION]!;
  views.value = { ...views.value, [SESSION]: { ...view, readOnly: value } };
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

/** 多 Agent 态展开挂载（默认名册 + 主计划），openSheet 递记录器 */
async function mountOpenGroups(runs: SubagentRun[] = RUNS, plan: TodoFile = PLAN) {
  const opened: string[][] = [];
  const bridge = new FakeSessionBridge(SESSION);
  await bind(bridge, { plan, runs });
  render(<Harness initialOpen opened={opened} />);
  return { bridge, opened };
}

beforeEach(() => { resetStore(); setLocale("zh-CN"); reducedMotion.value = false; });
afterEach(() => { cleanup(); setLocale("zh-CN"); reducedMotion.value = false; jest.useRealTimers(); });

describe("出场谓词（可操作会话节头常驻）", () => {
  test("常驻：无论清单空不空、投影到没到，出场都真；条目与名册不再决定节头生死", async () => {
    // 两清单全空且收起 → 节头仍在（派发/追加待办的唯一常驻入口不缺席）
    const b3 = new FakeSessionBridge(SESSION);
    await bind(b3, { plan: EMPTY_PLAN, runs: [] });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    cleanup(); resetStore();
    // 投影未到（enabled unknown / 名册缺席）→ 节头仍在，等投影落地补内容
    const b4 = new FakeSessionBridge(SESSION);
    bindBridge(b4);
    respond(b4, "get_state", STATE_DATA); respond(b4, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    cleanup(); resetStore();
    // 仅 plan 有条目（无名册）
    const b1 = new FakeSessionBridge(SESSION);
    await bind(b1, { plan: PLAN, runs: [] });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    cleanup(); resetStore();
    // 仅 runs 非空（plan 空）
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: EMPTY_PLAN, runs: RUNS });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
  });

  test("只读镜像维持现状：投影缺席不画；旧谓词（条目 ∨ runs ∨ open）兜底", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, runs: [] });
    act(() => { setReadOnly(true); });
    // 镜像没有这些面（投影天然缺席）——收起不画
    expect(agentPlanSectionVisible(SESSION, false)).toBe(false);
    expect(agentPlanSectionVisible(SESSION, true)).toBe(true); // open 计入（旧谓词原文）
    // 回到可操作：同一状态重新可见
    act(() => { setReadOnly(false); });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    cleanup(); resetStore();
    // 有条目/有 runs 的镜像页（历史遗留投影）照旧画
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: PLAN, runs: RUNS });
    act(() => { setReadOnly(true); });
    expect(agentPlanSectionVisible(SESSION, false)).toBe(true);
    act(() => { setReadOnly(false); });
  });
});

describe("空态常驻（无待办也无子代理）", () => {
  test("节头常驻且可用：收起态有「+」与纸飞机、没有 0/0 假计数；收合不再退场", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, runs: [] });
    const page = render(<Harness />);
    // 常驻节头：收起态也在，两个写入口都在节头上
    expect(page.queryByTestId("agent-plan-banner")).not.toBeNull();
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("false");
    expect(node("plan-add-toggle")).not.toBeNull();
    expect(node("agent-dispatch-toggle")).not.toBeNull();
    // 空态不画假计数
    expect(node("agent-plan-agg")).toBeNull();
    // 没有常驻表单：两个写入口都是按需展开的内联编辑器
    expect(node("plan-add-input")).toBeNull();
    expect(node("subagent-dispatch")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("agent-plan-banner")!));
    expect(node("agent-plan-empty")).not.toBeNull(); // 展开体：一句诚实话
    // 点节头里的钮不冒泡到摘要行——节不会因此收起
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("true");
    // 收合：体随开合卸载，节头退场已成历史——它现在常驻
    act(() => fireEvent.click(page.queryByTestId("agent-plan-banner")!));
    expect(page.queryByTestId("agent-plan-banner")).not.toBeNull();
    expect(node("agent-plan-empty")).toBeNull();
  });

  test("空态「+」真的可用：收着先展开节、从零 add 落盘、条目上平铺", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, runs: [] });
    const page = render(<Harness />);
    act(() => fireEvent.click(node("plan-add-toggle")!));
    // 节收着时点「+」：先把节展开，编辑器跟着出来（点了没反应是失信）
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("true");
    const input = node("plan-add-input") as HTMLTextAreaElement;
    expect(input).not.toBeNull();
    act(() => fireEvent.change(input, { target: { value: "第一条待办" } }));
    act(() => fireEvent.keyDown(input, { key: "Enter", metaKey: true }));
    // 从零 add：计划文件还没有，add 就是建计划的那个 op
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "第一条待办", origin: "user" } });
    const seeded: TodoFile = { v: 1, todos: [{ id: "t-1", title: "第一条待办", status: "pending", origin: "user" }], groups: [] };
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: seeded }); await tick(); });
    expect(node("plan-item-t-1")).not.toBeNull();
    expect(node("plan-add-input")).toBeNull(); // 全部落定收编辑器
    expect(node("agent-plan-empty")).toBeNull(); // 清单非空，空态话让位
  });

  test("投影未到：节头先画（纸飞机可用），「+」等 list 应答才画", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA); respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    const page = render(<Harness />);
    expect(page.queryByTestId("agent-plan-banner")).not.toBeNull();
    expect(node("agent-dispatch-toggle")).not.toBeNull();
    // 通道未知（enabled unknown）：「+」不画，等投影落地补齐——节头先到不撒谎
    expect(node("plan-add-toggle")).toBeNull();
    // 纸飞机照常开节与委派面板
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("true");
    expect(node("subagent-dispatch")).not.toBeNull();
    await act(async () => { respond(bridge, "_zu/todos/list", { enabled: true, plan: EMPTY_PLAN }); await tick(); });
    expect(node("plan-add-toggle")).not.toBeNull(); // 内容补齐
    // 收掉面板：空态一句话接棒（编辑器开着时它让位）
    act(() => fireEvent.click(node("subagent-dispatch-cancel")!));
    expect(node("subagent-dispatch")).toBeNull();
    expect(node("agent-plan-empty")).not.toBeNull();
  });

  test("todos 扩展被关（enabled false）：通道仍在，「+」照常可加；有项时 faint 徽标", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, enabled: false, runs: [] });
    render(<Harness />);
    // 入口诚实：通道活着（`_zu/todos/*` 与扩展无关），「+」照画、点了真的能加
    expect(node("plan-add-toggle")).not.toBeNull();
    act(() => fireEvent.click(node("plan-add-toggle")!));
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "关着也能记" } }));
    act(() => fireEvent.click(node("plan-add")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "关着也能记", origin: "user" } });
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: PLAN }); await tick(); });
    expect(node("plan-item-t-1")).not.toBeNull();
    expect(node("plan-banner-disabled")!.textContent).toContain("已关");
  });
});

describe("折叠摘要 ticker", () => {
  /** 多 working 挂载（主 PLAN in_progress + 两 running sub），fake timers 驱动帧 */
  async function mountTicker(runs: SubagentRun[] = [RUN_A1, RUN_A2], plan: TodoFile = PLAN) {
    jest.useFakeTimers();
    const bridge = new FakeSessionBridge(SESSION);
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

  test("单向循环：末帧之后继续从下往上接回第一帧（经第一帧的克隆无过渡跳回），全程不倒退；暂停打断在克隆帧上也能接上", async () => {
    await mountTicker(); // 三帧：main、run-a1、run-a2
    const col = node("agent-plan-ticker-col") as HTMLElement;
    const step = async (ms: number) => {
      act(() => { jest.advanceTimersByTime(ms); });
      await act(async () => { await flush(); });
    };
    expect(colTransform()).toBe("translateY(0px)");
    await step(3000);
    expect(colTransform()).toBe("translateY(-14px)");
    await step(3000);
    expect(colTransform()).toBe("translateY(-28px)");
    // 末帧之后：位移继续变负——第一帧的克隆从下方接进来，方向不变
    await step(3000);
    expect(colTransform()).toBe("translateY(-42px)");
    expect(node("agent-frame-main-loop")).not.toBeNull();
    // 过渡走完：无过渡地跳回第一帧本体（两个位置画面相同，跳回看不出来）
    await step(260);
    expect(colTransform()).toBe("translateY(0px)");
    expect(col.style.transition).toBe("");
    // 下一拍恢复过渡，继续往上
    await step(3000);
    expect(colTransform()).toBe("translateY(-14px)");
    expect(col.style.transition).toContain("200ms");
    // 再走到克隆帧时暂停（跳回被打断）：续播后先回到第一帧，再继续往上。
    // 少走 100ms：停在克隆帧刚到位、跳回的计时器还没到点的那一刻
    await step(5900);
    expect(colTransform()).toBe("translateY(-42px)");
    act(() => fireEvent.pointerEnter(node("agent-plan-ticker")!));
    await step(1000);
    expect(colTransform()).toBe("translateY(-42px)");
    act(() => fireEvent.pointerLeave(node("agent-plan-ticker")!));
    await step(3000);
    expect(colTransform()).toBe("translateY(0px)");
    await step(3000);
    expect(colTransform()).toBe("translateY(-14px)");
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
    const b2 = new FakeSessionBridge(SESSION);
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
    // 旧聚合退役：两 chip 取代 n/m · ⠹k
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
    const bridge = new FakeSessionBridge(SESSION);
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
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan, runs });
    const page = render(<Harness initialOpen opened={opened} />);
    return { bridge, opened, page };
  }

  test("主 Agent 恒首（Pi Agent literal）；在飞升序；已完成收纳在「查看更多」后（最新在前），二次展开才见组行", async () => {
    await mountOpen();
    const groupIds = (scope: ParentNode = document.body) =>
      Array.from(scope.querySelectorAll("[data-testid^=agent-group-]")).map(
        (el) => el.getAttribute("data-testid")!.replace("agent-group-", ""),
      );
    expect(groupIds()[0]).toBe("main");
    expect(node("agent-head-main")!.textContent).toContain("Pi Agent");
    // 在飞（queued+running）startedAt 升序：run-q(50) → run-r(100)
    expect(groupIds()).toEqual(["main", "run-q", "run-r"]);
    // 已完成默认收纳：组行不在 DOM，只出「查看更多」开关与计数
    expect(node("agent-finished-toggle")).not.toBeNull();
    expect(node("agent-finished-toggle")!.getAttribute("aria-expanded")).toBe("false");
    expect(node("agent-finished-toggle")!.textContent).toContain("查看更多已完成的子代理");
    expect(node("agent-finished-count")!.textContent).toBe("4");
    for (const id of ["run-s", "run-f", "run-a", "run-i"]) expect(node(`agent-group-${id}`)).toBeNull();
    // 一次展开后才见已完成 sub，最新在前（run-i 230 → run-a 220 → run-f 210 → run-s 200）
    clickFinishedToggle();
    expect(node("agent-finished-toggle")!.getAttribute("aria-expanded")).toBe("true");
    expect(node("agent-finished-toggle")!.textContent).toContain("收起已完成的子代理");
    expect(groupIds(node("agent-finished-groups")!)).toEqual(["run-i", "run-a", "run-f", "run-s"]);
    // 默认开合：主组有计划项即开；在飞 sub（run-r）默认开；已完成组默认收
    expect(node("plan-item-t-1")).not.toBeNull();
    expect(node("subplan-item-run-r-s-2")).not.toBeNull();
    expect(node("subplan-tree-run-f")).toBeNull();
  });

  test("running 落定后收进「查看更多」；已交付 run 不显示 todos 与进度", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    expect(node("subplan-item-run-a1-s-2")).not.toBeNull(); // 在飞：默认开
    // 名册刷新（交付条目 → 重拉）→ run-a1 落定并交付
    await act(async () => {
      bridge.pushLine(JSON.stringify({
        type: "entry_appended",
        entry: { type: "custom", customType: "zu.delivery", data: { runId: "run-a1", status: "settled" } },
      }));
      await tick();
    });
    await act(async () => {
      respond(bridge, "_zu/subagents/list", { runs: [{ ...RUN_A1, status: "settled", settledAt: 300, collected: true }] });
      await tick();
    });
    // 在飞区不再有它；进入已完成收纳
    expect(node("subagent-chip-run-a1")).toBeNull();
    expect(node("agent-finished-toggle")).not.toBeNull();
    expect(node("agent-finished-count")!.textContent).toBe("1");
    clickFinishedToggle();
    expect(node("subagent-chip-run-a1")!.textContent).toContain("已交付");
    // 已交付：不画 caret / tree / 进度
    expect(node("agent-caret-run-a1")).toBeNull();
    expect(node("subplan-tree-run-a1")).toBeNull();
    expect(node("subplan-item-run-a1-s-2")).toBeNull();
    expect(node("agent-prog-run-a1")).toBeNull();
  });

  test("已完成区二次展开：组行默认收，点头行展开 todos，再点收起；节开合仍单值风琴", async () => {
    const { page } = await mountOpen([RUN_F_PLAN]);
    expect(node("agent-group-run-fp")).toBeNull();
    clickFinishedToggle();
    expect(node("subplan-tree-run-fp")).toBeNull();
    act(() => fireEvent.click(node("agent-head-run-fp")!));
    expect(node("subplan-item-run-fp-s-2")).not.toBeNull();
    act(() => fireEvent.click(node("agent-caret-run-fp")!));
    expect(node("subplan-item-run-fp-s-2")).toBeNull();
    // 节摘要点击收整节（风琴单值归 store/dock）
    act(() => fireEvent.click(page.queryByTestId("agent-plan-banner")!));
    expect(node("agent-group-main")).toBeNull();
  });

  test("组头元素同构：左 caret + agent 图标 + 名 + 摘录 + 状态文字 + 进度 + ↗ + 中止；头行不挂 title", async () => {
    await mountOpen();
    const head = node("agent-head-run-r")!;
    expect(head.querySelector("[data-agent-icon=bot]")).not.toBeNull();
    expect(head.textContent).toContain("worker");
    expect(head.textContent).toContain("查一下入口");
    expect(node("subagent-chip-run-r")!.textContent).toContain("运行中");
    expect(node("agent-prog-run-r")!.textContent).toBe("1/3");
    expect(node("subagent-mirror-run-r")).not.toBeNull();
    expect(node("subagent-abort-run-r")).not.toBeNull();
    // caret 在头行内（开合钮的一部分，点击经冒泡到头行）
    expect(head.contains(node("agent-caret-run-r"))).toBe(true);
    // hover 提示词退役：头行里带 title 的只有「+」/ ↗ / 中止三个纯图标动作钮（它们在
    // 头行内，但点击与键盘都截停冒泡——见「三分交互」）
    expect(head.hasAttribute("title")).toBe(false);
    expect(Array.from(head.querySelectorAll("[title]")).map((el) => el.getAttribute("data-testid"))).toEqual([
      "agent-add-run-r",
      "subagent-mirror-run-r",
      "subagent-abort-run-r",
    ]);
    // verdict 的原文不再上头行（状态文字承担；全文在镜像页签）
    expect(node("agent-verdict-run-s")).toBeNull();
    // 主组无 ↗、无中止
    expect(node("subagent-mirror-main")).toBeNull();
    expect(node("subagent-abort-main")).toBeNull();
  });

  test("展开体里的原生 title 只在纯图标动作钮上（+ / ↗ / 中止 / 提升 / 删除），内容元素一律没有", async () => {
    await mountOpen();
    const titled = Array.from(node("agent-groups")!.querySelectorAll("[title]")).map(
      (el) => el.getAttribute("data-testid") ?? "",
    );
    expect(titled.length).toBeGreaterThan(0);
    for (const testID of titled) expect(/^(agent-add|subagent-mirror|subagent-abort|plan-promote|plan-remove)-/.test(testID)).toBe(true);
  });

  test("无 plan 投影的 run：不可展开——无 caret、头行不是按钮、无进度；↗ / 中止仍在头行", async () => {
    await mountOpen();
    expect(node("agent-head-run-q")!.textContent).toContain("查一下入口"); // 任务摘录在头行
    expect(node("agent-prog-run-q")).toBeNull();
    expect(node("agent-caret-run-q")).toBeNull();
    expect(node("agent-head-run-q")!.getAttribute("role")).toBeNull();
    expect(node("agent-head-run-q")!.getAttribute("aria-expanded")).toBeNull();
    expect(node("subagent-mirror-run-q")).not.toBeNull();
    expect(node("subagent-abort-run-q")).not.toBeNull();
    act(() => fireEvent.click(node("agent-head-run-q")!));
    expect(node("subplan-tree-run-q")).toBeNull();
  });
});

describe("头行状态文字 + 图标/状态色", () => {
  test("状态文字六态可见（不只靠颜色/图标）：textContent 与 aria-label 同文，data-status 标状态，不挂 title", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    clickFinishedToggle();
    const labels: Record<string, [string, string]> = {
      "run-q": ["queued", "排队中"], "run-r": ["running", "运行中"], "run-s": ["settled", "已交付"],
      "run-f": ["failed", "失败"], "run-a": ["aborted", "已停止"], "run-i": ["interrupted", "已中断"],
    };
    for (const [runId, [status, label]] of Object.entries(labels)) {
      const chip = node(`subagent-chip-${runId}`)!;
      expect(chip.getAttribute("aria-label")).toBe(label);
      expect(chip.textContent).toContain(label);
      expect(chip.getAttribute("data-status")).toBe(status);
      expect(chip.getAttribute("title")).toBeNull();
    }
    // 只有在飞的带活时长；落定的安静
    expect(node("subagent-chip-run-r")!.textContent).toMatch(/^运行中\d/);
    expect(node("subagent-chip-run-q")!.textContent).toBe("排队中");
    expect(node("subagent-chip-run-s")!.textContent).toBe("已交付");
  });

  test("agent 图标与状态色：Bot 进行中蓝/排队安静/失败红，BotCheck 完成绿", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    clickFinishedToggle();
    const iconOf = (id: string) => node(`agent-head-${id}`)!.querySelector("[data-agent-icon]")!;
    expect(iconOf("run-q").getAttribute("data-agent-icon")).toBe("bot");
    expect(iconOf("run-q").className).toContain("text-muted-foreground");
    expect(iconOf("run-r").getAttribute("data-agent-icon")).toBe("bot");
    expect(iconOf("run-r").className).toContain("text-info");
    expect(iconOf("run-s").getAttribute("data-agent-icon")).toBe("bot-check");
    expect(iconOf("run-s").className).toContain("text-success");
    expect(iconOf("run-f").getAttribute("data-agent-icon")).toBe("bot");
    expect(iconOf("run-f").className).toContain("text-destructive");
    expect(iconOf("run-a").getAttribute("data-agent-icon")).toBe("bot");
    expect(iconOf("run-a").className).toContain("text-muted-foreground");
  });

  test("主 Agent 同映射：在飞 Bot 蓝、全完成 BotCheck 绿（多 Agent 态才有主组头）；状态文字是主 Agent 的三态", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    const icon = node("agent-head-main")!.querySelector("[data-agent-icon]")!;
    expect(icon.getAttribute("data-agent-icon")).toBe("bot");
    expect(icon.className).toContain("text-info");
    expect(node("agent-chip-main")!.textContent).toBe("运行中");
    cleanup(); resetStore();
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: PLAN_ALL_DONE, runs: [RUNS[2]!] });
    render(<Harness initialOpen />);
    const doneIcon = node("agent-head-main")!.querySelector("[data-agent-icon]")!;
    expect(doneIcon.getAttribute("data-agent-icon")).toBe("bot-check");
    expect(doneIcon.className).toContain("text-success");
    expect(node("agent-chip-main")!.textContent).toBe("全部完成");
    expect(node("agent-prog-main")!.textContent).toBe("1/1");
  });

  test("主 Agent 空闲不借用名册的「排队中」", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    // 有待办、无进行项、不在流式 → idle
    const idle: TodoFile = { v: 1, todos: [{ id: "t-9", title: "待办", status: "pending", origin: "agent" }], groups: [] };
    await bind(bridge, { plan: idle, runs: [RUNS[2]!] });
    render(<Harness initialOpen />);
    expect(node("agent-chip-main")!.textContent).toBe("空闲");
  });
});

describe("↗ 镜像入口与三分交互", () => {
  async function mountOpen(runs: SubagentRun[] = RUNS) {
    const opened: string[][] = [];
    const bridge = new FakeSessionBridge(SESSION);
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

  test("↗ 的键盘激活同样不冒泡：Enter 开页签、不开合组", async () => {
    const { opened } = await mountOpen([RUN_F_PLAN]);
    clickFinishedToggle();
    expect(node("subplan-tree-run-fp")).toBeNull(); // run-fp 收着
    act(() => fireEvent.keyDown(node("subagent-mirror-run-fp")!, { key: "Enter" }));
    expect(opened).toEqual([[SESSION, "run-fp", "查一下失败的计划"]]);
    expect(node("subplan-tree-run-fp")).toBeNull(); // 仍收着（冒泡会把组点开）
  });

  test("组头主体/caret = 组开合，不误开页签；↗ 键盘可达", async () => {
    const { opened } = await mountOpen([RUN_F_PLAN]);
    clickFinishedToggle();
    act(() => fireEvent.click(node("agent-head-run-fp")!));
    expect(opened).toHaveLength(0); // 开合不开页签
    expect(node("subplan-tree-run-fp")).not.toBeNull();
    act(() => fireEvent.click(node("agent-caret-run-fp")!));
    expect(opened).toHaveLength(0);
    const mirror = node("subagent-mirror-run-fp")!;
    expect(mirror.getAttribute("tabindex")).toBe("0");
    act(() => fireEvent.keyDown(mirror, { key: "Enter" }));
    expect(opened).toEqual([[SESSION, "run-fp", "查一下失败的计划"]]);
  });

  test("中止方点独立不冒泡：点中止不开页签、不收合组；带 execution 上桥、在途不重发", async () => {
    const { bridge, opened } = await mountOpen();
    const abortLines = () => bridge.sent.filter((l) => JSON.parse(l).type === "_zu/subagents/abort");
    // run-r 在飞：组默认开着（无需先点开）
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

  test("无 plan 的 run 只有头行 ↗，同动作；已完成收纳展开后组头也有 ↗", async () => {
    const { opened } = await mountOpen();
    // run-q 无 plan：不画计划体，↗ 在头行
    expect(node("subplan-tree-run-q")).toBeNull();
    act(() => fireEvent.click(node("subagent-mirror-run-q")!));
    expect(opened).toEqual([[SESSION, "run-q", "查一下入口"]]);
    // run-s 在已完成收纳里：未展开时不在 DOM，一次展开后组头 ↗ 仍在（已交付无树）
    expect(node("subagent-mirror-run-s")).toBeNull();
    clickFinishedToggle();
    expect(node("subplan-tree-run-s")).toBeNull();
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
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    const tog = node("subplan-toggle-run-r-s-2")!; // run-r 在飞：组默认开着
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

  test("无 plan 投影：不画计划体，任务摘录与时长都在头行（running 带活时长，settled 安静）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    expect(node("agent-head-run-q")!.textContent).toContain("排队中");
    expect(node("agent-head-run-q")!.textContent).toContain("查一下入口");
    expect(node("subplan-tree-run-q")).toBeNull();
    // 落定无 plan 同样只有头行（在已完成收纳里，展开后可见）
    clickFinishedToggle();
    expect(node("subplan-tree-run-f")).toBeNull();
    expect(node("subagent-chip-run-f")!.textContent).toBe("失败");
  });

  test("终态未交付 run 带 plan 投影：收纳展开后可再展开看进度；已交付的不显示 todos", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { runs: [RUN_F_PLAN, { ...RUN_F_PLAN, runId: "run-fc", collected: true }, RUNS[2]!] });
    render(<Harness initialOpen />);
    clickFinishedToggle();
    // 已交付（settled / collected）：无进度、无 caret、无树
    for (const id of ["run-s", "run-fc"]) {
      expect(node(`agent-prog-${id}`)).toBeNull();
      expect(node(`agent-caret-${id}`)).toBeNull();
      expect(node(`subplan-tree-${id}`)).toBeNull();
    }
    // 未交付 failed（未 collected）：进度在、可二次展开看自己的 todos
    expect(node("agent-prog-run-fp")!.textContent).toBe("1/3");
    act(() => fireEvent.click(node("agent-head-run-fp")!));
    expect(node("subplan-tree-run-fp")).not.toBeNull();
    expect(node("subplan-item-run-fp-s-1")).not.toBeNull();
    expect(node("subplan-toggle-run-fp-s-2")!.getAttribute("aria-checked")).toBe("false");
  });
});

describe("主 plan 编辑能力守恒（原 PlanPanel 内迁）", () => {
  async function mountOpen(plan: TodoFile = PLAN) {
    const bridge = new FakeSessionBridge(SESSION);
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

  test("追加待办：多行文本每行一条、逐条上桥；全部落定才清草稿收编辑器；普通 Enter 换行", async () => {
    const bridge = await mountOpen();
    // 没有常驻表单：「+」在节头（平铺形态没有 agent 头行），点了才出编辑器
    expect(node("plan-add-input")).toBeNull();
    expect(node("plan-add-toggle")!.getAttribute("title")).toContain("添加计划项");
    expect(node("plan-add-toggle")!.getAttribute("aria-label")).toContain("添加计划项");
    act(() => fireEvent.click(node("plan-add-toggle")!));
    const input = node("plan-add-input") as HTMLTextAreaElement;
    act(() => fireEvent.change(input, { target: { value: "  第一条  \n\n 第二条 " } }));
    // 普通 Enter 是换行，不提交
    act(() => fireEvent.keyDown(input, { key: "Enter" }));
    expect(bridge.sent.filter((l) => JSON.parse(l).type === "_zu/todos/write")).toHaveLength(0);
    // ⌘Enter 提交：逐条上桥
    act(() => fireEvent.keyDown(input, { key: "Enter", metaKey: true }));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "第一条", origin: "user" } });
    expect(node("plan-add-input")).not.toBeNull(); // 第二条还没落定
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: PLAN }); await tick(); });
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "第二条", origin: "user" } });
    // 全部落定前草稿不动（中途失败不丢用户的话）
    expect((node("plan-add-input") as HTMLTextAreaElement).value).toBe("  第一条  \n\n 第二条 ");
    await act(async () => { respond(bridge, "_zu/todos/write", { plan: PLAN }); await tick(); });
    expect(node("plan-add-input")).toBeNull(); // 编辑器收起
    act(() => fireEvent.click(node("plan-add-toggle")!));
    expect((node("plan-add-input") as HTMLTextAreaElement).value).toBe(""); // 草稿已清
  });

  test("追加中途失败即停：后面的行不再发，原因安静一行，草稿与编辑器都留着", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-add-toggle")!));
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "甲\n乙" } }));
    act(() => fireEvent.click(node("plan-add")!)); // 「添加」钮与 ⌘Enter 同一条道
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "甲", origin: "user" } });
    await act(async () => { respondFailure(bridge, "_zu/todos/write", "plan-locked"); await tick(); });
    expect(bridge.sent.filter((l) => JSON.parse(l).type === "_zu/todos/write")).toHaveLength(1);
    expect(node("plan-op-failed")!.textContent).toContain("plan-locked");
    expect((node("plan-add-input") as HTMLTextAreaElement).value).toBe("甲\n乙");
  });

  test("取消收起编辑器、不清草稿；Ctrl+Enter 在非 mac 上同样提交", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-add-toggle")!));
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "丙" } }));
    act(() => fireEvent.click(node("plan-add-cancel")!));
    expect(node("plan-add-input")).toBeNull();
    act(() => fireEvent.click(node("plan-add-toggle")!));
    expect((node("plan-add-input") as HTMLTextAreaElement).value).toBe("丙");
    act(() => fireEvent.keyDown(node("plan-add-input")!, { key: "Enter", ctrlKey: true }));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "丙", origin: "user" } });
  });

  test("Esc 收起编辑器（同「取消」，草稿留着）；输入法组合期间的 Esc 不拦", async () => {
    await mountOpen();
    act(() => fireEvent.click(node("plan-add-toggle")!));
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "丁" } }));
    act(() => fireEvent.keyDown(node("plan-add-input")!, { key: "Escape", isComposing: true }));
    expect(node("plan-add-input")).not.toBeNull();
    act(() => fireEvent.keyDown(node("plan-add-input")!, { key: "Escape" }));
    expect(node("plan-add-input")).toBeNull();
    act(() => fireEvent.click(node("plan-add-toggle")!));
    expect((node("plan-add-input") as HTMLTextAreaElement).value).toBe("丁");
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
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, enabled: false, runs: [] });
    const page = render(<Harness />);
    expect(page.queryByTestId("plan-banner-disabled")!.textContent).toContain("已关");
    cleanup(); resetStore();
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: PLAN_ALL_DONE, runs: [] });
    const p2 = render(<Harness />);
    expect(p2.queryByTestId("agent-plan-done")).not.toBeNull();
    expect(p2.queryByTestId("agent-plan-banner")!.textContent).toContain("全部完成 1/1");
    // 收起态列表不在；点开完整列表回来（重开/删除/添加能力守恒）
    expect(node("plan-item-t-2")).toBeNull();
    act(() => fireEvent.click(p2.queryByTestId("agent-plan-banner")!));
    expect(node("plan-item-t-2")).not.toBeNull();
    expect(node("plan-remove-t-2")).not.toBeNull();
    expect(node("plan-add-input")).toBeNull(); // 没有常驻表单
    act(() => fireEvent.click(node("plan-add-toggle")!));
    expect(node("plan-add-input")).not.toBeNull();
  });
});

describe("委派面板（节头纸飞机展开；没有常驻表单）", () => {
  test("纸飞机展开/收起面板；节收着时先展开节；点它不冒泡到摘要行", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    const page = render(<Harness />);
    expect(node("subagent-dispatch")).toBeNull();
    expect(node("agent-dispatch-toggle")!.getAttribute("title")).toContain("派发子代理");
    expect(node("agent-dispatch-toggle")!.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    // 节本来收着：点纸飞机先把节展开，面板跟着出来
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("true");
    expect(node("subagent-dispatch")).not.toBeNull();
    expect(node("agent-dispatch-toggle")!.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    expect(node("subagent-dispatch")).toBeNull(); // 面板收起
    expect(page.queryByTestId("agent-plan-banner")!.getAttribute("aria-expanded")).toBe("true"); // 节没被带走
  });

  test("面板紧挨节头：画在名册之前（列表长时不必滚到节底）；Esc 收起面板、草稿留着", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    const panel = node("subagent-dispatch")!;
    const groups = node("agent-groups")!;
    expect(panel.compareDocumentPosition(groups) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "事项" } }));
    act(() => fireEvent.keyDown(node("subagent-dispatch-task")!, { key: "Escape", isComposing: true }));
    expect(node("subagent-dispatch")).not.toBeNull();
    act(() => fireEvent.keyDown(node("subagent-dispatch-task")!, { key: "Escape" }));
    expect(node("subagent-dispatch")).toBeNull();
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    expect((node("subagent-dispatch-task") as HTMLTextAreaElement).value).toBe("事项");
  });

  test("agent/task 原样上桥（trim），成功后面板收起；空白不发；普通 Enter 换行", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    expect(node("subagent-dispatch-agent")).toBeNull(); // 面板没开：什么都不画
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    // 没有 loadout 投影（旧后端）：代理退回手输名字
    expect(node("subagent-dispatch-agent")!.tagName).toBe("INPUT");
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "  worker  " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "  修一下门禁\n第二行  " } }));
    expect(node("subagent-dispatch-send")!.getAttribute("disabled")).toBeNull();
    act(() => fireEvent.keyDown(node("subagent-dispatch-task")!, { key: "Enter" }));
    expect(bridge.sent.some((l) => JSON.parse(l).type === "_zu/subagents/dispatch")).toBe(false);
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    // 多行委托事项原样（只去首尾空白）上桥；没选模型/档位就不带键
    expect(JSON.parse(line)).toMatchObject({ agent: "worker", task: "修一下门禁\n第二行" });
    expect(JSON.parse(line)).not.toHaveProperty("model");
    expect(JSON.parse(line)).not.toHaveProperty("thinking");
    await act(async () => { respond(bridge, "_zu/subagents/dispatch", { run: RUNS[0] }); await tick(); });
    // 成功后重拉名册（照 abort 的纪律：成功只有重拉）
    await act(async () => { respond(bridge, "_zu/subagents/list", { runs: RUNS }); await tick(); });
    expect(node("subagent-dispatch")).toBeNull(); // 成功即收面板
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    expect((node("subagent-dispatch-task") as HTMLTextAreaElement).value).toBe(""); // 任务草稿已清
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "   " } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    expect(node("subagent-dispatch-send")!.getAttribute("disabled")).not.toBeNull(); // 空白不发
  });

  test("模型 / 档位选了就随派发上桥，「默认」不带键；档位选项随所选模型", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    // 两个下拉都在（多行委托事项之上）
    expect(node("subagent-dispatch-model")).not.toBeNull();
    expect(node("subagent-dispatch-thinking")).not.toBeNull();
    act(() => setComposerDispatchDraft(SESSION, { agent: "worker", task: "任务", model: "anthropic/claude-x", thinking: "high" }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    expect(JSON.parse(line)).toMatchObject({ agent: "worker", task: "任务", model: "anthropic/claude-x", thinking: "high" });
  });

  test("模型 / 档位选择器与 composer 同一套浮层交互：真点开菜单选条目，换不支持档位的模型档位复位「默认」", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    // levels 投影：claude-x 只支持 low/medium/high，acme/mini 只支持 off
    await act(async () => {
      const data = loadoutData();
      respond(bridge, "_zu/loadout/get", {
        ...data,
        faces: { ...data.faces, subagents: { ...data.faces.subagents, levels: { "anthropic/claude-x": ["low", "medium", "high"], "acme/mini": ["off"] } } },
      });
      await tick();
    });
    const page = render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    // 目录进 store（composer 打开过模型菜单后的同款状态）
    await act(async () => {
      void loadSessionModels(SESSION);
      await tick();
      respond(bridge, "_zu/providers/list", { providers: [{ id: "anthropic", name: "Anthropic" }, { id: "acme", name: "Acme" }] });
      respond(bridge, "get_available_models", {
        models: [
          { id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic", baseUrl: "", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192 },
          { id: "mini", name: "Mini", api: "openai-completions", provider: "acme", baseUrl: "", input: ["text"], cost: {}, contextWindow: 128000, maxTokens: 4096 },
        ],
      });
      await tick();
    });
    // 点开模型菜单 → 条目与 composer 页脚模型菜单同一份形状（provider 显示名 + id 的
    // 组头、模型名 +「id · 上下文」次行）→ 点一个模型条目：trigger 换成 composer 同款
    // 文案（provider 显示名 · 模型 id）、草稿是全名、菜单合上
    act(() => fireEvent.click(page.getByTestId("subagent-dispatch-model")!));
    await tick();
    expect(page.queryByTestId("subagent-dispatch-model-menu")).not.toBeNull();
    const claudeItem = page.getByTestId("subagent-dispatch-model-anthropic/claude-x")!;
    expect(claudeItem.textContent).toContain("Claude X");
    expect(claudeItem.textContent).toContain("claude-x · 200k");
    expect(page.getByTestId("subagent-dispatch-model-menu")!.textContent).toContain("Anthropic");
    act(() => fireEvent.click(claudeItem));
    await tick();
    expect(page.getByTestId("subagent-dispatch-model")!.textContent).toContain("Anthropic · claude-x");
    expect(composerFor(SESSION).dispatchModel).toBe("anthropic/claude-x");
    expect(page.queryByTestId("subagent-dispatch-model-menu")).toBeNull();
    // 档位菜单不带搜索框（几项的短列表），键盘道照常：当前项（默认）预高亮，方向键
    // 下移三格到 high（claude-x 支持档 low / medium / high）、Enter 确认
    act(() => fireEvent.click(page.getByTestId("subagent-dispatch-thinking")!));
    await tick();
    const thinkingMenu = page.getByTestId("subagent-dispatch-thinking-menu")!;
    expect(thinkingMenu.querySelector("[cmdk-input]")).toBeNull();
    expect(page.getByTestId("subagent-dispatch-thinking-default")!.getAttribute("data-selected")).toBe("true");
    const thinkingRoot = thinkingMenu.querySelector("[cmdk-root]")!;
    for (let step = 0; step < 3; step++) {
      act(() => fireEvent.keyDown(thinkingRoot, { key: "ArrowDown" }));
      await tick();
    }
    expect(page.getByTestId("subagent-dispatch-thinking-high")!.getAttribute("data-selected")).toBe("true");
    act(() => fireEvent.keyDown(thinkingRoot, { key: "Enter" }));
    await tick();
    expect(page.getByTestId("subagent-dispatch-thinking")!.textContent).toContain("high");
    expect(composerFor(SESSION).dispatchThinking).toBe("high");
    expect(page.queryByTestId("subagent-dispatch-thinking-menu")).toBeNull();
    // 换成 acme/mini（只支持 off）：档位草稿复位「默认」，trigger 不举着它不认的档位
    act(() => fireEvent.click(page.getByTestId("subagent-dispatch-model")!));
    await tick();
    act(() => fireEvent.click(page.getByTestId("subagent-dispatch-model-acme/mini")!));
    await tick();
    expect(page.getByTestId("subagent-dispatch-model")!.textContent).toContain("Acme · mini");
    expect(composerFor(SESSION).dispatchModel).toBe("acme/mini");
    expect(page.getByTestId("subagent-dispatch-thinking")!.textContent).toContain("默认");
    // 派发：覆写随上桥；「默认」不带键
    act(() => setComposerDispatchDraft(SESSION, { agent: "worker", task: "任务" }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    expect(JSON.parse(line)).toMatchObject({ agent: "worker", task: "任务", model: "acme/mini" });
    expect(JSON.parse(line)).not.toHaveProperty("thinking");
  });

  test("档位草稿与所选模型脱节时不上桥：模型不支持的档位不带键（支持的照常带）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    // levels 投影：claude-x 只支持 low/medium/high
    await act(async () => { respond(bridge, "_zu/loadout/get", loadoutData()); await tick(); });
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    act(() => setComposerDispatchDraft(SESSION, { agent: "worker", task: "任务", model: "anthropic/claude-x", thinking: "xhigh" }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const unsupported = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    expect(JSON.parse(unsupported)).toMatchObject({ model: "anthropic/claude-x" });
    expect(JSON.parse(unsupported)).not.toHaveProperty("thinking");
    await act(async () => {
      bridge.pushLine(JSON.stringify({ id: JSON.parse(unsupported).id, type: "response", command: "_zu/subagents/dispatch", success: true, data: { run: RUNS[0] } }));
      await tick();
    });
    await act(async () => { respond(bridge, "_zu/subagents/list", { runs: RUNS }); await tick(); });
    // 成功即收面板：再开一次。没有模型时回落扩展梯——xhigh 在七档里，照常上桥
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    act(() => setComposerDispatchDraft(SESSION, { task: "任务二", model: "", thinking: "xhigh" }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const fallback = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    expect(JSON.parse(fallback)).toMatchObject({ task: "任务二", thinking: "xhigh" });
    expect(JSON.parse(fallback)).not.toHaveProperty("model");
  });

  test("有 loadout 投影：代理是下拉（可委派的代理名单），模型按 provider 分组", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge);
    await act(async () => { respond(bridge, "_zu/loadout/get", loadoutData()); await tick(); });
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    // 有名单就走 Select（trigger 不是 input）；名单 = subagents 面里生效的那些
    expect(node("subagent-dispatch-agent")!.tagName).not.toBe("INPUT");
    // 没选过代理时替用户选名单头一个：开面板 → 写事项 → 派发
    expect(node("subagent-dispatch-agent")!.textContent).toContain("scout");
    act(() => setComposerDispatchDraft(SESSION, { task: "任务" }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
    expect(JSON.parse(line)).toMatchObject({ agent: "scout", task: "任务" });
  });

  test("派发失败原因安静一行（面板不收，草稿还在）；名册动作失败与主 plan 写失败各行其道", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { runs: [] });
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-dispatch-toggle")!));
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "ghost" } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "任务" } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    // 在途：「派发」钮禁用挡重复提交，委托事项还没清
    expect(node("subagent-dispatch-send")!.getAttribute("disabled")).not.toBeNull();
    expect((node("subagent-dispatch-task") as HTMLTextAreaElement).value).toBe("任务");
    await act(async () => {
      const line = bridge.sent.findLast((c) => JSON.parse(c).type === "_zu/subagents/dispatch")!;
      bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/subagents/dispatch", success: false, error: "unknown agent: ghost" }));
      await tick();
    });
    expect(node("subagent-op-failed")!.textContent).toContain("unknown agent: ghost");
    expect(node("subagent-dispatch")).not.toBeNull();
    expect((node("subagent-dispatch-agent") as HTMLInputElement).value).toBe("ghost");
    // 草稿都在、钮回来：改一改就能再发
    expect((node("subagent-dispatch-task") as HTMLTextAreaElement).value).toBe("任务");
    expect(node("subagent-dispatch-send")!.getAttribute("disabled")).toBeNull();
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    expect(bridge.sent.filter((c) => JSON.parse(c).type === "_zu/subagents/dispatch")).toHaveLength(2);
  });
});

describe("每个 agent 头行的「+」：往谁的计划里追加", () => {
  test("多 Agent 态：主组与在飞 sub 的头行有「+」，落定的没有；平铺形态的「+」在节头", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: RUNS });
    render(<Harness initialOpen />);
    expect(node("agent-add-main")).not.toBeNull();
    expect(node("agent-add-run-q")).not.toBeNull(); // 排队中
    expect(node("agent-add-run-r")).not.toBeNull(); // 运行中
    expect(node("agent-add-run-s")).toBeNull(); // 已交付：没有 future
    expect(node("agent-add-run-f")).toBeNull();
    expect(node("agent-add-main")!.getAttribute("title")).toContain("添加计划项");
    expect(node("plan-add-toggle")).toBeNull(); // 节头不再放主计划的「+」
    cleanup(); resetStore();
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    expect(node("agent-add-main")).toBeNull();
    expect(node("plan-add-toggle")).not.toBeNull();
  });

  test("点「+」开该组的编辑器（并展开该组），不冒泡开合、一次只开一个", async () => {
    await mountOpenGroups();
    // run-s 落定且默认收：没有「+」可点——用主组与在飞 sub 验
    act(() => fireEvent.click(node("agent-add-run-r")!));
    expect(node("subplan-add-input-run-r")).not.toBeNull();
    expect(node("plan-add-input")).toBeNull();
    expect(node("agent-head-run-r")!.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(node("agent-add-main")!));
    expect(node("plan-add-input")).not.toBeNull();
    expect(node("subplan-add-input-run-r")).toBeNull(); // 互斥
  });

  test("编辑器开着时收起该组：编辑器成为组内末行，竖线止于虚线圆；组展开时线穿过去接计划行", async () => {
    await mountOpenGroups();
    // 主组与在飞 sub 各验一遍（两处同型）
    const cases = [
      { group: "main", add: "agent-add-main", caret: "agent-caret-main", tree: "agent-tree-main" },
      { group: "run-r", add: "agent-add-run-r", caret: "agent-caret-run-r", tree: "subplan-tree-run-r" },
    ];
    for (const { group, add, caret, tree } of cases) {
      act(() => fireEvent.click(node(add)!));
      // 组内除头行那一段以外的竖线段，按文档序
      const segs = () =>
        Array.from(node(`agent-group-${group}`)!.querySelectorAll("[data-spine]"))
          .map((el) => el.getAttribute("data-spine"))
          .filter((kind) => kind !== "head");
      // 组展开：编辑器之后还有计划行，线穿过去
      expect(node(tree)).not.toBeNull();
      expect(segs()[0]).toBe("through");
      // 点组头 caret 收起：树体隐藏，编辑器成为组内末行——线止于虚线圆
      act(() => fireEvent.click(node(caret)!));
      expect(node(`agent-head-${group}`)!.getAttribute("aria-expanded")).toBe("false");
      expect(node(tree)).toBeNull();
      expect(segs()).toEqual(["end"]);
      // 再展开：树体回来，线又穿过去
      act(() => fireEvent.click(node(caret)!));
      expect(segs()[0]).toBe("through");
    }
  });

  test("在飞 sub 的「+」经 runId 写那条运行自己的计划，带期望世代；主组的「+」不带", async () => {
    const { bridge } = await mountOpenGroups();
    act(() => fireEvent.click(node("agent-add-run-r")!));
    act(() => fireEvent.change(node("subplan-add-input-run-r")!, { target: { value: "给 scout 追加的一条" } }));
    act(() => fireEvent.click(node("subplan-add-run-r")!));
    expect(lastWrite(bridge)).toMatchObject({ runId: "run-r", execution: "exec-r", op: { kind: "add", title: "给 scout 追加的一条", origin: "user" } });
    cleanup(); resetStore();
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: PLAN, runs: [RUNS[1]!] });
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-add-main")!));
    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "主计划的一条" } }));
    act(() => fireEvent.click(node("plan-add")!));
    const line = lastWrite(b2);
    expect(line).toMatchObject({ op: { kind: "add", title: "主计划的一条", origin: "user" } });
    expect(line).not.toHaveProperty("runId");
  });

  test("往落定的 run 写会被后端拒：原因落名册的安静失败行，编辑器与草稿留着", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    // 用一条「看着在飞、实则后端已落定」的行模拟竞态
    await bind(bridge, { plan: PLAN, runs: [RUNS[1]!] });
    render(<Harness initialOpen />);
    act(() => fireEvent.click(node("agent-add-run-r")!));
    act(() => fireEvent.change(node("subplan-add-input-run-r")!, { target: { value: "迟到的追加" } }));
    act(() => fireEvent.click(node("subplan-add-run-r")!));
    await act(async () => { respondFailure(bridge, "_zu/todos/write", "run is not live"); await tick(); });
    expect(node("subagent-op-failed")!.textContent).toContain("run is not live");
    expect(node("plan-op-failed")).toBeNull(); // 不串到主计划的失败行
    expect((node("subplan-add-input-run-r") as HTMLTextAreaElement).value).toBe("迟到的追加");
  });
});
describe("双形态 + 树形挂接 + 状态色 + 呼吸", () => {
  test("仅主 Agent 退化为 Plan todos：无 agent 组头，平铺直达（组内仍保留二级缩进）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    expect(node("agent-group-main")).toBeNull();
    expect(node("agent-head-main")).toBeNull();
    expect(node("plan-item-t-1")).not.toBeNull();
    expect(node("plan-flat")).not.toBeNull();
    expect(node("agent-tree-main")).toBeNull();
  });

  test("有子 agent 升级为 agents-plan_todos：主恒首、主组默认开；todos 挂在 agent 的状态色竖线上", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    const groups = Array.from(document.body.querySelectorAll("[data-testid^=agent-group-]")).map(
      (el) => el.getAttribute("data-testid")!.replace("agent-group-", ""),
    );
    expect(groups[0]).toBe("main");
    // 主组有计划项：展开节即见计划（与单 Agent 形态一致）
    const tree = node("agent-tree-main")!;
    expect(node("plan-item-t-1")).not.toBeNull();
    // 挂接容器的左缘 = agent 图标中心线（caret 槽 14 + 间距 6 + 半个图标 8）；每行
    // 自画一段状态色竖线（主 running → bg-info/35），末行只到圆心（data-spine=end）
    expect((tree as HTMLElement).style.marginLeft).toBe("28px");
    const segs = Array.from(tree.querySelectorAll("[data-spine]"));
    expect(segs.length).toBeGreaterThan(1);
    for (const seg of segs) expect(seg.className).toContain("bg-info/35");
    // 不再挂随机的身份色变量
    expect((node("agent-group-main") as HTMLElement).getAttribute("style") ?? "").not.toContain("--agent-h");
    expect(segs[segs.length - 1]!.getAttribute("data-spine")).toBe("end");
    expect(segs.filter((seg) => seg.getAttribute("data-spine") === "end")).toHaveLength(1);
    // 头行那一段：展开时才有
    expect(node("agent-group-main")!.querySelector('[data-spine="head"]')).not.toBeNull();
    // 待办图标骑线：圆心落在容器左缘（left = 负半径），圆底不透明遮线
    const toggle = node("plan-toggle-t-1") as HTMLElement;
    expect(toggle.style.left).toBe("-7px");
    expect(toggle.className).toContain("bg-background");
    expect(toggle.querySelector("[data-todo-icon=done]")!.className).toContain("text-success");
  });

  test("分隔线只在组与组之间：组根没有底边线，线由容器的 divide-y 画", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    expect(node("agent-groups")!.className).toContain("divide-y");
    for (const key of ["main", "run-a1"]) {
      const group = node(`agent-group-${key}`)!;
      expect(group.className).not.toContain("border-b");
      expect(group.className).not.toContain("border-t");
    }
    // 组是容器的直接子元素（divide-y 才落在它们之间）
    const kids = Array.from((node("agent-groups") as HTMLElement).children).map((el) => el.getAttribute("data-testid"));
    expect(kids).toEqual(["agent-group-main", "agent-group-run-a1"]);
  });

  test("agent 状态色统一：进行中蓝、完成绿（不再随机分配身份色）", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, runs: [RUN_A1, RUNS[2]!] });
    render(<Harness initialOpen />);
    // 在飞 running：图标/名字/竖线都走 info 蓝
    const headA1 = node("agent-head-run-a1")!;
    expect(headA1.querySelector("[data-agent-icon]")!.className).toContain("text-info");
    expect(headA1.querySelector(".font-semibold")!.className).toContain("text-info");
    const treeA1 = node("subplan-tree-run-a1")!;
    expect(treeA1.querySelector("[data-spine]")!.className).toContain("bg-info/35");
    // 已完成 settled：绿色 BotCheck + 绿色名字
    clickFinishedToggle();
    const headS = node("agent-head-run-s")!;
    expect(headS.querySelector("[data-agent-icon]")!.getAttribute("data-agent-icon")).toBe("bot-check");
    expect(headS.querySelector("[data-agent-icon]")!.className).toContain("text-success");
    expect(headS.querySelector(".font-semibold")!.className).toContain("text-success");
    // 组根不挂随机身份色变量
    for (const id of ["main", "run-a1", "run-s"]) {
      const style = (node(`agent-group-${id}`) as HTMLElement).getAttribute("style") ?? "";
      expect(style).not.toContain("--agent-h");
      expect(style).not.toContain("--agent-s");
      expect(style).not.toContain("--agent-spine");
    }
  });

  test("agent 图标是 lucide Bot/BotCheck（不再是狐獴）：无内联身份色", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    const icon = node("agent-head-run-a1")!.querySelector("[data-agent-icon]")!;
    expect(icon.getAttribute("data-agent-icon")).toBe("bot");
    expect(icon.getAttribute("class")).toMatch(/lucide-bot\b/);
    expect(icon.getAttribute("style")).toBeNull();
    expect(icon.getAttribute("class")).toContain("text-info");
  });

  test("running agent 图标呼吸动画：running 挂 breathe（globals.css 自声明的 keyframes）、settled 不挂；reduceMotion 关停", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: EMPTY_PLAN, runs: [RUN_A1, RUNS[2]!] });
    render(<Harness initialOpen />);
    clickFinishedToggle();
    expect((node("agent-pulse-run-a1") as HTMLElement).style.animation).toBe("breathe 1600ms ease-in-out infinite");
    expect((node("agent-pulse-run-s") as HTMLElement).style.animation).toBe("");
    cleanup(); resetStore();
    reducedMotion.value = true;
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: EMPTY_PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    expect((node("agent-pulse-run-a1") as HTMLElement).style.animation).toBe("");
  });

  test("todo 三态图标：pending=Circle / in_progress=蓝色 CircleChevronsRight / done=绿色 CircleCheckBig", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    await bind(bridge, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    const toggle = (id: string) => node(`plan-toggle-${id}`)!;
    // t-1 done：aria-checked=true，绿色 CircleCheckBig
    expect(toggle("t-1").getAttribute("aria-checked")).toBe("true");
    expect(toggle("t-1").querySelector("[data-todo-icon=done]")!.className).toContain("text-success");
    expect(toggle("t-1").querySelector("svg")!.getAttribute("class")).toMatch(/lucide-circle-check-big\b/);
    // t-2 in_progress：非 checked，蓝色 CircleChevronsRight
    expect(toggle("t-2").getAttribute("aria-checked")).toBe("false");
    expect(toggle("t-2").querySelector("[data-todo-icon=in-progress]")!.className).toContain("text-info");
    expect(toggle("t-2").querySelector("svg")!.getAttribute("class")).toMatch(/lucide-circle-chevrons-right\b/);
    // t-4 pending：淡色 Circle
    expect(toggle("t-4").querySelector("[data-todo-icon=pending]")!.className).toContain("text-faint");
    expect(toggle("t-4").querySelector("svg")!.getAttribute("class")).toMatch(/lucide-circle\b/);
    // 壳不再用实心绿底
    expect(toggle("t-1").className).not.toContain("bg-success");
  });

  test("两级层级：组标题更重并带进度/状态，组内条目二级缩进（平铺左边引导线 / 轨道二级竖线与分支）", async () => {
    const b1 = new FakeSessionBridge(SESSION);
    await bind(b1, { plan: PLAN, runs: [] });
    render(<Harness initialOpen />);
    const header = node("plan-group-g-1")!;
    expect(header.textContent).toContain("交付");
    expect(header.textContent).toContain("0/2");
    expect(header.textContent).toContain("进行中");
    expect(header.querySelector(".font-semibold")!.textContent).toBe("交付");
    const flatBody = node("plan-flat")!.querySelector("[data-group-body=g-1]")!;
    expect(flatBody.className).toContain("border-l");
    expect(flatBody.contains(node("plan-item-t-2"))).toBe(true);
    expect(flatBody.contains(node("plan-item-t-3"))).toBe(false); // 散件不混进组里
    cleanup(); resetStore();
    // 轨道形态：组内容缩进 14px，骑二级竖线；首条有主→子分支，末条二级竖线收尾
    const b2 = new FakeSessionBridge(SESSION);
    await bind(b2, { plan: PLAN, runs: [RUN_A1] });
    render(<Harness initialOpen />);
    const trackBody = node("agent-tree-main")!.querySelector("[data-group-body=g-1]") as HTMLElement;
    expect(trackBody.style.marginLeft).toBe("14px");
    const firstChild = node("plan-item-t-2")!;
    expect(firstChild.querySelector("[data-subspine]")).not.toBeNull();
    expect(firstChild.querySelector("[data-branch]")).not.toBeNull();
    expect((firstChild.querySelector("[data-spine]") as HTMLElement).style.left).toBe("-15px");
    expect(node("plan-item-t-4")!.querySelector("[data-subspine=end]")).not.toBeNull();
  });
});

describe("品牌狐獴资产打包清单（QML 终端占位/加载页用；agent 图标已改 lucide Bot）", () => {
  test("全五态 meerkat SVG 登记进 CMakeLists.txt 的 brand-mascot 段", async () => {
    const cmake = await Bun.file(join(import.meta.dir, "..", "..", "..", "..", "CMakeLists.txt")).text();
    const block = cmake.slice(cmake.indexOf('qt_add_resources(Steer "brand-mascot"'));
    const end = block.indexOf(")");
    const segment = block.slice(0, end);
    for (const name of ["meerkat-default", "meerkat-thinking", "meerkat-happy", "meerkat-dead", "meerkat-sleepy"]) {
      expect(segment).toContain(`resources/brand/mascot/${name}.svg`);
    }
  });
});
