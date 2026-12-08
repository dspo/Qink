/**
 * Composer 与扩展对话框的组件测试：发送/停止两态、斜杠补全（CM6 autocomplete）、
 * 扩展对话框（confirm/input/select）的应答；扩展旁路界面请求（set_editor_text
 * 预填、setStatus 状态行、setWidget 工作指示）与斜杠描述的 locale 时序。经假桥
 * 走完整链路（store 的动作真的发线）。
 *
 * 输入驱动（CM6 迁移后）：草稿真源是 doc，打字经
 * view.dispatch({changes, userEvent:"input.type"})；键事件经 contentDOM 的
 * dispatchEvent 走 keymap（untrusted 也进 handler）。happy-dom 的平台嗅探
 * 判为 linux → 键道的 Mod=Ctrl（真机 mac 是 ⌘，由 CM 的平台归一负责）。补全
 * 激活有 activateOnTypingDelay（75ms）debounce、accept 有 interactionDelay
 * （75ms）守卫——断言前 settle()。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { EditorView } from "@steer/editor/view";
import { completionStatus, currentCompletions, selectedCompletion, selectedCompletionIndex } from "@steer/editor/autocomplete";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatComposer } from "./composer/input";
import { ElicitationDialog } from "./elicitation";
import { bindBridge, resetStore, stagingFor, usageFor, viewFor, views } from "../store/sessions";
import { askJumpSeq } from "../store/ask-drafts";
import { appendSelectionComment, selectionCommentsFor } from "../store/selection-comments";
import { setLocale } from "../ui/i18n";
import { slashCommands } from "./slash";

const SESSION = "test-session";

/** /quit 的外壳通道夹具（与 shell.test.ts 同款）：transport 每用例新铸（连接
 * 按 transport 缓存，跨文件不串对象表），用例按需放 shell；closeSheet 不带参，
 * 记次数即可 */
const shellObjects: Record<string, unknown> = {};
let shellCloses = 0;

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 补全激活/收起的异步窗口（75ms debounce + 75ms accept 守卫 + 余量） */
async function settle(ms = 250): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, ms));
  });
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

/** 斜杠参数补全的目录夹具：同名模型跨两个 provider（glm-5. 全名候选的形状） */
const GLM_MODELS_DATA = {
  models: [
    { id: "glm-5.3", name: "GLM 5.3", api: "a", provider: "opencode", baseUrl: "x", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true },
    { id: "glm-5.3-flash", name: "GLM 5.3 Flash", api: "a", provider: "opencode", baseUrl: "x", input: ["text"], cost: {}, contextWindow: 128000, maxTokens: 8192, reasoning: false },
    { id: "glm-5.3", name: "GLM 5.3", api: "a", provider: "bigmodel", baseUrl: "x", input: ["text"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true },
  ],
};

// --- CM6 编辑器的取用与驱动 ------------------------------------------------------

/** 草稿输入框（CM6 contentDOM；testID 经 contentAttributes 落在它身上） */
function inputOf(page: ReturnType<typeof render>): HTMLElement {
  const input = page.queryByTestId("session-input");
  if (!input) throw new Error("找不到 session-input（CM contentDOM）");
  return input as HTMLElement;
}

/** 挂载点下的 EditorView（草稿真源的宿主） */
function viewOf(page: ReturnType<typeof render>): EditorView {
  const host = page.queryByTestId("session-editor-host");
  const view = host ? EditorView.findFromDOM(host.firstElementChild as HTMLElement) : null;
  if (!view) throw new Error("找不到 CM6 EditorView");
  return view;
}

/** 模拟打字（替换当前选区；userEvent 对齐真实输入归类） */
function type(page: ReturnType<typeof render>, text: string): void {
  const view = viewOf(page);
  act(() => view.dispatch({ ...view.state.replaceSelection(text), userEvent: "input.type", scrollIntoView: true }));
}

/** 整篇替换草稿（带 userEvent：走 activateOnTyping 的路径） */
function replace(page: ReturnType<typeof render>, text: string): void {
  const view = viewOf(page);
  act(() =>
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
      selection: { anchor: text.length },
      userEvent: "input.type",
    }),
  );
}

