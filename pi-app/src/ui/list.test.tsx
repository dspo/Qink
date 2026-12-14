/**
 * List 原语的测试：贴底判定与窗口化是纯函数；窗口化与「追加不重建已挂载行」
 * 经注入的视口高度/测量值驱动（happy-dom 没有布局）；钉底经注入的视口高与
 * 可变的 scrollHeight 驱动。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { useState, type ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { List, isFollowingBottom, rowOffsets, windowRange, type ListRef } from "./list";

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
  test("测量值优先（实测 0 也是实测）、估算值兜底、行间垫 gap", () => {
    const offsets = rowOffsets(4, 72, { a: 0, b: 200 }, 10, (i) => ["a", "b", "c", "d"][i] ?? "");
    // a=0（实测空行，不落回估算），b=200（实测），c=72, d=72；gap 10 只垫在行间
    expect(offsets).toEqual([0, 10, 220, 302, 374]);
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

describe("内容前缀 inset：scrollToIndex / measureScrollPosition / measureLayout", () => {
  const ITEMS = Array.from({ length: 40 }, (_, i) => ({ id: `row-${i}` }));
  const HOOKS = { viewportHeight: 200, contentInset: 60 };

  test("scrollToIndex 落在 inset + 行起点（align-start 精确落顶）", () => {
    let api: import("./list").ListRef | null = null;
    const view = render(
      <List
        each={ITEMS}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={HOOKS}
        ref={(node) => {
          api = node;
        }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const scroller = view.container.firstElementChild as HTMLElement;
    expect(scroller.style.overflowY).toBe("auto");
    act(() => api!.scrollToIndex({ index: 5 }));
    // inset 60 + 5 × 72 = 420；旧语义会落在 360（差一个 header+padding）
    expect(scroller.scrollTop).toBe(420);
    // viewPosition 1：行底对齐视口底 → 60 + 360 - (200 - 72) = 292
    act(() => api!.scrollToIndex({ index: 5, viewPosition: 1 }));
    expect(scroller.scrollTop).toBe(292);
  });

  test("scrollToOffset 行区相对：内部补 inset，与 measureScrollPosition 自洽", () => {
    let api: import("./list").ListRef | null = null;
    const view = render(
      <List
        each={ITEMS}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={HOOKS}
        ref={(node) => {
          api = node;
        }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const scroller = view.container.firstElementChild as HTMLElement;
    act(() => api!.scrollToOffset({ offset: 100 }));
    expect(scroller.scrollTop).toBe(160);
    // 往返自洽：读出的行区位置写回去不动
    const pos = api!.measureScrollPosition()!;
    const back = api!.measureLayout()!.offsets[pos.index] + pos.offset;
    act(() => api!.scrollToOffset({ offset: back }));
    expect(scroller.scrollTop).toBe(160);
  });

  test("measureScrollPosition 扣掉 inset：视口顶在行区内才算行偏移", () => {
    let api: import("./list").ListRef | null = null;
    const view = render(
      <List
        each={ITEMS}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={HOOKS}
        ref={(node) => {
          api = node;
        }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const scroller = view.container.firstElementChild as HTMLElement;
    // scrollTop 60 + 2×72 + 10：视口顶落在第 2 行内 10px
    scroller.scrollTop = 214;
    expect(api!.measureScrollPosition()).toEqual({ index: 2, offset: 10 });
    // 视口顶还在 header/padding 里：第 0 行、负偏移（调用方自己夹）
    scroller.scrollTop = 30;
    expect(api!.measureScrollPosition()).toEqual({ index: 0, offset: -30 });
  });

  test("measureLayout 带 inset 与偏移表；rowElement 只认挂载行", () => {
    let api: import("./list").ListRef | null = null;
    const view = render(
      <List
        each={ITEMS}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={HOOKS}
        ref={(node) => {
          api = node;
        }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const layout = api!.measureLayout()!;
    expect(layout.inset).toBe(60);
    expect(layout.offsets[3]).toBe(216);
    // 视口 200 + overscan 8：row-0 挂载、row-39 在窗口外
    expect(api!.rowElement(0)).not.toBeNull();
    expect(api!.rowElement(0)!.dataset.listKey).toBe("row-0");
    expect(api!.rowElement(39)).toBeNull();
  });

  test("rowScrollTop 按 DOM 实测给贴齐位置（行顶对齐容器顶，与 scrollToIndex 同落点），不经偏移表；窗口外或无布局为 null", () => {
    let api: import("./list").ListRef | null = null;
    const view = render(
      <List
        each={ITEMS}
        keyExtractor={(item) => item.id}
        estimatedItemSize={72}
        testHooks={HOOKS}
        ref={(node) => {
          api = node;
        }}
      >
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const scroller = view.container.firstElementChild as HTMLElement;
    scroller.scrollTop = 1000;
    // happy-dom 没有布局（rect 全 0）：量不出位置，null（调用方退回偏移表）
    expect(api!.rowScrollTop(1)).toBeNull();
    // 行的真实位置与偏移表故意不符（表里 row-1 起点估 72，DOM 实测在 150）
    scroller.getBoundingClientRect = () => ({ top: 20, height: 200 }) as DOMRect;
    api!.rowElement(1)!.getBoundingClientRect = () => ({ top: 150, height: 72 }) as DOMRect;
    // 1000 + (150 - 20) = 1130（与 scrollToIndex 同落点：行顶贴容器顶，header 滚出）；
    // 按表会是 inset 60 + 72 = 132
    expect(api!.rowScrollTop(1)).toBe(1130);
    expect(api!.rowScrollTop(39)).toBeNull();
  });
});

describe("ResizeObserver：卸载行解除观察、行高实测记账（含 0）", () => {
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

  test("在文档里的 0 高行按 0 记账：空行不留估高空白带", async () => {
    const view = render(
      <List each={[{ id: "a" }, { id: "b" }]} keyExtractor={(item) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 400 }}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const observer = FakeResizeObserver.instances[0]!;
    // 结构：rowsLayer > rowWrapper（ref、data-list-key）> div[data-testid]
    const wrapper = view.container.querySelector("[data-testid=a]")!.parentElement as HTMLElement;
    const layer = wrapper.parentElement as HTMLElement;
    // 两行都还没实测：72 × 2
    expect(layer.style.height).toBe("144px");
    // 空助手行（只有 toolCall 的消息）实测 0 高：照实进偏移表，不落回估高。
    // RO 回调 rAF 让一帧再记账（防 RO loop）：emit 后 flush 一帧再断言
    Object.defineProperty(wrapper, "offsetHeight", { value: 0, configurable: true });
    await act(async () => {
      observer.emit(wrapper);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(layer.style.height).toBe("72px");
    expect((layer.children[1] as HTMLElement).style.top).toBe("0px");
  });

  test("脱离文档的行回调不进偏移表（isConnected 过滤）；正高度照常测量", async () => {
    const view = render(
      <List each={[{ id: "a" }, { id: "b" }]} keyExtractor={(item) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 400 }}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const observer = FakeResizeObserver.instances[0]!;
    const wrapper = view.container.querySelector("[data-testid=a]")!.parentElement as HTMLElement;
    const layer = wrapper.parentElement as HTMLElement;
    // 先实测 500 进表（RO 回调 rAF 让一帧：emit 后 flush 一帧再断言）
    Object.defineProperty(wrapper, "offsetHeight", { value: 500, configurable: true });
    await act(async () => {
      observer.emit(wrapper);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect((layer.children[1] as HTMLElement).style.top).toBe("500px");
    const heightAfter = layer.style.height;
    // 卸载行的最后一次回调带着 0 高来：观察器按 isConnected 挡下，不得写表
    // （否则窗口外的行集体按 0 计高，totalHeight 塌陷、往上翻历史翻不动）
    wrapper.remove();
    Object.defineProperty(wrapper, "offsetHeight", { value: 0, configurable: true });
    await act(async () => {
      observer.emit(wrapper);
      await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    });
    expect(layer.style.height).toBe(heightAfter);
    // a 的实测高度没被 0 覆盖：b 的 top 仍由 a 的 500 决定（手工摘除的节点
    // 不触发 React 卸载，layer 里只剩 b 一个孩子）
    const wrapperB = layer.querySelector("[data-testid=b]")!.parentElement as HTMLElement;
    expect(wrapperB.style.top).toBe("500px");
  });
});

describe("reflow 窗口顶换算：scrollTop 扣 inset（高横幅死带回归）", () => {
  // 行区 10px/行 × 200 行；inset 400 模拟展开的 loadout 横幅（数百 px 级）
  const ITEMS = Array.from({ length: 200 }, (_, i) => ({ id: `row-${i}` }));
  const HOOKS = { viewportHeight: 400, contentInset: 400 };

  test("滚动 800：视口顶按行区口径 400 起挂，死带行在场、窗口尾不越mount", async () => {
    const view = render(
      <List each={ITEMS} keyExtractor={(item) => item.id} estimatedItemSize={10} testHooks={HOOKS}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const scroller = view.container.firstElementChild as HTMLElement;
    await act(async () => {
      scroller.scrollTop = 800;
      scroller.dispatchEvent(new Event("scroll"));
    });
    // 行区窗口顶 = 800 - 400 = 400（第 40 行）。raw scrollTop 会从行区 800 起挂
    //（overscan 后第 72 行），40..71 全被裁——横幅高过 overscan 覆盖就是一段
    // 视口顶死带：行滚进顶部区域被裁不挂载（用户消息消失/被遮挡的根因）
    expect(view.queryByTestId("row-40")).not.toBeNull();
    expect(view.queryByTestId("row-45")).not.toBeNull();
    // 窗口尾随换算收紧：真窗口底（行区 800 → 行 80）+ overscan，不再越mount到 90
    expect(view.queryByTestId("row-90")).toBeNull();
  });

  test("视口还在 header 里（scrollTop < inset）：从第 0 行起挂", async () => {
    const view = render(
      <List each={ITEMS} keyExtractor={(item) => item.id} estimatedItemSize={10} testHooks={HOOKS}>
        {(item) => <div data-testid={item().id} />}
      </List>,
    );
    const scroller = view.container.firstElementChild as HTMLElement;
    await act(async () => {
      scroller.scrollTop = 100;
      scroller.dispatchEvent(new Event("scroll"));
    });
    // raw 口径会把窗口起点推到行区 100（第 2 行起挂）；扣 inset 后夹 0，首行在场
    expect(view.queryByTestId("row-0")).not.toBeNull();
    expect(view.queryByTestId("row-60")).toBeNull();
  });

  test("header 在场时挂 header 观察器：横幅高度变化（无滚动事件）也能重算窗口", async () => {
    const RealResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    class FakeResizeObserver {
      static instances: FakeResizeObserver[] = [];
      targets = new Set<Element>();
      constructor(private readonly cb: () => void) {
        FakeResizeObserver.instances.push(this);
      }
      observe(el: Element): void {
        this.targets.add(el);
      }
      unobserve(el: Element): void {
        this.targets.delete(el);
      }
      disconnect(): void {
        this.targets.clear();
      }
      emit(): void {
        this.cb();
      }
    }
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
    try {
      const view = render(
        <List
          each={ITEMS}
          keyExtractor={(item) => item.id}
          estimatedItemSize={10}
          testHooks={{ viewportHeight: 400, contentInset: 400 }}
          header={<div data-testid="head" />}
        >
          {(item) => <div data-testid={item().id} />}
        </List>,
      );
      // 行观察器之外多挂一个 header 观察器；emit（横幅高度变了）不得抛错
      expect(FakeResizeObserver.instances.length).toBe(2);
      const headerObserver = FakeResizeObserver.instances.find((o) =>
        [...o.targets].some((el) => el.querySelector?.("[data-testid=head]")),
      );
      expect(headerObserver).toBeDefined();
      expect(() => headerObserver!.emit()).not.toThrow();
      // header 观察器回调 rAF 让一帧再重算：flush 一帧让 reflow 落地
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      // 重算后窗口仍自洽（内容全在窗口内，首行在场）
      expect(view.queryByTestId("row-0")).not.toBeNull();
    } finally {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RealResizeObserver;
    }
  });

  /** header/行观察器的假体（与上例同款）：只记实例与 target，emit 手驱动 */
  class FakeResizeObserver {
    static instances: FakeResizeObserver[] = [];
    targets = new Set<Element>();
    constructor(private readonly cb: () => void) {
      FakeResizeObserver.instances.push(this);
    }
    observe(el: Element): void {
      this.targets.add(el);
    }
    unobserve(el: Element): void {
      this.targets.delete(el);
    }
    disconnect(): void {
      this.targets.clear();
    }
    emit(): void {
      this.cb();
    }
    static headerOf(): FakeResizeObserver | undefined {
      return FakeResizeObserver.instances.find((o) => [...o.targets].some((el) => el.querySelector?.("[data-testid=head]")));
    }
  }

  test("inset 量一次存缓存（评审 N3）：滚动复用不读布局，header 高度变了才重来", async () => {
    const RealResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    FakeResizeObserver.instances = [];
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
    const originalRect = Element.prototype.getBoundingClientRect;
    let reads = 0;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      reads += 1;
      return originalRect.call(this);
    };
    try {
      // 不注入 contentInset：走真实量道（rect 差 + scrollTop）
      const view = render(
        <List each={ITEMS} keyExtractor={(item) => item.id} estimatedItemSize={10} header={<div data-testid="head" />} testHooks={{ viewportHeight: 400 }}>
          {(item) => <div data-testid={item().id} />}
        </List>,
      );
      const scroller = view.container.firstElementChild as HTMLElement;
      // 挂载期（首次 reflow）量过一次
      const afterMount = reads;
      expect(afterMount).toBeGreaterThan(0);
      for (let i = 0; i < 5; i += 1) {
        await act(async () => {
          scroller.scrollTop = 100 * (i + 1);
          scroller.dispatchEvent(new Event("scroll"));
        });
      }
      // 滚动事件全部复用缓存值：零新增布局读（以前每个事件两次 rect）
      expect(reads).toBe(afterMount);
      // header 高度变化（横幅展开/折叠）作废缓存 → 下一帧重算时重新量
      const headerObserver = FakeResizeObserver.headerOf();
      expect(headerObserver).toBeDefined();
      headerObserver!.emit();
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(reads).toBeGreaterThan(afterMount);
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RealResizeObserver;
    }
  });

  test("行区缺位时量出的 0 不入缓存（评审 P2-1）：首行挂载后 inset 才学到真值", async () => {
    // 空转录（count=0）不渲染行区：此时没有布局可量，量出的 0 一旦入缓存就再也
    // 学不到真值（header 变高也只会再量出 0）——失败模式正是「顶部死带」。
    const listRef = { current: null as ListRef | null };
    const originalRect = Element.prototype.getBoundingClientRect;
    let scroller: HTMLElement | null = null;
    // 行区前端（header 400）+ flex gap 10 + 上内边距 20 → inset 430
    const fakeRect = (top: number, height: number): DOMRect =>
      ({ top, height, bottom: top + height, left: 0, right: 0, width: 0, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
    Element.prototype.getBoundingClientRect = function (this: Element) {
      if (this === scroller) return fakeRect(0, 400);
      // 行区 div 的内联样式：position: relative（见 List 的 render）
      if ((this as HTMLElement).style?.position === "relative") return fakeRect(430, 100);
      return originalRect.call(this);
    };
    try {
      const empty: Array<{ id: string }> = [];
      const view = render(
        <List
          ref={listRef as never}
          each={empty}
          keyExtractor={(entry) => entry.id}
          estimatedItemSize={10}
          contentStyle={{ paddingTop: 20, paddingBottom: 20, gap: 10 }}
          header={<div data-testid="head" />}
          testHooks={{ viewportHeight: 400 }}
        >
          {(entry) => <div data-testid={entry().id} />}
        </List>,
      );
      scroller = view.container.firstElementChild as HTMLElement;
      // 行区缺席：inset 无从量起，退化为 0 但**不落缓存**
      expect(listRef.current!.measureLayout()!.inset).toBe(0);
      // 首行到达（行区挂上）：同一 key 之外多了 rows 位 → 缓存不命中，现量到真值
      view.rerender(
        <List
          ref={listRef as never}
          each={[{ id: "row-a" }]}
          keyExtractor={(entry) => entry.id}
          estimatedItemSize={10}
          contentStyle={{ paddingTop: 20, paddingBottom: 20, gap: 10 }}
          header={<div data-testid="head" />}
          testHooks={{ viewportHeight: 400 }}
        >
          {(entry) => <div data-testid={entry().id} />}
        </List>,
      );
      await act(async () => {});
      expect(listRef.current!.measureLayout()!.inset).toBe(430);
    } finally {
      Element.prototype.getBoundingClientRect = originalRect;
    }
  });

  test("卸载时取消已排队的 header 重算帧（评审 N4）", async () => {
    const RealResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    FakeResizeObserver.instances = [];
    (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
    const originalCancel = globalThis.cancelAnimationFrame;
    let cancels = 0;
    globalThis.cancelAnimationFrame = (handle: number) => {
      cancels += 1;
      return originalCancel(handle);
    };
    try {
      const view = render(
        <List each={ITEMS} keyExtractor={(item) => item.id} estimatedItemSize={10} header={<div data-testid="head" />} testHooks={{ viewportHeight: 400, contentInset: 400 }}>
          {(item) => <div data-testid={item().id} />}
        </List>,
      );
      const headerObserver = FakeResizeObserver.headerOf();
      expect(headerObserver).toBeDefined();
      headerObserver!.emit(); // 排一帧重算
      view.unmount(); // 卸载：cleanup 必须取消已排队的那一帧
      expect(cancels).toBe(1);
      // 真让一帧过去：取消过的回调不得落到已卸载组件上（无错）
      await act(async () => {
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
    } finally {
      globalThis.cancelAnimationFrame = originalCancel;
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RealResizeObserver;
    }
  });
});

describe("钉底 stickToBottom", () => {
  const ITEMS = Array.from({ length: 40 }, (_, i) => ({ id: `row-${i}` }));

  /** happy-dom 没有布局：视口恒 400，内容高可变（grow 改它） */
  function withLayout(scroller: HTMLElement): { grow(to: number): void } {
    let height = 2000;
    Object.defineProperty(scroller, "clientHeight", { value: 400, configurable: true });
    Object.defineProperty(scroller, "scrollHeight", { get: () => height, configurable: true });
    return {
      grow: (to) => {
        height = to;
      },
    };
  }

  function list(each: Array<{ id: string }>, stickToBottom: boolean, footer?: ReactNode) {
    return (
      <List each={each} keyExtractor={(item) => item.id} estimatedItemSize={72} testHooks={{ viewportHeight: 400 }} stickToBottom={stickToBottom} footer={footer}>
        {(item) => <div data-testid={item().id} />}
      </List>
    );
  }

  test("挂载即按到底；不钉时滚动位置不动", () => {
    const stuck = render(list(ITEMS, true));
    const scroller = stuck.container.firstElementChild as HTMLElement;
    withLayout(scroller);
    expect(scroller.scrollTop).toBe(0); // 挂载时内容高还是 0，按在 0
    stuck.unmount();

    const free = render(list(ITEMS, false));
    const freeScroller = free.container.firstElementChild as HTMLElement;
    withLayout(freeScroller);
    expect(freeScroller.scrollTop).toBe(0);
  });

  test("翻开跟随位即按到底（点回底浮标）；翻开之前内容长高不动", () => {
    const view = render(list(ITEMS, false));
    const scroller = view.container.firstElementChild as HTMLElement;
    const layout = withLayout(scroller);
    scroller.scrollTop = 300;
    layout.grow(2400);
    view.rerender(list(ITEMS, false));
    expect(scroller.scrollTop).toBe(300); // 没在跟随：长高不拽人
    view.rerender(list(ITEMS, true));
    expect(scroller.scrollTop).toBe(2000); // 2400 - 400
  });

  test("跟随中：行数变化后重新按底；关掉跟随位后不再按", () => {
    const view = render(list(ITEMS, true));
    const scroller = view.container.firstElementChild as HTMLElement;
    withLayout(scroller);
    scroller.scrollTop = 100;
    view.rerender(list([...ITEMS, { id: "row-40" }], true));
    expect(scroller.scrollTop).toBe(1600); // 2000 - 400
    scroller.scrollTop = 100;
    view.rerender(list([...ITEMS, { id: "row-40" }], false));
    expect(scroller.scrollTop).toBe(100);
  });

  test("钉底后内容异步长高（没有提交）：滚动事件发现位置还停在上一次按到的地方，就地重按；位置被滚走过则照实上报、跟随解除", () => {
    // 照会话页的规则用它：滚动事件按落点重判跟随位
    const seen: Array<{ offset: number; content: number }> = [];
    function Owner(props: { each: Array<{ id: string }> }) {
      const [stick, setStick] = useState(true);
      return (
        <List
          each={props.each}
          keyExtractor={(item) => item.id}
          estimatedItemSize={72}
          testHooks={{ viewportHeight: 400 }}
          stickToBottom={stick}
          onScroll={(event) => {
            seen.push({ offset: event.offset.y, content: event.contentSize.height });
            setStick(isFollowingBottom(event.offset.y, event.size.height, event.contentSize.height));
          }}
        >
          {(item) => <div data-testid={item().id} />}
        </List>
      );
    }
    const view = render(<Owner each={ITEMS} />);
    const scroller = view.container.firstElementChild as HTMLElement;
    const layout = withLayout(scroller);
    // 行数变化 → 钉底按到 2000 - 400
    view.rerender(<Owner each={[...ITEMS, { id: "row-40" }]} />);
    expect(scroller.scrollTop).toBe(1600);
    // 行内异步渲染撑高了内容（没有新的提交）：这时派发的滚动事件读到的是 1600 + 400 < 2300
    layout.grow(2300);
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    // 就地重按：对外报的位置已经在新的底上（跟随不被误解除，之后的钉底照旧）
    expect(scroller.scrollTop).toBe(1900);
    expect(seen.at(-1)).toEqual({ offset: 1900, content: 2300 });
    layout.grow(2600);
    view.rerender(<Owner each={[...ITEMS, { id: "row-40" }, { id: "row-41" }]} />);
    expect(scroller.scrollTop).toBe(2200);
    // 位置被滚走过（不等于上一次按到的位置）：照实上报，不往回拽；跟随位随之解除
    scroller.scrollTop = 1200;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    expect(scroller.scrollTop).toBe(1200);
    expect(seen.at(-1)).toEqual({ offset: 1200, content: 2600 });
    // 跟随已解除：内容再长也不按
    layout.grow(2900);
    view.rerender(<Owner each={[...ITEMS, { id: "row-40" }, { id: "row-41" }, { id: "row-42" }]} />);
    expect(scroller.scrollTop).toBe(1200);
    // 滚回底部：跟随恢复，就地重按
    scroller.scrollTop = 2500;
    act(() => {
      scroller.dispatchEvent(new Event("scroll"));
    });
    layout.grow(3100);
    view.rerender(<Owner each={[...ITEMS, { id: "row-40" }, { id: "row-41" }, { id: "row-42" }, { id: "row-43" }]} />);
    expect(scroller.scrollTop).toBe(2700);
  });

  test("钉底时关掉浏览器的滚动锚定，不钉时交还", () => {
    const view = render(list(ITEMS, true));
    const scroller = view.container.firstElementChild as HTMLElement;
    expect(scroller.style.overflowAnchor).toBe("none");
    view.rerender(list(ITEMS, false));
    expect(scroller.style.overflowAnchor).toBe("");
  });

  describe("布局源观察：实测行高到位、页脚长高、视口被挤扁", () => {
    /** happy-dom 没有 ResizeObserver：注入一个可手动触发的桩（只记实例与 target） */
    class FakeResizeObserver {
      static instances: FakeResizeObserver[] = [];
      targets = new Set<Element>();
      constructor(private readonly cb: (entries: Array<{ target: Element }>) => void) {
        FakeResizeObserver.instances.push(this);
      }
      observe(el: Element): void {
        this.targets.add(el);
      }
      unobserve(el: Element): void {
        this.targets.delete(el);
      }
      disconnect(): void {
        this.targets.clear();
      }
      /** 行观察器按 entry 取目标；占位观察器不看参数 */
      emit(el?: Element): void {
        this.cb(el ? [{ target: el }] : []);
      }
    }
    const RealResizeObserver = (globalThis as { ResizeObserver?: unknown }).ResizeObserver;
    beforeEach(() => {
      FakeResizeObserver.instances = [];
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = FakeResizeObserver;
    });
    afterEach(() => {
      (globalThis as { ResizeObserver?: unknown }).ResizeObserver = RealResizeObserver;
    });

    /** 结构：rowsLayer > rowWrapper（ref、data-list-key）> div[data-testid] */
    const wrapperOf = (view: ReturnType<typeof render>, id: string) => view.container.querySelector(`[data-testid=${id}]`)!.parentElement as HTMLElement;

    test("行挂出来实测到位（version 推进）后按回底部：滚动一次到底落在估算的底上，不够", async () => {
      const view = render(list(ITEMS, true));
      const scroller = view.container.firstElementChild as HTMLElement;
      const layout = withLayout(scroller);
      // 行观察器在窗口里第一批行挂上时建立
      const rowObserver = FakeResizeObserver.instances.find((observer) => [...observer.targets].some((el) => (el as HTMLElement).dataset?.listKey));
      expect(rowObserver).toBeDefined();
      // 行还没实测、内容按估算算：此刻按在 2000 - 400
      view.rerender(list([...ITEMS, { id: "row-40" }], true));
      expect(scroller.scrollTop).toBe(1600);
      // 钉底后的挂载窗口是尾部那段行（视口 400 + 两侧 8 行缓冲），取窗口里的一行
      // 实测：RO 回调 rAF 让一帧记账，version 推进后重新按底
      layout.grow(2600);
      const wrapper = wrapperOf(view, "row-30");
      Object.defineProperty(wrapper, "offsetHeight", { value: 500, configurable: true });
      await act(async () => {
        rowObserver!.emit(wrapper);
        await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
      });
      expect(scroller.scrollTop).toBe(2200);
    });

    test("页脚长高、视口被挤扁：观察通知里同步钉底（不等下一帧）", () => {
      const view = render(list(ITEMS, true, <div data-testid="foot" />));
      const scroller = view.container.firstElementChild as HTMLElement;
      const layout = withLayout(scroller);
      // 占位观察器：盯页脚占位与滚动容器（钉底时才观察容器）
      const slotObserver = FakeResizeObserver.instances.find((observer) => observer.targets.has(scroller));
      expect(slotObserver).toBeDefined();
      expect([...slotObserver!.targets].some((el) => el.querySelector?.("[data-testid=foot]"))).toBe(true);
      expect(scroller.scrollTop).toBe(0);
      layout.grow(2400);
      slotObserver!.emit();
      expect(scroller.scrollTop).toBe(2000);
    });

    test("不钉底时滚动容器不入观察（它的尺寸只关系到钉底）", () => {
      const view = render(list(ITEMS, false, <div data-testid="foot" />));
      const scroller = view.container.firstElementChild as HTMLElement;
      const slotObserver = FakeResizeObserver.instances.find((observer) => [...observer.targets].some((el) => el.querySelector?.("[data-testid=foot]")));
      expect(slotObserver).toBeDefined();
      expect(slotObserver!.targets.has(scroller)).toBe(false);
    });
  });
});
