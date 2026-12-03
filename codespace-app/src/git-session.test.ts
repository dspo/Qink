/**
 * Git 会话控制器单测：状态刷新（防抖合并、token 竞态裁决、stop 作废）、
 * diff 加载（fsChanged 命中才重载）、历史加载。全部经假桥，不经过 Qt。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createGitApi } from "./git";
import {
  BlameSession,
  CommitSession,
  DiffSession,
  GitStatusSession,
  HistorySession,
  HunkStageSession,
  RebaseSession,
} from "./git-session";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const bridge = new FakeCodespaceBridge("/repo");
  const rpc = createRpc(bridge, { timeoutMs: 500 });
  const api = createGitApi(rpc);
  return { bridge, rpc, api };
}

const STATUS_OK = {
  ok: true,
  isRepo: true,
  branch: "main",
  repoTop: "/repo",
  files: [{ path: "/repo/a.ts", status: "modified", index: " ", worktree: "M", staged: false }],
};

/** 取第 index 次（0 起）request 的 id 并推应答 */
function respond(bridge: FakeCodespaceBridge, index: number, result: unknown): void {
  bridge.emitResponse(bridge.requests[index]!.id, result);
}

describe("GitStatusSession", () => {
  test("start 发 gitStatus，应答落账（分支/文件/token）", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 5);
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "gitStatus", params: {} });
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.isRepo).toBe(true);
    expect(snapshot.branch).toBe("main");
    expect(snapshot.files.length).toBe(1);
    expect(snapshot.token).toBe(1);
    session.stop();
    rpc.dispose();
  });

  test("仓库根大于 codespace 根：过滤 root 外文件，面板不列打不开项（D-2）", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 5);
    session.start();
    respond(bridge, 0, {
      ...STATUS_OK,
      files: [
        { path: "/repo/a.ts", status: "modified", index: " ", worktree: "M", staged: false },
        { path: "/repo/sub/b.ts", status: "added", index: "A", worktree: " ", staged: true },
        { path: "/elsewhere/c.ts", status: "modified", index: " ", worktree: "M", staged: false },
      ],
    });
    await sleep(0);
    expect(session.getSnapshot().files.map((file) => file.path)).toEqual(["/repo/a.ts", "/repo/sub/b.ts"]);
    session.stop();
    rpc.dispose();
  });

  test("非仓库：isRepo:false 落账，无徽标数据", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 5);
    session.start();
    respond(bridge, 0, { ok: true, isRepo: false });
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "ready", isRepo: false, files: [] });
    session.stop();
    rpc.dispose();
  });

  test("ok:false → error 态，保留旧数据供徽标暂旧", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 5);
    session.start();
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    session.refresh();
    respond(bridge, 1, { ok: false, error: "git timed out" });
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("error");
    expect(snapshot.error).toBe("git timed out");
    expect(snapshot.files.length).toBe(1);
    session.stop();
    rpc.dispose();
  });

  test("fsChanged 防抖：连发多个 burst 只刷新一次", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 10);
    session.start();
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    bridge.emitFsChanged(["/repo/a.ts"]);
    bridge.emitFsChanged(["/repo/b.ts"]);
    bridge.emitFsChanged(["/repo/c.ts"]);
    await sleep(30);
    expect(bridge.requests.length).toBe(2); // 初始 + 防抖合并后的一次
    session.stop();
    rpc.dispose();
  });

  test("竞态：乱序应答只接受最新发起的（token 裁决）", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 5);
    session.start();
    session.refresh();
    expect(bridge.requests.length).toBe(2);
    // 先回第二次（新），再回第一次（旧）——旧的不得覆盖
    respond(bridge, 1, { ...STATUS_OK, branch: "feat/new" });
    respond(bridge, 0, { ...STATUS_OK, branch: "old" });
    await sleep(0);
    expect(session.getSnapshot().branch).toBe("feat/new");
    session.stop();
    rpc.dispose();
  });

  test("stop 作废在途应答并退订 fsChanged", async () => {
    const { bridge, rpc, api } = setup();
    const session = new GitStatusSession(api, bridge, 5);
    session.start();
    session.stop();
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    expect(session.getSnapshot().phase).toBe("loading");
    bridge.emitFsChanged(["/repo/a.ts"]);
    await sleep(20);
    expect(bridge.requests.length).toBe(1);
    expect(bridge.fsChangedHandlers.length).toBe(0);
    rpc.dispose();
  });
});

