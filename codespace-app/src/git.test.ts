/**
 * git 纯函数单测：徽标映射、目录聚合、变更分组、分支/相对日期展示、
 * unified diff 解析（行号推进、meta/hunk/note 分流）、raw hunk 提取
 * （行首 @@ 切分、与解析 hunk 对齐）。不碰 React / 桥。
 */
import { describe, expect, test } from "bun:test";
import type { GitBlameLine, GitFile } from "./bridge/types";
import {
  amendPayload,
  authorAbbr,
  blameByLine,
  blameTooltip,
  branchLabel,
  canAmend,
  canCommit,
  dirtyDirs,
  extractRawHunks,
  groupChanges,
  hasWorktreeChange,
  isUncommittedHash,
  isWithinRoot,
  parseUnifiedDiff,
  relativeDate,
  shortHash,
  stagedCount,
  statusByPath,
  unstagedPaths,
} from "./git";

function file(path: string, status: GitFile["status"], staged = false): GitFile {
  return { path, status, index: staged ? "M" : " ", worktree: "M", staged };
}

describe("statusByPath", () => {
  test("绝对路径 → 状态查表", () => {
    const map = statusByPath([file("/repo/a.ts", "modified"), file("/repo/b.ts", "untracked")]);
    expect(map.get("/repo/a.ts")).toBe("modified");
    expect(map.get("/repo/b.ts")).toBe("untracked");
    expect(map.get("/repo/c.ts")).toBeUndefined();
  });

  test("空列表 → 空表（非仓库不显示徽标）", () => {
    expect(statusByPath([]).size).toBe(0);
  });
});

describe("dirtyDirs", () => {
  test("含改动文件的全部祖先目录（到 / 为止）", () => {
    const dirs = dirtyDirs([file("/repo/src/deep/a.ts", "modified"), file("/repo/b.ts", "untracked")]);
    expect(dirs.has("/repo/src/deep")).toBe(true);
    expect(dirs.has("/repo/src")).toBe(true);
    expect(dirs.has("/repo")).toBe(true);
    expect(dirs.has("/")).toBe(true);
    expect(dirs.has("/repo/other")).toBe(false);
  });

  test("空列表 → 空集", () => {
    expect(dirtyDirs([]).size).toBe(0);
  });
});

describe("groupChanges", () => {
  const files = [
    file("/repo/z.ts", "modified"),
    file("/repo/a.ts", "modified"),
    file("/repo/new.ts", "untracked"),
    file("/repo/conflict.ts", "conflicted", true),
    file("/repo/staged.ts", "added", true),
    file("/repo/gone.ts", "deleted"),
  ];

  test("按状态分组：冲突最前、未跟踪垫底，组内按路径排序", () => {
    const groups = groupChanges(files, false);
    expect(groups.map((group) => group.status)).toEqual(["conflicted", "deleted", "modified", "added", "untracked"]);
    expect(groups[2]!.files.map((one) => one.path)).toEqual(["/repo/a.ts", "/repo/z.ts"]);
  });

  test("stagedOnly 只留已暂存（untracked 永不入选）", () => {
    const groups = groupChanges(files, true);
    expect(groups.map((group) => group.status)).toEqual(["conflicted", "added"]);
    expect(groups.flatMap((group) => group.files).map((one) => one.path)).toEqual([
      "/repo/conflict.ts",
      "/repo/staged.ts",
    ]);
  });

  test("空列表 → 空分组", () => {
    expect(groupChanges([], false)).toEqual([]);
  });
});

describe("分支与提交展示", () => {
  test("branchLabel：detached（空串）显示 (detached)", () => {
    expect(branchLabel("main")).toBe("main");
    expect(branchLabel("feat/x")).toBe("feat/x");
    expect(branchLabel("")).toBe("(detached)");
  });

  test("shortHash 取前 7 位", () => {
    expect(shortHash("0123456789abcdef")).toBe("0123456");
  });

  test("relativeDate：分钟/小时/天/月/年与未来时间", () => {
    const now = Date.parse("2026-01-15T12:00:00Z");
    expect(relativeDate("2026-01-15T11:59:30Z", now)).toBe("刚刚");
    expect(relativeDate("2026-01-15T11:30:00Z", now)).toBe("30 分钟前");
    expect(relativeDate("2026-01-15T09:00:00Z", now)).toBe("3 小时前");
    expect(relativeDate("2026-01-13T12:00:00Z", now)).toBe("2 天前");
    expect(relativeDate("2025-12-01T12:00:00Z", now)).toBe("1 个月前");
    expect(relativeDate("2025-01-10T12:00:00Z", now)).toBe("1 年前");
    expect(relativeDate("2026-01-15T13:00:00Z", now)).toBe("刚刚");
  });

  test("relativeDate：非法日期退回原文前 10 位", () => {
    expect(relativeDate("not-a-date", 0)).toBe("not-a-date");
    expect(relativeDate("")).toBe("");
  });
});

