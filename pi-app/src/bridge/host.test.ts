/**
 * 宿主桥（connectHostBridge）的适配面：通道里放假的频道对象与信纸桥对象
 * （宿主 SidecarChannel / SheetBridge 的页面侧裸形状），锁住 Pi 自己的推导——
 * 连接次序（attach 先于 establish）、会话身份 = 频道地址、装载播报只画本次
 * 绑定 / 事实订阅即得现值、starting 的合成条件、退出与失败信号的映射、主题
 * 与标题归信纸桥、注意力与跳转通知。连接机制本身（缓存、注入、形状判据）在
 * web-sdk / plugin-shell 各自的测试里，这里不重复。
 *
 * bun 同进程并行跑测试文件、共享全局 window：离开本文件时把通道现场还原
 * （shell.test.ts 同款纪律）。
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connectHostBridge } from "./host";
import type { BootProgress, BootState } from "./types";

/** 假信号：记录 connect/disconnect 的回调，emit 原样派发全部参数 */
function fakeSignal() {
  const handlers: Array<(...args: unknown[]) => void> = [];
  return {
    connect(fn: (...args: unknown[]) => void) {
      handlers.push(fn);
    },
    disconnect(fn: (...args: unknown[]) => void) {
      const index = handlers.indexOf(fn);
      if (index === -1) throw new Error("对象已随通道销毁");
      handlers.splice(index, 1);
    },
    emit(...args: unknown[]) {
      for (const fn of [...handlers]) fn(...args);
    },
    get connected() {
      return handlers.length;
    },
  };
}

const MODELS: BootProgress = { phase: "models", providers: ["anthropic"], models: 3, elapsedMs: 12 };
const RESOURCES: BootProgress = {
  phase: "resources",
  contextFiles: ["/tmp/workdir/AGENTS.md"],
  skills: ["alpha"],
  skillWarnings: [],
  extensions: [],
  extensionErrors: [],
  trusted: true,
  tools: ["read", "write"],
  mcps: [],
  subagents: [],
  elapsedMs: 128,
};

/** 宿主 SidecarChannel 的页面侧裸对象：属性存现值、方法记调用、八个信号可 emit */
function fakeChannel(overrides: Record<string, unknown> = {}) {
  const calls: Array<[string, unknown[]]> = [];
  const signals = {
    messageReceived: fakeSignal(),
    opened: fakeSignal(),
    openFailed: fakeSignal(),
    closed: fakeSignal(),
    exited: fakeSignal(),
    startFailed: fakeSignal(),
    pendingDropped: fakeSignal(),
    stateChanged: fakeSignal(),
  };
  const raw: Record<string, unknown> = {
    address: "11111111-2222-3333-4444-555555555555",
    established: false,
    state: "",
    stateData: {},
    lastActiveAt: 0,
    stateSummary: "",
    send(this: Record<string, unknown>, text: string) {
      calls.push(["send", [text]]);
      void this;
    },
    establish(...args: unknown[]) {
      calls.push(["establish", args]);
    },
    close(...args: unknown[]) {
      calls.push(["close", args]);
    },
    ...signals,
    ...overrides,
  };
  /** 一次 channel.state 报告：属性先更新（QWebChannel 语义），再派发无参 stateChanged */
  const report = (state: string, data: Record<string, unknown>) => {
    raw.state = state;
    raw.stateData = data;
    signals.stateChanged.emit();
  };
  return { raw, calls, ...signals, report };
}

/** 宿主 SheetBridge 的页面侧裸对象：attach 记调用次序，title 可写 */
function fakeSheetBridge(options: { onAttach?: () => void } = {}) {
  const calls: Array<[string, unknown[]]> = [];
  const noticed = fakeSignal();
  const darkChanged = fakeSignal();
  let title = "";
  const raw: Record<string, unknown> = {
    dark: false,
    get title() {
      return title;
    },
    set title(value: string) {
      title = value;
    },
    attached: false,
    pageState: "",
    attach() {
      calls.push(["attach", []]);
      raw.attached = true;
      options.onAttach?.();
    },
    notice(name: string, data: Record<string, unknown>) {
      calls.push(["notice", [name, data]]);
    },
    noticed,
    darkChanged,
  };
  return { raw, calls, noticed, darkChanged };
}

/** 通道对象表共用一条连接：每用例新铸 transport 让 connectChannel 重连 */
function useChannel(objects: Record<string, unknown>): void {
  window.qt = { webChannelTransport: {} };
  window.QWebChannel = (_transport, onReady) => onReady({ objects });
}

const realQWebChannel = window.QWebChannel;

beforeEach(() => {
  delete window.qt;
  window.QWebChannel = undefined;
});

afterEach(() => {
  if (realQWebChannel) window.QWebChannel = realQWebChannel;
  else delete window.QWebChannel;
  delete window.qt;
});

