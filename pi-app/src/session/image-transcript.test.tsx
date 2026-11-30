/**
 * 转录里的图片渲染（Q40）：用户横幅按行里的 ImageContent 画缩略图，点击用
 * Dialog 原语放大。图片是本地 base64 data URI，不经 Markdown/DOMPurify。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";

const SESSION = "test-session";
const IMAGE = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

function respond(bridge: FakeSessionBridge, commandType: string, data: unknown): void {
  const line = bridge.sent.findLast((candidate) => JSON.parse(candidate).type === commandType);
  if (!line) throw new Error(`桥上没有发出过 ${commandType}`);
  const command = JSON.parse(line);
  bridge.pushLine(JSON.stringify({ id: command.id, type: "response", command: commandType, success: true, data }));
}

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

async function mountWithImages() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  const first = {
    type: "message",
    id: "entry_1",
    parentId: null,
    timestamp: "2026-11-27T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "看这张" }, IMAGE], timestamp: 101 },
  };
  const second = {
    type: "message",
    id: "entry_2",
    parentId: "entry_1",
    timestamp: "2026-11-27T00:00:01.000Z",
    message: { role: "user", content: [{ type: "text", text: "" }, { ...IMAGE, data: "R0lGODlh" }], timestamp: 102 },
  };
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [first, second], leafId: "entry_2" });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

beforeEach(() => resetStore());
afterEach(() => cleanup());

describe("用户横幅的图片", () => {
  test("快照里的图片渲染成 data URI 缩略图；纯图片行也成立", async () => {
    const { page } = await mountWithImages();
    const thumbs = page.queryAllByTestId(/^user-image-\d+$/);
    expect(thumbs).toHaveLength(2);
    expect(thumbs[0]!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(thumbs[1]!.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,R0lGODlh");
    // 不进 Markdown 管线：图片是行里的直接 <img>，没有 Markdown 的槽位
    expect(page.container.querySelector("[data-md-slot]")).toBeNull();
    expect(page.queryAllByTestId("user-message")[0]!.textContent).toContain("看这张");
  });

  test("点缩略图开对话框放大；关闭按钮收起", async () => {
    const { page } = await mountWithImages();
    expect(page.queryByTestId("image-lightbox")).toBeNull();
    act(() => fireEvent.click(page.queryAllByTestId("user-image-0")[0]!));
    const lightbox = page.queryByTestId("image-lightbox")!;
    expect(lightbox).not.toBeNull();
    expect(lightbox.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    act(() => fireEvent.click(page.queryByTestId("image-lightbox-close")!));
    expect(page.queryByTestId("image-lightbox")).toBeNull();
  });
});
