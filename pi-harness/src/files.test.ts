/**
 * composer `@` 文件补全后端面的单测：git 路径（tracked + 未忽略 untracked、
 * gitignore 命中不出现、仓库子目录只列子树）、非仓库遍历（忽略启发式与隐藏
 * 目录、条目/深度上限截断）、缓存 TTL（新鲜度内不重枚举）、模糊排序分层与
 * limit。runtime 级的 `_zu/files/suggest` 应答形状走 fromSession 假 session。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
  DEFAULT_SUGGEST_LIMIT,
  SUGGEST_CACHE_TTL_MS,
  suggestFiles,
  walkTree,
} from "./files";
import { PiSessionRuntime } from "./runtime";

const roots: string[] = [];

afterEach(() => {
  while (roots.length > 0) rmSync(roots.pop()!, { recursive: true, force: true });
});

function tempDir(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  roots.push(root);
  return root;
}

function writeUnder(root: string, relative: string, content = ""): void {
  const full = join(root, relative);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content);
}

function git(root: string, ...args: string[]): void {
  const spawned = Bun.spawnSync(["git", "-C", root, ...args], { stdout: "pipe", stderr: "pipe" });
  if (spawned.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${spawned.stderr.toString()}`);
}

function pathsOf(cwd: string, query = "", limit?: number, now?: () => number): string[] {
  return suggestFiles(cwd, {
    query,
    ...(limit !== undefined ? { limit } : {}),
    ...(now ? { now } : {}),
  }).paths;
}

const settle = async (): Promise<void> => {
  for (let i = 0; i < 8; i++) await new Promise((resolve) => setTimeout(resolve, 0));
};

// ── git 路径 ─────────────────────────────────────────────────────────────────

describe("suggestFiles（git 仓库）", () => {
  test("tracked + 未忽略 untracked 都出现；gitignore 命中的不出现", () => {
    const root = tempDir("zu-files-git-");
    writeUnder(root, ".gitignore", "secret.log\nnode_modules/\n");
    writeUnder(root, "src/a.ts", "export {};\n");
    writeUnder(root, "b.md");
    writeUnder(root, "secret.log");
    writeUnder(root, "node_modules/pkg/index.js");
    git(root, "init");
    git(root, "add", ".gitignore", "src/a.ts");
    git(root, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-m", "init");

    const paths = pathsOf(root);
    expect(paths).toContain(".gitignore");
    expect(paths).toContain("src/a.ts");
    expect(paths).toContain("b.md"); // untracked 但未被忽略
    expect(paths).not.toContain("secret.log"); // gitignore 命中
    expect(paths.some((path) => path.startsWith("node_modules/"))).toBe(false);
    // 枚举序是字典序
    expect(paths).toEqual([...paths].sort((a, b) => a.localeCompare(b)));
  });

  test("仓库子目录的 cwd 只列该子树，路径相对 cwd", () => {
    const root = tempDir("zu-files-sub-");
    writeUnder(root, "outer.md");
    writeUnder(root, "sub/inner.ts");
    git(root, "init");
    git(root, "add", ".");

    expect(pathsOf(join(root, "sub"))).toEqual(["inner.ts"]);
    expect(pathsOf(root)).toEqual(["outer.md", "sub/inner.ts"]);
  });

  test("文件名带空格原样返回（-z 分隔）", () => {
    const root = tempDir("zu-files-space-");
    writeUnder(root, "my file.md");
    git(root, "init");
    expect(pathsOf(root)).toEqual(["my file.md"]);
  });
});

// ── 非仓库遍历 ───────────────────────────────────────────────────────────────

describe("suggestFiles（非仓库遍历）", () => {
  test("忽略启发式目录与隐藏目录不出现；普通文件收齐", () => {
    const root = tempDir("zu-files-walk-");
    writeUnder(root, "app.ts");
    writeUnder(root, "node_modules/pkg/index.js");
    writeUnder(root, "build/out.js");
    writeUnder(root, "dist/bundle.js");
    writeUnder(root, "target/debug/bin");
    writeUnder(root, ".next/cache/x");
    writeUnder(root, "coverage/lcov.info");
    writeUnder(root, ".hidden/file");
    writeUnder(root, "docs/readme.md");

    expect(pathsOf(root)).toEqual(["app.ts", "docs/readme.md"]);
    expect(suggestFiles(root).truncated).toBe(false);
  });

  test("条目上限：超限截断并标 truncated（小上限直打 walkTree）", () => {
    const root = tempDir("zu-files-cap-");
    for (let i = 0; i < 6; i++) writeUnder(root, `f${i}.txt`);
    const got = walkTree(root, { entryCap: 4, depthCap: 12 });
    expect(got.paths).toHaveLength(4);
    expect(got.truncated).toBe(true);
  });

  test("深度上限：深于 cap 的文件不出现并标 truncated", () => {
    const root = tempDir("zu-files-depth-");
    // 13 层目录：cap 12 时最深收 12 层深的文件，第 13 层不进
    const deep = ["d1", "d2", "d3", "d4", "d5", "d6", "d7", "d8", "d9", "d10", "d11", "d12", "d13"].reduce(
      (acc, part) => join(acc, part),
      root,
    );
    writeUnder(deep, "f13.txt");
    writeUnder(root, "d1/d2/shallow.txt");

    const got = walkTree(root, { entryCap: 20_000, depthCap: 12 });
    expect(got.paths).toContain("d1/d2/shallow.txt");
    expect(got.paths.some((path) => path.includes("f13"))).toBe(false);
    expect(got.truncated).toBe(true);
  });
});

// ── 缓存 TTL ────────────────────────────────────────────────────────────────

describe("suggestFiles（缓存）", () => {
  test("TTL 内不重枚举；过期后下一次查询刷新", () => {
    const root = tempDir("zu-files-cache-");
    writeUnder(root, "a.ts");
    let now = 1_000_000;
    const clock = (): number => now;

    expect(pathsOf(root, "", 10, clock)).toEqual(["a.ts"]);
    // TTL 内新增文件不可见（P1 无 watcher 的诚实语义）
    writeUnder(root, "b.ts");
    expect(pathsOf(root, "", 10, clock)).toEqual(["a.ts"]);
    // 越过 TTL：刷新可见
    now += SUGGEST_CACHE_TTL_MS + 1;
    expect(pathsOf(root, "", 10, clock)).toEqual(["a.ts", "b.ts"]);
  });
});

// ── 模糊匹配与排序 ──────────────────────────────────────────────────────────

describe("suggestFiles（排序与 limit）", () => {
  /** 查询 "foo" 的命中分层：0 前缀 / 0 非前缀 / 1 目录段 / 2 纯子序列 */
  const FIXTURE = [
    "foo.ts", // 层 0 + 前缀
    "barfoo.ts", // 层 0 非前缀（barf-o-o）
    "office/floor.txt", // 层 0 非前缀（floor.txt 里有 f-o-o）
    "foo/bar.md", // 层 1（目录段 foo）
    "dir/fooish/x.ts", // 层 1（目录段 fooish）
    "format/old.md", // 层 2（跨段凑 f-o-o：format 的 f-o + old 的 o）
    "unrelated.log", // 不命中
  ];
  const RANKED = [
    "foo.ts",
    "barfoo.ts", // 层 0 并列：短路径先
    "office/floor.txt",
    "foo/bar.md", // 层 1 并列：短路径先
    "dir/fooish/x.ts",
    "format/old.md",
  ];

  function fixture(): string {
    const root = tempDir("zu-files-rank-");
    for (const path of FIXTURE) writeUnder(root, path);
    return root;
  }

  test("分层：basename 命中 > 目录段命中 > 纯子序列；未命中不出现", () => {
    const got = pathsOf(fixture(), "foo", 50);
    expect(got).toEqual(RANKED);
    expect(got).not.toContain("unrelated.log");
  });

  test("basename 前缀命中压过同层非前缀", () => {
    const root = tempDir("zu-files-prefix-");
    writeUnder(root, "zz/xxfoo.txt"); // 层 0 非前缀
    writeUnder(root, "foo.txt"); // 层 0 前缀
    writeUnder(root, "format/old.md"); // 层 2
    expect(pathsOf(root, "foo", 50)).toEqual(["foo.txt", "zz/xxfoo.txt", "format/old.md"]);
  });

  test("limit 截断排序后取前缀；缺省 DEFAULT_SUGGEST_LIMIT", () => {
    const root = fixture();
    expect(pathsOf(root, "foo", 2)).toEqual(RANKED.slice(0, 2));
    // 大 limit 不超过命中数
    expect(pathsOf(root, "foo", 100)).toHaveLength(6);
    // 缺省上限：命中少于 50 全出
    expect(pathsOf(root, "foo")).toHaveLength(6);
    expect(DEFAULT_SUGGEST_LIMIT).toBe(50);
  });

  test("大小写不敏感；空查询给枚举序前 limit 条", () => {
    const root = fixture();
    expect(pathsOf(root, "FOO", 50)).toContain("foo.ts");
    expect(pathsOf(root, "", 3)).toEqual(
      [...FIXTURE].sort((a, b) => a.localeCompare(b)).slice(0, 3),
    );
  });
});

