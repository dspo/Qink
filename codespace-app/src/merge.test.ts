/**
 * 合并冲突纯函数单测：parseConflicts（无冲突 / 单冲突 / 多冲突 / diff3
 * base / 标记带分支名 / EOF 无尾换行 / CRLF / 残缺回落）与 buildResolved
 * （四种选择 / both 顺序与补换行 / 未选择保底 / 无损往返）。
 */
import { describe, expect, test } from "bun:test";
import { buildResolved, conflictCount, parseConflicts, type ConflictSegment, type MergeChoice } from "./merge";

const SINGLE = `head
<<<<<<< HEAD
ours line
=======
theirs line
>>>>>>> feature/x
tail
`;

const DIFF3 = `<<<<<<< HEAD
ours
||||||| merged common ancestors
base a
base b
=======
theirs
>>>>>>> feature/y
`;

function conflictsOf(text: string): ConflictSegment[] {
  return parseConflicts(text).filter((segment): segment is ConflictSegment => segment.type === "conflict");
}

describe("parseConflicts", () => {
  test("无冲突 → 单 text 段（原文，含空文本）", () => {
    expect(parseConflicts("plain\ntext\n")).toEqual([{ type: "text", text: "plain\ntext\n" }]);
    expect(parseConflicts("")).toEqual([{ type: "text", text: "" }]);
    // 非标记的相似行不误判：6 个 / 8 个字符、行中出现的标记
    const near = "<<<<<< six\n>>>>>>>> eight\nxx <<<<<<< mid\n======= \n";
    expect(parseConflicts(near)).toEqual([{ type: "text", text: near }]);
  });

  test("单冲突：前后文本段 + ours/theirs 原始行 + 标签", () => {
    const segments = parseConflicts(SINGLE);
    expect(segments.length).toBe(3);
    expect(segments[0]).toEqual({ type: "text", text: "head\n" });
    expect(segments[1]).toMatchObject({
      type: "conflict",
      ours: "ours line\n",
      theirs: "theirs line\n",
      base: null,
      oursLabel: "HEAD",
      theirsLabel: "feature/x",
    });
    expect(segments[2]).toEqual({ type: "text", text: "tail\n" });
    expect(conflictCount(segments)).toBe(1);
  });

  test("多冲突：块间文本原样保留，序号有序", () => {
    const text = `a\n<<<<<<< HEAD\no1\n=======\nt1\n>>>>>>> b1\nmid\n<<<<<<< HEAD\no2\n=======\nt2\n>>>>>>> b2\nz\n`;
    const segments = parseConflicts(text);
    expect(segments.map((segment) => segment.type)).toEqual(["text", "conflict", "text", "conflict", "text"]);
    const conflicts = conflictsOf(text);
    expect(conflicts.map((one) => one.ours)).toEqual(["o1\n", "o2\n"]);
    expect(conflicts.map((one) => one.theirs)).toEqual(["t1\n", "t2\n"]);
    expect(conflictCount(segments)).toBe(2);
  });

  test("diff3 base 段：||||||| 与 ======= 之间归 base（保留原始行）", () => {
    const conflicts = conflictsOf(DIFF3);
    expect(conflicts.length).toBe(1);
    expect(conflicts[0]).toMatchObject({
      ours: "ours\n",
      base: "base a\nbase b\n",
      theirs: "theirs\n",
      oursLabel: "HEAD",
      theirsLabel: "feature/y",
    });
  });

  test("标记不带标签也识别；空 ours / 空 theirs", () => {
    const conflicts = conflictsOf("<<<<<<<\n=======\ntheirs\n>>>>>>>\n");
    expect(conflicts[0]).toMatchObject({ ours: "", theirs: "theirs\n", oursLabel: "", theirsLabel: "", base: null });
    const emptyTheirs = conflictsOf("<<<<<<< HEAD\nours\n=======\n>>>>>>> b\n");
    expect(emptyTheirs[0]).toMatchObject({ ours: "ours\n", theirs: "" });
  });

  test("EOF 无尾换行：theirs 最后一行不带 \\n 也保留原样", () => {
    const text = "<<<<<<< HEAD\nours\n=======\ntheirs last\n>>>>>>> b";
    const conflicts = conflictsOf(text);
    expect(conflicts[0]).toMatchObject({ ours: "ours\n", theirs: "theirs last\n", raw: text });
    const noNewlineTheirs = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> b";
    expect(conflictsOf(noNewlineTheirs)[0]!.theirs).toBe("theirs\n");
    const trulyNoNl = "<<<<<<< HEAD\nours\n=======\ntheirs>>>>>>> b";
    // >>>>>>> 不在行首整行 → 不闭合，整块回落文本
    expect(parseConflicts(trulyNoNl)).toEqual([{ type: "text", text: trulyNoNl }]);
  });

  test("CRLF 行尾：标记识别剥 \\r，各段原始行保留 \\r\\n", () => {
    const text = "<<<<<<< HEAD\r\nours\r\n=======\r\ntheirs\r\n>>>>>>> b\r\n";
    const conflicts = conflictsOf(text);
    expect(conflicts[0]).toMatchObject({ ours: "ours\r\n", theirs: "theirs\r\n", oursLabel: "HEAD", theirsLabel: "b" });
  });

  test("残缺块（未闭合）回落普通文本，原文一字不损", () => {
    const broken = `a\n<<<<<<< HEAD\nours\n=======\ntheirs\n`;
    expect(parseConflicts(broken)).toEqual([{ type: "text", text: broken }]);
    // 残缺块后面的完整块仍被识别
    const mixed = `<<<<<<< HEAD\nunclosed\n${SINGLE}`;
    const segments = parseConflicts(mixed);
    expect(conflictCount(segments)).toBe(1);
    expect(buildResolved(segments, [])).toBe(mixed);
  });

  test("theirs 内的 ======= 行是内容（只有 >>>>>>> 闭合）", () => {
    const text = "<<<<<<< HEAD\no\n=======\nline\n=======\n>>>>>>> b\n";
    expect(conflictsOf(text)[0]!.theirs).toBe("line\n=======\n");
  });
});

