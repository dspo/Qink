/**
 * changelist 数据层单测：纯函数（default 归一化、归类查表、按分组重组、
 * 按组提交启用条件）直测；ChangelistApi 经假桥验证请求形状与应答防御。
 */
import { describe, expect, test } from "bun:test";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import type { GitFile } from "./bridge/types";
import {
  DEFAULT_CHANGELIST_ID,
  canCommitChangelist,
  changelistIdOf,
  createChangelistApi,
  groupByChangelist,
  normalizeChangelists,
} from "./changelist";

function file(path: string, status: GitFile["status"] = "modified"): GitFile {
  return { path, status, index: " ", worktree: "M", staged: false };
}

describe("normalizeChangelists", () => {
  test("缺 default 时合成（恒在）", () => {
    expect(normalizeChangelists([{ id: "cl-1", name: "任务 A" }])).toEqual([
      { id: "default", name: "Changes" },
      { id: "cl-1", name: "任务 A" },
    ]);
  });

  test("default 排最前，其余保持宿主顺序；已有 default 名保留（可改名）", () => {
    expect(
      normalizeChangelists([
        { id: "cl-1", name: "A" },
        { id: "default", name: "主变更" },
        { id: "cl-2", name: "B" },
      ]).map((cl) => cl.id),
    ).toEqual(["default", "cl-1", "cl-2"]);
    expect(normalizeChangelists([{ id: "default", name: "主变更" }])[0]!.name).toBe("主变更");
  });

  test("重复 id 先到先得（防御异常应答）", () => {
    expect(
      normalizeChangelists([
        { id: "cl-1", name: "先" },
        { id: "cl-1", name: "后" },
      ]),
    ).toEqual([
      { id: "default", name: "Changes" },
      { id: "cl-1", name: "先" },
    ]);
  });
});

describe("changelistIdOf", () => {
  test("有归类键 → 该分组；无键 → default", () => {
    expect(changelistIdOf("/repo/a.ts", { "/repo/a.ts": "cl-1" })).toBe("cl-1");
    expect(changelistIdOf("/repo/b.ts", { "/repo/a.ts": "cl-1" })).toBe(DEFAULT_CHANGELIST_ID);
  });
});

describe("groupByChangelist", () => {
  const cls = [
    { id: "cl-1", name: "任务 A" },
    { id: "default", name: "Changes" },
    { id: "cl-2", name: "任务 B" },
  ];

  test("按归类分组：default 最前恒定显示，空分组保留（CRUD 菜单落点）", () => {
    const groups = groupByChangelist([file("/repo/a.ts")], cls, { "/repo/a.ts": "cl-1" });
    expect(groups.map((group) => group.id)).toEqual(["default", "cl-1", "cl-2"]);
    expect(groups[0]!.files).toEqual([]);
    expect(groups[0]!.isDefault).toBe(true);
    expect(groups[1]!.files.map((one) => one.path)).toEqual(["/repo/a.ts"]);
    expect(groups[2]!.files).toEqual([]);
  });

  test("未归类文件归 default；归类键指向不存在的分组也归 default（防御旧快照）", () => {
    const groups = groupByChangelist([file("/repo/a.ts"), file("/repo/b.ts")], cls, { "/repo/b.ts": "gone" });
    expect(groups[0]!.files.map((one) => one.path)).toEqual(["/repo/a.ts", "/repo/b.ts"]);
  });

  test("组内按 CHANGE_ORDER 状态序（冲突最前、未跟踪垫底）+ 同状态路径序", () => {
    const files = [
      file("/repo/z.ts", "modified"),
      file("/repo/n.md", "untracked"),
      file("/repo/b.ts", "modified"),
      file("/repo/m.ts", "conflicted"),
      file("/repo/d.bin", "deleted"),
    ];
    const groups = groupByChangelist(files, [], {});
    expect(groups[0]!.files.map((one) => one.path)).toEqual([
      "/repo/m.ts",
      "/repo/d.bin",
      "/repo/b.ts",
      "/repo/z.ts",
      "/repo/n.md",
    ]);
  });

  test("changelists 缺 default：合成后未归类文件仍有落点", () => {
    const groups = groupByChangelist([file("/repo/a.ts")], [{ id: "cl-1", name: "A" }], {});
    expect(groups[0]).toMatchObject({ id: "default", name: "Changes", isDefault: true });
    expect(groups[0]!.files.length).toBe(1);
  });
});

