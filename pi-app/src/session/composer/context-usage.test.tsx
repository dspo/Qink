/**
 * 上下文占用环与组成面板（v2）的组件测试：头条（harness 单一测量源：混合式/
 * 纯估算旁标/诚实未知态，usage 专线优先）、分类行占已用%、分段条（chars 占比
 * + 单蓝色阶）、缓存命中率显示阈值、下钻（默认 8 + 再显示）、空态与 phase
 * 标签；触发器（纯图标）的 hover 开合、usage 专线渲染隔离（renderProbe 计数
 * 回归）、开合不惊动焦点（Base UI 的 initialFocus/finalFocus=false）与桌面
 * 点击不切换。经假桥走完整链路（store 的拉取真的发线）。v1 的
 * context-composition-panel.test.tsx 与 composer.test 的触发器/隔离用例逐条
 * 移植，驱动方式随 v2 实现（直接渲染触发器组件）调整。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "@/bridge/fake";
import { ContextCompositionPanel, ContextUsageTrigger } from "./context-usage";
import { bindBridge, contextCompositionFor, resetStore, setContextCompositionOpen, usageFor, views } from "@/store/sessions";
import { setLocale } from "@/ui/i18n";

const globalFlags = globalThis as { BASE_UI_ANIMATIONS_DISABLED?: boolean };
globalFlags.BASE_UI_ANIMATIONS_DISABLED = true;

const SESSION = "test-session";

async function tick(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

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

/** 分解夹具：Σchars=80000 → messages 60% / system_tools 25% / system_prompt 15%；
 * 头条测量 contextUsage：tokens=20000 / 200000 → 10%（混合式，usageTokens>0 无
 * 旁标）。messages 12 条 items（下钻分页用）。 */
function compositionData(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    revision: 1,
    phase: "request",
    measuredAt: 1764200000000,
    tokenMethod: "estimated",
    model: { providerId: "anthropic", modelId: "claude-x", contextWindow: 200000 },
    estimatedTokens: 20000,
    providerInputTokens: 19000,
    providerContextTokens: 20000,
    freeTokens: 180000,
    categories: [
      {
        id: "messages",
        tokens: 12000,
        chars: 48000,
        items: Array.from({ length: 12 }, (_, index) => ({ name: `msg-${index + 1}`, tokens: 1200 - index * 100 })),
      },
      {
        id: "system_tool_schemas",
        tokens: 5000,
        chars: 20000,
        items: [
          { name: "read", tokens: 3000 },
          { name: "bash", tokens: 2000 },
        ],
      },
      { id: "system_prompt", tokens: 3000, chars: 12000 },
    ],
    coarse: [
      { id: "system_prompt", tokens: 3000, chars: 12000 },
      { id: "messages", tokens: 12000, chars: 48000 },
      { id: "system_tools", tokens: 5000, chars: 20000 },
    ],
    cache: { hitRate: 0.9, read: 900, write: 100, input: 1000 },
    contextUsage: { tokens: 20000, contextWindow: 200000, percent: 10, usageTokens: 20000 },
    ...overrides,
  };
}