describe("DiffSession", () => {
  test("start 按 (path, staged) 发 gitDiff，diff 文本落账", async () => {
    const { bridge, rpc, api } = setup();
    const session = new DiffSession(api, bridge, "/repo/a.ts", true, 5);
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "gitDiff", params: { path: "/repo/a.ts", staged: true } });
    respond(bridge, 0, { ok: true, diff: "@@ -1 +1 @@\n-a\n+b" });
    await sleep(0);
    expect(session.getSnapshot()).toEqual({ phase: "ready", diff: "@@ -1 +1 @@\n-a\n+b", error: null });
    session.stop();
    rpc.dispose();
  });

  test("未跟踪文件：空 diff 是 ready 态（提示由渲染面给）", async () => {
    const { bridge, rpc, api } = setup();
    const session = new DiffSession(api, bridge, "/repo/new.ts", false, 5);
    session.start();
    respond(bridge, 0, { ok: true, diff: "" });
    await sleep(0);
    expect(session.getSnapshot()).toEqual({ phase: "ready", diff: "", error: null });
    session.stop();
    rpc.dispose();
  });

  test("失败 → error 态", async () => {
    const { bridge, rpc, api } = setup();
    const session = new DiffSession(api, bridge, "/repo/a.ts", false, 5);
    session.start();
    respond(bridge, 0, { ok: false, error: "path outside repository" });
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "error", error: "path outside repository" });
    session.stop();
    rpc.dispose();
  });

  test("fsChanged 命中本文件或父目录才防抖重载；无关路径不触发", async () => {
    const { bridge, rpc, api } = setup();
    const session = new DiffSession(api, bridge, "/repo/src/a.ts", false, 10);
    session.start();
    respond(bridge, 0, { ok: true, diff: "x" });
    await sleep(0);
    bridge.emitFsChanged(["/repo/other/b.ts"]);
    await sleep(30);
    expect(bridge.requests.length).toBe(1);
    bridge.emitFsChanged(["/repo/src/a.ts"]);
    bridge.emitFsChanged(["/repo/src"]); // 父目录（删/重建）也命中
    await sleep(30);
    expect(bridge.requests.length).toBe(2);
    session.stop();
    rpc.dispose();
  });

  test("reload 竞态：旧应答不覆盖新应答", async () => {
    const { bridge, rpc, api } = setup();
    const session = new DiffSession(api, bridge, "/repo/a.ts", false, 5);
    session.start();
    session.reload();
    respond(bridge, 1, { ok: true, diff: "new" });
    respond(bridge, 0, { ok: true, diff: "old" });
    await sleep(0);
    expect(session.getSnapshot().diff).toBe("new");
    session.stop();
    rpc.dispose();
  });
});

describe("HistorySession", () => {
  test("文件历史：gitLog 带 path/limit，提交列表落账", async () => {
    const { bridge, rpc, api } = setup();
    const session = new HistorySession(api, "/repo/a.ts", 50);
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "gitLog", params: { path: "/repo/a.ts", limit: 50 } });
    const commits = [
      { hash: "0123456789", author: "甲", date: "2026-01-01T00:00:00Z", subject: "init", parents: [], refs: "" },
    ];
    respond(bridge, 0, { ok: true, commits });
    await sleep(0);
    expect(session.getSnapshot()).toEqual({ phase: "ready", commits, error: null });
    session.stop();
    rpc.dispose();
  });

  test("仓库历史：path 空串；新仓库无提交 → 空数组 ready", async () => {
    const { bridge, rpc, api } = setup();
    const session = new HistorySession(api, "");
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "gitLog", params: { path: "", limit: 100 } });
    respond(bridge, 0, { ok: true, commits: [] });
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "ready", commits: [] });
    session.stop();
    rpc.dispose();
  });

  test("失败 → error；stop 作废在途应答", async () => {
    const { bridge, rpc, api } = setup();
    const session = new HistorySession(api, "/repo/a.ts");
    session.start();
    respond(bridge, 0, { ok: false, error: "git failed to start" });
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "error", error: "git failed to start" });
    session.reload();
    session.stop();
    respond(bridge, 1, { ok: true, commits: [] });
    await sleep(0);
    expect(session.getSnapshot().phase).toBe("error");
    rpc.dispose();
  });
});