describe("buildResolved", () => {
  const segments = parseConflicts(SINGLE);

  test("采用当前 / 采用传入", () => {
    expect(buildResolved(segments, [{ kind: "ours" }])).toBe("head\nours line\ntail\n");
    expect(buildResolved(segments, [{ kind: "theirs" }])).toBe("head\ntheirs line\ntail\n");
  });

  test("采用两者：ours + theirs 顺序", () => {
    expect(buildResolved(segments, [{ kind: "both" }])).toBe("head\nours line\ntheirs line\ntail\n");
  });

  test("both：ours 无尾换行时补 \\n；空侧不补", () => {
    const noNl = parseConflicts("<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> b");
    // theirs 带 \n 而 ours 也带 \n：直接顺接
    expect(buildResolved(noNl, [{ kind: "both" }])).toBe("ours\ntheirs\n");
    const oursNoNl = conflictsOf("<<<<<<< HEAD\nours\n=======\nt\n>>>>>>> b\n");
    const patched = [{ ...oursNoNl[0]!, ours: "ours" }];
    expect(buildResolved(patched, [{ kind: "both" }])).toBe("ours\nt\n");
    expect(buildResolved([{ ...oursNoNl[0]!, ours: "" }], [{ kind: "both" }])).toBe("t\n");
    expect(buildResolved([{ ...oursNoNl[0]!, theirs: "" }], [{ kind: "both" }])).toBe("ours\n");
  });

  test("手动：用户编辑文本原样拼入", () => {
    expect(buildResolved(segments, [{ kind: "manual", text: "hand merged\n" }])).toBe("head\nhand merged\ntail\n");
    expect(buildResolved(segments, [{ kind: "manual", text: "" }])).toBe("head\ntail\n");
  });

  test("未选择（null / 越界）保留原始冲突块；多块各自独立", () => {
    expect(buildResolved(segments, [])).toBe(SINGLE);
    expect(buildResolved(segments, [null])).toBe(SINGLE);
    const multi = parseConflicts(`<<<<<<< HEAD\no1\n=======\nt1\n>>>>>>> b\nmid\n<<<<<<< HEAD\no2\n=======\nt2\n>>>>>>> b\n`);
    const choices: (MergeChoice | null)[] = [{ kind: "theirs" }, null];
    expect(buildResolved(multi, choices)).toBe(`t1\nmid\n<<<<<<< HEAD\no2\n=======\nt2\n>>>>>>> b\n`);
  });

  test("无损往返：全未选择的拼接 === 原文（含 diff3 / CRLF / 无尾换行）", () => {
    for (const text of [SINGLE, DIFF3, "no conflict", "", "<<<<<<< HEAD\nours\r\n=======\r\ntheirs\r\n>>>>>>> b\r\n"]) {
      expect(buildResolved(parseConflicts(text), [])).toBe(text);
    }
  });

  test("diff3：base 不参与任何选择的拼接", () => {
    const diff3 = parseConflicts(DIFF3);
    expect(buildResolved(diff3, [{ kind: "ours" }])).toBe("ours\n");
    expect(buildResolved(diff3, [{ kind: "both" }])).toBe("ours\ntheirs\n");
  });
});
