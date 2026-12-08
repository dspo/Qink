/**
 * 问题卡（重设计）的组件测试：分页与 `n / total`、单选点击自动跳题、多选
 * 切换不推进、Other 行（互斥/附加/自动选中）、全键盘（↑↓/Tab/Space/Enter/
 * Esc、IME 门）、焦点即意图、草稿按 requestId 保留与退休清理、discuss
 * 开关移除。答案经 store 的 answerAsk 真的发上桥，断言的是线上的 payload。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { AskCard } from "./composer/ask-card";
import { bindBridge, resetStore } from "../store/sessions";
import { askCardFor, requestAskJump } from "../store/ask-drafts";
import { reduceMotion } from "../ui/glyphs";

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

function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
  bridge.pushLine(JSON.stringify(payload));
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

const QUESTIONS = [
  {
    question: "用哪个数据库？",
    header: "数据库",
    multiSelect: false,
    options: [
      { label: "SQLite", description: "零运维" },
      { label: "Postgres", description: "更强", recommendedReason: "并发更好" },
    ],
  },
  {
    question: "要不要加缓存？",
    header: "缓存",
    multiSelect: true,
    options: [
      { label: "Redis", description: "外部缓存" },
      { label: "不加", description: "先简单" },
    ],
  },
];

function announce(toolCallId: string, questions = QUESTIONS): Record<string, unknown> {
  return {
    type: "custom",
    id: `ask-announce-${toolCallId}`,
    parentId: null,
    timestamp: "2026-11-27T00:00:01.000Z",
    customType: "zu.ask",
    data: { toolCallId, args: { questions } },
  };
}

function receipt(toolCallId: string): Record<string, unknown> {
  return {
    type: "custom",
    id: `ask-receipt-${toolCallId}`,
    parentId: null,
    timestamp: "2026-11-27T00:00:02.000Z",
    customType: "zu.ask.answer",
    data: { toolCallId, response: { action: "cancel" } },
  };
}

function lastAskCommand(bridge: FakeSessionBridge): Record<string, unknown> {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "_zu/ask/answer");
  if (!line) throw new Error("桥上没有发出过 _zu/ask/answer");
  return JSON.parse(line);
}

function noAskCommand(bridge: FakeSessionBridge): boolean {
  return !bridge.sent.some((candidate) => JSON.parse(candidate).type === "_zu/ask/answer");
}

async function mount(questions = QUESTIONS, toolCallId = "tc-1") {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<AskCard sessionId={SESSION} />);
  act(() => event(bridge, { type: "entry_appended", entry: announce(toolCallId, questions) }));
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

/** 键盘高亮行的内描环（boxShadow inset）是否落在该行 */
function hasKbdRing(row: HTMLElement | null): boolean {
  return (row?.getAttribute("style") ?? "").includes("inset 0 0 0 2px");
}