/** 键事件走 contentDOM 的 keymap（CM 对 untrusted 事件同样进 handler） */
function pressKey(page: ReturnType<typeof render>, key: string, modifiers: KeyboardEventInit = {}): void {
  const input = inputOf(page);
  act(() => input.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...modifiers })));
}

/** 草稿现值（doc 全文；逐 .cm-line 行拼接还原换行，剔除 placeholder 装饰） */
function draftOf(page: ReturnType<typeof render>): string {
  const clone = inputOf(page).cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".cm-placeholder").forEach((node) => node.remove());
  return Array.from(clone.querySelectorAll(".cm-line"), (line) => line.textContent ?? "").join("\n");
}

/** 补全弹层（CM tooltip 挂在编辑器 DOM 内；null 即收起） */
function tooltipOf(page: ReturnType<typeof render>): HTMLElement | null {
  return page.queryByTestId("session-editor-host")!.querySelector(".cm-tooltip-autocomplete");
}

/** 弹层里的一条候选（按 label 前缀找） */
function optionRow(page: ReturnType<typeof render>, label: string): HTMLElement | null {
  const rows = page.queryByTestId("session-editor-host")!.querySelectorAll(".cm-tooltip-autocomplete li[role=option]");
  for (const row of rows) if ((row.textContent ?? "").startsWith(label)) return row as HTMLElement;
  return null;
}

