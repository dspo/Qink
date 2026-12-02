/**
 * 树与路径辅助单测：排序（dirs 在前、按名）、隐藏过滤、面包屑、
 * fsChanged 刷新集；readDir 封装的防御性排序经假桥 + RPC 走一遍。
 */
import { describe, expect, test } from "bun:test";
import type { FsEntry } from "./bridge/types";
import { FakeCodespaceBridge } from "./bridge/fake";
import { createRpc } from "./bridge/rpc";
import { createFsApi } from "./fs";
import {
  baseName,
  breadcrumbs,
  chainFromRoot,
  dirsToRefresh,
  parentPath,
  relativePath,
  sortEntries,
  visibleEntries,
} from "./tree";

function entry(name: string, kind: FsEntry["kind"], hidden = false): FsEntry {
  return { name, path: `/root/${name}`, kind, size: 0, mtime: 0, hidden };
}

describe("sortEntries", () => {
  test("dirs 在前，同类按名排序", () => {
    const sorted = sortEntries([
      entry("z.ts", "file"),
      entry("beta", "dir"),
      entry("a.ts", "file"),
      entry("alpha", "dir"),
      entry("link", "symlink"),
    ]);
    expect(sorted.map((one) => one.name)).toEqual(["alpha", "beta", "a.ts", "link", "z.ts"]);
  });

  test("不改原数组", () => {
    const input = [entry("b", "file"), entry("a", "dir")];
    sortEntries(input);
    expect(input.map((one) => one.name)).toEqual(["b", "a"]);
  });
});

describe("visibleEntries", () => {
  test("默认过滤隐藏文件，开关打开则全显", () => {
    const entries = [entry("src", "dir"), entry(".git", "dir", true), entry(".env", "file", true)];
    expect(visibleEntries(entries, false).map((one) => one.name)).toEqual(["src"]);
    expect(visibleEntries(entries, true).length).toBe(3);
  });
});

describe("路径辅助", () => {
  test("parentPath / baseName", () => {
    expect(parentPath("/root/src/main.ts")).toBe("/root/src");
    expect(parentPath("/root")).toBe("/");
    expect(parentPath("/")).toBe("/");
    expect(baseName("/root/src/main.ts")).toBe("main.ts");
    expect(baseName("/root")).toBe("root");
  });

  test("relativePath：root 自身为空，root 内剥前缀，root 外原样", () => {
    expect(relativePath("/root", "/root")).toBe("");
    expect(relativePath("/root", "/root/src/a.ts")).toBe("src/a.ts");
    expect(relativePath("/root", "/elsewhere/a.ts")).toBe("/elsewhere/a.ts");
    expect(relativePath("/", "/a.ts")).toBe("a.ts");
  });

  test("breadcrumbs：root 段 + 各级祖先段", () => {
    expect(breadcrumbs("/work/repo", "/work/repo/src/app/main.ts")).toEqual([
      { name: "repo", path: "/work/repo" },
      { name: "src", path: "/work/repo/src" },
      { name: "app", path: "/work/repo/src/app" },
      { name: "main.ts", path: "/work/repo/src/app/main.ts" },
    ]);
    expect(breadcrumbs("/work/repo", "/work/repo")).toEqual([{ name: "repo", path: "/work/repo" }]);
  });

  test("chainFromRoot：含 root 与自身的目录链；root 外为空", () => {
    expect(chainFromRoot("/r", "/r/a/b")).toEqual(["/r", "/r/a", "/r/a/b"]);
    expect(chainFromRoot("/r", "/r")).toEqual(["/r"]);
    expect(chainFromRoot("/r", "/r2/a")).toEqual([]);
  });
});

describe("dirsToRefresh", () => {
  test("变更文件 → 已加载的父目录；变更目录本身若已加载也刷新", () => {
    const loaded = ["/r", "/r/src", "/r/src/deep"];
    expect(dirsToRefresh(["/r/src/a.ts"], loaded).sort()).toEqual(["/r/src"]);
    expect(dirsToRefresh(["/r/src"], loaded).sort()).toEqual(["/r", "/r/src"]);
  });

  test("未加载的目录不刷新；重复去重", () => {
    expect(dirsToRefresh(["/r/other/a.ts"], ["/r", "/r/src"])).toEqual([]);
    expect(dirsToRefresh(["/r/src/a.ts", "/r/src/b.ts"], ["/r/src"])).toEqual(["/r/src"]);
  });

  test("深层变更只命中最近的已加载祖先（父目录未加载则不动）", () => {
    expect(dirsToRefresh(["/r/src/deep/x.ts"], ["/r", "/r/src/deep"])).toEqual(["/r/src/deep"]);
  });
});

describe("fs.readDir（假桥 + RPC）", () => {
  test("宿主乱序的 entries 防御性再排序；ok:false 抛错", async () => {
    const bridge = new FakeCodespaceBridge();
    const rpc = createRpc(bridge, { timeoutMs: 500 });
    const api = createFsApi(rpc);
    const pending = api.readDir("/root");
    bridge.emitResponse(bridge.requests[0]!.id, {
      ok: true,
      entries: [entry("z.ts", "file"), entry("src", "dir"), entry("a.ts", "file")],
    });
    expect((await pending).map((one) => one.name)).toEqual(["src", "a.ts", "z.ts"]);

    const failed = api.readDir("/nope");
    bridge.emitResponse(bridge.requests[1]!.id, { ok: false, error: "路径不存在" });
    await expect(failed).rejects.toThrow("路径不存在");
    rpc.dispose();
  });
});