describe("parseUnifiedDiff", () => {
  const DIFF = [
    "diff --git a/a.ts b/a.ts",
    "index 1111111..2222222 100644",
    "--- a/a.ts",
    "+++ b/a.ts",
    "@@ -2,4 +2,5 @@ export function f() {",
    "   const a = 1;",
    "-  const b = 2;",
    "+  const b = 3;",
    "+  const c = 4;",
    "   return a + b;",
    "@@ -10,2 +11,1 @@",
    "-old",
    "\\ No newline at end of file",
    "+new",
  ].join("\n");

  test("空 diff → 空行集", () => {
    expect(parseUnifiedDiff("")).toEqual([]);
  });

  test("hunk 外的头行归 meta", () => {
    const lines = parseUnifiedDiff(DIFF);
    expect(lines.slice(0, 4).map((line) => line.kind)).toEqual(["meta", "meta", "meta", "meta"]);
    expect(lines[0]!.text).toBe("diff --git a/a.ts b/a.ts");
  });

  test("hunk 头解析起始行号，行号按 context 双推 / add 推新 / del 推旧", () => {
    const lines = parseUnifiedDiff(DIFF);
    expect(lines[4]).toEqual({ kind: "hunk", text: "@@ -2,4 +2,5 @@ export function f() {", oldLine: null, newLine: null });
    expect(lines[5]).toEqual({ kind: "context", text: "  const a = 1;", oldLine: 2, newLine: 2 });
    expect(lines[6]).toEqual({ kind: "del", text: "  const b = 2;", oldLine: 3, newLine: null });
    expect(lines[7]).toEqual({ kind: "add", text: "  const b = 3;", oldLine: null, newLine: 3 });
    expect(lines[8]).toEqual({ kind: "add", text: "  const c = 4;", oldLine: null, newLine: 4 });
    expect(lines[9]).toEqual({ kind: "context", text: "  return a + b;", oldLine: 4, newLine: 5 });
  });

  test("第二个 hunk 重置行号；\\ 注释归 note 不推行号", () => {
    const lines = parseUnifiedDiff(DIFF);
    expect(lines[10]!.kind).toBe("hunk");
    expect(lines[11]).toEqual({ kind: "del", text: "old", oldLine: 10, newLine: null });
    expect(lines[12]).toEqual({ kind: "note", text: "\\ No newline at end of file", oldLine: null, newLine: null });
    expect(lines[13]).toEqual({ kind: "add", text: "new", oldLine: null, newLine: 11 });
  });

  test("hunk 内以 -/+ 开头的内容行不误判为 meta（--- / +++ 只在 hunk 外是 meta）", () => {
    const diff = ["@@ -1,1 +1,1 @@", "--- something", "+++ other"].join("\n");
    const lines = parseUnifiedDiff(diff);
    expect(lines[1]).toEqual({ kind: "del", text: "-- something", oldLine: 1, newLine: null });
    expect(lines[2]).toEqual({ kind: "add", text: "++ other", oldLine: null, newLine: 1 });
  });

  test("无 count 的 hunk 头（-1 +1）与新增文件（-0,0）", () => {
    const lines = parseUnifiedDiff(["@@ -1 +1 @@", "-a", "+b"].join("\n"));
    expect(lines[1]!.oldLine).toBe(1);
    expect(lines[2]!.newLine).toBe(1);
    const added = parseUnifiedDiff(["@@ -0,0 +1,2 @@", "+first", "+second"].join("\n"));
    expect(added[1]!.newLine).toBe(1);
    expect(added[2]!.newLine).toBe(2);
  });

  test("末尾换行不产生多余空行；防御性接受剥了前导空格的空 context 行", () => {
    const lines = parseUnifiedDiff("@@ -1,1 +1,1 @@\n \n");
    expect(lines.length).toBe(2);
    expect(lines[1]).toEqual({ kind: "context", text: "", oldLine: 1, newLine: 1 });
    const bare = parseUnifiedDiff("@@ -1,1 +1,1 @@\n\n");
    expect(bare[1]!.kind).toBe("context");
  });

  test("diff --git 开新文件段：回到 meta 态", () => {
    const diff = ["diff --git a/x b/x", "@@ -1 +1 @@", "-a", "+b", "diff --git a/y b/y", "--- a/y", "+++ b/y"].join("\n");
    const lines = parseUnifiedDiff(diff);
    expect(lines[4]!.kind).toBe("meta");
    expect(lines[5]!.kind).toBe("meta");
    expect(lines[6]!.kind).toBe("meta");
  });
});

