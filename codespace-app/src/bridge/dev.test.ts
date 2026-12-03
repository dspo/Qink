/**
 * 开发夹具写侧单测：gitStage/gitUnstage 的暂存态翻转、gitStageHunk 的
 * hunk 迁移（部分暂存/取消暂存）、gitCommit 的新提交/清暂存/mtime 递增、
 * gitCommitPaths 的部分提交严格隔离（仅指定路径进提交，其余暂存保留），
 * 以及安全边界（空 message / 空 paths / 无暂存 / 越界 / hunk 不匹配拒绝）；
 * changelists 五件套的分组元数据模拟（CRUD/归类/持久化）。
 * 直接驱动内存夹具（handle + buildFs/buildGit/buildChangelists），不经过 window / Qt。
 */
import { describe, expect, test } from "bun:test";
import { extractRawHunks } from "../git";
import { buildLineSelectionHunk, selectableHunkLines } from "../hunk-select";
import { buildChangelists, buildFs, buildGit, handle } from "./dev";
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

describe("gitCommitPaths（夹具）", () => {
  test("空 message / 纯空白 / 空 paths / 非数组 paths 拒绝（DAG 不变）", () => {
    const { fs, git } = setup();
    const paths = [`${ROOT}/src/main.ts`];
    expect(handle(fs, git, "gitCommitPaths", { message: "", paths })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitCommitPaths", { message: " \n ", paths })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitCommitPaths", { message: "feat: x", paths: [] })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitCommitPaths", { message: "feat: x" })).toMatchObject({ ok: false });
    expect(git.commits.length).toBe(7); // 夹具初始 DAG 不变
  });

  test("越界 / 未命中拒绝（不落任何账）", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitCommitPaths", { message: "feat: x", paths: ["/elsewhere/x.ts"] })).toMatchObject({
      ok: false,
    });
    expect(handle(fs, git, "gitCommitPaths", { message: "feat: x", paths: [`${ROOT}/clean.ts`] })).toMatchObject({
      ok: false,
    });
    expect(git.commits.length).toBe(7);
    expect(fileOf(git, "package.json").staged).toBe(true); // 拒绝不碰暂存区
  });

  test("严格隔离：仅指定路径进提交（未暂存也取工作树内容），其余暂存保留", () => {
    const { fs, git } = setup();
    const oldHead = git.commits[0]!;
    const result = handle(fs, git, "gitCommitPaths", {
      message: "feat: 部分提交\n\n正文",
      paths: [`${ROOT}/src/main.ts`],
    }) as { ok: boolean; hash?: string };
    expect(result.ok).toBe(true);
    expect(result.hash ?? "").toMatch(/^[0-9a-f]{40}$/);
    const head = git.commits[0]!;
    expect(head.hash).toBe(result.hash ?? "");
    expect(head.subject).toBe("feat: 部分提交");
    expect(head.parents).toEqual([oldHead.hash]);
    expect(head.refs).toBe("HEAD -> main");
    expect(head.paths).toEqual(["src/main.ts"]);
    expect(oldHead.refs).toBe("origin/main"); // HEAD 装饰从旧 head 摘走
    // 指定路径取工作树内容：离开变更列表，两侧 diff 清除
    expect(git.files.some((one) => one.path === `${ROOT}/src/main.ts`)).toBe(false);
    expect(git.diffs.has(`worktree:${ROOT}/src/main.ts`)).toBe(false);
    // 其余暂存保留：package.json 仍暂存、util.js 双侧不动
    expect(fileOf(git, "package.json")).toMatchObject({ staged: true, index: "M", worktree: " " });
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: true, index: "M", worktree: "M" });
    expect(git.diffs.has(`staged:${ROOT}/package.json`)).toBe(true);
  });

  test("双侧改动文件：工作树内容整体进提交（两侧都清）；mtime 递增", () => {
    const { fs, git } = setup();
    const node = fs.get(`${ROOT}/src/util.js`);
    const mtimeBefore = node?.kind === "file" ? node.mtime : 0;
    expect(
      handle(fs, git, "gitCommitPaths", { message: "fix: util", paths: [`${ROOT}/src/util.js`] }),
    ).toMatchObject({ ok: true });
    expect(git.files.some((one) => one.path === `${ROOT}/src/util.js`)).toBe(false);
    expect(git.diffs.has(`staged:${ROOT}/src/util.js`)).toBe(false);
    expect(git.diffs.has(`worktree:${ROOT}/src/util.js`)).toBe(false);
    expect(node?.kind === "file" && node.mtime).toBeGreaterThan(mtimeBefore);
    expect(fileOf(git, "package.json").staged).toBe(true); // 其他暂存不动
  });

  test("未跟踪文件可进部分提交；重复路径去重（只记一次）", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "gitCommitPaths", {
      message: "docs: notes",
      paths: [`${ROOT}/NOTES.md`, `${ROOT}/NOTES.md`],
    }) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(git.commits[0]!.paths).toEqual(["NOTES.md"]);
    expect(git.files.some((one) => one.path === `${ROOT}/NOTES.md`)).toBe(false);
  });
});

