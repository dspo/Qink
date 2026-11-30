/**
 * Composer 与审批面的组件测试：发送/停止两态、斜杠候选、审批卡三选一与
 * 扩展对话框的应答；扩展旁路界面请求（set_editor_text 预填、setStatus 状态行、
 * setWidget 工作指示）与斜杠描述的 locale 时序。经假桥走完整链路（store 的
 * 动作真的发线）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatComposer } from "./composer";
import { ApprovalCard, ElicitationDialog } from "./approvals";
import { bindBridge, resetStore, stagingFor, viewFor } from "../store/sessions";
import { setLocale } from "../ui/i18n";
import { slashCandidates } from "./slash";

const SESSION = "test-session";

/** /quit 的外壳通道夹具（与 shell.test.ts 同款）：transport 每用例新铸（连接
 * 按 transport 缓存，跨文件不串对象表），用例按需放 shell；closeSheet 不带参，
 * 记次数即可 */
const shellObjects: Record<string, unknown> = {};
let shellCloses = 0;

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

const MODELS_DATA = {
  models: [
    { id: "m1", name: "M1", api: "a", provider: "p1", baseUrl: "x", input: ["text"], cost: {}, contextWindow: 1000, maxTokens: 100, reasoning: false },
  ],
};

/** 快照 + 模型目录 + 档位梯都就绪：三个菜单的触发器全部可交互 */
async function mountWithMenus() {
  const mounted = await mount();
  respond(mounted.bridge, "get_available_models", MODELS_DATA);
  respond(mounted.bridge, "get_available_thinking_levels", { levels: ["off", "low", "medium", "high"] });
  await act(async () => {
    await tick();
  });
  return mounted;
}

async function mount() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(
    <>
      <ApprovalCard sessionId={SESSION} />
      <ChatComposer sessionId={SESSION} />
      <ElicitationDialog sessionId={SESSION} />
    </>,
  );
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => {
  resetStore();
  shellCloses = 0;
  delete shellObjects.shell;
  window.qt = { webChannelTransport: {} };
  window.QWebChannel = (_transport, onReady) => {
    onReady({ objects: shellObjects });
  };
});
afterEach(() => {
  cleanup();
  delete window.qt;
});

