/**
 * 会话页骨架的组件测试（v2）：状态分派（加载页 / 快照失败面 / 对话）、页脚的安静话
 * 与重试、压缩进行中行、「等待出词」光标的页脚规则、跟随与回底浮标、只读形态、没有会话头。
 * 行内各自的呈现归各行的测试；这里只断言页面壳这一层的东西。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../../bridge/fake";
import { SessionSurface } from "./session-page";
import { bindBridge, resetStore, send, viewFor } from "../../store/sessions";
import { setLocale } from "@/ui/i18n";

const SESSION = "test-session";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 回注一条成功应答给 bridge 上最早发出的指定命令 */
function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function event(bridge: FakeSessionBridge, payload: Record<string, unknown>): void {
  bridge.pushLine(JSON.stringify(payload));
}

let entrySeq = 0;
function messageEntry(role: string, content: unknown, parentId: string | null): { id: string } & Record<string, unknown> {
  entrySeq += 1;
  return {
    type: "message",
    id: `entry_${entrySeq}`,
    parentId,
    timestamp: "2026-11-27T00:00:00.000Z",
    message:
      role === "assistant"
        ? { role, content, provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: 1 }
        : { role, content, timestamp: 1 },
  };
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
  sessionFile: "/home/x/.pi/sessions/abc.jsonl",
  sessionId: SESSION,
  sessionName: "测试会话",
  autoCompactionEnabled: true,
  messageCount: 0,
  pendingMessageCount: 0,
};

/** 绑定并灌一份 user → assistant 的快照，渲染会话页 */
async function mountLoaded(withModel = true) {
  const bridge = new FakeSessionBridge(SESSION);
  bindBridge(bridge);
  const user = messageEntry("user", "问题", null);
  const assistant = messageEntry("assistant", [{ type: "text", text: "答复" }], user.id);
  respond(bridge, "get_state", withModel ? STATE_DATA : { ...STATE_DATA, model: undefined, thinkingLevel: undefined });
  respond(bridge, "get_entries", { entries: [user, assistant], leafId: assistant.id });
  await tick();
  const page = render(<SessionSurface id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

/** 绑一座镜像会话并灌只读快照（判据在 get_state 的 readOnly，不在地址——页面不许解析 sessionId） */
async function mountReadOnly(state: Record<string, unknown> = { sessionId: "run-ro", messageCount: 2 }) {
  const bridge = new FakeSessionBridge(SESSION);
  bindBridge(bridge);
  const user = messageEntry("user", "子任务", null);
  const assistant = messageEntry("assistant", [{ type: "text", text: "子答复" }], user.id);
  respond(bridge, "get_state", { ...state, readOnly: true });
  respond(bridge, "get_entries", { entries: [user, assistant], leafId: assistant.id });
  await tick();
  const page = render(<SessionSurface id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
  setLocale("zh-CN");
});
afterEach(() => cleanup());

describe("会话页骨架", () => {
  test("加载中画加载页；快照落定后是对话页，且没有会话头", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const page = render(<SessionSurface id={SESSION} />);
    expect(page.getByTestId("session-loading")).toBeTruthy();
    expect(page.queryByTestId("session-transcript")).toBeNull();
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-loading")).toBeNull();
    expect(page.getByTestId("session-pane")).toBeTruthy();
    expect(page.getByTestId("session-transcript")).toBeTruthy();
    expect(page.getByTestId("composer")).toBeTruthy();
    // W5 定稿：没有会话头（v1 的会话横幅与它的明细都不再存在）
    expect(page.queryByTestId("session-banner")).toBeNull();
    expect(page.queryByTestId("session-banner-toggle")).toBeNull();
  });

  test("快照失败（从未 loaded）画 session-error 面，重试调 retrySession", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    const stateCommand = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_state")!);
    bridge.pushLine(JSON.stringify({ id: stateCommand.id, type: "response", command: "get_state", success: false, error: "会话未打开" }));
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<SessionSurface id={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.getByTestId("session-error").textContent).toContain("会话未打开");
    expect(page.queryByTestId("session-transcript")).toBeNull(); // 对话页不出
    act(() => fireEvent.click(page.getByTestId("session-retry")));
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "get_state").length).toBe(2);
  });
});

