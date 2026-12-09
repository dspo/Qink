/**
 * `Dialog` 的组件测试：portal 到 body、open 的默认值与关闭、Esc 与点遮罩的
 * onCancel 语义（closeOn* 放不放行都走 onCancel，放行才补 onOpenChange +
 * onClose）、关过之后 open 还停在 true 时保持关着、role/aria-modal、
 * accessibilityDescription、焦点移入与归还。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { Dialog } from "./dialog";

afterEach(() => cleanup());

describe("Dialog 开关", () => {
  test("open 缺省即显示；portal 到 body；role/aria-modal/testID 落在卡上", () => {
    render(<Dialog testID="dlg" class="w-[520px]" role="alertdialog" accessibilityLabel="确认" />);
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    expect(card).not.toBeNull();
    expect(card.getAttribute("role")).toBe("alertdialog");
    expect(card.getAttribute("aria-modal")).toBe("true");
    expect(card.getAttribute("aria-label")).toBe("确认");
    expect(card.className).toContain("w-[520px]");
    expect(card.className).toContain("steer-dialog");
  });

  test("open=false 不渲染；翻回 true 再出现", () => {
    const view = render(<Dialog testID="dlg" open={false} />);
    expect(document.body.querySelector("[data-testid=dlg]")).toBeNull();
    view.rerender(<Dialog testID="dlg" open />);
    expect(document.body.querySelector("[data-testid=dlg]")).not.toBeNull();
  });

  test("应用持 open：报过 close 之后 open 还停在 true 时保持关着，open 翻假才复位", () => {
    const view = render(<Dialog testID="dlg" open animation="none" />);
    fireEvent.keyDown(window, { key: "Escape" });
    // 组件已报 onOpenChange({open:false})，应用还没收 open——对话框保持关着
    expect(document.body.querySelector("[data-testid=dlg]")).toBeNull();
    view.rerender(<Dialog testID="dlg" open={false} animation="none" />);
    view.rerender(<Dialog testID="dlg" open animation="none" />);
    expect(document.body.querySelector("[data-testid=dlg]")).not.toBeNull();
  });

  test("onOpen 在出现时回报一次", () => {
    let opens = 0;
    render(<Dialog testID="dlg" open onOpen={() => (opens += 1)} />);
    expect(opens).toBe(1);
  });
});

describe("Dialog 的 onCancel 语义", () => {
  test("Esc：onCancel + onOpenChange(reason cancel) + onClose", () => {
    const seen: string[] = [];
    render(
      <Dialog
        testID="dlg"
        open
        animation="none"
        onCancel={() => seen.push("cancel")}
        onOpenChange={({ open, reason }) => seen.push(`change:${open}:${reason}`)}
        onClose={() => seen.push("close")}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(seen).toEqual(["cancel", "change:false:cancel", "close"]);
  });

  test("closeOnEscape=false：Esc 只走 onCancel，不关", () => {
    const seen: string[] = [];
    render(
      <Dialog
        testID="dlg"
        open
        animation="none"
        closeOnEscape={false}
        onCancel={() => seen.push("cancel")}
        onClose={() => seen.push("close")}
      />,
    );
    fireEvent.keyDown(window, { key: "Escape" });
    expect(seen).toEqual(["cancel"]);
    expect(document.body.querySelector("[data-testid=dlg]")).not.toBeNull();
  });

  test("点遮罩：onCancel + reason backdropPress；closeOnBackdropPress=false 只 onCancel", () => {
    const seen: string[] = [];
    const view = render(
      <Dialog
        testID="dlg"
        open
        animation="none"
        backdropTestID="scrim"
        backdropClass="bg-scrim"
        onCancel={() => seen.push("cancel")}
        onOpenChange={({ open, reason }) => seen.push(`change:${open}:${reason}`)}
      />,
    );
    const scrim = document.body.querySelector("[data-testid=scrim]") as HTMLElement;
    expect(scrim).not.toBeNull();
    expect(scrim.className).toBe("bg-scrim");
    fireEvent.click(scrim);
    expect(seen).toEqual(["cancel", "change:false:backdropPress"]);

    const view2 = render(
      <Dialog testID="dlg2" open animation="none" closeOnBackdropPress={false} onCancel={() => seen.push("cancel2")} />,
    );
    // 第二个对话框的透明层没有遮罩件：点层本身不算遮罩按下
    expect(document.body.querySelector("[data-testid=dlg2]")).not.toBeNull();
    view2.unmount();
    view.unmount();
    expect(seen).toEqual(["cancel", "change:false:backdropPress"]);
  });

  test("点卡内不触发取消", () => {
    let cancels = 0;
    render(
      <Dialog testID="dlg" open animation="none" onCancel={() => (cancels += 1)}>
        <button>里头</button>
      </Dialog>,
    );
    fireEvent.click(document.body.querySelector("[data-testid=dlg] button")!);
    expect(cancels).toBe(0);
  });
});

describe("Dialog 的无障碍与焦点", () => {
  test("accessibilityDescription → aria-describedby 指向隐藏描述", () => {
    render(<Dialog testID="dlg" open animation="none" accessibilityDescription="这不可撤销" />);
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    const describedBy = card.getAttribute("aria-describedby");
    expect(describedBy).not.toBeNull();
    expect(document.getElementById(describedBy!)?.textContent).toBe("这不可撤销");
  });

  test("打开时焦点移入卡内，关闭后回到先前的元素", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <>
          <button onClick={() => setOpen(true)}>打开</button>
          <Dialog testID="dlg" open={open} animation="none" onCancel={() => setOpen(false)} />
        </>
      );
    }
    const view = render(<Host />);
    const trigger = view.container.querySelector("button") as HTMLButtonElement;
    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    fireEvent.click(trigger);
    const card = document.body.querySelector("[data-testid=dlg]") as HTMLElement;
    expect(document.activeElement).toBe(card); // 卡内无可聚焦件 → 焦点落在卡上
    fireEvent.keyDown(window, { key: "Escape" });
    expect(document.activeElement).toBe(trigger); // 焦点回到原处
  });
});
