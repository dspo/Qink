/**
 * 转录装配的组件测试：行的种类与 testID 对照 、流式光标、页脚
 * QuietLine 与 retrySession、单条上限的展开、会话横幅、加载面、四个桩、
 * user 横幅 20 行钳制的集成面（1207 issue_4）。
 * List 的窗口化与贴底判定在 ui/list.test.tsx。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { EditorView } from "@steer/editor/view";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, compactSession, resetStore, retrySession, send, viewFor } from "../store/sessions";
import { transcriptRows } from "../store/transcript";
import { appendUserSelectTail } from "@steer/pi-contracts";
import { setLocale } from "../ui/i18n";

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

/** ChatView 里 composer 的 CM6 视图（草稿真源，与 composer.test 同款取用） */
function composerView(page: ReturnType<typeof render>): EditorView {
  const host = page.queryByTestId("session-editor-host");
  const view = host ? EditorView.findFromDOM(host.firstElementChild as HTMLElement) : null;
  if (!view) throw new Error("找不到 CM6 EditorView");
  return view;
}

/** 整篇替换 composer 草稿 */
function typeDraft(page: ReturnType<typeof render>, text: string): void {
  const view = composerView(page);
  act(() =>
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: text.length },
      userEvent: "input.type",
    }),
  );
}

let entrySeq = 0;
function messageEntry(
  role: string,
  content: unknown,
  parentId: string | null,
  messageOverrides: Record<string, unknown> = {},
): { id: string } & Record<string, unknown> {
  entrySeq += 1;
  return {
    type: "message",
    id: `entry_${entrySeq}`,
    parentId,
    timestamp: "2026-11-27T00:00:00.000Z",
    message:
      role === "assistant"
        ? { role, content, provider: "anthropic", model: "claude-x", stopReason: "stop", timestamp: 1, ...messageOverrides }
        : { role, content, timestamp: 1, ...messageOverrides },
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

/** 绑定并灌一份 user → assistant → note 的快照，渲染 ChatView（不经页面级
 * 绑定——happy-dom 里 qwebchannel 的脚本加载会失败，页面的绑定行为归
 * app.test.tsx）。note 用 branch_summary：compaction 会按 Pi 语义吞掉前面的行 */
async function mountLoaded(userText = "问题", assistantText = "答复", withNote = true, assistantOverrides: Record<string, unknown> = {}) {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  const user = messageEntry("user", userText, null);
  const assistant = messageEntry("assistant", [{ type: "text", text: assistantText }], user.id, assistantOverrides);
  const note = { type: "branch_summary", id: "note_1", parentId: assistant.id, summary: "早先的摘要" };
  const entries = withNote ? [user, assistant, note] : [user, assistant];
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries, leafId: withNote ? note.id : assistant.id });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
});
afterEach(() => cleanup());

describe("转录行", () => {
  test("按顺序渲染 user/assistant/note，testID 与 nsh 一致", async () => {
    const { page } = await mountLoaded();
    expect(page.queryByTestId("session-loading")).toBeNull();
    expect(page.queryByTestId("user-message")?.textContent).toContain("问题");
    expect(page.queryByTestId("assistant-markdown")?.textContent).toContain("答复");
    expect(page.queryByTestId("session-note")?.textContent).toContain("早先的摘要");
    // 顺序：列表行自上而下 user → assistant → note
    const rows = page.container.querySelectorAll("[data-testid=user-message],[data-testid=assistant-markdown],[data-testid=session-note]");
    expect(Array.from(rows).map((row) => row.getAttribute("data-testid"))).toEqual([
      "user-message",
      "assistant-markdown",
      "session-note",
    ]);
    // 复制控件就位（user 行常显、assistant 行 settle 后常显）
    expect(page.queryByTestId("user-copy")).not.toBeNull();
    expect(page.queryByTestId("entry-copy")).not.toBeNull();
  });

  test("流式中只有「等待出词」才画光标：非流式无光标，乐观行挂尾时光标出现", async () => {
    // 不带 note：末行是 settle 过的助手行（note 挂尾时按 nsh 语义「等待出词」为真）
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    // settle 的转录什么都不写
    expect(page.queryByTestId("streaming-caret")).toBeNull();
    // 运行中的一轮：末行还是 settle 过的助手行（有词）→ 没有光标
    act(() => event(bridge, { type: "agent_start" }));
    expect(page.queryByTestId("streaming-caret")).toBeNull();
    // 乐观用户行挂到尾部：下一句话还在等待 → 光标出现
    act(() => send("插一句话"));
    expect(page.queryByTestId("streaming-caret")).not.toBeNull();
  });

  test("流式草稿有词：页脚不画光标，行内光标跟着最后一个块（nsh 的 streamingCaret）", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    act(() => {
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "正在出词" } });
    });
    // 草稿就是末行，有词 → 页脚的「等待出词」光标不画；行内光标在 Markdown 尾块后
    const carets = page.container.querySelectorAll('[data-testid="streaming-caret"]');
    expect(carets.length).toBe(1);
    expect(carets[0]!.closest(".md-caret-slot")).not.toBeNull();
    // 草稿行与 settle 行同用 assistant-markdown 这个 testID（nsh 同款），取全部
    const bodies = page.queryAllByTestId("assistant-markdown");
    expect(bodies.some((body) => body.textContent?.includes("正在出词"))).toBe(true);
  });

  test("错误行字体与正文同套（仅颜色红）：reading-base/18/regular 对齐正文 Markdown root", async () => {
    const { page } = await mountLoaded("问题", "答复", false, { stopReason: "error", errorMessage: "Connection error." });
    const row = page.getByTestId("entry-error");
    expect(row.textContent).toContain("Connection error.");
    const text = row.querySelector("span")!;
    expect(text.className).toContain("text-reading-base");
    expect(text.className).toContain("leading-[18px]");
    expect(text.className).toContain("text-destructive");
    expect(text.style.fontWeight).toBe("var(--font-weight-regular)");
    expect(text.style.fontFamily).toBe("var(--sheet-font)");
    // 图标在 18px 行盒里垂直居中（(18-10)/2=4 → --space-2）
    expect(row.querySelector("div")!.style.paddingTop).toBe("var(--space-2)");
    // 正文侧钉同一组值：两边漂移任一侧都会红
    const root = page.getByTestId("assistant-markdown").querySelector<HTMLElement>(".md-root")!;
    expect(root.style.fontSize).toBe("var(--text-reading-base)");
    expect(root.style.lineHeight).toBe("1.6");
    expect(root.style.fontWeight).toBe("var(--font-weight-regular)");
  });
});

