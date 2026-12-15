/**
 * dev 降级两策略的正反例（§7.3，策略参数化、两应用语义各保现状）：
 * - transport-missing（pi-app 现状）：仅 transport 缺失时降级；transport 在
 *   时真实连接失败原样上报，绝不被假桥吞掉。
 * - dev-connect-failure（codespace-app 现状）：有 dev 夹具时任何连接失败
 *   都降级。
 * dev=null 模拟生产构建（无夹具，失败原样上报）；夹具自身失败也原样上报。
 *
 * 真桥两种来源都锁：channelId 形态（connectBridge 取裸对象 + adapt）与连接器
 * 函数形态（整条连接包在闭包里，产物原样返回——pi-app 的 connectHostBridge）。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { connectWithDevFallback } from "./dev-fallback";

/** 真桥裸对象与 dev 夹具产物同形（kind 区分来源）；adapt 只给真桥加标记 */
interface Bridge {
  kind: string;
  adapted?: boolean;
}
const REAL: Bridge = { kind: "real" };
const DEV: Bridge = { kind: "dev" };
const adapt = (raw: unknown): Bridge => ({ kind: (raw as Bridge).kind, adapted: true });

let constructed = 0;
let devCalls = 0;

function devFixture(): Promise<Bridge> {
  devCalls++;
  return Promise.resolve(DEV);
}

beforeEach(() => {
  constructed = 0;
  devCalls = 0;
  delete window.qt;
  window.QWebChannel = (_transport, onReady) => {
    constructed++;
    onReady({ objects: { thing: REAL } });
  };
});

describe("transport-missing（pi-app 语义）", () => {
  test("transport 在：走真桥，dev 夹具不被调用", async () => {
    window.qt = { webChannelTransport: {} };
    const bridge = await connectWithDevFallback("thing", devFixture, "transport-missing");
    expect(bridge).toBe(REAL);
    expect(devCalls).toBe(0);
    expect(constructed).toBe(1);
  });

  test("transport 在但构造失败：原样上报，绝不被假桥吞掉", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = () => {
      throw new Error("通道构造失败");
    };
    await expect(connectWithDevFallback("thing", devFixture, "transport-missing")).rejects.toThrow("通道构造失败");
    expect(devCalls).toBe(0);
  });

  test("transport 在但通道里没有对象：同样不吞", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = (_transport, onReady) => {
      constructed++;
      onReady({ objects: {} });
    };
    await expect(connectWithDevFallback("thing", devFixture, "transport-missing")).rejects.toThrow("通道里没有 thing 对象");
    expect(devCalls).toBe(0);
  });

  test("transport 缺失 + dev 夹具：走假桥，不构造 QWebChannel", async () => {
    const bridge = await connectWithDevFallback("thing", devFixture, "transport-missing");
    expect(bridge).toBe(DEV);
    expect(devCalls).toBe(1);
    expect(constructed).toBe(0);
  });

  test("transport 缺失 + 无夹具（生产）：异步 reject 而非同步抛", async () => {
    const promise = connectWithDevFallback<Bridge>("thing", null, "transport-missing");
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toThrow("qt.webChannelTransport 不存在");
    expect(devCalls).toBe(0);
  });

  test("dev 夹具自身失败：原样上报", async () => {
    const failing = () => Promise.reject(new Error("开发夹具没连上"));
    await expect(connectWithDevFallback<Bridge>("thing", failing, "transport-missing")).rejects.toThrow("开发夹具没连上");
  });

  test("adapt 只作用于真桥裸对象；dev 产物原样返回", async () => {
    window.qt = { webChannelTransport: {} };
    const real = await connectWithDevFallback("thing", devFixture, "transport-missing", adapt);
    expect(real).toEqual({ kind: "real", adapted: true });
    delete window.qt;
    const dev = await connectWithDevFallback("thing", devFixture, "transport-missing", adapt);
    expect(dev).toBe(DEV);
  });
});