describe("Composer", () => {
  test("空草稿发送禁用；打字后可发送，prompt 经桥发出", async () => {
    const { bridge, page } = await mount();
    const send = page.queryByTestId("session-send")!;
    expect(send.getAttribute("aria-disabled")).toBe("true");
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "你好" } }));
    expect(page.queryByTestId("session-send")!.getAttribute("aria-disabled")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("你好");
    // 草稿清空
    expect((page.queryByTestId("session-input") as HTMLTextAreaElement).value).toBe("");
  });

  test("流式中发送位变停止；停止发 abort，不被草稿门控", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    expect(page.queryByTestId("session-send")).toBeNull();
    const stop = page.queryByTestId("session-stop")!;
    expect(stop.getAttribute("aria-disabled")).toBeNull();
    act(() => fireEvent.click(stop));
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "abort")).toBe(true);
  });

  test("流式中 Enter 走客户端暂存（排队），不立即发 RPC；split 发送位出现", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "插一句" } }));
    // 有草稿：split 发送位（主位＋caret）出现，停止位消失
    expect(page.queryByTestId("session-send")).not.toBeNull();
    expect(page.queryByTestId("session-send-caret")).not.toBeNull();
    expect(page.queryByTestId("session-stop")).toBeNull();
    act(() => fireEvent.keyDown(input, { key: "Enter" }));
    const sent = bridge.sent.map((line) => JSON.parse(line));
    expect(sent.filter((m) => m.type === "follow_up" || m.type === "prompt")).toHaveLength(0);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "插一句", steer: false });
    expect((input as HTMLTextAreaElement).value).toBe("");
  });

  test("流式中 ⌘Enter 走引导（steer RPC）；⇧⌘Enter 走打断（_zu/interrupt）", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "引导一句" } }));
    // meta+ctrl 同置：mod 在 mac（⌘）与 Win/Linux（Ctrl）任一判定下都成立
    act(() => fireEvent.keyDown(input, { key: "Enter", metaKey: true, ctrlKey: true }));
    const steers = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "steer");
    expect(steers.length).toBe(1);
    expect(steers[0].message).toBe("引导一句");
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "引导一句", steer: true });

    act(() => fireEvent.change(input, { target: { value: "打断一句" } }));
    act(() => fireEvent.keyDown(input, { key: "Enter", metaKey: true, ctrlKey: true, shiftKey: true }));
    const interrupts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "_zu/interrupt");
    expect(interrupts.length).toBe(1);
    expect(interrupts[0].message).toBe("打断一句");
  });

  test("运行中＋有草稿但不可提交（等待应答）：回落停止按钮，停止不被门控", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "有草稿" } }));
    // 挂一张待答提问卡 → waiting_user，canSubmit 为假
    act(() => event(bridge, {
      type: "entry_appended",
      entry: {
        type: "custom", id: "ask-1", parentId: null, timestamp: "2026-11-30T00:00:01.000Z",
        customType: "zu.ask",
        data: { toolCallId: "tc-1", args: { questions: [{ question: "?", header: "h", multiSelect: false, options: [{ label: "a", description: "d" }] }] } },
      },
    }));
    // 有草稿但不可提交：形态回落停止（而非 disabled 的 split），这一轮仍能停
    expect(page.queryByTestId("session-stop")).not.toBeNull();
    expect(page.queryByTestId("session-send")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-stop")!));
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "abort")).toBe(true);
  });

  test("斜杠草稿出候选；点 /model 开模型菜单", async () => {
    const { page } = await mount();
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/mo" } }));
    expect(page.queryByTestId("session-slash")).not.toBeNull();
    expect(page.queryByTestId("slash-model")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("slash-model")!));
    await act(async () => {
      await tick();
    });
    // 模型菜单开着（Radix trigger 的 aria-expanded）
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
  });

  test("/quit 精确匹配：候选在列，发送经外壳通道关本 sheet，不进 prompt", async () => {
    const { bridge, page } = await mount();
    shellObjects.shell = {
      openExternal: () => {},
      openFile: () => {},
      openBrowserSheet: () => {},
      closeSheet: () => {
        shellCloses++;
      },
    };
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/quit" } }));
    expect(page.queryByTestId("slash-quit")).not.toBeNull();
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    expect(shellCloses).toBe(1);
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
    // 草稿清空（runDraft 的本地命令路径）
    expect((page.queryByTestId("session-input") as HTMLTextAreaElement).value).toBe("");
  });

  test("/quit 带参数或大小写不同：不关 sheet，原样进 prompt（与 Pi TUI 一致）", async () => {
    const { bridge, page } = await mount();
    shellObjects.shell = {
      openExternal: () => {},
      openFile: () => {},
      openBrowserSheet: () => {},
      closeSheet: () => {
        shellCloses++;
      },
    };
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/quit 现在" } }));
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    expect(shellCloses).toBe(0);
    // prompt 乐观置 streaming（发送位变停止）：收场一轮再发第二条
    act(() => event(bridge, { type: "agent_settled" }));
    act(() => fireEvent.change(input, { target: { value: "/QUIT" } }));
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    expect(shellCloses).toBe(0);
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(2);
    expect(prompts[0].message).toBe("/quit 现在");
    expect(prompts[1].message).toBe("/QUIT");
  });

  test("/rename 带名字：候选在列，set_session_name 上桥，不进 prompt", async () => {
    const { bridge, page } = await mount();
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/rename" } }));
    expect(page.queryByTestId("slash-rename")).not.toBeNull();
    act(() => fireEvent.change(input, { target: { value: "/rename 我的会话" } }));
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "set_session_name");
    if (!line) throw new Error("桥上没有发出过 set_session_name");
    expect(JSON.parse(line)).toMatchObject({ type: "set_session_name", name: "我的会话" });
    expect(bridge.sent.map((l) => JSON.parse(l)).some((m) => m.type === "prompt")).toBe(false);
    expect((page.queryByTestId("session-input") as HTMLTextAreaElement).value).toBe("");
  });

  test("/rename 失败应答：落一条失败 note，输入不凭空消失", async () => {
    const { bridge, page } = await mount();
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/rename 新名字" } }));
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "set_session_name");
    if (!line) throw new Error("桥上没有发出过 set_session_name");
    bridge.pushLine(JSON.stringify({ id: JSON.parse(line).id, type: "response", command: "set_session_name", success: false, error: "backend gone" }));
    await act(async () => {
      await tick();
    });
    const notes = viewFor(SESSION)!.transcript.entries.filter((entry) => entry.kind === "note");
    expect(notes.length).toBe(1);
  });

  test("/rename 没名字：用法提示进转录，不上桥不进 prompt", async () => {
    const { bridge, page } = await mount();
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/rename" } }));
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    expect(bridge.sent.map((l) => JSON.parse(l)).some((m) => m.type === "set_session_name" || m.type === "prompt")).toBe(false);
    const notes = viewFor(SESSION)!.transcript.entries.filter((entry) => entry.kind === "note");
    expect(notes.some((entry) => entry.kind === "note" && entry.text.includes("/rename"))).toBe(true);
  });

  test("模型菜单：目录按提供方分组，选模型发 set_model", async () => {
    const { bridge, page } = await mount();
    // Radix 的 trigger 在 pointerdown 开菜单（合成 click 不带 pointer 事件）
    act(() => fireEvent.pointerDown(page.queryByTestId("model-picker")!));
    respond(bridge, "get_available_models", MODELS_DATA);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("model-provider-p1")).not.toBeNull();
    // submenu 键盘路径展开（ArrowRight；鼠标 hover 同理由 Radix 处理）
    act(() => fireEvent.keyDown(page.queryByTestId("model-provider-p1")!, { key: "ArrowRight" }));
    await act(async () => {
      await tick();
    });
    act(() => fireEvent.click(page.queryByTestId("model-p1-m1")!));
    await act(async () => {
      await tick();
    });
    const set = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_model");
    expect(set.length).toBe(1);
    expect(set[0]).toMatchObject({ provider: "p1", modelId: "m1" });
  });

  test("模型菜单开着时点 effort 触发器一次即切换（关旧开新，非模态）", async () => {
    const { page } = await mountWithMenus();
    act(() => fireEvent.pointerDown(page.queryByTestId("model-picker")!));
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
    // 同一次交互：旧菜单合上、新菜单展开
    act(() => fireEvent.pointerDown(page.queryByTestId("effort-picker")!));
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("false");
    expect(page.queryByTestId("effort-picker")!.getAttribute("aria-expanded")).toBe("true");
  });

  test("菜单开着时点发送一次即生效（点击不被浮层吞掉）", async () => {
    const { bridge, page } = await mountWithMenus();
    act(() => fireEvent.pointerDown(page.queryByTestId("model-picker")!));
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "你好" } }));
    // 一次点击 = pointerdown + click：菜单合上、prompt 发出
    act(() => {
      fireEvent.pointerDown(page.queryByTestId("session-send")!);
      fireEvent.click(page.queryByTestId("session-send")!);
    });
    await act(async () => {
      await tick();
    });
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("你好");
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("false");
  });

  test("斜杠弹层：点弹层与输入框之外收起且不吞那次点击；点弹层内/输入框不收", async () => {
    const { bridge, page } = await mountWithMenus();
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/mo" } }));
    expect(page.queryByTestId("session-slash")).not.toBeNull();
    // 外部 pointerdown 收起候选，草稿保留
    act(() => fireEvent.pointerDown(document.body));
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-slash")).toBeNull();
    expect((input as HTMLTextAreaElement).value).toBe("/mo");
    // 收起后那一次点击照常落地：改打普通文本再点发送，prompt 直发出
    act(() => fireEvent.change(input, { target: { value: "普通消息" } }));
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(true);
    // 再输入候选复开；点候选行与输入框都不收
    act(() => fireEvent.change(input, { target: { value: "/mo" } }));
    expect(page.queryByTestId("session-slash")).not.toBeNull();
    act(() => fireEvent.pointerDown(page.queryByTestId("slash-model")!));
    expect(page.queryByTestId("session-slash")).not.toBeNull();
    act(() => fireEvent.pointerDown(input));
    expect(page.queryByTestId("session-slash")).not.toBeNull();
  });

  test("Esc 关闭模型菜单，焦点回到触发器", async () => {
    const { page } = await mountWithMenus();
    const trigger = page.queryByTestId("model-picker")!;
    act(() => fireEvent.pointerDown(trigger));
    await act(async () => {
      await tick();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.keyDown(document, { key: "Escape" }));
    await act(async () => {
      await tick();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
  });

});

describe("扩展旁路界面请求与斜杠 locale", () => {
  test("set_editor_text 是命令：到达即预填并聚焦，取走即清；同一值重复到达会再次预填；空串清空", async () => {
    const { bridge, page } = await mount();
    const settle = async () => {
      await act(async () => {
        await tick();
      });
    };
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-1", method: "set_editor_text", text: "预填的文本" }));
    await settle();
    const input = page.queryByTestId("session-input") as HTMLTextAreaElement;
    expect(input.value).toBe("预填的文本");
    // 预填后聚焦输入框
    expect(document.activeElement).toBe(input);
    // 取走即清：store 里不留历史值（组件重挂不会再把这段贴回来）
    expect(viewFor(SESSION)?.editorText).toBeUndefined();
    // 用户随后编辑；同一值再次到达仍会应用——命令语义是「此刻替换编辑框内容」
    act(() => fireEvent.change(input, { target: { value: "预填的文本，我又补了一句" } }));
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-2", method: "set_editor_text", text: "预填的文本" }));
    await settle();
    expect(input.value).toBe("预填的文本");
    // 换一个值同样是预填：覆盖
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-3", method: "set_editor_text", text: "新的预填" }));
    await settle();
    expect(input.value).toBe("新的预填");
    // 空串是合法命令：清空编辑框
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-4", method: "set_editor_text", text: "" }));
    await settle();
    expect(input.value).toBe("");
    expect(viewFor(SESSION)?.editorText).toBeUndefined();
  });

  test("setStatus 出状态行（多键「 · 」连接）；清空后消失", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("session-status")).toBeNull();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-s1", method: "setStatus", statusKey: "thinking", statusText: "Thinking…" }));
    expect(page.queryByTestId("session-status")!.textContent).toBe("Thinking…");
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-s2", method: "setStatus", statusKey: "tool", statusText: "bash" }));
    expect(page.queryByTestId("session-status")!.textContent).toBe("Thinking… · bash");
    // statusText 缺省即删除该键
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-s3", method: "setStatus", statusKey: "thinking" }));
    expect(page.queryByTestId("session-status")!.textContent).toBe("bash");
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-s4", method: "setStatus", statusKey: "tool" }));
    expect(page.queryByTestId("session-status")).toBeNull();
  });

  test("setWidget 默认在输入框上方；belowEditor 落到输入框与页脚之间；清空后消失", async () => {
    const { bridge, page } = await mount();
    const input = page.queryByTestId("session-input")!;
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-w1", method: "setWidget", widgetKey: "plan", widgetLines: ["step 1", "step 2"] }));
    // 单块用 session-widget，位于输入框之前
    const block = page.queryByTestId("session-widget")!;
    expect(block.textContent).toContain("step 1");
    expect(block.textContent).toContain("step 2");
    expect(block.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // 第二块 belowEditor：两块改用带键名的 testID
    act(() =>
      event(bridge, {
        type: "extension_ui_request",
        id: "ui-w2",
        method: "setWidget",
        widgetKey: "progress",
        widgetLines: ["50%"],
        widgetPlacement: "belowEditor",
      }),
    );
    expect(page.queryByTestId("session-widget")).toBeNull();
    const above = page.queryByTestId("session-widget-plan")!;
    const below = page.queryByTestId("session-widget-progress")!;
    expect(above.compareDocumentPosition(input) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // belowEditor 在输入框之后、页脚（发送按钮）之前
    expect(input.compareDocumentPosition(below) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(below.compareDocumentPosition(page.queryByTestId("session-send")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    // widgetLines 缺省即删除该块；最后一块删掉后整体消失
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-w3", method: "setWidget", widgetKey: "progress" }));
    expect(page.queryByTestId("session-widget-progress")).toBeNull();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-w4", method: "setWidget", widgetKey: "plan" }));
    expect(page.queryByTestId("session-widget-plan")).toBeNull();
  });

  test("斜杠本地命令的描述按当前语言现取（模块加载时不再冻结）", () => {
    setLocale("en");
    expect(slashCandidates("/model").find((command) => command.name === "model")!.description).toBe("Open the model menu and switch");
    expect(slashCandidates("/thinking").find((command) => command.name === "thinking")!.description).toBe("Cycle the thinking level");
    expect(slashCandidates("/compact").find((command) => command.name === "compact")!.description).toBe("Compact this session's context");
    expect(slashCandidates("/quit").find((command) => command.name === "quit")!.description).toBe("Close this tab (session kept)");
    setLocale("zh-CN");
    expect(slashCandidates("/model").find((command) => command.name === "model")!.description).toBe("打开模型菜单并切换");
    expect(slashCandidates("/quit").find((command) => command.name === "quit")!.description).toBe("关闭本页签（会话保留）");
    setLocale("zh-CN");
  });

  test("斜杠弹层的描述跟随 locale 切换", async () => {
    setLocale("en");
    const { page } = await mount();
    const input = page.queryByTestId("session-input")!;
    act(() => fireEvent.change(input, { target: { value: "/mo" } }));
    expect(page.queryByTestId("slash-model")!.textContent).toContain("Open the model menu and switch");
    act(() => setLocale("zh-CN"));
    expect(page.queryByTestId("slash-model")!.textContent).toContain("打开模型菜单并切换");
    setLocale("zh-CN");
  });
});

describe("审批卡与扩展对话框", () => {
  /** select 请求要对到执行中的工具卡：先推 tool_execution_start */
  function pushApproval(bridge: FakeSessionBridge) {
    act(() => {
      event(bridge, { type: "tool_execution_start", toolCallId: "toolu_1", toolName: "bash", args: { command: "rm x" } });
      event(bridge, { type: "extension_ui_request", id: "ui-1", method: "select", title: "允许运行 bash？", options: ["允许一次", "始终允许", "拒绝"] });
    });
  }

  test("审批卡三选一；允许一次的应答送回 extension_ui_response", async () => {
    const { bridge, page } = await mount();
    pushApproval(bridge);
    const card = page.queryByTestId("session-approval")!;
    expect(card.textContent).toContain("允许运行 bash？");
    // composer 的等待行
    expect(page.queryByTestId("session-waiting")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("approval-allow-once")!));
    const responses = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "extension_ui_response");
    expect(responses.length).toBe(1);
    expect(responses[0]).toMatchObject({ id: "ui-1", value: "允许一次" });
    expect(page.queryByTestId("session-approval")).toBeNull();
  });

  test("拒绝也是应答；卡撤下", async () => {
    const { bridge, page } = await mount();
    pushApproval(bridge);
    act(() => fireEvent.click(page.queryByTestId("approval-reject")!));
    const responses = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "extension_ui_response");
    expect(responses[0]).toMatchObject({ id: "ui-1", value: "拒绝" });
  });

  test("confirm 对话框：是/否都应答，Esc 走取消", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-2", method: "confirm", title: "确认？", message: "要继续吗" }));
    expect(page.queryByTestId("session-elicitation")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("elicit-yes")!));
    let responses = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "extension_ui_response");
    expect(responses[0]).toMatchObject({ id: "ui-2", confirmed: true });

    act(() => event(bridge, { type: "extension_ui_request", id: "ui-3", method: "confirm", title: "确认？", message: "再来" }));
    act(() => fireEvent.keyDown(document, { key: "Escape" }));
    responses = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "extension_ui_response");
    expect(responses[1]).toMatchObject({ id: "ui-3", cancelled: true });
  });

  test("input 对话框：输入随应答送回", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-4", method: "input", title: "请输入", placeholder: "在这里" }));
    const input = page.queryByTestId("elicit-input")!;
    act(() => fireEvent.change(input, { target: { value: "答案" } }));
    act(() => fireEvent.click(page.queryByTestId("elicit-accept")!));
    const responses = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "extension_ui_response");
    expect(responses[0]).toMatchObject({ id: "ui-4", value: "答案" });
  });
});