// --- 挂载夹具 --------------------------------------------------------------------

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
    type(page, "你好");
    expect(page.queryByTestId("session-send")!.getAttribute("aria-disabled")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("你好");
    // 草稿清空（doc 真源被 setText("") 清掉）
    expect(draftOf(page)).toBe("");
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
    type(page, "插一句");
    // 有草稿：split 发送位（主位＋caret）出现，停止位消失
    expect(page.queryByTestId("session-send")).not.toBeNull();
    expect(page.queryByTestId("session-send-caret")).not.toBeNull();
    expect(page.queryByTestId("session-stop")).toBeNull();
    pressKey(page, "Enter");
    const sent = bridge.sent.map((line) => JSON.parse(line));
    expect(sent.filter((m) => m.type === "follow_up" || m.type === "prompt")).toHaveLength(0);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "插一句", steer: false });
    expect(draftOf(page)).toBe("");
  });

  test("流式中 ⌘Enter 走引导（steer RPC）；⇧⌘Enter 走打断（_zu/interrupt）", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    type(page, "引导一句");
    // happy-dom 平台嗅探为 linux → Mod=Ctrl（真机 mac 是 ⌘，CM 归一）
    pressKey(page, "Enter", { ctrlKey: true });
    const steers = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "steer");
    expect(steers.length).toBe(1);
    expect(steers[0].message).toBe("引导一句");
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "引导一句", steer: true });

    type(page, "打断一句");
    pressKey(page, "Enter", { ctrlKey: true, shiftKey: true });
    const interrupts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "_zu/interrupt");
    expect(interrupts.length).toBe(1);
    expect(interrupts[0].message).toBe("打断一句");
  });

  test("补全激活时 ⌘Enter 不被劫持：草稿经 runSlash 原样进 prompt（修饰 Enter 不选中）", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    type(page, "/mo");
    await settle();
    expect(completionStatus(viewOf(page).state)).toBe("active");
    pressKey(page, "Enter", { ctrlKey: true });
    // 修饰 Enter 不 accept 候选（否则插成 /model）；落回既有提交纪律：斜杠草稿
    // 经 runSlash，残缺命令原样进 prompt（与 main 零变化）
    const sent = bridge.sent.map((line) => JSON.parse(line));
    expect(sent.filter((m) => m.type === "steer")).toHaveLength(0);
    const prompts = sent.filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("/mo");
    expect(draftOf(page)).toBe("");
    expect(completionStatus(viewOf(page).state)).not.toBe("active");
  });

  test("运行中＋有草稿但不可提交（等待应答）：回落停止按钮，停止不被门控", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    type(page, "有草稿");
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

  test("斜杠草稿出候选；点 /model 行插入命令文本，再 Enter 执行开模型菜单", async () => {
    const { page } = await mount();
    type(page, "/mo");
    await settle();
    expect(completionStatus(viewOf(page).state)).toBe("active");
    expect(optionRow(page, "/model")).not.toBeNull();
    // 点行 = CM 原生 accept：插入命令文本 + 尾随空格（行业惯例，补全即进参数位），不直接执行
    act(() => fireEvent.mouseDown(optionRow(page, "/model")!));
    expect(draftOf(page)).toBe("/model ");
    await settle(50);
    // 再 Enter：无激活补全 → 提交道 → runSlash(/model) 开模型菜单、清草稿
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    // 模型菜单开着（Radix trigger 的 aria-expanded）
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
    expect(draftOf(page)).toBe("");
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
    type(page, "/quit");
    await settle();
    expect(optionRow(page, "/quit")).not.toBeNull();
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    expect(shellCloses).toBe(1);
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
    // 草稿清空（runDraft 的本地命令路径）
    expect(draftOf(page)).toBe("");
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
    type(page, "/quit 现在");
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    expect(shellCloses).toBe(0);
    // prompt 乐观置 streaming（发送位变停止）：收场一轮再发第二条
    act(() => event(bridge, { type: "agent_settled" }));
    type(page, "/QUIT");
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
    type(page, "/rename");
    await settle();
    expect(optionRow(page, "/rename")).not.toBeNull();
    type(page, " 我的会话");
    await act(async () => {
      fireEvent.click(page.queryByTestId("session-send")!);
      await tick();
    });
    const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === "set_session_name");
    if (!line) throw new Error("桥上没有发出过 set_session_name");
    expect(JSON.parse(line)).toMatchObject({ type: "set_session_name", name: "我的会话" });
    expect(bridge.sent.map((l) => JSON.parse(l)).some((m) => m.type === "prompt")).toBe(false);
    expect(draftOf(page)).toBe("");
  });

  test("/rename 失败应答：落一条失败 note，输入不凭空消失", async () => {
    const { bridge, page } = await mount();
    type(page, "/rename 新名字");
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
    type(page, "/rename");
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
    type(page, "你好");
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

  test("补全开着时失焦收起（CM 原生 blur），草稿保留、随后的点击照常落地", async () => {
    const { bridge, page } = await mountWithMenus();
    type(page, "/mo");
    await settle();
    expect(tooltipOf(page)).not.toBeNull();
    // 失焦收起（CM 的 closeOnBlur），草稿保留
    act(() => fireEvent.blur(inputOf(page)));
    await settle(60);
    expect(tooltipOf(page)).toBeNull();
    expect(draftOf(page)).toBe("/mo");
    // 收起后的点击照常落地：改打普通文本再点发送，prompt 直发出
    replace(page, "普通消息");
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(true);
    // 再输入候选复开
    type(page, "/mo");
    await settle();
    expect(tooltipOf(page)).not.toBeNull();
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

  // --- 渲染隔离（usage 专线）---------------------------------------------------

  test("流式 usage patch 不驱动 composer 重渲染：渲染次数不随 chunk 增长", async () => {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await tick();
    let bodyRenders = 0;
    let triggerRenders = 0;
    const page = render(
      <ChatComposer sessionId={SESSION} renderProbe={() => (bodyRenders += 1)} contextRenderProbe={() => (triggerRenders += 1)} />,
    );
    await act(async () => {
      await tick();
    });
    const baseline = bodyRenders;
    const triggerBaseline = triggerRenders;
    expect(baseline).toBeGreaterThan(0);
    expect(triggerBaseline).toBeGreaterThan(0);
    const viewsBefore = views.value;
    // 20 个只带 usage/contextUsage 的 message_update（assistantMessageEvent 用
    // start：reducer 不动行——transcript 不动，views 不该被动）。每个事件独立
    // act：每事件恰好一次专线触发器图标的重渲染（下方计数断言）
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
    // 机制：views 身份原封不动——订阅 views 的组件（composer 主体、对话树）谁都
    // 不会被失效；composer 渲染次数不随 chunk 增长
    expect(views.value).toBe(viewsBefore);
    expect(bodyRenders).toBe(baseline);
    // 触发器：每事件恰好一次重渲染（单次 patchUsage 写入 → 单次专线失效），
    // 不随同一事件多次抖动
    expect(triggerRenders).toBe(triggerBaseline + 20);
    // 用量专线自己的消费面照常工作：触发器小环弧长更新到最新
    //（20000 / 200000 → 10% 弧长）；数字读数已移除，气泡是唯一数字出口
    expect(page.queryByTestId("session-context")).toBeNull();
    const circumference = 2 * Math.PI * 4.5;
    expect(page.queryByTestId("session-context-ring-arc")!.getAttribute("stroke-dasharray")).toBe(
      `${0.1 * circumference} ${circumference}`,
    );
    expect(usageFor(SESSION)!.contextUsage?.percent).toBe(10);
  });

  // --- 斜杠补全的键盘语义（CM6 原生 autocomplete）-------------------------------

  test("补全激活时 Enter/Tab 是插入（accept）：/mo → /model 进 doc；再 Enter 执行", async () => {
    const { page } = await mount();
    type(page, "/mo");
    await settle();
    expect(completionStatus(viewOf(page).state)).toBe("active");
    pressKey(page, "Enter");
    // accept = 插入命令文本 + 尾随空格（补全即进参数位），补全收起
    expect(draftOf(page)).toBe("/model ");
    expect(completionStatus(viewOf(page).state)).not.toBe("active");
    await settle(50);
    // 再 Enter：runSlash(/model) 开模型菜单、清草稿
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
    expect(draftOf(page)).toBe("");
    // Tab 同 accept
    type(page, "/mo");
    await settle();
    pressKey(page, "Tab");
    expect(draftOf(page)).toBe("/model ");
  });

  test("Esc 收起后 Enter 恢复原样发送：/mo 不选中，原样进 prompt", async () => {
    const { bridge, page } = await mount();
    type(page, "/mo");
    await settle();
    expect(tooltipOf(page)).not.toBeNull();
    pressKey(page, "Escape");
    // 收起（completionKeymap 原生 closeCompletion）：候选没了，草稿保留
    expect(tooltipOf(page)).toBeNull();
    expect(draftOf(page)).toBe("/mo");
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("/mo");
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("false");
  });

  test("键盘导航：listbox/option/selected 语义，↑↓ 循环移动游标（CM 原生环绕，同旧菜单），Enter 选中项 accept", async () => {
    const { page } = await mount();
    type(page, "/");
    await settle();
    const view = viewOf(page);
    const host = page.queryByTestId("session-editor-host")!;
    const listbox = host.querySelector(".cm-tooltip-autocomplete ul[role=listbox]")!;
    expect(listbox).not.toBeNull();
    const options = listbox.querySelectorAll("li[role=option]");
    expect(options.length).toBe(slashCommands(SESSION).length);
    expect(selectedCompletionIndex(view.state)).toBe(0);
    expect(options[0]!.getAttribute("aria-selected")).toBe("true");
    expect(options[1]!.getAttribute("aria-selected")).not.toBe("true");
    // ↓×2：游标到第 3 项（空 term 的字母序：compact/model/quit…）
    pressKey(page, "ArrowDown");
    pressKey(page, "ArrowDown");
    expect(selectedCompletionIndex(view.state)).toBe(2);
    expect(options[2]!.getAttribute("aria-selected")).toBe("true");
    // ↑ 从 0 环绕到末位（CM 6.20 的 moveCompletionSelection 原生环绕，同旧菜单）
    pressKey(page, "ArrowUp");
    pressKey(page, "ArrowUp");
    pressKey(page, "ArrowUp");
    expect(selectedCompletionIndex(view.state)).toBe(options.length - 1);
    expect(options[options.length - 1]!.getAttribute("aria-selected")).toBe("true");
    // Enter 选中项 accept：插到 doc（不直接执行），带尾随空格
    const picked = selectedCompletion(view.state)!.label;
    pressKey(page, "Enter");
    expect(draftOf(page)).toBe(`${picked} `);
  });

  test("候选随输入收敛（CM 词界加权的模糊匹配）；无关的 views patch 不扰动游标", async () => {
    const { bridge, page } = await mount();
    type(page, "/");
    await settle();
    const view = viewOf(page);
    pressKey(page, "ArrowDown");
    pressKey(page, "ArrowDown");
    expect(selectedCompletionIndex(view.state)).toBe(2);
    // 名单没变的无关事件（一条 status 行会换 views 的身份）：游标不动
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-n1", method: "setStatus", statusKey: "x", statusText: "忙" }));
    expect(selectedCompletionIndex(view.state)).toBe(2);
    // 名单真变：CM 的 FuzzyMatcher 按词界加权（比旧手搓子序列严格）——"/t" 只剩
    // /thinking（t 紧跟词界），原选中项被滤掉后游标落新名单首位
    type(page, "t");
    await settle(50);
    const labels = currentCompletions(view.state).map((option) => option.label);
    expect(labels.length).toBeLessThan(slashCommands(SESSION).length);
    expect(labels[0]).toBe("/thinking");
    expect(selectedCompletion(view.state)!.label).toBe("/thinking");
  });

  // --- 斜杠参数补全与带参执行（连续 suggest 语义）-------------------------------

  test("/model 参数补全：候选是 provider/id 全名（跨 provider 模糊）；accept 只替换参数 token；再 Enter 直调 set_model", async () => {
    const { bridge, page } = await mount();
    respond(bridge, "get_available_models", GLM_MODELS_DATA);
    await act(async () => {
      await tick();
    });
    type(page, "/model glm");
    await settle();
    const view = viewOf(page);
    const labels = currentCompletions(view.state).map((option) => option.label);
    expect(labels).toContain("opencode/glm-5.3");
    expect(labels).toContain("opencode/glm-5.3-flash");
    expect(labels).toContain("bigmodel/glm-5.3");
    // 分区词条（模型）
    const section = page.queryByTestId("session-editor-host")!.querySelector("completion-section");
    expect(section?.textContent).toBe("模型");
    // accept：插全名，命令名原样（只替换参数 token）
    const picked = selectedCompletion(view.state)!.label;
    pressKey(page, "Enter");
    expect(draftOf(page)).toBe(`/model ${picked}`);
    expect(completionStatus(view.state)).not.toBe("active");
    await settle(50);
    // 再 Enter：提交道 → runSlash → provider/id 拆参直调 set_model
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    const set = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_model");
    expect(set.length).toBe(1);
    const [provider, modelId] = picked.split("/");
    expect(set[0]).toMatchObject({ provider, modelId });
    expect(draftOf(page)).toBe("");
  });

  test("/thinking 参数补全：档位梯候选（configOptions 优先）；accept 后提交走 set_thinking_level", async () => {
    const { bridge, page } = await mountWithMenus();
    type(page, "/thinking lo");
    await settle();
    const view = viewOf(page);
    // mountWithMenus 的梯是 ["off","low","medium","high"]：fuzzy "lo" 只剩 low
    expect(currentCompletions(view.state).map((option) => option.label)).toEqual(["low"]);
    const section = page.queryByTestId("session-editor-host")!.querySelector("completion-section");
    expect(section?.textContent).toBe("思考档位");
    pressKey(page, "Enter");
    expect(draftOf(page)).toBe("/thinking low");
    await settle(50);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    const sets = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "set_thinking_level");
    expect(sets.length).toBe(1);
    expect(sets[0].level).toBe("low");
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
  });

  test("/thinking 非法档位：用法注记进转录（带当前梯），不上 RPC 不进 prompt", async () => {
    const { bridge, page } = await mountWithMenus();
    type(page, "/thinking ultra");
    await settle();
    // 梯里没有 ultra：Esc 收起（残缺参数恢复提交道），Enter 走 runSlash 校验
    pressKey(page, "Escape");
    await settle(60);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "set_thinking_level" || m.type === "prompt")).toBe(false);
    const notes = viewFor(SESSION)!.transcript.entries.filter((entry) => entry.kind === "note");
    expect(notes.some((entry) => entry.text.includes("/thinking") && entry.text.includes("off / low / medium / high"))).toBe(true);
  });

  test("/model 参数不是 provider/id 全名：用法注记，不上 set_model 不进 prompt", async () => {
    const { bridge, page } = await mount();
    type(page, "/model glm-5.3");
    await settle();
    pressKey(page, "Escape");
    await settle(60);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "set_model" || m.type === "prompt")).toBe(false);
    const notes = viewFor(SESSION)!.transcript.entries.filter((entry) => entry.kind === "note");
    expect(notes.some((entry) => entry.text.includes("/model"))).toBe(true);
    expect(draftOf(page)).toBe("");
  });

  // --- /compact 自定义指令（issue_10，Pi TUI parity）------------------------------

  test("/compact 带自定义指令：RPC 带 customInstructions，不进 prompt", async () => {
    const { bridge, page } = await mount();
    type(page, "/compact 重点保留接口约定");
    await settle();
    pressKey(page, "Escape");
    await settle(60);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    const compacts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "compact");
    expect(compacts.length).toBe(1);
    expect(compacts[0].customInstructions).toBe("重点保留接口约定");
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
    expect(draftOf(page)).toBe("");
  });

  test("裸 /compact：RPC 不带 customInstructions 键（现状不变）", async () => {
    const { bridge, page } = await mount();
    type(page, "/compact");
    await settle();
    pressKey(page, "Escape");
    await settle(60);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    const compacts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "compact");
    expect(compacts.length).toBe(1);
    expect("customInstructions" in compacts[0]).toBe(false);
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
    expect(draftOf(page)).toBe("");
  });

  test("/compactx 不是 compact 命令：原样进 prompt（命令名边界纪律）", async () => {
    const { bridge, page } = await mount();
    type(page, "/compactx");
    await settle();
    pressKey(page, "Escape");
    await settle(60);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "compact")).toBe(false);
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("/compactx");
  });

  // --- IME 组合（CM6 原生门控：组合期 Enter 吞掉、组合串即时过滤）-----------------

  test("空参数位不出候选：/model␣ + Enter 落回提交道开菜单（不静默换模型）", async () => {
    const { bridge, page } = await mount();
    respond(bridge, "get_available_models", GLM_MODELS_DATA);
    await act(async () => {
      await tick();
    });
    type(page, "/model ");
    await settle();
    const view = viewOf(page);
    expect(currentCompletions(view.state)).toHaveLength(0);
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("true");
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "set_model")).toBe(false);
  });

  test("IME 组合期间候选冻结（CM 原生 disabled）且 Enter 不提交不选中；end 后恢复提交道", async () => {
    const { bridge, page } = await mount();
    type(page, "/mo");
    await settle();
    expect(optionRow(page, "/model")).not.toBeNull();
    const input = inputOf(page);
    // 组合开始：后续打字是拼音过渡串
    act(() => fireEvent.compositionStart(input, { data: "型" }));
    type(page, "型");
    await settle(60);
    // 组合串 /mo型 无匹配 → CM 原生把弹层冻结禁用（stale 名单保留、不可交互），
    // 与旧手搓菜单的「组合期冻结候选」同一语义
    const tooltip = tooltipOf(page)!;
    expect(tooltip.className).toContain("cm-tooltip-autocomplete-disabled");
    expect(optionRow(page, "/model")).not.toBeNull();
    // 组合中的 Enter 是选字：不 accept（弹层 disabled）、不提交、不换行、草稿原样
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    expect(bridge.sent.map((line) => JSON.parse(line)).some((m) => m.type === "prompt")).toBe(false);
    expect(page.queryByTestId("model-picker")!.getAttribute("aria-expanded")).toBe("false");
    expect(draftOf(page)).toBe("/mo型");
    // 组合结束：CM 会在 end 后约 20ms 做一次补全重查询（pending 窗口），等它
    // 收敛再按 Enter——残缺命令原样进 prompt
    act(() => fireEvent.compositionEnd(input, { data: "型" }));
    await settle();
    pressKey(page, "Enter");
    await act(async () => {
      await tick();
    });
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toBe("/mo型");
  });
});

