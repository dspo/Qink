/**
 * connectSidecarChannel 的形状判据与客户端面：通道里没有 channel 对象、或缺
 * send / establish / close 方法或缺 messageReceived 信号都 reject；在的话包成
 * SidecarChannelClient——属性 getter 读裸对象现值（晚连也读到）并做类型兜底，
 * on 按事件名订阅宿主信号且可退订，establish / close 省略参数时显式传 {}，
 * send 透传且空串不发。末尾以页面视角并取频道与信纸桥（@steer/web-sdk 的
 * connectSheetBridge）：两者共用同一次 QWebChannel 连接，信纸桥的形状校验与
 * title 写回也从这条通道上锁一遍。
 *
 * 连接机制本身（缓存、注入）在 web-sdk 的 qwebchannel.test.ts，这里不重复。
 * 根链里本包与 pty / pi-harness / … 同进程跑、没有 happy-dom 预载：连接机制
 * 只摸 window.qt / window.QWebChannel，用例自备一个 window（即 globalThis，与
 * 浏览器和 happy-dom 注册后一致）——不注册整套 DOM，那会替换掉同进程其他包
 * 的测试赖以运行的 fetch / Event / EventTarget 等全局。
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { connectSheetBridge, type QtSignal } from "@steer/web-sdk";
import { connectSidecarChannel, type ChannelEvent } from "./index";

/** 宿主的八个频道信号名（与 EVENT_SIGNALS 一一对应） */
const SIGNAL_NAMES: Record<ChannelEvent, string> = {
  message: "messageReceived",
  opened: "opened",
  openFailed: "openFailed",
  closed: "closed",
  exited: "exited",
  startFailed: "startFailed",
  pendingDropped: "pendingDropped",
  state: "stateChanged",
};

beforeAll(() => {
  Object.assign(globalThis, { window: globalThis });
});

afterAll(() => {
  Reflect.deleteProperty(globalThis, "window");
});

function useChannel(objects: Record<string, unknown>): void {
  window.qt = { webChannelTransport: {} };
  window.QWebChannel = (_transport, onReady) => onReady({ objects });
}

beforeEach(() => {
  delete window.qt;
  delete window.QWebChannel;
});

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

/** 宿主 SidecarChannel 的页面侧裸对象：属性存现值、方法记调用、八个信号可 emit */
function fakeChannel(overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown[]]> = [];
  const signals = Object.fromEntries(
    Object.values(SIGNAL_NAMES).map((name) => [name, fakeSignal()]),
  ) as Record<string, ReturnType<typeof fakeSignal>>;
  const raw: Record<string, unknown> = {
    address: "session-1",
    established: false,
    state: "",
    stateData: {},
    lastActiveAt: 0,
    stateSummary: "",
    send(text: string) {
      calls.push(["send", [text]]);
    },
    establish(params: Record<string, unknown>) {
      calls.push(["establish", [params]]);
    },
    close(params: Record<string, unknown>) {
      calls.push(["close", [params]]);
    },
    ...signals,
    ...overrides,
  };
  return { raw, calls, signals };
}

describe("connectSidecarChannel 形状判据", () => {
  test("通道里没有 channel 对象：reject，文案点名对象 id", async () => {
    useChannel({ sheet: {}, shell: {} });
    await expect(connectSidecarChannel()).rejects.toThrow("通道里没有形状完整的 channel 对象");
    await expect(connectSidecarChannel("piSession")).rejects.toThrow("通道里没有形状完整的 piSession 对象");
  });

  test("缺 send / establish / close 方法或缺 messageReceived 信号：reject", async () => {
    const whole = fakeChannel();
    for (const broken of [
      { ...whole.raw, send: undefined },
      { ...whole.raw, establish: "not-a-function" },
      { ...whole.raw, close: null },
      { ...whole.raw, messageReceived: {} },
      { ...whole.raw, messageReceived: { connect: () => {} } },
    ]) {
      useChannel({ channel: broken });
      await expect(connectSidecarChannel()).rejects.toThrow("通道里没有形状完整的 channel 对象");
    }
    useChannel({ channel: "a string" });
    await expect(connectSidecarChannel()).rejects.toThrow("通道里没有形状完整的 channel 对象");
  });

  test("channelId 可指定：别的对象名下有形状完整的频道也取得到", async () => {
    useChannel({ myChannel: fakeChannel().raw });
    const channel = await connectSidecarChannel("myChannel");
    expect(channel.address).toBe("session-1");
  });
});

