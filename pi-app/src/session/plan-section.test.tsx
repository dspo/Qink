/**
 * 计划节的组件测试（原 plan-panel.test 改写：侧栏退役，深操作内迁展开体）：
 * 摘要行的当前项、enabled unknown 不闪卡、enabled false 的 faint 提示、点击
 * 摘要开合展开体；全 done 时折叠入口常驻（完成态标识，issue_6）；
 * 展开体的勾选/promote/remove/添加各发各的 op，应答的计划回画
 * （响应驱动，无乐观补丁），写失败的原因码安静一行。命令断言的是桥上线上的
 * payload。能力守恒对照 docs/composer-dock.md §7：原面板能做的每件事展开体都能做。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { useSignal } from "@preact/signals-react";
import type { TodoFile } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../bridge/fake";
import { PlanSection } from "./composer/bars/plan";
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

function respondFailure(bridge: FakeSessionBridge, commandType: string, error: string): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: false, error }));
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

const PLAN: TodoFile = {
  v: 1,
  todos: [
    { id: "t-1", title: "想清楚", status: "done", origin: "agent" },
    { id: "t-3", title: "散件草稿", status: "pending", origin: "user" },
  ],
  groups: [
    {
      id: "g-1",
      title: "交付",
      todos: [
        { id: "t-2", title: "写计划面板", status: "in_progress", origin: "user" },
        { id: "t-4", title: "评审", status: "pending", origin: "agent" },
      ],
    },
  ],
};

const PLAN_ALL_DONE: TodoFile = {
  v: 1,
  todos: [],
  groups: [{ id: "g-1", title: "交付", todos: [{ id: "t-2", title: "写计划面板", status: "done", origin: "agent" }] }],
};

/** 绑定桥并喂快照与 list 应答（快照落定后 loadPlan 的命令才上桥，顺序照启动序） */
async function bind(bridge: FakeSessionBridge, plan: TodoFile | null = PLAN, enabled = true): Promise<void> {
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => {
    await tick();
  });
  if (plan) respond(bridge, "_zu/todos/list", { enabled, plan });
  await act(async () => {
    await tick();
  });
}

function lastWrite(bridge: FakeSessionBridge): Record<string, unknown> {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/todos/write");
  if (!line) throw new Error("桥上没有发出过 _zu/todos/write");
  return JSON.parse(line);
}

function node(testID: string): Element | null {
  return document.body.querySelector(`[data-testid=${testID}]`);
}

/** 开合受控的挂载壳（模拟 dock 的风琴消费方式）：摘要点击真的开合 */
function Harness(props: { initialOpen?: boolean }) {
  useReactive();
  const open = useSignal(props.initialOpen ?? false);
  return <PlanSection sessionId={SESSION} open={open.value} onToggle={() => (open.value = !open.value)} />;
}

beforeEach(() => {
  resetStore();
});
afterEach(() => {
  cleanup();
});

