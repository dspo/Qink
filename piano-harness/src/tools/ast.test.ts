/**
 * `ast_grep` / `ast_edit` 工具单元测试：元变量捕获与展示格式、lang 覆盖、limit 截断、
 * 坏 pattern（parseErrors + 零匹配 → isError + error diagnostic）、ast_edit 的 dry_run
 * 预览、应用落盘、max_files 封顶拒绝、单文件统一 diff，以及 applyChangesToText 的
 * 字节级偏移正确性（UTF-8 多字节）。natives 不可用时整组跳过。
 */

import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { loadNatives, type Natives } from "../natives";
import { createAstGrepTool } from "./ast-grep";
import { applyChangesToText, createAstEditTool } from "./ast-edit";
import { fakeToolApi, TEST_CONTEXT } from "./testing";

process.env.PI_NATIVES_DIR ??= "/tmp/piano-search-proto/natives-cache";
const natives: Natives | undefined = await loadNatives();

const dirs: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-ast-"));
  dirs.push(dir);
  return dir;
}

/** 固定小树：两个 .ts（一个含 console.log）与一个 .md。 */
async function buildFixture(root: string): Promise<string> {
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src", "main.ts"), "console.log(\"one\");\nconst x = 1;\nconsole.log(\"two\", 2);\n");
  await writeFile(join(root, "src", "util.ts"), "export function helper(): void {}\n");
  await writeFile(join(root, "docs.md"), "# notes\n");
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

describe("ast_grep tool", () => {
  test.skipIf(natives === undefined)("元变量捕获：path:line:col + [ARGS=…] 展示 + structuredOutput meta", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS)", path: "src" }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text).toContain("src/main.ts:1:1: console.log(\"one\")  [ARGS=[\"one\"]]");
    expect(text.split("\n").at(-1)).toContain("2 matches in 1 file");
    expect(result.isError).toBeUndefined();
    const structured = result.structuredOutput as { matches: Array<Record<string, unknown>>; totalMatches: number; truncated: boolean };
    expect(structured.totalMatches).toBe(2);
    expect(structured.truncated).toBe(false);
    expect(structured.matches[0]).toEqual({ path: "src/main.ts", line: 1, column: 1, text: "console.log(\"one\")", meta: { ARGS: "[\"one\"]" } });
    expect(result.details).toEqual({ totalMatches: 2, filesWithMatches: 1, filesSearched: 2, truncated: false });
  });

  test.skipIf(natives === undefined)("lang 覆盖显式生效", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS)", path: "src", lang: "typescript" }, api, TEST_CONTEXT);
    expect(resultText(result)).toContain("console.log(\"one\")");
    expect((result.structuredOutput as { totalMatches: number }).totalMatches).toBe(2);
  });

  test.skipIf(natives === undefined)("limit 截断：展示截到 limit，truncated 如实", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstGrepTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS)", path: "src", limit: 1 }, api, TEST_CONTEXT);
    expect((result.structuredOutput as { matches: unknown[] }).matches).toHaveLength(1);
    expect((result.structuredOutput as { truncated: boolean }).truncated).toBe(true);
    expect(resultText(result).split("\n").at(-1)).toContain("truncated");
  });

  test.skipIf(natives === undefined)("坏 pattern：零匹配 + parseErrors → isError + error diagnostic", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstGrepTool({ natives: natives! });
    const { api, diagnostics } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS", path: "src" }, api, TEST_CONTEXT);
    expect(result.isError).toBe(true);
    expect(diagnostics.some((d) => d.severity === "error" && d.code === "parse_error")).toBe(true);
    expect(resultText(result)).toContain("query failure, not proof of absence");
  });
});

