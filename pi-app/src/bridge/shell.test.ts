/**
 * 外壳通道的降级与转发：不在 Qt 宿主里、或通道里没有 shell 对象时，
 * openExternal/openBrowserSheet 退回 window.open、openFile 只留一行日志；
 * 有 shell 对象时三个动作按参原样转发给宿主。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { openBrowserSheet, openExternal, openFile } from "./shell";

/** 通道里的对象表：每个用例按需放 shell（连接由 qwebchannel.ts 缓存，表本身不变） */
const objects: Record<string, unknown> = {};
let opened: unknown[][] = [];
let infos: unknown[][] = [];
const realOpen = window.open;
const realInfo = console.info;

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
  delete window.qt;
});

describe("外壳通道降级", () => {
  test("不在 Qt 宿主里（没有 transport）：链接与新 sheet 走 window.open，打开文件只留日志", async () => {
    await openExternal("https://example.com/a");
    await openBrowserSheet("https://example.com/b");
    await openFile("src/a.ts");
    expect(opened).toEqual([
      ["https://example.com/a", "_blank", "noopener"],
      ["https://example.com/b", "_blank", "noopener"],
    ]);
    expect(infos).toHaveLength(1);
    expect(infos[0]![1]).toBe("src/a.ts");
  });

  test("通道里没有 shell（旧宿主）：同样降级", async () => {
    window.qt = { webChannelTransport: {} };
    await openExternal("https://example.com/c");
    await openFile("/tmp/a.ts");
    expect(opened).toEqual([["https://example.com/c", "_blank", "noopener"]]);
    expect(infos).toHaveLength(1);
    expect(infos[0]![1]).toBe("/tmp/a.ts");
  });

  test("有 shell 对象：三个动作按参转发，不再走 window.open", async () => {
    window.qt = { webChannelTransport: {} };
    const calls: Array<[string, string]> = [];
    objects.shell = {
      openExternal: (url: string) => calls.push(["openExternal", url]),
      openFile: (path: string) => calls.push(["openFile", path]),
      openBrowserSheet: (url: string) => calls.push(["openBrowserSheet", url]),
    };
    await openExternal("https://example.com/d");
    await openFile("src/b.ts");
    await openBrowserSheet("https://example.com/e");
    expect(calls).toEqual([
      ["openExternal", "https://example.com/d"],
      ["openFile", "src/b.ts"],
      ["openBrowserSheet", "https://example.com/e"],
    ]);
    expect(opened).toHaveLength(0);
    expect(infos).toHaveLength(0);
  });
});
