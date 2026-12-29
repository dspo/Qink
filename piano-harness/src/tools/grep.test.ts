/**
 * `grep` 工具单元测试：三种输出模式（content/files/count）、glob/type 过滤、
 * ignore_case、context 行、max_results 截断、node_modules 不搜、gitignore（需 git
 * work tree，测前 `git init`）与 structuredOutput 形状。natives 不可用时整组跳过。
 */

import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { loadNatives, type Natives } from "../natives";
import { createGrepTool } from "./grep";
import { fakeToolApi, TEST_CONTEXT } from "./testing";

process.env.PI_NATIVES_DIR ??= "/tmp/piano-search-proto/natives-cache";
const natives: Natives | undefined = await loadNatives();

const dirs: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-grep-"));
  dirs.push(dir);
  return dir;
}

/** 固定小树：src 下两个 .ts、docs 一个 .md、一个被 .gitignore 忽略的 .txt、一个 node_modules。 */
async function buildFixture(root: string, options: { gitinit?: boolean } = {}): Promise<string> {
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });
  await writeFile(join(root, "src", "main.ts"), "needle one\nfiller\nneedle two\n");
  await writeFile(join(root, "src", "util.ts"), "helper fn\n");
  await writeFile(join(root, "docs", "notes.md"), "# notes\nneedle in prose\n");
  await writeFile(join(root, "ignored.txt"), "needle in ignored\n");
  await writeFile(join(root, "node_modules", "dep.js"), "needle in deps\n");
  if (options.gitinit) {
    await writeFile(join(root, ".gitignore"), "ignored.txt\nnode_modules\n");
    execFileSync("git", ["init", "-q"], { cwd: root });
  }
  return root;
}

/** 工具结果的文本通道（edit 同款：结果携带 output，不走 api.output()）。 */
function resultText(result: { readonly output?: ReadonlyArray<{ type: string; text?: string }> }): string {
  return (result.output ?? []).map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("");
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("grep tool", () => {
  test.skipIf(natives === undefined)("content 模式：逐行 path:line:text + 汇总行 + structuredOutput 形状", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api, diagnostics } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "needle", path: "src" }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text.split("\n")[0]).toBe("2 matches in 1 file (searched 2 files)");
    expect(text).toContain("src/main.ts:1:needle one");
    expect(text).toContain("src/main.ts:3:needle two");
    expect(text).not.toContain("notes.md");
    expect(result.structuredOutput).toEqual({
      matches: [
        { path: "src/main.ts", lineNumber: 1, line: "needle one" },
        { path: "src/main.ts", lineNumber: 3, line: "needle two" },
      ],
      totalMatches: 2,
      filesWithMatches: 1,
      truncated: false,
    });
    expect(result.details).toEqual({ totalMatches: 2, filesWithMatches: 1, filesSearched: 2, truncated: false });
    expect(diagnostics).toEqual([]);
  });

  test.skipIf(natives === undefined)("glob 过滤与 files 模式", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "needle", glob: "*.md", mode: "files" }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text.split("\n")[0]).toContain("1 file with matches");
    expect(text).toContain("docs/notes.md");
    expect(result.structuredOutput).toEqual({ matches: [{ path: "docs/notes.md" }], totalMatches: 1, filesWithMatches: 1, truncated: false });
  });

  test.skipIf(natives === undefined)("count 模式：path:count，structuredOutput 带 count", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "needle", path: "src", mode: "count" }, api, TEST_CONTEXT);
    expect(resultText(result)).toContain("src/main.ts:2");
    expect(result.structuredOutput).toEqual({ matches: [{ path: "src/main.ts", count: 2 }], totalMatches: 2, filesWithMatches: 1, truncated: false });
  });

  test.skipIf(natives === undefined)("ignore_case 缺省区分大小写，开启后命中", async () => {
    const root = await buildFixture(await tempRoot());
    await writeFile(join(root, "src", "main.ts"), "Needle upper\nneedle lower\n");
    const tool = createGrepTool({ natives: natives! });
    const env = new NodeExecutionEnv({ cwd: root });
    const strict = fakeToolApi({ env });
    const strictResult = await tool.execute({ pattern: "NEEDLE", path: "src" }, strict.api, TEST_CONTEXT);
    expect(resultText(strictResult)).toContain("No matches");
    const loose = fakeToolApi({ env });
    const looseResult = await tool.execute({ pattern: "NEEDLE", path: "src", ignore_case: true }, loose.api, TEST_CONTEXT);
    expect(resultText(looseResult)).toContain("2 matches in 1 file");
    expect(looseResult.details).toMatchObject({ totalMatches: 2 });
  });

  test.skipIf(natives === undefined)("context 行以 `path-line- text` 展示", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "needle two", path: "src", context: 1 }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text).toContain("src/main.ts-2- filler");
    expect(text).toContain("src/main.ts:3:needle two");
    expect(text).not.toContain("needle one");
  });

  test.skipIf(natives === undefined)("max_results 截断：truncated + 提示行 + info diagnostic", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api, diagnostics } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "needle", path: "src", max_results: 1 }, api, TEST_CONTEXT);
    expect(result.details).toMatchObject({ truncated: true });
    expect(result.structuredOutput).toMatchObject({ truncated: true });
    expect(resultText(result)).toContain("… truncated at max_results; narrow with path/glob or raise max_results");
    expect(diagnostics.some((d) => d.severity === "info" && d.code === "truncated")).toBe(true);
  });

  test.skipIf(natives === undefined)("node_modules 永不搜索（gitignore:false 也不进）", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "needle in deps", gitignore: false }, api, TEST_CONTEXT);
    expect(resultText(result)).toContain("No matches");
    expect(result.details).toMatchObject({ totalMatches: 0 });
  });

  test.skipIf(natives === undefined)("gitignore 缺省生效（需 git work tree），gitignore:false 搜忽略文件", async () => {
    const root = await buildFixture(await tempRoot(), { gitinit: true });
    const tool = createGrepTool({ natives: natives! });
    const env = new NodeExecutionEnv({ cwd: root });
    const ignored = fakeToolApi({ env });
    const ignoredResult = await tool.execute({ pattern: "needle in ignored" }, ignored.api, TEST_CONTEXT);
    expect(ignoredResult.details).toMatchObject({ totalMatches: 0 });
    const included = fakeToolApi({ env });
    const includedResult = await tool.execute({ pattern: "needle in ignored", gitignore: false }, included.api, TEST_CONTEXT);
    expect(includedResult.details).toMatchObject({ totalMatches: 1 });
  });

  test.skipIf(natives === undefined)("非法 mode 与空 pattern 如实报错", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    expect(tool.execute({ pattern: "x", mode: "lines" }, api, TEST_CONTEXT)).rejects.toThrow("no mode");
    expect(tool.execute({ pattern: "  " }, api, TEST_CONTEXT)).rejects.toThrow("pattern is required");
  });
});