describe("changelists（夹具）", () => {
  function clSetup() {
    return { ...setup(), cls: buildChangelists() };
  }

  test("load：default 恒在（Changes），assignments 初始为空", () => {
    const { fs, git, cls } = clSetup();
    expect(handle(fs, git, "changelists", {}, cls)).toEqual({
      ok: true,
      changelists: [{ id: "default", name: "Changes" }],
      assignments: {},
    });
  });

  test("create：trim 名称、确定性 id 递增；空 / 纯空白拒绝", () => {
    const { fs, git, cls } = clSetup();
    expect(handle(fs, git, "changelistCreate", { name: "  任务 A \n" }, cls)).toEqual({ ok: true, id: "cl-1" });
    expect(handle(fs, git, "changelistCreate", { name: "任务 B" }, cls)).toEqual({ ok: true, id: "cl-2" });
    expect(handle(fs, git, "changelistCreate", { name: " \n " }, cls)).toMatchObject({ ok: false });
    const loaded = handle(fs, git, "changelists", {}, cls) as { changelists: { id: string; name: string }[] };
    expect(loaded.changelists).toEqual([
      { id: "default", name: "Changes" },
      { id: "cl-1", name: "任务 A" },
      { id: "cl-2", name: "任务 B" },
    ]);
  });

  test("rename：含 default 可改名；空名 / 不存在拒绝", () => {
    const { fs, git, cls } = clSetup();
    expect(handle(fs, git, "changelistRename", { id: "default", name: "主变更" }, cls)).toEqual({ ok: true });
    expect(handle(fs, git, "changelistRename", { id: "default", name: " " }, cls)).toMatchObject({ ok: false });
    expect(handle(fs, git, "changelistRename", { id: "nope", name: "x" }, cls)).toMatchObject({ ok: false });
    const loaded = handle(fs, git, "changelists", {}, cls) as { changelists: { id: string; name: string }[] };
    expect(loaded.changelists[0]).toEqual({ id: "default", name: "主变更" });
  });

  test("assign：归类 / default 取消归类（删键）；未知分组 / 越界 / 空 path 拒绝", () => {
    const { fs, git, cls } = clSetup();
    handle(fs, git, "changelistCreate", { name: "任务 A" }, cls);
    const path = `${ROOT}/src/main.ts`;
    expect(handle(fs, git, "changelistAssign", { path, changelistId: "cl-1" }, cls)).toEqual({ ok: true });
    expect((handle(fs, git, "changelists", {}, cls) as { assignments: Record<string, string> }).assignments).toEqual({
      [path]: "cl-1",
    });
    expect(handle(fs, git, "changelistAssign", { path, changelistId: "default" }, cls)).toEqual({ ok: true });
    expect((handle(fs, git, "changelists", {}, cls) as { assignments: Record<string, string> }).assignments).toEqual({});
    expect(handle(fs, git, "changelistAssign", { path, changelistId: "nope" }, cls)).toMatchObject({ ok: false });
    expect(handle(fs, git, "changelistAssign", { path: "/elsewhere/x.ts", changelistId: "cl-1" }, cls)).toMatchObject({
      ok: false,
    });
    expect(handle(fs, git, "changelistAssign", { path: "", changelistId: "cl-1" }, cls)).toMatchObject({ ok: false });
  });

  test("delete：default 不可删；不存在拒绝；成功后其文件归 default（归类键清除）", () => {
    const { fs, git, cls } = clSetup();
    handle(fs, git, "changelistCreate", { name: "任务 A" }, cls);
    handle(fs, git, "changelistCreate", { name: "任务 B" }, cls);
    handle(fs, git, "changelistAssign", { path: `${ROOT}/src/main.ts`, changelistId: "cl-1" }, cls);
    handle(fs, git, "changelistAssign", { path: `${ROOT}/NOTES.md`, changelistId: "cl-2" }, cls);
    expect(handle(fs, git, "changelistDelete", { id: "default" }, cls)).toMatchObject({ ok: false });
    expect(handle(fs, git, "changelistDelete", { id: "nope" }, cls)).toMatchObject({ ok: false });
    expect(handle(fs, git, "changelistDelete", { id: "cl-1" }, cls)).toEqual({ ok: true });
    const loaded = handle(fs, git, "changelists", {}, cls) as {
      changelists: { id: string }[];
      assignments: Record<string, string>;
    };
    expect(loaded.changelists.map((one) => one.id)).toEqual(["default", "cl-2"]);
    // cl-1 的归类键清除（文件归 default）；cl-2 的不受影响
    expect(loaded.assignments).toEqual({ [`${ROOT}/NOTES.md`]: "cl-2" });
  });

  test("跨调用持久化：同一 cls 实例，CRUD/归类结果在后续 load 可见（内存 map 模拟宿主 JSON）", () => {
    const { fs, git, cls } = clSetup();
    handle(fs, git, "changelistCreate", { name: "任务 A" }, cls);
    handle(fs, git, "changelistAssign", { path: `${ROOT}/src/util.js`, changelistId: "cl-1" }, cls);
    // git 写操作与分组元数据正交：暂存/提交不动 assignments
    handle(fs, git, "gitStage", { paths: [`${ROOT}/src/util.js`] }, cls);
    const loaded = handle(fs, git, "changelists", {}, cls) as { assignments: Record<string, string> };
    expect(loaded.assignments).toEqual({ [`${ROOT}/src/util.js`]: "cl-1" });
  });
});

