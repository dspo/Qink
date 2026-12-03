/**
 * 主区选择态纯路由单测：文件/变更/提交/合并四态互斥、mainView 优先级、
 * clearCommit 返回、activePath。不认识 React，直接测纯函数。
 */
import { describe, expect, test } from "bun:test";
import type { GitCommit } from "./bridge/types";
import {
  EMPTY_SELECTION,
  activePath,
  clearCommit,
  mainView,
  selectChange,
  selectCommit,
  selectFile,
  selectMerge,
} from "./selection";

const COMMIT: GitCommit = {
  hash: "abc1234",
  author: "A",
  date: "2024-01-01T00:00:00Z",
  subject: "s",
  parents: [],
  refs: "",
};

describe("selection 路由", () => {
  test("仓库级提交（path 空）：全提交 diff，file 置 null，返回即回空态", () => {
    const selection = selectCommit("", COMMIT);
    expect(selection.file).toBeNull();
    expect(selection.commit).toEqual({ path: "", commit: COMMIT });
    expect(mainView(selection)).toBe("commit");
    expect(activePath(selection)).toBe("");
    expect(mainView(clearCommit(selection))).toBe("empty");
  });

  test("四态互斥：选文件清变更/提交/合并，选变更清文件/提交/合并，选提交保留 file", () => {
    expect(selectFile("/a.ts")).toEqual({ file: "/a.ts", change: null, commit: null, merge: null });
    expect(selectChange("/b.ts")).toEqual({ file: null, change: "/b.ts", commit: null, merge: null });
    const commit = selectCommit("/a.ts", COMMIT);
    expect(commit.file).toBe("/a.ts");
    expect(commit.change).toBeNull();
    expect(commit.commit).toEqual({ path: "/a.ts", commit: COMMIT });
    expect(commit.merge).toBeNull();
  });

  test("合并选择：清掉其余三态；其余 select* 也清合并", () => {
    expect(selectMerge("/m.ts")).toEqual({ file: null, change: null, commit: null, merge: "/m.ts" });
    expect(selectFile("/a.ts").merge).toBeNull();
    expect(selectChange("/b.ts").merge).toBeNull();
    expect(selectCommit("/a.ts", COMMIT).merge).toBeNull();
  });

  test("mainView 优先级：merge > commit > diff > preview > empty", () => {
    expect(mainView(EMPTY_SELECTION)).toBe("empty");
    expect(mainView(selectFile("/a.ts"))).toBe("preview");
    expect(mainView(selectChange("/b.ts"))).toBe("diff");
    expect(mainView(selectCommit("/a.ts", COMMIT))).toBe("commit");
    expect(mainView(selectMerge("/m.ts"))).toBe("merge");
  });

  test("clearCommit 回文件预览；无提交选择时引用不变", () => {
    const commit = selectCommit("/a.ts", COMMIT);
    expect(clearCommit(commit)).toEqual({ file: "/a.ts", change: null, commit: null, merge: null });
    const file = selectFile("/a.ts");
    expect(clearCommit(file)).toBe(file);
  });

  test("activePath：合并最优先，提交取其文件，其次变更，再次文件，空态 null", () => {
    expect(activePath(EMPTY_SELECTION)).toBeNull();
    expect(activePath(selectMerge("/m.ts"))).toBe("/m.ts");
    expect(activePath(selectFile("/a.ts"))).toBe("/a.ts");
    expect(activePath(selectChange("/b.ts"))).toBe("/b.ts");
    expect(activePath(selectCommit("/a.ts", COMMIT))).toBe("/a.ts");
  });
});
