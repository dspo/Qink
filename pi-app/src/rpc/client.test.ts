/**
 * RPC 客户端的单测：命令 id 配对、按形状分流、界面应答、失败信号的传导。
 */
import { describe, expect, test } from "bun:test";
import { RpcClient, RpcFailure, type RpcTransport } from "./client";

/** 记录发出去的行；测试用它手工回注应答/事件 */
class RecordingTransport implements RpcTransport {
  readonly lines: string[] = [];

  send(line: string): void {
    this.lines.push(line);
  }

  lastCommand(): { id: string; type: string } {
    return JSON.parse(this.lines[this.lines.length - 1]!);
  }
}

function harness() {
  const transport = new RecordingTransport();
  const events: unknown[] = [];
  const uiRequests: unknown[] = [];
  const client = new RpcClient(transport, {
    onEvent: (event) => events.push(event),
    onUiRequest: (request) => uiRequests.push(request),
  });
  return { transport, events, uiRequests, client };
}

describe("命令与应答", () => {
  test("每条命令补上字符串 id，应答按 id 配对", async () => {
    const { transport, client } = harness();
    const first = client.request({ type: "get_state" });
    const second = client.request({ type: "get_entries" });
    expect(transport.lines.length).toBe(2);
    expect(JSON.parse(transport.lines[0]!).id).toBe("1");
    expect(JSON.parse(transport.lines[1]!).id).toBe("2");

    transport.lines.length = 0;
    client.handleLine(
      JSON.stringify({ id: "2", type: "response", command: "get_entries", success: true, data: { entries: [], leafId: null } }),
    );
    await expect(second).resolves.toMatchObject({ command: "get_entries" });
    // first 仍未决
    expect(transport.lines.length).toBe(0);
    client.handleLine(JSON.stringify({ id: "1", type: "response", command: "get_state", success: true, data: {} }));
    await expect(first).resolves.toMatchObject({ command: "get_state" });
  });

  test("自带 id 的命令沿用那个 id", async () => {
    const { transport, client } = harness();
    const pending = client.request({ id: "custom-7", type: "abort" });
    expect(transport.lastCommand().id).toBe("custom-7");
    client.handleLine(JSON.stringify({ id: "custom-7", type: "response", command: "abort", success: true }));
    await expect(pending).resolves.toMatchObject({ command: "abort" });
  });

  test("success:false 的应答把命令显式失败", async () => {
    const { transport, client } = harness();
    const pending = client.request({ type: "prompt", message: "hi" });
    client.handleLine(JSON.stringify({ id: "1", type: "response", command: "prompt", success: false, error: "没有凭据" }));
    try {
      await pending;
      throw new Error("应当失败");
    } catch (failure) {
      expect(failure).toBeInstanceOf(RpcFailure);
      expect((failure as RpcFailure).message).toBe("没有凭据");
    }
  });

  test("重复与来历不明的应答不影响管道", async () => {
    const { transport, client } = harness();
    const pending = client.request({ type: "get_state" });
    client.handleLine(JSON.stringify({ id: "99", type: "response", command: "get_state", success: true, data: {} }));
    client.handleLine(JSON.stringify({ type: "response", command: "get_state", success: true, data: {} }));
    client.handleLine(JSON.stringify({ id: "1", type: "response", command: "get_state", success: true, data: {} }));
    client.handleLine(JSON.stringify({ id: "1", type: "response", command: "get_state", success: true, data: {} }));
    await expect(pending).resolves.toMatchObject({ id: "1" });
  });
});

describe("按形状分流", () => {
  test("extension_ui_request 走 onUiRequest，事件走 onEvent", () => {
    const { transport, client, events, uiRequests } = harness();
    client.handleLine(JSON.stringify({ type: "turn_start" }));
    client.handleLine(
      JSON.stringify({ type: "extension_ui_request", id: "u1", method: "select", title: "审批", options: ["允许一次", "始终允许", "拒绝"] }),
    );
    expect(events).toEqual([{ type: "turn_start" }]);
    expect(uiRequests).toEqual([{ type: "extension_ui_request", id: "u1", method: "select", title: "审批", options: ["允许一次", "始终允许", "拒绝"] }]);
    expect(transport.lines.length).toBe(0);
  });

  test("畸形行与未知类型不报错", () => {
    const { client, events, uiRequests } = harness();
    expect(() => client.handleLine("这不是 JSON")).not.toThrow();
    expect(() => client.handleLine("42")).not.toThrow();
    expect(() => client.handleLine(JSON.stringify({ type: "future_frame", payload: {} }))).not.toThrow();
    expect(() => client.handleLine(JSON.stringify({ noType: true }))).not.toThrow();
    expect(events).toEqual([{ type: "future_frame", payload: {} }]); // future_frame 作为事件透传，由上层忽略；无形状的行被丢弃
    expect(uiRequests.length).toBe(0);
  });
});

describe("界面应答与失败信号", () => {
  test("respondUi 原样送出 extension_ui_response", () => {
    const { transport, client } = harness();
    client.respondUi({ type: "extension_ui_response", id: "u1", value: "允许一次" });
    client.respondUi({ type: "extension_ui_response", id: "u2", cancelled: true });
    expect(JSON.parse(transport.lines[0]!)).toEqual({ type: "extension_ui_response", id: "u1", value: "允许一次" });
    expect(JSON.parse(transport.lines[1]!)).toEqual({ type: "extension_ui_response", id: "u2", cancelled: true });
  });

  test("三个失败信号等价的 failPending 让全部未决命令失败", async () => {
    const { client } = harness();
    const a = client.request({ type: "get_state" });
    const b = client.request({ type: "get_entries" });
    client.failPending("backendExited", "后端进程退出（exitCode 9）");
    for (const pending of [a, b]) {
      const failure = await pending.then(
        () => null,
        (e: unknown) => e,
      );
      expect(failure).toBeInstanceOf(RpcFailure);
      expect((failure as RpcFailure).kind).toBe("backendExited");
    }
    // 之后的失败不再重复通知
    const c = client.request({ type: "get_state" });
    let settled = false;
    void c.then(() => (settled = true), () => (settled = true));
    await Promise.resolve();
    expect(settled).toBe(false);
  });
});

describe("页面侧超时 expire", () => {
  test("expire 摘掉未决条目：晚到应答被忽略，promise 不被结算", async () => {
    const { transport, client } = harness();
    let settled = false;
    const promise = client.request({ type: "get_state" });
    void promise.then(() => (settled = true), () => (settled = true));
    const { id } = transport.lastCommand();
    expect(client.expire(id)).toBe(true);
    expect(client.expire(id)).toBe(false); // 已经摘掉
    transport.lines.length = 0;
    client.handleLine(JSON.stringify({ id, type: "response", command: "get_state", success: true, data: {} }));
    await Promise.resolve();
    expect(settled).toBe(false); // 孤儿 promise 保持未决，调用方已用 race 结算
  });
});