describe("用户消息的 Markdown（issue #3）", () => {
  test("多行纯文本保留单换行（breaks: true）", async () => {
    const { page } = await mountLoaded("第一行\n第二行", "答复", false);
    const banner = page.getByTestId("user-message");
    // 两行都在，且单换行落成 <br>（不是被 CommonMark 的软换行折成空格）
    expect(banner.textContent).toContain("第一行");
    expect(banner.textContent).toContain("第二行");
    expect(banner.querySelector("br")).not.toBeNull();
  });

  test("代码围栏按代码块渲染", async () => {
    const { page } = await mountLoaded("看这段：\n\n```js\nconst n = 1;\n```", "答复", false);
    const code = page.getByTestId("user-message").querySelector("pre code");
    expect(code).not.toBeNull();
    expect(code!.textContent).toContain("const n = 1;");
  });

  test("原始 HTML 只显示文本（html:false + 消毒管线不被绕过）", async () => {
    const { page } = await mountLoaded("<b>粗</b> 不是标签", "答复", false);
    const banner = page.getByTestId("user-message");
    expect(banner.querySelector("b")).toBeNull();
    expect(banner.textContent).toContain("<b>粗</b>");
  });
});

describe("回到底部（issue #7）", () => {
  /** happy-dom 没有布局：contentSize 恒 0 会把任何滚动都判成贴底，这里注入视口与内容高 */
  function withLayout(scroller: HTMLElement): void {
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { value: 1200, configurable: true });
  }

  async function scrollTo(scroller: HTMLElement, top: number): Promise<void> {
    await act(async () => {
      scroller.scrollTop = top;
      fireEvent.scroll(scroller);
      await tick();
    });
  }

  test("上滚解除跟随、浮标出现；空闲发送恢复跟随（回底途中的中间态不被打回）", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    const scroller = page.queryByTestId("session-transcript")!;
    withLayout(scroller);
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
    // 上滚：视口 400、内容 1200、顶 0 → 脱离贴底，浮标出现
    await scrollTo(scroller, 0);
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();

    // 空闲直发（send，不是排队/引导）：跟随恢复，浮标退场
    typeDraft(page, "继续");
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((line) => line.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
    // 程序化滚底的中间态（还没到底）不能把刚恢复的跟随又打回 false
    await scrollTo(scroller, 300);
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
  });

  test("点浮标发起滚底；落底那一帧的 onScroll 恢复跟随", async () => {
    const { page } = await mountLoaded("问题", "答复", false);
    const scroller = page.queryByTestId("session-transcript")!;
    withLayout(scroller);
    await scrollTo(scroller, 0);
    const button = page.queryByTestId("session-back-to-bottom")!;
    await act(async () => {
      fireEvent.click(button);
      await tick();
    });
    // 只发起滚动，跟随位等真实落底那一帧的 onScroll
    expect(page.queryByTestId("session-back-to-bottom")).not.toBeNull();
    await scrollTo(scroller, 800); // 800 + 400 >= 1200 - 40
    expect(page.queryByTestId("session-back-to-bottom")).toBeNull();
  });
});

describe("页脚 QuietLine 与重试", () => {
  test("interrupted/error 出 QuietLine；点重试在现有连接上重取快照", async () => {
    const { bridge, page } = await mountLoaded();
    act(() => bridge.emitOpenFailed("端口不可用"));
    expect(page.queryByTestId("session-interrupted")).not.toBeNull();
    const errorLine = page.queryByTestId("session-error");
    expect(errorLine).not.toBeNull();
    expect(errorLine?.textContent).toContain("端口不可用");
    // 同一时刻页面只有一处 session-error testID
    expect(page.container.querySelectorAll('[data-testid="session-error"]').length).toBe(1);

    const before = bridge.sent.filter((line) => JSON.parse(line).type === "get_state").length;
    act(() => fireEvent.click(page.queryByTestId("session-retry")!));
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
  });

  test("快照失败（从未 loaded）画 session-error 面，重试调 retrySession", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const stateCommand = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_state")!);
    bridge.pushLine(JSON.stringify({ id: stateCommand.id, type: "response", command: "get_state", success: false, error: "会话未打开" }));
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const face = page.queryByTestId("session-error");
    expect(face).not.toBeNull();
    expect(page.queryByTestId("session-transcript")).toBeNull(); // 对话页不出
    act(() => fireEvent.click(page.queryByTestId("session-retry")!));
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.filter((line) => JSON.parse(line).type === "get_state").length).toBe(2);
  });

  test("retrySession 没有绑定时落到连桥（bindBridgeFromHost）", async () => {
    await act(async () => {
      await retrySession("没有这个会话");
    });
    // 测试环境没有 qwebchannel：失败原因落进 bridgeError
    expect(viewFor("没有这个会话")).toBeUndefined();
  });
});