describe("search（夹具）", () => {
  test("fixed-string 跨文件命中：path/line/text，路径排序 + 行号升序", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "search", { query: "message" }) as {
      ok: boolean;
      matches: { path: string; line: number; text: string }[];
      truncated: boolean;
    };
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(false);
    // 只有 src/main.ts 含 message（三行）
    expect(result.matches.map((one) => one.path)).toEqual([
      `${ROOT}/src/main.ts`,
      `${ROOT}/src/main.ts`,
      `${ROOT}/src/main.ts`,
    ]);
    expect(result.matches.map((one) => one.line)).toEqual([8, 9, 10]);
    expect(result.matches[0]!.text).toContain("const message");
  });

  test("默认大小写敏感；caseInsensitive=true 忽略大小写", () => {
    const { fs, git } = setup();
    const sensitive = handle(fs, git, "search", { query: "console" }) as { matches: unknown[] };
    const insensitive = handle(fs, git, "search", { query: "CONSOLE", caseInsensitive: true }) as { matches: unknown[] };
    expect(sensitive.matches.length).toBeGreaterThan(0);
    expect(insensitive.matches.length).toBe(sensitive.matches.length);
    expect((handle(fs, git, "search", { query: "CONSOLE" }) as { matches: unknown[] }).matches).toEqual([]);
    // 大小写混合命中：Greeter/greeter 都在 insensitive 结果里
    const mixed = handle(fs, git, "search", { query: "GREETER", caseInsensitive: true }) as { matches: unknown[] };
    expect(mixed.matches.length).toBeGreaterThan(
      (handle(fs, git, "search", { query: "greeter" }) as { matches: unknown[] }).matches.length,
    );
  });

  test("regex=true 扩展正则；非法正则 → ok:false", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "search", { query: "greet\\(name", regex: true }) as { matches: { line: number }[] };
    expect(result.matches.length).toBe(2); // 接口声明 + 实现
    expect((handle(fs, git, "search", { query: "greet(name", regex: true }) as { ok: boolean }).ok).toBe(false);
    // fixed-string 不解释元字符：字面命中
    const fixed = handle(fs, git, "search", { query: "greet(name" }) as { matches: unknown[] };
    expect(fixed.matches.length).toBe(2);
  });

  test("空查询 / 无匹配 → 空 matches（非错误）", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "search", { query: "" })).toEqual({ ok: true, matches: [], truncated: false });
    expect(handle(fs, git, "search", { query: "   " })).toEqual({ ok: true, matches: [], truncated: false });
    expect(handle(fs, git, "search", { query: "绝不存在的词" })).toEqual({ ok: true, matches: [], truncated: false });
  });

  test("跳过二进制 / 非 UTF-8 / 超大文件（镜像 git grep -I）", () => {
    const { fs, git } = setup();
    // blob.bin / legacy-gbk.txt / big.log 都不可文本搜索；bom.txt 可搜
    const result = handle(fs, git, "search", { query: "content" }) as { matches: { path: string }[] };
    expect(result.matches.map((one) => one.path)).toEqual([`${ROOT}/bom.txt`]);
  });

  test("超 limit → truncated:true，matches 截到 limit", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "search", { query: "e", limit: 3 }) as {
      matches: unknown[];
      truncated: boolean;
    };
    expect(result.matches.length).toBe(3);
    expect(result.truncated).toBe(true);
  });

  test("未跟踪文件也命中（--untracked）；末尾换行不报幻影行", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "search", { query: "待办" }) as {
      matches: { path: string; line: number; text: string }[];
    };
    expect(result.matches).toEqual([{ path: `${ROOT}/NOTES.md`, line: 1, text: "# 待办（未跟踪演示文件）" }]);
    const empty = handle(fs, git, "search", { query: "^$", regex: true }) as { matches: { path: string; line: number }[] };
    // 各夹具文件末尾换行不算一行；只有真空行命中
    for (const match of empty.matches) {
      const node = fs.get(match.path);
      const lines = node?.kind === "file" ? (node.text ?? "").split("\n") : [];
      expect(lines[match.line - 1]).toBe("");
      expect(match.line).toBeLessThan(lines.length);
    }
  });
});