describe("页脚安静话与重试", () => {
  test("interrupted/error 各出一行；点重试在现有连接上重取快照", async () => {
    const { bridge, page } = await mountLoaded();
    act(() => bridge.emitOpenFailed("端口不可用"));
    expect(page.getByTestId("session-interrupted")).toBeTruthy();
    const errorLine = page.getByTestId("session-error");
    expect(errorLine.textContent).toContain("端口不可用");
    // 同一时刻页面只有一处 session-error testID
    expect(page.container.querySelectorAll('[data-testid="session-error"]').length).toBe(1);

    const before = bridge.sent.filter((line) => JSON.parse(line).type === "get_state").length;
    act(() => fireEvent.click(page.getByTestId("session-retry")));
    await act(async () => {
      await tick();
    });
    const after = bridge.sent.filter((line) => JSON.parse(line).type === "get_state").length;
    expect(after).toBe(before + 1); // 现有连接上重发快照命令，不重连通道
    // 重发的快照回来：中断位清掉，回到就绪
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => {
      await tick();
    });
    expect(viewFor(SESSION)!.interrupted).toBe(false);
    expect(viewFor(SESSION)!.sessionState).toBe("ready");
    expect(page.queryByTestId("session-interrupted")).toBeNull();
  });

  test("压缩进行中：页脚出进行中行；compaction_end 清", async () => {
    const { bridge, page } = await mountLoaded();
    expect(page.queryByTestId("session-compacting")).toBeNull();
    act(() => event(bridge, { type: "compaction_start", reason: "manual" }));
    expect(page.getByTestId("session-compacting").textContent).toContain("正在压缩上下文");
    act(() =>
      event(bridge, {
        type: "compaction_end",
        reason: "manual",
        result: { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 100 },
        aborted: false,
        willRetry: false,
      }),
    );
    expect(page.queryByTestId("session-compacting")).toBeNull();
  });

  test("流式中只有「等待出词」才画页脚光标：settle 的转录没有，乐观行挂尾时出现", async () => {
    const { bridge, page } = await mountLoaded();
    expect(page.queryByTestId("streaming-caret")).toBeNull();
    // 运行中的一轮：末行是 settle 过的助手行（有词）→ 没有光标
    act(() => event(bridge, { type: "agent_start" }));
    expect(page.queryByTestId("streaming-caret")).toBeNull();
    // 乐观用户行挂到尾部：下一句话还在等待 → 光标出现
    act(() => send("插一句话"));
    expect(page.queryByTestId("streaming-caret")).not.toBeNull();
  });
});

