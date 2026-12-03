/**
 * Changelist 会话控制器单测：元数据加载（token 竞态裁决、stop 作废、失败
 * 保留旧数据）、CRUD/归类（busy 防重入、trim/default 前端把关、成功重读、
 * 失败落错误）、按组提交（gitCommitPaths 严格隔离——仅本组路径进提交、
 * 不预先暂存、跨组 busy 防重入、失败保留 message、成功刷新
 * gitStatus + changelists；另经 dev 夹具端到端验证其他组暂存保留）。
 * 全部经假桥，不经过 Qt。
 */
import { describe, expect, test } from "bun:test";
import { buildChangelists, buildFs, buildGit, handle } from "./bridge/dev";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createGitApi } from "./git";
import { GitStatusSession } from "./git-session";
import { createChangelistApi } from "./changelist";
import { ChangelistCommitSession, ChangelistSession } from "./changelist-session";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function setup() {
  const bridge = new FakeCodespaceBridge("/repo");
  const rpc = createRpc(bridge, { timeoutMs: 500 });
  return { bridge, rpc, api: createGitApi(rpc), cl: createChangelistApi(rpc) };
}

/** 取第 index 次（0 起）request 的 id 并推应答 */
function respond(bridge: FakeCodespaceBridge, index: number, result: unknown): void {
  bridge.emitResponse(bridge.requests[index]!.id, result);
}

const LIST_OK = {
  ok: true,
  changelists: [
    { id: "default", name: "Changes" },
    { id: "cl-1", name: "任务 A" },
  ],
  assignments: { "/repo/a.ts": "cl-1", "/repo/c.ts": "cl-1" },
};