describe("canCommitChangelist", () => {
  test("该组有文件 AND message trim 非空才启用", () => {
    expect(canCommitChangelist([file("/repo/a.ts")], "feat: x")).toBe(true);
    expect(canCommitChangelist([], "feat: x")).toBe(false);
    expect(canCommitChangelist([file("/repo/a.ts")], " \n\t")).toBe(false);
    expect(canCommitChangelist([], "")).toBe(false);
  });
});

describe("ChangelistApi（假桥）", () => {
  function setup() {
    const bridge = new FakeCodespaceBridge("/repo");
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const api = createChangelistApi(rpc);
    return { bridge, rpc, api };
  }

  function respond(bridge: FakeCodespaceBridge, index: number, result: unknown): void {
    bridge.emitResponse(bridge.requests[index]!.id, result);
  }

  test("list 发 changelists {}，changelists/assignments 落账", async () => {
    const { bridge, rpc, api } = setup();
    const listing = api.list();
    expect(bridge.requests[0]).toMatchObject({ method: "changelists", params: {} });
    respond(bridge, 0, {
      ok: true,
      changelists: [
        { id: "default", name: "Changes" },
        { id: "cl-1", name: "任务 A" },
      ],
      assignments: { "/repo/a.ts": "cl-1" },
    });
    expect(await listing).toEqual({
      changelists: [
        { id: "default", name: "Changes" },
        { id: "cl-1", name: "任务 A" },
      ],
      assignments: { "/repo/a.ts": "cl-1" },
    });
    rpc.dispose();
  });

  test("list 防御：非法条目丢弃、重复 id 先到先得、default 补齐、非字符串归类值丢弃", async () => {
    const { bridge, rpc, api } = setup();
    const listing = api.list();
    respond(bridge, 0, {
      ok: true,
      changelists: [
        { id: "cl-1", name: "A" },
        { id: "cl-1", name: "重复" },
        { id: 42, name: "非法" },
        { id: "cl-2", name: null },
        null,
      ],
      assignments: { "/repo/a.ts": "cl-1", "/repo/b.ts": 7, "/repo/c.ts": "" },
    });
    const result = await listing;
    expect(result.changelists).toEqual([
      { id: "default", name: "Changes" },
      { id: "cl-1", name: "A" },
    ]);
    expect(result.assignments).toEqual({ "/repo/a.ts": "cl-1" });
    rpc.dispose();
  });

  test("list ok:false / 形状不对抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const failing = api.list();
    respond(bridge, 0, { ok: false, error: "cannot read changelists" });
    await expect(failing).rejects.toThrow("cannot read changelists");
    const malformed = api.list();
    respond(bridge, 1, { changelists: [] });
    await expect(malformed).rejects.toThrow("changelists：应答缺少 ok 字段");
    rpc.dispose();
  });

  test("create 发 name 收 id；缺 id 抛 Error（契约防御）", async () => {
    const { bridge, rpc, api } = setup();
    const creating = api.create("任务 A");
    expect(bridge.requests[0]).toMatchObject({ method: "changelistCreate", params: { name: "任务 A" } });
    respond(bridge, 0, { ok: true, id: "cl-1" });
    expect(await creating).toBe("cl-1");
    const missing = api.create("任务 B");
    respond(bridge, 1, { ok: true });
    await expect(missing).rejects.toThrow("changelistCreate：应答缺少 id");
    rpc.dispose();
  });

  test("rename / remove / assign 参数原样透传；ok:false 抛 Error", async () => {
    const { bridge, rpc, api } = setup();
    const renaming = api.rename("default", "主变更");
    expect(bridge.requests[0]).toMatchObject({ method: "changelistRename", params: { id: "default", name: "主变更" } });
    respond(bridge, 0, { ok: true });
    await renaming;
    const removing = api.remove("default");
    expect(bridge.requests[1]).toMatchObject({ method: "changelistDelete", params: { id: "default" } });
    respond(bridge, 1, { ok: false, error: "cannot remove default changelist" });
    await expect(removing).rejects.toThrow("cannot remove default changelist");
    const assigning = api.assign("/repo/a.ts", "default");
    expect(bridge.requests[2]).toMatchObject({
      method: "changelistAssign",
      params: { path: "/repo/a.ts", changelistId: "default" },
    });
    respond(bridge, 2, { ok: true });
    await assigning;
    rpc.dispose();
  });
});