describe("扩展旁路界面请求与斜杠 locale", () => {
  test("set_editor_text 是命令：到达即预填并聚焦，取走即清；同一值重复到达会再次预填；空串清空", async () => {
    const { bridge, page } = await mount();
    const settle0 = async () => {
      await act(async () => {
        await tick();
      });
    };
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-1", method: "set_editor_text", text: "预填的文本" }));
    await settle0();
    expect(draftOf(page)).toBe("预填的文本");
    // 预填后聚焦输入框（CM contentDOM）
    expect(document.activeElement).toBe(inputOf(page));
    // 取走即清：store 里不留历史值（组件重挂不会再把这段贴回来）
    expect(viewFor(SESSION)?.editorText).toBeUndefined();
    // 用户随后编辑；同一值再次到达仍会应用——命令语义是「此刻替换编辑框内容」
    replace(page, "预填的文本，我又补了一句");
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-2", method: "set_editor_text", text: "预填的文本" }));
    await settle0();
    expect(draftOf(page)).toBe("预填的文本");
    // 换一个值同样是预填：覆盖
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-3", method: "set_editor_text", text: "新的预填" }));
    await settle0();
    expect(draftOf(page)).toBe("新的预填");
    // 空串是合法命令：清空编辑框
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-edit-4", method: "set_editor_text", text: "" }));
    await settle0();
    expect(draftOf(page)).toBe("");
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
    const input = inputOf(page);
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
    expect(slashCommands().find((command) => command.name === "model")!.description).toBe("Open the model menu and switch");
    expect(slashCommands().find((command) => command.name === "thinking")!.description).toBe("Cycle the thinking level");
    expect(slashCommands().find((command) => command.name === "compact")!.description).toBe("Compact this session's context (optional instructions)");
    expect(slashCommands().find((command) => command.name === "quit")!.description).toBe("Close this tab (session kept)");
    setLocale("zh-CN");
    expect(slashCommands().find((command) => command.name === "model")!.description).toBe("打开模型菜单并切换");
    expect(slashCommands().find((command) => command.name === "compact")!.description).toBe("压缩当前会话的上下文（可附自定义指令）");
    expect(slashCommands().find((command) => command.name === "quit")!.description).toBe("关闭本页签（会话保留）");
    setLocale("zh-CN");
  });

  test("补全候选的描述跟随 locale（重查询时现取）", async () => {
    setLocale("en");
    const { page } = await mount();
    type(page, "/mo");
    await settle();
    expect(optionRow(page, "/model")!.textContent).toContain("Open the model menu and switch");
    // 收起后换 locale，重查询（下一键激活）拿新语言的描述
    pressKey(page, "Escape");
    act(() => setLocale("zh-CN"));
    type(page, "d");
    await settle();
    expect(optionRow(page, "/model")!.textContent).toContain("打开模型菜单并切换");
    setLocale("zh-CN");
  });
});