function key(page: ReturnType<typeof render>, testId: string, init: Record<string, unknown>): void {
  act(() => fireEvent.keyDown(page.getByTestId(testId), init as never));
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("AskCard", () => {
  test("分页 n / total：单选点击自动跳下一题，多选点选不推进，提交送逐题答案", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("ask-card")).not.toBeNull();
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("1 / 2");
    expect(page.getByText("用哪个数据库？")).not.toBeNull();
    expect(page.getByText("（推荐）")).not.toBeNull();

    // 单选：点击即选中并自动跳下一题
    act(() => fireEvent.click(page.queryByTestId("ask-option-1")!));
    expect(page.getByText("要不要加缓存？")).not.toBeNull();
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("2 / 2");

    // 多选：切换勾选不推进
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.click(page.queryByTestId("ask-option-1")!));
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("2 / 2");
    act(() => fireEvent.click(page.queryByTestId("ask-submit")!));

    expect(lastAskCommand(bridge)).toMatchObject({
      type: "_zu/ask/answer",
      toolCallId: "tc-1",
      response: {
        action: "accept",
        answers: [{ kind: "option", labels: ["Postgres"] }, { kind: "option", labels: ["Redis", "不加"] }],
      },
    });
  });

  test("chevron 自由翻页草稿不丢；边界禁用；推荐标记带理由 tooltip", async () => {
    const { page } = await mount();
    expect(page.queryByTestId("ask-prev")!.getAttribute("aria-disabled")).toBe("true");
    expect(page.queryByTestId("ask-recommended-1")!.getAttribute("title")).toBe("并发更好");

    // Other 打字（单选页：Other 即选中态），再点选项＝选项让 Other 让位并自动跳题
    act(() => fireEvent.change(page.queryByTestId("ask-other")!, { target: { value: "先聊聊迁移成本" } }));
    expect(page.queryByTestId("ask-other-row")!.getAttribute("aria-checked")).toBe("true");
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("2 / 2");

    // 翻回来：选项选中态、Other 文字都在；Other 已让位（未选中）
    act(() => fireEvent.click(page.queryByTestId("ask-prev")!));
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("1 / 2");
    expect((page.queryByTestId("ask-other") as HTMLTextAreaElement).value).toBe("先聊聊迁移成本");
    expect(page.queryByTestId("ask-option-0")!.getAttribute("aria-checked")).toBe("true");
    expect(page.queryByTestId("ask-other-row")!.getAttribute("aria-checked")).toBe("false");

    // 末题的下一题 chevron 禁用
    act(() => fireEvent.click(page.queryByTestId("ask-next")!));
    expect(page.queryByTestId("ask-next")!.getAttribute("aria-disabled")).toBe("true");
  });

  test("Other：只打字是 custom；多选时 Other 与勾选并存为附加答案", async () => {
    // 只打字＝custom
    const one = [QUESTIONS[0]!];
    const first = await mount(one, "tc-custom");
    act(() => fireEvent.change(first.page.queryByTestId("ask-other")!, { target: { value: "  用 Mongo  " } }));
    expect(first.page.queryByTestId("ask-other-row")!.getAttribute("aria-checked")).toBe("true");
    act(() => fireEvent.click(first.page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(first.bridge)).toMatchObject({
      toolCallId: "tc-custom",
      response: { action: "accept", answers: [{ kind: "custom", text: "用 Mongo" }] },
    });
    // 收据让第一张卡退休，再挂第二张（卡渲染 pendingAsks[0]，不退休会叠卡）
    act(() => event(first.bridge, { type: "entry_appended", entry: receipt("tc-custom") }));
    await act(async () => {
      await tick();
    });
    cleanup();

    // 多选：勾选 + Other 文字＝labels + text 附加
    const second = await mount([QUESTIONS[1]!], "tc-multi-other");
    act(() => fireEvent.click(second.page.queryByTestId("ask-option-0")!));
    act(() => fireEvent.change(second.page.queryByTestId("ask-other")!, { target: { value: "再加个本地缓存" } }));
    expect(second.page.queryByTestId("ask-option-0")!.getAttribute("aria-checked")).toBe("true");
    expect(second.page.queryByTestId("ask-other-row")!.getAttribute("aria-checked")).toBe("true");
    act(() => fireEvent.click(second.page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(second.bridge)).toMatchObject({
      toolCallId: "tc-multi-other",
      response: { action: "accept", answers: [{ kind: "option", labels: ["Redis"], text: "再加个本地缓存" }] },
    });
  });

  test("键盘：↑↓/Tab 循环导航（含 Other 行）、Space 选中/勾选、Enter 进 Other、Esc 回退/忽略", async () => {
    const { bridge, page } = await mount();
    const card = () => page.queryByTestId("ask-card")!;

    // 初始不预选
    expect(hasKbdRing(page.queryByTestId("ask-option-0"))).toBe(false);

    // ArrowDown 逐行：选项 0 → 选项 1 → Other 行 → 回绕选项 0
    key(page, "ask-card", { key: "ArrowDown" });
    expect(hasKbdRing(page.queryByTestId("ask-option-0"))).toBe(true);
    key(page, "ask-card", { key: "ArrowDown" });
    expect(hasKbdRing(page.queryByTestId("ask-option-1"))).toBe(true);
    key(page, "ask-card", { key: "ArrowDown" });
    expect(hasKbdRing(page.queryByTestId("ask-other-row"))).toBe(true);
    key(page, "ask-card", { key: "ArrowDown" });
    expect(hasKbdRing(page.queryByTestId("ask-option-0"))).toBe(true);

    // Shift+Tab 反向回到 Other 行；Enter 在 Other 行＝进入输入
    key(page, "ask-card", { key: "Tab", shiftKey: true });
    expect(hasKbdRing(page.queryByTestId("ask-other-row"))).toBe(true);
    key(page, "ask-card", { key: "Enter" });
    expect((document.activeElement as HTMLElement).getAttribute("data-testid")).toBe("ask-other");

    // 焦点在 Other 行首按 ArrowUp＝离开输入回到行导航（上一行＝选项 1）
    key(page, "ask-other", { key: "ArrowUp" });
    expect(hasKbdRing(page.queryByTestId("ask-option-1"))).toBe(true);

    // Space 在单选页＝选中并自动跳题
    key(page, "ask-card", { key: " " });
    expect(page.getByText("要不要加缓存？")).not.toBeNull();

    // 多选页 Space＝勾选不推进
    key(page, "ask-card", { key: "ArrowDown" });
    key(page, "ask-card", { key: " " });
    expect(page.queryByTestId("ask-option-0")!.getAttribute("aria-checked")).toBe("true");
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("2 / 2");

    // Esc 回上一题，草稿还在
    key(page, "ask-card", { key: "Escape" });
    expect(page.getByText("用哪个数据库？")).not.toBeNull();
    expect(page.queryByTestId("ask-option-1")!.getAttribute("aria-checked")).toBe("true");
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("1 / 2");

    // 首题 Esc＝忽略整张卡（cancel）
    expect(card()).not.toBeNull();
    key(page, "ask-card", { key: "Escape" });
    expect(lastAskCommand(bridge)).toMatchObject({ toolCallId: "tc-1", response: { action: "cancel" } });
  });

  test("Other 行内 Enter＝继续（末题提交），⌘Enter 直接送，IME 组合期按键不动", async () => {
    const { bridge, page } = await mount([QUESTIONS[1]!], "tc-kbd-other");
    act(() => fireEvent.change(page.queryByTestId("ask-other")!, { target: { value: "只加 Redis" } }));

    // IME 组合期的 Enter 是选字，不推进不发命令
    key(page, "ask-other", { key: "Enter", isComposing: true });
    expect(noAskCommand(bridge)).toBe(true);

    // ⌘Enter 直接送整卡
    key(page, "ask-other", { key: "Enter", metaKey: true });
    expect(lastAskCommand(bridge)).toMatchObject({
      toolCallId: "tc-kbd-other",
      response: { action: "accept", answers: [{ kind: "custom", text: "只加 Redis" }] },
    });
  });

  test("Other textarea 内 Space 是输入内容：不被行级 press 吞掉（不 preventDefault），空格能进草稿与提交 payload；选项行 Space 选中语义不变", async () => {
    const { bridge, page } = await mount([QUESTIONS[0]!], "tc-other-space");
    const other = page.queryByTestId("ask-other")!;
    act(() => other.focus());
    // Space keydown 冒泡到行级 View：不得被 preventDefault（否则真实浏览器
    // 里空格敲不进 textarea）；fireEvent 返回 true 即未被吞
    let spaceAlive = false;
    act(() => {
      spaceAlive = fireEvent.keyDown(other, { key: " " });
    });
    expect(spaceAlive).toBe(true);
    // 带空格的文本进草稿，⌘Enter 提交后 payload 原样保留空格
    act(() => fireEvent.change(other, { target: { value: "hello world" } }));
    key(page, "ask-other", { key: "Enter", metaKey: true });
    expect(lastAskCommand(bridge)).toMatchObject({
      toolCallId: "tc-other-space",
      response: { action: "accept", answers: [{ kind: "custom", text: "hello world" }] },
    });
  });

  test("选项行自身的 Space/Enter 键盘激活语义不变（行级 press 照常选中）", async () => {
    const { page } = await mount();
    // 单选页：选项行上 Space＝选中并自动跳题（target 是行自身，非输入框）
    let spaceHandled = true;
    act(() => {
      spaceHandled = fireEvent.keyDown(page.getByTestId("ask-option-0"), { key: " " });
    });
    expect(spaceHandled).toBe(false); // 行激活道 preventDefault 保全
    expect(page.getByText("要不要加缓存？")).not.toBeNull();
    expect(page.queryByTestId("ask-progress")!.textContent).toBe("2 / 2");
  });

  test("焦点即意图：导航过点继续自动补选聚焦项；从未导航＝明确跳过（空答案）", async () => {
    // 从未导航：继续＝空答案送出（跳过该题）
    const first = await mount([QUESTIONS[0]!], "tc-skip-empty");
    act(() => fireEvent.click(first.page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(first.bridge)).toMatchObject({
      response: { action: "accept", answers: [{ kind: "option", labels: [] }] },
    });
    // 收据退休第一张卡再重挂（卡渲染 pendingAsks[0]，不退休会叠卡）
    act(() => event(first.bridge, { type: "entry_appended", entry: receipt("tc-skip-empty") }));
    await act(async () => {
      await tick();
    });
    cleanup();

    // 导航过（但没点选）：继续＝补选聚焦项并落到下一页；第二题未导航空着＝跳过
    const second = await mount(QUESTIONS, "tc-focus-intent");
    key(second.page, "ask-card", { key: "ArrowDown" });
    key(second.page, "ask-card", { key: "ArrowDown" }); // 高亮选项 1
    act(() => fireEvent.click(second.page.queryByTestId("ask-submit")!));
    expect(second.page.getByText("要不要加缓存？")).not.toBeNull();
    act(() => fireEvent.click(second.page.queryByTestId("ask-submit")!));
    expect(lastAskCommand(second.bridge)).toMatchObject({
      toolCallId: "tc-focus-intent",
      response: {
        action: "accept",
        answers: [{ kind: "option", labels: ["Postgres"] }, { kind: "option", labels: [] }],
      },
    });
  });

  test("多选页 Enter／继续钮推进而非切换；主按钮文案随页变化（继续→提交）", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("ask-submit")!.textContent).toBe("继续");
    act(() => fireEvent.click(page.queryByTestId("ask-option-0")!));
    expect(page.getByText("要不要加缓存？")).not.toBeNull();
    expect(page.queryByTestId("ask-submit")!.textContent).toBe("提交");

    // 勾选选项 0，高亮移到选项 1，Enter＝推进（不是切换选项 1，也不重复勾选）
    key(page, "ask-card", { key: "ArrowDown" });
    key(page, "ask-card", { key: " " });
    key(page, "ask-card", { key: "ArrowDown" });
    key(page, "ask-card", { key: "Enter" });
    expect(lastAskCommand(bridge)).toMatchObject({
      toolCallId: "tc-1",
      response: {
        action: "accept",
        answers: [{ kind: "option", labels: ["SQLite"] }, { kind: "option", labels: ["Redis"] }],
      },
    });
  });

  test("discuss 开关已移除：卡片没有 discuss 入口，打字提交不产 discuss 答案", async () => {
    const { bridge, page } = await mount([QUESTIONS[0]!], "tc-no-discuss");
    expect(page.queryByTestId("ask-discuss-toggle")).toBeNull();
    act(() => fireEvent.change(page.queryByTestId("ask-other")!, { target: { value: "想先聊聊" } }));
    act(() => fireEvent.click(page.queryByTestId("ask-submit")!));
    const payload = lastAskCommand(bridge) as { response: { answers: Array<{ kind: string }> } };
    for (const answer of payload.response.answers) expect(answer.kind).not.toBe("discuss");
    expect(payload.response.answers[0]).toMatchObject({ kind: "custom", text: "想先聊聊" });
  });

  test("草稿按 requestId 持久化：卸载重挂不丢；收据退休即清理", async () => {
    const { bridge, page } = await mount(QUESTIONS, "tc-draft");
    act(() => fireEvent.change(page.queryByTestId("ask-other")!, { target: { value: "草稿还在吗" } }));
    act(() => fireEvent.click(page.queryByTestId("ask-option-1")!));
    expect(askCardFor("tc-draft").drafts[0]).toMatchObject({ picked: 1, otherText: "草稿还在吗" });

    // 卸载重挂（模拟切会话回来）：分页位置与草稿都在
    page.unmount();
    const again = render(<AskCard sessionId={SESSION} />);
    expect(again.queryByTestId("ask-progress")!.textContent).toBe("2 / 2");
    act(() => fireEvent.click(again.queryByTestId("ask-prev")!));
    expect(again.queryByTestId("ask-option-1")!.getAttribute("aria-checked")).toBe("true");
    expect((again.queryByTestId("ask-other") as HTMLTextAreaElement).value).toBe("草稿还在吗");

    // 收据到达：卡片退休，草稿一并清理
    act(() => event(bridge, { type: "entry_appended", entry: receipt("tc-draft") }));
    await act(async () => {
      await tick();
    });
    expect(again.queryByTestId("ask-card")).toBeNull();
    expect(askCardFor("tc-draft").drafts[0]).toBeUndefined();
  });

  test("忽略发 cancel；收据条目到达后卡片撤下", async () => {
    const { bridge, page } = await mount([QUESTIONS[0]!], "tc-ignore");
    act(() => fireEvent.click(page.queryByTestId("ask-ignore")!));
    expect(lastAskCommand(bridge)).toMatchObject({
      toolCallId: "tc-ignore",
      response: { action: "cancel" },
    });
    expect(page.queryByTestId("ask-card")).not.toBeNull();
    act(() => event(bridge, { type: "entry_appended", entry: receipt("tc-ignore") }));
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("ask-card")).toBeNull();
  });
});

