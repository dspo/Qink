/**
 * 下拉菜单门面自身的组件测试（不挂桥）：非模态（外部元素照常收事件）、
 * 内容宽度自适应（steer-menu-* 类 + @steer/ui ui.css 规格断言）、滚动渐隐
 * 提示的四态（data-scroll-more 与渐隐层随 scrollTop/clientHeight/
 * scrollHeight 的实测值出现消失）。实现在 @steer/ui/dropdown，这里经门面
 * 消费，契约与包内测试同口径。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "./dropdown";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 共享规格单源（@steer/ui 源树：pi-app/src/ui → 仓根下 ui/） */
async function uiCssFlat(): Promise<string> {
  const text = await Bun.file(join(import.meta.dir, "../../../ui/src/ui.css")).text();
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

/** 把滚动几何钉成指定值（happy-dom 不排版，scrollHeight 等恒 0） */
function fakeScroll(el: HTMLElement, scrollTop: number, scrollHeight: number, clientHeight: number): void {
  Object.defineProperty(el, "scrollTop", { value: scrollTop, configurable: true });
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
}

function Harness(props: { items: number; onOutsidePointerDown?: () => void }) {
  return (
    <>
      <button data-testid="harness-outside" onPointerDown={props.onOutsidePointerDown}>
        外面
      </button>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger testID="harness-trigger">菜单</DropdownMenuTrigger>
        <DropdownMenuContent testID="harness-menu">
          {Array.from({ length: props.items }, (_, index) => (
            <DropdownMenuItem key={index}>{`item-${index}`}</DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/** 一级 + 展开的子菜单（SubContent 同样带滚动提示与自适应宽度） */
function SubHarness(props: { items: number }) {
  return (
    <DropdownMenu defaultOpen>
      <DropdownMenuTrigger testID="sub-harness-trigger">菜单</DropdownMenuTrigger>
      <DropdownMenuContent testID="sub-harness-menu">
        {/* 受控 open：Radix 2.2.1 的 Sub 不处理 defaultOpen，真实页面里子菜单
            由 hover/键盘展开，这里直接钉开着测 SubContent 自身 */}
        <DropdownMenuSub open>
          <DropdownMenuSubTrigger testID="sub-harness-subtrigger">提供方</DropdownMenuSubTrigger>
          <DropdownMenuSubContent testID="sub-harness-submenu">
            {Array.from({ length: props.items }, (_, index) => (
              <DropdownMenuItem key={index}>{`m-${index}`}</DropdownMenuItem>
            ))}
          </DropdownMenuSubContent>
        </DropdownMenuSub>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

describe("DropdownMenu 封装", () => {
  test("非模态：菜单开着时外部元素照常收到 pointerdown，菜单被关闭", async () => {
    let outsideSeen = 0;
    const page = render(<Harness items={3} onOutsidePointerDown={() => outsideSeen++} />);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("harness-trigger")!.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.pointerDown(page.queryByTestId("harness-outside")!));
    await act(async () => {
      await tick();
    });
    // 那次 pointerdown 落到了外部元素自己身上（没有 pointer-events: none 挡着）
    expect(outsideSeen).toBe(1);
    expect(page.queryByTestId("harness-trigger")!.getAttribute("aria-expanded")).toBe("false");
    cleanup();
  });

  test("内容宽度自适应：steer-menu-content 类 + 规格（内容驱动 + 下限 + 视口上限）", async () => {
    const page = render(<Harness items={3} />);
    await act(async () => {
      await tick();
    });
    const menu = page.queryByTestId("harness-menu")!;
    expect(menu.className).toContain("steer-menu-content");
    const css = await uiCssFlat();
    expect(css).toContain("width:max-content;min-width:10rem;max-width:min(20rem,var(--radix-dropdown-menu-content-available-width));");
    cleanup();
  });

  test("子菜单同样自适应，下限与上限取子菜单档", async () => {
    const page = render(<SubHarness items={3} />);
    await act(async () => {
      await tick();
    });
    const submenu = page.queryByTestId("sub-harness-submenu")!;
    expect(submenu.className).toContain("steer-menu-content");
    expect(submenu.className).toContain("steer-menu-sub");
    const css = await uiCssFlat();
    expect(css).toContain(".steer-menu-content.steer-menu-sub{min-width:12rem;max-width:min(16rem,var(--radix-dropdown-menu-content-available-width));}");
    cleanup();
  });

  test("滚动提示四态：data-scroll-more 与渐隐层随滚动几何出现消失", async () => {
    const page = render(<Harness items={40} />);
    await act(async () => {
      await tick();
    });
    const menu = page.queryByTestId("harness-menu")!;
    // 无溢出（happy-dom 没有排版，实测全 0）：none、无渐隐层
    expect(menu.getAttribute("data-scroll-more")).toBe("none");
    expect(menu.querySelector('[data-scroll-fade="top"]')).toBeNull();
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).toBeNull();

    // 顶在头上、下面还有：bottom，只有底部渐隐
    fakeScroll(menu, 0, 500, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("bottom");
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).not.toBeNull();
    expect(menu.querySelector('[data-scroll-fade="top"]')).toBeNull();

    // 中段：both，两端的渐隐都在
    fakeScroll(menu, 150, 500, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("both");
    expect(menu.querySelector('[data-scroll-fade="top"]')).not.toBeNull();
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).not.toBeNull();

    // 滚到底：top，只有顶部渐隐
    fakeScroll(menu, 350, 500, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("top");
    expect(menu.querySelector('[data-scroll-fade="top"]')).not.toBeNull();
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).toBeNull();

    // 回到无溢出：none，渐隐层撤掉
    fakeScroll(menu, 0, 200, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("none");
    expect(menu.querySelector('[data-scroll-fade="top"]')).toBeNull();
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).toBeNull();
    cleanup();
  });

  test("子菜单的滚动提示同款（含渐隐层与 data-scroll-more）", async () => {
    const page = render(<SubHarness items={40} />);
    await act(async () => {
      await tick();
    });
    const submenu = page.queryByTestId("sub-harness-submenu")!;
    fakeScroll(submenu, 0, 500, 200);
    act(() => fireEvent.scroll(submenu));
    expect(submenu.getAttribute("data-scroll-more")).toBe("bottom");
    expect(submenu.querySelector('[data-scroll-fade="bottom"]')).not.toBeNull();
    cleanup();
  });

  test("渐隐层不吃指针事件（滚动与键盘漫游不被覆盖层挡住）", async () => {
    const page = render(<Harness items={40} />);
    await act(async () => {
      await tick();
    });
    const menu = page.queryByTestId("harness-menu")!;
    fakeScroll(menu, 150, 500, 200);
    act(() => fireEvent.scroll(menu));
    for (const fade of menu.querySelectorAll("[data-scroll-fade]")) {
      expect(fade.className).toContain("steer-scroll-fade");
    }
    const css = await uiCssFlat();
    expect(css).toContain(".steer-scroll-fade{position:sticky;z-index:10;height:24px;pointer-events:none;}");
    cleanup();
  });
});