describe("PlanSection 摘要", () => {
  test("当前项：进行中的一步在 spinner 下；首答之前不画（不闪卡）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    const page = render(<Harness />);
    await act(async () => {
      await tick();
    });
    // list 还没答：enabled unknown，摘要不画
    expect(page.queryByTestId("plan-banner")).toBeNull();
    await act(async () => {
      respond(bridge, "_zu/todos/list", { enabled: true, plan: PLAN });
      await tick();
    });
    expect(page.queryByTestId("plan-banner")).not.toBeNull();
    expect(page.queryByTestId("plan-banner")!.textContent).toContain("写计划面板");
    expect(page.queryByTestId("plan-banner-spinner")).not.toBeNull();
  });



  test("点击摘要开合展开体（原「开面板」语义退役）；再点收起", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge);
    const page = render(<Harness />);
    // 收起态：步骤列表不在
    expect(node("plan-item-t-1")).toBeNull();
    expect(page.queryByTestId("plan-banner")!.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(page.queryByTestId("plan-banner")!.getAttribute("aria-expanded")).toBe("true");
    // 组标题与散件道都在展开体里；没有遮罩/背板（全内联，无覆盖层）
    expect(node("plan-group-g-1")).not.toBeNull();
    expect(document.body.textContent).toContain("散件草稿");
    expect(node("plan-backdrop")).toBeNull();
    // 底栏 = 添加输入 + 按钮（原面板底部表单内迁）
    expect(node("plan-add-input")).not.toBeNull();
    expect(node("plan-add")).not.toBeNull();
    // 再点摘要：收起
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(node("plan-group-g-1")).toBeNull();
    expect(node("plan-add-input")).toBeNull();
  });

  test("展开着时全部干完节不消失；收起后摘要仍常驻，再展开可重开/删除/添加", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge);
    const page = render(<Harness initialOpen />);
    expect(node("plan-item-t-1")).not.toBeNull();
    // 勾选完成最后一项进行中：write op 上桥、应答带写后计划（真实刷新路径；
    // 对已落定的 list 命令 id 重复应答会被 store 忽略）
    act(() => fireEvent.click(node("plan-toggle-t-2")!));
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: PLAN_ALL_DONE });
      await tick();
    });
    // 干完的计划仍可勾选重开（能力守恒）
    expect(node("plan-banner")).not.toBeNull();
    expect(node("plan-toggle-t-2")).not.toBeNull();
    // 收起：节不退场，摘要换完成态标识（issue_6：回看有门）
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(page.queryByTestId("plan-banner")).not.toBeNull();
    expect(page.queryByTestId("plan-banner-done")).not.toBeNull();
    expect(node("plan-item-t-2")).toBeNull();
    // 再展开：完整列表回来，勾选重开/删除/添加能力不变
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(node("plan-item-t-2")).not.toBeNull();
    expect(node("plan-remove-t-2")).not.toBeNull();
    expect(node("plan-add-input")).not.toBeNull();
    act(() => fireEvent.click(node("plan-toggle-t-2")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "update", id: "t-2", status: "pending" } });
    // 再折叠：仍常驻
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(page.queryByTestId("plan-banner")).not.toBeNull();
  });

  test("全 done 的计划：list 应答重建投影后折叠摘要常驻，绿勾 + 全部完成 n/n", async () => {
    // bind 走的就是会话装载/重载的 list 应答路径：投影重建后完成态节仍在
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, PLAN_ALL_DONE);
    const page = render(<Harness />);
    expect(page.queryByTestId("plan-banner")).not.toBeNull();
    // 完成态标识：绿勾替静止 braille，文案带进度，与进行态一眼可分
    expect(page.queryByTestId("plan-banner-done")).not.toBeNull();
    expect(page.queryByTestId("plan-banner-spinner")).toBeNull();
    expect(page.queryByTestId("plan-banner")!.textContent).toContain("全部完成 1/1");
    // 折叠态：列表不在；点开完整列表回来
    expect(node("plan-item-t-2")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(node("plan-item-t-2")).not.toBeNull();
  });

  test("空态不常驻：无任何条目且收起时不画；enabled false 给 faint 提示（现状不变）", async () => {
    const empty: TodoFile = { v: 1, todos: [], groups: [] };
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, empty);
    const page = render(<Harness />);
    expect(page.queryByTestId("plan-banner")).toBeNull();
    page.unmount();
    resetStore();

    const disabled = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(disabled, PLAN, false);
    const page2 = render(<Harness />);
    expect(page2.queryByTestId("plan-banner")).not.toBeNull();
    expect(page2.queryByTestId("plan-banner-disabled")!.textContent).toContain("已关");
    page2.unmount();
    resetStore();

    // 全 done + enabled false：完成态标识与 faint 提示共存
    const doneDisabled = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(doneDisabled, PLAN_ALL_DONE, false);
    const page3 = render(<Harness />);
    expect(page3.queryByTestId("plan-banner-done")).not.toBeNull();
    expect(page3.queryByTestId("plan-banner-disabled")).not.toBeNull();
  });
});