describe("gitAmend（夹具）", () => {
  test("noEdit 保留原消息：HEAD 换新 hash，父/HEAD 装饰保留，提交数不变", () => {
    const { fs, git } = setup();
    const head = git.commits[0]!;
    const oldSubject = head.subject;
    const oldParents = head.parents;
    const result = handle(fs, git, "gitAmend", { message: "", noEdit: true }) as { ok: boolean; hash: string };
    expect(result.ok).toBe(true);
    expect(git.commits.length).toBe(7);
    expect(git.commits[0]!.hash).toBe(result.hash);
    expect(git.commits[0]!.subject).toBe(oldSubject);
    expect(git.commits[0]!.parents).toEqual(oldParents);
    expect(git.commits[0]!.refs).toContain("HEAD -> main");
  });

  test("改消息：subject 取新消息首行；空 message 且非 noEdit 拒绝", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitAmend", { message: "  " })).toMatchObject({ ok: false });
    const result = handle(fs, git, "gitAmend", { message: "fix: 重写消息\n\nbody" }) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(git.commits[0]!.subject).toBe("fix: 重写消息");
  });

  test("含已暂存：全部暂存改动并入 HEAD（paths 并集、清暂存、mtime 递增），未暂存文件不动", () => {
    const { fs, git } = setup();
    const mtimeBefore = (fs.get(`${ROOT}/src/util.js`) as { mtime: number }).mtime;
    handle(fs, git, "gitStage", { paths: [`${ROOT}/src/util.js`] }); // 双侧改动文件全部暂存
    const result = handle(fs, git, "gitAmend", { message: "", noEdit: true }) as { ok: boolean };
    expect(result.ok).toBe(true);
    expect(git.commits[0]!.paths).toContain("src/util.js");
    expect(git.commits[0]!.paths).toContain("package.json"); // 已暂存的一并入 amend
    // 改动全部进 amend：文件离开变更列表（同 gitCommit 纪律）
    expect(git.files.some((one) => one.path === `${ROOT}/src/util.js`)).toBe(false);
    expect(git.files.some((one) => one.path === `${ROOT}/package.json`)).toBe(false);
    expect(git.diffs.has(`staged:${ROOT}/package.json`)).toBe(false);
    expect((fs.get(`${ROOT}/src/util.js`) as { mtime: number }).mtime).toBeGreaterThan(mtimeBefore);
    // 未暂存的工作树改动（main.ts）不碰
    expect(fileOf(git, "src/main.ts")).toMatchObject({ staged: false, worktree: "M" });
    expect(git.diffs.has(`worktree:${ROOT}/src/main.ts`)).toBe(true);
  });

  test("无提交历史拒绝", () => {
    const { fs, git } = setup();
    git.commits = [];
    expect(handle(fs, git, "gitAmend", { message: "", noEdit: true })).toMatchObject({ ok: false });
  });
});

