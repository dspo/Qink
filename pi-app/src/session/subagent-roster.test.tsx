/**
 * 子代理名册的组件测试：横幅有运行才画、点击开面板、非模态（无遮罩）；面板
 * 的六态 status chip（不只靠颜色，读文字与 aria-label）、中止钮只在
 * queued/running、点行展开只读转录、settled 的 output/verdict、手动派发表单
 * 各发各的命令。命令断言的是桥上线上的 payload。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { SubagentRun } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../bridge/fake";
import { SubagentBanner, SubagentRoster, openSubagentPanel, subagentPanelSession } from "./subagent-roster";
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

const RUN_BASE = { captainId: SESSION, task: "查一下入口", startedAt: 100 };
const RUNS: SubagentRun[] = [
  { ...RUN_BASE, runId: "run-q", agent: "scout", status: "queued" },
  { ...RUN_BASE, runId: "run-r", agent: "worker", status: "running" },
  { ...RUN_BASE, runId: "run-s", agent: "planner", status: "settled", settledAt: 200, verdict: "pass", output: "方案在 docs/plan.md", collected: true },
  { ...RUN_BASE, runId: "run-f", agent: "reviewer", status: "failed", settledAt: 210, verdict: "failed", output: "模型断了" },
  { ...RUN_BASE, runId: "run-a", agent: "scout", status: "aborted", settledAt: 220, verdict: "aborted" },
  { ...RUN_BASE, runId: "run-i", agent: "worker", status: "interrupted", settledAt: 230, verdict: "interrupted" },
] as SubagentRun[];

/** 绑定桥并喂快照与名册应答（快照落定后 loadSubagents 的命令才上桥，顺序照启动序） */
async function bind(bridge: FakeSessionBridge, runs: SubagentRun[] = RUNS): Promise<void> {
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => {
    await tick();
  });
  respond(bridge, "_zu/subagents/list", { runs });
  await act(async () => {
    await tick();
  });
}

function node(testID: string): Element | null {
  return document.body.querySelector(`[data-testid=${testID}]`);
}

beforeEach(() => {
  resetStore();
  subagentPanelSession.value = null;
});
afterEach(() => {
  cleanup();
  subagentPanelSession.value = null;
});

describe("SubagentBanner", () => {
  test("有运行才画：空清单与无投影不画；数量与活动态就位", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    const page = render(<SubagentBanner sessionId={SESSION} />);
    await act(async () => {
      await tick();
    });
    // list 还没答：无投影不画
    expect(page.queryByTestId("subagent-banner")).toBeNull();
    await act(async () => {
      respond(bridge, "_zu/subagents/list", { runs: RUNS });
      await tick();
    });
    expect(page.queryByTestId("subagent-banner")).not.toBeNull();
    expect(page.queryByTestId("subagent-banner")!.textContent).toContain("6 个运行");

    const empty = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(empty, []);
    const page2 = render(<SubagentBanner sessionId={SESSION} />);
    expect(page2.queryByTestId("subagent-banner")).toBeNull();
  });

  test("点击横幅开面板；非模态（无遮罩）、面板自身关闭钮收起", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge);
    const page = render(
      <>
        <SubagentBanner sessionId={SESSION} />
        <SubagentRoster sessionId={SESSION} />
      </>,
    );
    expect(node("subagent-panel")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("subagent-banner")!));
    expect(node("subagent-panel")).not.toBeNull();
    // 非模态：没有遮罩/背板元素，面板开着不拦别人
    expect(node("subagent-backdrop")).toBeNull();
    // 六个运行行都在
    expect(node("subagent-run-run-r")).not.toBeNull();
    act(() => fireEvent.click(node("subagent-close")!));
    expect(node("subagent-panel")).toBeNull();
  });
});