describe("连接次序与身份", () => {
  test("attach 先于 establish；establish 省略参数（复用 sheet 开频道时的 cwd）", async () => {
    const order: string[] = [];
    const sheet = fakeSheetBridge({ onAttach: () => order.push("attach") });
    const channel = fakeChannel({
      establish(...args: unknown[]) {
        order.push("establish");
        expect(args).toEqual([{}]);
      },
    });
    useChannel({ channel: channel.raw, sheet: sheet.raw });
    await connectHostBridge();
    expect(order).toEqual(["attach", "establish"]);
  });

  test("sessionId 是频道地址；send 透传、onLine 收 messageReceived 的文本；dark 读信纸桥", async () => {
    const channel = fakeChannel({ address: "captain-1/run-2" });
    const sheet = fakeSheetBridge();
    useChannel({ channel: channel.raw, sheet: sheet.raw });
    const bridge = await connectHostBridge();
    const seen: string[] = [];
    const off = bridge.onLine((line) => seen.push(line));
    bridge.send('{"type":"get_state"}');
    channel.messageReceived.emit('{"type":"response"}');
    off();
    channel.messageReceived.emit("late");
    expect(bridge.sessionId).toBe("captain-1/run-2");
    expect(channel.calls).toEqual([["establish", [{}]], ["send", ['{"type":"get_state"}']]]);
    expect(seen).toEqual(['{"type":"response"}']);
    expect(channel.messageReceived.connected).toBe(0);
    expect(bridge.dark).toBe(false);
    sheet.raw.dark = true;
    expect(bridge.dark).toBe(true);
  });

  test("通道里没有频道对象 / 信纸桥：reject（调用方降级），不 attach 不 establish", async () => {
    const sheet = fakeSheetBridge();
    useChannel({ sheet: sheet.raw });
    await expect(connectHostBridge()).rejects.toThrow("通道里没有形状完整的 channel 对象");
    const channel = fakeChannel();
    useChannel({ channel: channel.raw });
    await expect(connectHostBridge()).rejects.toThrow("通道里没有形状完整的 sheet 对象");
    expect(sheet.calls).toEqual([]);
    expect(channel.calls).toEqual([]);
  });
});

describe("退出与失败信号", () => {
  test("exited(code) 与 startFailed()（按 -1）→ onBackendExited；退订两路都摘", async () => {
    const channel = fakeChannel();
    useChannel({ channel: channel.raw, sheet: fakeSheetBridge().raw });
    const bridge = await connectHostBridge();
    const seen: number[] = [];
    const off = bridge.onBackendExited((code) => seen.push(code));
    channel.exited.emit(9);
    channel.exited.emit(0);
    channel.startFailed.emit("登录环境解析失败");
    off();
    channel.exited.emit(1);
    channel.startFailed.emit();
    expect(seen).toEqual([9, 0, -1]);
    // 退订只摘本回调：exited / startFailed 上还留着桥内「已发过 open」复位的
    // 那条订阅（connectHostBridge 挂的），所以连接数恒为 1
    expect(channel.exited.connected).toBe(1);
    expect(channel.startFailed.connected).toBe(1);
  });

  test("后端退出/启动失败/open 失败后下一条发送先 establish 再 send（同旧宿主 m_openSent）；等 ack 期间不重复", async () => {
    const channel = fakeChannel({ established: true });
    useChannel({ channel: channel.raw, sheet: fakeSheetBridge().raw });
    const bridge = await connectHostBridge();
    // 冷启绑定已 establish 过一次（[{}]，复用 sheet 的 cwd）：当下发送不再补
    channel.calls.length = 0;
    bridge.send('{"type":"get_state"}');
    expect(channel.calls).toEqual([["send", ['{"type":"get_state"}']]]);

    // 空闲回收（exited(0)）：下一条发送先重新 establish 再 send；ack 未到（等
    // opened）期间的第二条发送不重复 establish
    channel.calls.length = 0;
    channel.exited.emit(0);
    bridge.send('{"type":"prompt"}');
    bridge.send('{"type":"peek"}');
    expect(channel.calls).toEqual([
      ["establish", [{}]],
      ["send", ['{"type":"prompt"}']],
      ["send", ['{"type":"peek"}']],
    ]);

    // open 失败复位：重试的发送再 establish 一次
    channel.calls.length = 0;
    channel.openFailed.emit("cwd 不存在");
    bridge.send('{"type":"retry"}');
    expect(channel.calls).toEqual([
      ["establish", [{}]],
      ["send", ['{"type":"retry"}']],
    ]);

    // 启动失败复位：同样先 establish
    channel.calls.length = 0;
    channel.startFailed.emit("no program");
    bridge.send('{"type":"retry-2"}');
    expect(channel.calls).toEqual([
      ["establish", [{}]],
      ["send", ['{"type":"retry-2"}']],
    ]);

    // opened 置位：exited 复位之后先收到 opened（迟到的 ack），发送不再补 establish
    channel.calls.length = 0;
    channel.exited.emit(0);
    channel.opened.emit();
    bridge.send('{"type":"x"}');
    expect(channel.calls).toEqual([["send", ['{"type":"x"}']]]);
  });

  test("openFailed(reason) → onOpenFailed（非串转字符串）；pendingDropped → onPendingDropped", async () => {
    const channel = fakeChannel();
    useChannel({ channel: channel.raw, sheet: fakeSheetBridge().raw });
    const bridge = await connectHostBridge();
    const reasons: string[] = [];
    let dropped = 0;
    bridge.onOpenFailed((reason) => reasons.push(reason));
    bridge.onPendingDropped(() => {
      dropped += 1;
    });
    channel.openFailed.emit("cwd 不存在");
    channel.openFailed.emit(42);
    channel.pendingDropped.emit();
    expect(reasons).toEqual(["cwd 不存在", "42"]);
    expect(dropped).toBe(1);
  });
});

