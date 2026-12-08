/**
 * markdown 宿主接线测试：@steer/markdown 的缺省打开行为由 configureMarkdownHost
 * 注入（main.tsx 入口接线 openLink 桥）。本文件验证「宿主配置 → 真桥」全链路：
 * QWebChannel 通道夹具 + 平台矩阵（⌘/Ctrl 分派、mailto、危险 scheme 拒绝）。
 * 包内只测委托语义（原始键位上报），桥的行为矩阵归本文件——关注点分离见
 * markdown 包 markdown.test.tsx 的「链接缺省打开（宿主配置）」组。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import { cleanup, render } from "@testing-library/react";
import { configureMarkdownHost, Markdown } from "@steer/markdown";
import { openLink } from "./bridge/open-link";

describe("markdown 宿主接线：缺省打开走真桥（issue_3）", () => {
  // 通道夹具照 shell.test.ts / open-link.test.ts 同款：离开本 describe 时
  // 还原现场，不泄漏给别的用例与文件
  const objects: Record<string, unknown> = {};
  let calls: Array<[string, string]> = [];
  const realQWebChannel = window.QWebChannel;
  const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform");

  function setPlatform(value: string): void {
    Object.defineProperty(window.navigator, "platform", { value, configurable: true });
  }

  beforeEach(() => {
    calls = [];
    // 与 main.tsx 入口同款接线：宿主缺省打开 = openLink 桥
    configureMarkdownHost({ openLink });
    objects.shell = {
      openExternal: (url: string) => calls.push(["openExternal", url]),
      openFile: () => {},
      openBrowserSheet: (url: string) => calls.push(["openBrowserSheet", url]),
      closeSheet: () => {},
    };
    window.QWebChannel = (_transport, onReady) => {
      onReady({ objects });
    };
    window.qt = { webChannelTransport: {} };
    setPlatform("Linux x86_64");
  });

  afterEach(() => {
    if (realQWebChannel) window.QWebChannel = realQWebChannel;
    else delete window.QWebChannel;
    delete window.qt;
    delete objects.shell;
    if (realPlatform) Object.defineProperty(window.navigator, "platform", realPlatform);
    else delete (window.navigator as { platform?: string }).platform;
    cleanup();
  });

  /** 冲刷微任务队列：openLink → shell → connectChannel 是多拍 async 链 */
  function flush(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  function press(anchor: Element, init: MouseEventInit = {}): void {
    anchor.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, ...init }));
  }

  test("main.tsx 接线在位：configureMarkdownHost({ openLink }) + mermaid 主题跟随", async () => {
    const main = await Bun.file(join(import.meta.dir, "main.tsx")).text();
    expect(main).toContain("configureMarkdownHost({");
    expect(main).toContain("openLink,");
    expect(main).toContain('get: () => (dark.value ? "dark" : "default")');
  });

  test("缺省 onLinkPress：单击 http(s) → 集成浏览器（openBrowserSheet）", async () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!);
    await flush();
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/x"]]);
  });

  test("mac ⌘+单击 → 系统默认浏览器（openExternal）", async () => {
    setPlatform("MacIntel");
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { metaKey: true });
    await flush();
    expect(calls).toEqual([["openExternal", "https://example.invalid/x"]]);
  });

  test("Linux Ctrl+单击 → 系统默认浏览器", async () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { ctrlKey: true });
    await flush();
    expect(calls).toEqual([["openExternal", "https://example.invalid/x"]]);
  });

  test("Linux Meta+单击不算主修饰键：原始键位进 openLink，仍 integrated", async () => {
    // 回归防护：若把融合语义（control = Ctrl 或 ⌘）喂给 openLink，
    // Linux/Win 的 Meta(Win)+单击会被误判成 Ctrl 而进系统浏览器
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    press(container.querySelector("a")!, { metaKey: true });
    await flush();
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/x"]]);
  });

  test("mailto: 单击 → 系统默认处理，不进集成浏览器", async () => {
    const { container } = render(<Markdown markdown="[写信](mailto:a@example.invalid)" />);
    press(container.querySelector("a")!);
    await flush();
    expect(calls).toEqual([["openExternal", "mailto:a@example.invalid"]]);
  });

  test("危险 href（DOM 被改写/mermaid 产物）与相对引用：拒绝，零动作", async () => {
    const { container } = render(<Markdown markdown="[相对](./a.md)" />);
    const anchor = container.querySelector("a")!;
    press(anchor);
    // 模拟消毒后 DOM 被改写进危险 scheme：委托层照拒（open-link 的第一道闸）
    anchor.setAttribute("href", "javascript:alert(1)");
    press(anchor);
    anchor.setAttribute("href", "data:text/html,x");
    press(anchor, { metaKey: true });
    await flush();
    expect(calls).toHaveLength(0);
  });

  test("onLinkPress 覆盖默认：只上报，不经通道打开任何东西", async () => {
    let seen: string | undefined;
    const { container } = render(
      <Markdown markdown="[链接](https://example.invalid/x)" onLinkPress={(event) => (seen = event.url)} />,
    );
    press(container.querySelector("a")!);
    await flush();
    expect(seen).toBe("https://example.invalid/x");
    expect(calls).toHaveLength(0);
  });

  test("键盘可达：锚点保留 href 可聚焦，Enter 的 click 走单击语义", async () => {
    const { container } = render(<Markdown markdown="[链接](https://example.invalid/x)" />);
    const anchor = container.querySelector<HTMLAnchorElement>("a")!;
    // 原生可聚焦（href 在、无 tabindex=-1）；真实浏览器里 Enter 对聚焦锚点
    // 产生无修饰键的 click——这里按该事件形状验收委托层
    expect(anchor.getAttribute("href")).toBe("https://example.invalid/x");
    expect(anchor.tabIndex).toBe(0);
    anchor.focus();
    expect(document.activeElement).toBe(anchor);
    press(anchor);
    await flush();
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/x"]]);
  });
});
