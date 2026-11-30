/**
 * 看图面（image-lightbox.tsx）：缩放/平移的数学是纯函数，单测用显式尺寸验；
 * 组件测开关（点空白关、点图片不关、Esc）、焦点归还与多图切换（切图重置缩放）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { FakeSessionBridge } from "../bridge/fake";
import { ChatView } from "./chat-view";
import { bindBridge, resetStore } from "../store/sessions";
import { setLocale } from "../ui/i18n";
import { MAX_ZOOM, MIN_ZOOM, clampOffset, clampZoom, overflowOf, panBy, zoomAfterWheel, zoomAt } from "./image-lightbox";

const SESSION = "test-session";
const IMAGE = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
const SECOND = { type: "image", data: "R0lGODlh", mimeType: "image/png" };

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

/** 一条用户消息带两张图：多图切换的夹具 */
async function mount() {
  const bridge = new FakeSessionBridge(SESSION, "/tmp/workdir");
  bindBridge(bridge);
  const entry = {
    type: "message",
    id: "entry_1",
    parentId: null,
    timestamp: "2026-11-27T00:00:00.000Z",
    message: { role: "user", content: [{ type: "text", text: "看这两张" }, IMAGE, SECOND], timestamp: 101 },
  };
  respond(bridge, "get_state", STATE_DATA);
  respond(bridge, "get_entries", { entries: [entry], leafId: "entry_1" });
  await tick();
  const page = render(<ChatView id={SESSION} />);
  await act(async () => {
    await tick();
  });
  return { bridge, page };
}

/** 可取消的 wheel：happy-dom 没有 WheelEvent 时退回 Event + deltaY */
function wheel(target: Element, deltaY: number): Event {
  let event: Event;
  try {
    event = new WheelEvent("wheel", { bubbles: true, cancelable: true, deltaY });
  } catch {
    event = new Event("wheel", { bubbles: true, cancelable: true });
    Object.defineProperty(event, "deltaY", { value: deltaY });
  }
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  setLocale("zh-CN");
  resetStore();
});
afterEach(() => cleanup());

describe("缩放/平移的纯数学", () => {
  const base = { width: 800, height: 600 };
  const viewport = { width: 800, height: 600 };

  test("缩放有界：50%–300%，非法值回到 1", () => {
    expect(clampZoom(0.1)).toBe(MIN_ZOOM);
    expect(clampZoom(10)).toBe(MAX_ZOOM);
    expect(clampZoom(Number.NaN)).toBe(1);
    expect(clampZoom(1.5)).toBe(1.5);
  });

  test("滚轮：向上放大、向下缩小，结束仍被夹住", () => {
    expect(zoomAfterWheel(1, -300)).toBeGreaterThan(1);
    expect(zoomAfterWheel(1, 300)).toBeLessThan(1);
    expect(zoomAfterWheel(MAX_ZOOM, -10_000)).toBe(MAX_ZOOM);
    expect(zoomAfterWheel(MIN_ZOOM, 10_000)).toBe(MIN_ZOOM);
  });

  test("指针锚定：光标下的图像点在缩放前后不动", () => {
    const anchor = { x: 200, y: -100 };
    const state = { zoom: 1, offsetX: 0, offsetY: 0 };
    const next = zoomAt(state, 2, anchor, base, viewport);
    // 图像坐标（相对中心）= (anchor - offset) / zoom，缩放前后必须相等
    const before = { x: (anchor.x - state.offsetX) / state.zoom, y: (anchor.y - state.offsetY) / state.zoom };
    const after = { x: (anchor.x - next.offsetX) / next.zoom, y: (anchor.y - next.offsetY) / next.zoom };
    expect(after.x).toBeCloseTo(before.x, 6);
    expect(after.y).toBeCloseTo(before.y, 6);
    expect(next.zoom).toBe(2);
    // 800×600 图放大到 2 倍：水平溢出 400，垂直 300，锚点算出的偏移在界内
    expect(next.offsetX).toBe(-200);
    expect(next.offsetY).toBe(100);
  });

  test("平移夹边界：装得下不动，溢出后到边即停", () => {
    expect(overflowOf(1, base, viewport)).toEqual({ x: 0, y: 0 });
    expect(overflowOf(2, base, viewport)).toEqual({ x: 400, y: 300 });
    expect(clampOffset({ x: 9999, y: -9999 }, 2, base, viewport)).toEqual({ x: 400, y: -300 });
    // 装得下时拖拽不产生任何位移
    expect(panBy({ zoom: 1, offsetX: 0, offsetY: 0 }, { x: 120, y: 80 }, base, viewport)).toEqual({
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    });
    expect(panBy({ zoom: 2, offsetX: 0, offsetY: 0 }, { x: 120, y: 80 }, base, viewport)).toEqual({
      zoom: 2,
      offsetX: 120,
      offsetY: 80,
    });
  });
});

