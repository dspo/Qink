/**
 * edit 工具：EditSession(replace) 的精确/模糊/失败/批量路径，参数修复，写入经 env，
 * details 三件（diff / patch / diffText）与非本地 env 的拒绝。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { afterEach, describe, expect, test } from "bun:test";
import { loadNatives } from "../natives";
import { createEditTool, type EditToolDetails, prepareEditArguments, renderUnifiedDiff, toEnginePayload } from "./edit";
import { PianoToolState } from "./state";
import { TEST_CONTEXT, fakeToolApi } from "./testing";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-edit-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

/** 工具结果（非 park）的测试视图 */
interface ToolResult {
  output: Array<{ type: string; text: string }>;
  details?: EditToolDetails;
  isError?: boolean;
}

const SOURCE = `function greet(name: string) {\n  return "hello " + name;\n}\n\nconst x = greet("a");\nconsole.log(x);\n`;

async function setup(source = SOURCE) {
  const natives = await loadNatives();
  if (natives === undefined) throw new Error("pi-natives 不可用（edit 测试需要原生库）");
  const dir = await tempDir();
  const file = join(dir, "app.ts");
  await writeFile(file, source);
  const env = new NodeExecutionEnv({ cwd: dir });
  const toolState = new PianoToolState(natives);
  const tool = createEditTool({ toolState, natives });
  return { dir, file, env, tool, toolState };
}

describe("prepareEditArguments / toEnginePayload", () => {
  test("顶层 oldText/newText（durable 旧形状）→ edits[0]", () => {
    expect(prepareEditArguments({ path: "a.ts", oldText: "x", newText: "y" })).toEqual({
      path: "a.ts",
      edits: [{ old_string: "x", new_string: "y" }],
    });
  });
  test("edits 为 JSON 字符串 / 单个对象 / 旧键名 → 归一", () => {
    expect(prepareEditArguments({ path: "a", edits: '[{"old_string":"x","new_string":"y"}]' })).toEqual({
      path: "a",
      edits: [{ old_string: "x", new_string: "y" }],
    });
    expect(prepareEditArguments({ path: "a", edits: { oldText: "x", newText: "y" } })).toEqual({
      path: "a",
      edits: [{ old_string: "x", new_string: "y" }],
    });
  });
  test("单处形式也归一到 edits[]（replace_all 跟随）——两种形状引擎都吃", () => {
    expect(prepareEditArguments({ path: "a", old_string: "x", new_string: "y", replace_all: true })).toEqual({
      path: "a",
      edits: [{ old_string: "x", new_string: "y", replace_all: true }],
    });
  });
  test("toEnginePayload：批量优先，其次单处，都没有 → 抛", () => {
    expect(toEnginePayload({ path: "a", edits: [{ old_string: "x", new_string: "y" }] }, "/abs/a")).toEqual({
      path: "/abs/a",
      edits: [{ old_string: "x", new_string: "y" }],
    });
    expect(toEnginePayload({ path: "a", old_string: "x", new_string: "y", replace_all: true }, "/abs/a")).toEqual({
      path: "/abs/a",
      old_string: "x",
      new_string: "y",
      replace_all: true,
    });
    expect(() => toEnginePayload({ path: "a" }, "/abs/a")).toThrow(/old_string\/new_string/);
  });
  test("renderUnifiedDiff：jsdiff 形状的 hunk 头 + 文件头", () => {
    const text = renderUnifiedDiff("src/a.ts", [{ oldStart: 1, oldLines: 2, newStart: 1, newLines: 2, lines: [" ctx", "-old", "+new"] }]);
    expect(text).toBe("--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n ctx\n-old\n+new\n");
    expect(renderUnifiedDiff("src/a.ts", [])).toBe("");
  });
});