describe("PlanSection 展开体（原 PlanPanel 能力内迁）", () => {
  async function mountOpen(plan: TodoFile = PLAN): Promise<FakeSessionBridge> {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, plan);
    render(<Harness initialOpen />);
    return bridge;
  }

  test("勾选发 update op；应答的计划回画（无乐观补丁）", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-toggle-t-4")!));
    expect(lastWrite(bridge)).toMatchObject({
      type: "_zu/todos/write",
      op: { kind: "update", id: "t-4", status: "done" },
    });
    // 应答没回来之前不翻本地状态
    expect(node("plan-toggle-t-4")!.getAttribute("aria-checked")).toBe("false");
    const after: TodoFile = {
      ...PLAN,
      groups: [{ id: "g-1", title: "交付", todos: [PLAN.groups[0]!.todos[0]!, { ...PLAN.groups[0]!.todos[1]!, status: "done", verification: "看过" }] }],
    };
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: after });
      await tick();
    });
    expect(node("plan-toggle-t-4")!.getAttribute("aria-checked")).toBe("true");
    // 再点重开：发 pending
    act(() => fireEvent.click(node("plan-toggle-t-4")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "update", id: "t-4", status: "pending" } });
  });

  test("promote 与 remove 各发各的 op", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "promote", id: "t-3" } });
    act(() => fireEvent.click(node("plan-remove-t-1")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "remove", id: "t-1" } });
  });

  test("添加：按钮与回车都发 add op（origin user），草稿清空", async () => {
    const bridge = await mountOpen();
    const input = node("plan-add-input") as HTMLInputElement;
    act(() => fireEvent.change(input, { target: { value: "  新的步骤  " } }));
    act(() => fireEvent.click(node("plan-add")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "新的步骤", origin: "user" } });
    expect((node("plan-add-input") as HTMLInputElement).value).toBe("");

    act(() => fireEvent.change(node("plan-add-input")!, { target: { value: "回车加的" } }));
    act(() => fireEvent.keyDown(node("plan-add-input")!, { key: "Enter" }));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "回车加的", origin: "user" } });
  });

  test("user 来源的条目带轻量标记；写失败的原因码安静一行，成功即清", async () => {
    const bridge = await mountOpen();
    expect(node("plan-item-t-3")!.textContent).toContain("你添加的");
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    await act(async () => {
      respondFailure(bridge, "_zu/todos/write", "grouped-step");
      await tick();
    });
    expect(node("plan-op-failed")!.textContent).toContain("grouped-step");
    // 下一次成功（新的一次编辑、新的应答）清掉
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: PLAN });
      await tick();
    });
    expect(node("plan-op-failed")).toBeNull();
  });

  test("节自己的编辑回画：promote 的应答让草稿进组（promote 入口消失）", async () => {
    const after: TodoFile = {
      v: 1,
      todos: [PLAN.todos[0]!],
      groups: [...PLAN.groups, { id: "g-2", title: "散件草稿", todos: [{ ...PLAN.todos[1]!, status: "pending" }] }],
    };
    const bridge = await mountOpen();
    act(() => fireEvent.click(node("plan-promote-t-3")!));
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: after });
      await tick();
    });
    // 条目还在（promote 保留 id），但 promote 只属于散件道：入口消失，新组在
    expect(node("plan-item-t-3")).not.toBeNull();
    expect(node("plan-promote-t-3")).toBeNull();
    expect(node("plan-group-g-2")).not.toBeNull();
  });

  test("空计划（enabled 但无条目）展开体给空态一句话", async () => {
    const empty: TodoFile = { v: 1, todos: [], groups: [] };
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, empty);
    // 无当前项：摘要默认不画；受控展开（风琴归 store 后由 when 谓词收口）
    render(<PlanSection sessionId={SESSION} open onToggle={() => {}} />);
    expect(node("plan-empty")).not.toBeNull();
    expect(node("plan-add-input")).not.toBeNull();
  });
});