describe("压缩反馈（issue_10）", () => {
  beforeEach(() => setLocale("zh-CN"));

  test("压缩进行中：页脚出进行中行；compaction_end 清", async () => {
    const { bridge, page } = await mountLoaded();
    expect(page.queryByTestId("session-compacting")).toBeNull();
    act(() => event(bridge, { type: "compaction_start", reason: "manual" }));
    const line = page.queryByTestId("session-compacting");
    expect(line).not.toBeNull();
    expect(line?.textContent).toContain("正在压缩上下文");
    act(() => event(bridge, {
      type: "compaction_end",
      reason: "manual",
      result: { summary: "摘要", firstKeptEntryId: "e1", tokensBefore: 100 },
      aborted: false,
      willRetry: false,
    }));
    expect(page.queryByTestId("session-compacting")).toBeNull();
  });

  test("boundary-draft：compaction 条目到达清进行中行，摘要 note 带压缩标识", async () => {
    const { bridge, page } = await mountLoaded();
    act(() => event(bridge, { type: "compaction_start", reason: "threshold" }));
    expect(page.queryByTestId("session-compacting")).not.toBeNull();
    act(() => event(bridge, {
      type: "entry_appended",
      entry: { id: "cp1", parentId: null, type: "compaction", summary: "压缩出的摘要", firstKeptEntryId: "entry_1", tokensBefore: 100 },
    }));
    expect(page.queryByTestId("session-compacting")).toBeNull();
    expect(page.queryByTestId("note-compaction-label")?.textContent).toBe("压缩摘要");
    // mountLoaded 的 branch_summary 通知还在：两条 note 共存，压缩摘要可辨识
    const notes = page.queryAllByTestId("session-note");
    expect(notes.length).toBe(2);
    expect(notes.some((note) => note.textContent?.includes("压缩出的摘要"))).toBe(true);
  });

  test("快照重放：压缩摘要 note 带标识、被摘要旧条目折叠；branch_summary 通知不带标识", async () => {
    // mountLoaded 的 note 是 branch_summary：普通通知，无压缩标识
    const plain = await mountLoaded();
    expect(plain.page.queryByTestId("session-note")).not.toBeNull();
    expect(plain.page.queryByTestId("note-compaction-label")).toBeNull();
    cleanup();
    resetStore();
    // 带 compaction 条目的快照：摘要行可辨识，被摘要的旧消息/旧答复不再渲染
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = messageEntry("user", "旧消息", null);
    const assistant = messageEntry("assistant", [{ type: "text", text: "旧答复" }], user.id);
    const kept = messageEntry("user", "保留的消息", assistant.id, { timestamp: 2 });
    const compaction = {
      type: "compaction",
      id: "cp_1",
      parentId: kept.id,
      timestamp: "2026-11-27T00:00:03.000Z",
      summary: "压缩出的摘要",
      firstKeptEntryId: kept.id,
      tokensBefore: 100,
    };
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user, assistant, kept, compaction], leafId: compaction.id });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("note-compaction-label")?.textContent).toBe("压缩摘要");
    expect(page.queryByTestId("session-note")?.textContent).toContain("压缩出的摘要");
    expect(page.container.textContent).not.toContain("旧消息");
    expect(page.container.textContent).not.toContain("旧答复");
    expect(page.container.textContent).toContain("保留的消息");
  });

  test("compact 拒绝：error note 机制不变（页脚 QuietLine 呈现 SDK 原因）", async () => {
    const { bridge, page } = await mountLoaded();
    const rejecting = compactSession(SESSION);
    const command = JSON.parse(bridge.sent.findLast((line) => JSON.parse(line).type === "compact")!);
    bridge.pushLine(JSON.stringify({
      id: command.id,
      type: "response",
      command: "compact",
      success: false,
      error: "Compaction failed: Nothing to compact (session too small)",
    }));
    await act(async () => {
      await rejecting;
    });
    const errorLine = page.queryByTestId("session-error");
    expect(errorLine).not.toBeNull();
    expect(errorLine?.textContent).toContain("Nothing to compact");
  });
});

describe("单条上限", () => {
  test("超长助手文本只渲染开头，「显示全部」展开", async () => {
    const long = `${"开头标记。"}${"x".repeat(100_000)}结尾标记`;
    const { page } = await mountLoaded("问", long);
    const markdown = page.queryByTestId("assistant-markdown")!;
    // 量 Markdown 正文（容器里还有「显示全部」等 UI 文本，不算正文长度）
    const body = markdown.querySelector(".md-root")!;
    expect(body.textContent!.trim().length).toBeLessThanOrEqual(100_000);
    expect(body.textContent).toContain("开头标记。");
    expect(body.textContent).not.toContain("结尾标记");
    expect(page.queryByTestId("entry-capped")).not.toBeNull();

    act(() => fireEvent.click(page.queryByTestId("entry-show-all")!));
    expect(page.queryByTestId("assistant-markdown")!.textContent).toContain("结尾标记");
    expect(page.queryByTestId("entry-capped")).toBeNull();
  });

  test("不超长的文本没有上限行", async () => {
    const { page } = await mountLoaded();
    expect(page.queryByTestId("entry-capped")).toBeNull();
  });
});

