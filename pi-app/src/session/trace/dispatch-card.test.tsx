/**
 * dispatch 卡的组件测试：阶段推导纯函数（四种 action × 三个 phase、三级关联
 * 规则、details 形状不合法不崩）、行形态（动词/名字/摘录/状态文字/↗ 的有无）、
 * 开合（默认收拢、展开出任务全文/运行事实/结果泳道、无右侧尖角）、读屏形状、
 * 状态图标（Bot/BotCheck）与状态色（进行中蓝/完成绿/失败红）、↗ 走注入口且不触发行开合、注册表的 always 分派
 * （pending 无 details 也走卡）。happy-dom 无布局：截断与 shimmer 观感留目视
 * 验收，不造假绿。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { SubagentRun } from "@steer/pi-contracts";
import { resetStore, sessionSubagents } from "@/store/sessions";
import { setLocale } from "@/ui/i18n";
import { reducedMotion } from "@/ui/motion";
import { toolCardAlways, toolCardFor, type ToolCardProps } from "@/session/tool-cards";
import { ToolBlock } from "./tool-row";
import { DispatchCard, dispatchViewOf, resetDispatchExpansion, setDispatchOpenSheet, type OpenSheet } from "./dispatch-card";
import type { ToolEntry } from "@/store/transcript";

// happy-dom 下动画 promise 永不完成，Collapsible 的退出动画会卡住不卸载；
// BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让开合动画立即结束。
const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

const SESSION = "test-session";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
async function flush(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

const node = (testID: string): Element | null => document.body.querySelector(`[data-testid=${testID}]`);

function run(overrides: Partial<SubagentRun> = {}): SubagentRun {
  return {
    runId: "run-1",
    captainId: SESSION,
    agent: "scout",
    task: "检查 src 下所有 clamp 调用点并补测试",
    status: "running",
    startedAt: 100,
    execution: "exec-1",
    ...overrides,
  };
}

/** 照 Pi 真实载荷形状的手造条目（dispatch 调用缺省形） */
function entry(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    id: "tool:1",
    toolCallId: "call-1",
    title: "dispatch",
    name: "dispatch",
    status: "in_progress",
    rawInput: { agent: "scout", task: "检查 src 下所有 clamp 调用点并补测试" },
    output: "",
    diffs: [],
    ...overrides,
  };
}

function cardProps(overrides: Partial<ToolCardProps> & { entry?: ToolEntry } = {}): ToolCardProps {
  const source = overrides.entry ?? entry();
  const rest = { ...overrides } as Partial<ToolCardProps>;
  delete (rest as { entry?: unknown }).entry;
  return {
    name: "dispatch",
    sessionId: SESSION,
    entryId: source.id,
    rawInput: source.rawInput,
    details: source.meta?.details,
    status: source.status,
    output: source.output,
    isLast: false,
    ...rest,
  };
}

/** 名册投到 store（卡片经 subagentsFor 现读） */
function seedRuns(runs: SubagentRun[]): void {
  sessionSubagents.value = { [SESSION]: { runs } };
}

