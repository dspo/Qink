/**
 * 开发夹具写侧单测：gitStage/gitUnstage 的暂存态翻转、gitStageHunk 的
 * hunk 迁移（部分暂存/取消暂存）、gitCommit 的新提交/清暂存/mtime 递增，
 * 以及安全边界（空 message / 无暂存 / 越界 / hunk 不匹配拒绝）。
 * 直接驱动内存夹具（handle + buildFs/buildGit），不经过 window / Qt。
 */
import { describe, expect, test } from "bun:test";
import { extractRawHunks } from "../git";
import { buildFs, buildGit, handle } from "./dev";
import type { GitFile } from "./types";

const ROOT = "/demo/project";

function setup() {
  return { fs: buildFs(), git: buildGit() };
}

function fileOf(git: ReturnType<typeof buildGit>, rel: string): GitFile {
  const file = git.files.find((one) => one.path === `${ROOT}/${rel}`);
  if (!file) throw new Error(`夹具缺文件：${rel}`);
  return file;
}

describe("gitStage（夹具）", () => {
  test("工作树改动 → 暂存：staged 翻转，index 承接 Y 位，diff 归暂存侧", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "gitStage", { paths: [`${ROOT}/src/main.ts`] });
    expect(result).toEqual({ ok: true });
    const file = fileOf(git, "src/main.ts");
    expect(file).toMatchObject({ staged: true, index: "M", worktree: " " });
    expect(git.diffs.has(`staged:${ROOT}/src/main.ts`)).toBe(true);
    expect(git.diffs.has(`worktree:${ROOT}/src/main.ts`)).toBe(false);
  });

  test("untracked → added（? → A），双侧改动文件 Y 位清空", () => {
    const { fs, git } = setup();
    handle(fs, git, "gitStage", { paths: [`${ROOT}/NOTES.md`, `${ROOT}/src/util.js`] });
    expect(fileOf(git, "NOTES.md")).toMatchObject({ status: "added", staged: true, index: "A", worktree: " " });
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: true, index: "M", worktree: " " });
  });

  test("越界 / 未命中 / 空 paths 拒绝", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitStage", { paths: ["/elsewhere/x.ts"] })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitStage", { paths: [`${ROOT}/clean.ts`] })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitStage", { paths: [] })).toMatchObject({ ok: false });
    expect(fileOf(git, "src/main.ts").staged).toBe(false); // 拒绝不落任何账
  });
});

describe("gitUnstage（夹具）", () => {
  test("纯暂存改动 → 回工作树：staged 翻转，Y 位承接 index，diff 归工作树侧", () => {
    const { fs, git } = setup();
    expect(fileOf(git, "package.json").staged).toBe(true);
    const result = handle(fs, git, "gitUnstage", { paths: [`${ROOT}/package.json`] });
    expect(result).toEqual({ ok: true });
    expect(fileOf(git, "package.json")).toMatchObject({ staged: false, index: " ", worktree: "M" });
    expect(git.diffs.has(`worktree:${ROOT}/package.json`)).toBe(true);
    expect(git.diffs.has(`staged:${ROOT}/package.json`)).toBe(false);
  });

  test("added（来自 untracked）→ 回到未跟踪；不丢工作树内容", () => {
    const { fs, git } = setup();
    handle(fs, git, "gitStage", { paths: [`${ROOT}/NOTES.md`] });
    handle(fs, git, "gitUnstage", { paths: [`${ROOT}/NOTES.md`] });
    expect(fileOf(git, "NOTES.md")).toMatchObject({ status: "untracked", staged: false, index: "?", worktree: "?" });
    const node = fs.get(`${ROOT}/NOTES.md`);
    expect(node?.kind === "file" && node.text).toContain("待办"); // 内容原封不动
  });

  test("双侧改动文件取消暂存：工作树改动保留", () => {
    const { fs, git } = setup();
    handle(fs, git, "gitUnstage", { paths: [`${ROOT}/src/util.js`] });
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: false, index: " ", worktree: "M" });
  });
});

