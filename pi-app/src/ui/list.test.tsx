/**
 * List 原语的测试：贴底判定与窗口化是纯函数；窗口化与「追加不重建已挂载行」
 * 经注入的视口高度/测量值驱动（happy-dom 没有布局）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { act, cleanup, render } from "@testing-library/react";
import { List, isFollowingBottom, rowOffsets, windowRange } from "./list";

afterEach(() => cleanup());

describe("贴底判定 isFollowingBottom", () => {
  test("贴底与阈值 40 的边界", () => {
    expect(isFollowingBottom(1060, 100, 1200)).toBe(true); // 差 40，算贴底
    expect(isFollowingBottom(1060, 100, 1161)).toBe(true); // 差 1
    expect(isFollowingBottom(1060, 100, 1201)).toBe(false); // 差 41，不算
    expect(isFollowingBottom(0, 100, 0)).toBe(true); // 空内容视为贴底
  });
});

describe("偏移表 rowOffsets", () => {
  test("测量值优先、估算值兜底、行间垫 gap", () => {
    const offsets = rowOffsets(4, 72, { b: 200 }, 10, (i) => ["a", "b", "c", "d"][i] ?? "");
    // a=72, b=200（实测），c=72, d=72；gap 10 只垫在行间
    expect(offsets).toEqual([0, 82, 292, 374, 446]);
  });

  test("count 为 0 时只有末项 0", () => {
    expect(rowOffsets(0, 72, undefined, 10, () => "")).toEqual([0]);
  });
});

describe("窗口化 windowRange", () => {
  const offsets = rowOffsets(8, 100, undefined, 0, (i) => String(i));
  test("取视口覆盖的行区间（含越过视口底的第一行）", () => {
    // 视口 [250,350]：可见行 2、3；end 是第一个顶边越过 350 的行（顶 400 → 行 4）
    expect(windowRange(offsets, 250, 100, 0)).toEqual({ start: 2, end: 4 });
  });
  test("overscan 向两侧扩", () => {
    expect(windowRange(offsets, 250, 100, 2)).toEqual({ start: 0, end: 6 });
  });
  test("视口越出尾部时夹在列表内", () => {
    expect(windowRange(offsets, 900, 500, 0)).toEqual({ start: 0, end: 7 });
  });
  test("空列表 end < start", () => {
    expect(windowRange(rowOffsets(0, 72, undefined, 0, () => ""), 0, 100, 0)).toEqual({ start: 0, end: -1 });
  });
});

describe("List 组件（注入视口与测量）", () => {
  const ITEMS = Array.from({ length: 40 }, (_, i) => ({ id: `row-${i}` }));

  test("注入视口高度后只挂载可见附近的行", () => {
    const view = render(
      <List
        each={ITEMS}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={{ viewportHeight: 200 }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    // 视口 200 / 估算 72 → 可见 3 行上下，两侧 overscan 8 → 远少于 40 行
    const mounted = view.container.querySelectorAll("[data-testid^=row-]").length;
    expect(mounted).toBeGreaterThan(0);
    expect(mounted).toBeLessThan(30);
    expect(view.queryByTestId("row-0")).not.toBeNull();
    expect(view.queryByTestId("row-39")).toBeNull(); // 远端的行不存在
  });

  test("注入测量值改偏移：第二行的 top 用实测高度", () => {
    const view = render(
      <List
        each={[{ id: "a" }, { id: "b" }]}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={{ viewportHeight: 400, rowHeights: { a: 500 } }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    // 行包装层的结构：rowsLayer > rowWrapper > div[data-testid=…]
    const rowsLayer = view.container.querySelector("[data-testid=a]")!.parentElement!.parentElement!;
    const second = rowsLayer.children[1] as HTMLElement;
    expect(second.style.top).toBe("500px");
  });

  test("追加行不重建已挂载行（key 取条目 id）", () => {
    const first = render(
      <List each={[{ id: "a" }, { id: "b" }]} keyExtractor={(item) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 400 }}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const before = first.queryByTestId("a")!;
    first.rerender(
      <List
        each={[{ id: "a" }, { id: "b" }, { id: "c" }]}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={{ viewportHeight: 400 }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const after = first.queryByTestId("a")!;
    expect(after).toBe(before); // 同一个 DOM 节点，不是重建
    expect(first.queryByTestId("c")).not.toBeNull();
  });

  test("header 与 footer 一起渲染；empty 兜底空列表", () => {
    const full = render(
      <List
        each={[{ id: "a" }]}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={{ viewportHeight: 400 }}
        header={<div data-testid="head" />}
        footer={<div data-testid="foot" />}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    expect(full.queryByTestId("head")).not.toBeNull();
    expect(full.queryByTestId("foot")).not.toBeNull();

    const empty = render(
      <List each={[]} estimatedItemSize={72} testHooks={{ viewportHeight: 400 }} empty={<div data-testid="void" />}>
        {() => null}
      </List>,
    );
    expect(empty.queryByTestId("void")).not.toBeNull();
  });
});

describe("ResizeObserver：卸载行解除观察、0 高度不污染偏移表", () => {
  /** happy-dom 没有 ResizeObserver：注入一个可手动触发的桩 */
  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    targets = new Set<Element>();
    constructor(private readonly cb: (entries: Array<{ target: Element }>) => void) {
      FakeResizeObserver.instances.push(this);
    }
    observe(el: Element): void { this.targets.add(el); }
    unobserve(el: Element): void { this.targets.delete(el); }
    disconnect(): void { this.targets.clear(); }
    emit(el: Element): void { this.cb([{ target: el }]); }
  }
  const RealResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
  beforeEach(() => {
    FakeResizeObserver.instances = [];
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
  });
  afterEach(() => {
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RealResizeObserver;
  });

  const ITEMS = Array.from({ length: 40 }, (_, i) => ({ id: `row-${i}` }));

  test("行卸载即 unobserve：观察者的 target 集合收缩，不留脱离文档的节点", () => {
    const view = render(
      <List each={ITEMS} keyExtractor={(item) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 200 }}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const observer = FakeResizeObserver.instances[0]!;
    expect(observer.targets.size).toBeGreaterThan(0);
    // 列表清空：行全部卸载，组件还在（disconnect 不背这个锅）
    view.rerender(
      <List each={[]} keyExtractor={(item: { id: string }) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 200 }}>
        {(item: () => { id: string }) => <div data-testid={item().id} />}
      </List>,
    );
    expect(observer.targets.size).toBe(0);
  });

  test("断开节点的 0 高度回调不进偏移表；正高度照常测量", () => {
    const view = render(
      <List each={[{ id: "a" }, { id: "b" }]} keyExtractor={(item) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 400 }}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const observer = FakeResizeObserver.instances[0]!;
    // 结构：rowsLayer > rowWrapper（ref、data-list-key）> div[data-testid]
    const wrapper = view.container.querySelector("[data-testid=a]")!.parentElement as HTMLElement;
    const layer = wrapper.parentElement as HTMLElement;
    const heightBefore = layer.style.height;
    // 卸载行的最后一次回调：offsetHeight 0，不得写入
    Object.defineProperty(wrapper, "offsetHeight", { value: 0, configurable: true });
    act(() => observer.emit(wrapper));
    expect(layer.style.height).toBe(heightBefore);
    // 正高度照常进偏移表
    Object.defineProperty(wrapper, "offsetHeight", { value: 500, configurable: true });
    act(() => observer.emit(wrapper));
    const second = layer.children[1] as HTMLElement;
    expect(second.style.top).toBe("500px");
  });
});
