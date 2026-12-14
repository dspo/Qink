/**
 * 看图面（image-viewer.tsx）：缩放/平移的数学是纯函数，单测用显式尺寸验；
 * 组件测就地展开（在消息里、页面没有对话框）、收起（✕ 与查看器里的 Esc）、
 * 焦点归还与多图切换（切图重置缩放）；键道只认查看器里的焦点。组件面直接渲染
 * UserBanner（缩略图的宿主）——v1 经 ChatView 装配的用例，这里用行组件本身做
 * 最小装配。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { RpcImageContent } from "@steer/pi-contracts";
import { setLocale } from "@/ui/i18n";
import type { UserEntry } from "@/store/transcript";
import { UserBanner } from "./user-bubble";
import { MAX_ZOOM, MIN_ZOOM, clampOffset, clampZoom, overflowOf, panBy, resetImageViewers, zoomAfterWheel, zoomAt } from "./image-viewer";

const IMAGE: RpcImageContent = { type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" };
const SECOND: RpcImageContent = { type: "image", data: "R0lGODlh", mimeType: "image/png" };

/** 一条带图的用户消息（多图切换的夹具；单图用例取第一张） */
function bannerElement(images: RpcImageContent[]) {
  const entry: UserEntry = {
    kind: "user",
    id: "user:viewer",
    text: "看这两张",
    images,
  };
  return <UserBanner entry={() => entry} />;
}

