/**
 * 模型选择器的组件测试（v2）：Popover + Command，点开即聚焦搜索（W5 定稿）。
 * 经假桥走完整链路（store 的动作真的发线）：打开即拉目录、provider 分组两行
 * 标题、模型项两行带勾、搜索按 provider 显示名/id 与模型 name/id 过滤、
 * 选中成功才合上、loading/error/空目录三态与重试、Esc 焦点归还、/model 命令
 * 的 store 信号开一次。与 v1 composer.test 的「模型菜单」用例同源，驱动方式
 * 随 v2 实现（Base UI 在 click 开、cmdk 过滤）调整。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "@/bridge/fake";
import { ModelPicker } from "./model-picker";
import { EffortControl } from "./thinking-picker";
import { bindBridge, providerNameOf, resetStore, viewFor } from "@/store/sessions";
import { openModelMenuRequest } from "@/session/slash";
import { setLocale } from "@/ui/i18n";

// happy-dom 下动画 promise 永不完成，弹层的退出动画会卡住不卸载；
// BASE_UI_ANIMATIONS_DISABLED 是 Base UI 的官方开关，让开合动画立即结束。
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

const MODEL = (provider: string, id: string, name: string, contextWindow = 128000) => ({
  id,
  name,
  api: "openai-completions",
  provider,
  baseUrl: "",
  input: ["text"],
  cost: {},
  contextWindow,
  maxTokens: 4096,
  reasoning: false,
});

/** 目录夹具：两个 provider、同名模型跨目录（搜索过滤用的关键词都在里面） */
const CATALOG = [MODEL("anthropic", "claude-x", "Claude X"), MODEL("acme", "acme-one", "Acme One")];
const PROVIDER_NAMES = [
  { id: "anthropic", name: "Anthropic" },
  { id: "acme", name: "Acme 自建" },
];

/** 绑定 + 快照 + 挂组件 */
async function mount(): Promise<{ bridge: FakeSessionBridge; page: ReturnType<typeof render> }> {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<ModelPicker sessionId={SESSION} />);
  await tick();
  return { bridge, page };
}

/** 点开菜单并回好目录/显示名 */
async function openWithCatalog(mounted: Awaited<ReturnType<typeof mount>>): Promise<void> {
  const { bridge, page } = mounted;
  act(() => fireEvent.click(page.queryByTestId("model-picker")!));
  respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
  respond(bridge, "get_available_models", { models: CATALOG });
  await tick();
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
});

afterEach(() => {
  cleanup();
  resetStore();
});