describe("阶段推导（dispatchViewOf 纯函数）", () => {
  test("四种 action × 进行中：无关联时全是 dispatching，动词键随动作走", () => {
    for (const action of ["spawn", "resume", "inject", "abort"] as const) {
      const raw =
        action === "spawn"
          ? { action, agent: "scout", task: "查一下入口" }
          : action === "resume"
            ? { action, runId: "run-x", task: "再查一遍" }
            : action === "inject"
              ? { action, runId: "run-x", message: "先停下" }
              : { action, runId: "run-x" };
      const view = dispatchViewOf(entry({ rawInput: raw }), []);
      expect(view.action).toBe(action);
      expect(view.phase).toBe("dispatching");
      expect(view.run).toBeUndefined();
    }
  });

  test("缺省 action：有 runId 是 resume，否则 spawn（照真后端的缺省规则）", () => {
    expect(dispatchViewOf(entry({ rawInput: { runId: "run-x", task: "t" } }), []).action).toBe("resume");
    expect(dispatchViewOf(entry({ rawInput: { agent: "scout", task: "t" } }), []).action).toBe("spawn");
  });

  test("关联规则①：details.run.runId 命中名册（结果已到）→ dispatched", () => {
    const runs = [run({ runId: "run-1", status: "running" })];
    const view = dispatchViewOf(
      entry({ status: "completed", rawInput: { agent: "scout", task: "查一下入口" }, meta: { details: { run: { runId: "run-1" } } } }),
      runs,
    );
    expect(view.phase).toBe("dispatched");
    expect(view.run?.runId).toBe("run-1");
    expect(view.display).toBe("scout");
  });

  test("关联规则②：rawInput.runId 命中名册（abort 只知 runId）→ dispatched 且名字用 agent", () => {
    const runs = [run({ runId: "run-9", agent: "worker", status: "running", startedAt: 100 })];
    const view = dispatchViewOf(entry({ rawInput: { action: "abort", runId: "run-9" } }), runs);
    expect(view.phase).toBe("dispatched");
    expect(view.run?.agent).toBe("worker");
    expect(view.display).toBe("worker");
    expect(view.displayIsRunId).toBe(false);
  });

  test("关联规则③：spawn/resume 按 agent+task 完全相等取 startedAt 最新（wait=true 的 in_progress 命中）", () => {
    const runs = [
      run({ runId: "run-old", agent: "scout", task: "检查 src 下所有 clamp 调用点并补测试", startedAt: 100 }),
      run({ runId: "run-new", agent: "scout", task: "检查 src 下所有 clamp 调用点并补测试", startedAt: 200 }),
      run({ runId: "run-other", agent: "scout", task: "另一件事", startedAt: 300 }),
    ];
    const view = dispatchViewOf(entry({ status: "in_progress", rawInput: { agent: "scout", task: "检查 src 下所有 clamp 调用点并补测试" } }), runs);
    expect(view.phase).toBe("dispatched");
    expect(view.run?.runId).toBe("run-new");
  });

  test("失败行：entry.status failed 恒 failed，reason 是 output 首个非空行", () => {
    const view = dispatchViewOf(
      entry({ status: "failed", output: "\n unknown agent: ghost; available: worker\n后续行", rawInput: { agent: "ghost", task: "t" } }),
      [],
    );
    expect(view.phase).toBe("failed");
    expect(view.reason).toBe("unknown agent: ghost; available: worker");
  });

  test("失败优先于关联：failed 即使名册命中也是 failed（行上动词是派发失败）", () => {
    const runs = [run({ runId: "run-1", status: "aborted" })];
    const view = dispatchViewOf(
      entry({ status: "failed", output: "stopped", rawInput: { action: "abort", runId: "run-1" }, meta: { details: {} } }),
      runs,
    );
    expect(view.phase).toBe("failed");
    expect(view.run?.runId).toBe("run-1");
  });

  test("completed 但关联不到（名册未到/旧会话）：dispatched 且无 run（无状态文字、无 ↗）", () => {
    const view = dispatchViewOf(entry({ status: "completed" }), []);
    expect(view.phase).toBe("dispatched");
    expect(view.run).toBeUndefined();
    expect(view.display).toBe("scout");
  });

  test("details 形状不合法不崩：run/runId 非 string 不作关联依据", () => {
    const runs = [run({ runId: "run-1" })];
    // details.run.runId 是数字、details.run 是数组、details 是字符串——都不采信
    for (const details of [{ run: { runId: 42 } }, { run: [1] }, "boom", 42, undefined]) {
      const view = dispatchViewOf(entry({ status: "in_progress", meta: { details } }), runs);
      // 规则③兜底（agent+task 相等）仍可命中，但①的坏形状绝不命中别的运行
      expect(view.run === undefined || view.run.runId === "run-1").toBe(true);
    }
    const noMatch = dispatchViewOf(entry({ status: "in_progress", rawInput: { agent: "nobody", task: "nothing" }, meta: { details: { run: { runId: 42 } } } }), runs);
    expect(noMatch.phase).toBe("dispatching");
    expect(noMatch.run).toBeUndefined();
  });

  test("名字回落：abort/inject 名册未到时显示 runId（次要色形态）", () => {
    const view = dispatchViewOf(entry({ rawInput: { action: "abort", runId: "run-7" } }), []);
    expect(view.display).toBe("run-7");
    expect(view.displayIsRunId).toBe(true);
  });
});