describe("gitReplace（夹具）", () => {
  test("fixed-string 跨文件替换：文本更新、计数落账、文件标记工作树已修改", () => {
    const { fs, git } = setup();
    const result = handle(fs, git, "gitReplace", { query: "你好", replacement: "您好" });
    expect(result).toEqual({ ok: true, filesChanged: 1, occurrences: 1 });
    const node = fs.get(`${ROOT}/src/main.ts`) as { text: string };
    expect(node.text).toContain("您好，");
    expect(node.text).not.toContain("你好，");
    expect(git.files.some((one) => one.path === `${ROOT}/src/main.ts` && one.worktree === "M")).toBe(true);
  });

  test("空 replacement = 删除匹配；无匹配 → 0/0（非错误）", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitReplace", { query: "demo-project", replacement: "" })).toEqual({
      ok: true,
      filesChanged: 1,
      occurrences: 1,
    });
    expect((fs.get(`${ROOT}/package.json`) as { text: string }).text).toContain('"name": ""');
    expect(handle(fs, git, "gitReplace", { query: "不存在的词", replacement: "x" })).toEqual({
      ok: true,
      filesChanged: 0,
      occurrences: 0,
    });
  });

  test("regex 捕获组替换（$1）与 caseInsensitive", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitReplace", { query: "(demo)-project", replacement: "$1-app", regex: true })).toEqual({
      ok: true,
      filesChanged: 1,
      occurrences: 1,
    });
    expect((fs.get(`${ROOT}/package.json`) as { text: string }).text).toContain('"name": "demo-app"');
    expect(handle(fs, git, "gitReplace", { query: "DEMO-APP", replacement: "x", caseInsensitive: true })).toMatchObject({
      ok: true,
      occurrences: 1,
    });
  });

  test("paths 限定范围：只写指定文件；越界拒绝", () => {
    const { fs, git } = setup();
    // “演示”在 README 与 NOTES 都有；限定 README 只动它
    const all = handle(fs, git, "gitReplace", { query: "演示", replacement: "展示", paths: [`${ROOT}/README.md`] });
    expect(all).toEqual({ ok: true, filesChanged: 1, occurrences: 1 });
    expect((fs.get(`${ROOT}/NOTES.md`) as { text: string }).text).toContain("演示");
    expect(handle(fs, git, "gitReplace", { query: "x", replacement: "y", paths: ["/elsewhere/a"] })).toMatchObject({
      ok: false,
    });
  });

  test("空 query / 非法正则拒绝（不落任何账）", () => {
    const { fs, git } = setup();
    expect(handle(fs, git, "gitReplace", { query: "  ", replacement: "x" })).toMatchObject({ ok: false });
    expect(handle(fs, git, "gitReplace", { query: "(", replacement: "x", regex: true })).toMatchObject({ ok: false });
  });
});