describe("ast_edit tool", () => {
  test.skipIf(natives === undefined)("dry_run：预览不落盘，details.applied=false，附统一 diff", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstEditTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS)", out: "trace.log($$$ARGS)", path: "src/main.ts", dry_run: true }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text).toContain("src/main.ts:1:1: console.log(\"one\") ⇒ trace.log(\"one\")");
    expect(text.split("\n").at(-1)).toContain("2 replacements in 1 file (preview)");
    expect(result.details).toMatchObject({ totalReplacements: 2, filesTouched: 1, applied: false });
    const diff = (result.details as { diffText?: string }).diffText ?? "";
    expect(diff).toContain("--- a/src/main.ts");
    expect(diff).toContain("+++ b/src/main.ts");
    expect(diff).toContain("-console.log(\"one\");");
    expect(diff).toContain("+trace.log(\"one\");");
    expect(await readFile(join(root, "src", "main.ts"), "utf8")).toContain("console.log(\"one\")");
  });

  test.skipIf(natives === undefined)("apply：文件内容改写 + details.applied=true + diff", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstEditTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS)", out: "trace.log($$$ARGS)", path: "src/main.ts" }, api, TEST_CONTEXT);
    const content = await readFile(join(root, "src", "main.ts"), "utf8");
    expect(content).toContain("trace.log(\"one\");");
    expect(content).toContain("const x = 1;");
    expect(result.details).toMatchObject({ totalReplacements: 2, filesTouched: 1, applied: true });
    expect((result.details as { diffText?: string }).diffText).toContain("-console.log(\"one\");");
    expect(resultText(result).split("\n").at(-1)).toContain("(applied)");
    expect((result.structuredOutput as { applied: boolean }).applied).toBe(true);
  });

  test.skipIf(natives === undefined)("max_files 封顶：目录改写超限拒绝（不落任何盘）", async () => {
    const root = await buildFixture(await tempRoot());
    const second = join(root, "src", "second.ts");
    await writeFile(second, "console.log(\"three\");\n");
    const tool = createAstEditTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    expect(
      tool.execute({ pattern: "console.log($$$ARGS)", out: "trace.log($$$ARGS)", path: "src", max_files: 1 }, api, TEST_CONTEXT),
    ).rejects.toThrow(/Refusing to rewrite/);
    expect(await readFile(join(root, "src", "main.ts"), "utf8")).toContain("console.log(\"one\")");
    expect(await readFile(second, "utf8")).toContain("console.log(\"three\")");
  });

  test.skipIf(natives === undefined)("目录改写 dry_run：单文件命中时无 diff 字段", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstEditTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS)", out: "trace.log($$$ARGS)", path: "src", dry_run: true }, api, TEST_CONTEXT);
    expect(resultText(result).split("\n").at(-1)).toContain("2 replacements in 1 file (preview)");
    expect(result.details).toMatchObject({ filesTouched: 1, applied: false });
    expect((result.details as { diffText?: string }).diffText).toBeUndefined();
  });

  test.skipIf(natives === undefined)("空 out 删除匹配", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createAstEditTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "console.log($$$ARGS);", out: "", path: "src/main.ts", dry_run: true }, api, TEST_CONTEXT);
    const changes = (result.structuredOutput as { changes: Array<{ after: string }> }).changes;
    expect(changes).toHaveLength(2);
    expect(changes.every((change) => change.after === "")).toBe(true);
  });
});

describe("applyChangesToText", () => {
  test("按 byteStart 降序拼接，UTF-8 字节偏移正确", () => {
    // "héllo wörld"：é/ö 各占 2 字节——"wörld" 起于字节 7（空格在字节 6）、长 6 字节
    const before = "héllo wörld";
    const fixWorld = {
      path: "x",
      before: "wörld",
      after: "world",
      byteStart: 7,
      byteEnd: 13,
      deletedLength: 6,
      startLine: 1,
      startColumn: 7,
      endLine: 1,
      endColumn: 12,
    };
    const fixHello = {
      path: "x",
      before: "héllo",
      after: "hello",
      byteStart: 0,
      byteEnd: 6,
      deletedLength: 6,
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 6,
    };
    expect(applyChangesToText(before, [fixWorld])).toBe("héllo world");
    expect(applyChangesToText(before, [fixHello])).toBe("hello wörld");
    // 多条乱序输入按 byteStart 降序应用，结果与文本序无关
    expect(applyChangesToText(before, [fixWorld, { ...fixHello, after: "hi" }])).toBe("hi world");
  });
});