describe("跟随与回底浮标（issue #7）", () => {
  /** happy-dom 没有布局：contentSize 恒 0 会把任何滚动都判成贴底，这里注入视口与可变的内容高 */
  function withLayout(scroller: HTMLElement): { contentHeight: number } {
    const layout = { contentHeight: 1200 };
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { get: () => layout.contentHeight, configurable: true });
    return layout;
  }

  async function scrollTo(scroller: HTMLElement, top: number): Promise<void> {
    await act(async () => {
      scroller.scrollTop = top;
      fireEvent.scroll(scroller);
      await tick();
    });
  }

  /** 滚轮事件：happy-dom 没有 WheelEvent 时退回 Event + deltaY；它的 WheelEvent
   * 不认 ctrlKey 初始化项，统一显式给 */
  function wheel(target: Element, init: { deltaY: number; ctrlKey?: boolean; consumed?: boolean }): void {
    let event: Event;
    try {
      event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY: init.deltaY });
    } catch {
      event = new Event("wheel", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "deltaY", { value: init.deltaY });
    }
    Object.defineProperty(event, "ctrlKey", { value: init.ctrlKey ?? false });
    if (init.consumed) event.preventDefault();
    act(() => {
      target.dispatchEvent(event);
    });
  }

  /** 触摸事件：带上 touches（happy-dom 未必有 TouchEvent，手造） */
  function touch(target: Element, type: "touchstart" | "touchmove", y: number): void {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(event, "touches", { value: [{ clientY: y }] });
    act(() => {
      target.dispatchEvent(event);
    });
  }

  test("上滚脱离贴底浮标出现；点浮标即时钉回底部，浮标退场", async () => {
    const { page } = await mountLoaded();
    const scroller = page.getByTestId("session-transcript");
    withLayout(scroller);
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
    // 布局是挂载后注入的：先让一次钉底落到底（1200 - 400），此后才有「离开底部」可言
    await act(async () => {
      send("起个头");
      await tick();
    });
    expect(scroller.scrollTop).toBe(800);
    // 上滚：顶 0 → 脱离贴底
    await scrollTo(scroller, 0);
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();
    await act(async () => {
      fireEvent.click(page.getByTestId("session-back-to-bottom"));
      await tick();
    });
    // 钉底是瞬时的：点下去就按到底（1200 - 400），不等滚动事件
    expect(scroller.scrollTop).toBe(800);
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
  });

  test("贴底时内容长高跟着走；上滚后不再跟，滚回底部恢复", async () => {
    const { page } = await mountLoaded();
    const scroller = page.getByTestId("session-transcript");
    const layout = withLayout(scroller);
    // 行数变化 → 钉底：视口按到底（1200 - 400）
    await act(async () => {
      send("第一句");
      await tick();
    });
    expect(scroller.scrollTop).toBe(800);
    // 内容长高（流式输出、新行）：跟着走，仍然贴底
    layout.contentHeight = 1500;
    await act(async () => {
      send("第二句");
      await tick();
    });
    expect(scroller.scrollTop).toBe(1100);
    // 上滚脱离：之后内容再长高也不动
    await scrollTo(scroller, 300);
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();
    layout.contentHeight = 1800;
    await act(async () => {
      send("第三句");
      await tick();
    });
    expect(scroller.scrollTop).toBe(300);
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();
    // 滚回底部（1800 - 400）：跟随恢复，浮标退场
    await scrollTo(scroller, 1400);
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
  });

  test("滚轮上滚在滚动发生前就解除跟随；内容没溢出、往下滚、被消费的与缩放手势都不解除", async () => {
    const { page } = await mountLoaded();
    const scroller = page.getByTestId("session-transcript");
    withLayout(scroller);
    const transcript = page.getByTestId("transcript");
    // 内容没溢出（scrollTop 0）：滚轮不产生滚动，跟随位不动，浮标不凭空出现
    wheel(transcript, { deltaY: -100 });
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
    scroller.scrollTop = 300;
    // 往下滚、缩放手势（ctrl+滚轮）、看图面已消费的滚轮：都不是「往历史走」
    wheel(transcript, { deltaY: 100 });
    wheel(transcript, { deltaY: -100, ctrlKey: true });
    wheel(transcript, { deltaY: -100, consumed: true });
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
    // 上滚：不等滚动事件，立即解除
    wheel(transcript, { deltaY: -100 });
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();
  });

  test("手指下翻（内容往历史走）解除跟随；手指上翻不解除", async () => {
    const { page } = await mountLoaded();
    const scroller = page.getByTestId("session-transcript");
    withLayout(scroller);
    const transcript = page.getByTestId("transcript");
    scroller.scrollTop = 300;
    touch(transcript, "touchstart", 100);
    touch(transcript, "touchmove", 80); // 手指上移 = 内容往下翻，仍朝着底部
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
    touch(transcript, "touchstart", 100);
    touch(transcript, "touchmove", 130);
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();
  });
});

