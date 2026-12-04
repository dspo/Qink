/**
 * 对话链接打开语义（issue_3）：判别（平台 × 修饰键 × scheme）与分发
 * （integrated → openBrowserSheet、system → openExternal、拒绝 → 零动作）。
 * 通道夹具照 shell.test.ts 同款：离开本文件时还原现场，不泄漏给别的文件。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openLink, resolveLinkTarget, type LinkPressModifiers } from "./open-link";

const NONE: LinkPressModifiers = { control: false, meta: false };
const CTRL: LinkPressModifiers = { control: true, meta: false };
const META: LinkPressModifiers = { control: false, meta: true };

describe("resolveLinkTarget：scheme × 修饰键 × 平台", () => {
  test("http(s) 单击 → integrated（两平台一致）", () => {
    for (const url of ["http://example.invalid/a", "https://example.invalid/a?b=1#c"]) {
      expect(resolveLinkTarget(url, NONE, true)).toBe("integrated");
      expect(resolveLinkTarget(url, NONE, false)).toBe("integrated");
    }
  });

  test("主修饰键按平台取位：mac 认 ⌘（meta），Linux/Windows 认 Ctrl", () => {
    const url = "https://example.invalid/a";
    expect(resolveLinkTarget(url, META, true)).toBe("system");
    expect(resolveLinkTarget(url, CTRL, true)).toBe("integrated");
    expect(resolveLinkTarget(url, CTRL, false)).toBe("system");
    expect(resolveLinkTarget(url, META, false)).toBe("integrated");
  });

  test("非 http(s) 的安全 scheme（mailto: 等）→ system，与修饰键无关", () => {
    expect(resolveLinkTarget("mailto:a@example.invalid", NONE, true)).toBe("system");
    expect(resolveLinkTarget("mailto:a@example.invalid", META, true)).toBe("system");
    // tel: 页面侧判别归 system；宿主 ShellBridge 白名单终审也放行
    // （http/https/mailto/tel/sms，tel/sms 系用户拍板扩入，2026-12-04），
    // 两道闸都过；宿主侧用例见 src/selftest.cpp 的 V6 组
    expect(resolveLinkTarget("tel:+1234567890", NONE, false)).toBe("system");
  });

  test("危险 scheme 一律拒绝：javascript:/data:/vbscript:/file:/blob:", () => {
    for (const url of [
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "vbscript:msgbox(1)",
      "file:///etc/passwd",
      "blob:https://example.invalid/uuid",
    ]) {
      expect(resolveLinkTarget(url, NONE, true)).toBeNull();
      expect(resolveLinkTarget(url, META, false)).toBeNull();
    }
  });

  test("scheme 混淆与大小写：URL 解析剥 tab/换行后照拒，HTTPS 大写照常放行", () => {
    expect(resolveLinkTarget("java\tscript:alert(1)", NONE, true)).toBeNull();
    expect(resolveLinkTarget("java\nscript:alert(1)", NONE, false)).toBeNull();
    expect(resolveLinkTarget("JaVaScRiPt:alert(1)", NONE, true)).toBeNull();
    expect(resolveLinkTarget("HTTPS://example.invalid/a", NONE, true)).toBe("integrated");
  });

  test("解析不出绝对 URL 的引用（相对路径/纯锚点/空串）拒绝", () => {
    for (const url of ["", "   ", "#section", "./a.md", "/abs/path", "//example.invalid/a"]) {
      expect(resolveLinkTarget(url, NONE, true)).toBeNull();
    }
  });
});

describe("openLink：分发到外壳通道", () => {
  const objects: Record<string, unknown> = {};
  let calls: Array<[string, string]> = [];
  let opened: unknown[][] = [];
  const realOpen = window.open;
  const realQWebChannel = window.QWebChannel;
  const realPlatform = Object.getOwnPropertyDescriptor(window.navigator, "platform");

  function setPlatform(value: string): void {
    Object.defineProperty(window.navigator, "platform", { value, configurable: true });
  }

  beforeEach(() => {
    calls = [];
    opened = [];
    objects.shell = {
      openExternal: (url: string) => calls.push(["openExternal", url]),
      openFile: () => {},
      openBrowserSheet: (url: string) => calls.push(["openBrowserSheet", url]),
      closeSheet: () => {},
    };
    window.open = ((...args: unknown[]) => {
      opened.push(args);
      return null;
    }) as typeof window.open;
    window.QWebChannel = (_transport, onReady) => {
      onReady({ objects });
    };
    // 每用例新铸 transport：connectChannel 按 transport 身份重连
    window.qt = { webChannelTransport: {} };
    setPlatform("Linux x86_64");
  });

  afterEach(() => {
    window.open = realOpen;
    if (realQWebChannel) window.QWebChannel = realQWebChannel;
    else delete window.QWebChannel;
    delete window.qt;
    delete objects.shell;
    if (realPlatform) Object.defineProperty(window.navigator, "platform", realPlatform);
    else delete (window.navigator as { platform?: string }).platform;
  });

  test("单击 http(s) → openBrowserSheet（集成浏览器新页签）", async () => {
    await openLink("https://example.invalid/a", NONE);
    expect(calls).toEqual([["openBrowserSheet", "https://example.invalid/a"]]);
    expect(opened).toHaveLength(0);
  });

  test("mac ⌘+单击 → openExternal（系统默认浏览器）", async () => {
    setPlatform("MacIntel");
    await openLink("https://example.invalid/a", META);
    expect(calls).toEqual([["openExternal", "https://example.invalid/a"]]);
  });

  test("Linux Ctrl+单击 → openExternal；mac 上 Ctrl 不是主修饰键仍 integrated", async () => {
    await openLink("https://example.invalid/a", CTRL);
    expect(calls).toEqual([["openExternal", "https://example.invalid/a"]]);
    setPlatform("MacIntel");
    await openLink("https://example.invalid/b", CTRL);
    expect(calls).toEqual([
      ["openExternal", "https://example.invalid/a"],
      ["openBrowserSheet", "https://example.invalid/b"],
    ]);
  });

  test("分发与判别同口径用 trimmed url：首尾空白不带进通道", async () => {
    await openLink("  https://example.invalid/a  ", NONE);
    await openLink("\tmailto:a@example.invalid\n", NONE);
    expect(calls).toEqual([
      ["openBrowserSheet", "https://example.invalid/a"],
      ["openExternal", "mailto:a@example.invalid"],
    ]);
  });

  test("mailto: 单击 → openExternal，不进集成浏览器", async () => {
    await openLink("mailto:a@example.invalid", NONE);
    expect(calls).toEqual([["openExternal", "mailto:a@example.invalid"]]);
  });

  test("危险 scheme 与相对引用：零动作（不调桥、不 window.open）", async () => {
    await openLink("javascript:alert(1)", NONE);
    await openLink("data:text/html,x", META);
    await openLink("file:///etc/passwd", NONE);
    await openLink("./a.md", NONE);
    expect(calls).toHaveLength(0);
    expect(opened).toHaveLength(0);
  });

  test("无外壳通道（开发夹具）：integrated/system 都降级 window.open，拒绝仍零动作", async () => {
    delete window.qt;
    await openLink("https://example.invalid/a", NONE);
    await openLink("mailto:a@example.invalid", NONE);
    await openLink("javascript:alert(1)", NONE);
    expect(opened).toEqual([
      ["https://example.invalid/a", "_blank", "noopener"],
      ["mailto:a@example.invalid", "_blank", "noopener"],
    ]);
  });
});
