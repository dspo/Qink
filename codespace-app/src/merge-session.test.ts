/**
 * MergeSession 单测：加载（切段 / binary / 错误 / 竞态）、choose 重算预览、
 * setPreviewText 投影、apply 跑道（未选完拒绝 / writeText(force)→gitStage→
 * 状态刷新顺序 / busy 防重入 / 写失败不 stage / stage 失败可重试 / stop
 * 作废在途）。全部经假桥，不经过 Qt。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createFsApi } from "./fs";
import { createGitApi } from "./git";
import { GitStatusSession } from "./git-session";
import { MergeSession } from "./merge-session";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const PATH = "/repo/conflict.ts";
const TEXT = `head\n<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> feature/x\ntail\n`;
const TEXT_OK = { ok: true, text: TEXT, encoding: "utf-8", size: TEXT.length, mtime: 1234 };
const STATUS_OK = {
  ok: true,
  isRepo: true,
  branch: "main",
  repoTop: "/repo",
  files: [{ path: PATH, status: "conflicted", index: "U", worktree: "U", staged: false }],
};

/** 起一份状态会话（apply 成功后要刷新它）并回掉初始 gitStatus */
async function setup() {
  const bridge = new FakeCodespaceBridge("/repo");
  const rpc = createRpc(bridge, { timeoutMs: 500 });
  const fs = createFsApi(rpc);
  const git = createGitApi(rpc);
  const status = new GitStatusSession(git, bridge, 5);
  status.start();
  bridge.emitResponse(bridge.requests[0]!.id, STATUS_OK);
  await sleep(0);
  return { bridge, rpc, fs, git, status };
}

function respond(bridge: FakeCodespaceBridge, index: number, result: unknown): void {
  bridge.emitResponse(bridge.requests[index]!.id, result);
}

/** 起 MergeSession 并回掉 readText（默认单冲突文本） */
async function loaded(textResult: unknown = TEXT_OK) {
  const ctx = await setup();
  const session = new MergeSession(ctx.fs, ctx.git, ctx.status, PATH);
  session.start();
  expect(ctx.bridge.requests[1]).toMatchObject({ method: "readText", params: { path: PATH } });
  respond(ctx.bridge, 1, textResult);
  await sleep(0);
  return { ...ctx, session };
}