describe("extractRawHunks", () => {
  const HEADER = ["diff --git a/a.ts b/a.ts", "index 1111111..2222222 100644", "--- a/a.ts", "+++ b/a.ts"].join("\n");

  test("空 diff / 只有文件头无 hunk → 空数组", () => {
    expect(extractRawHunks("")).toEqual([]);
    expect(extractRawHunks(HEADER + "\n")).toEqual([]);
  });

  test("单 hunk：返回含头行与全部前缀行的原始文本，文件头不入 hunk", () => {
    const hunk = "@@ -2,3 +2,4 @@ fn()\n ctx\n-old\n+new\n+extra\n";
    expect(extractRawHunks(HEADER + "\n" + hunk)).toEqual([hunk]);
  });

  test("多 hunk：按行首 @@ 切分，头行闭合 @@ 不误切（indexOf 陷阱）", () => {
    const h1 = "@@ -1,2 +1,2 @@\n-a\n+b\n";
    const h2 = "@@ -10,1 +10,1 @@ section @@ marker\n-x\n+y\n";
    const hunks = extractRawHunks(HEADER + "\n" + h1 + h2);
    expect(hunks).toEqual([h1, h2]);
  });

  test("内容行含 @@（非行首）不切分：+@@ / -@@ / 空格@@ 都是普通前缀行", () => {
    const hunk = "@@ -1,3 +1,3 @@\n+@@ -9 +9 @@\n-@@ fake\n @@ context @@\n";
    expect(extractRawHunks(HEADER + "\n" + hunk)).toEqual([hunk]);
  });

  test("\\ No newline 标记保留在所属 hunk 内", () => {
    const h1 = "@@ -1,1 +1,1 @@\n-old\n\\ No newline at end of file\n+new\n\\ No newline at end of file\n";
    const h2 = "@@ -5,1 +5,1 @@\n-a\n+b\n";
    expect(extractRawHunks(HEADER + "\n" + h1 + h2)).toEqual([h1, h2]);
  });

  test("与 parseUnifiedDiff 的 hunk 分组对齐：第 N 段对应第 N 个 hunk 头", () => {
    const diff =
      HEADER +
      "\n@@ -2,4 +2,5 @@ export function f() {\n   const a = 1;\n-  const b = 2;\n+  const b = 3;\n+  const c = 4;\n   return a + b;\n@@ -10,2 +11,1 @@\n-old\n\\ No newline at end of file\n+new\n";
    const raw = extractRawHunks(diff);
    const heads = parseUnifiedDiff(diff).filter((line) => line.kind === "hunk");
    expect(raw.length).toBe(heads.length);
    raw.forEach((hunk, index) => expect(hunk.split("\n")[0]).toBe(heads[index]!.text));
  });

  test("多文件段：diff --git 断段，后续文件头不混进上一 hunk", () => {
    const h1 = "@@ -1 +1 @@\n-a\n+b\n";
    const h2 = "@@ -1 +1 @@\n-c\n+d\n";
    const diff = "diff --git a/x b/x\n--- a/x\n+++ b/x\n" + h1 + "diff --git a/y b/y\n--- a/y\n+++ b/y\n" + h2;
    expect(extractRawHunks(diff)).toEqual([h1, h2]);
  });

  test("末尾无换行的防御补齐：每段都以 \n 结尾（git apply 要求）", () => {
    const hunks = extractRawHunks("@@ -1 +1 @@\n-a\n+b");
    expect(hunks).toEqual(["@@ -1 +1 @@\n-a\n+b\n"]);
  });
});

describe("isWithinRoot（D-2 沙箱过滤）", () => {
  test("root 本身与子树内为真；外部/前缀相似路径为假", () => {
    expect(isWithinRoot("/repo", "/repo")).toBe(true);
    expect(isWithinRoot("/repo/a.ts", "/repo")).toBe(true);
    expect(isWithinRoot("/repo/sub/b.ts", "/repo")).toBe(true);
    expect(isWithinRoot("/elsewhere/c.ts", "/repo")).toBe(false);
    expect(isWithinRoot("/repo-extra/x.ts", "/repo")).toBe(false);
  });
  test("root 带尾斜杠与空 root 宽容", () => {
    expect(isWithinRoot("/repo/a.ts", "/repo/")).toBe(true);
    expect(isWithinRoot("/any/x.ts", "")).toBe(true);
  });
});

