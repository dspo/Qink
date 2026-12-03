/**
 * SearchSession 单测：防抖合并、空查询清空、选项切换立即重搜、generation
 * 竞态裁决（乱序应答 / stop 作废）、fsChanged 防抖重搜、root 沙箱过滤、
 * 截断与错误落账。全部经假桥，不经过 Qt。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createSearchApi } from "./search";
import { SearchSession } from "./search-session";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup(debounceMs = 10) {
  const bridge = new FakeCodespaceBridge("/repo");
  const rpc = createRpc(bridge, { timeoutMs: 500 });
  const api = createSearchApi(rpc);
  const session = new SearchSession(api, bridge, debounceMs);
  return { bridge, rpc, session };
}

/** 取第 index 次（0 起）request 的 id 并推应答 */
function respond(bridge: FakeCodespaceBridge, index: number, result: unknown): void {
  bridge.emitResponse(bridge.requests[index]!.id, result);
}

const OK = (paths: [string, number][] = [["/repo/a.ts", 3]]) => ({
  ok: true,
  matches: paths.map(([path, line]) => ({ path, line, text: "hit" })),
  truncated: false,
});

describe("SearchSession", () => {
  test("start 不发请求（空查询）；setQuery 防抖后发 search，应答落账", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    expect(bridge.requests.length).toBe(0);
    session.setQuery("foo");
    expect(bridge.requests.length).toBe(0); // 防抖窗口内不发
    await sleep(30);
    expect(bridge.requests[0]).toMatchObject({
      method: "search",
      params: { query: "foo", regex: false, caseInsensitive: true, limit: 500 },
    });
    respond(bridge, 0, OK());
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.matches).toEqual([{ path: "/repo/a.ts", line: 3, text: "hit" }]);
    expect(snapshot.truncated).toBe(false);
    session.stop();
    rpc.dispose();
  });

  test("连续键入防抖合并：只发最后一次查询", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("f");
    session.setQuery("fo");
    session.setQuery("foo");
    await sleep(30);
    expect(bridge.requests.length).toBe(1);
    expect(bridge.requests[0]!.params.query).toBe("foo");
    session.stop();
    rpc.dispose();
  });

  test("空查询立即清结果 + 作废在途（不发 RPC、旧应答不落账）", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo");
    await sleep(30);
    respond(bridge, 0, OK());
    await sleep(0);
    expect(session.getSnapshot().matches.length).toBe(1);
    session.setQuery("bar");
    await sleep(30);
    expect(bridge.requests.length).toBe(2); // bar 在途
    session.setQuery("  "); // 空白视同空
    const snapshot = session.getSnapshot();
    expect(snapshot).toMatchObject({ phase: "idle", matches: [], truncated: false, error: null });
    respond(bridge, 1, OK([["/repo/b.ts", 1]])); // 在途应答已作废
    await sleep(0);
    expect(session.getSnapshot().matches).toEqual([]);
    await sleep(30);
    expect(bridge.requests.length).toBe(2); // 清空后不再触发
    session.stop();
    rpc.dispose();
  });

  test("选项切换立即重搜（无防抖）：regex / 大小写映射宿主参数", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo");
    await sleep(30);
    respond(bridge, 0, OK());
    await sleep(0);
    session.setRegex(true);
    expect(bridge.requests.length).toBe(2);
    expect(bridge.requests[1]!.params).toMatchObject({ query: "foo", regex: true, caseInsensitive: true });
    respond(bridge, 1, OK());
    await sleep(0);
    session.setCaseSensitive(true);
    expect(bridge.requests.length).toBe(3);
    expect(bridge.requests[2]!.params).toMatchObject({ regex: true, caseInsensitive: false });
    session.stop();
    rpc.dispose();
  });

  test("竞态：乱序应答只接受最新发起的（generation 裁决）", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo");
    await sleep(30);
    session.refresh();
    expect(bridge.requests.length).toBe(2);
    // 先回第二次（新），再回第一次（旧）——旧的不得覆盖
    respond(bridge, 1, OK([["/repo/new.ts", 1]]));
    respond(bridge, 0, OK([["/repo/old.ts", 1]]));
    await sleep(0);
    expect(session.getSnapshot().matches.map((match) => match.path)).toEqual(["/repo/new.ts"]);
    session.stop();
    rpc.dispose();
  });

  test("stop 作废在途 + 清防抖定时器 + 退订 fsChanged", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo"); // 防抖挂起
    session.stop();
    await sleep(30);
    expect(bridge.requests.length).toBe(0); // 定时器已清
    session.start();
    session.setQuery("foo");
    await sleep(30);
    session.stop();
    respond(bridge, 0, OK());
    await sleep(0);
    expect(session.getSnapshot().phase).toBe("loading"); // 应答已作废
    bridge.emitFsChanged(["/repo/a.ts"]);
    await sleep(30);
    expect(bridge.requests.length).toBe(1);
    expect(bridge.fsChangedHandlers.length).toBe(0);
    rpc.dispose();
  });

  test("fsChanged 防抖重搜；空查询不重搜", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    bridge.emitFsChanged(["/repo/a.ts"]);
    await sleep(30);
    expect(bridge.requests.length).toBe(0); // 空查询不重搜
    session.setQuery("foo");
    await sleep(30);
    respond(bridge, 0, OK());
    await sleep(0);
    bridge.emitFsChanged(["/repo/a.ts"]);
    bridge.emitFsChanged(["/repo/b.ts"]);
    await sleep(30);
    expect(bridge.requests.length).toBe(2); // burst 合并成一次
    session.stop();
    rpc.dispose();
  });

  test("root 沙箱过滤：仓库根大于 codespace 根时丢弃 root 外命中（D-2）", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo");
    await sleep(30);
    respond(bridge, 0, OK([["/repo/a.ts", 1], ["/elsewhere/b.ts", 2]]));
    await sleep(0);
    expect(session.getSnapshot().matches.map((match) => match.path)).toEqual(["/repo/a.ts"]);
    session.stop();
    rpc.dispose();
  });

  test("truncated 落账；错误保留旧结果 + 重试恢复", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo");
    await sleep(30);
    respond(bridge, 0, { ...OK(), truncated: true });
    await sleep(0);
    expect(session.getSnapshot().truncated).toBe(true);
    session.refresh();
    respond(bridge, 1, { ok: false, error: "git timed out" });
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("error");
    expect(snapshot.error).toBe("git timed out");
    expect(snapshot.matches.length).toBe(1); // 旧结果暂旧不闪没
    session.refresh();
    respond(bridge, 2, OK());
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "ready", error: null, truncated: false });
    session.stop();
    rpc.dispose();
  });

  test("loading 期间保留旧结果（防闪烁）", async () => {
    const { bridge, rpc, session } = setup();
    session.start();
    session.setQuery("foo");
    await sleep(30);
    respond(bridge, 0, OK());
    await sleep(0);
    session.refresh();
    expect(session.getSnapshot()).toMatchObject({ phase: "loading", matches: [{ path: "/repo/a.ts", line: 3, text: "hit" }] });
    session.stop();
    rpc.dispose();
  });
});
