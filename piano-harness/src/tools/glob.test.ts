/**
 * `glob` 工具单元测试：`{a,b}` 交替、`!` 前缀排除、type: "dir"（目录以 `/` 结尾）、
 * hidden 缺省不列、500 条上限截断与 structuredOutput 形状。natives 不可用时整组跳过。
 */

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { loadNatives, type Natives } from "../natives";
import { createGlobTool, splitGlobPattern } from "./glob";
import { fakeToolApi, TEST_CONTEXT } from "./testing";

process.env.PI_NATIVES_DIR ??= "/tmp/piano-search-proto/natives-cache";
const natives: Natives | undefined = await loadNatives();

const dirs: string[] = [];
async function tempRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-glob-"));
  dirs.push(dir);
  return dir;
}

/** 固定小树：src 两个 .ts、docs 一个 .md、一个隐藏文件、一个 node_modules。 */
async function buildFixture(root: string): Promise<string> {
  await mkdir(join(root, "src"), { recursive: true });
  await mkdir(join(root, "docs"), { recursive: true });
  await mkdir(join(root, "node_modules"), { recursive: true });
  await writeFile(join(root, "src", "main.ts"), "export {};\n");
  await writeFile(join(root, "src", "util.ts"), "export {};\n");
  await writeFile(join(root, "docs", "notes.md"), "# notes\n");
  await writeFile(join(root, ".hidden.md"), "hidden\n");
  await writeFile(join(root, "node_modules", "dep.js"), "dep\n");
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

describe("splitGlobPattern", () => {
  test("`!` 前缀条目进 exclude，其余为正向；空条目丢弃；纯排除回落到 \".\"", () => {
    expect(splitGlobPattern("src/**/*.ts ; !**/*.test.ts")).toEqual({ positive: ["src/**/*.ts"], exclude: ["**/*.test.ts"] });
    expect(splitGlobPattern("!a;!b")).toEqual({ positive: ["."], exclude: ["a", "b"] });
    expect(splitGlobPattern("a.ts;;b.ts")).toEqual({ positive: ["a.ts", "b.ts"], exclude: [] });
  });
});

describe("glob tool", () => {
  test.skipIf(natives === undefined)("花括号交替 + structuredOutput 形状（type/size/mtimeMs）", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGlobTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "**/*.{ts,md}", path: "src" }, api, TEST_CONTEXT);
    // path: "src" 下只有 .ts；.md 不在该子树
    const lines = resultText(result).split("\n");
    expect(lines.at(-1)).toBe("2 matches");
    expect(lines).toContain("src/main.ts");
    expect(lines).toContain("src/util.ts");
    const structured = result.structuredOutput as { matches: Array<Record<string, unknown>>; truncated: boolean };
    expect(structured.truncated).toBe(false);
    expect(structured.matches).toHaveLength(2);
    for (const match of structured.matches) {
      expect(match).toMatchObject({ type: "file" });
      expect(typeof match.mtimeMs).toBe("number");
    }
    expect(result.details).toEqual({ count: 2, truncated: false });
  });

  test.skipIf(natives === undefined)("多条 pattern 合并去重；`!` 排除生效", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGlobTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "src/*.ts;src/**/*.ts;!**/util.ts" }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text).toContain("src/main.ts");
    expect(text).not.toContain("util.ts");
    expect(result.details).toEqual({ count: 1, truncated: false });
  });

  test.skipIf(natives === undefined)("type: \"dir\" 只列目录，展示带尾斜杠", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGlobTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "**/*", type: "dir" }, api, TEST_CONTEXT);
    const text = resultText(result);
    expect(text).toContain("src/");
    expect(text).toContain("docs/");
    expect(text).not.toContain("main.ts");
    const structured = result.structuredOutput as { matches: Array<Record<string, unknown>> };
    expect(structured.matches.every((match) => match.type === "dir")).toBe(true);
  });

  test.skipIf(natives === undefined)("hidden 缺省不列；node_modules 永不列出", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGlobTool({ natives: natives! });
    const env = new NodeExecutionEnv({ cwd: root });
    const hidden = fakeToolApi({ env });
    const hiddenResult = await tool.execute({ pattern: "**/*" }, hidden.api, TEST_CONTEXT);
    expect(resultText(hiddenResult)).not.toContain(".hidden.md");
    expect(resultText(hiddenResult)).not.toContain("node_modules");
    const shown = fakeToolApi({ env });
    const shownResult = await tool.execute({ pattern: ".hidden.md", hidden: true }, shown.api, TEST_CONTEXT);
    expect(resultText(shownResult)).toContain(".hidden.md");
    expect(hiddenResult.details).toMatchObject({ truncated: false });
    expect(shownResult.details).toEqual({ count: 1, truncated: false });
  });

  test.skipIf(natives === undefined)("超 500 条截断：末行 `… truncated` + info diagnostic", async () => {
    const root = await tempRoot();
    await mkdir(join(root, "many"), { recursive: true });
    const writes: Array<Promise<unknown>> = [];
    for (let i = 0; i < 505; i++) writes.push(writeFile(join(root, "many", `f${String(i).padStart(4, "0")}.txt`), "x\n"));
    await Promise.all(writes);
    const tool = createGlobTool({ natives: natives! });
    const { api, diagnostics } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    const result = await tool.execute({ pattern: "many/*.txt" }, api, TEST_CONTEXT);
    const lines = resultText(result).split("\n");
    expect(lines.at(-1)).toBe("… truncated");
    expect(lines).toHaveLength(501);
    expect(result.details).toEqual({ count: 500, truncated: true });
    expect(diagnostics.some((d) => d.severity === "info" && d.code === "truncated")).toBe(true);
  });

  test.skipIf(natives === undefined)("非法 type 与空 pattern 如实报错", async () => {
    const root = await buildFixture(await tempRoot());
    const tool = createGlobTool({ natives: natives! });
    const { api } = fakeToolApi({ env: new NodeExecutionEnv({ cwd: root }) });
    expect(tool.execute({ pattern: "*", type: "symlink" }, api, TEST_CONTEXT)).rejects.toThrow("no type");
    expect(tool.execute({ pattern: "" }, api, TEST_CONTEXT)).rejects.toThrow("pattern is required");
  });
});