describe("卡渲染", () => {
  beforeEach(() => {
    resetStore();
    resetDispatchExpansion();
    setLocale("zh-CN");
    seedRuns([]);
  });

  afterEach(() => {
    cleanup();
    resetStore();
    resetDispatchExpansion();
    setDispatchOpenSheet(undefined);
  });

  test("正在派发：动词带 shimmer、无状态文字、无 ↗、摘录是 task 首行", () => {
    seedRuns([]);
    const page = render(<DispatchCard {...cardProps()} />);
    expect(node("dispatch-card")).not.toBeNull();
    expect(node("dispatch-verb")!.textContent).toBe("正在派发");
    expect(node("dispatch-verb")!.className).toContain("shimmer");
    expect(node("dispatch-agent")!.textContent).toBe("scout");
    expect(node("dispatch-task")!.textContent).toBe("· 检查 src 下所有 clamp 调用点并补测试");
    expect(node("dispatch-status")).toBeNull();
    expect(node("dispatch-mirror")).toBeNull();
    // 收拢：没有正文
    expect(node("dispatch-body")).toBeNull();
  });

  test("已派发（名册命中）：动词/名字/状态文字/↗ 在，进行中名字与状态走蓝色，↗ 在触发条外", () => {
    seedRuns([run({ runId: "run-1", status: "running" })]);
    const view = dispatchViewOf(entry({ status: "completed", meta: { details: { run: { runId: "run-1" } } } }), [{ ...run() }]);
    expect(view.phase).toBe("dispatched");
    const page = render(<DispatchCard {...cardProps({ status: "completed", entry: entry({ status: "completed", meta: { details: { run: { runId: "run-1" } } } }) })} />);
    expect(node("dispatch-verb")!.textContent).toBe("已派发");
    expect(node("dispatch-verb")!.className).not.toContain("shimmer");
    expect(node("dispatch-status")!.textContent).toBe("运行中");
    expect(node("dispatch-status")!.className).toContain("text-info");
    // 名字走状态色（进行中蓝），不再有随机的内联身份色
    expect(node("dispatch-agent")!.className).toContain("text-info");
    expect(node("dispatch-agent")!.getAttribute("style")).toBeNull();
    expect(node("dispatch-card")!.getAttribute("style")).toBeNull();
    const icon = node("dispatch-toggle")!.querySelector("[data-agent-icon]")!;
    expect(icon.getAttribute("data-agent-icon")).toBe("bot");
    expect(icon.className).toContain("text-info");
    // ↗ 是触发条的兄弟（不在触发条里面）
    const mirror = node("dispatch-mirror")!;
    expect(node("dispatch-toggle")!.contains(mirror)).toBe(false);
    expect(mirror.closest("[data-testid=dispatch-toggle]")).toBeNull();
    expect(mirror.parentElement!.contains(node("dispatch-toggle")!)).toBe(true);
  });

  test("已完成状态：BotCheck 绿；失败状态：Bot 红", () => {
    seedRuns([run({ runId: "run-1", status: "settled" })]);
    const doneEntry = entry({ status: "completed", meta: { details: { run: { runId: "run-1" } } } });
    render(<DispatchCard {...cardProps({ status: "completed", entry: doneEntry })} />);
    const doneIcon = node("dispatch-toggle")!.querySelector("[data-agent-icon]")!;
    expect(doneIcon.getAttribute("data-agent-icon")).toBe("bot-check");
    expect(doneIcon.className).toContain("text-success");
    expect(node("dispatch-agent")!.className).toContain("text-success");
    expect(node("dispatch-status")!.className).toContain("text-success");
    cleanup();
    seedRuns([]);
    const failed = entry({ status: "failed", output: "boom", rawInput: { agent: "ghost", task: "t" } });
    render(<DispatchCard {...cardProps({ status: "failed", output: failed.output, entry: failed })} />);
    const failIcon = node("dispatch-toggle")!.querySelector("[data-agent-icon]")!;
    expect(failIcon.getAttribute("data-agent-icon")).toBe("bot");
    expect(failIcon.className).toContain("text-destructive");
  });

  test("running agent 图标呼吸：内联 animation 引用 globals.css 自声明的 breathe；落定的不挂；reduceMotion 关停", () => {
    // agent 图标包在触发条里第一个 aria-hidden 的槽里
    const mascot = () => node("dispatch-toggle")!.querySelector<HTMLElement>('[aria-hidden="true"]')!;
    const running = cardProps({ status: "completed", entry: entry({ status: "completed", meta: { details: { run: { runId: "run-1" } } } }) });
    seedRuns([run({ runId: "run-1", status: "running" })]);
    const page = render(<DispatchCard {...running} />);
    expect(mascot().style.animation).toBe("breathe 1600ms ease-in-out infinite");
    cleanup();
    // 名册里这条已落定：不呼吸
    seedRuns([run({ runId: "run-1", status: "settled" })]);
    const settled = render(<DispatchCard {...running} />);
    expect(mascot().style.animation).toBe("");
    cleanup();
    const before = reducedMotion.value;
    reducedMotion.value = true;
    try {
      seedRuns([run({ runId: "run-1", status: "running" })]);
      const still = render(<DispatchCard {...running} />);
      expect(mascot().style.animation).toBe("");
    } finally {
      reducedMotion.value = before;
    }
  });

  test("已派发但关联不到（旧会话）：无状态文字、无 ↗，摘要照常", () => {
    seedRuns([]);
    const page = render(<DispatchCard {...cardProps({ status: "completed" })} />);
    expect(node("dispatch-verb")!.textContent).toBe("已派发");
    expect(node("dispatch-status")).toBeNull();
    expect(node("dispatch-mirror")).toBeNull();
    expect(node("dispatch-task")!.textContent).toContain("clamp");
  });

  test("派发失败：动词 destructive、摘录位放失败原因、图标红、无 ↗", () => {
    seedRuns([]);
    const failed = entry({ status: "failed", output: "unknown agent: ghost; available: worker", rawInput: { agent: "ghost", task: "试一下" } });
    const page = render(<DispatchCard {...cardProps({ status: "failed", output: failed.output, entry: failed })} />);
    expect(node("dispatch-verb")!.textContent).toBe("派发失败");
    expect(node("dispatch-verb")!.className).toContain("text-destructive");
    expect(node("dispatch-task")!.textContent).toBe("· unknown agent: ghost; available: worker");
    expect(node("dispatch-mirror")).toBeNull();
    expect(node("dispatch-status")).toBeNull();
  });

  test("abort 名册未到：名字显示 runId（次要色、不加粗）", () => {
    const page = render(<DispatchCard {...cardProps({ entry: entry({ rawInput: { action: "abort", runId: "run-7" } }) })} />);
    expect(node("dispatch-verb")!.textContent).toBe("正在停止");
    expect(node("dispatch-agent")!.textContent).toBe("run-7");
    expect(node("dispatch-agent")!.className).toContain("text-muted-foreground");
    expect(node("dispatch-agent")!.className).not.toContain("font-semibold");
  });

  test("四个动作的进行中动词：派发/续派/注入/停止", () => {
    const raws = [
      { action: "spawn", agent: "scout", task: "t" },
      { action: "resume", runId: "run-x", task: "t" },
      { action: "inject", runId: "run-x", message: "m" },
      { action: "abort", runId: "run-x" },
    ];
    const verbs = ["正在派发", "正在续派", "正在注入", "正在停止"];
    for (let i = 0; i < raws.length; i += 1) {
      const page = render(<DispatchCard {...cardProps({ entryId: `e${i}`, entry: entry({ rawInput: raws[i] }) })} />);
      expect(node("dispatch-verb")!.textContent).toBe(verbs[i]);
      page.unmount();
    }
  });

  test("无右侧尖角：触发条里只有 agent 图标一只 svg（TraceCollapsibleTrigger 的尾随尖角不进本卡）", () => {
    const page = render(<DispatchCard {...cardProps()} />);
    const svgs = node("dispatch-toggle")!.querySelectorAll("svg");
    expect(svgs).toHaveLength(1);
    expect(node("dispatch-toggle")!.querySelector("[data-slot=trace-icon]")).toBeNull();
  });

  test("读屏形状：aria-label = 动词 名字 · 任务首行 · 状态文字", () => {
    seedRuns([run({ runId: "run-1", status: "running" })]);
    const completed = entry({ status: "completed", meta: { details: { run: { runId: "run-1" } } } });
    const page = render(<DispatchCard {...cardProps({ status: "completed", entry: completed })} />);
    expect(node("dispatch-toggle")!.getAttribute("aria-label")).toBe("已派发 scout · 检查 src 下所有 clamp 调用点并补测试 · 运行中");
    expect(node("dispatch-toggle")!.getAttribute("title")).toBe("已派发 scout · 检查 src 下所有 clamp 调用点并补测试 · 运行中");
    expect(node("dispatch-toggle")!.getAttribute("aria-expanded")).toBe("false");
  });

  test("↗ 点击调注入的记录器（captainId || sessionId, runId, task）且不触发行开合", async () => {
    const opened: Array<[string, string, string]> = [];
    const recorder: OpenSheet = (captainId, runId, title) => opened.push([captainId, runId, title]);
    setDispatchOpenSheet(recorder);
    seedRuns([run({ runId: "run-1", captainId: "" })]); // captainId 空 → 回落 sessionId
    const completed = entry({ status: "completed", meta: { details: { run: { runId: "run-1" } } } });
    const page = render(<DispatchCard {...cardProps({ status: "completed", entry: completed })} />);
    act(() => fireEvent.click(node("dispatch-mirror")!));
    await flush();
    expect(opened).toEqual([[SESSION, "run-1", "检查 src 下所有 clamp 调用点并补测试"]]);
    // ↗ 不是开合的一部分：正文没收开
    expect(node("dispatch-body")).toBeNull();
    // 键盘同样可达
    act(() => fireEvent.keyDown(node("dispatch-mirror")!, { key: "Enter" }));
    await flush();
    expect(opened).toHaveLength(2);
  });

  test("展开：任务全文（pre-wrap 多行原样）、运行事实一行、结果泳道；再点收拢", async () => {
    seedRuns([run({ runId: "run-1", status: "running", execution: "exec-1" })]);
    const done = entry({
      status: "completed",
      rawInput: { agent: "scout", task: "第一行\n\n第二行" },
      output: "找到了三处调用点。",
      meta: { details: { run: { runId: "run-1" } } },
    });
    const page = render(<DispatchCard {...cardProps({ status: "completed", output: done.output, entry: done })} />);
    act(() => fireEvent.click(node("dispatch-toggle")!));
    await tick();
    expect(node("dispatch-body")).not.toBeNull();
    expect(node("dispatch-task-full")!.textContent).toBe("第一行\n\n第二行");
    expect(node("dispatch-task-full")!.className).toContain("whitespace-pre-wrap");
    expect(node("dispatch-task-full")!.className).not.toContain("font-mono");
    const facts = node("dispatch-body")!.textContent ?? "";
    expect(facts).toContain("run-1 · 运行中 · exec-1");
    expect(node("dispatch-output")!.textContent).toBe("找到了三处调用点。");
    act(() => fireEvent.click(node("dispatch-toggle")!));
    await tick();
    expect(node("dispatch-body")).toBeNull();
  });

  test("abort 已落定的展开：任务回落到运行的 task、只有运行事实与状态，无结果段", async () => {
    seedRuns([run({ runId: "run-9", agent: "worker", task: "另一件事", status: "aborted", settledAt: 200, verdict: "aborted" })]);
    const abort = entry({ status: "completed", rawInput: { action: "abort", runId: "run-9" }, meta: { details: { runId: "run-9", status: "aborted" } } });
    const page = render(<DispatchCard {...cardProps({ status: "completed", entry: abort })} />);
    act(() => fireEvent.click(node("dispatch-toggle")!));
    await tick();
    expect(node("dispatch-body")).not.toBeNull();
    // abort 自己没有 task：展开的「任务」回落到那条运行的 task（行上摘录同源）
    expect(node("dispatch-task-full")!.textContent).toBe("另一件事");
    expect(node("dispatch-output")).toBeNull();
    expect(node("dispatch-status")!.textContent).toBe("已停止");
    expect(node("dispatch-status")!.className).toContain("text-muted-foreground");
    expect(node("dispatch-mirror")).not.toBeNull();
    expect(node("dispatch-verb")!.textContent).toBe("已停止");
  });
});