describe("gitStageHunk（夹具）", () => {
  /** 给双侧改动的 util.js 注入两段 hunk 的工作树 diff（夹具初始没给它的 diff） */
  const H1 = "@@ -1,2 +1,2 @@\n // 演示 JavaScript 预览\n-export function sum(numbers) {\n+export function sum(ns) {\n";
  const H2 = "@@ -3,1 +3,1 @@\n-  return numbers.reduce((acc, n) => acc + n, 0);\n+  return ns.reduce((acc, n) => acc + n, 0);\n";
  const HEADER = "diff --git a/src/util.js b/src/util.js\nindex 1111111..2222222 100644\n--- a/src/util.js\n+++ b/src/util.js\n";
  const UTIL = `${ROOT}/src/util.js`;

  function twoHunks() {
    const { fs, git } = setup();
    git.diffs.set(`worktree:${UTIL}`, HEADER + H1 + H2);
    return { fs, git };
  }

  test("部分暂存：只迁移命中 hunk，两侧都有 diff，XY = M/M", () => {
    const { fs, git } = twoHunks();
    const result = handle(fs, git, "gitStageHunk", { path: UTIL, hunk: H1, reverse: false });
    expect(result).toEqual({ ok: true });
    expect(git.diffs.get(`staged:${UTIL}`)).toBe(HEADER + H1);
    expect(git.diffs.get(`worktree:${UTIL}`)).toBe(HEADER + H2);
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: true, index: "M", worktree: "M" });
  });

  test("全部 hunk 暂存后工作树侧清空（Y 位回空格）；再反向迁回一段", () => {
    const { fs, git } = twoHunks();
    handle(fs, git, "gitStageHunk", { path: UTIL, hunk: H1, reverse: false });
    handle(fs, git, "gitStageHunk", { path: UTIL, hunk: H2, reverse: false });
    expect(git.diffs.has(`worktree:${UTIL}`)).toBe(false);
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: true, index: "M", worktree: " " });
    // 取消暂存第二段：回工作树，暂存侧剩第一段
    expect(handle(fs, git, "gitStageHunk", { path: UTIL, hunk: H2, reverse: true })).toEqual({ ok: true });
    expect(git.diffs.get(`worktree:${UTIL}`)).toBe(HEADER + H2);
    expect(git.diffs.get(`staged:${UTIL}`)).toBe(HEADER + H1);
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: true, index: "M", worktree: "M" });
  });

  test("raw hunk 提取 → 透传全链路：extractRawHunks 的段直接命中", () => {
    const { fs, git } = twoHunks();
    const hunks = extractRawHunks(git.diffs.get(`worktree:${UTIL}`)!);
    expect(hunks).toEqual([H1, H2]);
    expect(handle(fs, git, "gitStageHunk", { path: UTIL, hunk: hunks[1]!, reverse: false })).toEqual({ ok: true });
    expect(git.diffs.get(`staged:${UTIL}`)).toBe(HEADER + H2);
  });

  test("单 hunk 文件（main.ts）：暂存后工作树侧无 diff；reverse 从暂存侧迁回", () => {
    const { fs, git } = setup();
    const path = `${ROOT}/src/main.ts`;
    const hunk = extractRawHunks(git.diffs.get(`worktree:${path}`)!)[0]!;
    expect(handle(fs, git, "gitStageHunk", { path, hunk, reverse: false })).toEqual({ ok: true });
    expect(git.diffs.has(`worktree:${path}`)).toBe(false);
    expect(fileOf(git, "src/main.ts")).toMatchObject({ staged: true, worktree: " " });
    // 夹具的 staged 侧初始另有一段不同的 diff：反向命中的是刚迁过去的那段
    expect(handle(fs, git, "gitStageHunk", { path, hunk, reverse: true })).toEqual({ ok: true });
    expect(git.diffs.get(`worktree:${path}`)).toContain(hunk);
  });

  test("hunk 不匹配 / 非 @@ 开头 / 无源侧 diff：拒绝且不落账（原子失败）", () => {
    const { fs, git } = twoHunks();
    const before = git.diffs.get(`worktree:${UTIL}`);
    expect(handle(fs, git, "gitStageHunk", { path: UTIL, hunk: "@@ -9,1 +9,1 @@\n-x\n+y\n", reverse: false })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitStageHunk", { path: UTIL, hunk: "not a hunk", reverse: false })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitStageHunk", { path: UTIL, hunk: H1, reverse: true })).toMatchObject({ ok: false }); // 无暂存侧 diff
    expect(git.diffs.get(`worktree:${UTIL}`)).toBe(before);
    expect(git.diffs.has(`staged:${UTIL}`)).toBe(false);
  });

  test("未跟踪 / 越界 / 未命中拒绝（未跟踪走文件级暂存）", () => {
    const { fs, git } = setup();
    const hunk = "@@ -0,0 +1,1 @@\n+x\n";
    expect(handle(fs, git, "gitStageHunk", { path: `${ROOT}/NOTES.md`, hunk, reverse: false })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitStageHunk", { path: "/elsewhere/x.ts", hunk, reverse: false })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitStageHunk", { path: `${ROOT}/clean.ts`, hunk, reverse: false })).toMatchObject({ ok: false });
  });

  test("尾换行宽容：不带 \\n 的 hunk 参数也命中", () => {
    const { fs, git } = twoHunks();
    expect(handle(fs, git, "gitStageHunk", { path: UTIL, hunk: H1.replace(/\n$/, ""), reverse: false })).toEqual({ ok: true });
  });
});

