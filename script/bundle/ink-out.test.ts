/**
 * live tail 处置单测（issue_24 交付期构建观感修复）：benign 噪音不占 tail
 * （字面 ERROR 误报成构建错误且挤掉真输出），活动_timestamp 仍更新；真输出照收、50 行上限。
 */
import { describe, expect, test } from "bun:test";
import { appendOut } from "./ui/out-tail";

function active() {
  return { out: [] as { line: string; err: boolean; benign: boolean }[], lastOutputAt: 0 };
}

describe("appendOut", () => {
  test("benign 行不进 live tail，但更新活动时间", () => {
    const a = active();
    appendOut(a, { line: "ERROR: Cannot resolve rpath \"@rpath/QtMultimedia.framework/Versions/A/QtMultimedia\"", err: true, benign: true });
    expect(a.out).toEqual([]);
    expect(a.lastOutputAt).toBeGreaterThan(0);
  });

  test("真输出照收（含 stderr 非 benign）", () => {
    const a = active();
    appendOut(a, { line: "ERROR: real compile failure", err: true, benign: false });
    expect(a.out).toEqual([{ line: "ERROR: real compile failure", err: true, benign: false }]);
  });

  test("50 行上限shift", () => {
    const a = active();
    for (let i = 0; i < 60; i++) appendOut(a, { line: `line ${i}`, err: false, benign: false });
    expect(a.out.length).toBe(50);
    expect(a.out[0]!.line).toBe("line 10");
    expect(a.out[49]!.line).toBe("line 59");
  });

  test("benign 不挤占真输出 tail", () => {
    const a = active();
    appendOut(a, { line: "real 1", err: false, benign: false });
    for (let i = 0; i < 60; i++) appendOut(a, { line: `ERROR: noise ${i}`, err: true, benign: true });
    appendOut(a, { line: "real 2", err: false, benign: false });
    expect(a.out.map((l) => l.line)).toEqual(["real 1", "real 2"]);
  });
});