describe("模型选择器", () => {
  test("点开即拉目录：loading 态（spinner + 文案），应答落目录后按 provider 分组", async () => {
    const { bridge, page } = await mount();
    // 绑定时的目录加载在途（store 共享在途，打开不重发）：菜单先画 loading
    act(() => fireEvent.click(page.queryByTestId("model-picker")!));
    await tick();
    expect(page.queryByTestId("model-menu")).not.toBeNull();
    expect(page.getByText("正在读取模型…")).not.toBeNull();
    // 应答落目录：分组标题两行（显示名 + id），模型项两行
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    respond(bridge, "get_available_models", { models: CATALOG });
    await tick();
    const heading = page.queryByTestId("model-provider-acme")!;
    expect(heading.textContent).toContain("Acme 自建");
    expect(heading.textContent).toContain("acme");
    const item = page.queryByTestId("model-acme-acme-one")!;
    expect(item.textContent).toContain("Acme One");
    expect(item.textContent).toContain("acme-one · 128k");
  });

  test("点开即聚焦搜索框（W5 定稿）", async () => {
    const mounted = await mount();
    await openWithCatalog(mounted);
    expect(document.activeElement).toBe(mounted.page.queryByTestId("model-search"));
  });

  test("方向键移动，Enter 选中（设计规格 §9.6）", async () => {
    const { bridge, page } = await mount();
    await openWithCatalog({ bridge, page });
    const search = page.queryByTestId("model-search")!;
    // 首项自动选中
    expect(page.queryByTestId("model-anthropic-claude-x")!.getAttribute("aria-selected")).toBe("true");
    // ↓ 移到第二项
    act(() => fireEvent.keyDown(search, { key: "ArrowDown" }));
    expect(page.queryByTestId("model-acme-acme-one")!.getAttribute("aria-selected")).toBe("true");
    // Enter 选中 → set_model
    act(() => fireEvent.keyDown(search, { key: "Enter" }));
    await tick();
    const set = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_model");
    expect(set.length).toBe(1);
    expect(set[0]).toMatchObject({ provider: "acme", modelId: "acme-one" });
  });

  test("搜索匹配 provider 显示名、provider id、模型 name、模型 id；分组随命中收敛", async () => {
    const mounted = await mount();
    const { page } = mounted;
    await openWithCatalog(mounted);
    const search = page.queryByTestId("model-search")!;
    // provider 显示名（中文关键词）
    act(() => fireEvent.change(search, { target: { value: "自建" } }));
    expect(page.queryByTestId("model-acme-acme-one")).not.toBeNull();
    expect(page.queryByTestId("model-anthropic-claude-x")).toBeNull();
    // provider id
    act(() => fireEvent.change(search, { target: { value: "anthropic" } }));
    expect(page.queryByTestId("model-anthropic-claude-x")).not.toBeNull();
    expect(page.queryByTestId("model-acme-acme-one")).toBeNull();
    // 模型 name
    act(() => fireEvent.change(search, { target: { value: "claude" } }));
    expect(page.queryByTestId("model-anthropic-claude-x")).not.toBeNull();
    expect(page.queryByTestId("model-acme-acme-one")).toBeNull();
    // 模型 id
    act(() => fireEvent.change(search, { target: { value: "acme-one" } }));
    expect(page.queryByTestId("model-acme-acme-one")).not.toBeNull();
    expect(page.queryByTestId("model-anthropic-claude-x")).toBeNull();
  });

  test("当前模型带勾；触发钮显示 provider 显示名 · 模型 id（等宽）", async () => {
    const mounted = await mount();
    const { page } = mounted;
    await openWithCatalog(mounted);
    expect(page.queryByTestId("model-anthropic-claude-x")!.getAttribute("data-checked")).toBe("true");
    expect(page.queryByTestId("model-acme-acme-one")!.getAttribute("data-checked")).toBeNull();
    act(() => fireEvent.keyDown(document, { key: "Escape" }));
    await tick();
    const trigger = page.queryByTestId("model-picker")!;
    expect(trigger.textContent).toContain("Anthropic");
    expect(trigger.textContent).toContain("claude-x");
    expect(trigger.getAttribute("aria-label")).toBe("Anthropic · claude-x");
    // 显示名来自 _zu/providers/list
    expect(providerNameOf("anthropic")).toBe("Anthropic");
  });

  test("无模型时触发钮是占位文案", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, model: undefined });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ModelPicker sessionId={SESSION} />);
    await tick();
    const trigger = page.queryByTestId("model-picker")!;
    expect(trigger.textContent).toContain("选择模型");
    expect(trigger.getAttribute("aria-label")).toBe("选择模型");
  });

  test("选模型发 set_model，成功才合上；失败菜单留着", async () => {
    const { bridge, page } = await mount();
    await openWithCatalog({ bridge, page });
    act(() => fireEvent.click(page.queryByTestId("model-acme-acme-one")!));
    await tick();
    const set = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_model");
    expect(set.length).toBe(1);
    expect(set[0]).toMatchObject({ provider: "acme", modelId: "acme-one" });
    // 应答没回来/失败前：菜单开着
    expect(page.queryByTestId("model-menu")).not.toBeNull();
    fail(bridge, "set_model", "模型拒绝");
    await tick();
    // 失败：菜单留着，错误落视图（页脚安静话的来源）
    expect(page.queryByTestId("model-menu")).not.toBeNull();
    expect(viewFor(SESSION)!.error).toBe("模型拒绝");
    // 重选并成功：菜单自己合上
    act(() => fireEvent.click(page.queryByTestId("model-acme-acme-one")!));
    respond(bridge, "set_model", { ...STATE_DATA.model, provider: "acme", id: "acme-one", name: "Acme One" });
    await tick();
    await tick();
    expect(page.queryByTestId("model-menu")).toBeNull();
  });

  test("错误态：destructive 原因 + model-retry 强制重拉；空目录：model-reason + model-retry", async () => {
    const { bridge, page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("model-picker")!));
    await tick();
    const firstCatalogs = bridge.sent.map((line) => JSON.parse(line).type).filter((type) => type === "get_available_models").length;
    fail(bridge, "get_available_models", "桥上一时没答上");
    await tick();
    expect(page.getByText("模型读取失败：桥上一时没答上")).not.toBeNull();
    // 重试 = force 拉取：再发一次目录请求
    act(() => fireEvent.click(page.queryByTestId("model-retry")!));
    await tick();
    const afterRetry = bridge.sent.map((line) => JSON.parse(line).type).filter((type) => type === "get_available_models").length;
    expect(afterRetry).toBe(firstCatalogs + 1);
    respond(bridge, "get_available_models", { models: CATALOG });
    await tick();
    expect(page.queryByTestId("model-acme-acme-one")).not.toBeNull();

    // 空目录：原因 + 重试
    cleanup();
    resetStore();
    const fresh = await mount();
    act(() => fireEvent.click(fresh.page.queryByTestId("model-picker")!));
    respond(fresh.bridge, "get_available_models", { models: [] });
    await tick();
    expect(fresh.page.queryByTestId("model-reason")!.textContent).toBe("没有可用的模型。");
    expect(fresh.page.queryByTestId("model-retry")).not.toBeNull();
    act(() => fireEvent.click(fresh.page.queryByTestId("model-retry")!));
    await tick();
    expect(
      fresh.bridge.sent.map((line) => JSON.parse(line).type).filter((type) => type === "get_available_models").length,
    ).toBe(2);
  });

  test("Esc 关闭模型菜单，焦点回到触发器", async () => {
    const mounted = await mount();
    const { page } = mounted;
    await openWithCatalog(mounted);
    const trigger = page.queryByTestId("model-picker")!;
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.keyDown(document, { key: "Escape" }));
    await tick();
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(page.queryByTestId("model-menu")).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  test("/model 命令的 store 信号开一次菜单，请求随后清掉", async () => {
    const { page } = await mount();
    expect(page.queryByTestId("model-menu")).toBeNull();
    act(() => {
      openModelMenuRequest.value = SESSION;
    });
    await tick();
    expect(page.queryByTestId("model-menu")).not.toBeNull();
    expect(openModelMenuRequest.value).toBeNull();
  });

  test("菜单开着时点 effort 触发器一次即切换（关旧开新，非模态）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(
      <>
        <ModelPicker sessionId={SESSION} />
        <EffortControl sessionId={SESSION} />
      </>,
    );
    await tick();
    respond(bridge, "get_available_thinking_levels", { levels: ["off", "low", "medium", "high"] });
    respond(bridge, "_zu/providers/list", { providers: PROVIDER_NAMES });
    respond(bridge, "get_available_models", { models: CATALOG });
    await tick();
    act(() => fireEvent.click(page.queryByTestId("model-picker")!));
    await tick();
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
    // 同一次交互（pointerdown 关旧、click 开新）：模型菜单合上、档位菜单展开
    act(() => fireEvent.pointerDown(page.queryByTestId("effort-picker")!));
    act(() => fireEvent.click(page.queryByTestId("effort-picker")!));
    await tick();
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("false");
    expect(page.queryByTestId("effort-picker")!.getAttribute("aria-expanded")).toBe("true");
  });
});