describe("gitCommit（夹具）", () => {
  test("空 message / 纯空白拒绝", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitCommit", { message: "" })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitCommit", { message: " \n " })).toMatchObject({ ok: false });
    expect(git.commits.length).toBe(7); // 夹具初始 DAG 不变
  });

  test("无暂存改动拒绝", () => {
    const { fs, git } = setup();
    const staged = git.files.filter((one) => one.staged).map((one) => one.path);
    handle(fs, git, "gitUnstage", { paths: staged });
    expect(handle(fs, git, "gitCommit", { message: "feat: x" })).toMatchObject({ ok: false });
  });

  test("成功：新提交进 DAG 头（subject 取首行、父接旧 head、HEAD 装饰前移）", () => {
    const { fs, git } = setup();
    const oldHead = git.commits[0]!;
    const result = handle(fs, git, "gitCommit", { message: "feat: 演示提交\n\n正文" }) as { ok: boolean; hash?: string };
    expect(result.ok).toBe(true);
    expect(result.hash ?? "").toMatch(/^[0-9a-f]{40}$/);
    const head = git.commits[0]!;
    expect(head.hash).toBe(result.hash ?? "");
    expect(head.subject).toBe("feat: 演示提交");
    expect(head.parents).toEqual([oldHead.hash]);
    expect(head.refs).toBe("HEAD -> main");
    expect(head.paths).toEqual(["package.json", "src/util.js", "src/merge.ts"]); // 初始已暂存三项（含冲突 U）
    expect(oldHead.refs).toBe("origin/main"); // HEAD 装饰从旧 head 摘走
  });

  test("成功：清暂存（纯暂存移除、双侧保留工作树侧）、mtime 递增、staged diff 清除", () => {
    const { fs, git } = setup();
    const node = fs.get(`${ROOT}/package.json`);
    const mtimeBefore = node?.kind === "file" ? node.mtime : 0;
    handle(fs, git, "gitCommit", { message: "feat: x" });
    expect(git.files.some((one) => one.path === `${ROOT}/package.json`)).toBe(false); // 纯暂存 → 移除
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: false, index: " ", worktree: "M" }); // 双侧 → 留工作树
    expect(git.files.every((one) => !one.staged)).toBe(true);
    expect(node?.kind === "file" && node.mtime).toBeGreaterThan(mtimeBefore);
    expect(git.diffs.has(`staged:${ROOT}/package.json`)).toBe(false);
  });

  test("暂存 → 提交全链路：staged 翻转 → 新提交含该文件 → 变更列表清空", () => {
    const { fs, git } = setup();
    handle(fs, git, "gitUnstage", { paths: git.files.filter((one) => one.staged).map((one) => one.path) });
    handle(fs, git, "gitStage", { paths: [`${ROOT}/src/main.ts`] });
    const result = handle(fs, git, "gitCommit", { message: "fix: main" }) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(git.commits[0]!.paths).toEqual(["src/main.ts"]);
    expect(git.files.some((one) => one.path === `${ROOT}/src/main.ts`)).toBe(false);
  });
});
