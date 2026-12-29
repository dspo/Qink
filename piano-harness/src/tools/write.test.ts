/**
 * write 工具：新建/覆盖、覆盖目标的 CRLF 与 BOM 约定保持、父目录递归创建、
 * 写后 EditStore 快照（不受限来源：headHash 有值、seenLines 为 null）。
 */
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { loadNatives, type Natives } from "../natives";
import { PianoToolState } from "./state";
import { TEST_CONTEXT, fakeToolApi } from "./testing";
import { createWriteTool } from "./write";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-write-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const natives = await loadNatives();
if (natives === undefined) console.warn("pi-natives 不可用，write 测试全部跳过");
const it = test.skipIf(natives === undefined);
const asNatives = natives as Natives;

interface AnyResult {
  output?: ReadonlyArray<{ type: string; text?: string }>;
  isError?: boolean;
}

async function setup(existing?: string) {
  const dir = await tempDir();
  const file = join(dir, "notes.txt");
  if (existing !== undefined) await writeFile(file, existing);
  const env = new NodeExecutionEnv({ cwd: dir });
  const toolState = new PianoToolState(asNatives);
  const tool = createWriteTool({ toolState });
  return { dir, file, env, tool, toolState, fake: fakeToolApi({ env }) };
}

async function run(tool: ReturnType<typeof createWriteTool>, path: string, content: string, fake: ReturnType<typeof fakeToolApi>): Promise<AnyResult> {
  return (await tool.execute({ path, content } as never, fake.api, TEST_CONTEXT)) as unknown as AnyResult;
}

describe("write 工具", () => {
  it("新建：文件内容落盘，输出 created 与字节/行数", async () => {
    const { file, env, tool, fake } = await setup();
    const result = await run(tool, file, "one\ntwo\n", fake);
    expect(result.isError).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe("one\ntwo\n");
    expect(result.output?.[0]?.text).toBe(`Successfully wrote to ${file} (created, 8 bytes, 2 lines)`);
  });

  it("覆盖：整文件替换，输出 overwritten", async () => {
    const { file, env, tool, fake } = await setup("old content\n");
    const result = await run(tool, file, "new\n", fake);
    expect(await readFile(file, "utf8")).toBe("new\n");
    expect(result.output?.[0]?.text).toBe(`Successfully wrote to ${file} (overwritten, 4 bytes, 1 lines)`);
  });

  it("覆盖 CRLF 文件：新内容的 \\n 转 \\r\\n；内容自带 \\r 时不改", async () => {
    const { file, env, tool, fake } = await setup("old\r\nlines\r\n");
    await run(tool, file, "a\nb\n", fake);
    expect(await readFile(file, "utf8")).toBe("a\r\nb\r\n");
    await run(tool, file, "x\r\ny\n", fake);
    expect(await readFile(file, "utf8")).toBe("x\r\ny\n");
  });

  it("覆盖带 BOM 的文件：前置同样的 BOM", async () => {
    const { file, env, tool, fake } = await setup("\uFEFFold\n");
    await run(tool, file, "new text\n", fake);
    expect(await readFile(file, "utf8")).toBe("\uFEFFnew text\n");
  });

  it("写后快照不受限来源：headHash 有值、seenLines 为 null（随后的 edit 可锚任何行）", async () => {
    const { file, dir, env, tool, toolState, fake } = await setup();
    await run(tool, file, "anchor anywhere\n", fake);
    const editStore = toolState.for(1, dir).editStore;
    const hash = editStore.headHash(file);
    expect(hash).not.toBeNull();
    expect(hash).toMatch(/^[0-9A-F]{4}$/);
    expect(editStore.seenLines(file, hash!)).toBeNull();
    expect(editStore.byHashText(file, hash!)).toBe("anchor anywhere\n");
  });

  it("父目录不存在 → 递归创建", async () => {
    const { dir, env } = await setup();
    const file = join(dir, "deep", "nested", "file.txt");
    const tool = createWriteTool({ toolState: new PianoToolState(asNatives) });
    const result = await run(tool, file, "deep\n", fakeToolApi({ env }));
    expect(result.isError).toBeUndefined();
    expect(await readFile(file, "utf8")).toBe("deep\n");
  });
});
