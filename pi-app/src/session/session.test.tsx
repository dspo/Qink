/**
 * 转录装配的组件测试：行的种类与 testID 对照 、流式光标、页脚
 * QuietLine 与 retrySession、单条上限的展开、会话横幅、加载面、四个桩。
 * List 的窗口化与贴底判定在 ui/list.test.tsx。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore, retrySession, send, viewFor } from "../store/sessions";
import { transcriptRows } from "../store/transcript";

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
async function mountLoaded(userText = "问题", assistantText = "答复", withNote = true) {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  const user = messageEntry("user", userText, null);
  const assistant = messageEntry("assistant", [{ type: "text", text: assistantText }], user.id);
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

  test("加载面是像素猫鼬的 HistoryLoading", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    const page = render(<ChatView id={SESSION} />);
    expect(page.queryByTestId("session-loading")).not.toBeNull();
    expect(page.queryByTestId("session-loading-sprite")).not.toBeNull();
    expect(page.queryByTestId("session-transcript")).toBeNull();
    // 没有进度到达就没有播报清单（快路径 attach 不闪）
    expect(page.queryByTestId("boot-checklist")).toBeNull();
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
        extensions: ["echo.ts"],
        extensionErrors: [],
        trusted: true,
        elapsedMs: 800,
      });
    });
    const text = page.getByTestId("boot-checklist").textContent;
    expect(text).toContain("alpha · beta");
    expect(text).toContain("echo.ts");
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
    expect(inline(root!)).toContain("font-size:13px");
    expect(inline(root!)).toContain("line-height:18px");
    expect(inline(root!)).toContain("font-style:italic");
    expect(inline(root!)).toContain("font-weight:300");
    const items = Array.from(body.querySelectorAll("li"));
    expect(items.length).toBe(2);
    for (const item of items) {
      // 没有部件级覆盖：字号字重不随 li 跳，全部继承 root
      expect(inline(item)).not.toContain("font-size");
      expect(inline(item)).not.toContain("font-style");
    }
    // 围栏代码块回到正体/常规字重（Geist Mono 无真斜体，整段合成伪斜体不可读）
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
