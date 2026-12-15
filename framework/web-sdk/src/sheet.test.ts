/**
 * connectSheetBridge 的形状判据与客户端面：通道里没有 sheet 对象、或缺
 * attach / notice 方法、或缺 noticed / darkChanged 信号都 reject；在的话包成
 * SheetBridgeClient——属性 getter 读裸对象现值并做布尔兜底，title 赋值写回
 * 裸对象（QWebChannel 可写属性的 setter 语义），attach() 原样调到宿主方法，
 * onNotice / onDarkChanged 订阅到对应信号且可退订。连接用例（缓存、注入）在
 * qwebchannel.test.ts，这里只锁 sheet 这一面。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { connectSheetBridge } from "./sheet";
import type { QtSignal } from "./qwebchannel";

/** 假信号：记录 connect/disconnect 的回调，emit 原样派发全部参数 */
function fakeSignal(): QtSignal & { emit(...args: unknown[]): void; connected: number } {
  const handlers: Array<(...args: unknown[]) => void> = [];
  return {
    connect(fn) {
      handlers.push(fn);
    },
    disconnect(fn) {
      const index = handlers.indexOf(fn);
      if (index === -1) throw new Error("对象已随通道销毁");
      handlers.splice(index, 1);
    },
    emit(...args) {
      for (const fn of [...handlers]) fn(...args);
    },
    get connected() {
      return handlers.length;
    },
  };
}

/** 宿主 SheetBridge 的页面侧裸对象：属性存现值、方法记调用、信号可 emit */
function fakeSheetBridge(overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown[]]> = [];
  const noticed = fakeSignal();
  const darkChanged = fakeSignal();
  const raw: Record<string, unknown> = {
    dark: false,
    title: "",
    attached: false,
    pageState: "",
    attach(this: Record<string, unknown>) {
      calls.push(["attach", []]);
      this.attached = true;
    },
    notice(_name: string, _data: Record<string, unknown>) {
      calls.push(["notice", [_name, _data]]);
    },
    noticed,
    darkChanged,
    ...overrides,
  };
  return { raw, calls, noticed, darkChanged };
}

function useChannel(objects: Record<string, unknown>): void {
  window.qt = { webChannelTransport: {} };
  window.QWebChannel = (_transport, onReady) => onReady({ objects });
}

beforeEach(() => {
  delete window.qt;
  delete window.QWebChannel;
});