describe("blame 展示辅助", () => {
  const line = (n: number, hash = "abc1234"): GitBlameLine => ({
    line: n, hash, author: "Ada Lovelace", date: "2024-01-01T00:00:00Z", summary: "init",
  });

  test("isUncommittedHash：全零哨兵", () => {
    expect(isUncommittedHash("0000000")).toBe(true);
    expect(isUncommittedHash("abc1234")).toBe(false);
  });

  test("authorAbbr：CJK 取姓、拉丁双词首字母、单词前两位、空名 ?", () => {
    expect(authorAbbr("陈中run")).toBe("陈");
    expect(authorAbbr("Ada Lovelace")).toBe("AL");
    expect(authorAbbr("plato")).toBe("PL");
    expect(authorAbbr("  ")).toBe("?");
  });

  test("blameByLine：1-based 查表，越界丢弃，缺行 null，重复后者胜", () => {
    const table = blameByLine([line(1), line(3), line(3, "def5678"), line(9)], 3);
    expect(table.length).toBe(3);
    expect(table[0]?.hash).toBe("abc1234");
    expect(table[1]).toBeNull();
    expect(table[2]?.hash).toBe("def5678");
  });

  test("blameTooltip：未提交专门提示；已提交含 summary/author/短 hash", () => {
    expect(blameTooltip(line(1, "0000000"))).toBe("未提交的更改");
    const tip = blameTooltip(line(1));
    expect(tip).toContain("init");
    expect(tip).toContain("Ada Lovelace");
    expect(tip).toContain("abc1234".slice(0, 7));
  });
});

describe("暂存/提交纯函数", () => {
  const worktreeOnly: GitFile = { path: "/repo/w.ts", status: "modified", index: " ", worktree: "M", staged: false };
  const stagedOnly: GitFile = { path: "/repo/s.ts", status: "modified", index: "M", worktree: " ", staged: true };
  const both: GitFile = { path: "/repo/b.ts", status: "modified", index: "M", worktree: "M", staged: true };
  const untracked: GitFile = { path: "/repo/n.ts", status: "untracked", index: "?", worktree: "?", staged: false };

  test("hasWorktreeChange：Y 位非空即有未暂存改动（untracked ? 也算）", () => {
    expect(hasWorktreeChange(worktreeOnly)).toBe(true);
    expect(hasWorktreeChange(untracked)).toBe(true);
    expect(hasWorktreeChange(both)).toBe(true);
    expect(hasWorktreeChange(stagedOnly)).toBe(false);
  });

  test("unstagedPaths：「全部暂存」目标 = 工作树侧有改动的文件（纯暂存文件不入选）", () => {
    expect(unstagedPaths([worktreeOnly, stagedOnly, both, untracked])).toEqual([
      "/repo/w.ts",
      "/repo/b.ts",
      "/repo/n.ts",
    ]);
    expect(unstagedPaths([])).toEqual([]);
  });

  test("stagedCount：只数已暂存文件", () => {
    expect(stagedCount([worktreeOnly, stagedOnly, both, untracked])).toBe(2);
    expect(stagedCount([])).toBe(0);
  });

  test("canCommit：有暂存 AND message trim 非空才启用", () => {
    expect(canCommit([stagedOnly], "feat: x")).toBe(true);
    expect(canCommit([worktreeOnly, untracked], "feat: x")).toBe(false); // 无暂存
    expect(canCommit([stagedOnly], "")).toBe(false);
    expect(canCommit([stagedOnly], " \n\t ")).toBe(false); // 纯空白
    expect(canCommit([], "feat: x")).toBe(false);
  });
});

describe("amend 纯函数", () => {
  const head = { hash: "abc1234", author: "a", date: "2026-01-01T00:00:00Z", subject: "s", parents: [], refs: "" };

  test("canAmend：开关开启且 HEAD 已加载才启用（消息/暂存不参与——空消息走 noEdit）", () => {
    expect(canAmend(true, head)).toBe(true);
    expect(canAmend(true, null)).toBe(false);
    expect(canAmend(false, head)).toBe(false);
    expect(canAmend(false, null)).toBe(false);
  });

  test("amendPayload：trim 非空 → 改消息；空/纯空白 → noEdit 保留原消息", () => {
    expect(amendPayload("  new subject  ")).toEqual({ message: "new subject", noEdit: false });
    expect(amendPayload("")).toEqual({ message: "", noEdit: true });
    expect(amendPayload("   \n ")).toEqual({ message: "", noEdit: true });
  });
});
