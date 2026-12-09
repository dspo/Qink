/**
 * Shared dropdown contract: non-modal (outside elements keep receiving
 * events), Esc closes and returns focus to the trigger, width adapts to
 * content (steer-menu-* classes + ui.css spec), the check slot is always
 * mounted (rows never jump), and the scroll-fade four states follow the
 * measured scroll geometry.
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "../src/dropdown";

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function uiCssFlat(): Promise<string> {
  const text = await Bun.file(join(import.meta.dir, "../src/ui.css")).text();
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, "");
}

/** Pin scroll geometry (happy-dom does not lay out; scrollHeight etc. stay 0) */
function fakeScroll(el: HTMLElement, scrollTop: number, scrollHeight: number, clientHeight: number): void {
  Object.defineProperty(el, "scrollTop", { value: scrollTop, configurable: true });
  Object.defineProperty(el, "scrollHeight", { value: scrollHeight, configurable: true });
  Object.defineProperty(el, "clientHeight", { value: clientHeight, configurable: true });
}

function Harness(props: { items: number; onOutsidePointerDown?: () => void }) {
  return (
    <>
      <button data-testid="outside" onPointerDown={props.onOutsidePointerDown}>
        outside
      </button>
      <DropdownMenu defaultOpen>
        <DropdownMenuTrigger testID="trigger">menu</DropdownMenuTrigger>
        <DropdownMenuContent testID="menu">
          {Array.from({ length: props.items }, (_, index) => (
            <DropdownMenuItem key={index}>{`item-${index}`}</DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

describe("DropdownMenu contract", () => {
  test("non-modal: outside elements receive pointerdown while open, and the menu closes", async () => {
    let outsideSeen = 0;
    const page = render(<Harness items={3} onOutsidePointerDown={() => outsideSeen++} />);
    await act(async () => {
      await tick();
    });
    expect(page.queryByTestId("trigger")!.getAttribute("aria-expanded")).toBe("true");
    act(() => fireEvent.pointerDown(page.queryByTestId("outside")!));
    await act(async () => {
      await tick();
    });
    expect(outsideSeen).toBe(1);
    expect(page.queryByTestId("trigger")!.getAttribute("aria-expanded")).toBe("false");
    cleanup();
  });

  test("Esc closes the menu and returns focus to the trigger", async () => {
    const page = render(<Harness items={3} />);
    await act(async () => {
      await tick();
    });
    const trigger = page.queryByTestId("trigger")!;
    act(() => fireEvent.keyDown(document, { key: "Escape" }));
    await act(async () => {
      await tick();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger);
    cleanup();
  });

  test("width adapts to content: steer-menu-content + ui.css floor/cap spec", async () => {
    const page = render(<Harness items={3} />);
    await act(async () => {
      await tick();
    });
    const menu = page.queryByTestId("menu")!;
    expect(menu.className).toContain("steer-menu-content");
    const css = await uiCssFlat();
    expect(css).toContain("width:max-content;min-width:10rem;max-width:min(20rem,var(--radix-dropdown-menu-content-available-width));");
    expect(css).toContain(".steer-menu-content.steer-menu-fit{min-width:0;}");
    cleanup();
  });

  test("check slot is always mounted: opacity toggles, the row never jumps", async () => {
    function CheckedHarness({ checked }: { checked: boolean }) {
      return (
        <DropdownMenu defaultOpen>
          <DropdownMenuTrigger>menu</DropdownMenuTrigger>
          <DropdownMenuContent testID="menu">
            <DropdownMenuItem testID="opt" checked={checked}>
              option
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      );
    }
    const page = render(<CheckedHarness checked={false} />);
    await act(async () => {
      await tick();
    });
    const item = page.queryByTestId("opt")!;
    const slot = item.querySelector(".steer-menu-check") as HTMLElement;
    expect(slot).not.toBeNull();
    expect(slot.style.opacity).toBe("0");
    page.rerender(<CheckedHarness checked />);
    expect((page.queryByTestId("opt")!.querySelector(".steer-menu-check") as HTMLElement).style.opacity).toBe("1");
    cleanup();
  });

  test("scroll-fade four states follow the measured geometry", async () => {
    const page = render(<Harness items={40} />);
    await act(async () => {
      await tick();
    });
    const menu = page.queryByTestId("menu")!;
    expect(menu.getAttribute("data-scroll-more")).toBe("none");
    expect(menu.querySelector("[data-scroll-fade]")).toBeNull();

    fakeScroll(menu, 0, 500, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("bottom");
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).not.toBeNull();
    expect(menu.querySelector('[data-scroll-fade="top"]')).toBeNull();

    fakeScroll(menu, 150, 500, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("both");
    expect(menu.querySelector('[data-scroll-fade="top"]')).not.toBeNull();

    fakeScroll(menu, 350, 500, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("top");
    expect(menu.querySelector('[data-scroll-fade="bottom"]')).toBeNull();

    fakeScroll(menu, 0, 200, 200);
    act(() => fireEvent.scroll(menu));
    expect(menu.getAttribute("data-scroll-more")).toBe("none");
    expect(menu.querySelector("[data-scroll-fade]")).toBeNull();
    cleanup();
  });
});