describe("ChangelistSession", () => {
  test("start 发 changelists，应答落账（分组/归类/token）", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    expect(bridge.requests[0]).toMatchObject({ method: "changelists", params: {} });
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const snapshot = session.getSnapshot();
    expect(snapshot.phase).toBe("ready");
    expect(snapshot.changelists.map((one) => one.id)).toEqual(["default", "cl-1"]);
    expect(snapshot.assignments).toEqual({ "/repo/a.ts": "cl-1", "/repo/c.ts": "cl-1" });
    expect(snapshot.token).toBe(1);
    session.stop();
    rpc.dispose();
  });

  test("竞态：乱序应答只接受最新发起的（token 裁决）", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    session.refresh();
    respond(bridge, 1, { ...LIST_OK, changelists: [{ id: "default", name: "新" }] });
    respond(bridge, 0, { ...LIST_OK, changelists: [{ id: "default", name: "旧" }] });
    await sleep(0);
    expect(session.getSnapshot().changelists[0]!.name).toBe("新");
    expect(session.getSnapshot().token).toBe(1);
    session.stop();
    rpc.dispose();
  });

  test("加载失败：phase=error 保留旧数据；重试成功恢复并清错误", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    session.refresh();
    respond(bridge, 1, { ok: false, error: "cannot read changelists" });
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "error", error: "cannot read changelists" });
    expect(session.getSnapshot().changelists.length).toBe(2); // 旧数据保留
    session.refresh();
    respond(bridge, 2, LIST_OK);
    await sleep(0);
    expect(session.getSnapshot()).toMatchObject({ phase: "ready", error: null, token: 2 });
    session.stop();
    rpc.dispose();
  });

  test("stop 作废在途加载", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    session.stop();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    expect(session.getSnapshot().phase).toBe("loading");
    rpc.dispose();
  });

  test("create 成功：trim 后发 changelistCreate → busy 落回 → 重读元数据（token 递增）", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const creating = session.create("  任务 B \n");
    expect(session.getSnapshot().busy).toBe(true);
    expect(bridge.requests[1]).toMatchObject({ method: "changelistCreate", params: { name: "任务 B" } });
    respond(bridge, 1, { ok: true, id: "cl-2" });
    await creating;
    expect(session.getSnapshot().busy).toBe(false);
    expect(bridge.requests[2]).toMatchObject({ method: "changelists" });
    respond(bridge, 2, { ...LIST_OK, changelists: [...LIST_OK.changelists, { id: "cl-2", name: "任务 B" }] });
    await sleep(0);
    expect(session.getSnapshot().changelists.length).toBe(3);
    expect(session.getSnapshot().token).toBe(2);
    session.stop();
    rpc.dispose();
  });

  test("空 / 纯空白名称：create/rename 前端拒绝，不发 RPC", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    await session.create(" \n ");
    await session.rename("cl-1", "");
    expect(session.getSnapshot().error).toBe("分组名称不能为空");
    expect(bridge.requests.length).toBe(1); // 只有初始 changelists
    session.stop();
    rpc.dispose();
  });

  test("rename 允许 default（可改名）；成功重读", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const renaming = session.rename("default", "主变更");
    expect(bridge.requests[1]).toMatchObject({ method: "changelistRename", params: { id: "default", name: "主变更" } });
    respond(bridge, 1, { ok: true });
    await renaming;
    expect(bridge.requests[2]).toMatchObject({ method: "changelists" });
    session.stop();
    rpc.dispose();
  });

  test("remove default：前端拒绝（默认分组不可删除），不发 RPC", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    await session.remove("default");
    expect(session.getSnapshot().error).toBe("默认分组不可删除");
    expect(bridge.requests.length).toBe(1);
    session.stop();
    rpc.dispose();
  });

  test("remove 非 default：发 changelistDelete → 成功重读", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const removing = session.remove("cl-1");
    expect(bridge.requests[1]).toMatchObject({ method: "changelistDelete", params: { id: "cl-1" } });
    respond(bridge, 1, { ok: true });
    await removing;
    expect(bridge.requests[2]).toMatchObject({ method: "changelists" });
    session.stop();
    rpc.dispose();
  });

  test("assign：发 changelistAssign（default 即取消归类）→ 成功重读；空 path 不发", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const assigning = session.assign("/repo/b.ts", "cl-1");
    expect(bridge.requests[1]).toMatchObject({
      method: "changelistAssign",
      params: { path: "/repo/b.ts", changelistId: "cl-1" },
    });
    respond(bridge, 1, { ok: true });
    await assigning;
    expect(bridge.requests[2]).toMatchObject({ method: "changelists" });
    respond(bridge, 2, LIST_OK);
    await sleep(0);
    const unassigning = session.assign("/repo/a.ts", "default");
    expect(bridge.requests[3]).toMatchObject({
      method: "changelistAssign",
      params: { path: "/repo/a.ts", changelistId: "default" },
    });
    respond(bridge, 3, { ok: true });
    await unassigning;
    await session.assign("", "cl-1");
    expect(bridge.requests.filter((one) => one.method === "changelistAssign").length).toBe(2);
    session.stop();
    rpc.dispose();
  });

  test("写失败：错误落账，不重读；新动作发起时清错误", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const creating = session.create("任务 B");
    respond(bridge, 1, { ok: false, error: "cannot save changelists" });
    await creating;
    expect(session.getSnapshot()).toMatchObject({ busy: false, error: "cannot save changelists" });
    expect(bridge.requests.length).toBe(2); // 无重读
    const retry = session.create("任务 B");
    expect(session.getSnapshot().error).toBeNull();
    respond(bridge, 2, { ok: true, id: "cl-2" });
    await retry;
    session.stop();
    rpc.dispose();
  });

  test("busy 防重入：在途时再发 CRUD/归类被忽略", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const creating = session.create("任务 B");
    await session.create("任务 C");
    await session.assign("/repo/a.ts", "cl-1");
    await session.remove("cl-1");
    expect(bridge.requests.length).toBe(2); // 初始 changelists + 一次 create
    respond(bridge, 1, { ok: true, id: "cl-2" });
    await creating;
    session.stop();
    rpc.dispose();
  });

  test("stop 作废在途写操作：不落 busy/错误、不重读", async () => {
    const { bridge, rpc, cl } = setup();
    const session = new ChangelistSession(cl);
    session.start();
    respond(bridge, 0, LIST_OK);
    await sleep(0);
    const creating = session.create("任务 B");
    session.stop();
    respond(bridge, 1, { ok: true, id: "cl-2" });
    await creating;
    expect(session.getSnapshot().busy).toBe(true); // 快照停在在途态，不再落账
    expect(bridge.requests.length).toBe(2); // 无重读
    rpc.dispose();
  });
});

