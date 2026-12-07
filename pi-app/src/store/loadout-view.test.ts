/**
 * loadout 明细视图开合态（store/loadout-view）的单测：评审 M1 —— 开合仓
 * （目录级 collapsedRows / 分区级 sectionOpenStates）按会话 id 建键活在模块级，
 * 生命周期跟 store 走：resetStore 一并清，同一 sessionId 重开回到默认口径
 * （显式记录没了），不随时间累积。
 *
 * 定稿转换（editable true→false）的清仓属 store 事实，在 store/loadout 的
 * patchLoadout：行为面由 init-loadout.test.tsx 的「定稿转换在 store 层清仓」
 * 走桥验到（横幅未挂载也生效）。
 */
import { describe, expect, test } from "bun:test";
import {
  collapsedRows,
  resetLoadoutViewState,
  rowCollapsed,
  sectionOpen,
  sectionOpenStates,
  toggleRowCollapsed,
  toggleSection,
} from "./loadout-view";
import { resetStore } from "./sessions";

describe("loadout 视图开合态的生命周期（评审 M1）", () => {
  test("分区开合：显式记录优先，缺省随 editable", () => {
    toggleSection("s-default", "skills", true); // 编辑态缺省展开 → 显式收起
    expect(sectionOpen("s-default", "skills", true)).toBe(false);
    toggleSection("s-default", "skills", true); // 再点 → 显式展开
    expect(sectionOpen("s-default", "skills", true)).toBe(true);
    // 无记录时随 editable 推导：编辑态全展开、定稿态全折叠
    expect(sectionOpen("s-absent", "warnings", true)).toBe(true);
    expect(sectionOpen("s-absent", "warnings", false)).toBe(false);
  });

  test("resetStore 清分区与目录开合态：同一 sessionId 重开回到默认（不泄漏）", () => {
    toggleSection("s-reset", "skills", true);
    toggleSection("s-reset", "skills", true); // → 显式展开（覆盖定稿态默认折叠）
    toggleRowCollapsed("s-reset", "skills", "alpha", false); // 根行默认展开 → 显式收起
    expect(sectionOpen("s-reset", "skills", false)).toBe(true);
    expect(rowCollapsed("s-reset", "skills", "alpha", false)).toBe(true);
    expect(sectionOpenStates.value["s-reset"]).toBeDefined();

    resetStore();

    // 显式记录没了：缺省重新随 editable / 深度推导
    expect(sectionOpen("s-reset", "skills", false)).toBe(false);
    expect(rowCollapsed("s-reset", "skills", "alpha", false)).toBe(false);
    expect(sectionOpenStates.value).toEqual({});
    expect(collapsedRows.value).toEqual({});
  });

  test("目录行折叠：显式覆写优先，缺省按调用方给的深度口径", () => {
    // 深行（depth≥1）缺省收起；根行缺省展开
    expect(rowCollapsed("s-row", "skills", "deep", true)).toBe(true);
    expect(rowCollapsed("s-row", "skills", "root", false)).toBe(false);
    toggleRowCollapsed("s-row", "skills", "root", false); // 点根行 → 显式收起
    expect(rowCollapsed("s-row", "skills", "root", false)).toBe(true);
    toggleRowCollapsed("s-row", "skills", "deep", true); // 点深行 → 显式展开
    expect(rowCollapsed("s-row", "skills", "deep", true)).toBe(false);
  });

  test("resetLoadoutViewState 单独可调（resetStore 的组成部分，幂等）", () => {
    toggleSection("s-direct", "tools", false);
    collapsedRows.value = { "s-direct|tools|gamma": false };
    resetLoadoutViewState();
    expect(sectionOpenStates.value).toEqual({});
    expect(collapsedRows.value).toEqual({});
    // 再调一次不抛错（空仓直接赋值）
    expect(() => resetLoadoutViewState()).not.toThrow();
  });
});
