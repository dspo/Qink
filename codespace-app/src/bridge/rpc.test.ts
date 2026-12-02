/**
 * RPC helper 单测：id 对账（乱序应答）、超时兜底、非法 JSON、dispose。
 * 全部经假桥（FakeCodespaceBridge），不经过 Qt。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./fake";
import { createRpc } from "./rpc";

describe("createRpc", () => {
  test("自增 id、序列化 params，应答按 id 对账", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const first = rpc.request("readDir", { path: "/a" });
    const second = rpc.request("readText", { path: "/a/b.ts" });
    expect(bridge.requests.map((one) => one.id)).toEqual([1, 2]);
    expect(bridge.requests[0]).toMatchObject({ method: "readDir", params: { path: "/a" } });
    expect(bridge.requests[1]).toMatchObject({ method: "readText", params: { path: "/a/b.ts" } });
    // 乱序应答：先回第二个，再回第一个
    bridge.emitResponse(2, { ok: true, text: "hello", size: 5 });
    bridge.emitResponse(1, { ok: true, entries: [] });
    expect(await second).toEqual({ ok: true, text: "hello", size: 5 });
    expect(await first).toEqual({ ok: true, entries: [] });
    rpc.dispose();
  });

  test("ok:false 的应答原样 resolve（分流是 fs 层的事）", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const pending = rpc.request("readDir", { path: "/nope" });
    bridge.emitResponse(bridge.requests[0]!.id, { ok: false, error: "路径不存在" });
    expect(await pending).toEqual({ ok: false, error: "路径不存在" });
    rpc.dispose();
  });

  test("未知 id 的应答被忽略，不影响在途请求", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const pending = rpc.request("probe", { path: "/a" });
    bridge.emitResponse(999, { ok: true, size: 1, binary: false, tooLarge: false });
    bridge.emitResponse(bridge.requests[0]!.id, { ok: true, size: 2, binary: false, tooLarge: false });
    expect(await pending).toMatchObject({ size: 2 });
    rpc.dispose();
  });

  test("超时 reject，且迟到的应答不再命中", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 20 });
    const pending = rpc.request("readDir", { path: "/slow" });
    await expect(pending).rejects.toThrow("超时");
    // 迟到应答：pending 已摘除，不应抛错也不应影响后续请求
    bridge.emitResponse(bridge.requests[0]!.id, { ok: true, entries: [] });
    const next = rpc.request("readDir", { path: "/next" });
    bridge.emitResponse(bridge.requests[1]!.id, { ok: true, entries: [] });
    expect(await next).toEqual({ ok: true, entries: [] });
    rpc.dispose();
  });

  test("非法 JSON 的应答 reject", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const pending = rpc.request("readDir", { path: "/a" });
    bridge.emitRawResponse(bridge.requests[0]!.id, "{broken");
    await expect(pending).rejects.toThrow("不是合法 JSON");
    rpc.dispose();
  });

  test("dispose：退订信号、reject 在途请求、拒绝新请求", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const pending = rpc.request("readDir", { path: "/a" });
    rpc.dispose();
    await expect(pending).rejects.toThrow("已销毁");
    expect(bridge.responseHandlers.length).toBe(0);
    await expect(rpc.request("readDir", { path: "/b" })).rejects.toThrow("已销毁");
  });
});
