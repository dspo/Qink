/**
 * 子代理节的组件测试（统一折叠节形态）：摘要有运行才画、点击开合展开体；
 * 展开体的六态 status chip（不只靠颜色）、中止钮只跟 stopControl 能力位走
 * （Q45：带世代的命令上桥、在途不重发、被拒原因落安静行）、行头直达只读页签
 * （openSheet 注入口，转录通道零消费者）、分区排序、手动派发。
 * 行语义沿 main 的名册设计；节形态/风琴/退场细化是本项目决定。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useSignal } from "@preact/signals-react";
import type { SubagentRun } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../bridge/fake";
import { SubagentSection } from "./composer/bars/subagents";
import { bindBridge, resetStore } from "../store/sessions";
import { useReactive } from "../ui/reactive";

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

const STATE_DATA = {
  model: {
    id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://example.invalid", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true,
  },
  thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all",
  sessionId: SESSION, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
};

const RUN_BASE = { captainId: SESSION, task: "查一下入口", startedAt: 100 };
/** Q45 夹具：在飞且可停的两行带世代与能力位；落定四行带世代不带能力位 */
const RUNS: SubagentRun[] = [
  { ...RUN_BASE, runId: "run-q", agent: "scout", status: "queued", execution: "exec-q", stopControl: { runId: "run-q", execution: "exec-q" } },
  { ...RUN_BASE, runId: "run-r", agent: "worker", status: "running", execution: "exec-r", stopControl: { runId: "run-r", execution: "exec-r" } },
  { ...RUN_BASE, runId: "run-s", agent: "planner", status: "settled", settledAt: 200, verdict: "pass", output: "方案在 docs/plan.md", collected: true, execution: "exec-s" },
  { ...RUN_BASE, runId: "run-f", agent: "reviewer", status: "failed", settledAt: 210, verdict: "failed", output: "模型断了", execution: "exec-f" },
  { ...RUN_BASE, runId: "run-a", agent: "scout", status: "aborted", settledAt: 220, verdict: "aborted", execution: "exec-a" },
  { ...RUN_BASE, runId: "run-i", agent: "worker", status: "interrupted", settledAt: 230, verdict: "interrupted", execution: "exec-i" },
] as SubagentRun[];
/** 反例（Q45）：running 但无能力位——不画钮 */
const RUN_ORPHAN: SubagentRun = { ...RUN_BASE, runId: "run-orphan", agent: "worker", status: "running", execution: "exec-orphan" };
/** 反例二：能力位 runId 与本行不同指——形状门整字段丢，不画钮 */
const RUN_CROSS: SubagentRun = {
  ...RUN_BASE, runId: "run-cross", agent: "worker", status: "running", execution: "exec-cross",
  stopControl: { runId: "run-somebody-else", execution: "exec-cross" },
};
const RUN_NEW: SubagentRun = {
  ...RUN_BASE, runId: "run-n", agent: "scout", status: "queued", execution: "exec-n",
  stopControl: { runId: "run-n", execution: "exec-n" },
};

async function bind(bridge: FakeSessionBridge, runs: SubagentRun[] = RUNS): Promise<void> {
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => { await tick(); });
  respond(bridge, "_zu/subagents/list", { runs });
  await act(async () => { await tick(); });
}

function node(testID: string): Element | null {
  return document.body.querySelector(`[data-testid=${testID}]`);
}

/** 开合受控的挂载壳（模拟 dock 的风琴消费方式）：摘要点击真的开合 */
function Harness(props: { initialOpen?: boolean; runs?: SubagentRun[]; opened?: string[][] }) {
  useReactive();
  const open = useSignal(props.initialOpen ?? false);
  return (
    <SubagentSection
      sessionId={SESSION}
      open={open.value}
      onToggle={() => (open.value = !open.value)}
      openSheet={(captainId, runId, title) => props.opened?.push([captainId, runId, title])}
    />
  );
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("SubagentSection 摘要", () => {
  test("有运行才画：空清单与无投影不画；数量与活动态就位", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, []);
    const page = render(<Harness />);
    expect(page.queryByTestId("subagent-banner")).toBeNull();
    cleanup();
    const bridge2 = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge2);
    const page2 = render(<Harness />);
    expect(page2.queryByTestId("subagent-banner")).not.toBeNull();
    expect(page2.queryByTestId("subagent-banner")!.textContent).toContain("6 个运行");
  });

  test("点击摘要开合展开体（原「开面板」语义退役）；再点收起", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge);
    const page = render(<Harness />);
    expect(node("subagent-run-run-r")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("subagent-banner")!));
    expect(node("subagent-run-run-r")).not.toBeNull();
    expect(node("subagent-dispatch-send")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("subagent-banner")!));
    expect(node("subagent-run-run-r")).toBeNull();
  });
});