/** 绑定 + 快照 + 打开面板拉一次 + 应答落投影，然后挂面板 */
async function mountPanel(data: unknown): Promise<{ bridge: FakeSessionBridge; page: ReturnType<typeof render> }> {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  setContextCompositionOpen(SESSION, true);
  respond(bridge, "_zu/context/composition", data);
  await tick();
  const page = render(<ContextCompositionPanel sessionId={SESSION} />);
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

describe("上下文组成面板", () => {
  test("头条：混合式测量 used/size (10%)，phase=request 标「最近请求」，无「估算」旁标", async () => {
    const { page } = await mountPanel(compositionData());
    expect(page.queryByTestId("context-headline")!.textContent).toBe("20k / 200k (10%)");
    expect(page.queryByTestId("context-phase")!.textContent).toBe("最近请求");
    expect(page.queryByTestId("context-estimated")).toBeNull();
  });

  test("头条订阅 usage 专线：message_update 的同口径测量优先于组成快照；分段条仍走快照", async () => {
    const { bridge, page } = await mountPanel(compositionData());
    expect(page.queryByTestId("context-headline")!.textContent).toBe("20k / 200k (10%)");
    act(() =>
      bridge.pushLine(
        JSON.stringify({
          type: "message_update",
          usage: { input: 28000, output: 2000, cacheRead: 0, cacheWrite: 0, totalTokens: 30000, cost: { total: 0 } },
          contextUsage: { tokens: 30000, contextWindow: 200000, percent: 15, usageTokens: 30000 },
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
        }),
      ),
    );
    // 头条跟会话当前态；分解（分段条总宽）仍是组成快照的 10%
    expect(page.queryByTestId("context-headline")!.textContent).toBe("30k / 200k (15%)");
    expect(page.queryByTestId("context-bar")!.style.width).toBe("10%");
  });

  test("头条未知态：tokens:null → 「— / size」+「待下一次响应」，不回落估算；分解照常、分段条不画", async () => {
    const { page } = await mountPanel(
      compositionData({ contextUsage: { tokens: null, contextWindow: 200000, percent: null, usageTokens: 0 } }),
    );
    expect(page.queryByTestId("context-headline")!.textContent).toBe("— / 200k");
    expect(page.queryByTestId("context-unknown")!.textContent).toBe("待下一次响应");
    expect(page.queryByTestId("context-estimated")).toBeNull();
    expect(page.queryByTestId("context-bar")).toBeNull();
    expect(page.queryAllByTestId(/^context-category-/).length).toBe(3);
  });

  test("分类行：按 chars 降序，右对齐占已用百分比（不是占窗口）；默认不显下钻", async () => {
    const { page } = await mountPanel(compositionData());
    const rows = page.queryAllByTestId(/^context-category-/);
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual([
      "context-category-messages",
      "context-category-system_tools",
      "context-category-system_prompt",
    ]);
    expect(rows[0]!.textContent).toContain("消息");
    expect(rows[0]!.textContent).toContain("60%");
    expect(rows[1]!.textContent).toContain("系统工具");
    expect(rows[1]!.textContent).toContain("25%");
    expect(rows[2]!.textContent).toContain("系统提示词");
    expect(rows[2]!.textContent).toContain("15%");
    // 默认收起（对齐截图）：不显示分项 token
    expect(page.queryByTestId("context-items-messages")).toBeNull();
    expect(rows[0]!.textContent).not.toContain("1.2k");
  });

  test("可展开分类行的折叠暗示（去尖角定案）：行内无 chevron svg、颜色过渡提亮；aria-expanded 随开合变化", async () => {
    const { page } = await mountPanel(compositionData());
    const row = page.queryByTestId("context-category-messages")!;
    // 去尖角：行内没有任何暗示开合的 chevron 图标
    const chevrons = Array.from(row.querySelectorAll("svg")).filter((svg) => /chevron/i.test(svg.getAttribute("class") ?? ""));
    expect(chevrons.length).toBe(0);
    // 颜色暗示：静默次要色，hover / 键盘聚焦提亮到前景色，不带底色高亮
    expect(row.className).toContain("transition-colors");
    expect(row.className).toContain("hover:text-foreground");
    expect(row.className).toContain("focus-visible:text-foreground");
    expect(row.className).not.toMatch(/hover:bg-/);
    // aria-expanded 随开合变化
    expect(row.getAttribute("aria-expanded")).toBe("false");
    act(() => fireEvent.click(row));
    expect(page.queryByTestId("context-items-messages")).not.toBeNull();
    expect(row.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.click(row));
    expect(row.getAttribute("aria-expanded")).toBe("false");
    // 只读行（无下钻）不参与暗示：行文字保持前景色，也没有开合语义
    const plain = page.queryByTestId("context-category-system_prompt")!;
    const plainLabel = Array.from(plain.querySelectorAll("span")).find((span) => span.textContent === "系统提示词")!;
    expect(plainLabel.className).toContain("text-foreground");
    expect(plain.className).not.toContain("hover:text-foreground");
    expect(plain.getAttribute("aria-expanded")).toBeNull();
  });

  test("分段条：总宽 = used/size，段宽按 chars 占比，单蓝色阶最大最深", async () => {
    const { page } = await mountPanel(compositionData());
    const bar = page.queryByTestId("context-bar")!;
    expect(bar.style.width).toBe("10%");
    const segments = bar.querySelectorAll("[data-testid=context-segment]");
    expect(segments.length).toBe(3);
    expect((segments[0] as HTMLElement).style.width).toBe("60%");
    expect((segments[1] as HTMLElement).style.width).toBe("25%");
    expect((segments[2] as HTMLElement).style.width).toBe("15%");
    expect((segments[0] as HTMLElement).style.getPropertyValue("--segment-color")).toContain("100%");
    expect((segments[2] as HTMLElement).style.getPropertyValue("--segment-color")).toContain("40%");
  });

  test("无 coarse/Σchars≤0：退化单色条，分类行消失，命中率行照常", async () => {
    const { page } = await mountPanel(compositionData({ coarse: [], categories: [] }));
    const segments = page.queryByTestId("context-bar")!.querySelectorAll("[data-testid=context-segment]");
    expect(segments.length).toBe(1);
    expect((segments[0] as HTMLElement).style.width).toBe("100%");
    expect(page.queryAllByTestId(/^context-category-/).length).toBe(0);
    expect(page.queryByTestId("context-cache-hit")!.textContent).toContain("90%");
  });

  test("缓存命中率：≥0.78 显示（≤1 位小数）；null 或低值整行隐藏", async () => {
    const { page } = await mountPanel(compositionData({ cache: { hitRate: 0.855, read: 1, write: 0, input: 1 } }));
    expect(page.queryByTestId("context-cache-hit")!.textContent).toContain("85.5%");
    cleanup();
    resetStore();
    const low = await mountPanel(compositionData({ cache: { hitRate: 0.5, read: 1, write: 0, input: 1 } }));
    expect(low.page.queryByTestId("context-cache-hit")).toBeNull();
    cleanup();
    resetStore();
    const none = await mountPanel(compositionData({ cache: { hitRate: null, read: 0, write: 0, input: 0 } }));
    expect(none.page.queryByTestId("context-cache-hit")).toBeNull();
  });

  test("下钻：展开默认 8 条 + 「再显示 N 项」；再显示后全量、按钮消失；标「估算」", async () => {
    const { page } = await mountPanel(compositionData());
    act(() => fireEvent.click(page.queryByTestId("context-category-messages")!));
    const items = page.queryByTestId("context-items-messages")!;
    expect(items.textContent).toContain("估算");
    expect(items.textContent).toContain("msg-1");
    expect(items.textContent).toContain("msg-8");
    expect(items.textContent).not.toContain("msg-9");
    const more = page.queryByTestId("context-more-messages")!;
    expect(more.textContent).toBe("再显示 4 项");
    act(() => fireEvent.click(more));
    expect(page.queryByTestId("context-items-messages")!.textContent).toContain("msg-12");
    expect(page.queryByTestId("context-more-messages")).toBeNull();
    // 收起：再点分类行
    act(() => fireEvent.click(page.queryByTestId("context-category-messages")!));
    expect(page.queryByTestId("context-items-messages")).toBeNull();
  });

  test("下钻映射：system_tools 收 system_tool_schemas 的 items；无 items 的行不可展开", async () => {
    const { page } = await mountPanel(compositionData());
    act(() => fireEvent.click(page.queryByTestId("context-category-system_tools")!));
    const items = page.queryByTestId("context-items-system_tools")!;
    expect(items.textContent).toContain("read");
    expect(items.textContent).toContain("3k");
    expect(items.textContent).toContain("bash");
    // system_prompt 无 items：点了也不展开（不是按钮）
    act(() => fireEvent.click(page.queryByTestId("context-category-system_prompt")!));
    expect(page.queryByTestId("context-items-system_prompt")).toBeNull();
    expect(document.querySelector("button[data-testid=context-category-system_prompt]")).toBeNull();
  });

  test("纯估算测量（usageTokens=0）旁标「估算」；phase 小标只描述分解快照来源", async () => {
    const { page } = await mountPanel(
      compositionData({
        phase: "draft-preview",
        providerInputTokens: null,
        providerContextTokens: null,
        estimatedTokens: 18000,
        contextUsage: { tokens: 18000, contextWindow: 200000, percent: 9, usageTokens: 0 },
      }),
    );
    expect(page.queryByTestId("context-headline")!.textContent).toBe("18k / 200k (9%)");
    expect(page.queryByTestId("context-estimated")!.textContent).toBe("估算");
    expect(page.queryByTestId("context-phase")!.textContent).toBe("预演");
  });

  test("混合式测量在 draft-preview 分解下也不加旁标（头条与 phase 解耦）", async () => {
    const { page } = await mountPanel(
      compositionData({ phase: "draft-preview", providerInputTokens: null, providerContextTokens: null }),
    );
    expect(page.queryByTestId("context-headline")!.textContent).toBe("20k / 200k (10%)");
    expect(page.queryByTestId("context-estimated")).toBeNull();
    expect(page.queryByTestId("context-phase")!.textContent).toBe("预演");
  });

  test("空态：enabled:false、无测量且无分解、size≤0 → 「当前版本不支持上下文组成」", async () => {
    const { page } = await mountPanel(compositionData({ enabled: false }));
    expect(page.queryByTestId("context-composition-empty")!.textContent).toBe("当前版本不支持上下文组成");
    cleanup();
    resetStore();
    const zero = await mountPanel(
      compositionData({
        coarse: [],
        categories: [],
        contextUsage: { tokens: 0, contextWindow: 200000, percent: 0, usageTokens: 0 },
      }),
    );
    expect(zero.page.queryByTestId("context-composition-empty")).not.toBeNull();
    cleanup();
    resetStore();
    const noWindow = await mountPanel(
      compositionData({ contextUsage: { tokens: null, contextWindow: 0, percent: null, usageTokens: 0 } }),
    );
    expect(noWindow.page.queryByTestId("context-composition-empty")).not.toBeNull();
  });
});

describe("上下文触发器（ContextUsageTrigger × Popover，纯图标）", () => {
  /** 绑定 + 快照 + 挂触发器 + 推一条带同口径测量的 usage */
  async function mountTrigger(): Promise<{ bridge: FakeSessionBridge; page: ReturnType<typeof render> }> {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ContextUsageTrigger sessionId={SESSION} />);
    await tick();
    act(() =>
      bridge.pushLine(
        JSON.stringify({
          type: "message_update",
          usage: { input: 18000, output: 2000, cacheRead: 0, cacheWrite: 0, totalTokens: 20000, cost: { total: 0 } },
          contextUsage: { tokens: 20000, contextWindow: 200000, percent: 10, usageTokens: 20000 },
          assistantMessageEvent: { type: "start" },
        }),
      ),
    );
    return { bridge, page };
  }

  test("触发器常驻纯图标：无测量时也在（环弧长 0），无数字读数", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ContextUsageTrigger sessionId={SESSION} />);
    await tick();
    const trigger = page.queryByTestId("session-context-trigger")!;
    expect(trigger.getAttribute("aria-label")).toBe("上下文占用");
    const circumference = 2 * Math.PI * 4.5;
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(`0 ${circumference}`);
    // 页脚各项是各自的控件，没有 v1 行内点分列表的前导分隔点
    expect(trigger.parentElement!.textContent).not.toContain("·");
  });

  test("hover 即开：发一次 composition 拉取，应答落面板；头条优先 usage 专线的测量", async () => {
    const { bridge, page } = await mountTrigger();
    const trigger = page.queryByTestId("session-context-trigger")!;
    expect(page.queryByTestId("context-composition")).toBeNull();
    act(() => fireEvent.pointerOver(trigger, { pointerType: "mouse" }));
    await tick();
    // 开面板拉一次
    expect(bridge.sent.map((line) => JSON.parse(line).type).filter((type) => type === "_zu/context/composition").length).toBe(1);
    respond(bridge, "_zu/context/composition", compositionData());
    await tick();
    expect(page.queryByTestId("context-composition")!.textContent).toContain("上下文容量");
    expect(page.queryByTestId("context-headline")!.textContent).toBe("20k / 200k (10%)");
    expect(contextCompositionFor(SESSION)?.data?.revision).toBe(1);
    // 小环弧长跟 usage 专线：20000/200000 → 10%
    const circumference = 2 * Math.PI * 4.5;
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(
      `${0.1 * circumference} ${circumference}`,
    );
  });

  test("开合不惊动焦点：hover 开不抢焦点，离开缓关也不把焦点拉回触发器", async () => {
    const { page } = await mountTrigger();
    const trigger = page.queryByTestId("session-context-trigger")!;
    // 模拟编辑器的焦点在别处
    const outside = document.createElement("button");
    document.body.appendChild(outside);
    outside.focus();
    expect(document.activeElement).toBe(outside);
    // hover 开：弹层出现，焦点原封不动
    act(() => fireEvent.pointerOver(trigger, { pointerType: "mouse" }));
    await tick();
    expect(page.queryByTestId("context-composition-popover")).not.toBeNull();
    expect(document.activeElement).toBe(outside);
    // 指针离开缓关：弹层撤下，焦点仍原封不动
    act(() => fireEvent.pointerOut(trigger, { pointerType: "mouse", relatedTarget: document.body }));
    await wait(200);
    expect(page.queryByTestId("context-composition-popover")).toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  test("桌面 hover 已开时点击触发器不切换；触屏走 click 切换", async () => {
    const { page } = await mountTrigger();
    const trigger = page.queryByTestId("session-context-trigger")!;
    act(() => fireEvent.pointerOver(trigger, { pointerType: "mouse" }));
    await tick();
    expect(page.queryByTestId("context-composition-popover")).not.toBeNull();
    // 桌面 click：不关（v1 的 preventDefault 语义）
    act(() => fireEvent.click(trigger));
    await tick();
    expect(page.queryByTestId("context-composition-popover")).not.toBeNull();
    cleanup();
    resetStore();

    // 触屏：pointerdown 记触屏，click 切换（开）
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page2 = render(<ContextUsageTrigger sessionId={SESSION} />);
    await tick();
    const trigger2 = page2.queryByTestId("session-context-trigger")!;
    act(() => {
      fireEvent.pointerDown(trigger2, { pointerType: "touch" });
      fireEvent.click(trigger2);
    });
    await tick();
    expect(page2.queryByTestId("context-composition-popover")).not.toBeNull();
    // 再 click：合上
    act(() => {
      fireEvent.pointerDown(trigger2, { pointerType: "touch" });
      fireEvent.click(trigger2);
    });
    await wait(200);
    expect(page2.queryByTestId("context-composition-popover")).toBeNull();
  });

  test("压缩落定后：头条回未知态（— / size + 待下一次响应）、小环弧长归零、分段条消失", async () => {
    const { bridge, page } = await mountTrigger();
    const circumference = 2 * Math.PI * 4.5;
    // 压缩前：usage 专线 20k/200k → 小环 10% 弧长
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(
      `${0.1 * circumference} ${circumference}`,
    );
    const trigger = page.queryByTestId("session-context-trigger")!;
    act(() => fireEvent.pointerOver(trigger, { pointerType: "mouse" }));
    await tick();
    respond(bridge, "_zu/context/composition", compositionData());
    await tick();
    expect(page.queryByTestId("context-headline")!.textContent).toBe("20k / 200k (10%)");
    // 手动压缩落定：usage 专线清掉 + 面板重拉；harness 测量源已判 tokens:null
    //（post-compaction 守卫）——头条不得再拿旧 usage 专线冒充当前测量
    act(() =>
      bridge.pushLine(
        JSON.stringify({
          type: "compaction_end",
          reason: "manual",
          result: { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 20000 },
          aborted: false,
          willRetry: false,
        }),
      ),
    );
    await tick();
    respond(
      bridge,
      "_zu/context/composition",
      compositionData({ revision: 2, contextUsage: { tokens: null, contextWindow: 200000, percent: null, usageTokens: 0 } }),
    );
    await tick();
    // 头条：诚实未知态，无「估算」旁标（旧 usageTokens>0 的残影不得冒充混合式）
    expect(page.queryByTestId("context-headline")!.textContent).toBe("— / 200k");
    expect(page.queryByTestId("context-unknown")!.textContent).toBe("待下一次响应");
    expect(page.queryByTestId("context-estimated")).toBeNull();
    expect(page.queryByTestId("context-bar")).toBeNull();
    // 小环：usage 专线已清 → 弧长归零（不保持压缩前的旧弧长）
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(`0 ${circumference}`);
    // 下一次响应的新测量到达：头条与小环照常恢复
    act(() =>
      bridge.pushLine(
        JSON.stringify({
          type: "message_update",
          usage: { input: 4000, output: 1000, cacheRead: 0, cacheWrite: 0, totalTokens: 5000, cost: { total: 0 } },
          contextUsage: { tokens: 5000, contextWindow: 200000, percent: 2.5, usageTokens: 5000 },
          assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
        }),
      ),
    );
    expect(page.queryByTestId("context-headline")!.textContent).toBe("5k / 200k (2.5%)");
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(
      `${0.025 * circumference} ${circumference}`,
    );
  });

  test("指针离开缓关：关闭后停止事件驱动拉取", async () => {
    const { bridge, page } = await mountTrigger();
    const trigger = page.queryByTestId("session-context-trigger")!;
    act(() => fireEvent.pointerOver(trigger, { pointerType: "mouse" }));
    await tick();
    respond(bridge, "_zu/context/composition", compositionData());
    await tick();
    act(() => fireEvent.pointerOut(trigger, { pointerType: "mouse", relatedTarget: document.body }));
    // 宽限计时（120ms）后关闭
    await wait(200);
    expect(page.queryByTestId("context-composition")).toBeNull();
    const before = bridge.sent.length;
    act(() => bridge.pushLine(JSON.stringify({ type: "agent_settled", aborted: false })));
    await tick();
    expect(bridge.sent.length).toBe(before);
  });

  test("渲染隔离：流式 usage patch 只重渲染触发器这一枚图标（renderProbe 计数回归）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    let triggerRenders = 0;
    const page = render(<ContextUsageTrigger sessionId={SESSION} renderProbe={() => (triggerRenders += 1)} />);
    await tick();
    const triggerBaseline = triggerRenders;
    expect(triggerBaseline).toBeGreaterThan(0);
    const viewsBefore = views.value;
    // 20 个只带 usage/contextUsage 的 message_update（assistantMessageEvent 用
    // start：reducer 不动行——transcript 不动，views 不该被动）。每个事件独立
    // act：每事件恰好一次专线触发器图标的重渲染
    for (let i = 1; i <= 20; i++) {
      act(() =>
        event(bridge, {
          type: "message_update",
          usage: { input: 900, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 1000 * i, cost: { total: 0 } },
          contextUsage: { tokens: 1000 * i, contextWindow: 200000, percent: (1000 * i) / 2000, usageTokens: 1000 * i },
          assistantMessageEvent: { type: "start" },
        }),
      );
    }
    // 机制：views 身份原封不动——订阅 views 的组件谁都不会被失效
    expect(views.value).toBe(viewsBefore);
    // 触发器：每事件恰好一次重渲染（单次 patchUsage 写入 → 单次专线失效），
    // 不随同一事件多次抖动
    expect(triggerRenders).toBe(triggerBaseline + 20);
    // 用量专线自己的消费面照常工作：小环弧长更新到最新（20000 / 200000 → 10%）
    const circumference = 2 * Math.PI * 4.5;
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(
      `${0.1 * circumference} ${circumference}`,
    );
    expect(usageFor(SESSION)!.contextUsage?.percent).toBe(10);
  });
});
