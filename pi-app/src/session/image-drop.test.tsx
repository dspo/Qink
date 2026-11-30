/**
 * pane 级 drop 面（Q40 打磨）：文件拖到对话面任何位置——转录区、空态或
 * composer——都进同一条附件管线。drop 的唯一注册点是 chat-view 的根，composer
 * 只管粘贴；非图片文件也被 preventDefault，不让浏览器拿它导航。拖出窗口的
 * 三路兜底（文档 dragleave、窗口失焦、dragend）清掉悬停提示。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";
import { setLocale } from "../ui/i18n";

const SESSION = "test-session";

const STATE_DATA = {
  model: {
    id: "claude-x",
    name: "Claude X",
    api: "anthropic-messages",
    provider: "anthropic",
    baseUrl: "https://example.invalid",
    input: ["text", "image"],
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

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

function transfer(files: File[]): DataTransfer {
  return { files, types: ["Files"], dropEffect: "none" } as unknown as DataTransfer;
}

/** 合成拖拽事件：happy-dom 没有 DragEvent 构造器，dataTransfer/relatedTarget 手工挂 */
function drag(target: Element | Document, type: string, data: DataTransfer, relatedTarget: Node | null = null): Event {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "dataTransfer", { value: data });
  Object.defineProperty(event, "relatedTarget", { value: relatedTarget });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

function imageFile(): File {
  return new File([new Uint8Array([1])], "drop.png", { type: "image/png" });
}

async function mount() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [], leafId: null });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

const originalBitmap = (globalThis as unknown as Record<string, unknown>).createImageBitmap;

beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
  // 空会话里 drop 的真实管线不需要真解码：10×10 的假位图走小图直通
  (globalThis as unknown as Record<string, unknown>).createImageBitmap = async () => ({
    width: 10,
    height: 10,
    close() {},
  });
});

afterEach(() => {
  cleanup();
  (globalThis as unknown as Record<string, unknown>).createImageBitmap = originalBitmap;
});

describe("对话 pane 的 drop 面", () => {
  test("拖到转录区：复制光标、悬停提示、松手进附件条", async () => {
    const { page } = await mount();
    const transcript = page.getByTestId("transcript");
    const data = transfer([imageFile()]);
    const over = drag(transcript, "dragover", data);
    expect(over.defaultPrevented).toBe(true);
    expect(data.dropEffect).toBe("copy");
    expect(page.queryByTestId("session-image-drop")).not.toBeNull();

    const drop = drag(transcript, "drop", data);
    expect(drop.defaultPrevented).toBe(true);
    await act(async () => {
      await tick();
      await tick();
    });
    expect(page.queryByTestId("session-image-drop")).toBeNull();
    const chip = page.queryByTestId("session-attachment-image:1");
    expect(chip).not.toBeNull();
    expect(chip!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,AQ==");
  });

  test("非图片文件拖到 composer：不让浏览器导航，也不进附件条", async () => {
    const { page } = await mount();
    const data = transfer([new File(["hello"], "notes.txt", { type: "text/plain" })]);
    const drop = drag(page.getByTestId("composer"), "drop", data);
    expect(drop.defaultPrevented).toBe(true);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("session-attachments")).toBeNull();
  });

  test("拖出窗口：文档 dragleave、窗口失焦、dragend 都清掉悬停提示", async () => {
    const { page } = await mount();
    const transcript = page.getByTestId("transcript");
    drag(transcript, "dragover", transfer([imageFile()]));
    expect(page.queryByTestId("session-image-drop")).not.toBeNull();
    drag(document, "dragleave", transfer([]), null);
    expect(page.queryByTestId("session-image-drop")).toBeNull();

    drag(transcript, "dragover", transfer([imageFile()]));
    expect(page.queryByTestId("session-image-drop")).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    expect(page.queryByTestId("session-image-drop")).toBeNull();

    drag(transcript, "dragover", transfer([imageFile()]));
    expect(page.queryByTestId("session-image-drop")).not.toBeNull();
    act(() => {
      window.dispatchEvent(new Event("dragend"));
    });
    expect(page.queryByTestId("session-image-drop")).toBeNull();
  });
});
