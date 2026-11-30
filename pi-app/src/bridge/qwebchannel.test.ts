/**
 * connectChannel 的缓存语义（按 transport 身份键控）：同一 transport 只构造
 * 一次 QWebChannel，会话桥与外壳桥共用这次连接；transport 换了重连，不复用
 * 旧对象表；连接失败清空缓存可重试，且只清自己那份。每次构造返回带序号的
 * 新对象表，用例靠序号与构造计数断言「共用」还是「重连」。
 */
import { beforeEach, describe, expect, test } from "bun:test";
import { connectChannel } from "./qwebchannel";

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