describe("SidecarChannelClient 属性", () => {
  test("getter 读裸对象现值：address / state / stateSummary 字符串，established 布尔，stateData 对象，lastActiveAt 数值", async () => {
    const stateData = { phase: "tool", footer: "bun test" };
    const host = fakeChannel({
      address: "captain-1/run-2",
      established: true,
      state: "running",
      stateData,
      lastActiveAt: 1765780000000,
      stateSummary: "正在跑测试",
    });
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    expect(channel.address).toBe("captain-1/run-2");
    expect(channel.established).toBe(true);
    expect(channel.state).toBe("running");
    expect(channel.stateData).toEqual({ phase: "tool", footer: "bun test" });
    // 原样交付：就是宿主缓存里那份对象，不拷贝
    expect(channel.stateData).toBe(stateData);
    expect(channel.lastActiveAt).toBe(1765780000000);
    expect(channel.stateSummary).toBe("正在跑测试");
  });

  test("晚连读到现值：连接之后宿主才报告的状态，getter 读到的是新值", async () => {
    const host = fakeChannel();
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    expect(channel.state).toBe("");
    expect(channel.established).toBe(false);
    host.raw.state = "waiting";
    host.raw.stateData = { question: "继续？" };
    host.raw.lastActiveAt = 1765780001234;
    host.raw.established = true;
    expect(channel.state).toBe("waiting");
    expect(channel.stateData).toEqual({ question: "继续？" });
    expect(channel.lastActiveAt).toBe(1765780001234);
    expect(channel.established).toBe(true);
  });

  test("类型兜底：未报过的属性读成声明类型的零值，stateData 非对象读成 {}", async () => {
    useChannel({
      channel: fakeChannel({
        address: undefined,
        established: undefined,
        state: undefined,
        stateData: null,
        lastActiveAt: undefined,
        stateSummary: undefined,
      }).raw,
    });
    const channel = await connectSidecarChannel();
    expect(channel.address).toBe("");
    expect(channel.established).toBe(false);
    expect(channel.state).toBe("");
    expect(channel.stateData).toEqual({});
    expect(channel.lastActiveAt).toBe(0);
    expect(channel.stateSummary).toBe("");

    useChannel({
      channel: fakeChannel({ address: 42, established: 1, state: 7, stateData: "opaque", lastActiveAt: "1765780000000", stateSummary: 3 }).raw,
    });
    const coerced = await connectSidecarChannel();
    expect(coerced.address).toBe("42");
    expect(coerced.established).toBe(true);
    expect(coerced.state).toBe("7");
    expect(coerced.stateData).toEqual({});
    expect(coerced.lastActiveAt).toBe(1765780000000);
    expect(coerced.stateSummary).toBe("3");
  });
});

