/**
 * store/composer 规格测试（docs/composer-dock.md §5 四条规格的可测部分）：
 * 双向同步协议（doc→store / store→doc）、取走清空、独立信号根（键入不驱动
 * 对话树）、撤销一致性、入列与开合解耦（W6 staging：暂存不再折叠）、unbind
 * 的取舍。IME composing 门与同帧收敛走查代码 + 目视（happy-dom 无真实组合输入）。
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { EditorView } from "@steer/editor/view";
import { undo } from "@steer/editor/commands";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatComposer } from "../session/composer/composer";
import { useReactive } from "../ui/reactive";
import {
  appendComposerDraft,
  composerFor,
  resetComposers,
  setPlanAddDraft,
  setComposerPendingSubmit,
  setOpenSection,
  takeComposerPayload,
} from "./composer";
import {
  bindBridge,
  clearStaging,
  interruptMessage,
  queueMessage,
  resetStore,
  steerMessage,
  unbind,
  views,
} from "./sessions";

const SESSION = "composer-store";
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const STATE_DATA = {
  model: {
    id: "claude-x", name: "Claude X", api: "anthropic-messages", provider: "anthropic",
    baseUrl: "https://example.invalid", input: ["text", "image"], cost: {}, contextWindow: 200000, maxTokens: 8192, reasoning: true,
  },
  thinkingLevel: "medium", isStreaming: false, isCompacting: false, steeringMode: "all", followUpMode: "all",
  sessionId: SESSION, autoCompactionEnabled: true, messageCount: 0, pendingMessageCount: 0,
};

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

async function mountComposer() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await act(async () => { await tick(); });
  const page = render(<ChatComposer sessionId={SESSION} />);
  await act(async () => { await tick(); });
  return { bridge, page };
}

function viewOf(page: ReturnType<typeof render>): EditorView {
  const host = page.queryByTestId("session-editor-host");
  const view = host ? EditorView.findFromDOM(host.firstElementChild as HTMLElement) : null;
  if (!view) throw new Error("找不到 CM6 EditorView");
  return view;
}

function draftOf(page: ReturnType<typeof render>): string {
  const input = page.queryByTestId("session-input")!;
  const clone = input.cloneNode(true) as HTMLElement;
  clone.querySelectorAll(".cm-placeholder").forEach((node) => node.remove());
  return Array.from(clone.querySelectorAll(".cm-line"), (line) => line.textContent ?? "").join("\n");
}

beforeEach(() => { resetStore(); resetComposers(); });
afterEach(() => cleanup());

describe("同步协议：store 为真源，CM6 为 view", () => {
  test("doc→store：键入投影进 store（同值不写回）", async () => {
    const { page } = await mountComposer();
    const view = viewOf(page);
    act(() => view.dispatch({ ...view.state.replaceSelection("你好"), userEvent: "input.type" }));
    expect(composerFor(SESSION).draft).toBe("你好");
  });

  test("store→doc：编辑移回追加落进编辑器（有草稿时空两行接在后）", async () => {
    const { page } = await mountComposer();
    const view = viewOf(page);
    act(() => view.dispatch({ ...view.state.replaceSelection("原草稿"), userEvent: "input.type" }));
    act(() => appendComposerDraft(SESSION, "移回的文本", []));
    await act(async () => { await tick(); });
    expect(draftOf(page)).toBe("原草稿\n\n移回的文本");
    expect(composerFor(SESSION).draft).toBe("原草稿\n\n移回的文本");
  });

  test("取走：store 与编辑器同清；就绪附件进 images", async () => {
    const { page } = await mountComposer();
    act(() => appendComposerDraft(SESSION, "要发的", [{ type: "image", data: "QUJD", mimeType: "image/png" }]));
    await act(async () => { await tick(); });
    const payload = takeComposerPayload(SESSION);
    expect(payload.text).toBe("要发的");
    expect(payload.images).toEqual([{ type: "image", data: "QUJD", mimeType: "image/png" }]);
    expect(composerFor(SESSION).draft).toBe("");
    expect(composerFor(SESSION).attachments).toHaveLength(0);
    await act(async () => { await tick(); });
    expect(draftOf(page)).toBe("");
  });

  test("撤销一致性（规格 4）：程序化写入进历史，⌘Z 后 store 跟随 doc 不发散", async () => {
    const { page } = await mountComposer();
    const view = viewOf(page);
    act(() => view.dispatch({ ...view.state.replaceSelection("原草稿"), userEvent: "input.type" }));
    act(() => appendComposerDraft(SESSION, "追加", []));
    await act(async () => { await tick(); });
    expect(composerFor(SESSION).draft).toBe("原草稿\n\n追加");
    // 撤销深度由 CM6 历史分组决定（同 tick 的写入可能合并为一组）；
    // 规格不变量是「store 与 doc 一致」，不是特定深度
    act(() => undo(view));
    expect(composerFor(SESSION).draft).toBe(view.state.doc.toString());
    expect(composerFor(SESSION).draft).not.toBe("原草稿\n\n追加");
  });

  test("独立信号根（规格 1）：草稿写入不动 views 身份，不驱动订阅 views 的组件", async () => {
    let probeRenders = 0;
    function ViewsProbe() {
      useReactive();
      void views.value;
      probeRenders += 1;
      return null;
    }
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", STATE_DATA);
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    const page = render(<><ViewsProbe /><ChatComposer sessionId={SESSION} /></>);
    await act(async () => { await tick(); });
    const baseline = probeRenders;
    const viewsBefore = views.value;
    const view = viewOf(page);
    for (let i = 0; i < 10; i++) {
      act(() => view.dispatch({ ...view.state.replaceSelection("字"), userEvent: "input.type" }));
    }
    expect(views.value).toBe(viewsBefore);
    expect(probeRenders).toBe(baseline);
  });
});

describe("入列与开合解耦（W6 staging：暂存逐行堆放、不再折叠）", () => {
  async function bindStreaming() {
    const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
    bindBridge(bridge);
    respond(bridge, "get_state", { ...STATE_DATA, isStreaming: true });
    respond(bridge, "get_entries", { entries: [], leafId: null });
    await act(async () => { await tick(); });
    act(() => bridge.pushLine(JSON.stringify({ type: "agent_start" })));
    return bridge;
  }

  test("queue/steer 入列不动任何开合位：没开的节保持没开，开着的计划节保持开", async () => {
    await bindStreaming();
    act(() => queueMessage("排一条"));
    expect(composerFor(SESSION).openSection).toBeNull();
    act(() => steerMessage("引导一条"));
    expect(composerFor(SESSION).openSection).toBeNull();
    setOpenSection(SESSION, "plan");
    act(() => queueMessage("再排一条"));
    expect(composerFor(SESSION).openSection).toBe("plan");
    act(() => steerMessage("再引导一条"));
    expect(composerFor(SESSION).openSection).toBe("plan");
  });

  test("interrupt 不经暂存：不动开合位", async () => {
    await bindStreaming();
    setOpenSection(SESSION, "plan");
    act(() => interruptMessage("打断"));
    expect(composerFor(SESSION).openSection).toBe("plan");
  });

  test("队列增删不清开合位：计划节的开合不受暂存牵连", async () => {
    await bindStreaming();
    setOpenSection(SESSION, "plan");
    act(() => queueMessage("甲"));
    act(() => clearStaging());
    expect(composerFor(SESSION).openSection).toBe("plan");
    act(() => queueMessage("乙"));
    expect(composerFor(SESSION).openSection).toBe("plan");
  });

  test("unbind 取舍：纯 UI 态（开合/排队发送）随桥撤下，草稿/附件/节草稿保留", async () => {
    await bindStreaming();
    setOpenSection(SESSION, "plan");
    act(() => queueMessage("排一条"));
    appendComposerDraft(SESSION, "未完成的输入", []);
    setPlanAddDraft(SESSION, "main", "半句计划");
    setComposerPendingSubmit(SESSION, { mod: true, shift: false, alt: false });
    expect(composerFor(SESSION).openSection).toBe("plan");
    unbind();
    const after = composerFor(SESSION);
    expect(after.openSection).toBeNull();
    expect(after.pendingSubmit).toBeNull();
    expect(after.draft).toBe("未完成的输入");
    expect(after.planAddDrafts.main).toBe("半句计划");
  });
});