describe("扩展对话框", () => {
  test("select 对话框：选项来自请求，选中的字符串应答送回", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-0", method: "select", title: "选一个", options: ["甲", "乙"] }));
    expect(page.queryByTestId("session-elicitation")).not.toBeNull();
    // composer 的等待行
    expect(page.queryByTestId("session-waiting")).not.toBeNull();
    act(() => fireEvent.click(page.queryByTestId("elicit-option-乙")!));
    act(() => fireEvent.click(page.queryByTestId("elicit-accept")!));
    const responses = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "extension_ui_response");
    expect(responses.length).toBe(1);
    expect(responses[0]).toMatchObject({ id: "ui-0", value: "乙" });
    expect(page.queryByTestId("session-elicitation")).toBeNull();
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

describe("quotes-only 发送门", () => {
  function seedQuote(comment?: string): void {
    appendSelectionComment(SESSION, { messageId: "m1", text: "被选原文", ...(comment ? { comment } : {}) });
  }

  test("仅批注无草稿：发送钮可用；prompt 带尾块，作用域退休、门回落", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("session-send")!.getAttribute("aria-disabled")).toBe("true");
    act(() => seedQuote("这里要改"));
    expect(page.queryByTestId("session-send")!.getAttribute("aria-disabled")).toBeNull();
    act(() => fireEvent.click(page.queryByTestId("session-send")!));
    const prompts = bridge.sent.map((line) => JSON.parse(line)).filter((m) => m.type === "prompt");
    expect(prompts.length).toBe(1);
    expect(prompts[0].message).toContain("# userselect:");
    expect(prompts[0].message).toContain("被选原文");
    // 批注取走即清：作用域空；发送后乐观置 streaming，发送位变停止位
    expect(selectionCommentsFor(SESSION)).toHaveLength(0);
    expect(page.queryByTestId("session-send")).toBeNull();
    expect(page.queryByTestId("session-stop")).not.toBeNull();
    // 落定后回到空闲：门回落禁用（无草稿、无附件、无批注）
    act(() => event(bridge, { type: "agent_settled" }));
    expect(page.queryByTestId("session-send")!.getAttribute("aria-disabled")).toBe("true");
  });

  test("流式中 quotes-only：Enter 排队（不发 RPC），⌘Enter 引导、⇧⌘Enter 打断都带尾块", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "agent_start" }));
    act(() => seedQuote());
    pressKey(page, "Enter");
    const sent = () => bridge.sent.map((line) => JSON.parse(line));
    expect(sent().filter((m) => m.type === "prompt" || m.type === "follow_up")).toHaveLength(0);
    expect(stagingFor(SESSION).entries[0]).toMatchObject({ text: "", steer: false });
    expect(stagingFor(SESSION).entries[0].quotes).toHaveLength(1);

    act(() => seedQuote());
    pressKey(page, "Enter", { ctrlKey: true });
    const steers = sent().filter((m) => m.type === "steer");
    expect(steers.length).toBe(1);
    expect(steers[0].message).toContain("# userselect:");
    expect(stagingFor(SESSION).entries[1]).toMatchObject({ text: "", steer: true });

    act(() => seedQuote());
    pressKey(page, "Enter", { ctrlKey: true, shiftKey: true });
    const interrupts = sent().filter((m) => m.type === "_zu/interrupt");
    expect(interrupts.length).toBe(1);
    expect(interrupts[0].message).toContain("# userselect:");
  });
});