describe("只读形态（子代理转录页签）", () => {
  test("composer 那一整块不渲染：无输入框、无停靠栈，也不画「只读」横幅", async () => {
    const { page } = await mountReadOnly();
    expect(page.queryByTestId("composer")).toBeNull();
    expect(page.queryByTestId("session-composer")).toBeNull();
    expect(page.queryByTestId("session-input")).toBeNull();
    expect(page.queryByTestId("session-send")).toBeNull();
    // 没有拿一句「只读」横幅替代一个坏掉的输入框，也没有会话头
    expect(page.queryByTestId("session-banner")).toBeNull();
    expect(page.queryByTestId("session-readonly-footer")).toBeNull();
    expect(page.getByTestId("transcript")).toBeTruthy();
  });

  test("镜像的 get_state 给了模型与档位时，转录下方一行页脚给「模型 · 档位」", async () => {
    const { page } = await mountReadOnly({ sessionId: "run-ro", messageCount: 2, model: STATE_DATA.model, thinkingLevel: "high" });
    const footer = page.getByTestId("session-readonly-footer");
    expect(footer.textContent).toContain("claude-x");
    expect(footer.textContent).toContain("high");
  });

  test("只读不发自动请求：快照两条照发，快照落定后的预取一条不上桥（之前的模型目录预取照发）", async () => {
    const { bridge } = await mountReadOnly();
    const types = bridge.sent.map((line) => JSON.parse(line).type as string);
    expect(types).toContain("get_state");
    expect(types).toContain("get_entries");
    // 模型目录排在绑定（早于快照）：readOnly 未知时照发，镜像回绝不落投影
    expect(types).toContain("get_available_models");
    for (const prefetch of ["get_commands", "get_available_thinking_levels", "_zu/ask/pending", "_zu/todos/list", "_zu/subagents/list", "_zu/tasks/list", "_zu/loadout/get"]) {
      expect(types).not.toContain(prefetch);
    }
  });

  test("只读不写标题：页签名归宿主描述符，快照给了 sessionName 也不上报", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionName: "子会话旧名", readOnly: true });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => {
      await tick();
    });
    expect(bridge.titles).toEqual([]);
  });

  test("pane 级图片 drop 一并让位：拖文件不亮悬停提示", async () => {
    const { page } = await mountReadOnly();
    const data = { files: [], types: ["Files"], dropEffect: "none" } as unknown as DataTransfer;
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: data });
    act(() => {
      page.getByTestId("session-pane").dispatchEvent(over);
    });
    // 没挂监听：既不 preventDefault，也不出提示
    expect(over.defaultPrevented).toBe(false);
    expect(page.queryByTestId("session-image-drop")).toBeNull();
  });

  test("可写页拖文件进 pane：亮悬停提示", async () => {
    const { page } = await mountLoaded();
    const data = { files: [], types: ["Files"], dropEffect: "none" } as unknown as DataTransfer;
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: data });
    act(() => {
      page.getByTestId("session-pane").dispatchEvent(over);
    });
    expect(over.defaultPrevented).toBe(true);
    expect(page.getByTestId("session-image-drop").textContent).toBeTruthy();
  });

  test("加载失败面与重试语义不改：get_state 都失败（只读形态无从判定）同样拿得到重试入口", async () => {
    const bridge = new FakeSessionBridge(SESSION);
    bindBridge(bridge);
    // 快照两条都失败（镜像地址解不出数据源时就是这个形状）
    for (const type of ["get_state", "get_entries"]) {
      const command = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === type)!);
      bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: type, success: false, error: "no subagent roster available" }));
    }
    await act(async () => {
      await tick();
    });
    const page = render(<SessionSurface id={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.getByTestId("session-error")).toBeTruthy();
    expect(page.getByTestId("session-retry")).toBeTruthy();
  });
});