// ── runtime 接线（_zu/files/suggest 应答形状） ───────────────────────────────

describe("_zu/files/suggest（runtime 路由）", () => {
  test("应答带相对路径与 truncated；query/limit 形状不对按缺省走", async () => {
    const root = tempDir("zu-files-rt-");
    writeUnder(root, "src/a.ts");
    const emitted: string[] = [];
    const runtime = PiSessionRuntime.fromSession(
      { subscribe: () => () => {}, dispose: () => {} } as unknown as AgentSession,
      { id: "files", cwd: root, out: (line: string) => emitted.push(line), log: () => {} },
    );
    runtime.handleLetter('{"id":"1","type":"_zu/files/suggest","query":"a"}');
    await settle();
    const reply = JSON.parse(emitted[0]!) as {
      command?: string;
      success?: boolean;
      data?: { paths?: unknown; truncated?: unknown };
    };
    expect(reply.command).toBe("_zu/files/suggest");
    expect(reply.success).toBe(true);
    expect(reply.data?.truncated).toBe(false);
    expect(reply.data?.paths).toEqual(["src/a.ts"]);

    // limit 负数 → 缺省 50；query 非串 → 空串
    runtime.handleLetter('{"id":"2","type":"_zu/files/suggest","query":42,"limit":-3}');
    await settle();
    const second = JSON.parse(emitted[1]!) as { success?: boolean; data?: { paths?: unknown[] } };
    expect(second.success).toBe(true);
    expect(second.data?.paths).toEqual(["src/a.ts"]);
    runtime.dispose();
  });
});
