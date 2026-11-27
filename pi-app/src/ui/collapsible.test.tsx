/**
 * `Collapsible` 的组件测试：非 reveal 的出现/出树、children 总在、
 * reveal 的区域（关着也在、零高、aria-hidden、过渡样式）、收拢期间内容
 * 留在树里、收完（兜底计时）出树、透传与 data-open、受控翻值。
 */
import { afterEach, describe, expect, test } from "bun:test";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { useState } from "react";
import { Collapsible } from "./collapsible";

afterEach(() => cleanup());

const settle = () => new Promise((resolve) => setTimeout(resolve, 420));

describe("Collapsible 基础", () => {
  test("children 总在；非 reveal：open 才渲染 content，关了立即出树", () => {
    const view = render(
      <Collapsible testID="c" content={<span data-testid="body">里头</span>}>
        <span data-testid="head">外头</span>
      </Collapsible>,
    );
    expect(view.container.querySelector("[data-testid=head]")).not.toBeNull();
    expect(view.container.querySelector("[data-testid=body]")).toBeNull();
    view.rerender(
      <Collapsible testID="c" open content={<span data-testid="body">里头</span>}>
        <span data-testid="head">外头</span>
      </Collapsible>,
    );
    const root = view.container.querySelector("[data-testid=c]") as HTMLElement;
    expect(root.querySelector("[data-testid=body]")).not.toBeNull();
    // content 排在 children 后面
    expect(root.lastElementChild?.contains(root.querySelector("[data-testid=body]")!)).toBe(true);
    view.rerender(
      <Collapsible testID="c" content={<span data-testid="body">里头</span>}>
        <span data-testid="head">外头</span>
      </Collapsible>,
    );
    expect(view.container.querySelector("[data-testid=body]")).toBeNull();
  });

  test("透传：class/testID/tooltip/data-open", () => {
    const view = render(<Collapsible testID="c" class="gap-2" tooltip="详情" open />);
    const root = view.container.querySelector("[data-testid=c]") as HTMLElement;
    expect(root.className).toBe("gap-2");
    expect(root.getAttribute("title")).toBe("详情");
    expect(root.getAttribute("data-open")).toBe("true");
  });
});

describe("Collapsible 的 reveal", () => {
  test("开：区域在、aria-hidden=false、高度落在过渡目标、带过渡样式", () => {
    const view = render(
      <Collapsible testID="c" reveal open content={<span data-testid="body">里头</span>}>
        <span>外头</span>
      </Collapsible>,
    );
    const root = view.container.querySelector("[data-testid=c]") as HTMLElement;
    const region = root.lastElementChild as HTMLElement;
    expect(region).not.toBeNull();
    expect(region.getAttribute("aria-hidden")).toBe("false");
    expect(root.querySelector("[data-testid=body]")).not.toBeNull();
    // happy-dom 的 scrollHeight 是 0：断言高度被写成目标值与过渡在
    expect(region.style.height).toMatch(/px$/);
    expect(region.style.transition).toContain("height");
  });

  test("关：区域还在（收拢中）、内容留在树里、aria-hidden=true、高度归零；收完出树", async () => {
    const view = render(
      <Collapsible testID="c" reveal open content={<span data-testid="body">里头</span>}>
        <span>外头</span>
      </Collapsible>,
    );
    view.rerender(
      <Collapsible testID="c" reveal content={<span data-testid="body">里头</span>}>
        <span>外头</span>
      </Collapsible>,
    );
    const root = view.container.querySelector("[data-testid=c]") as HTMLElement;
    const region = root.lastElementChild as HTMLElement;
    expect(region.getAttribute("aria-hidden")).toBe("true");
    expect(region.style.height).toBe("0px");
    // 收拢动画期间内容仍在树里（声明：content stays in the tree until closed）
    expect(root.querySelector("[data-testid=body]")).not.toBeNull();
    await settle(); // happy-dom 不发 transitionend，兜底计时收走
    expect(root.querySelector("[data-testid=body]")).toBeNull();
  });

  test("关着初始：区域零高且空", () => {
    const view = render(
      <Collapsible testID="c" reveal content={<span data-testid="body">里头</span>}>
        <span>外头</span>
      </Collapsible>,
    );
    const root = view.container.querySelector("[data-testid=c]") as HTMLElement;
    const region = root.lastElementChild as HTMLElement;
    expect(region.style.height).toBe("0px");
    expect(root.querySelector("[data-testid=body]")).toBeNull();
  });
});

describe("Collapsible 作为受控件", () => {
  test("open 由应用翻转（thinking-block 的 expanded 信号同款用法）", () => {
    function Host() {
      const [open, setOpen] = useState(false);
      return (
        <Collapsible testID="c" open={open} reveal content={<span data-testid="body">正文</span>}>
          <button onClick={() => setOpen((value) => !value)}>翻</button>
        </Collapsible>
      );
    }
    const view = render(<Host />);
    expect(view.container.querySelector("[data-testid=body]")).toBeNull();
    fireEvent.click(view.container.querySelector("button")!);
    expect(view.container.querySelector("[data-testid=body]")).not.toBeNull();
  });
});