describe("会话横幅与加载面", () => {
  test("横幅画模型与思考档位；页眉在列表 header 里", async () => {
    const { page } = await mountLoaded();
    const banner = page.queryByTestId("session-banner");
    expect(banner).not.toBeNull();
    expect(banner?.textContent).toContain("claude-x");
    expect(banner?.textContent).toContain("thinking medium");
    // 横幅在转录列表之内（header 随滚动离开）
    const toggle = page.queryByTestId("session-banner-toggle")!;
    expect(toggle).not.toBeNull();
    // 明细无数据源：不画展开控件（无 role=button、无 caret、无空明细，评审 nit 7）
    expect(toggle.getAttribute("role")).toBeNull();
    expect(page.queryByTestId("session-banner-detail")).toBeNull();
  });

  test("没有模型与档位事实就不画横幅", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, model: undefined, thinkingLevel: undefined });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-banner")).toBeNull();
  });

  test("会话横幅带已装载清单（新建对话，对齐 Pi TUI 启动横幅）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: ["/tmp/workdir/AGENTS.md"],
        skills: ["alpha", "beta"],
        skillWarnings: [
          { path: "/tmp/workdir/.agents/skills/bad/SKILL.md", message: "name contains invalid characters" },
        ],
        extensions: ["echo.ts"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 5,
      });
    });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    // 明细默认展开：上下文/技能/扩展名单照 TUI 输出，警告带出处（哪个技能），
    // 摘要有紧凑计数
    const detail = page.getByTestId("session-banner-detail");
    expect(detail.textContent).toContain("AGENTS.md");
    expect(detail.textContent).toContain("alpha · beta");
    expect(detail.textContent).toContain("echo.ts");
    expect(detail.textContent).toContain("bad/SKILL.md");
    expect(detail.textContent).toContain("name contains invalid characters");
    expect(page.getByTestId("session-banner").textContent).toContain("2 个技能");
  });

  test("resume 历史会话同样播报并显示已装载清单（每会话独立，无复用）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: ["/tmp/workdir/AGENTS.md"],
        skills: ["alpha"],
        skillWarnings: [],
        extensions: ["echo.ts"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 5,
      });
    });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    // resume 的装载走同一套：横幅明细在；快照落地时播报清单已随加载屏退场
    expect(page.getByTestId("session-banner-detail").textContent).toContain("alpha");
  });

  test("横幅扩展明细归一：匿名 inline 占位不出现，内置/命名 inline/文件路径可读（issue #12）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: [],
        skills: [],
        skillWarnings: [],
        extensions: ["builtin:codemode", "<inline:3>", "<inline:zu:visualize>", "/tmp/workdir/exts/echo.ts"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 5,
      });
    });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const detail = page.getByTestId("session-banner-detail");
    expect(detail.textContent).toContain("codemode");
    expect(detail.textContent).toContain("visualize");
    expect(detail.textContent).toContain("echo.ts");
    expect(detail.textContent).not.toContain("<inline:3>");
    expect(detail.textContent).not.toContain("builtin:codemode");
    // 计数与名单同口径：3 个可读扩展（匿名占位不计）
    expect(page.getByTestId("session-banner").textContent).toContain("3 个扩展");
  });

  test("未信任横幅提示行字体与正文同套（13/18/300，仅染红）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: [],
        skills: [],
        skillWarnings: [],
        extensions: [],
        extensionErrors: [],
        trusted: false,
        elapsedMs: 5,
      });
    });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const detail = page.getByTestId("session-banner-detail");
    const hint = Array.from(detail.querySelectorAll("span")).find((span) => span.textContent?.startsWith("项目未信任"))!;
    expect(hint.className).toContain("text-ui-base");
    expect(hint.className).toContain("leading-[18px]");
    expect(hint.className).toContain("text-destructive");
    expect(hint.style.fontWeight).toBe("var(--font-weight-regular)");
  });

  test("加载面是像素猫鼬的 HistoryLoading（从未装载：装载中标题，无播报清单）", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<ChatView id={SESSION} />);
    expect(page.queryByTestId("session-loading")).not.toBeNull();
    expect(page.queryByTestId("session-loading-sprite")).not.toBeNull();
    expect(page.queryByTestId("session-transcript")).toBeNull();
    // 没有活阶段就没有播报清单；也没有装载事实 = 从没装载过（新建会话、
    // 绑定前的首帧）——没有历史可恢复，标题只能是装载中
    expect(page.queryByTestId("boot-checklist")).toBeNull();
    expect(page.getByTestId("session-loading").textContent).toContain("正在加载对话…");
    expect(page.getByTestId("session-loading").textContent).not.toContain("正在恢复对话…");
  });

  test("热重开：桥的保留现值只进横幅事实，加载屏标题走恢复中、不回放播报清单", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    // 页面重载订阅时桥还持有上一轮装载的现值（宿主保留语义）
    bridge.bootState = {
      phase: "resources",
      contextFiles: ["/tmp/workdir/AGENTS.md"],
      skills: ["alpha"],
      skillWarnings: [],
      extensions: [],
      extensionErrors: [],
      trusted: true,
      elapsedMs: 128,
    };
    bindBridge(bridge);
    const page = render(<ChatView id={SESSION} />);
    // 有事实、无活阶段 = 热重开（runtime 活着，只差快照与转录）
    expect(page.queryByTestId("boot-checklist")).toBeNull();
    expect(page.getByTestId("session-loading").textContent).toContain("正在恢复对话…");
    expect(page.getByTestId("session-loading").textContent).not.toContain("正在加载对话…");
  });

  test("加载屏播报附着进度：阶段勾选与已加载内容", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<ChatView id={SESSION} />);
    act(() => {
      bridge.emitBootProgress({ phase: "starting" });
      bridge.emitBootProgress({ phase: "models", providers: ["anthropic", "openai"], models: 42, elapsedMs: 320 });
    });
    expect(page.queryByTestId("boot-checklist")).not.toBeNull();
    // 有活阶段 = 冷启动/唤醒重附着（真在装载）：标题用装载中
    expect(page.getByTestId("session-loading").textContent).toContain("正在加载对话…");
    // starting 行在模型目录就绪后退场；models 行带摘要数字
    expect(page.queryByTestId("boot-phase-starting")).toBeNull();
    expect(page.getByTestId("boot-phase-models").textContent).toContain("42");
    expect(page.getByTestId("boot-phase-skills").textContent).not.toContain("42");
    // resources 到达：技能与扩展名单、上下文文件、警告数都输出
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: ["/tmp/workdir/AGENTS.md"],
        skills: ["alpha", "beta"],
        skillWarnings: [
          { path: "/tmp/workdir/.agents/skills/bad/SKILL.md", message: "name contains invalid characters" },
        ],
        extensions: ["builtin:codemode", "<inline:3>", "<inline:zu:visualize>", "/tmp/workdir/exts/echo.ts"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 800,
      });
    });
    const text = page.getByTestId("boot-checklist").textContent;
    expect(text).toContain("alpha · beta");
    expect(text).toContain("echo.ts");
    // 扩展名单归一（issue #12）：内置与命名 inline 可读，匿名占位不出现
    expect(text).toContain("codemode");
    expect(text).toContain("visualize");
    expect(text).not.toContain("<inline:3>");
    expect(text).not.toContain("builtin:codemode");
    expect(text).toContain("AGENTS.md");
    expect(text).toContain("警告 1");
    // 快照落定后加载屏整页卸载（含清单）——转录取代之
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("boot-checklist")).toBeNull();
  });

  test("未信任项目的播报带提示行", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<ChatView id={SESSION} />);
    act(() => {
      bridge.emitBootProgress({
        phase: "resources",
        contextFiles: [],
        skills: [],
        skillWarnings: [],
        extensions: [],
        extensionErrors: [],
        trusted: false,
        elapsedMs: 5,
      });
    });
    expect(page.getByTestId("boot-checklist").textContent).toContain("项目未信任");
    // 提示行字体与正文同套（13/18/300），只染红
    const hint = Array.from(page.getByTestId("boot-checklist").querySelectorAll("span")).find((span) =>
      span.textContent?.startsWith("项目未信任"),
    )!;
    expect(hint.className).toContain("text-ui-base");
    expect(hint.className).toContain("leading-[18px]");
    expect(hint.className).toContain("text-destructive");
    expect(hint.style.fontWeight).toBe("var(--font-weight-regular)");
  });
});