describe("SubagentSection 展开体（main 名册行语义内迁）", () => {
  /** 挂展开体并递开页签记录器（外壳通道不靠 mock 全局现场） */
  async function mountOpen(runs: SubagentRun[] = RUNS): Promise<{ bridge: FakeSessionBridge; opened: string[][] }> {
    const opened: string[][] = [];
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, runs);
    render(<Harness initialOpen opened={opened} />);
    return { bridge, opened };
  }

  test("六态 status chip：文字与 aria-label 就位（不只靠颜色）", async () => {
    await mountOpen();
    const labels: Record<string, string> = {
      "run-q": "排队中", "run-r": "运行中", "run-s": "已交付",
      "run-f": "失败", "run-a": "已停止", "run-i": "已中断",
    };
    for (const [runId, label] of Object.entries(labels)) {
      const chip = node(`subagent-chip-${runId}`);
      expect(chip).not.toBeNull();
      expect(chip!.getAttribute("aria-label")).toBe(label);
      expect(chip!.textContent).toContain(label);
    }
  });

  test("Stop 只跟能力位走：running 无能力位不画钮；点击带 execution 上桥，在途不重发，权威重拉后收回", async () => {
    const { bridge } = await mountOpen([...RUNS, RUN_ORPHAN, RUN_CROSS]);
    expect(node("subagent-abort-run-q")).not.toBeNull();
    expect(node("subagent-abort-run-r")).not.toBeNull();
    expect(node("subagent-abort-run-s")).toBeNull();
    expect(node("subagent-abort-run-orphan")).toBeNull();
    expect(node("subagent-chip-run-orphan")!.getAttribute("aria-label")).toBe("运行中");
    expect(node("subagent-abort-run-cross")).toBeNull();
    expect(node("subagent-chip-run-cross")!.getAttribute("aria-label")).toBe("运行中");

    const abortLines = () => bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/abort");
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(abortLines()).toHaveLength(1);
    expect(JSON.parse(abortLines()[0]!)).toMatchObject({ type: "_zu/subagents/abort", runId: "run-r", execution: "exec-r" });
    expect(node("subagent-abort-run-r")!.getAttribute("aria-disabled")).toBe("true");
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(abortLines()).toHaveLength(1);
    respond(bridge, "_zu/subagents/abort", { runId: "run-r", status: "running" });
    await act(async () => { await tick(); });
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("运行中");
    respond(bridge, "_zu/subagents/list", {
      runs: [...RUNS, RUN_ORPHAN, RUN_CROSS].map((run) =>
        run.runId === "run-r" ? { ...run, status: "aborted", settledAt: 300, verdict: "aborted", stopControl: undefined } : run,
      ),
    });
    await act(async () => { await tick(); });
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("已停止");
    expect(node("subagent-abort-run-r")).toBeNull();
  });

  test("世代不匹配被拒：原因落安静行，不乐观改状态，在途门随结论放开", async () => {
    const { bridge } = await mountOpen();
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/abort");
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
    const before = bridge.sent.filter((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort").length;
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(bridge.sent.filter((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort")).toHaveLength(before + 1);
  });

  test("行头直达只读页签：递 captainId/runId/任务文本，不在节里展开转录", async () => {
    const { bridge, opened } = await mountOpen();
    act(() => fireEvent.click(node("subagent-head-run-r")!));
    expect(opened).toEqual([[SESSION, "run-r", "查一下入口"]]);
    expect(bridge.sent.some((line) => JSON.parse(line).type === "_zu/subagents/transcript")).toBe(false);
    expect(node("subagent-transcript-run-r")).toBeNull();
    act(() => fireEvent.click(node("subagent-head-run-r")!));
    expect(opened).toHaveLength(2);
    const head = node("subagent-head-run-r")!;
    expect(head.getAttribute("role")).toBe("button");
    expect(head.getAttribute("aria-label")).toContain("打开子代理会话");
    expect(head.getAttribute("aria-label")).toContain("run-r");
  });

  test("行头键盘可达：role=button 的 Enter/Space 同样开页签", async () => {
    const { opened } = await mountOpen();
    const head = node("subagent-head-run-s")!;
    expect(head.getAttribute("tabindex")).toBe("0");
    act(() => fireEvent.keyDown(head, { key: "Enter" }));
    act(() => fireEvent.keyDown(head, { key: " " }));
    expect(opened).toEqual([
      [SESSION, "run-s", "查一下入口"],
      [SESSION, "run-s", "查一下入口"],
    ]);
  });

  test("分区：运行中在前、startedAt 升序；已结束在后、最新在前；两区标题各就位", async () => {
    await mountOpen();
    expect(node("subagent-group-running")!.textContent).toContain("运行中");
    expect(node("subagent-group-finished")!.textContent).toContain("已结束");
    const order = Array.from(document.body.querySelectorAll("[data-testid^=subagent-run-]")).map(
      (el) => el.getAttribute("data-testid")!.replace("subagent-run-", ""),
    );
    expect(order).toEqual(["run-q", "run-r", "run-i", "run-a", "run-f", "run-s"]);
    const running = node("subagent-group-running")!;
    const finished = node("subagent-group-finished")!;
    expect(running.compareDocumentPosition(node("subagent-run-run-q")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(finished.compareDocumentPosition(node("subagent-run-run-i")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("空分区连标题不画：全在飞没有「已结束」，全落定没有「运行中」", async () => {
    await mountOpen(RUNS.filter((run) => run.status === "queued" || run.status === "running"));
    expect(node("subagent-group-running")).not.toBeNull();
    expect(node("subagent-group-finished")).toBeNull();
    cleanup();
    await mountOpen(RUNS.filter((run) => run.status !== "queued" && run.status !== "running"));
    expect(node("subagent-group-running")).toBeNull();
    expect(node("subagent-group-finished")).not.toBeNull();
  });

  test("settled 行的 verdict 在行内（单行密度，不新增摘要行）", async () => {
    await mountOpen();
    expect(node("subagent-run-run-s")!.textContent).toContain("pass");
    expect(node("subagent-head-run-s")!.textContent).toContain("查一下入口");
    expect(node("subagent-output-run-s")).toBeNull();
    expect(node("subagent-transcript-run-s")).toBeNull();
  });

  test("手动派发：agent/task 原样上桥（trim），成功清空任务草稿；空白不发", async () => {
    const { bridge } = await mountOpen();
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "  worker  " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "  修一下门禁  " } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/dispatch");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/dispatch");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/subagents/dispatch", agent: "worker", task: "修一下门禁" });
    expect((node("subagent-dispatch-task") as HTMLInputElement).value).toBe("");
    respond(bridge, "_zu/subagents/dispatch", { run: RUN_NEW });
    await act(async () => { await tick(); });
    respond(bridge, "_zu/subagents/list", { runs: [...RUNS, RUN_NEW] });
    await act(async () => { await tick(); });
    expect(node("subagent-run-run-n")).not.toBeNull();
    const before = bridge.sent.length;
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "   " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "任务" } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    expect(bridge.sent.length).toBe(before);
  });

  test("动作失败的原因安静一行；空名册画空态（展开着时清单清空节不退场）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, []);
    render(<SubagentSection sessionId={SESSION} open onToggle={() => {}} />);
    expect(node("subagent-empty")!.textContent).toContain("还没有子代理运行");
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "ghost" } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "任务" } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    await act(async () => {
      const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/dispatch");
      if (!line) throw new Error("桥上没有发出过 _zu/subagents/dispatch");
      bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/subagents/dispatch", success: false, error: "unknown agent: ghost" }));
      await tick();
    });
    expect(node("subagent-op-failed")!.textContent).toContain("unknown agent: ghost");
  });

  test("展开着时清单被清空：节保留（空态 + 派发形可用），收起后才退场", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge);
    const page = render(<Harness initialOpen />);
    expect(node("subagent-run-run-r")).not.toBeNull();
    // 权威刷新路径：zu.delivery 条目触发重拉（对已落定 id 重复应答会被忽略）
    act(() => bridge.pushLine(JSON.stringify({
      type: "entry_appended",
      entry: { type: "custom", id: "e-delivery", parentId: null, timestamp: "2026-11-27T00:00:03.000Z", customType: "zu.delivery", data: {} },
    })));
    await act(async () => { await tick(); });
    respond(bridge, "_zu/subagents/list", { runs: [] });
    await act(async () => { await tick(); });
    expect(node("subagent-empty")).not.toBeNull();
    expect(node("subagent-dispatch-send")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("subagent-banner")!));
    expect(page.queryByTestId("subagent-banner")).toBeNull();
  });
});