describe("装载播报（只画本次绑定）与装载事实（订阅即得现值）", () => {
  test("onBootProgress 只收订阅后的 loading + data.boot；订阅前的现值不回放，非 loading 不调", async () => {
    const channel = fakeChannel({ established: true });
    useChannel({ channel: channel.raw, sheet: fakeSheetBridge().raw });
    const bridge = await connectHostBridge();
    // 热重开：绑定前频道已持有上一轮装载的保留值（ready 态里 data.boot 仍在）
    channel.report("ready", { boot: RESOURCES, live: { running: false } });
    const live: BootState[] = [];
    const off = bridge.onBootProgress((state) => live.push(state));
    channel.report("loading", { boot: MODELS });
    // loading 但没有 boot 载荷：不算阶段
    channel.report("loading", {});
    // 运行态报告带着保留的 boot：不是装载，活流不收
    channel.report("running", { boot: MODELS, live: { running: true } });
    channel.report("loading", { boot: RESOURCES });
    off();
    channel.report("loading", { boot: MODELS });
    expect(live).toEqual([MODELS, RESOURCES]);
    expect(channel.stateChanged.connected).toBe(0);
  });

  test("starting 的合成：频道未开且未报过状态才合成，每座桥一次；已开或报过状态的不合成", async () => {
    const cold = fakeChannel();
    useChannel({ channel: cold.raw, sheet: fakeSheetBridge().raw });
    const coldBridge = await connectHostBridge();
    const live: BootState[] = [];
    coldBridge.onBootProgress((state) => live.push(state));
    // 第二个订阅者不再收合成（一次绑定只播一次）
    const second: BootState[] = [];
    coldBridge.onBootProgress((state) => second.push(state));
    cold.report("loading", { boot: MODELS });
    expect(live).toEqual([{ phase: "starting" }, MODELS]);
    expect(second).toEqual([MODELS]);

    // 已开（热重开命中活 runtime，幂等 open 没有装载）
    const opened = fakeChannel({ established: true });
    useChannel({ channel: opened.raw, sheet: fakeSheetBridge().raw });
    const openedLive: BootState[] = [];
    (await connectHostBridge()).onBootProgress((state) => openedLive.push(state));
    // 报过状态（后端休眠退出后频道保留旧值）
    const stale = fakeChannel();
    stale.report("ready", {});
    useChannel({ channel: stale.raw, sheet: fakeSheetBridge().raw });
    const staleLive: BootState[] = [];
    (await connectHostBridge()).onBootProgress((state) => staleLive.push(state));
    expect(openedLive).toEqual([]);
    expect(staleLive).toEqual([]);
  });

  test("onBootFacts：订阅即得 data.boot 现值，之后每次 state 事件重读（运行态报告也重报）；boot 不在场不调", async () => {
    const channel = fakeChannel({ established: true });
    useChannel({ channel: channel.raw, sheet: fakeSheetBridge().raw });
    const bridge = await connectHostBridge();
    const facts: BootProgress[] = [];
    bridge.onBootFacts((state) => facts.push(state));
    expect(facts).toEqual([]); // 还没装载过：不在场不调
    channel.report("loading", { boot: MODELS });
    channel.report("running", { boot: MODELS, live: { running: true } });
    channel.report("loading", { boot: RESOURCES });
    // error 报告（最后一轮失败）也带着保留的 boot：data.boot 跨休眠保留
    channel.report("error", { boot: RESOURCES, live: { lastTurnFailed: true } });
    expect(facts).toEqual([MODELS, MODELS, RESOURCES, RESOURCES]);
    // 晚连：订阅即得现值（热重开读保留值）
    const late: BootProgress[] = [];
    bridge.onBootFacts((state) => late.push(state));
    expect(late).toEqual([RESOURCES]);
  });

  test("合成的 starting 不进事实流（事实只认线上载荷）", async () => {
    const channel = fakeChannel();
    useChannel({ channel: channel.raw, sheet: fakeSheetBridge().raw });
    const bridge = await connectHostBridge();
    const facts: BootProgress[] = [];
    bridge.onBootFacts((state) => facts.push(state));
    expect(facts).toEqual([]);
  });
});

