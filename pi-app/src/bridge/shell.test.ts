/**
 * 外壳通道的降级与转发：不在 Qt 宿主里、或通道里没有 shell 对象时，
 * openExternal/openBrowserSheet/openFileInBrowser 退回 window.open、openFile/
 * closeSheet 只留一行日志；有 shell 对象时各动作按参原样转发给宿主。
 * openFileInBrowser 是通道后到的可选成员：旧宿主（三个方法的形状）不整体降级，
 * 只它自己走 window.open 的 file://。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { closeSheet, focusSession, openBrowserSheet, openExternal, openFile, openFileInBrowser } from "./shell";

/** 通道里的对象表：每个用例按需放 shell（连接由 qwebchannel.ts 缓存，表本身不变） */
const objects: Record<string, unknown> = {};
let opened: unknown[][] = [];
let infos: unknown[][] = [];
const realOpen = window.open;
const realInfo = console.info;
// bun 同进程并行跑测试文件、共享全局 window：离开本文件时把通道现场还原，
// 不让这里的 mock 泄漏给别的文件（visualize-card 的测试就吃到过）
const realQWebChannel = window.QWebChannel;

beforeEach(() => {
  delete objects.shell;
  opened = [];
  infos = [];
  window.open = ((...args: unknown[]) => {
    opened.push(args);
    return null;
  }) as typeof window.open;
  console.info = ((...args: unknown[]) => {
    infos.push(args);
  }) as typeof console.info;
  // 通道脚本已加载（loadQWebChannelScript 走快捷路径）；transport 由用例自己给
  window.QWebChannel = (_transport, onReady) => {
    onReady({ objects });
  };
  delete window.qt;
});

afterEach(() => {
  window.open = realOpen;
  console.info = realInfo;
  if (realQWebChannel) window.QWebChannel = realQWebChannel;
  else delete window.QWebChannel;
  delete window.qt;
});

describe("外壳通道降级", () => {
  test("不在 Qt 宿主里（没有 transport）：链接与新 sheet 走 window.open，打开文件与关页签只留日志", async () => {
    await openExternal("https://example.com/a");
    await openBrowserSheet("https://example.com/b");
    await openFile("src/a.ts");
    await closeSheet();
    expect(opened).toEqual([
      ["https://example.com/a", "_blank", "noopener"],
      ["https://example.com/b", "_blank", "noopener"],
    ]);
    expect(infos).toHaveLength(2);
    expect(infos[0]![1]).toBe("src/a.ts");
    expect(infos[1]![0]).toContain("没有外壳通道");
  });

  test("通道里没有 shell（旧宿主）：同样降级", async () => {
    window.qt = { webChannelTransport: {} };
    await openExternal("https://example.com/c");
    await openFile("/tmp/a.ts");
    await closeSheet();
    expect(opened).toEqual([["https://example.com/c", "_blank", "noopener"]]);
    expect(infos).toHaveLength(2);
    expect(infos[0]![1]).toBe("/tmp/a.ts");
    expect(infos[1]![0]).toContain("没有外壳通道");
  });

  test("有 shell 对象：四个动作按参转发，不再走 window.open", async () => {
    window.qt = { webChannelTransport: {} };
    const calls: Array<[string, string]> = [];
    objects.shell = {
      openExternal: (url: string) => calls.push(["openExternal", url]),
      openFile: (path: string) => calls.push(["openFile", path]),
      openBrowserSheet: (url: string) => calls.push(["openBrowserSheet", url]),
      closeSheet: () => calls.push(["closeSheet", ""]),
    };
    await openExternal("https://example.com/d");
    await openFile("src/b.ts");
    await openBrowserSheet("https://example.com/e");
    await closeSheet();
    expect(calls).toEqual([
      ["openExternal", "https://example.com/d"],
      ["openFile", "src/b.ts"],
      ["openBrowserSheet", "https://example.com/e"],
      ["closeSheet", ""],
    ]);
    expect(opened).toHaveLength(0);
    expect(infos).toHaveLength(0);
  });

  test("openFileInBrowser：无桥时按根拼 file:// 走 window.open", async () => {
    await openFileInBrowser(".pi/artifacts/report.html");
    expect(opened).toEqual([["file:///.pi/artifacts/report.html", "_blank", "noopener"]]);
  });

  test("openFileInBrowser：旧宿主（形状没有它）不整体降级，只它走 window.open", async () => {
    window.qt = { webChannelTransport: {} };
    const calls: string[] = [];
    objects.shell = {
      openExternal: (url: string) => calls.push(url),
      openFile: (path: string) => calls.push(path),
      openBrowserSheet: (url: string) => calls.push(url),
      closeSheet: () => calls.push("closeSheet"),
    };
    await openFileInBrowser("preview.html");
    await openExternal("https://example.com/old-host");
    expect(opened).toEqual([["file:///preview.html", "_blank", "noopener"]]);
    expect(calls).toEqual(["https://example.com/old-host"]);
  });

  test("openFileInBrowser：新宿主按参转发，不再走 window.open", async () => {
    window.qt = { webChannelTransport: {} };
    const calls: Array<[string, string]> = [];
    objects.shell = {
      openExternal: (url: string) => calls.push(["openExternal", url]),
      openFile: (path: string) => calls.push(["openFile", path]),
      openBrowserSheet: (url: string) => calls.push(["openBrowserSheet", url]),
      closeSheet: () => calls.push(["closeSheet", ""]),
      openFileInBrowser: (path: string) => calls.push(["openFileInBrowser", path]),
    };
    await openFileInBrowser(".pi/artifacts/preview.html");
    expect(calls).toEqual([["openFileInBrowser", ".pi/artifacts/preview.html"]]);
    expect(opened).toHaveLength(0);
  });
});

/** focusSession（issue_14）：待答注意力 toast 的点击动作——新宿主按参转发，
 * 旧宿主/无宿主只留日志（没有页签可聚焦） */
describe("focusSession（issue_14）", () => {
  test("新宿主：会话 uuid 按参转发给 shell.focusSession", async () => {
    window.qt = { webChannelTransport: {} };
    const calls: string[] = [];
    objects.shell = {
      openExternal: () => {},
      openFile: () => {},
      openBrowserSheet: () => {},
      closeSheet: () => {},
      focusSession: (sessionId: string) => calls.push(sessionId),
    };
    await focusSession("abc-123");
    expect(calls).toEqual(["abc-123"]);
    expect(infos).toHaveLength(0);
  });

  test("旧宿主（形状没有 focusSession）：不整体降级，只它留日志", async () => {
    window.qt = { webChannelTransport: {} };
    objects.shell = {
      openExternal: () => {},
      openFile: () => {},
      openBrowserSheet: () => {},
      closeSheet: () => {},
    };
    await focusSession("abc-123");
    expect(infos).toHaveLength(1);
    expect(infos[0]![0]).toContain("没有外壳通道");
    expect(infos[0]![1]).toBe("abc-123");
  });

  test("无宿主：留日志，不抛错", async () => {
    await focusSession("abc-123");
    expect(infos).toHaveLength(1);
    expect(infos[0]![1]).toBe("abc-123");
  });
});