/** 待答等待条（issue_14）：计数与「去回答」跳转。ask 公告/收据走真实线上行 */
describe("待答等待条（issue_14）", () => {
  function askAnnounce(toolCallId: string): Record<string, unknown> {
    return {
      type: "entry_appended",
      entry: {
        type: "custom", id: `ask-${toolCallId}`, parentId: null, timestamp: "2026-11-30T00:00:01.000Z",
        customType: "zu.ask",
        data: { toolCallId, args: { questions: [{ question: "?", header: "h", multiSelect: false, options: [{ label: "a", description: "d" }] }] } },
      },
    };
  }

  test("ask 待答：计数「待答 1」+ 跳转按钮；点击递增跳转意图并 flash 高亮 ask 卡", async () => {
    const { bridge, page } = await mount();
    expect(page.queryByTestId("session-waiting")).toBeNull();
    act(() => event(bridge, askAnnounce("tc-w1")));
    expect(page.queryByTestId("session-waiting")).not.toBeNull();
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 1");
    const jump = page.queryByTestId("session-waiting-jump")!;
    expect(jump).not.toBeNull();
    const before = askJumpSeq.value;
    act(() => fireEvent.click(jump));
    expect(askJumpSeq.value).toBe(before + 1);
    // flash 光环落在 ask 卡上（warn 描边环）
    const card = page.queryByTestId("ask-card")!;
    expect(card.getAttribute("style")).toContain("0 0 0 2px");
  });

  test("ask + elicitation 同时挂起：计数合并「待答 2」；收据退休后计数回落", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, askAnnounce("tc-w2")));
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-wait", method: "confirm", title: "确认？" }));
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 2");
    // elicitation 应答 → 只剩 ask
    act(() => fireEvent.click(page.queryByTestId("elicit-yes")!));
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 1");
    // ask 收据到达 → 等待条整体退场
    act(() => event(bridge, {
      type: "entry_appended",
      entry: {
        type: "custom", id: "ask-receipt-w2", parentId: null, timestamp: "2026-11-30T00:00:02.000Z",
        customType: "zu.ask.answer",
        data: { toolCallId: "tc-w2", response: { action: "cancel" } },
      },
    }));
    expect(page.queryByTestId("session-waiting")).toBeNull();
  });

  test("纯 elicitation 等待：计数在、跳转按钮不在（没有 ask 卡可跳）", async () => {
    const { bridge, page } = await mount();
    act(() => event(bridge, { type: "extension_ui_request", id: "ui-only", method: "select", title: "选一个", options: ["甲", "乙"] }));
    expect(page.queryByTestId("session-waiting-count")!.textContent).toBe("待答 1");
    expect(page.queryByTestId("session-waiting-jump")).toBeNull();
  });
});