describe("四个桩", () => {
  test("工具桩画一行工具名；思考桩画首行；composer 桩有占位框", async () => {
    const { bridge, page } = await mountLoaded("问", "答");
    // 推一张执行中的工具卡
    act(() =>
      event(bridge, { type: "tool_execution_start", toolCallId: "toolu_1", toolName: "read", args: { path: "/tmp/a" } }),
    );
    expect(page.queryByTestId("tool-call")?.textContent).toContain("read");
    // 推思考
    act(() => {
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, { type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "想一想\n再想" } });
    });
    expect(page.queryByTestId("thinking")?.textContent).toContain("想一想");
    // composer 桩
    expect(page.queryByTestId("session-composer")).not.toBeNull();
    expect(page.queryByTestId("composer")).not.toBeNull();
  });
});

describe("只读形态（子代理转录页签）", () => {
  /**
   * 绑一座**只读桥**（bridge.readOnly = true，判据在桥不在地址——页面不许解析
   * sessionId）并灌镜像形状的快照：get_state 只回事实字段（没有 model/档位/
   * sessionName），get_entries 回原样 Pi 会话条目。
   */
  async function mountReadOnly(entries: Record<string, unknown>[] = []) {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bridge.readOnly = true;
    bindBridge(bridge);
    respond(bridge, "get_state", { sessionId: "run-ro", messageCount: entries.length });
    respond(bridge, "get_entries", {
      entries,
      leafId: entries.length > 0 ? entries[entries.length - 1]!.id : null,
    });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    return { bridge, page };
  }

  /** 快照里的一对 user → assistant 条目（镜像的 get_entries 就给这种原样 Pi 条目） */
  function mirrorEntries(userText = "子任务", assistantText = "子答复"): Record<string, unknown>[] {
    const user = messageEntry("user", userText, null);
    const assistant = messageEntry(
      "assistant",
      [{ type: "text", text: assistantText }],
      user.id,
    );
    return [user, assistant];
  }

  test("composer 那一整块不渲染：无输入框、无停靠栈、也不画「只读」横幅", async () => {
    const { page } = await mountReadOnly(mirrorEntries());
    // 整块让位（不是 disabled）：composer 容器与它里面的每一样都不存在
    expect(page.queryByTestId("composer")).toBeNull();
    expect(page.queryByTestId("session-composer")).toBeNull();
    expect(page.queryByTestId("session-input")).toBeNull();
    expect(page.queryByTestId("session-send")).toBeNull();
    // 也没有拿一句「只读」横幅替代一个坏掉的输入框
    expect(document.body.textContent?.includes("只读")).toBe(false);
    // 转录侧在
    expect(page.queryByTestId("transcript")).not.toBeNull();
  });

  test("转录侧全留：富投影、复制控件与事件增量照常", async () => {
    const { bridge, page } = await mountReadOnly(mirrorEntries());
    expect(page.queryByTestId("user-message")?.textContent).toContain("子任务");
    expect(page.queryByTestId("assistant-markdown")?.textContent).toContain("子答复");
    // 文本可选（只读不等于不可复制）
    expect(page.queryByTestId("user-copy")).not.toBeNull();
    // 事件增量照进转录：镜像没有写面，但读得到的事件就是页签的全部内容
    act(() =>
      event(bridge, { type: "tool_execution_start", toolCallId: "toolu_ro", toolName: "read", args: { path: "/tmp/a" } }),
    );
    expect(page.queryByTestId("tool-call")?.textContent).toContain("read");
  });

  test("只读不发自动请求：快照两条照发，其余预取一条不上桥", async () => {
    const { bridge } = await mountReadOnly(mirrorEntries());
    const types = () => bridge.sent.map((line) => JSON.parse(line).type as string);
    // get_state / get_entries 正是转录的来源
    expect(types()).toContain("get_state");
    expect(types()).toContain("get_entries");
    for (const prefetch of [
      "get_commands",
      "get_available_models",
      "get_available_thinking_levels",
      "_zu/ask/pending",
      "_zu/todos/list",
      "_zu/subagents/list",
    ]) {
      expect(types()).not.toContain(prefetch);
    }
  });

  test("只读不写标题：页签名归宿主描述符，快照给了 sessionName 也不上报", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bridge.readOnly = true;
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, sessionName: "子会话旧名" });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => {
      await tick();
    });
    expect(bridge.titles).toEqual([]);
  });

  test("pane 级图片 drop 一并让位：拖文件不亮悬停提示", async () => {
    const { page } = await mountReadOnly(mirrorEntries());
    const data = { files: [], types: ["Files"], dropEffect: "none" } as unknown as DataTransfer;
    const over = new Event("dragover", { bubbles: true, cancelable: true });
    Object.defineProperty(over, "dataTransfer", { value: data });
    act(() => {
      page.getByTestId("session-pane").dispatchEvent(over);
    });
    // 没挂监听：既不 preventDefault（不让浏览器把文件当导航），也不出提示
    expect(over.defaultPrevented).toBe(false);
    expect(page.queryByTestId("session-image-drop")).toBeNull();
  });

  test("加载失败面与重试语义不改：只读页同样拿得到重试入口", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bridge.readOnly = true;
    bindBridge(bridge);
    // 快照两条都失败（镜像地址解不出数据源时就是这个形状）
    const stateCommand = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_state")!);
    bridge.pushLine(JSON.stringify({ id: stateCommand.id, type: "response", command: "get_state", success: false, error: "no subagent roster available" }));
    const entriesCommand = JSON.parse(bridge.sent.find((line) => JSON.parse(line).type === "get_entries")!);
    bridge.pushLine(JSON.stringify({ id: entriesCommand.id, type: "response", command: "get_entries", success: false, error: "no subagent roster available" }));
    await act(async () => {
      await tick();
    });
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-error")).not.toBeNull();
    expect(page.queryByTestId("session-retry")).not.toBeNull();
  });
});