describe("connectSheetBridge 形状判据", () => {
  test("通道里没有 sheet 对象：reject", async () => {
    useChannel({ shell: {} });
    await expect(connectSheetBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
  });

  test("channelId 可指定：别的对象名下有形状完整的桥也取得到", async () => {
    useChannel({ mySheet: fakeSheetBridge().raw });
    const sheet = await connectSheetBridge("mySheet");
    expect(sheet.dark).toBe(false);
    await expect(connectSheetBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
  });

  test("缺 attach / notice 方法或缺 noticed / darkChanged 信号：reject", async () => {
    const whole = fakeSheetBridge();
    for (const broken of [
      { ...whole.raw, attach: undefined },
      { ...whole.raw, notice: "not-a-function" },
      { ...whole.raw, noticed: {} },
      { ...whole.raw, noticed: { connect: () => {} } },
      { ...whole.raw, darkChanged: undefined },
    ]) {
      useChannel({ sheet: broken });
      await expect(connectSheetBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
    }
    useChannel({ sheet: null });
    await expect(connectSheetBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
  });
});

describe("SheetBridgeClient 面", () => {
  test("dark / attached 读裸对象现值（布尔兜底），title 读字符串", async () => {
    const host = fakeSheetBridge({ dark: true, attached: true, title: "Pi · 主会话" });
    useChannel({ sheet: host.raw });
    const sheet = await connectSheetBridge();
    expect(sheet.dark).toBe(true);
    expect(sheet.attached).toBe(true);
    expect(sheet.title).toBe("Pi · 主会话");

    host.raw.dark = false;
    expect(sheet.dark).toBe(false);
  });

  test("类型兜底：dark / attached 非布尔按真值，title 非字符串转字符串", async () => {
    useChannel({ sheet: fakeSheetBridge({ dark: 1, attached: "", title: 42 }).raw });
    const sheet = await connectSheetBridge();
    expect(sheet.dark).toBe(true);
    expect(sheet.attached).toBe(false);
    expect(sheet.title).toBe("42");
  });

  test("title 赋值写回裸对象（QWebChannel 可写属性的 setter 语义）", async () => {
    const writes: string[] = [];
    const raw = fakeSheetBridge().raw;
    Object.defineProperty(raw, "title", {
      get: () => "从宿主读",
      set: (value: string) => writes.push(value),
    });
    useChannel({ sheet: raw });
    const sheet = await connectSheetBridge();
    expect(sheet.title).toBe("从宿主读");
    sheet.title = "新标题";
    expect(writes).toEqual(["新标题"]);
  });

  test("attach() 调到宿主方法，this 是裸对象（宿主方法里写自己的属性）", async () => {
    const host = fakeSheetBridge();
    useChannel({ sheet: host.raw });
    const sheet = await connectSheetBridge();
    expect(sheet.attached).toBe(false);
    sheet.attach();
    expect(host.calls).toEqual([["attach", []]]);
    expect(sheet.attached).toBe(true);
  });

  test("onNotice 收 noticed(name, data)：原样交付，退订后不再收", async () => {
    const host = fakeSheetBridge();
    useChannel({ sheet: host.raw });
    const sheet = await connectSheetBridge();
    const seen: Array<[string, Record<string, unknown>]> = [];
    const off = sheet.onNotice((name, data) => seen.push([name, data]));
    host.noticed.emit("steer.jumpToPending", { sessionId: "session-1" });
    off();
    host.noticed.emit("steer.jumpToPending", { sessionId: "session-2" });
    expect(seen).toEqual([["steer.jumpToPending", { sessionId: "session-1" }]]);
    expect(host.noticed.connected).toBe(0);
  });

  test("onNotice 的 data 兜底：非对象读成空对象、name 非字符串转字符串", async () => {
    const host = fakeSheetBridge();
    useChannel({ sheet: host.raw });
    const sheet = await connectSheetBridge();
    const seen: Array<[string, Record<string, unknown>]> = [];
    sheet.onNotice((name, data) => seen.push([name, data]));
    host.noticed.emit("steer.jumpToPending", null);
    host.noticed.emit(42, "opaque");
    expect(seen).toEqual([
      ["steer.jumpToPending", {}],
      ["42", {}],
    ]);
  });

  test("pageState：读裸对象现值、赋值写回（可写属性的 setter 语义）；缺属性退化为空串", async () => {
    const bridge = fakeSheetBridge({ pageState: '{"v":1}' });
    useChannel({ sheet: bridge.raw });
    const client = await connectSheetBridge();
    expect(client.pageState).toBe('{"v":1}');
    client.pageState = '{"v":1,"draft":"x"}';
    expect(bridge.raw.pageState).toBe('{"v":1,"draft":"x"}');
    expect(client.pageState).toBe('{"v":1,"draft":"x"}');

    // 旧宿主没有 pageState 属性：读成空串，写不抛
    const legacy = fakeSheetBridge();
    delete legacy.raw.pageState;
    useChannel({ sheet: legacy.raw });
    const old = await connectSheetBridge();
    expect(old.pageState).toBe("");
    old.pageState = "x";
    expect(legacy.raw.pageState).toBe("x");
  });

  test("onDarkChanged 是无参信号：回调读 dark 现值（宿主先更新属性再派发）", async () => {
    const host = fakeSheetBridge();
    useChannel({ sheet: host.raw });
    const sheet = await connectSheetBridge();
    const seen: boolean[] = [];
    const off = sheet.onDarkChanged((dark) => seen.push(dark));
    host.raw.dark = true;
    host.darkChanged.emit();
    host.raw.dark = false;
    host.darkChanged.emit();
    off();
    host.raw.dark = true;
    host.darkChanged.emit();
    expect(seen).toEqual([true, false]);
    expect(host.darkChanged.connected).toBe(0);
  });
});