/** 注意力描边与跳转 flash（issue_14）：pending 期间 warn 轮廓常显；
 * requestAskJump / 宿主 askJumpSeq 递增 → 滚动到卡 + warn 光环闪现 */
describe("AskCard 注意力与跳转（issue_14）", () => {
  test("pending 期间 warn 描边常显；跳转 flash 光环出现并到点自散", async () => {
    const { page } = await mount();
    const card = page.queryByTestId("ask-card")!;
    // 注意力描边：卡只在待答时存在，边框即 warn
    expect(card.getAttribute("style")).toContain("border-color");
    expect(card.getAttribute("style")).toContain("warn");
    expect(card.getAttribute("style")).not.toContain("0 0 0 2px");
    // 滚动到卡（block nearest，不强制 auto-scroll）：stub scrollIntoView 记录参数
    const scrolls: Array<Record<string, unknown>> = [];
    (card as unknown as { scrollIntoView: (opts: Record<string, unknown>) => void }).scrollIntoView =
      (opts) => scrolls.push(opts);
    act(() => requestAskJump());
    await act(async () => {
      await tick();
    });
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]).toMatchObject({ block: "nearest" });
    expect(card.getAttribute("style")).toContain("0 0 0 2px");
    // flash 到点自散（1200ms），描边仍在
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
    });
    expect(card.getAttribute("style")).not.toContain("0 0 0 2px");
    expect(card.getAttribute("style")).toContain("warn");
  });

  test("宿主 askJumpSeq 递增触发跳转；绑定时的现值是基准（不重放旧意图）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bridge.askJumpSeq = 5; // 绑定前宿主已递过 5 次：重载不重放
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<AskCard sessionId={SESSION} />);
    act(() => event(bridge, { type: "entry_appended", entry: announce("tc-jump") }));
    await act(async () => {
      await tick();
    });
    const card = page.queryByTestId("ask-card")!;
    const scrolls: unknown[] = [];
    (card as unknown as { scrollIntoView: (opts: unknown) => void }).scrollIntoView = (opts) => scrolls.push(opts);
    expect(scrolls).toHaveLength(0);
    act(() => bridge.emitAskJump());
    await act(async () => {
      await tick();
    });
    expect(scrolls).toHaveLength(1);
    expect(card.getAttribute("style")).toContain("0 0 0 2px");
  });

  test("reduceMotion 旗标切换不重跑上一次跳转；新跳转按新旗标取滚动行为", async () => {
    const { page } = await mount();
    const card = page.queryByTestId("ask-card")!;
    const scrolls: Array<Record<string, unknown>> = [];
    (card as unknown as { scrollIntoView: (opts: Record<string, unknown>) => void }).scrollIntoView =
      (opts) => scrolls.push(opts);
    act(() => requestAskJump());
    await act(async () => {
      await tick();
    });
    expect(scrolls).toHaveLength(1);
    expect(scrolls[0]).toMatchObject({ behavior: "smooth" });
    // flash 到点自散，回到无光环基线
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1300));
    });
    expect(card.getAttribute("style")).not.toContain("0 0 0 2px");
    // 切换系统「减少动效」偏好：happy-dom 的 device 设置 + resize 驱动
    // MediaQueryList change → glyphs 的 reduceMotion signal
    const device = (window as unknown as {
      happyDOM: { settings: { device: { prefersReducedMotion: string } } };
    }).happyDOM.settings.device;
    const prev = device.prefersReducedMotion;
    try {
      device.prefersReducedMotion = "reduce";
      act(() => window.dispatchEvent(new Event("resize")));
      await act(async () => {
        await tick();
      });
      expect(reduceMotion()).toBe(true);
      // 旗标切换只改偏好，不是新的跳转意图：不重跑 scroll+flash+重置计时
      expect(scrolls).toHaveLength(1);
      expect(card.getAttribute("style")).not.toContain("0 0 0 2px");
      // 下一次跳转现取新旗标：auto（非平滑）
      act(() => requestAskJump());
      await act(async () => {
        await tick();
      });
      expect(scrolls).toHaveLength(2);
      expect(scrolls[1]).toMatchObject({ block: "nearest", behavior: "auto" });
    } finally {
      // 还原偏好（signal 是模块级常驻，不还原则污染后续用例）
      device.prefersReducedMotion = prev;
      act(() => window.dispatchEvent(new Event("resize")));
      await act(async () => {
        await tick();
      });
    }
  });
});
