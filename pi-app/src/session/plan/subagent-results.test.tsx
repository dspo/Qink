/**
 * 子代理结果暂存节组件测试（v1 的 subagent-results.test.tsx 逐条移植到 v2 组件）：
 * 待交付投影过滤（settled/failed 且未 collected 才上卡）、只读性（行内唯一动作
 * 是 ↗ 镜像钮，无编辑/移除/引导/立即发送）、↗ 注入动作的参数、摘要计数、
 * tooltip 全文、风琴开合（store 单值 openSection）。
 *
 * 名册投影直接播种信号：形状校验在 sessions.test 的名册道测过，组件测试只管
 * 消费侧；交付收敛（markSubagentRunsDelivered）同样在 sessions.test。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { SubagentResultsSection } from "./subagent-results";
import { composerFor, setOpenSection } from "../../store/composer";
import { resetStore, sessionSubagents, subagentStagingRuns } from "../../store/sessions";
import { K, t } from "../../ui/i18n";
import type { SubagentRun } from "@steer/pi-contracts";

const SESSION = "results-session";

function run(patch: Partial<SubagentRun>): SubagentRun {
  return {
    runId: "run-1",
    captainId: SESSION,
    agent: "worker",
    task: "改一下入口文件",
    status: "settled",
    startedAt: 100,
    ...patch,
  };
}

function seed(runs: SubagentRun[]): void {
  act(() => {
    sessionSubagents.value = { [SESSION]: { runs } };
  });
}

/** 播种并展开：展开体只在 open 时挂载（入列自动置 open 是队列道的特权） */
function seedOpen(runs: SubagentRun[]): void {
  seed(runs);
  act(() => setOpenSection(SESSION, "subagent-results"));
}

beforeEach(() => {
  resetStore();
  cleanup();
});

describe("SubagentResultsSection", () => {
  test("无投影 / 无待交付不渲染（aborted、interrupted、collected、在飞都不算）", () => {
    const page = render(<SubagentResultsSection sessionId={SESSION} />);
    expect(page.queryByTestId("session-subagent-results")).toBeNull();
    seed([
      run({ status: "aborted" }),
      run({ runId: "run-2", status: "interrupted" }),
      run({ runId: "run-3", collected: true }),
      run({ runId: "run-4", status: "running" }),
    ]);
    expect(page.queryByTestId("session-subagent-results")).toBeNull();
    expect(subagentStagingRuns(SESSION)).toEqual([]);
  });

  test("settled/failed 未 collected 上卡：摘要计数、行含 agent 名 + 状态词 + 摘录", () => {
    const page = render(<SubagentResultsSection sessionId={SESSION} />);
    seedOpen([
      run({}),
      run({ runId: "run-2", status: "failed", output: "boom", startedAt: 200 }),
    ]);
    expect(page.queryByTestId("session-subagent-results")).not.toBeNull();
    expect(page.queryByTestId("session-subagent-results-summary")!.textContent).toContain("2");
    const row = page.queryByTestId("session-subagent-results-row-run-1")!;
    expect(row.textContent).toContain("worker");
    expect(row.textContent).toContain(t(K.subagents.settled));
    expect(row.textContent).toContain("改一下入口文件");
    const failedRow = page.queryByTestId("session-subagent-results-row-run-2")!;
    expect(failedRow.textContent).toContain(t(K.subagents.failed));
    expect(failedRow.textContent).toContain("boom");
  });

  test("只读：行内唯一动作是 ↗ 镜像钮；文本不可点（无编辑移回/移除/引导/立即发送）", () => {
    const page = render(<SubagentResultsSection sessionId={SESSION} />);
    seedOpen([run({})]);
    const row = page.queryByTestId("session-subagent-results-row-run-1")!;
    // 行内带动作语义的元素（原生 button 或 role=button）只有镜像一枚
    const actions = [...row.querySelectorAll("button, [role=button]")];
    expect(actions.map((button) => button.getAttribute("data-testid"))).toEqual([
      "session-subagent-results-mirror-run-1",
    ]);
    expect(page.queryByTestId("session-subagent-results-clear")).toBeNull();
  });

  test("↗ 调用注入的 openSheet（captainId、runId、task 原样带上；captainId 缺席回退会话）", () => {
    const calls: Array<[string, string, string]> = [];
    const page = render(
      <SubagentResultsSection
        sessionId={SESSION}
        openSheet={(captainId, runId, title) => calls.push([captainId, runId, title])}
      />,
    );
    seedOpen([run({ task: "查入口" }), run({ runId: "run-9", captainId: "", task: "兜底" })]);
    act(() => fireEvent.click(page.queryByTestId("session-subagent-results-mirror-run-1")!));
    expect(calls).toEqual([[SESSION, "run-1", "查入口"]]);
    act(() => fireEvent.click(page.queryByTestId("session-subagent-results-mirror-run-9")!));
    expect(calls[1]).toEqual([SESSION, "run-9", "兜底"]);
  });

  test("摘录行 tooltip 挂任务与全文；无输出时退回任务文本", () => {
    const page = render(<SubagentResultsSection sessionId={SESSION} />);
    seedOpen([run({ output: "改完了 /x/y.ts" }), run({ runId: "run-2", output: "  " })]);
    const withOutput = page.queryByTestId("session-subagent-results-row-run-1")!.querySelector(".min-w-0") as HTMLElement;
    expect(withOutput.title).toBe("改一下入口文件\n→ 改完了 /x/y.ts");
    const noOutput = page.queryByTestId("session-subagent-results-row-run-2")!.querySelector(".min-w-0") as HTMLElement;
    expect(noOutput.title).toBe("改一下入口文件");
  });

  test("风琴开合走 store 单值（subagent-results 键）", () => {
    const page = render(<SubagentResultsSection sessionId={SESSION} />);
    seed([run({})]);
    act(() => fireEvent.click(page.queryByTestId("session-subagent-results-summary")!));
    expect(composerFor(SESSION).openSection).toBe("subagent-results");
    act(() => fireEvent.click(page.queryByTestId("session-subagent-results-summary")!));
    expect(composerFor(SESSION).openSection).toBeNull();
  });

  test("折叠头 a11y：aria-expanded + 状态模板读屏文案", () => {
    const page = render(<SubagentResultsSection sessionId={SESSION} />);
    seed([run({})]);
    const summary = page.queryByTestId("session-subagent-results-summary")!;
    expect(summary.getAttribute("role")).toBe("button");
    expect(summary.getAttribute("aria-expanded")).toBe("false");
    expect(summary.getAttribute("aria-label")).toContain(t(K.session.subagentResults, { count: 1 }));
    act(() => fireEvent.click(summary));
    expect(summary.getAttribute("aria-expanded")).toBe("true");
    expect(summary.getAttribute("aria-label")).toContain("已展开");
  });
});