describe("思考正文的排版", () => {
  /** 内联 style 属性的规范化（happy-dom 的序列化带空格；只比声明本身） */
  const inline = (el: Element): string => (el.getAttribute("style") ?? "").replace(/\s+/g, "");

  test("root 定基调（13/18/斜体/300），li 继承；围栏正体、粗体 500 是例外", async () => {
    const { bridge, page } = await mountLoaded("问", "答", false);
    // agent_start 置 streaming，思考块随之展开、正文才渲染
    act(() => {
      event(bridge, { type: "agent_start" });
      event(bridge, { type: "message_start", message: { role: "assistant", content: [] } });
      event(bridge, {
        type: "message_update",
        assistantMessageEvent: {
          type: "thinking_delta",
          delta: "想一想\n\n- 列表条目一\n- **粗体** 条目二\n\n```js\nconst n = 1;\n```",
        },
      });
    });
    const body = page.getByTestId("thinking-body");
    const root = body.querySelector(".md-root");
    expect(root).not.toBeNull();
    // 基调在根部：紧列表的 li 不包 p，只能靠根级继承
    expect(inline(root!)).toContain("font-size:var(--text-reading-base)");
    expect(inline(root!)).toContain("line-height:1.6");
    expect(inline(root!)).toContain("font-style:italic");
    expect(inline(root!)).toContain("font-weight:var(--font-weight-regular)");
    const items = Array.from(body.querySelectorAll("li"));
    expect(items.length).toBe(2);
    for (const item of items) {
      // 没有部件级覆盖：字号字重不随 li 跳，全部继承 root
      expect(inline(item)).not.toContain("font-size");
      expect(inline(item)).not.toContain("font-style");
    }
    // Fenced code stays upright/regular: slanted mono blocks read poorly;
    // inline code italic uses the bundled true-italic face.
    const pre = body.querySelector("pre");
    expect(pre).not.toBeNull();
    expect(inline(pre!)).toContain("font-style:normal");
    expect(inline(pre!)).toContain("font-weight:400");
    // 300 基调下 bolder 只到 400 看不出加粗：strong 显式抬到 500
    const strong = body.querySelector("strong");
    expect(strong).not.toBeNull();
    expect(inline(strong!)).toContain("font-weight:500");
  });
});

describe("Store 的行模型接线", () => {
  test("transcriptRows 与视图一致（装配读的是同一份信号）", async () => {
    await mountLoaded();
    const rows = transcriptRows(viewFor(SESSION)!.transcript);
    expect(rows.map((row) => row.kind)).toEqual(["user", "assistant", "note"]);
  });
});

describe("quotes-only 用户横幅", () => {
  test("无可见正文仅批注：引用块渲染，复制钮照画（纯图片才不画）", async () => {
    const tail = appendUserSelectTail("", [{ text: "被选原文", comment: "这里要改" }]);
    const { page } = await mountLoaded(tail, "答复", false);
    expect(page.queryByTestId("user-quotes")).not.toBeNull();
    expect(page.queryByTestId("user-quote-1")?.textContent).toContain("被选原文");
    expect(page.queryByTestId("user-copy")).not.toBeNull();
  });
});

