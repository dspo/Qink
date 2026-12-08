/**
 * CM6 对齐红线，机械化守卫。
 *
 * 设计（复杂度隔离施工第三项）：`@codemirror/*` 全工作区只在本包声明
 * （exact pin），pi-app 与 codespace-app 经本包子路径消费（与原包名 1:1
 * 映射：`@steer/editor/state` ⇔ `@codemirror/state`……）。历史上两 app 各自
 * 声明 CM6 依赖，任一端单独 bump 会造出双实例——`EditorView` 等类身份/类型
 * 冲突，直接打崩另一包的 typecheck 与测试，靠「bump 须两端同 PR」的人工
 * 纪律维持；现在唯一声明点 + 下面的断言让双实例从结构上不可能：
 *  1. 本包 @codemirror/* 依赖必须全部 exact（无 ^/~ 区间）；
 *  2. 两个 app 的 package.json 不得再出现任何 @codemirror/*。
 */

import { describe, expect, test } from "bun:test";
import { EditorState } from "./state";
import { EditorView } from "./view";

interface Pkg {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}

async function pkgOf(rel: string): Promise<Pkg> {
  return (await Bun.file(new URL(rel, import.meta.url)).json()) as Pkg;
}

/** 依赖区里出现过的 @codemirror/*（dependencies + devDependencies） */
function cmEntries(pkg: Pkg): Array<[string, string]> {
  return [...Object.entries(pkg.dependencies ?? {}), ...Object.entries(pkg.devDependencies ?? {})].filter(([name]) =>
    name.startsWith("@codemirror/"),
  );
}

describe("CM6 对齐红线", () => {
  test("本包 @codemirror/* 依赖全部 exact pin（无 ^/~ 区间）", async () => {
    const pkg = await pkgOf("../package.json");
    const entries = cmEntries(pkg);
    // 全集八件：state/view/commands/autocomplete/language/search/language-data/theme-one-dark
    expect(entries.length).toBe(8);
    for (const [name, range] of entries) {
      expect(range).toMatch(/^\d+\.\d+\.\d+$/);
      expect(name).toSatisfy((n: string) => /^@codemirror\/[a-z-]+$/.test(n));
    }
  });

  test("全仓 @codemirror/* 只在本包声明（扫描全部 workspace package.json）", async () => {
    // AGENTS.md 红线条文口径：全仓（不限两 app，framework/*、未来新增包同受
    // 约束）。扫描排除本包与 node_modules/dist/build，逐包断言零 CM6 声明。
    const root = new URL("../../", import.meta.url).pathname;
    const offenders: string[] = [];
    const skip = /(node_modules|dist|build|\.git)\//;
    for await (const rel of new Bun.Glob("**/package.json").scan({ cwd: root, dot: false })) {
      if (skip.test(rel) || rel === "editor/package.json") continue;
      const pkg = await pkgOf("../../" + rel);
      if (cmEntries(pkg).length > 0) offenders.push(rel);
    }
    expect(offenders).toEqual([]);
  });

  test("子路径导出可用：state/view 同源可用（identity 走 hoist 单实例）", () => {
    const state = EditorState.create({ doc: "hello" });
    expect(state.doc.toString()).toBe("hello");
    // EditorView.theme 是纯函数（不碰 DOM），返回 Extension
    expect(EditorView.theme({ "&": { color: "red" } })).toBeTruthy();
  });
});
