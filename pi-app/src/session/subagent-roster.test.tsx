/**
 * 子代理名册的组件测试：横幅有运行才画、点击开面板、非模态（无遮罩）；面板
 * 的六态 status chip（不只靠颜色，读文字与 aria-label）、中止钮只跟 `stopControl`
 * 能力位走（Q45：带世代的命令上桥、在途不重发、被拒的原因落安静行）、点行
 * 展开只读转录、settled 的 output/verdict、手动派发表单各发各的命令。
 * 命令断言的是桥上线上的 payload。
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
/**
 * 名册夹具（Q45）：Stop 钮只跟 `stopControl` 能力位走，所以夹具按真后端的投影
 * 规矩摆——在飞且可停的两行（queued/running）带世代与能力位；落定的四行带世代
 * （记录字段，产生终态的那一代）但不带能力位。
 */
const RUNS: SubagentRun[] = [
  { ...RUN_BASE, runId: "run-q", agent: "scout", status: "queued", execution: "exec-q", stopControl: { runId: "run-q", execution: "exec-q" } },
  { ...RUN_BASE, runId: "run-r", agent: "worker", status: "running", execution: "exec-r", stopControl: { runId: "run-r", execution: "exec-r" } },
  { ...RUN_BASE, runId: "run-s", agent: "planner", status: "settled", settledAt: 200, verdict: "pass", output: "方案在 docs/plan.md", collected: true, execution: "exec-s" },
  { ...RUN_BASE, runId: "run-f", agent: "reviewer", status: "failed", settledAt: 210, verdict: "failed", output: "模型断了", execution: "exec-f" },
  { ...RUN_BASE, runId: "run-a", agent: "scout", status: "aborted", settledAt: 220, verdict: "aborted", execution: "exec-a" },
  { ...RUN_BASE, runId: "run-i", agent: "worker", status: "interrupted", settledAt: 230, verdict: "interrupted", execution: "exec-i" },
] as SubagentRun[];

/**
 * 反例（Q45）：status 仍是 running 但后端没给能力位——重启遗留的在飞形状，或已
 * 请求过停止而终态未回。它照旧的 `abortable(status)` 猜法会画出一个按下去语义
 * 不确定的钮，正是能力位要消灭的那一类行。
 */
const RUN_ORPHAN: SubagentRun = { ...RUN_BASE, runId: "run-orphan", agent: "worker", status: "running", execution: "exec-orphan" };
/**
 * 反例二（Q45）：能力位两键齐备但 `runId` 指向另一条运行——store 的形状门会整字段
 * 丢掉它（abort 发的是能力位里的 runId，收下就等于停错目标），所以也不该有钮。
 */