describe("subagent 交付横幅（issue_7）", () => {
  const COMPLETION_TEXT = "Subagent results:\n\n## run-1 · scout · settled\nTask: find it\nOutput:\ndone";

  /** 快照的 custom_message 条目（harness dispatchExtension 的 sendMessage 落盘同形） */
  function completionEntry(parentId: string | null, overrides: Record<string, unknown> = {}): { id: string } & Record<string, unknown> {
    entrySeq += 1;
    return {
      type: "custom_message",
      id: `entry_${entrySeq}`,
      parentId,
      timestamp: "2026-11-27T00:00:00.000Z",
      customType: "zu.subagent.completion",
      content: [{ type: "text", text: COMPLETION_TEXT }],
      display: true,
      details: { runs: ["run-1"] },
      ...overrides,
    };
  }

  /** user → assistant → subagent 交付的快照（重载/快照回放路径） */
  async function mountWithCompletion() {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = messageEntry("user", "问题", null);
    const assistant = messageEntry("assistant", [{ type: "text", text: "答复" }], user.id);
    const completion = completionEntry(assistant.id);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user, assistant, completion], leafId: completion.id });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    return { bridge, page };
  }

  test("快照回放：交付成绿缘横幅——Markdown 管线、来源签、复制钮齐备，与 user 蓝紫缘一眼可分", async () => {
    const { page } = await mountWithCompletion();
    const banner = page.getByTestId("subagent-message");
    // 左缘绿（up 令牌）；user 横幅仍是 primary 蓝紫——现状不变
    expect(banner.style.borderLeftColor).toBe("var(--up)");
    expect(page.getByTestId("user-message").style.borderLeftColor).toBe("var(--primary)");
    // 来源签：来源词 + 运行 id（轻量 Text，不新造组件）
    const source = page.getByTestId("subagent-source");
    expect(source.textContent).toContain("子代理");
    expect(source.textContent).toContain("run-1");
    // Markdown 管线：## 段落标题渲染成 h2（不是纯文本细行）
    expect(banner.querySelector("h2")?.textContent).toContain("run-1 · scout · settled");
    // 长 URL 折行契约同享：根容器 overflow-wrap anywhere
    expect(banner.querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("anywhere");
    // 复制钮就位；交付不再落 note 通知泳道
    expect(page.queryByTestId("subagent-copy")).not.toBeNull();
    expect(page.queryByTestId("session-note")).toBeNull();
    // 行序：user → assistant → subagent 横幅
    const rows = page.container.querySelectorAll("[data-testid=user-message],[data-testid=assistant-markdown],[data-testid=subagent-message]");
    expect(Array.from(rows).map((row) => row.getAttribute("data-testid"))).toEqual([
      "user-message",
      "assistant-markdown",
      "subagent-message",
    ]);
  });

  test("长 URL 折行契约同享：不可断行长 URL 在横幅内成链接且根容器声明 anywhere", async () => {
    const url = `https://example.invalid/${"a".repeat(240)}`;
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = messageEntry("user", "问题", null);
    const completion = completionEntry(user.id, { content: [{ type: "text", text: `Output:\n${url}` }] });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user, completion], leafId: completion.id });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const banner = page.getByTestId("subagent-message");
    expect(banner.querySelector("a")?.getAttribute("href")).toBe(url);
    expect(banner.querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("anywhere");
  });

  test("复制钮复制原始文本（Markdown 源码保真），闪成已复制", async () => {
    const { page } = await mountWithCompletion();
    // 剪贴板桩：捕获写入文本（copyText 走 navigator.clipboard.writeText）
    const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
    const captured: { text: string | null } = { text: null };
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText: async (text: string) => void (captured.text = text) },
    });
    try {
      fireEvent.click(page.getByTestId("subagent-copy"));
      await act(async () => {
        await tick();
      });
      expect(captured.text).toBe(COMPLETION_TEXT);
      expect(page.getByTestId("subagent-copy").getAttribute("aria-label")).toBe("已复制");
    } finally {
      if (original) Object.defineProperty(navigator, "clipboard", original);
      else Reflect.deleteProperty(navigator, "clipboard");
    }
  });

  test("实时 message_end：交付横幅即刻出现（与快照路径同形）", async () => {
    const { bridge, page } = await mountLoaded("问题", "答复", false);
    act(() =>
      event(bridge, {
        type: "message_end",
        message: {
          role: "custom",
          customType: "zu.subagent.completion",
          content: [{ type: "text", text: COMPLETION_TEXT }],
          display: true,
          details: { runs: ["run-1"] },
          timestamp: 1764200123456,
        },
      }),
    );
    const banner = page.getByTestId("subagent-message");
    expect(banner.style.borderLeftColor).toBe("var(--up)");
    expect(banner.textContent).toContain("run-1 · scout · settled");
    expect(page.getByTestId("subagent-source").textContent).toContain("run-1");
    expect(page.queryByTestId("session-note")).toBeNull();
  });

  test("在途重载时序：事件行先到、快照后到——同一交付不翻倍，绿缘横幅仍在", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = messageEntry("user", "问题", null);
    const assistant = messageEntry("assistant", [{ type: "text", text: "答复" }], user.id);
    const completion = completionEntry(assistant.id);
    // 在途一轮重放：message_end 先于快照应答到达
    act(() =>
      event(bridge, {
        type: "message_end",
        message: {
          role: "custom",
          customType: "zu.subagent.completion",
          content: [{ type: "text", text: COMPLETION_TEXT }],
          display: true,
          details: { runs: ["run-1"] },
          timestamp: 1764200123456,
        },
      }),
    );
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user, assistant, completion], leafId: completion.id });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    expect(page.queryAllByTestId("subagent-message").length).toBe(1);
    expect(page.getByTestId("subagent-message").style.borderLeftColor).toBe("var(--up)");
  });

  test("批交付来源签给运行数；旧消息无 details 只落来源词", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = messageEntry("user", "问题", null);
    const batch = completionEntry(user.id, {
      content: [{ type: "text", text: "Subagent results:\n\n## run-1 · scout · settled\n\n## run-2 · worker · settled" }],
      details: { runs: ["run-1", "run-2"] },
    });
    const legacy = completionEntry(batch.id, { details: undefined });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user, batch, legacy], leafId: legacy.id });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    const sources = page.queryAllByTestId("subagent-source");
    expect(sources.length).toBe(2);
    expect(sources[0]!.textContent).toBe("子代理 · 2 个运行");
    expect(sources[1]!.textContent).toBe("子代理");
  });

  test("其它 custom 通知保持 note 泳道；display:false 的交付不渲染", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const user = messageEntry("user", "问题", null);
    const completion = completionEntry(user.id);
    entrySeq += 1;
    const notice = {
      type: "custom_message",
      id: `entry_${entrySeq}`,
      parentId: completion.id,
      timestamp: "2026-11-27T00:00:01.000Z",
      customType: "zu/notice",
      content: "记得喝水",
      display: true,
    };
    const hidden = completionEntry(notice.id, { display: false, content: "不显示" });
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [user, completion, notice, hidden], leafId: hidden.id });
    await tick();
    const page = render(<ChatView id={SESSION} />);
    await act(async () => {
      await tick();
    });
    // 通知细行照旧；交付横幅只有一条（hidden 不渲染）
    expect(page.getByTestId("session-note").textContent).toContain("记得喝水");
    expect(page.queryAllByTestId("subagent-message").length).toBe(1);
    expect(page.container.textContent).not.toContain("不显示");
  });
});