describe("SidecarChannelClient 方法与事件", () => {
  test("establish / close 省略参数时显式传 {}（不给 QWebChannel 少参的调用形态留隐患），给参数则原样透传", async () => {
    const host = fakeChannel();
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    channel.establish();
    channel.establish({ cwd: "~/repo" });
    channel.close();
    channel.close({ graceMs: 0 });
    expect(host.calls).toEqual([
      ["establish", [{}]],
      ["establish", [{ cwd: "~/repo" }]],
      ["close", [{}]],
      ["close", [{ graceMs: 0 }]],
    ]);
    expect(Object.keys(host.calls[0][1][0] as object)).toEqual([]);
  });

  test("send 透传文本，空串直接返回不发", async () => {
    const host = fakeChannel();
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    channel.send('{"op":"prompt"}');
    channel.send("");
    channel.send(" ");
    expect(host.calls).toEqual([["send", ['{"op":"prompt"}']], ["send", [" "]]]);
  });

  test("on 按事件名订阅宿主信号：回调原样收到信号参数，退订后不再收", async () => {
    const host = fakeChannel();
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    const seen: Array<[ChannelEvent, unknown[]]> = [];
    const offs: Array<() => void> = [];
    const cases: Array<[ChannelEvent, unknown[]]> = [
      ["message", ["line-1"]],
      ["opened", []],
      ["openFailed", ["address taken"]],
      ["closed", []],
      ["exited", [1]],
      ["startFailed", ["spawn failed"]],
      ["pendingDropped", []],
      ["state", []],
    ];
    for (const [event] of cases) {
      offs.push(channel.on(event, (...args) => seen.push([event, args])));
    }
    for (const [event, args] of cases) {
      host.signals[SIGNAL_NAMES[event]].emit(...args);
    }
    expect(seen).toEqual(cases.map(([event, args]) => [event, args]));
    for (const off of offs) off();
    for (const [event, args] of cases) {
      host.signals[SIGNAL_NAMES[event]].emit(...args);
    }
    expect(seen).toHaveLength(cases.length);
    for (const signal of Object.values(host.signals)) expect(signal.connected).toBe(0);
  });

  test("state 事件无参：回调里读属性现值已是新值（宿主先更新属性再派发 NOTIFY）", async () => {
    const host = fakeChannel();
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    const seen: Array<[string, Record<string, unknown>]> = [];
    channel.on("state", () => seen.push([channel.state, channel.stateData]));
    host.raw.state = "running";
    host.raw.stateData = { turn: 1 };
    host.signals.stateChanged.emit();
    host.raw.state = "waiting";
    host.raw.stateData = { turn: 2 };
    host.signals.stateChanged.emit();
    expect(seen).toEqual([
      ["running", { turn: 1 }],
      ["waiting", { turn: 2 }],
    ]);
  });

  test("同一事件多份订阅各自独立", async () => {
    const host = fakeChannel();
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    const seenA: string[] = [];
    const seenB: string[] = [];
    const offA = channel.on("message", (text: string) => seenA.push(text));
    channel.on("message", (text: string) => seenB.push(text));
    host.signals.messageReceived.emit("a");
    offA();
    host.signals.messageReceived.emit("b");
    expect(seenA).toEqual(["a"]);
    expect(seenB).toEqual(["a", "b"]);
    expect(host.signals.messageReceived.connected).toBe(1);
  });

  test("宿主没有该事件对应的信号：订阅时点名信号抛错，不静默", async () => {
    const host = fakeChannel({ stateChanged: undefined });
    useChannel({ channel: host.raw });
    const channel = await connectSidecarChannel();
    expect(() => channel.on("state", () => {})).toThrow("频道对象没有 stateChanged 信号（state）");
    expect(() => channel.on("message", () => {})).not.toThrow();
  });
});

describe("页面视角：频道 + 信纸桥共用一条通道", () => {
  test("connectSheetBridge 与 connectSidecarChannel 共用同一次 QWebChannel 连接；信纸桥形状校验与 title 写回", async () => {
    let constructed = 0;
    const titleWrites: string[] = [];
    const sheetRaw: Record<string, unknown> = {
      dark: true,
      get title() {
        return "从宿主读";
      },
      set title(value: string) {
        titleWrites.push(value);
      },
      attached: false,
      attach(this: Record<string, unknown>) {
        this.attached = true;
      },
      notice() {},
      noticed: fakeSignal(),
      darkChanged: fakeSignal(),
    };
    const host = fakeChannel();
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = (_transport, onReady) => {
      constructed++;
      onReady({ objects: { channel: host.raw, sheet: sheetRaw } });
    };
    const channel = await connectSidecarChannel();
    const sheet = await connectSheetBridge();
    expect(constructed).toBe(1);
    expect(channel.address).toBe("session-1");
    expect(sheet.dark).toBe(true);
    expect(sheet.title).toBe("从宿主读");
    sheet.title = "Pi · 主会话";
    expect(titleWrites).toEqual(["Pi · 主会话"]);
    sheet.attach();
    expect(sheet.attached).toBe(true);

    // 形状校验：缺 notice 方法 / noticed 信号 → reject
    useChannel({ channel: host.raw, sheet: { ...sheetRaw, notice: undefined } });
    await expect(connectSheetBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
    useChannel({ channel: host.raw, sheet: { ...sheetRaw, noticed: {} } });
    await expect(connectSheetBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
  });
});