describe("ChangelistCommitSession", () => {
  const STATUS_OK = {
    ok: true,
    isRepo: true,
    branch: "main",
    repoTop: "/repo",
    files: [
      { path: "/repo/a.ts", status: "modified", index: " ", worktree: "M", staged: false },
      { path: "/repo/b.ts", status: "modified", index: "M", worktree: " ", staged: true },
      { path: "/repo/c.ts", status: "untracked", index: "?", worktree: "?", staged: false },
    ],
  };

  /** a.ts/c.ts 归 cl-1（未暂存），b.ts 归 default（已暂存） */
  async function commitSetup() {
    const { bridge, rpc, api, cl } = setup();
    const status = new GitStatusSession(api, bridge, 5);
    status.start();
    respond(bridge, 0, STATUS_OK);
    await sleep(0);
    const changelists = new ChangelistSession(cl);
    changelists.start();
    respond(bridge, 1, LIST_OK);
    await sleep(0);
    const session = new ChangelistCommitSession(api, status, changelists);
    return { bridge, rpc, status, changelists, session };
  }

  test("按组提交：gitCommitPaths 带该组全部文件路径（不预先暂存）；成功清 message 记 lastHash", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-1", "feat: 任务 A");
    const statusToken = status.getSnapshot().token;
    const clToken = changelists.getSnapshot().token;
    const committing = session.commit("cl-1");
    expect(session.getSnapshot().busy).toBe(true);
    // 严格隔离：只发 gitCommitPaths，paths = 该组全部文件（状态序 a 在前 c 在后），
    // 不预先 gitStage、不走 gitCommit（那会提交整个暂存区）
    expect(bridge.requests[2]).toMatchObject({
      method: "gitCommitPaths",
      params: { message: "feat: 任务 A", paths: ["/repo/a.ts", "/repo/c.ts"] },
    });
    expect(bridge.requests.filter((one) => one.method === "gitStage" || one.method === "gitCommit").length).toBe(0);
    respond(bridge, 2, { ok: true, hash: "abc1234" });
    await committing;
    expect(session.getSnapshot().busy).toBe(false);
    expect(session.getSnapshot().drafts["cl-1"]).toEqual({ message: "", error: null, lastHash: "abc1234" });
    // 成功刷新 gitStatus + changelists
    expect(bridge.requests[3]).toMatchObject({ method: "gitStatus" });
    expect(bridge.requests[4]).toMatchObject({ method: "changelists" });
    respond(bridge, 3, { ...STATUS_OK, files: [STATUS_OK.files[1]] });
    respond(bridge, 4, { ...LIST_OK, assignments: {} });
    await sleep(0);
    expect(status.getSnapshot().token).toBe(statusToken + 1);
    expect(changelists.getSnapshot().token).toBe(clToken + 1);
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("全已暂存的组：同样走 gitCommitPaths（仅本组路径，不动整个暂存区）", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("default", "fix: b");
    const committing = session.commit("default");
    expect(bridge.requests[2]).toMatchObject({
      method: "gitCommitPaths",
      params: { message: "fix: b", paths: ["/repo/b.ts"] },
    });
    respond(bridge, 2, { ok: true, hash: "def5678" });
    await committing;
    expect(bridge.requests.filter((one) => one.method === "gitStage" || one.method === "gitCommit").length).toBe(0);
    expect(session.getSnapshot().drafts["default"]).toMatchObject({ message: "", lastHash: "def5678" });
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("每组草稿独立：message/error/lastHash 互不串扰", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-1", "feat: A");
    session.setMessage("default", "fix: B");
    expect(session.getSnapshot().drafts["cl-1"]!.message).toBe("feat: A");
    expect(session.getSnapshot().drafts["default"]!.message).toBe("fix: B");
    const committing = session.commit("default");
    respond(bridge, 2, { ok: true, hash: "def5678" });
    await committing;
    expect(session.getSnapshot().drafts["cl-1"]!.message).toBe("feat: A"); // 别组草稿不受影响
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("空 / 纯空白 message：前端拒绝，不发 RPC，message 保留", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-1", " \n ");
    await session.commit("cl-1");
    expect(session.getSnapshot().drafts["cl-1"]).toMatchObject({ error: "提交信息不能为空", message: " \n " });
    expect(bridge.requests.length).toBe(2); // 初始 gitStatus + changelists
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("空分组 / 未知分组：前端拒绝（该分组没有变更），不发 RPC", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-unknown", "feat: x");
    await session.commit("cl-unknown");
    expect(session.getSnapshot().drafts["cl-unknown"]!.error).toBe("该分组没有变更");
    expect(bridge.requests.length).toBe(2);
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("commitPaths 失败：错误落账、message 保留供修改重试，不刷新", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-1", "feat: A");
    const committing = session.commit("cl-1");
    respond(bridge, 2, { ok: false, error: "git commit failed" });
    await committing;
    expect(session.getSnapshot()).toMatchObject({ busy: false });
    expect(session.getSnapshot().drafts["cl-1"]).toEqual({
      message: "feat: A",
      error: "git commit failed",
      lastHash: null,
    });
    expect(bridge.requests.length).toBe(3); // 失败不刷新
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("busy 跨组防重入：在途时别组提交被忽略（部分提交仍动仓库）", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-1", "feat: A");
    session.setMessage("default", "fix: B");
    const committing = session.commit("cl-1");
    await session.commit("default");
    expect(bridge.requests.filter((one) => one.method === "gitCommitPaths").length).toBe(1);
    respond(bridge, 2, { ok: true, hash: "abc1234" });
    await committing;
    expect(session.getSnapshot().drafts["default"]!.message).toBe("fix: B"); // 别组草稿未动
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("stop 作废在途应答：不清 message、不刷新", async () => {
    const { bridge, rpc, status, changelists, session } = await commitSetup();
    session.setMessage("cl-1", "feat: A");
    const committing = session.commit("cl-1");
    session.stop();
    respond(bridge, 2, { ok: true, hash: "abc1234" });
    await committing;
    expect(session.getSnapshot().drafts["cl-1"]!.message).toBe("feat: A");
    expect(bridge.requests.length).toBe(3); // 无 gitStatus / changelists 刷新
    changelists.stop();
    status.stop();
    rpc.dispose();
  });

  test("严格隔离（dev 夹具端到端）：仅本组文件进提交，其他组已暂存改动保留", async () => {
    const fs = buildFs();
    const git = buildGit();
    const cls = buildChangelists();
    // 分组 cl-1：src/main.ts（未暂存）+ NOTES.md（未跟踪）；
    // default 留 package.json（已暂存）、src/util.js（双侧）等
    handle(fs, git, "changelistCreate", { name: "任务 A" }, cls);
    handle(fs, git, "changelistAssign", { path: "/demo/project/src/main.ts", changelistId: "cl-1" }, cls);
    handle(fs, git, "changelistAssign", { path: "/demo/project/NOTES.md", changelistId: "cl-1" }, cls);
    const bridge = new FakeCodespaceBridge("/demo/project");
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    bridge.request = (id, method, paramsJson) => {
      FakeCodespaceBridge.prototype.request.call(bridge, id, method, paramsJson);
      const result = handle(fs, git, method, JSON.parse(paramsJson) as Record<string, unknown>, cls);
      setTimeout(() => bridge.emitResponse(id, result), 0);
    };
    const api = createGitApi(rpc);
    const status = new GitStatusSession(api, bridge, 5);
    status.start();
    const changelists = new ChangelistSession(createChangelistApi(rpc));
    changelists.start();
    await sleep(10);
    const session = new ChangelistCommitSession(api, status, changelists);
    session.setMessage("cl-1", "feat: 任务 A");
    await session.commit("cl-1");
    await sleep(10);
    // 仅本组两个文件进提交（状态序 modified 在前 untracked 在后）
    expect(git.commits[0]!.paths).toEqual(["src/main.ts", "NOTES.md"]);
    expect(git.files.some((one) => one.path === "/demo/project/src/main.ts")).toBe(false);
    expect(git.files.some((one) => one.path === "/demo/project/NOTES.md")).toBe(false);
    // 其他组已暂存改动保留（严格隔离）：package.json 仍暂存，util.js 双侧不动
    expect(git.files.find((one) => one.path === "/demo/project/package.json")).toMatchObject({ staged: true, index: "M" });
    expect(git.files.find((one) => one.path === "/demo/project/src/util.js")).toMatchObject({
      staged: true,
      index: "M",
      worktree: "M",
    });
    expect(git.diffs.has("staged:/demo/project/package.json")).toBe(true);
    // 成功刷新：状态快照里本组文件已消失，提交草稿落账
    expect(status.getSnapshot().files.some((one) => one.path === "/demo/project/src/main.ts")).toBe(false);
    expect(session.getSnapshot().drafts["cl-1"]).toMatchObject({ message: "", error: null });
    session.stop();
    changelists.stop();
    status.stop();
    rpc.dispose();
  });
});