describe("gitRebase（夹具）", () => {
  /** 第一父链（新→旧）：T, M, C, B, A；F1/F2 在 feature 分支 */
  function chainHashes(git: ReturnType<typeof buildGit>) {
    return {
      T: git.commits[0]!.hash,
      M: git.commits[1]!.hash,
      C: git.commits[4]!.hash,
      B: git.commits[5]!.hash,
      A: git.commits[6]!.hash,
    };
  }

  test("全 pick：范围提交换新 hash、父链接 base、HEAD 装饰前移、base 之后不动", () => {
    const { fs, git } = setup();
    const { T, M, C, B, A } = chainHashes(git);
    const todo = [`pick ${C} c`, `pick ${M} m`, `pick ${T} t`];
    expect(handle(fs, git, "gitRebase", { base: "HEAD~3", todo })).toEqual({ ok: true });
    expect(git.commits.length).toBe(7);
    const [t2, m2, c2] = git.commits;
    expect(t2!.subject).toBe("docs: README 补充历史说明");
    expect(t2!.refs).toContain("HEAD -> main");
    expect(t2!.parents).toEqual([m2!.hash]);
    expect(m2!.parents).toEqual([c2!.hash]);
    expect(c2!.parents).toEqual([B]);
    expect(git.commits[5]!.hash).toBe(B);
    expect(git.commits[6]!.hash).toBe(A);
    expect([t2!.hash, m2!.hash, c2!.hash]).not.toContain(T);
  });

  test("squash 合并消息 / fixup 弃消息：并入前一保留提交，paths 并集", () => {
    const { fs, git } = setup();
    const { T, M, C } = chainHashes(git);
    expect(
      handle(fs, git, "gitRebase", { base: "HEAD~3", todo: [`pick ${C} c`, `squash ${M} m`, `pick ${T} t`] }),
    ).toEqual({ ok: true });
    expect(git.commits.length).toBe(6);
    expect(git.commits[1]!.subject).toBe("chore: 整理 package.json 字段 + merge: feature/greet 合入 main");
    expect(git.commits[1]!.paths).toContain("src/main.ts");
    // fixup：M 的消息丢弃
    const fresh = setup();
    const ids = chainHashes(fresh.git);
    handle(fresh.fs, fresh.git, "gitRebase", {
      base: "HEAD~3",
      todo: [`pick ${ids.C} c`, `fixup ${ids.M} m`, `pick ${ids.T} t`],
    });
    expect(fresh.git.commits[1]!.subject).toBe("chore: 整理 package.json 字段");
  });

  test("drop 丢弃提交；重排改变重放顺序（base 不变）", () => {
    const { fs, git } = setup();
    const { T, M, C, B } = chainHashes(git);
    expect(handle(fs, git, "gitRebase", { base: B, todo: [`pick ${C} c`, `drop ${M} m`, `pick ${T} t`] })).toEqual({
      ok: true,
    });
    expect(git.commits.length).toBe(6);
    expect(git.commits[0]!.parents).toEqual([git.commits[1]!.hash]);
    expect(git.commits[1]!.subject).toBe("chore: 整理 package.json 字段");
    // 重排：M 先于 C 重放
    const fresh = setup();
    const ids = chainHashes(fresh.git);
    handle(fresh.fs, fresh.git, "gitRebase", {
      base: ids.B,
      todo: [`pick ${ids.M} m`, `pick ${ids.C} c`, `pick ${ids.T} t`],
    });
    expect(fresh.git.commits.slice(0, 3).map((one) => one.subject.slice(0, 4))).toEqual(["docs", "chor", "merg"]);
  });

  test("校验拒绝（镜像宿主 abort，不落账）：空 base/todo、格式、范围外/未知/重复 hash、首个非 pick、全 drop", () => {
    const { fs, git } = setup();
    const { T, M, C, B } = chainHashes(git);
    const F2 = git.commits[2]!.hash;
    const before = git.commits.map((one) => one.hash);
    const bad = [
      { base: "", todo: [`pick ${C} c`] },
      { base: B, todo: [] },
      { base: B, todo: [`reword ${C} c`] },
      { base: B, todo: [`pick ${F2} f2`] }, // 第二父侧，不在第一父链范围
      { base: B, todo: [`pick ${"9".repeat(40)} x`] },
      { base: B, todo: [`pick ${C} c`, `pick ${C} c`] },
      { base: B, todo: [`squash ${C} c`, `pick ${T} t`] },
      { base: B, todo: [`drop ${C} c`, `drop ${M} m`, `drop ${T} t`] },
      { base: "HEAD~99", todo: [`pick ${C} c`] },
    ];
    for (const params of bad) {
      expect(handle(fs, git, "gitRebase", params)).toMatchObject({ ok: false });
    }
    expect(git.commits.map((one) => one.hash)).toEqual(before);
  });

  test("短 hash 与 hash base 都支持", () => {
    const { fs, git } = setup();
    const { T, M, C, B } = chainHashes(git);
    expect(
      handle(fs, git, "gitRebase", { base: B.slice(0, 7), todo: [`pick ${C.slice(0, 7)} c`, `pick ${M.slice(0, 7)} m`, `pick ${T.slice(0, 7)} t`] }),
    ).toEqual({ ok: true });
  });
});

