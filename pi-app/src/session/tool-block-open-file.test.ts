/**
 * 工具卡「打开文件」的目标判定：只有 read/edit/write、已落定、带路径才给出
 * 动作（路径交给外壳按会话 cwd 解析）。
 */
import { describe, expect, test } from "bun:test";
import { openFileTarget } from "./tool-block";
import type { ToolEntry } from "../store/transcript";

function tool(overrides: Partial<ToolEntry> = {}): ToolEntry {
  return {
    kind: "tool",
    id: "tool:1",
    toolCallId: "call-1",
    title: "read",
    name: "read",
    status: "completed",
    output: "",
    diffs: [],
    ...overrides,
  };
}

describe("工具卡打开文件", () => {
  for (const kind of ["read", "edit", "write"] as const) {
    test(`${kind}：已落定且参数带 path → 返回路径`, () => {
      expect(openFileTarget(tool({ toolKind: kind, rawInput: { path: "src/a.ts" } }))).toBe("src/a.ts");
    });
  }

  test("path 只出现在 locations（结果不带 rawInput）也能打开", () => {
    expect(openFileTarget(tool({ toolKind: "read", locations: [{ path: "/tmp/b.ts" }] }))).toBe("/tmp/b.ts");
  });

  test("bash/grep 不提供打开文件", () => {
    expect(openFileTarget(tool({ toolKind: "execute", rawInput: { command: "ls" } }))).toBeUndefined();
    expect(openFileTarget(tool({ toolKind: "search", rawInput: { pattern: "x" } }))).toBeUndefined();
  });

  test("执行中（pending/in_progress）不提供", () => {
    for (const status of ["pending", "in_progress"] as const) {
      expect(openFileTarget(tool({ toolKind: "write", status, rawInput: { path: "src/a.ts" } }))).toBeUndefined();
    }
  });

  test("没有 path 不提供", () => {
    expect(openFileTarget(tool({ toolKind: "read", rawInput: { line: 1 } }))).toBeUndefined();
  });
});
