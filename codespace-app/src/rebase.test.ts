/**
 * 交互式 rebase 纯函数单测：HEAD 第一父链提取（含 merge 平铺 / detached /
 * 浅 log / 环防御）、初始行、上移下移、todo 构造（执行序反转）与前端把关、
 * base 裁决（链上最旧提交的父；根提交拒绝）。不碰 React / 桥。
 */
import { describe, expect, test } from "bun:test";
import type { GitCommit } from "./bridge/types";
import { devCommits } from "./bridge/dev";
import {
  buildRebaseTodo,
  headChain,
  initialRebaseEntries,
  moveRebaseEntry,
  rebaseBase,
  rebaseTodoError,
  type RebaseEntry,
} from "./rebase";

function commit(hash: string, parents: string[], refs = "", subject = `subj ${hash}`): GitCommit {
  return { hash, author: "a", date: "2026-01-01T00:00:00Z", subject, parents, refs };
}

/** 线性三条：C(HEAD) → B → A(根) */
const LINEAR = [
  commit("c".repeat(40), ["b".repeat(40)], "HEAD -> main"),
  commit("b".repeat(40), ["a".repeat(40)]),
  commit("a".repeat(40), []),
];

describe("headChain", () => {
  test("从 HEAD 沿第一父链取最近 N 条（新→旧）", () => {
    expect(headChain(LINEAR).map((one) => one.hash)).toEqual(LINEAR.map((one) => one.hash));
    expect(headChain(LINEAR, 2).map((one) => one.hash)).toEqual([LINEAR[0]!.hash, LINEAR[1]!.hash]);
    expect(headChain(LINEAR, 0)).toEqual([]);
  });

  test("DAG（dev 夹具）：merge 走第一父（T→M→C→B→A），feature 分支不入链", () => {
    const chain = headChain(devCommits());
    expect(chain.map((one) => one.subject.slice(0, 4))).toEqual(["docs", "merg", "chor", "fix:", "init"]);
  });

  test("detached HEAD（裸 HEAD 装饰）也能找到链头", () => {
    const detached = [commit("c".repeat(40), ["b".repeat(40)], "HEAD"), commit("b".repeat(40), [])];
    expect(headChain(detached).length).toBe(2);
  });

  test("无 HEAD 装饰 → 空数组（入口不展示）；父不在列表（浅 log）即止", () => {
    expect(headChain([commit("a".repeat(40), [])])).toEqual([]);
    const shallow = [commit("c".repeat(40), ["b".repeat(40)], "HEAD -> main")];
    expect(headChain(shallow).map((one) => one.hash)).toEqual(["c".repeat(40)]);
  });

  test("环防御：父指针成环不死循环", () => {
    const a = commit("a".repeat(40), ["b".repeat(40)], "HEAD -> main");
    const b = commit("b".repeat(40), ["a".repeat(40)]);
    expect(headChain([a, b]).length).toBe(2);
  });
});

describe("initialRebaseEntries / moveRebaseEntry", () => {
  test("初始行全 pick，展示序新→旧", () => {
    const entries = initialRebaseEntries(LINEAR);
    expect(entries.map((one) => one.action)).toEqual(["pick", "pick", "pick"]);
    expect(entries[0]!.hash).toBe(LINEAR[0]!.hash);
  });

  test("上移/下移交换相邻行；越界 no-op 返回原引用", () => {
    const entries = initialRebaseEntries(LINEAR);
    const down = moveRebaseEntry(entries, 0, 1);
    expect(down.map((one) => one.hash)).toEqual([entries[1]!.hash, entries[0]!.hash, entries[2]!.hash]);
    const up = moveRebaseEntry(down, 1, -1);
    expect(up.map((one) => one.hash)).toEqual(entries.map((one) => one.hash));
    expect(moveRebaseEntry(entries, 0, -1)).toBe(entries);
    expect(moveRebaseEntry(entries, 2, 1)).toBe(entries);
    expect(moveRebaseEntry(entries, -1, 1)).toBe(entries);
  });
});

describe("buildRebaseTodo", () => {
  test("执行序 = 展示序反转（最旧在前），格式 action hash subject", () => {
    const entries: RebaseEntry[] = [
      { hash: "c".repeat(40), subject: "newest", action: "pick" },
      { hash: "b".repeat(40), subject: "middle", action: "fixup" },
      { hash: "a".repeat(40), subject: "oldest", action: "pick" },
    ];
    expect(buildRebaseTodo(entries)).toEqual([
      `pick ${"a".repeat(40)} oldest`,
      `fixup ${"b".repeat(40)} middle`,
      `pick ${"c".repeat(40)} newest`,
    ]);
  });

  test("空列表 → 空 todo", () => {
    expect(buildRebaseTodo([])).toEqual([]);
  });
});

describe("rebaseTodoError", () => {
  const entry = (action: RebaseEntry["action"]): RebaseEntry => ({ hash: "x", subject: "s", action });

  test("空列表 / 全 drop / 首个保留非 pick → 拒绝", () => {
    expect(rebaseTodoError([])).not.toBeNull();
    expect(rebaseTodoError([entry("drop"), entry("drop")])).not.toBeNull();
    expect(rebaseTodoError([entry("squash"), entry("pick")])).not.toBeNull();
    expect(rebaseTodoError([entry("drop"), entry("fixup"), entry("pick")])).not.toBeNull();
  });

  test("首条 pick / 前置 drop 后 pick → 合法；后续 squash/fixup/drop 随意", () => {
    expect(rebaseTodoError([entry("pick"), entry("squash"), entry("fixup"), entry("drop")])).toBeNull();
    expect(rebaseTodoError([entry("drop"), entry("pick"), entry("squash")])).toBeNull();
  });
});

describe("rebaseBase", () => {
  test("base = 链上最旧提交的父 hash（与用户排序无关——按原始链算）", () => {
    const chain = headChain(LINEAR, 2); // C, B → base = B 的父 A
    expect(rebaseBase(chain)).toEqual({ base: "a".repeat(40) });
  });

  test("范围含根提交（无父）→ 错误；空链 → 错误", () => {
    expect("error" in rebaseBase(headChain(LINEAR))).toBe(true);
    expect("error" in rebaseBase([])).toBe(true);
  });

  test("浅 log：最旧提交的父不在列表也能取 hash 作 base", () => {
    const shallow = [commit("c".repeat(40), ["b".repeat(40)], "HEAD -> main")];
    expect(rebaseBase(headChain(shallow))).toEqual({ base: "b".repeat(40) });
  });
});