describe("SubagentRoster", () => {
  async function mountOpen(runs: SubagentRun[] = RUNS): Promise<FakeSessionBridge> {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, runs);
    render(<SubagentRoster sessionId={SESSION} />);
    act(() => {
      openSubagentPanel(SESSION);
    });
    return bridge;
  }

  test("六态 status chip：文字与 aria-label 就位（不只靠颜色）", async () => {
    await mountOpen();
    const labels: Record<string, string> = {
      "run-q": "排队中",
      "run-r": "运行中",
      "run-s": "已交付",
      "run-f": "失败",
      "run-a": "已停止",
      "run-i": "已中断",
    };
    for (const [runId, label] of Object.entries(labels)) {
      const chip = node(`subagent-chip-${runId}`);
      expect(chip).not.toBeNull();
      expect(chip!.getAttribute("aria-label")).toBe(label);
      expect(chip!.textContent).toContain(label);
    }
  });

  test("中止钮只在 queued/running；点击发 _zu/subagents/abort，刷新应答回画", async () => {
    const bridge = await mountOpen();
    expect(node("subagent-abort-run-q")).not.toBeNull();
    expect(node("subagent-abort-run-r")).not.toBeNull();
    expect(node("subagent-abort-run-s")).toBeNull();
    expect(node("subagent-abort-run-f")).toBeNull();
    expect(node("subagent-abort-run-a")).toBeNull();
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/abort");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/subagents/abort", runId: "run-r" });
    // 应答 + 重拉的名册把 chip 回画成已停止（行还在，中止钮消失）
    respond(bridge, "_zu/subagents/abort", { runId: "run-r", status: "aborted" });
    await act(async () => {
      await tick();
    });
    respond(
      bridge,
      "_zu/subagents/list",
      { runs: RUNS.map((run) => (run.runId === "run-r" ? { ...run, status: "aborted", settledAt: 300, verdict: "aborted" } : run)) },
    );
    await act(async () => {
      await tick();
    });
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("已停止");
    expect(node("subagent-abort-run-r")).toBeNull();
  });

  test("点行头展开只读转录：发 transcript 命令，应答按 role 渲染", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("subagent-head-run-r")!));
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/transcript");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/transcript");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/subagents/transcript", runId: "run-r" });
    // loading 占位
    expect(node("subagent-transcript-loading")).not.toBeNull();
    await act(async () => {
      respond(bridge, "_zu/subagents/transcript", {
        run: RUNS[1],
        messages: [
          { role: "user", text: "查一下入口", at: 1 },
          { role: "assistant", text: "入口在 **src/app.ts**。" },
          { role: "toolResult", text: "grep: 3 处命中", at: 2 },
        ],
      });
      await tick();
    });
    expect(node("subagent-transcript-loading")).toBeNull();
    // user 是引用块；assistant 走 Markdown；toolResult 是紧凑行
    expect(node("subagent-transcript-user")!.textContent).toContain("查一下入口");
    expect(node("subagent-transcript-assistant")!.textContent).toContain("src/app.ts");
    expect(node("subagent-transcript-other")!.textContent).toContain("toolResult: grep: 3 处命中");
    // 再点同一行头：收起
    act(() => fireEvent.click(node("subagent-head-run-r")!));
    expect(node("subagent-transcript-run-r")).toBeNull();
  });

  test("转录失败的 error 安静一行；settled 行展开给 output 的 Markdown 与 verdict", async () => {
    const bridge = await mountOpen();
    // 失败的运行没有转录文件：error 原话安静展示
    act(() => fireEvent.click(node("subagent-head-run-a")!));
    await act(async () => {
      const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/transcript");
      if (!line) throw new Error("桥上没有发出过 _zu/subagents/transcript");
      bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "_zu/subagents/transcript", success: false, error: "its transcript is not recoverable" }));
      await tick();
    });
    expect(node("subagent-transcript-error")!.textContent).toContain("not recoverable");
    // settled 的行展开：output/verdict 的 Markdown（名单里的运行对象就有，不等转录应答）
    act(() => fireEvent.click(node("subagent-head-run-s")!));
    expect(node("subagent-output-run-s")).not.toBeNull();
    expect(node("subagent-output-run-s")!.textContent).toContain("docs/plan.md");
    // verdict 就在行头的状态旁
    expect(node("subagent-run-run-s")!.textContent).toContain("pass");
  });

  test("手动派发：agent/task 原样上桥（trim），成功清空任务草稿；空白不发", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "  worker  " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "  修一下门禁  " } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/dispatch");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/dispatch");
    expect(JSON.parse(line)).toMatchObject({ type: "_zu/subagents/dispatch", agent: "worker", task: "修一下门禁" });
    expect((node("subagent-dispatch-task") as HTMLInputElement).value).toBe("");
    // 应答 + 重拉：新运行进名册
    respond(bridge, "_zu/subagents/dispatch", { run: { ...RUNS[0], runId: "run-n", status: "queued" } });
    await act(async () => {
      await tick();
    });
    respond(bridge, "_zu/subagents/list", { runs: [...RUNS, { ...RUNS[0], runId: "run-n", status: "queued" }] });
    await act(async () => {
      await tick();
    });
    expect(node("subagent-run-run-n")).not.toBeNull();

    // 空白 agent 不上桥
    const before = bridge.sent.length;
    act(() => fireEvent.change(node("subagent-dispatch-agent")!, { target: { value: "   " } }));
    act(() => fireEvent.change(node("subagent-dispatch-task")!, { target: { value: "任务" } }));
    act(() => fireEvent.click(node("subagent-dispatch-send")!));
    expect(bridge.sent.length).toBe(before);
  });

  test("动作失败的原因安静一行；空名册画空态", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, []);
    render(<SubagentRoster sessionId={SESSION} />);
    act(() => {
      openSubagentPanel(SESSION);
    });
    expect(node("subagent-empty")!.textContent).toContain("还没有子代理运行");
    // 派发被拒：原因上安静行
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
});
