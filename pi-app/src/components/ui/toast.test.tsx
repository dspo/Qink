/**
 * 吐司的契约：单横幅（新的顶旧的——换文案、重置计时、节点复用不重画）、动作
 * 在横幅散去之后才跑（回调里可以再弹）、到时自散、宿主不抢焦点（role=status）。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { ToastHost, dismissToast, showToast } from "./toast";

afterEach(() => {
  dismissToast();
  cleanup();
});

describe("toast", () => {
  test("showToast 画一条 role=status 的横幅；dismissToast 撤掉", () => {
    const page = render(<ToastHost />);
    expect(page.queryByTestId("toast")).toBeNull();
    act(() => showToast({ message: "已删除", durationMs: 5000 }));
    const toast = page.getByTestId("toast");
    expect(toast.getAttribute("role")).toBe("status");
    expect(toast.textContent).toContain("已删除");
    act(() => dismissToast());
    expect(page.queryByTestId("toast")).toBeNull();
  });

  test("点动作：先散横幅再跑回调（回调里可以再弹）", () => {
    const seen: string[] = [];
    const page = render(<ToastHost />);
    act(() =>
      showToast({
        message: "已删除",
        actionLabel: "撤销",
        durationMs: 5000,
        onAction: () => {
          seen.push("action");
          showToast({ message: "已恢复", durationMs: 5000 });
        },
      }),
    );
    fireEvent.click(page.getByTestId("toast-action"));
    expect(seen).toEqual(["action"]);
    expect(page.getByTestId("toast").textContent).toContain("已恢复");
  });

  test("单横幅顶替：连发换掉前一条的文案并从头重置计时；横幅是同一个节点，不重画一遍", async () => {
    const page = render(<ToastHost />);
    act(() => showToast({ message: "第一条", durationMs: 400 }));
    const first = page.getByTestId("toast");
    // 前一条到点之前再来一条
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    act(() => showToast({ message: "第二条", durationMs: 900 }));
    const second = page.getByTestId("toast");
    expect(second.textContent).toContain("第二条");
    expect(page.getAllByTestId("toast")).toHaveLength(1);
    // 同一个节点：入场动画不重放（「不闪两遍」靠的是节点复用，不靠任何键）
    expect(second).toBe(first);
    // 过了前一条原本的到点（400ms）：它的计时器已被顶替作废，后一条还在
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    expect(page.getByTestId("toast").textContent).toContain("第二条");
    // 后一条自己的时长走完才散
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 600));
    });
    expect(page.queryByTestId("toast")).toBeNull();
  });

  test("到时自散", async () => {
    const page = render(<ToastHost />);
    act(() => showToast({ message: "一闪", durationMs: 10 }));
    expect(page.getByTestId("toast")).toBeTruthy();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
    });
    expect(page.queryByTestId("toast")).toBeNull();
  });

  test("没有动作就不画动作钮", () => {
    const page = render(<ToastHost />);
    act(() => showToast({ message: "纯消息", durationMs: 5000 }));
    expect(page.queryByTestId("toast-action")).toBeNull();
  });

  test("宿主不抢焦点：横幅里没有可聚焦元素时焦点原地不动", () => {
    const page = render(
      <div>
        <button type="button">外面的钮</button>
        <ToastHost />
      </div>,
    );
    const outside = page.getByText("外面的钮");
    outside.focus();
    act(() => showToast({ message: "纯消息", durationMs: 5000 }));
    expect(document.activeElement).toBe(outside);
  });
});