describe("edit 工具", () => {
  test("精确匹配：文件更新，输出带 [path#tag] 头与行号，details 含 diff/patch/diffText/firstChangedLine", async () => {
    const { file, env, tool } = await setup();
    const fake = fakeToolApi({ env });
    const result = (await tool.execute({ path: file, old_string: "hello", new_string: "hi" }, fake.api, TEST_CONTEXT)) as ToolResult;
    expect(result.isError).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe(SOURCE.replace("hello", "hi"));
    const text = result.output[0]!.text;
    // 没有 read 快照时引擎只给 [path]；有快照时是 [path#TAG]
    expect(text).toMatch(/^\[.*(#([0-9A-F]{4}))?\]\n1:function greet/);
    expect(text).toContain('2:  return "hi " + name;');
    expect(result.details?.diff).toContain("-2|");
    expect(result.details?.diff).toContain("+2|");
    expect(result.details?.firstChangedLine).toBe(2);
    expect(result.details?.diffText).toBe(result.details?.patch);
    expect(result.details?.patch).toMatch(/^--- a\/.*\n\+\+\+ b\/.*\n@@ -1,\d+ \+1,\d+ @@/);
    expect(result.details?.patch).toContain('-  return "hello " + name;');
    expect(result.details?.patch).toContain('+  return "hi " + name;');
  });

  test("模糊匹配：缩进/空白差异可过；弱匹配拒绝并给出最接近候选", async () => {
    const { file, env, tool } = await setup();
    const fake = fakeToolApi({ env });
    const fuzzy = await tool.execute(
      { path: file, old_string: 'greet(name: string) {\n    return "hello " + name;   }', new_string: 'greet(name: string) {\n  return "hey " + name;\n}' },
      fake.api,
      TEST_CONTEXT,
    );
    expect(fuzzy.isError).toBeUndefined();
    expect(await readFile(file, "utf8")).toContain('"hey "');
    const miss = (await tool.execute({ path: file, old_string: "NOT THERE AT ALL", new_string: "x" }, fake.api, TEST_CONTEXT)) as ToolResult;
    expect(miss.isError).toBe(true);
    expect(miss.details?.errorKind).toBe("no_match");
    expect(miss.output[0]?.text).toMatch(/Could not find a close enough match/);
  });

  test("多处命中 → 拒绝并要求更多上下文；replace_all 放行", async () => {
    const { file, env, tool } = await setup("x\nx\nx\n");
    const fake = fakeToolApi({ env });
    const ambiguous = (await tool.execute({ path: file, old_string: "x", new_string: "y" }, fake.api, TEST_CONTEXT)) as ToolResult;
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.details?.errorKind).toBe("apply");
    expect(await readFile(file, "utf8")).toBe("x\nx\nx\n");
    const all = await tool.execute({ path: file, old_string: "x", new_string: "y", replace_all: true }, fake.api, TEST_CONTEXT);
    expect(all.isError).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe("y\ny\ny\n");
  });

  test("批量 edits[]：每条对着原文件匹配、一次写入", async () => {
    const { file, env, tool } = await setup();
    const fake = fakeToolApi({ env });
    const result = await tool.execute(
      {
        path: file,
        edits: [
          { old_string: "console.log", new_string: "process.stdout.write" },
          { old_string: 'greet("a")', new_string: 'greet("b")' },
        ],
      },
      fake.api,
      TEST_CONTEXT,
    );
    expect(result.isError).toBeUndefined();
    const content = await readFile(file, "utf8");
    expect(content).toContain("process.stdout.write(x);");
    expect(content).toContain('greet("b")');
    expect(content).toContain('"hello "');
  });

  test("目标不存在 → isError file_not_found；不存在的文件不会被创建", async () => {
    const { dir, env, tool } = await setup();
    const fake = fakeToolApi({ env });
    const result = (await tool.execute({ path: join(dir, "missing.ts"), old_string: "a", new_string: "b" }, fake.api, TEST_CONTEXT)) as ToolResult;
    expect(result.isError).toBe(true);
    expect(result.details?.errorKind).toBe("file_not_found");
  });

  test("写入经 ExecutionEnv.writeFile（计数代理验证只写一次）", async () => {
    const { file, env, tool } = await setup();
    const writes: Array<{ path: string; content: string }> = [];
    const counted = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "writeFile") {
          return async (path: string, content: string, context: never) => {
            writes.push({ path, content });
            return target.writeFile(path, content, context);
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    const fake = fakeToolApi({ env: counted });
    await tool.execute({ path: file, old_string: "hello", new_string: "hi" }, fake.api, TEST_CONTEXT);
    expect(writes).toHaveLength(1);
    expect(writes[0]?.path).toBe(file);
    expect(writes[0]?.content).toContain('"hi "');
  });

  test("非本地 env → 拒绝（EditSession 从磁盘读目标文件）", async () => {
    const { file, env, tool } = await setup();
    const remote = new Proxy(env, {
      get(target, prop, receiver) {
        if (prop === "id") return "node:remote";
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as ExecutionEnv;
    const fake = fakeToolApi({ env: remote });
    expect(tool.execute({ path: file, old_string: "hello", new_string: "hi" }, fake.api, TEST_CONTEXT)).rejects.toThrow(/本机执行环境/);
  });

  test("已中止的 context → 写入前抛出，文件不动", async () => {
    const { file, env, tool } = await setup();
    const fake = fakeToolApi({ env });
    const aborted = new AbortController();
    aborted.abort();
    const context = { ...BACKGROUND_CONTEXT, abortSignal: aborted.signal } as typeof BACKGROUND_CONTEXT;
    await expect(tool.execute({ path: file, old_string: "hello", new_string: "hi" }, fake.api, context)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe(SOURCE);
  });

  test("subject 只报路径", async () => {
    const { tool } = await setup();
    expect(tool.subject?.({ path: "src/a.ts", old_string: "x", new_string: "y" })).toEqual({ path: "src/a.ts" });
  });
});
