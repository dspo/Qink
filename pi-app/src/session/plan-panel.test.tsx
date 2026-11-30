/**
 * 计划横幅与计划面板的组件测试：横幅的当前项、enabled unknown 不闪卡、
 * enabled false 的 faint 提示、点击开面板；面板的勾选/promote/remove/添加
 * 各发各的 op，应答的计划回画（响应驱动，无乐观补丁），写失败的原因码
 * 安静一行。命令断言的是桥上线上的 payload。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import type { TodoFile } from "@steer/pi-contracts";
import { FakeSessionBridge } from "../bridge/fake";
import { PlanBanner } from "./plan-banner";
import { PlanPanel, openPlanPanel, planPanelSession } from "./plan-panel";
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

function panelNode(testID: string): Element | null {
  return document.body.querySelector(`[data-testid=${testID}]`);
}

beforeEach(() => {
  resetStore();
  planPanelSession.value = null;
});
afterEach(() => {
  cleanup();
  planPanelSession.value = null;
});

describe("PlanBanner", () => {
  test("当前项：进行中的一步在 spinner 下；首答之前不画（不闪卡）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    const page = render(<PlanBanner sessionId={SESSION} />);
    await act(async () => {
      await tick();
    });
    // list 还没答：enabled unknown，横幅不画
    expect(page.queryByTestId("plan-banner")).toBeNull();
    await act(async () => {
      respond(bridge, "_zu/todos/list", { enabled: true, plan: PLAN });
      await tick();
    });
    expect(page.queryByTestId("plan-banner")).not.toBeNull();
    expect(page.queryByTestId("plan-banner")!.textContent).toContain("写计划面板");
    expect(page.queryByTestId("plan-banner-spinner")).not.toBeNull();
  });

  test("没有当前项（全部干完）不画；enabled false 给 faint 提示", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, PLAN_ALL_DONE);
    const page = render(<PlanBanner sessionId={SESSION} />);
    expect(page.queryByTestId("plan-banner")).toBeNull();
    page.unmount();

    const disabled = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(disabled, PLAN, false);
    const page2 = render(<PlanBanner sessionId={SESSION} />);
    expect(page2.queryByTestId("plan-banner")).not.toBeNull();
    expect(page2.queryByTestId("plan-banner-disabled")!.textContent).toContain("已关");
  });

  test("点击横幅开面板；非模态（无遮罩）、面板自身关闭钮收起", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge);
    const page = render(
      <>
        <PlanBanner sessionId={SESSION} />
        <PlanPanel sessionId={SESSION} />
      </>,
    );
    expect(panelNode("plan-panel")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("plan-banner")!));
    expect(panelNode("plan-panel")).not.toBeNull();
    // 非模态：没有遮罩/背板元素，面板开着不拦别人
    expect(panelNode("plan-backdrop")).toBeNull();
    // 组标题与散件道都在
    expect(panelNode("plan-group-g-1")).not.toBeNull();
    expect(document.body.textContent).toContain("散件草稿");

    act(() => {
      openPlanPanel(SESSION);
    });
    expect(panelNode("plan-panel")).not.toBeNull();
    act(() => fireEvent.click(panelNode("plan-close")!));
    expect(panelNode("plan-panel")).toBeNull();
  });
});

describe("PlanPanel", () => {
  async function mountOpen(plan: TodoFile = PLAN): Promise<FakeSessionBridge> {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    await bind(bridge, plan);
    render(<PlanPanel sessionId={SESSION} />);
    act(() => {
      openPlanPanel(SESSION);
    });
    return bridge;
  }

  test("勾选发 update op；应答的计划回画（无乐观补丁）", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(panelNode("plan-toggle-t-4")!));
    expect(lastWrite(bridge)).toMatchObject({
      type: "_zu/todos/write",
      op: { kind: "update", id: "t-4", status: "done" },
    });
    // 应答没回来之前不翻本地状态
    expect(panelNode("plan-toggle-t-4")!.getAttribute("aria-checked")).toBe("false");
    const after: TodoFile = {
      ...PLAN,
      groups: [{ id: "g-1", title: "交付", todos: [PLAN.groups[0]!.todos[0]!, { ...PLAN.groups[0]!.todos[1]!, status: "done", verification: "看过" }] }],
    };
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: after });
      await tick();
    });
    expect(panelNode("plan-toggle-t-4")!.getAttribute("aria-checked")).toBe("true");
    // 再点重开：发 pending
    act(() => fireEvent.click(panelNode("plan-toggle-t-4")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "update", id: "t-4", status: "pending" } });
  });

  test("promote 与 remove 各发各的 op", async () => {
    const bridge = await mountOpen();
    act(() => fireEvent.click(panelNode("plan-promote-t-3")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "promote", id: "t-3" } });
    act(() => fireEvent.click(panelNode("plan-remove-t-1")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "remove", id: "t-1" } });
  });

  test("添加：按钮与回车都发 add op（origin user），草稿清空", async () => {
    const bridge = await mountOpen();
    const input = panelNode("plan-add-input") as HTMLInputElement;
    act(() => fireEvent.change(input, { target: { value: "  新的步骤  " } }));
    act(() => fireEvent.click(panelNode("plan-add")!));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "新的步骤", origin: "user" } });
    expect((panelNode("plan-add-input") as HTMLInputElement).value).toBe("");

    act(() => fireEvent.change(panelNode("plan-add-input")!, { target: { value: "回车加的" } }));
    act(() => fireEvent.keyDown(panelNode("plan-add-input")!, { key: "Enter" }));
    expect(lastWrite(bridge)).toMatchObject({ op: { kind: "add", title: "回车加的", origin: "user" } });
  });

  test("user 来源的条目带轻量标记；写失败的原因码安静一行，成功即清", async () => {
    const bridge = await mountOpen();
    expect(panelNode("plan-item-t-3")!.textContent).toContain("你添加的");
    act(() => fireEvent.click(panelNode("plan-promote-t-3")!));
    await act(async () => {
      respondFailure(bridge, "_zu/todos/write", "grouped-step");
      await tick();
    });
    expect(panelNode("plan-op-failed")!.textContent).toContain("grouped-step");
    // 下一次成功（新的一次编辑、新的应答）清掉
    act(() => fireEvent.click(panelNode("plan-promote-t-3")!));
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: PLAN });
      await tick();
    });
    expect(panelNode("plan-op-failed")).toBeNull();
  });

  test("面板自己的编辑回画：promote 的应答让草稿进组（promote 入口消失）", async () => {
    const after: TodoFile = {
      v: 1,
      todos: [PLAN.todos[0]!],
      groups: [...PLAN.groups, { id: "g-2", title: "散件草稿", todos: [{ ...PLAN.todos[1]!, status: "pending" }] }],
    };
    const bridge = await mountOpen();
    act(() => fireEvent.click(panelNode("plan-promote-t-3")!));
    await act(async () => {
      respond(bridge, "_zu/todos/write", { plan: after });
      await tick();
    });
    // 条目还在（promote 保留 id），但 promote 只属于散件道：入口消失，新组在
    expect(panelNode("plan-item-t-3")).not.toBeNull();
    expect(panelNode("plan-promote-t-3")).toBeNull();
    expect(panelNode("plan-group-g-2")).not.toBeNull();
  });
});
