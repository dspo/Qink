/**
 * connectChannel 的缓存语义（按 transport 身份键控）：同一 transport 只构造
 * 一次 QWebChannel，会话桥与外壳桥共用这次连接；transport 换了重连，不复用
 * 旧对象表；连接失败清空缓存可重试，且只清自己那份。每次构造返回带序号的
 * 新对象表，用例靠序号与构造计数断言「共用」还是「重连」。
 * （连接用例自 pi-app/src/bridge/qwebchannel.test.ts 迁入——连接机制统一
 * 进 web-sdk；另锁 connectBridge 取对象、subscribe 订阅退订、脚本按需注入。）
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { connectBridge, connectChannel, subscribe, type QtSignal } from "./qwebchannel";

let constructed = 0;

beforeEach(() => {
  constructed = 0;
  delete window.qt;
  window.QWebChannel = (_transport, onReady) => {
    constructed++;
    onReady({ objects: { seq: constructed } });
  };
});

describe("connectChannel 缓存", () => {
  test("同一 transport 只构造一次 QWebChannel，多次调用共用对象表", async () => {
    window.qt = { webChannelTransport: {} };
    const first = await connectChannel();
    const second = await connectChannel();
    expect(constructed).toBe(1);
    expect(second).toBe(first);
    expect(first.seq).toBe(1);
  });

  test("transport 换了重新构造，不复用旧对象表", async () => {
    window.qt = { webChannelTransport: {} };
    const first = await connectChannel();
    window.qt = { webChannelTransport: {} };
    const second = await connectChannel();
    expect(constructed).toBe(2);
    expect(first.seq).toBe(1);
    expect(second.seq).toBe(2);
  });

  test("不在 Qt 宿主里（没有 transport）：失败清缓存，补上后重试成功", async () => {
    await expect(connectChannel()).rejects.toThrow("qt.webChannelTransport");
    window.qt = { webChannelTransport: {} };
    const table = await connectChannel();
    expect(constructed).toBe(1);
    expect(table.seq).toBe(1);
  });

  test("构造失败后同一 transport 可重试（缓存只清自己这份）", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = () => {
      throw new Error("通道构造失败");
    };
    await expect(connectChannel()).rejects.toThrow("通道构造失败");
    window.QWebChannel = (_transport, onReady) => {
      constructed++;
      onReady({ objects: { seq: constructed } });
    };
    const table = await connectChannel();
    expect(constructed).toBe(1);
    expect(table.seq).toBe(1);
  });
});

describe("connectBridge 取对象包成 typed", () => {
  test("对象在：不带 adapt 返回裸对象，带 adapt 包成应用专有面", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = (_transport, onReady) => {
      constructed++;
      onReady({ objects: { piSession: { marker: "raw" } } });
    };
    const raw = await connectBridge<{ marker: string }>("piSession");
    expect(raw.marker).toBe("raw");
    const adapted = await connectBridge("piSession", (value) => ({ wrapped: (value as { marker: string }).marker }));
    expect(adapted.wrapped).toBe("raw");
    // 同一 transport 共用通道：adapt 不触发重连
    expect(constructed).toBe(1);
  });

  test("通道里没有该对象：reject，错误信息点名对象 id", async () => {
    window.qt = { webChannelTransport: {} };
    await expect(connectBridge("piSession")).rejects.toThrow("通道里没有 piSession 对象");
    await expect(connectBridge("codespace")).rejects.toThrow("通道里没有 codespace 对象");
  });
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

describe("subscribe 信号订阅退订", () => {
  test("回调原样收到全部信号参数（单参与双参信号同一入口），退订后不再收", () => {
    const signal = fakeSignal();
    const seen: unknown[][] = [];
    const off = subscribe(signal, (...args) => seen.push(args));
    signal.emit("line-1");
    signal.emit("session-1", "标题");
    expect(seen).toEqual([["line-1"], ["session-1", "标题"]]);
    off();
    signal.emit("line-2");
    expect(seen).toHaveLength(2);
    expect(signal.connected).toBe(0);
  });

  test("同一信号多份订阅各自独立：退订一份不影响另一份", () => {
    const signal = fakeSignal();
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    const offA = subscribe(signal, (first) => seenA.push(first));
    subscribe(signal, (first) => seenB.push(first));
    signal.emit(1);
    offA();
    signal.emit(2);
    expect(seenA).toEqual([1]);
    expect(seenB).toEqual([1, 2]);
    expect(signal.connected).toBe(1);
  });

  test("退订失败（对象已随通道销毁）等价于已退订，不抛", () => {
    const destroyed: QtSignal = {
      connect: () => {},
      disconnect: () => {
        throw new Error("对象已销毁");
      },
    };
    const off = subscribe(destroyed, () => {});
    expect(() => off()).not.toThrow();
  });
});

describe("qwebchannel.js 按需注入", () => {
  const realAppend = document.head.appendChild;

  afterEach(() => {
    document.head.appendChild = realAppend;
    delete window.QWebChannel;
    delete window.qt;
  });

  test("加载失败 reject 并清加载缓存；补上后重试重新注入并连接成功", async () => {
    // 外层 beforeEach 预置了 QWebChannel（快捷路径）；注入用例自己摘掉
    delete window.QWebChannel;
    window.qt = { webChannelTransport: {} };
    const srcs: Array<string | null> = [];
    let fail = true;
    // 接管 script 插入：不真加载 qrc 资源，按旗标模拟加载失败/成功。
    // 事件异步派发（微任务）——与浏览器一致；同步派发会赶在 loading ??=
    // 赋值落地前清缓存，夹具失真
    document.head.appendChild = ((node: Node) => {
      const script = node as HTMLScriptElement;
      srcs.push(script.getAttribute("src"));
      queueMicrotask(() => {
        if (fail) {
          script.onerror?.(new Event("error"));
        } else {
          window.QWebChannel = (_transport, onReady) => {
            constructed++;
            onReady({ objects: { seq: constructed } });
          };
          script.onload?.(new Event("load"));
        }
      });
      return node;
    }) as typeof document.head.appendChild;
    await expect(connectChannel()).rejects.toThrow("qwebchannel.js 加载失败（不在 Qt 宿主里）");
    fail = false;
    const table = await connectChannel();
    expect(table.seq).toBe(1);
    expect(srcs).toEqual(["qrc:///qtwebchannel/qwebchannel.js", "qrc:///qtwebchannel/qwebchannel.js"]);
  });
});