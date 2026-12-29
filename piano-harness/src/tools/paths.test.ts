/** read 路径选择器：oh-my-pi 语法的解析与行区间对齐。 */
import { describe, expect, test } from "bun:test";
import { type LineSpec, parseReadSelector, resolveLineSpecs } from "./paths";

describe("parseReadSelector", () => {
  const cases: Array<[string, { path: string; raw: boolean; lines: LineSpec[] }]> = [
    ["notes.txt", { path: "notes.txt", raw: false, lines: [] }],
    ["notes.txt:50", { path: "notes.txt", raw: false, lines: [{ start: 50, end: 50 }] }],
    ["notes.txt:50-", { path: "notes.txt", raw: false, lines: [{ start: 50 }] }],
    ["notes.txt:50-200", { path: "notes.txt", raw: false, lines: [{ start: 50, end: 200 }] }],
    ["notes.txt:50+150", { path: "notes.txt", raw: false, lines: [{ start: 50, count: 150 }] }],
    ["notes.txt:-60", { path: "notes.txt", raw: false, lines: [{ start: 0, tail: 60 }] }],
    ["notes.txt:5-16,960-973", { path: "notes.txt", raw: false, lines: [{ start: 5, end: 16 }, { start: 960, end: 973 }] }],
    ["notes.txt:19,59", { path: "notes.txt", raw: false, lines: [{ start: 19, end: 19 }, { start: 59, end: 59 }] }],
    ["notes.txt:raw", { path: "notes.txt", raw: true, lines: [] }],
    ["notes.txt:2-4:raw", { path: "notes.txt", raw: true, lines: [{ start: 2, end: 4 }] }],
    ["notes.txt:raw:2-4", { path: "notes.txt", raw: true, lines: [{ start: 2, end: 4 }] }],
    // Windows 盘符不是选择器
    ["C:\\Users\\me\\notes.txt", { path: "C:\\Users\\me\\notes.txt", raw: false, lines: [] }],
    ["C:/Users/me/notes.txt:3", { path: "C:/Users/me/notes.txt", raw: false, lines: [{ start: 3, end: 3 }] }],
    // 含冒号但尾部不像选择器的路径原样成立
    ["weird:name.txt", { path: "weird:name.txt", raw: false, lines: [] }],
    ["report:2026.txt", { path: "report:2026.txt", raw: false, lines: [] }],
  ];
  test.each(cases)("%s", (input, expected) => {
    expect(parseReadSelector(input)).toEqual(expected);
  });
});

describe("resolveLineSpecs", () => {
  test("空规格 → 空区间（调用方据此读整个文件）", () => {
    expect(resolveLineSpecs([], 100)).toEqual([]);
  });
  test("50+150 按 start 起计数，-60 取尾部", () => {
    expect(resolveLineSpecs([{ start: 50, count: 150 }], 1000)).toEqual([{ start: 50, end: 199 }]);
    expect(resolveLineSpecs([{ start: 0, tail: 60 }], 1000)).toEqual([{ start: 941, end: 1000 }]);
  });
  test("越过文件尾的区间被夹住；整段在文件外则丢弃", () => {
    expect(resolveLineSpecs([{ start: 90, end: 500 }], 100)).toEqual([{ start: 90, end: 100 }]);
    expect(resolveLineSpecs([{ start: 120, end: 200 }], 100)).toEqual([]);
  });
  test("相邻/重叠区间合并、顺序无关", () => {
    expect(
      resolveLineSpecs(
        [
          { start: 10, end: 12 },
          { start: 3, end: 5 },
          { start: 12, end: 14 },
        ],
        100,
      ),
    ).toEqual([
      { start: 3, end: 5 },
      { start: 10, end: 14 },
    ]);
  });
});