describe("MergeSession 加载", () => {
  test("readText → 切段 + choices 全 null + 预览 = 原文", async () => {
    const { session, rpc, status } = await loaded();
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.segments.length).toBe(3);
    expect(snapshot.choices).toEqual([null]);
    expect(snapshot.resolvedText).toBe(TEXT);
    expect(snapshot.docToken).toBe(1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("binary / 超大 → error 态（不可按文本解决）", async () => {
    const bin = await loaded({ ok: true, binary: true, size: 10 });
    expect(bin.session.getSnapshot()).toMatchObject({ phase: "error" });
    bin.session.stop();
    bin.status.stop();
    bin.rpc.dispose();
    const large = await loaded({ ok: true, tooLarge: true, size: 99999999 });
    expect(large.session.getSnapshot()).toMatchObject({ phase: "error" });
    large.session.stop();
    large.status.stop();
    large.rpc.dispose();
  });

  test("readText 失败 → error 态；reload 重试恢复", async () => {
    const { bridge, session, rpc, status } = await loaded({ ok: false, error: "boom" });
    expect(session.getSnapshot()).toMatchObject({ phase: "error", error: "boom" });
    session.reload();
    respond(bridge, 2, TEXT_OK);
    await sleep(0);
    expect(session.getSnapshot().phase).toBe("ready");
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("竞态：reload 后旧应答不覆盖新应答（token 裁决）", async () => {
    const { bridge, session, rpc, status } = await loaded();
    session.reload();
    respond(bridge, 2, { ...TEXT_OK, text: "new\n", mtime: 2000 });
    respond(bridge, 1, { ...TEXT_OK, text: "old\n" });
    await sleep(0);
    expect(session.getSnapshot().resolvedText).toBe("new\n");
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("stop 作废在途加载", async () => {
    const ctx = await setup();
    const session = new MergeSession(ctx.fs, ctx.git, ctx.status, PATH);
    session.start();
    session.stop();
    respond(ctx.bridge, 1, TEXT_OK);
    await sleep(0);
    expect(session.getSnapshot().phase).toBe("loading");
    ctx.status.stop();
    ctx.rpc.dispose();
  });
});

describe("MergeSession 选择与预览", () => {
  test("choose：重算 resolvedText + docToken 递增；越界 no-op", async () => {
    const { session, rpc, status } = await loaded();
    const before = session.getSnapshot().docToken;
    session.choose(0, { kind: "theirs" });
    const snapshot = session.getSnapshot();
    expect(snapshot.choices).toEqual([{ kind: "theirs" }]);
    expect(snapshot.resolvedText).toBe("head\ntheirs\ntail\n");
    expect(snapshot.docToken).toBe(before + 1);
    session.choose(5, { kind: "ours" });
    session.choose(-1, { kind: "ours" });
    expect(session.getSnapshot()).toBe(snapshot);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("setPreviewText：改现值不递增 docToken；相同文本 no-op", async () => {
    const { session, rpc, status } = await loaded();
    session.choose(0, { kind: "ours" });
    const token = session.getSnapshot().docToken;
    session.setPreviewText("hand edited\n");
    expect(session.getSnapshot().resolvedText).toBe("hand edited\n");
    expect(session.getSnapshot().docToken).toBe(token);
    const snapshot = session.getSnapshot();
    session.setPreviewText("hand edited\n");
    expect(session.getSnapshot()).toBe(snapshot);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("choose 丢弃预览手动改（选择变了基准就变了）", async () => {
    const { session, rpc, status } = await loaded();
    session.setPreviewText("manual preview\n");
    session.choose(0, { kind: "both" });
    expect(session.getSnapshot().resolvedText).toBe("head\nours\ntheirs\ntail\n");
    session.stop();
    status.stop();
    rpc.dispose();
  });
});

describe("MergeSession 应用", () => {
  test("未选完拒绝：不发 RPC，落错误", async () => {
    const { bridge, session, rpc, status } = await loaded();
    const count = bridge.requests.length;
    await session.apply();
    expect(bridge.requests.length).toBe(count);
    expect(session.getSnapshot().error).toContain("1 个冲突块未选择");
    expect(session.getSnapshot().applied).toBe(false);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("全链路：writeText(force:true, baseMtime) → gitStage([path]) → gitStatus 刷新 → applied", async () => {
    const { bridge, session, rpc, status } = await loaded();
    session.choose(0, { kind: "ours" });
    const applying = session.apply();
    expect(session.getSnapshot().applying).toBe(true);
    const write = bridge.requests[2]!;
    expect(write).toMatchObject({
      method: "writeText",
      params: { path: PATH, text: "head\nours\ntail\n", baseMtime: 1234, force: true },
    });
    bridge.emitResponse(write.id, { ok: true, mtime: 5678, size: 14 });
    await sleep(0);
    expect(bridge.requests[3]).toMatchObject({ method: "gitStage", params: { paths: [PATH] } });
    respond(bridge, 3, { ok: true });
    await applying;
    expect(session.getSnapshot()).toMatchObject({ applying: false, applied: true, error: null });
    // 状态刷新已发起（冲突从面板消失由 GitStatusSession 落账）
    expect(bridge.requests[4]).toMatchObject({ method: "gitStatus" });
    respond(bridge, 4, { ...STATUS_OK, files: [] });
    await sleep(0);
    expect(status.getSnapshot().files).toEqual([]);
    // applied 后重复 apply 是 no-op
    const count = bridge.requests.length;
    await session.apply();
    expect(bridge.requests.length).toBe(count);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("busy 防重入：writeText 在途时再 apply 不发第二次写", async () => {
    const { bridge, session, rpc, status } = await loaded();
    session.choose(0, { kind: "theirs" });
    const first = session.apply();
    void session.apply();
    expect(bridge.requests.filter((one) => one.method === "writeText").length).toBe(1);
    respond(bridge, 2, { ok: true, mtime: 5678, size: 10 });
    await sleep(0);
    respond(bridge, 3, { ok: true });
    await first;
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("writeText 失败：不 stage，落错误可重试", async () => {
    const { bridge, session, rpc, status } = await loaded();
    session.choose(0, { kind: "ours" });
    await (async () => {
      const applying = session.apply();
      respond(bridge, 2, { ok: false, error: "disk full" });
      await applying;
    })();
    expect(session.getSnapshot()).toMatchObject({ applying: false, applied: false, error: "disk full" });
    expect(bridge.requests.some((one) => one.method === "gitStage")).toBe(false);
    // 重试：新动作清错误，写成功后继续 stage
    const retry = session.apply();
    expect(session.getSnapshot().error).toBeNull();
    respond(bridge, 3, { ok: true, mtime: 9999, size: 14 });
    await sleep(0);
    respond(bridge, 4, { ok: true });
    await retry;
    expect(session.getSnapshot().applied).toBe(true);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("gitStage 失败：文件已写但未标记解决，落错误；重试 force 写幂等", async () => {
    const { bridge, session, rpc, status } = await loaded();
    session.choose(0, { kind: "ours" });
    const applying = session.apply();
    respond(bridge, 2, { ok: true, mtime: 5678, size: 14 });
    await sleep(0);
    respond(bridge, 3, { ok: false, error: "index locked" });
    await applying;
    expect(session.getSnapshot()).toMatchObject({ applying: false, applied: false, error: "index locked" });
    const retry = session.apply();
    // 重试的 writeText 用上一次写返回的新 mtime 作基准
    expect(bridge.requests[4]).toMatchObject({ method: "writeText", params: { baseMtime: 5678, force: true } });
    respond(bridge, 4, { ok: true, mtime: 6789, size: 14 });
    await sleep(0);
    respond(bridge, 5, { ok: true });
    await retry;
    expect(session.getSnapshot().applied).toBe(true);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("stop 作废在途应用：write 应答过期不落账、不 stage", async () => {
    const { bridge, session, rpc, status } = await loaded();
    session.choose(0, { kind: "ours" });
    const applying = session.apply();
    session.stop();
    respond(bridge, 2, { ok: true, mtime: 5678, size: 14 });
    await applying;
    expect(session.getSnapshot().applied).toBe(false);
    expect(bridge.requests.some((one) => one.method === "gitStage")).toBe(false);
    status.stop();
    rpc.dispose();
  });

  test("无冲突标记的文件（删除/修改冲突）：choices 空，预览可编辑后直接应用", async () => {
    const { bridge, session, rpc, status } = await loaded({ ok: true, text: "plain\n", mtime: 1, size: 6 });
    expect(session.getSnapshot().choices).toEqual([]);
    session.setPreviewText("resolved by hand\n");
    const applying = session.apply();
    expect(bridge.requests[2]).toMatchObject({
      method: "writeText",
      params: { text: "resolved by hand\n", force: true },
    });
    respond(bridge, 2, { ok: true, mtime: 2, size: 17 });
    await sleep(0);
    respond(bridge, 3, { ok: true });
    await applying;
    expect(session.getSnapshot().applied).toBe(true);
    session.stop();
    status.stop();
    rpc.dispose();
  });
});
