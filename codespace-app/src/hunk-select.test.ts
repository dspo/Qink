/**
 * hunk 行级选择补丁构造单测：splitHunk 拆分、可选行过滤、
 * buildLineSelectionHunk 的裁剪规则（未选 + 删除、未选 - 转 context、
 * context/note 保留纪律、@@ 行数重算、空新侧起点约定、空选择 null）。
 * 纯函数直测，不碰 React / 桥。
 */
import { describe, expect, test } from "bun:test";
import { extractRawHunks, parseUnifiedDiff } from "./git";
import { buildLineSelectionHunk, selectableHunkLines, splitHunk } from "./hunk-select";

const MIXED = "@@ -6,5 +6,6 @@ func\n ctx1\n-old1\n-old2\n+new1\n+new2\n+new3\n ctx2\n ctx3\n";
// body 序号：0=ctx1 1=-old1 2=-old2 3=+new1 4=+new2 5=+new3 6=ctx2 7=ctx3

describe("splitHunk", () => {
  test("拆头 + body（含 context/add/del/note），index 0-based 连续", () => {
    const split = splitHunk(MIXED)!;
    expect(split.header).toBe("@@ -6,5 +6,6 @@ func");
    expect(split.body.map((line) => line.kind)).toEqual([
      "context",
      "del",
      "del",
      "add",
      "add",
      "add",
      "context",
      "context",
    ]);
    expect(split.body.map((line) => line.index)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
  });

  test("note 行占 body 序号；尾换行不产生幻影行", () => {
    const split = splitHunk("@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n")!;
    expect(split.body.map((line) => line.kind)).toEqual(["del", "add", "note"]);
    expect(split.body.length).toBe(3);
  });

  test("非 @@ 头 / 空串 → null", () => {
    expect(splitHunk("")).toBeNull();
    expect(splitHunk("diff --git a/x b/x\n")).toBeNull();
    expect(splitHunk("+not a hunk\n")).toBeNull();
  });

  test("selectableHunkLines 只含 +/- 行（context/note 不可选）", () => {
    expect(selectableHunkLines(MIXED).map((line) => line.index)).toEqual([1, 2, 3, 4, 5]);
    expect(selectableHunkLines("@@ -1,1 +1,1 @@\n ctx\n")).toEqual([]);
  });
});

describe("buildLineSelectionHunk", () => {
  test("全选 → 与原 hunk 等价（行数不变、context/头注记保留）", () => {
    const patch = buildLineSelectionHunk(MIXED, new Set([1, 2, 3, 4, 5]))!;
    expect(patch).toBe(MIXED);
  });

  test("只选部分 + 行：未选 + 删除，- 全转 context，行数重算", () => {
    // 选 +new2（index 4）：old = 3 ctx + 2 转 ctx = 5；new = 5 ctx + 1 add = 6
    const patch = buildLineSelectionHunk(MIXED, new Set([4]))!;
    expect(patch).toBe("@@ -6,5 +6,6 @@ func\n ctx1\n old1\n old2\n+new2\n ctx2\n ctx3\n");
  });

  test("只选 - 行：删除保留，+ 全删，新侧行数 = context + 转 context 数", () => {
    // 选 -old1（index 1）：old = 5；new = 3 ctx + 1 转 ctx(old2) = 4
    const patch = buildLineSelectionHunk(MIXED, new Set([1]))!;
    expect(patch).toBe("@@ -6,5 +6,4 @@ func\n ctx1\n-old1\n old2\n ctx2\n ctx3\n");
  });

  test("混选：选中 +/- 保留，未选 + 删、未选 - 转 context", () => {
    const patch = buildLineSelectionHunk(MIXED, new Set([2, 3]))!;
    // old = 5；new = 3 ctx + old1 转 ctx + new1 = 5
    expect(patch).toBe("@@ -6,5 +6,5 @@ func\n ctx1\n old1\n-old2\n+new1\n ctx2\n ctx3\n");
  });

  test("纯删除 hunk 全选 -：新侧空 → 起点前移一行（unified 空范围约定）", () => {
    const raw = "@@ -5,2 +5,2 @@\n-a\n-b\n+x\n+y\n";
    const patch = buildLineSelectionHunk(raw, new Set([0, 1]))!;
    expect(patch).toBe("@@ -5,2 +4,0 @@\n-a\n-b\n");
  });

  test("纯新增 hunk（原新侧起点已是插入位）：部分选择保持起点", () => {
    const raw = "@@ -6,0 +7,3 @@\n+a\n+b\n+c\n";
    const patch = buildLineSelectionHunk(raw, new Set([1]))!;
    expect(patch).toBe("@@ -6,0 +7,1 @@\n+b\n");
  });

  test("无选中 +/- 行 / 只选 context → null（无可暂存内容）", () => {
    expect(buildLineSelectionHunk(MIXED, new Set())).toBeNull();
    expect(buildLineSelectionHunk(MIXED, new Set([0, 6, 7]))).toBeNull();
    expect(buildLineSelectionHunk("@@ -1,1 +1,1 @@\n ctx\n", new Set([0]))).toBeNull();
  });

  test("非法 hunk → null", () => {
    expect(buildLineSelectionHunk("not a hunk", new Set([0]))).toBeNull();
    expect(buildLineSelectionHunk("", new Set([0]))).toBeNull();
  });

  test("note 行：前一源行按原前缀保留才保留；被删/转 context 则丢弃", () => {
    const raw = "@@ -1,1 +1,1 @@\n-a\n+b\n\\ No newline at end of file\n";
    // 全选：+b 保留 → note 保留
    expect(buildLineSelectionHunk(raw, new Set([0, 1]))).toBe(raw);
    // 只选 -a：+b 被删 → note 丢弃
    expect(buildLineSelectionHunk(raw, new Set([0]))).toBe("@@ -1,1 +0,0 @@\n-a\n");
    // 只选 +b：-a 转 context；note 跟随 +b（保留）故仍保留
    expect(buildLineSelectionHunk(raw, new Set([1]))).toBe("@@ -1,1 +1,2 @@\n a\n+b\n\\ No newline at end of file\n");
    // note 跟随被转 context 的 - 行：丢弃（归属失真）
    const delNote = "@@ -1,1 +1,1 @@\n-a\n\\ No newline at end of file\n+b\n";
    expect(buildLineSelectionHunk(delNote, new Set([2]))).toBe("@@ -1,1 +1,2 @@\n a\n+b\n");
  });

  test("防御：剥掉空格前缀的 context 空行补回合法前缀", () => {
    const raw = "@@ -1,2 +1,2 @@\n\n-a\n+b\n";
    const patch = buildLineSelectionHunk(raw, new Set([1, 2]))!;
    expect(patch).toBe("@@ -1,2 +1,2 @@\n \n-a\n+b\n");
  });

  test("头行无 ,count（单行省略）也能解析；输出统一带 count", () => {
    const raw = "@@ -1 +1 @@\n-a\n+b\n";
    expect(buildLineSelectionHunk(raw, new Set([1]))).toBe("@@ -1,1 +1,2 @@\n a\n+b\n");
  });

  test("与 extractRawHunks / parseUnifiedDiff 序号对齐：第 N 段可独立构造", () => {
    const diff =
      "diff --git a/x b/x\nindex 111..222 100644\n--- a/x\n+++ b/x\n" +
      "@@ -1,2 +1,2 @@\n-a\n+b\n" +
      "@@ -10,1 +10,2 @@\n ctx\n+c\n+d\n";
    const hunks = extractRawHunks(diff);
    expect(hunks.length).toBe(2);
    // 第二段选 +c（body index 1）：ctx 保留、+d 删除
    expect(buildLineSelectionHunk(hunks[1]!, new Set([1]))).toBe("@@ -10,1 +10,2 @@\n ctx\n+c\n");
    // 解析行号与 body 对齐 sanity：第二段 hunk 头后第一行是 context
    const parsed = parseUnifiedDiff(diff);
    const secondHunk = parsed.findIndex((line) => line.kind === "hunk" && line.text.startsWith("@@ -10"));
    expect(parsed[secondHunk + 1]!.kind).toBe("context");
  });
});