beforeEach(() => {
  setLocale("zh-CN");
  resetImageViewers();
});
afterEach(() => {
  // happy-dom 的焦点状态：带着焦点卸载整棵树后，之后的 focus() 会失灵——先把
  // 焦点从树上摘下来（真浏览器里移除聚焦的元素会自动落回 body）
  (document.activeElement as HTMLElement | null)?.blur?.();
  cleanup();
});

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
  async function openViewer(images: RpcImageContent[] = [IMAGE, SECOND]) {
    render(bannerElement(images));
    const thumb = screen.getByTestId("user-image-0");
    act(() => fireEvent.click(thumb));
    expect(await screen.findByTestId("image-viewer")).not.toBeNull();
    // 挂载后的聚焦在副作用里：等它落定
    await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId("image-viewer")));
    return { thumb };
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

  test("点缩略图就地展开：查看器开在那条消息里，页面没有对话框；滚轮被查看器吃掉", async () => {
    const { thumb } = await openViewer();
    expect(screen.getByTestId("image-viewer-image").getAttribute("src")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(screen.getByTestId("user-message")!.contains(screen.getByTestId("image-viewer"))).toBe(true);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    // 焦点落在查看器上：←/→ 与 Esc 只认它（composer 里的方向键不被截走）
    expect(document.activeElement).toBe(screen.getByTestId("image-viewer"));
    // 点图片不收起
    act(() => fireEvent.click(screen.getByTestId("image-viewer-image")));
    expect(screen.queryByTestId("image-viewer")).not.toBeNull();
    expect(thumb).not.toBeNull();
  });

  test("✕ 收起、查看器里的 Esc 收起；收起后焦点回到缩略图；别处的 Esc 不碰它", async () => {
    const { thumb } = await openViewer();
    act(() => fireEvent.keyDown(window, { key: "Escape" }));
    expect(screen.queryByTestId("image-viewer")).not.toBeNull();
    act(() => fireEvent.keyDown(screen.getByTestId("image-viewer"), { key: "Escape" }));
    await waitFor(() => expect(screen.queryByTestId("image-viewer")).toBeNull());
    // 打开它的缩略图拿回焦点（键盘用户不掉到文档开头）
    expect(document.activeElement).toBe(thumb);

    // 重开再关：焦点归还的记录不残留上一轮的元素
    act(() => fireEvent.click(screen.getByTestId("user-image-0")));
    expect(await screen.findByTestId("image-viewer")).not.toBeNull();
    act(() => fireEvent.click(screen.getByTestId("image-viewer-close")));
    await waitFor(() => expect(screen.queryByTestId("image-viewer")).toBeNull());
    expect(document.activeElement).toBe(thumb);
  });

  test("开合位按消息 id 记：行卸载重挂（虚拟化回收）查看器仍开着、停在同一张", async () => {
    const { unmount } = render(bannerElement([IMAGE, SECOND]));
    act(() => fireEvent.click(screen.getByTestId("user-image-0")));
    const next = await screen.findByTestId("image-viewer-next");
    act(() => fireEvent.click(next));
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("2 / 2");
    // 卸载前先把焦点从树上摘下来（见 afterEach 的说明）
    (document.activeElement as HTMLElement | null)?.blur?.();
    unmount();
    render(bannerElement([IMAGE, SECOND]));
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("2 / 2");
  });

  test("回收重挂不算打开：不抢别处的焦点（composer），Esc 不会误关；真收起时焦点还给正在看的那张图的缩略图", async () => {
    const { unmount } = render(bannerElement([IMAGE, SECOND]));
    act(() => fireEvent.click(screen.getByTestId("user-image-0")));
    const next = await screen.findByTestId("image-viewer-next");
    act(() => fireEvent.click(next));
    (document.activeElement as HTMLElement | null)?.blur?.();
    unmount();
    // 行挂回来时焦点在别处（composer 的替身）：查看器开着，但不该把它抢过去
    const input = document.createElement("input");
    document.body.append(input);
    try {
      input.focus();
      render(bannerElement([IMAGE, SECOND]));
      expect(screen.getByTestId("image-viewer-counter").textContent).toBe("2 / 2");
      expect(document.activeElement).toBe(input);
      act(() => fireEvent.keyDown(input, { key: "Escape" }));
      expect(screen.queryByTestId("image-viewer")).not.toBeNull();
      // 收起：还焦点给重挂后的新缩略图——打开它的旧元素早已脱离文档；按正在
      // 看的第 2 张找，不是最初点开的那一枚
      act(() => fireEvent.click(screen.getByTestId("image-viewer-close")));
      await waitFor(() => expect(screen.queryByTestId("image-viewer")).toBeNull());
      expect(document.activeElement).toBe(screen.getByTestId("user-image-1"));
    } finally {
      input.remove();
    }
  });

  test("滚轮缩放改变 transform，且有界", async () => {
    await openViewer();
    const image = screen.getByTestId("image-viewer-image");
    expect(image.getAttribute("data-zoom")).toBe("1");
    const stage = screen.getByTestId("image-viewer");
    wheel(stage, -400);
    const zoomed = Number(screen.getByTestId("image-viewer-image").getAttribute("data-zoom"));
    expect(zoomed).toBeGreaterThan(1);
    expect(screen.getByTestId("image-viewer-image").style.transform).toContain("scale(");
    // 一路放大到上限
    for (let step = 0; step < 12; step += 1) wheel(stage, -4000);
    expect(Number(screen.getByTestId("image-viewer-image").getAttribute("data-zoom"))).toBe(MAX_ZOOM);
  });

  test("多图：左右箭头钮与查看器里的 ←/→ 切图，切图重置缩放", async () => {
    await openViewer();
    const stage = screen.getByTestId("image-viewer");
    wheel(stage, -400);
    expect(Number(screen.getByTestId("image-viewer-image").getAttribute("data-zoom"))).toBeGreaterThan(1);
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("1 / 2");

    act(() => fireEvent.click(screen.getByTestId("image-viewer-next")));
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("2 / 2");
    expect(screen.getByTestId("image-viewer-image").getAttribute("src")).toBe("data:image/png;base64,R0lGODlh");
    expect(screen.getByTestId("image-viewer-image").getAttribute("data-zoom")).toBe("1");

    // 键盘左右（焦点在查看器里）：回到第一张（循环）
    act(() => fireEvent.keyDown(stage, { key: "ArrowRight" }));
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("1 / 2");
    act(() => fireEvent.keyDown(stage, { key: "ArrowLeft" }));
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("2 / 2");
    // 焦点在别处时的方向键不切图
    act(() => fireEvent.keyDown(window, { key: "ArrowRight" }));
    expect(screen.getByTestId("image-viewer-counter").textContent).toBe("2 / 2");
  });

  test("缩放后按在切换钮上不进入拖拽（指针捕获会把 click 改派给舞台，钮就点不动）", async () => {
    await openViewer();
    const stage = screen.getByTestId("image-viewer") as HTMLDivElement;
    // happy-dom 没有布局：给出舞台与图的尺寸，放大后才有可平移的溢出
    stage.getBoundingClientRect = () => ({ width: 200, height: 100, left: 0, top: 0, right: 200, bottom: 100, x: 0, y: 0, toJSON() {} }) as DOMRect;
    const image = screen.getByTestId("image-viewer-image");
    Object.defineProperty(image, "offsetWidth", { value: 360, configurable: true });
    Object.defineProperty(image, "offsetHeight", { value: 220, configurable: true });
    act(() => fireEvent.load(image));
    wheel(stage, -400);
    expect(stage.style.cursor).toBe("grab");
    const captured: number[] = [];
    stage.setPointerCapture = (id) => captured.push(id);
    act(() => fireEvent.pointerDown(screen.getByTestId("image-viewer-next"), { button: 0, pointerId: 7 }));
    expect(captured).toEqual([]);
    // 按在画面上才进入拖拽
    act(() => fireEvent.pointerDown(stage, { button: 0, pointerId: 8 }));
    expect(captured).toEqual([8]);
    act(() => fireEvent.pointerUp(stage, { pointerId: 8 }));
  });

  test("单图不画切换器", async () => {
    await openViewer([IMAGE]);
    expect(screen.queryByTestId("image-viewer-counter")).toBeNull();
    expect(screen.queryByTestId("image-viewer-previous")).toBeNull();
    expect(screen.queryByTestId("image-viewer-next")).toBeNull();
  });
});