describe("注册表分派（经 ToolBlock）", () => {
  beforeEach(() => {
    resetStore();
    resetDispatchExpansion();
    setLocale("zh-CN");
    seedRuns([]);
  });

  afterEach(() => {
    cleanup();
    resetStore();
    resetDispatchExpansion();
  });

  test("toolCardFor('dispatch') 是本卡（装配期注册），且声明了 always", () => {
    expect(toolCardFor("dispatch")).toBe(DispatchCard);
    expect(toolCardAlways("dispatch")).toBe(true);
    expect(toolCardAlways("visualize")).toBe(false);
  });

  test("pending/in_progress 且还没有 details：dispatch 也走卡（always），卡上「正在派发」", () => {
    const page = render(<ToolBlock entry={() => entry({ status: "in_progress" })} sessionId={SESSION} isLast={() => false} />);
    expect(page.queryByTestId("tool-card")).not.toBeNull();
    expect(page.queryByTestId("dispatch-verb")!.textContent).toBe("正在派发");
    page.unmount();
    const pending = render(<ToolBlock entry={() => entry({ status: "pending", rawInput: undefined })} sessionId={SESSION} isLast={() => false} />);
    expect(pending.queryByTestId("tool-card")).not.toBeNull();
  });

  test("别的工具没有 details 仍落通用行（always 不外溢）", () => {
    const page = render(
      <ToolBlock
        entry={() => entry({ name: "visualize", title: "visualize", status: "completed" })}
        sessionId={SESSION}
        isLast={() => false}
      />,
    );
    expect(page.queryByTestId("tool-card")).toBeNull();
    expect(page.queryByTestId("tool-call")).not.toBeNull();
  });
});