describe("BlameSession", () => {
  test("start 发 gitBlame，应答落账（逐行信息）", async () => {
    const { bridge, rpc, api } = setup();
    const session = new BlameSession(api, bridge, "/repo/a.ts", 5);
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "gitBlame", params: { path: "/repo/a.ts" } });
    respond(bridge, 0, { ok: true, lines: [{ line: 1, hash: "abc1234", author: "A", date: "2024-01-01T00:00:00Z", summary: "init" }] });
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.lines.length).toBe(1);
    expect(snapshot.lines[0]!.hash).toBe("abc1234");
    session.stop();
    rpc.dispose();
  });

  test("fsChanged 命中本文件防抖重载；无关路径不重载", async () => {
    const { bridge, rpc, api } = setup();
    const session = new BlameSession(api, bridge, "/repo/a.ts", 5);
    session.start();
    respond(bridge, 0, { ok: true, lines: [] });
    await sleep(0);
    bridge.emitFsChanged(["/elsewhere/x.ts"]);
    await sleep(20);
    expect(bridge.requests.filter((r) => r.method === "gitBlame").length).toBe(1);
    bridge.emitFsChanged(["/repo/a.ts"]);
    await sleep(20);
    expect(bridge.requests.filter((r) => r.method === "gitBlame").length).toBe(2);
    session.stop();
    rpc.dispose();
  });
});

describe("GitApi 写五件套", () => {
  test("stage/unstage 发 gitStage/gitUnstage（paths 原样透传），ok:true 静默 resolve", async () => {
    const { bridge, rpc, api } = setup();
    const staging = api.stage(["/repo/a.ts", "/repo/b.ts"]);
    expect(bridge.requests[0]).toMatchObject({ method: "gitStage", params: { paths: ["/repo/a.ts", "/repo/b.ts"] } });
    respond(bridge, 0, { ok: true });
    await staging;
    const unstaging = api.unstage(["/repo/a.ts"]);
    expect(bridge.requests[1]).toMatchObject({ method: "gitUnstage", params: { paths: ["/repo/a.ts"] } });
    respond(bridge, 1, { ok: true });
    await unstaging;
    rpc.dispose();
  });

  test("commit 发 gitCommit（message），返回新 hash；ok:false 抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const committing = api.commit("feat: x");
    expect(bridge.requests[0]).toMatchObject({ method: "gitCommit", params: { message: "feat: x" } });
    respond(bridge, 0, { ok: true, hash: "abc1234" });
    expect(await committing).toBe("abc1234");
    const failing = api.commit("feat: y");
    respond(bridge, 1, { ok: false, error: "没有已暂存的改动" });
    await expect(failing).rejects.toThrow("没有已暂存的改动");
    rpc.dispose();
  });

  test("commit 应答缺 hash → 抛 Error（契约防御）", async () => {
    const { bridge, rpc, api } = setup();
    const committing = api.commit("feat: x");
    respond(bridge, 0, { ok: true });
    await expect(committing).rejects.toThrow("gitCommit：应答缺少 hash");
    rpc.dispose();
  });

  test("commitPaths 发 gitCommitPaths（message/paths 原样透传），返回新 hash；ok:false 抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const committing = api.commitPaths("feat: x", ["/repo/a.ts", "/repo/b.ts"]);
    expect(bridge.requests[0]).toMatchObject({
      method: "gitCommitPaths",
      params: { message: "feat: x", paths: ["/repo/a.ts", "/repo/b.ts"] },
    });
    respond(bridge, 0, { ok: true, hash: "abc1234" });
    expect(await committing).toBe("abc1234");
    const failing = api.commitPaths("feat: y", ["/repo/a.ts"]);
    respond(bridge, 1, { ok: false, error: "paths 不能为空" });
    await expect(failing).rejects.toThrow("paths 不能为空");
    rpc.dispose();
  });

  test("commitPaths 应答缺 hash → 抛 Error（契约防御）", async () => {
    const { bridge, rpc, api } = setup();
    const committing = api.commitPaths("feat: x", ["/repo/a.ts"]);
    respond(bridge, 0, { ok: true });
    await expect(committing).rejects.toThrow("gitCommitPaths：应答缺少 hash");
    rpc.dispose();
  });

  test("stageHunk 发 gitStageHunk（path/hunk/reverse 原样透传）；ok:false 抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const hunk = "@@ -1,2 +1,2 @@\n-a\n+b\n";
    const staging = api.stageHunk("/repo/a.ts", hunk, false);
    expect(bridge.requests[0]).toMatchObject({
      method: "gitStageHunk",
      params: { path: "/repo/a.ts", hunk, reverse: false },
    });
    respond(bridge, 0, { ok: true });
    await staging;
    const reversing = api.stageHunk("/repo/a.ts", hunk, true);
    expect(bridge.requests[1]).toMatchObject({
      method: "gitStageHunk",
      params: { path: "/repo/a.ts", hunk, reverse: true },
    });
    respond(bridge, 1, { ok: false, error: "patch does not apply" });
    await expect(reversing).rejects.toThrow("patch does not apply");
    rpc.dispose();
  });
});