describe("user 横幅 20 行钳制（1207 issue_4）", () => {
  const IMAGE = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
  const LONG_TEXT = Array.from({ length: 30 }, (_, i) => `第 ${i + 1} 行`).join("\n");

  /** happy-dom 没有布局：把钳制盒的 scrollHeight/clientHeight mock 成溢出值
   * （按类名 scoped，其余元素走原 getter——List 的贴底判定不受牵连）。
   * 跨 await 保持到用例结束再还原 */
  async function withClampLayout<T>(run: () => Promise<T>): Promise<T> {
    const shProto = Element.prototype;
    const chProto = HTMLElement.prototype;
    const sh = Object.getOwnPropertyDescriptor(shProto, "scrollHeight");
    const ch = Object.getOwnPropertyDescriptor(chProto, "clientHeight");
    if (!sh?.get || !ch?.get) throw new Error("happy-dom 的 scrollHeight/clientHeight getter 不在预期原型上");
    const scoped = (original: PropertyDescriptor, value: number): PropertyDescriptor => ({
      configurable: true,
      get(this: Element) {
        return this.classList.contains("banner-clamp-box") ? value : ((original.get!.call(this) as number) ?? 0);
      },
    });
    Object.defineProperty(shProto, "scrollHeight", scoped(sh, 900));
    Object.defineProperty(chProto, "clientHeight", scoped(ch, 360));
    try {
      return await run();
    } finally {
      Object.defineProperty(shProto, "scrollHeight", sh);
      Object.defineProperty(chProto, "clientHeight", ch);
    }
  }

  test("溢出长消息：钳制盒罩正文，图片/引用行在钳制区外；展开见全文；复制始终全文", async () => {
    await withClampLayout(async () => {
      const quotes = [{ text: "被选原文", comment: "这里要改" }];
      const fullText = appendUserSelectTail(LONG_TEXT, quotes);
      const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
      bindBridge(bridge);
      const user = messageEntry("user", [{ type: "text", text: fullText }, IMAGE], null);
      respond(bridge, "get_state", STATE_DATA);
      respond(bridge, "get_entries", { entries: [user], leafId: user.id });
      await tick();
      const page = render(<ChatView id={SESSION} />);
      await act(async () => {
        await tick();
      });
      const banner = page.getByTestId("user-message");
      const box = page.getByTestId("banner-clamp-box");
      // 钳制态：盒罩 Markdown 正文，渐隐＋chip 齐备
      expect(box.className).toContain("banner-clamp-box");
      expect(banner.contains(box)).toBe(true);
      expect(box.querySelector(".md-root")).not.toBeNull();
      expect(page.queryByTestId("banner-clamp-fade")).not.toBeNull();
      const chip = page.getByTestId("banner-clamp-chip");
      expect(chip.getAttribute("aria-label")).toBe("展开全文");
      // 全文 DOM 保留：第 30 行在钳制盒里（钳制只作用于布局）
      expect(box.textContent).toContain("第 30 行");
      // 图片缩略行、批注引用行在钳制区外（横幅内、盒外）
      const images = page.getByTestId("user-images");
      const quotesRow = page.getByTestId("user-quotes");
      expect(banner.contains(images)).toBe(true);
      expect(box.contains(images)).toBe(false);
      expect(banner.contains(quotesRow)).toBe(true);
      expect(box.contains(quotesRow)).toBe(false);
      // 点击展开：撤钳、渐隐退场、chip 变收起
      act(() => fireEvent.click(chip));
      expect(box.className).toContain("banner-clamp-plain");
      expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
      expect(chip.getAttribute("aria-label")).toBe("收起");
      // 复制钮始终复制全文（可见正文＋批注尾），不因钳制/展开改变
      const original = Object.getOwnPropertyDescriptor(navigator, "clipboard");
      const captured: { text: string | null } = { text: null };
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: async (text: string) => void (captured.text = text) },
      });
      try {
        fireEvent.click(page.getByTestId("user-copy"));
        await act(async () => {
          await tick();
        });
        expect(captured.text).toContain("第 30 行");
        expect(captured.text).toContain("被选原文");
        expect(captured.text).toContain("这里要改");
      } finally {
        if (original) Object.defineProperty(navigator, "clipboard", original);
        else Reflect.deleteProperty(navigator, "clipboard");
      }
    });
  });

  test("短消息现状零变化：无 chip 无渐隐、盒落回 contents；长 URL 折行契约同享", async () => {
    const { page } = await mountLoaded(`短消息\nhttps://example.invalid/${"a".repeat(200)}`, "答复", false);
    const box = page.getByTestId("banner-clamp-box");
    expect(box.className).toContain("banner-clamp-plain");
    expect(page.queryByTestId("banner-clamp-chip")).toBeNull();
    expect(page.queryByTestId("banner-clamp-fade")).toBeNull();
    // overflow-wrap:anywhere 根契约（17fe7f4）不回归
    expect(page.getByTestId("user-message").querySelector<HTMLElement>(".md-root")!.style.overflowWrap).toBe("anywhere");
  });

  test("subagent 交付横幅同享钳制（复用同一横幅形态）", async () => {
    await withClampLayout(async () => {
      const { bridge, page } = await mountLoaded("问题", "答复", false);
      act(() =>
        event(bridge, {
          type: "message_end",
          message: {
            role: "custom",
            customType: "zu.subagent.completion",
            content: [{ type: "text", text: "Subagent results:\n\n## run-1 · scout · settled\nTask: find it\nOutput:\ndone" }],
            display: true,
            details: { runs: ["run-1"] },
            timestamp: 1764200123456,
          },
        }),
      );
      const banner = page.getByTestId("subagent-message");
      const box = banner.querySelector('[data-testid="banner-clamp-box"]')!;
      expect(box.className).toContain("banner-clamp-box");
      expect(banner.querySelector('[data-testid="banner-clamp-chip"]')).not.toBeNull();
    });
  });
});