describe("gitStageHunk 行级选择（夹具）", () => {
  const TWO_ADDS =
    "diff --git a/src/util.js b/src/util.js\nindex 111..222 100644\n--- a/src/util.js\n+++ b/src/util.js\n" +
    "@@ -1,3 +1,5 @@\n l1\n+a1\n+a2\n l2\n l3\n";

  test("选中一行暂存：选中行迁暂存侧，未选行留工作树侧（两侧都有 diff）", () => {
    const { fs, git } = setup();
    git.diffs.set(`worktree:${ROOT}/src/util.js`, TWO_ADDS);
    const raw = extractRawHunks(TWO_ADDS)[0]!;
    const patch = buildLineSelectionHunk(raw, new Set([1]))!; // 只选 +a1
    expect(handle(fs, git, "gitStageHunk", { path: `${ROOT}/src/util.js`, hunk: patch })).toEqual({ ok: true });
    const staged = git.diffs.get(`staged:${ROOT}/src/util.js`)!;
    const worktree = git.diffs.get(`worktree:${ROOT}/src/util.js`)!;
    expect(staged).toContain("+a1");
    expect(staged).not.toContain("+a2");
    expect(worktree).toContain("+a2");
    expect(worktree).not.toContain("+a1");
    expect(fileOf(git, "src/util.js")).toMatchObject({ staged: true, index: "M", worktree: "M" });
  });

  test("剩余行再全选暂存 → 工作树侧清空；反向（取消暂存选中行）同理", () => {
    const { fs, git } = setup();
    git.diffs.set(`worktree:${ROOT}/src/util.js`, TWO_ADDS);
    const raw = extractRawHunks(TWO_ADDS)[0]!;
    handle(fs, git, "gitStageHunk", { path: `${ROOT}/src/util.js`, hunk: buildLineSelectionHunk(raw, new Set([1]))! });
    const rest = extractRawHunks(git.diffs.get(`worktree:${ROOT}/src/util.js`)!)[0]!;
    handle(fs, git, "gitStageHunk", { path: `${ROOT}/src/util.js`, hunk: buildLineSelectionHunk(rest, new Set([1]))! });
    expect(git.diffs.has(`worktree:${ROOT}/src/util.js`)).toBe(false);
    expect(fileOf(git, "src/util.js").worktree).toBe(" ");
    // 反向：从暂存侧取消暂存其中一行
    const stagedRaw = extractRawHunks(git.diffs.get(`staged:${ROOT}/src/util.js`)!)[0]!;
    const reversePatch = buildLineSelectionHunk(stagedRaw, new Set([1]))!;
    expect(
      handle(fs, git, "gitStageHunk", { path: `${ROOT}/src/util.js`, hunk: reversePatch, reverse: true }),
    ).toEqual({ ok: true });
    expect(git.diffs.has(`worktree:${ROOT}/src/util.js`)).toBe(true);
  });

  test("单 add hunk（main.ts）行级补丁全链路：选中即整 hunk 迁移", () => {
    const { fs, git } = setup();
    const raw = extractRawHunks(git.diffs.get(`worktree:${ROOT}/src/main.ts`)!)[0]!;
    const selectable = selectableHunkLines(raw);
    expect(selectable.length).toBe(1);
    const patch = buildLineSelectionHunk(raw, new Set([selectable[0]!.index]))!;
    expect(handle(fs, git, "gitStageHunk", { path: `${ROOT}/src/main.ts`, hunk: patch })).toEqual({ ok: true });
    expect(git.diffs.has(`worktree:${ROOT}/src/main.ts`)).toBe(false);
    expect(git.diffs.get(`staged:${ROOT}/src/main.ts`)).toContain("+    console.log");
  });

  test("对不上的行级补丁拒绝（原子失败，两侧 diff 不变）", () => {
    const { fs, git } = setup();
    git.diffs.set(`worktree:${ROOT}/src/util.js`, TWO_ADDS);
    const foreign = "@@ -1,3 +1,4 @@\n l1\n+foreign\n l2\n l3\n";
    expect(handle(fs, git, "gitStageHunk", { path: `${ROOT}/src/util.js`, hunk: foreign })).toMatchObject({ ok: false });
    expect(git.diffs.get(`worktree:${ROOT}/src/util.js`)).toBe(TWO_ADDS);
    expect(git.diffs.has(`staged:${ROOT}/src/util.js`)).toBe(false);
  });
});