describe("HunkStageSession", () => {
  const HUNK = "@@ -1,2 +1,2 @@\n-a\n+b\n";

  async function hunkSetup() {
    const { bridge, rpc, api } = setup();
    const status = new GitStatusSession(api, bridge, 5);
    status.start();
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    const session = new HunkStageSession(api, status);
    return { bridge, rpc, status, session };
  }

  test("暂存 hunk 成功：reverse=false 透传 → busy 落回 → 刷新 gitStatus（token 递增）", async () => {
    const { bridge, rpc, status, session } = await hunkSetup();
    const tokenBefore = status.getSnapshot().token;
    const staging = session.stageHunk("/repo/a.ts", HUNK, false);
    expect(session.getSnapshot().busy).toBe(true);
    expect(bridge.requests[1]).toMatchObject({
      method: "gitStageHunk",
      params: { path: "/repo/a.ts", hunk: HUNK, reverse: false },
    });
    respond(bridge, 1, { ok: true });
    await staging;
    expect(session.getSnapshot()).toEqual({ busy: false, error: null });
    expect(bridge.requests[2]).toMatchObject({ method: "gitStatus" });
    respond(bridge, 2, STATUS_OK);
    await sleep(0);
    expect(status.getSnapshot().token).toBe(tokenBefore + 1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("取消暂存 hunk：reverse=true 透传（暂存 diff 侧）", async () => {
    const { bridge, rpc, status, session } = await hunkSetup();
    const reversing = session.stageHunk("/repo/a.ts", HUNK, true);
    expect(bridge.requests[1]).toMatchObject({
      method: "gitStageHunk",
      params: { path: "/repo/a.ts", hunk: HUNK, reverse: true },
    });
    respond(bridge, 1, { ok: true });
    await reversing;
    expect(bridge.requests[2]).toMatchObject({ method: "gitStatus" });
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("失败：错误落账（供 DiffView 展示），不刷新状态；新动作发起时清错误", async () => {
    const { bridge, rpc, status, session } = await hunkSetup();
    const staging = session.stageHunk("/repo/a.ts", HUNK, false);
    respond(bridge, 1, { ok: false, error: "patch does not apply" });
    await staging;
    expect(session.getSnapshot()).toEqual({ busy: false, error: "patch does not apply" });
    expect(bridge.requests.length).toBe(2); // 初始 gitStatus + gitStageHunk，无刷新
    const retry = session.stageHunk("/repo/a.ts", HUNK, false);
    expect(session.getSnapshot().error).toBeNull();
    respond(bridge, 2, { ok: true });
    await retry;
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("busy 防重入：在途时再发被忽略", async () => {
    const { bridge, rpc, status, session } = await hunkSetup();
    const staging = session.stageHunk("/repo/a.ts", HUNK, false);
    await session.stageHunk("/repo/a.ts", HUNK, false);
    await session.stageHunk("/repo/b.ts", HUNK, true);
    expect(bridge.requests.filter((one) => one.method === "gitStageHunk").length).toBe(1);
    respond(bridge, 1, { ok: true });
    await staging;
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("空 hunk 不发请求", async () => {
    const { bridge, rpc, status, session } = await hunkSetup();
    await session.stageHunk("/repo/a.ts", "", false);
    expect(bridge.requests.length).toBe(1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("stop 作废在途应答：不落 busy/错误、不刷新状态", async () => {
    const { bridge, rpc, status, session } = await hunkSetup();
    const staging = session.stageHunk("/repo/a.ts", HUNK, false);
    session.stop();
    respond(bridge, 1, { ok: true });
    await staging;
    expect(session.getSnapshot().busy).toBe(true); // 快照停在在途态，不再落账
    expect(bridge.requests.length).toBe(2); // 无 gitStatus 刷新
    status.stop();
    rpc.dispose();
  });
});

describe("CommitSession", () => {
  const STAGED_OK = {
    ok: true,
    isRepo: true,
    branch: "main",
    repoTop: "/repo",
    files: [{ path: "/repo/a.ts", status: "modified", index: "M", worktree: " ", staged: true }],
  };

  async function commitSetup(statusResult: unknown = STAGED_OK) {
    const { bridge, rpc, api } = setup();
    const status = new GitStatusSession(api, bridge, 5);
    status.start();
    respond(bridge, 0, statusResult);
    await sleep(0);
    const session = new CommitSession(api, status);
    return { bridge, rpc, api, status, session };
  }

  test("stage 成功：发 gitStage → busy 落回 → 刷新 gitStatus（token 递增）", async () => {
    const { bridge, rpc, status, session } = await commitSetup(STATUS_OK);
    const tokenBefore = status.getSnapshot().token;
    const staging = session.stage(["/repo/a.ts"]);
    expect(session.getSnapshot().busy).toBe(true);
    expect(bridge.requests[1]).toMatchObject({ method: "gitStage", params: { paths: ["/repo/a.ts"] } });
    respond(bridge, 1, { ok: true });
    await staging;
    expect(session.getSnapshot()).toMatchObject({ busy: false, error: null });
    expect(bridge.requests[2]).toMatchObject({ method: "gitStatus" });
    respond(bridge, 2, STAGED_OK);
    await sleep(0);
    expect(status.getSnapshot().token).toBe(tokenBefore + 1);
    expect(status.getSnapshot().files[0]!.staged).toBe(true);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("unstage 成功：发 gitUnstage → 刷新 gitStatus", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    const unstaging = session.unstage(["/repo/a.ts"]);
    expect(bridge.requests[1]).toMatchObject({ method: "gitUnstage", params: { paths: ["/repo/a.ts"] } });
    respond(bridge, 1, { ok: true });
    await unstaging;
    expect(bridge.requests[2]).toMatchObject({ method: "gitStatus" });
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("stage 失败：错误落账，不刷新状态", async () => {
    const { bridge, rpc, status, session } = await commitSetup(STATUS_OK);
    const staging = session.stage(["/repo/a.ts"]);
    respond(bridge, 1, { ok: false, error: "path outside repository" });
    await staging;
    expect(session.getSnapshot()).toMatchObject({ busy: false, error: "path outside repository" });
    expect(bridge.requests.length).toBe(2); // 初始 gitStatus + gitStage，无刷新
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("空 paths：stage/unstage 不发请求", async () => {
    const { bridge, rpc, status, session } = await commitSetup(STATUS_OK);
    await session.stage([]);
    await session.unstage([]);
    expect(bridge.requests.length).toBe(1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("commit 成功：清 message、记 lastHash、刷新 gitStatus（历史随 token 重载）", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    session.setMessage("feat: 提交演示");
    const tokenBefore = status.getSnapshot().token;
    const committing = session.commit();
    expect(session.getSnapshot().busy).toBe(true);
    expect(bridge.requests[1]).toMatchObject({ method: "gitCommit", params: { message: "feat: 提交演示" } });
    respond(bridge, 1, { ok: true, hash: "fedcba9" });
    await committing;
    expect(session.getSnapshot()).toMatchObject({ busy: false, message: "", error: null, lastHash: "fedcba9" });
    expect(bridge.requests[2]).toMatchObject({ method: "gitStatus" });
    respond(bridge, 2, STATUS_OK);
    await sleep(0);
    expect(status.getSnapshot().token).toBe(tokenBefore + 1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("commit message trim：首尾空白剥掉后发送", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    session.setMessage("  feat: x\n");
    const committing = session.commit();
    expect(bridge.requests[1]).toMatchObject({ method: "gitCommit", params: { message: "feat: x" } });
    respond(bridge, 1, { ok: true, hash: "abc1234" });
    await committing;
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("空 / 纯空白 message：前端拒绝，不发 RPC，message 保留", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    session.setMessage(" \n\t ");
    await session.commit();
    expect(session.getSnapshot().error).toBe("提交信息不能为空");
    expect(session.getSnapshot().message).toBe(" \n\t ");
    expect(bridge.requests.length).toBe(1); // 只有初始 gitStatus
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("无暂存改动：前端拒绝（先暂存改动），不发 RPC", async () => {
    const { bridge, rpc, status, session } = await commitSetup(STATUS_OK);
    session.setMessage("feat: x");
    await session.commit();
    expect(session.getSnapshot().error).toBe("先暂存改动");
    expect(session.getSnapshot().message).toBe("feat: x");
    expect(bridge.requests.length).toBe(1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("commit 失败：错误落账，message 保留供修改重试", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    session.setMessage("feat: x");
    const committing = session.commit();
    respond(bridge, 1, { ok: false, error: "git commit failed" });
    await committing;
    expect(session.getSnapshot()).toMatchObject({ busy: false, error: "git commit failed", message: "feat: x", lastHash: null });
    expect(bridge.requests.length).toBe(2); // 失败不刷新
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("busy 防重入：在途时再发 commit/stage 被忽略", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    session.setMessage("feat: x");
    const committing = session.commit();
    await session.commit();
    await session.stage(["/repo/a.ts"]);
    expect(bridge.requests.filter((one) => one.method === "gitCommit").length).toBe(1);
    expect(bridge.requests.filter((one) => one.method === "gitStage").length).toBe(0);
    respond(bridge, 1, { ok: true, hash: "abc1234" });
    await committing;
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("stop 作废在途应答：不清 message、不刷新状态", async () => {
    const { bridge, rpc, status, session } = await commitSetup();
    session.setMessage("feat: x");
    const committing = session.commit();
    session.stop();
    respond(bridge, 1, { ok: true, hash: "abc1234" });
    await committing;
    expect(session.getSnapshot().message).toBe("feat: x");
    expect(bridge.requests.length).toBe(2);
    status.stop();
    rpc.dispose();
  });
});

describe("GitApi 打磨件（amend/rebase）", () => {
  test("amend 发 gitAmend（message/noEdit 原样透传），返回新 hash；ok:false 抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const pending = api.amend("new subject", false);
    expect(bridge.requests[0]).toMatchObject({ method: "gitAmend", params: { message: "new subject", noEdit: false } });
    respond(bridge, 0, { ok: true, hash: "abc1234" });
    expect(await pending).toBe("abc1234");
    const failing = api.amend("", true);
    respond(bridge, 1, { ok: false, error: "no HEAD" });
    await expect(failing).rejects.toThrow("no HEAD");
    rpc.dispose();
  });

  test("amend 应答缺 hash → 抛 Error（契约防御）", async () => {
    const { bridge, rpc, api } = setup();
    const pending = api.amend("m", false);
    respond(bridge, 0, { ok: true });
    await expect(pending).rejects.toThrow("gitAmend");
    rpc.dispose();
  });

  test("rebase 发 gitRebase（base/todo 原样透传）；ok:false 抛 Error（宿主已 abort）", async () => {
    const { bridge, rpc, api } = setup();
    const todo = ["pick aaa subj", "drop bbb subj"];
    const pending = api.rebase("HEAD~2", todo);
    expect(bridge.requests[0]).toMatchObject({ method: "gitRebase", params: { base: "HEAD~2", todo } });
    respond(bridge, 0, { ok: true });
    await pending;
    const failing = api.rebase("HEAD~2", todo);
    respond(bridge, 1, { ok: false, error: "conflict; aborted" });
    await expect(failing).rejects.toThrow("conflict; aborted");
    rpc.dispose();
  });
});

describe("CommitSession amend", () => {
  const HEAD_COMMIT = {
    hash: "abc1234def",
    author: "a",
    date: "2026-01-01T00:00:00Z",
    subject: "feat: 最近提交",
    parents: [],
    refs: "HEAD -> main",
  };

  async function amendSetup() {
    const { bridge, rpc, api } = setup();
    const status = new GitStatusSession(api, bridge, 5);
    status.start();
    respond(bridge, 0, STATUS_OK); // 无暂存改动也可 amend（仅改消息）
    await sleep(0);
    const session = new CommitSession(api, status);
    return { bridge, rpc, status, session };
  }

  /** 开启 amend 并推 HEAD 应答（按最新一次 request 对账） */
  async function enableAmend(env: Awaited<ReturnType<typeof amendSetup>>, commits: unknown[] = [HEAD_COMMIT]) {
    env.session.setAmend(true);
    const index = env.bridge.requests.length - 1;
    expect(env.bridge.requests[index]).toMatchObject({ method: "gitLog", params: { path: "", limit: 1 } });
    respond(env.bridge, index, { ok: true, commits });
    await sleep(0);
  }

  test("开启 amend：gitLog limit 1 加载 HEAD，subject 填入 message", async () => {
    const env = await amendSetup();
    await enableAmend(env);
    expect(env.session.getSnapshot()).toMatchObject({
      amend: true,
      amendHead: HEAD_COMMIT,
      message: "feat: 最近提交",
      error: null,
    });
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("amend 提交：改消息走 gitAmend noEdit=false；成功清 message、退出 amend、刷新状态", async () => {
    const env = await amendSetup();
    await enableAmend(env);
    env.session.setMessage("feat: 改过的消息");
    const committing = env.session.commit();
    expect(env.session.getSnapshot().busy).toBe(true);
    expect(env.bridge.requests[2]).toMatchObject({
      method: "gitAmend",
      params: { message: "feat: 改过的消息", noEdit: false },
    });
    respond(env.bridge, 2, { ok: true, hash: "newhash" });
    await committing;
    expect(env.session.getSnapshot()).toMatchObject({
      busy: false,
      message: "",
      lastHash: "newhash",
      amend: false,
      amendHead: null,
    });
    expect(env.bridge.requests[3]).toMatchObject({ method: "gitStatus" });
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("空 / 纯空白 message → noEdit=true 保留原消息；无暂存改动也放行", async () => {
    const env = await amendSetup();
    await enableAmend(env);
    env.session.setMessage("   ");
    const committing = env.session.commit();
    expect(env.bridge.requests[2]).toMatchObject({ method: "gitAmend", params: { message: "", noEdit: true } });
    respond(env.bridge, 2, { ok: true, hash: "newhash" });
    await committing;
    expect(env.session.getSnapshot().error).toBeNull();
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("关闭 amend：恢复开启前的草稿，作废在途 HEAD 加载", async () => {
    const env = await amendSetup();
    env.session.setMessage("普通提交草稿");
    env.session.setAmend(true);
    env.session.setAmend(false);
    respond(env.bridge, 1, { ok: true, commits: [HEAD_COMMIT] });
    await sleep(0);
    expect(env.session.getSnapshot()).toMatchObject({ amend: false, amendHead: null, message: "普通提交草稿" });
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("无 HEAD 提交：错误落账，commit 前端拒绝不发 gitAmend", async () => {
    const env = await amendSetup();
    await enableAmend(env, []);
    expect(env.session.getSnapshot().error).toBe("没有可修改的提交");
    await env.session.commit();
    expect(env.bridge.requests.filter((one) => one.method === "gitAmend").length).toBe(0);
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("HEAD 加载失败：错误落账；amend 提交失败保留 message 与 amend 态", async () => {
    const env = await amendSetup();
    env.session.setAmend(true);
    respond(env.bridge, 1, { ok: false, error: "git timed out" });
    await sleep(0);
    expect(env.session.getSnapshot().error).toBe("git timed out");
    // 重新开启加载成功后提交失败
    env.session.setAmend(false);
    await enableAmend(env);
    const committing = env.session.commit();
    respond(env.bridge, 3, { ok: false, error: "amend rejected" });
    await committing;
    expect(env.session.getSnapshot()).toMatchObject({
      busy: false,
      error: "amend rejected",
      amend: true,
      message: "feat: 最近提交",
    });
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("busy 防重入：提交在途时 setAmend / 再 commit 被忽略", async () => {
    const env = await amendSetup();
    await enableAmend(env);
    const committing = env.session.commit();
    env.session.setAmend(false);
    await env.session.commit();
    expect(env.session.getSnapshot().amend).toBe(true);
    expect(env.bridge.requests.filter((one) => one.method === "gitAmend").length).toBe(1);
    respond(env.bridge, 2, { ok: true, hash: "newhash" });
    await committing;
    env.session.stop();
    env.status.stop();
    env.rpc.dispose();
  });

  test("stop 作废在途 HEAD 加载与 amend 应答", async () => {
    const env = await amendSetup();
    env.session.setAmend(true);
    env.session.stop();
    respond(env.bridge, 1, { ok: true, commits: [HEAD_COMMIT] });
    await sleep(0);
    expect(env.session.getSnapshot().amendHead).toBeNull();
    expect(env.session.getSnapshot().message).toBe("");
    env.status.stop();
    env.rpc.dispose();
  });
});

describe("RebaseSession", () => {
  const TODO = ["pick aaa subj", "squash bbb subj"];

  async function rebaseSetup() {
    const { bridge, rpc, api } = setup();
    const status = new GitStatusSession(api, bridge, 5);
    status.start();
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    const session = new RebaseSession(api, status);
    return { bridge, rpc, status, session };
  }

  test("成功：busy 落回 + done 落账 + 刷新 gitStatus（log 随 token 重载）", async () => {
    const { bridge, rpc, status, session } = await rebaseSetup();
    const tokenBefore = status.getSnapshot().token;
    const rebasing = session.rebase("HEAD~2", TODO);
    expect(session.getSnapshot().busy).toBe(true);
    expect(bridge.requests[1]).toMatchObject({ method: "gitRebase", params: { base: "HEAD~2", todo: TODO } });
    respond(bridge, 1, { ok: true });
    await rebasing;
    expect(session.getSnapshot()).toEqual({ busy: false, error: null, done: true });
    expect(bridge.requests[2]).toMatchObject({ method: "gitStatus" });
    respond(bridge, 2, STATUS_OK);
    await sleep(0);
    expect(status.getSnapshot().token).toBe(tokenBefore + 1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("失败（宿主已 abort）：错误落账、done 不落、不刷新状态；新动作清错误", async () => {
    const { bridge, rpc, status, session } = await rebaseSetup();
    const rebasing = session.rebase("HEAD~2", TODO);
    respond(bridge, 1, { ok: false, error: "conflict in a.ts" });
    await rebasing;
    expect(session.getSnapshot()).toEqual({ busy: false, error: "conflict in a.ts", done: false });
    expect(bridge.requests.length).toBe(2);
    const retry = session.rebase("HEAD~2", TODO);
    expect(session.getSnapshot().error).toBeNull();
    respond(bridge, 2, { ok: true });
    await retry;
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("busy 防重入；空 base / 空 todo 不发请求", async () => {
    const { bridge, rpc, status, session } = await rebaseSetup();
    const rebasing = session.rebase("HEAD~2", TODO);
    await session.rebase("HEAD~3", TODO);
    expect(bridge.requests.filter((one) => one.method === "gitRebase").length).toBe(1);
    respond(bridge, 1, { ok: true });
    await rebasing;
    await session.rebase("", TODO);
    await session.rebase("HEAD~2", []);
    expect(bridge.requests.filter((one) => one.method === "gitRebase").length).toBe(1);
    session.stop();
    status.stop();
    rpc.dispose();
  });

  test("stop 作废在途应答：不落 done/错误、不刷新状态", async () => {
    const { bridge, rpc, status, session } = await rebaseSetup();
    const rebasing = session.rebase("HEAD~2", TODO);
    session.stop();
    respond(bridge, 1, { ok: true });
    await rebasing;
    expect(session.getSnapshot()).toEqual({ busy: true, error: null, done: false });
    expect(bridge.requests.length).toBe(2);
    status.stop();
    rpc.dispose();
  });
});