describe("信纸桥：主题、标题与宿主通知", () => {
  test("onDarkChanged 是无参信号，回调读 dark 现值；reportTitle 写信纸桥的 title", async () => {
    const sheet = fakeSheetBridge();
    useChannel({ channel: fakeChannel().raw, sheet: sheet.raw });
    const bridge = await connectHostBridge();
    const seen: boolean[] = [];
    bridge.onDarkChanged((dark) => seen.push(dark));
    sheet.raw.dark = true;
    sheet.darkChanged.emit();
    sheet.raw.dark = false;
    sheet.darkChanged.emit();
    bridge.reportTitle("Pi · 主会话");
    expect(seen).toEqual([true, false]);
    expect(sheet.raw.title).toBe("Pi · 主会话");
  });

  test("loadPageState / savePageState 映射信纸桥的 pageState（读现值、赋值写回）", async () => {
    const sheet = fakeSheetBridge();
    sheet.raw.pageState = '{"v":1,"draft":"旧的"}';
    useChannel({ channel: fakeChannel().raw, sheet: sheet.raw });
    const bridge = await connectHostBridge();
    expect(bridge.loadPageState()).toBe('{"v":1,"draft":"旧的"}');
    bridge.savePageState('{"v":1}');
    expect(sheet.raw.pageState).toBe('{"v":1}');
    expect(bridge.loadPageState()).toBe('{"v":1}');
  });

  test("steer.notificationReply 的 data.text → onNotificationReply；其它通知 / 缺 text / 非串不派发；退订后不再收", async () => {
    const sheet = fakeSheetBridge();
    useChannel({ channel: fakeChannel().raw, sheet: sheet.raw });
    const bridge = await connectHostBridge();
    const replies: string[] = [];
    const offReply = bridge.onNotificationReply((text) => replies.push(text));
    sheet.noticed.emit("steer.notificationReply", { text: "继续" });
    // 原样交付：不 trim、不丢空串（空/空白语义由页面裁决）
    sheet.noticed.emit("steer.notificationReply", { text: "  带空白  " });
    sheet.noticed.emit("steer.notificationReply", { text: "" });
    // 其它通知、data 缺 text、text 非字符串：不派发
    sheet.noticed.emit("steer.jumpToPending", { text: "不该走这条" });
    sheet.noticed.emit("steer.somethingElse", { text: "继续" });
    sheet.noticed.emit("steer.notificationReply", {});
    sheet.noticed.emit("steer.notificationReply", { text: 42 });
    sheet.noticed.emit("steer.notificationReply", { text: null });
    offReply();
    sheet.noticed.emit("steer.notificationReply", { text: "退了" });
    expect(replies).toEqual(["继续", "  带空白  ", ""]);
    expect(sheet.noticed.connected).toBe(1);
  });

  test("steer.jumpToPending → onAskJump；别的通知不派发（含已移除的 steer.attention）", async () => {
    const sheet = fakeSheetBridge();
    useChannel({ channel: fakeChannel().raw, sheet: sheet.raw });
    const bridge = await connectHostBridge();
    let jumps = 0;
    const offJump = bridge.onAskJump(() => {
      jumps += 1;
    });
    sheet.noticed.emit("steer.attention", { sheetId: "session:abc", address: "abc", title: "会话甲" });
    sheet.noticed.emit("steer.jumpToPending", {});
    sheet.noticed.emit("steer.somethingElse", { address: "x" });
    offJump();
    sheet.noticed.emit("steer.jumpToPending", {});
    expect(jumps).toBe(1);
  });

  test("通知的派发先于 attach 挂好：attach 触发的补投（经 transport 异步到达）订阅者收得到", async () => {
    // 宿主在 attach 时 flushNotices（WebAppSheet onAttachedChanged）：模拟
    // transport 的一拍延迟——页面 attach 后立刻订阅，补投的跳转不漏
    const sheet = fakeSheetBridge({
      onAttach: () => {
        setTimeout(() => sheet.noticed.emit("steer.jumpToPending", {}), 0);
      },
    });
    useChannel({ channel: fakeChannel().raw, sheet: sheet.raw });
    const bridge = await connectHostBridge();
    let jumps = 0;
    bridge.onAskJump(() => {
      jumps += 1;
    });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(jumps).toBe(1);
  });
});