/** 连接器函数形态：降级裁决与 channelId 形态同一套，只是真桥由闭包整条给出 */
describe("连接器函数形态", () => {
  function connector(): Promise<Bridge> {
    return connectWithDevFallback<Bridge>("thing", null, "transport-missing", adapt);
  }

  test("transport 在：连接器产物原样返回（含它自己的适配），dev 夹具不被调用", async () => {
    window.qt = { webChannelTransport: {} };
    const bridge = await connectWithDevFallback(connector, devFixture, "transport-missing");
    expect(bridge).toEqual({ kind: "real", adapted: true });
    expect(devCalls).toBe(0);
  });

  test("transport 在但连接器失败：原样上报，绝不被假桥吞掉", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = () => {
      throw new Error("通道构造失败");
    };
    await expect(connectWithDevFallback(connector, devFixture, "transport-missing")).rejects.toThrow("通道构造失败");
    expect(devCalls).toBe(0);
  });

  test("transport 缺失 + dev 夹具：连接器根本不跑，走假桥", async () => {
    let ran = false;
    const bridge = await connectWithDevFallback(
      async () => {
        ran = true;
        return REAL;
      },
      devFixture,
      "transport-missing",
    );
    expect(bridge).toBe(DEV);
    expect(ran).toBe(false);
  });

  test("transport 缺失 + 无夹具（生产）：连接器异步 reject 而非同步抛", async () => {
    const promise = connectWithDevFallback<Bridge>(connector, null, "transport-missing");
    expect(promise).toBeInstanceOf(Promise);
    await expect(promise).rejects.toThrow("qt.webChannelTransport 不存在");
  });

  test("dev-connect-failure：连接器任何失败都降级", async () => {
    window.qt = { webChannelTransport: {} };
    const bridge = await connectWithDevFallback(
      () => Promise.reject(new Error("通道里没有形状完整的 channel 对象")),
      devFixture,
      "dev-connect-failure",
    );
    expect(bridge).toBe(DEV);
    expect(devCalls).toBe(1);
  });
});

describe("dev-connect-failure（codespace-app 语义）", () => {
  test("真桥成功：走真桥，dev 夹具不被调用", async () => {
    window.qt = { webChannelTransport: {} };
    const bridge = await connectWithDevFallback("thing", devFixture, "dev-connect-failure");
    expect(bridge).toBe(REAL);
    expect(devCalls).toBe(0);
    expect(constructed).toBe(1);
  });

  test("transport 缺失 + dev 夹具：连接失败降级到假桥", async () => {
    const bridge = await connectWithDevFallback("thing", devFixture, "dev-connect-failure");
    expect(bridge).toBe(DEV);
    expect(devCalls).toBe(1);
    expect(constructed).toBe(0);
  });

  test("构造失败 + dev 夹具：同样降级（与 transport-missing 的分野）", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = () => {
      throw new Error("通道构造失败");
    };
    const bridge = await connectWithDevFallback("thing", devFixture, "dev-connect-failure");
    expect(bridge).toBe(DEV);
    expect(devCalls).toBe(1);
  });

  test("通道里没有对象 + dev 夹具：同样降级", async () => {
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = (_transport, onReady) => {
      constructed++;
      onReady({ objects: {} });
    };
    const bridge = await connectWithDevFallback("thing", devFixture, "dev-connect-failure");
    expect(bridge).toBe(DEV);
    expect(devCalls).toBe(1);
  });

  test("失败 + 无夹具（生产）：原始错误原样重抛", async () => {
    await expect(connectWithDevFallback<Bridge>("thing", null, "dev-connect-failure")).rejects.toThrow("qt.webChannelTransport 不存在");
    window.qt = { webChannelTransport: {} };
    window.QWebChannel = () => {
      throw new Error("通道构造失败");
    };
    await expect(connectWithDevFallback<Bridge>("thing", null, "dev-connect-failure")).rejects.toThrow("通道构造失败");
    expect(devCalls).toBe(0);
  });

  test("dev 夹具自身失败：上报夹具的错误（不是原始连接错误）", async () => {
    const failing = () => Promise.reject(new Error("开发夹具没连上"));
    await expect(connectWithDevFallback<Bridge>("thing", failing, "dev-connect-failure")).rejects.toThrow("开发夹具没连上");
  });

  test("adapt 只作用于真桥裸对象；dev 产物原样返回", async () => {
    window.qt = { webChannelTransport: {} };
    const real = await connectWithDevFallback("thing", devFixture, "dev-connect-failure", adapt);
    expect(real).toEqual({ kind: "real", adapted: true });
    delete window.qt;
    const dev = await connectWithDevFallback("thing", devFixture, "dev-connect-failure", adapt);
    expect(dev).toBe(DEV);
  });
});