/**
 * 思考档位控件（v2）的组件测试：trigger 显示当前档位、选项 effort-{value} 带
 * 勾、setThinkingLevel 成功才合上（失败菜单留着）、没有选择器时是纯标签
 * （v1 规则）。经假桥走完整链路（store 的动作真的发线）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "@/bridge/fake";
import { EffortControl } from "./thinking-picker";
import { bindBridge, resetStore, viewFor } from "@/store/sessions";
import { setLocale } from "@/ui/i18n";

const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

const SESSION = "test-session";

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function fail(bridge: FakeSessionBridge, commandType: string, error: string): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: commandType, success: false, error }));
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

/** 绑定 + 快照；withLevels=false 时不回档位选择器的应答（无选择器形态） */
async function mount(withLevels = true): Promise<{ bridge: FakeSessionBridge; page: ReturnType<typeof render> }> {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  // 档位选择器在快照落定后才拉（get_state 应答可用才去拉）
  if (withLevels) respond(bridge, "get_available_thinking_levels", { levels: ["off", "low", "medium", "high"] });
  await tick();
  const page = render(<EffortControl sessionId={SESSION} />);
  await tick();
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
});

afterEach(() => {
  cleanup();
  resetStore();
});

describe("思考档位控件", () => {
  test("trigger 显示当前档位 + caret；菜单选项 effort-{value}，当前档位带勾", async () => {
    const { page } = await mount();
    const trigger = page.queryByTestId("effort-picker")!;
    expect(trigger.textContent).toContain("medium");
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(trigger));
    await tick();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    const items = ["off", "low", "medium", "high"].map((level) => page.queryByTestId(`effort-${level}`)!);
    expect(items.every((item) => item !== null)).toBe(true);
    // cmdk 条目的当前项是 data-checked="true"（与模型菜单同款）；未选中无该属性
    expect(page.queryByTestId("effort-medium")!.getAttribute("data-checked")).toBe("true");
    expect(page.queryByTestId("effort-low")!.getAttribute("data-checked")).toBeNull();
  });

  test("选档位发 set_thinking_level，成功才合上；失败菜单留着", async () => {
    const { bridge, page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("effort-picker")!));
    await tick();
    act(() => fireEvent.click(page.queryByTestId("effort-high")!));
    await tick();
    const sets = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_thinking_level");
    expect(sets.length).toBe(1);
    expect(sets[0]).toMatchObject({ level: "high" });
    // 失败：菜单留着（档位没换）
    fail(bridge, "set_thinking_level", "后端拒绝");
    await tick();
    expect(page.queryByTestId("effort-picker")!.getAttribute("aria-expanded")).toBe("true");
    expect(viewFor(SESSION)!.error).toBe("后端拒绝");
    // 再选并成功：菜单自己合上，视图档位翻新
    act(() => fireEvent.click(page.queryByTestId("effort-high")!));
    respond(bridge, "set_thinking_level", {});
    await tick();
    await tick();
    expect(page.queryByTestId("effort-picker")!.getAttribute("aria-expanded")).toBe("false");
    expect(viewFor(SESSION)!.thinkingLevel).toBe("high");
  });

  test("档位菜单不带搜索框（几项的短列表）：当前档位预高亮，方向键下移、Enter 确认走同一条 set_thinking_level", async () => {
    const { bridge, page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("effort-picker")!));
    await tick();
    const menu = page.queryByTestId("effort-menu")!;
    expect(menu.querySelector("[cmdk-input]")).toBeNull();
    // 当前档位（medium）预高亮；方向键从它起移
    expect(page.queryByTestId("effort-medium")!.getAttribute("data-selected")).toBe("true");
    const root = menu.querySelector("[cmdk-root]")!;
    act(() => fireEvent.keyDown(root, { key: "ArrowDown" }));
    await tick();
    expect(page.queryByTestId("effort-high")!.getAttribute("data-selected")).toBe("true");
    act(() => fireEvent.keyDown(root, { key: "Enter" }));
    await tick();
    const sets = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_thinking_level");
    expect(sets.length).toBe(1);
    expect(sets[0]).toMatchObject({ level: "high" });
    // 应答没到之前菜单留着；成功才合上
    expect(page.queryByTestId("effort-picker")!.getAttribute("aria-expanded")).toBe("true");
    respond(bridge, "set_thinking_level", {});
    await tick();
    await tick();
    expect(page.queryByTestId("effort-picker")!.getAttribute("aria-expanded")).toBe("false");
    expect(viewFor(SESSION)!.thinkingLevel).toBe("high");
  });

  test("有档位但没有选择器：纯标签（不可开合），显示现值", async () => {
    const { page } = await mount(false);
    const trigger = page.queryByTestId("effort-picker")!;
    expect(trigger.textContent).toContain("medium");
    expect(trigger.getAttribute("aria-expanded")).toBeNull();
    expect(document.querySelector("button[data-testid=effort-picker]")).toBeNull();
  });

  test("连档位都没有：纯标签画 off（v1 兜底）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, thinkingLevel: undefined, model: undefined });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<EffortControl sessionId={SESSION} />);
    await tick();
    expect(page.queryByTestId("effort-picker")!.textContent).toContain("off");
  });
});