const RUN_CROSS: SubagentRun = {
  ...RUN_BASE,
  runId: "run-cross",
  agent: "worker",
  status: "running",
  execution: "exec-cross",
  stopControl: { runId: "run-somebody-else", execution: "exec-cross" },
};
/** 手动派发的新行：queued 未 started 也可停，所以世代与能力位都带 */
const RUN_NEW: SubagentRun = {
  ...RUN_BASE,
  runId: "run-n",
  agent: "scout",
  status: "queued",
  execution: "exec-n",
  stopControl: { runId: "run-n", execution: "exec-n" },
};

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
  /** 挂面板并递一个开页签记录器：外壳通道不靠 mock 全局现场（bun 同进程并行跑
   *  测试文件、共享全局 window），走组件的 openSheet 注入口 */
  async function mountOpen(
    runs: SubagentRun[] = RUNS,
  ): Promise<{ bridge: FakeSessionBridge; opened: string[][] }> {
    const opened: string[][] = [];
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, runs);
    render(
      <SubagentRoster
        sessionId={SESSION}
        openSheet={(captainId, runId, title) => opened.push([captainId, runId, title])}
      />,
    );
    act(() => {
      openSubagentPanel(SESSION);
    });
    return { bridge, opened };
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

  test("Stop 只跟能力位走：running 无能力位不画钮；点击带 execution 上桥，在途不重发，权威重拉后收回", async () => {
    const { bridge } = await mountOpen([...RUNS, RUN_ORPHAN, RUN_CROSS]);
    expect(node("subagent-abort-run-q")).not.toBeNull();
    expect(node("subagent-abort-run-r")).not.toBeNull();
    expect(node("subagent-abort-run-s")).toBeNull();
    expect(node("subagent-abort-run-f")).toBeNull();
    expect(node("subagent-abort-run-a")).toBeNull();
    // 反例（Q45）：status 仍是 running 但后端没给能力位 → 不画钮；chip 照 status 画
    expect(node("subagent-abort-run-orphan")).toBeNull();
    expect(node("subagent-chip-run-orphan")!.getAttribute("aria-label")).toBe("运行中");
    // 反例二：能力位的 runId 与本行不同指 → 形状门整字段丢 → 同样不画钮
    expect(node("subagent-abort-run-cross")).toBeNull();
    expect(node("subagent-chip-run-cross")!.getAttribute("aria-label")).toBe("运行中");

    const abortLines = () => bridge.sent.filter((line) => JSON.parse(line).type === "_zu/subagents/abort");
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(abortLines()).toHaveLength(1);
    // 两值都带能力位里的（后端严格比对 runId + execution）
    expect(JSON.parse(abortLines()[0]!)).toMatchObject({ type: "_zu/subagents/abort", runId: "run-r", execution: "exec-r" });
    // 在途门：请求未出结论，同一行的钮当场禁用，重复/迟到点击不发第二发
    expect(node("subagent-abort-run-r")!.getAttribute("aria-disabled")).toBe("true");
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(abortLines()).toHaveLength(1);
    // 应答（真后端此时 status 仍是 running：终态要等 runner 返回）——页面不按它画终态
    respond(bridge, "_zu/subagents/abort", { runId: "run-r", status: "running" });
    await act(async () => {
      await tick();
    });
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("运行中");
    // 权威重拉：后端把该行收成已停止并收回能力位（钮跟着收回，在途门随结论放开）
    respond(
      bridge,
      "_zu/subagents/list",
      {
        runs: [...RUNS, RUN_ORPHAN, RUN_CROSS].map((run) =>
          run.runId === "run-r" ? { ...run, status: "aborted", settledAt: 300, verdict: "aborted", stopControl: undefined } : run,
        ),
      },
    );
    await act(async () => {
      await tick();
    });
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("已停止");
    expect(node("subagent-abort-run-r")).toBeNull();
  });

  test("世代不匹配被拒：原因落安静行，不乐观改状态，在途门随结论放开", async () => {
    const { bridge } = await mountOpen();
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort");
    if (!line) throw new Error("桥上没有发出过 _zu/subagents/abort");
    await act(async () => {
      bridge.pushLine(
        JSON.stringify({
          id: JSON.parse(line).id,
          type: "response",
          command: "_zu/subagents/abort",
          success: false,
          error: "stale execution for run run-r: expected exec-r, live exec-r2",
        }),
      );
      await tick();
    });
    // 后端原话落名册的安静失败行；状态不乐观改动（重拉前照旧）
    expect(node("subagent-op-failed")!.textContent).toContain("stale execution for run run-r");
    expect(node("subagent-chip-run-r")!.getAttribute("aria-label")).toBe("运行中");
    // 在途门随结论放开：同一个世代可以再发一轮（被拒不等于已请求过停止）
    expect(node("subagent-abort-run-r")!.getAttribute("aria-disabled")).toBeNull();
    const before = bridge.sent.filter((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort").length;
    act(() => fireEvent.click(node("subagent-abort-run-r")!));
    expect(bridge.sent.filter((candidate) => JSON.parse(candidate).type === "_zu/subagents/abort")).toHaveLength(before + 1);
  });


  test("行头直达只读页签：递 captainId/runId/任务文本，不在面板里展开转录", async () => {
    const { bridge, opened } = await mountOpen();
    act(() => fireEvent.click(node("subagent-head-run-r")!));
    // 三段参数：captainId 取行上的事实，runId 是地址的另一段，title 是任务文本（宿主据此写页签名）
    expect(opened).toEqual([[SESSION, "run-r", "查一下入口"]]);
    // 压扁的转录通道零消费者：行头不再发 _zu/subagents/transcript，也没有展开区
    expect(bridge.sent.some((line) => JSON.parse(line).type === "_zu/subagents/transcript")).toBe(false);
    expect(node("subagent-transcript-run-r")).toBeNull();
    // 再点同一行：直达是幂等的（幂等由宿主 focus-or-create 保证），页面只重复递同一请求
    act(() => fireEvent.click(node("subagent-head-run-r")!));
    expect(opened).toHaveLength(2);
    // 行仍是 role=button 且 aria-label 带了「打开子代理会话」这层动作语义
    const head = node("subagent-head-run-r")!;
    expect(head.getAttribute("role")).toBe("button");
    expect(head.getAttribute("aria-label")).toContain("打开子代理会话");
    expect(head.getAttribute("aria-label")).toContain("run-r");
  });

  test("行头键盘可达：role=button 的 Enter/Space 机制同样开页签（nsh 的统一做法）", async () => {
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

  test("名册分组：运行中在前、startedAt 升序；已结束在后、最新在前；两区标题各就位", async () => {
    await mountOpen();
    expect(node("subagent-group-running")!.textContent).toContain("运行中");
    expect(node("subagent-group-finished")!.textContent).toContain("已结束");
    // DOM 行序：queued/running 按 startedAt 升序（这里同为 100，按派发序稳定），
    // 四种终态按 settledAt 倒序
    const order = Array.from(document.body.querySelectorAll("[data-testid^=subagent-run-]")).map(
      (el) => el.getAttribute("data-testid")!.replace("subagent-run-", ""),
    );
    expect(order).toEqual(["run-q", "run-r", "run-i", "run-a", "run-f", "run-s"]);
    // 分区标题在行之前
    const running = node("subagent-group-running")!;
    const finished = node("subagent-group-finished")!;
    const firstRow = node("subagent-run-run-q")!;
    expect(running.compareDocumentPosition(firstRow) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(finished.compareDocumentPosition(node("subagent-run-run-i")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  test("空分区连标题不画：全在飞时没有「已结束」，全落定时没有「运行中」", async () => {
    const activeOnly = RUNS.filter((run) => run.status === "queued" || run.status === "running");
    await mountOpen(activeOnly);
    expect(node("subagent-group-running")).not.toBeNull();
    expect(node("subagent-group-finished")).toBeNull();
    cleanup();
    await mountOpen(RUNS.filter((run) => run.status !== "queued" && run.status !== "running"));
    expect(node("subagent-group-running")).toBeNull();
    expect(node("subagent-group-finished")).not.toBeNull();
  });

  test("settled 行的 verdict 仍在行头的 status 行内（不新增摘要行）", async () => {
    await mountOpen();
    expect(node("subagent-run-run-s")!.textContent).toContain("pass");
    // 任务文本仍在第二行
    expect(node("subagent-head-run-s")!.textContent).toContain("查一下入口");
    // 行里没有展开区、也没有 output 的内嵌 Markdown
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
    // 应答 + 重拉：新运行进名册（queued 行照真后端带着能力位）
    respond(bridge, "_zu/subagents/dispatch", { run: RUN_NEW });
    await act(async () => {
      await tick();
    });
    respond(bridge, "_zu/subagents/list", { runs: [...RUNS, RUN_NEW] });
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