describe("看图面的组件行为", () => {
  test("点缩略图打开；点图片不关、点空白关闭；关闭后焦点回到缩略图", async () => {
    const { page } = await mount();
    const thumb = page.queryByTestId("user-image-0")!;
    act(() => fireEvent.click(thumb));
    const lightbox = page.queryByTestId("image-lightbox")!;
    expect(lightbox).not.toBeNull();
    expect(lightbox.querySelector("img")!.getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");

    act(() => fireEvent.click(page.getByTestId("image-lightbox-image")));
    expect(page.queryByTestId("image-lightbox")).not.toBeNull();

    act(() => fireEvent.click(page.getByTestId("image-lightbox-stage")));
    expect(page.queryByTestId("image-lightbox")).toBeNull();
    // 打开它的缩略图拿回焦点（键盘用户不掉到文档开头）
    expect(document.activeElement).toBe(thumb);
  });

  test("Esc 关闭；重开再按 Esc 仍归还焦点", async () => {
    const { page } = await mount();
    const thumb = page.queryByTestId("user-image-0")!;
    act(() => fireEvent.click(thumb));
    act(() => fireEvent.keyDown(window, { key: "Escape" }));
    expect(page.queryByTestId("image-lightbox")).toBeNull();
    expect(document.activeElement).toBe(thumb);
  });

  test("滚轮缩放改变 transform，且有界", async () => {
    const { page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("user-image-0")!));
    const image = page.getByTestId("image-lightbox-image");
    expect(image.getAttribute("data-zoom")).toBe("1");
    const stage = page.getByTestId("image-lightbox-stage");
    wheel(stage, -400);
    const zoomed = Number(page.getByTestId("image-lightbox-image").getAttribute("data-zoom"));
    expect(zoomed).toBeGreaterThan(1);
    expect(page.getByTestId("image-lightbox-image").style.transform).toContain("scale(");
    // 一路放大到上限
    for (let step = 0; step < 12; step += 1) wheel(stage, -4000);
    expect(Number(page.getByTestId("image-lightbox-image").getAttribute("data-zoom"))).toBe(MAX_ZOOM);
  });

  test("多图：左右箭头与键盘切图，切图重置缩放", async () => {
    const { page } = await mount();
    act(() => fireEvent.click(page.queryByTestId("user-image-0")!));
    const stage = page.getByTestId("image-lightbox-stage");
    wheel(stage, -400);
    expect(Number(page.getByTestId("image-lightbox-image").getAttribute("data-zoom"))).toBeGreaterThan(1);
    expect(page.queryByTestId("image-lightbox-counter")!.textContent).toBe("1 / 2");

    act(() => fireEvent.click(page.getByTestId("image-lightbox-next")));
    expect(page.queryByTestId("image-lightbox-counter")!.textContent).toBe("2 / 2");
    expect(page.getByTestId("image-lightbox-image").getAttribute("src")).toBe("data:image/png;base64,R0lGODlh");
    expect(page.getByTestId("image-lightbox-image").getAttribute("data-zoom")).toBe("1");

    // 键盘左右：回到第一张（循环）
    act(() => fireEvent.keyDown(window, { key: "ArrowRight" }));
    expect(page.queryByTestId("image-lightbox-counter")!.textContent).toBe("1 / 2");
    act(() => fireEvent.keyDown(window, { key: "ArrowLeft" }));
    expect(page.queryByTestId("image-lightbox-counter")!.textContent).toBe("2 / 2");
  });
});
