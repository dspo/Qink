/**
 * read 工具：hashline 展示（头 + N: 行号 + seen 登记）、行选择器与上下文补行、列宽
 * 截断（截断行不进 seen）、行数截断诊断、目录列表、二进制拒绝、PDF / notebook 分流、
 * BOM 剥离与 offset/limit 遗留别名。
 */
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { afterEach, describe, expect, test } from "bun:test";
import { loadNatives, type Natives } from "../natives";
import { PianoToolState } from "./state";
import { TEST_CONTEXT, fakeToolApi } from "./testing";
import { createReadTool, prepareReadArguments } from "./read";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "piano-read-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

const natives = await loadNatives();
if (natives === undefined) console.warn("pi-natives 不可用，read 测试全部跳过");
const it = test.skipIf(natives === undefined);
const asNatives = natives as Natives;

/** 测试里把工具结果当普通对象读（execute 的真返回是大联合类型）。 */
interface AnyResult {
  output?: ReadonlyArray<{ type: string; text?: string; data?: string; mimeType?: string }>;
  structuredOutput?: unknown;
  isError?: boolean;
  details?: { kind?: string; truncation?: Record<string, unknown>; pageCount?: number; pagesNeedingOcr?: number[] };
  diagnostics?: ReadonlyArray<{ severity: string; code?: string; message: string }>;
}

const TEXT = Array.from({ length: 10 }, (_, index) => `line ${index + 1}`).join("\n") + "\n";

async function setup(source: string, name = "notes.txt", options: { maxLines?: number; maxBytes?: number } = {}) {
  const dir = await tempDir();
  const file = join(dir, name);
  await writeFile(file, source);
  const env = new NodeExecutionEnv({ cwd: dir });
  const toolState = new PianoToolState(asNatives);
  const tool = createReadTool({ toolState, natives: asNatives, ...options });
  return { dir, file, env, tool, toolState, fake: fakeToolApi({ env }) };
}

const run = async (tool: ReturnType<typeof createReadTool>, path: string, fake: ReturnType<typeof fakeToolApi>): Promise<AnyResult> =>
  (await tool.execute({ path } as never, fake.api, TEST_CONTEXT)) as unknown as AnyResult;

/** 结果里的文本输出（图片等非文本块在此忽略）。 */
function outputText(result: AnyResult): string {
  return (result.output ?? []).map((block) => (block.type === "text" ? (block.text ?? "") : "")).join("");
}

/** 头里的快照 TAG（4-hex）。 */
function headerTag(result: AnyResult): string {
  const found = outputText(result).match(/^\[.*#([0-9A-F]{4})\]/);
  if (found === null) throw new Error(`no header tag in: ${outputText(result).slice(0, 80)}`);
  return found[1]!;
}

/** 手拼最小 PDF（正确 xref 偏移），pdfToMarkdown 应能抽出其中的文本。 */
function buildMinimalPdf(text: string): Uint8Array {
  const encoder = new TextEncoder();
  const contentStream = `BT /F1 14 Tf 72 720 Td (${text}) Tj ET`;
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${encoder.encode(contentStream).length} >>\nstream\n${contentStream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [];
  for (const [index, body] of objects.entries()) {
    offsets.push(encoder.encode(pdf).length);
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  }
  const xrefOffset = encoder.encode(pdf).length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
  return encoder.encode(pdf);
}

describe("prepareReadArguments（offset/limit 遗留别名）", () => {
  test("offset/limit → path 选择器后缀", () => {
    expect(prepareReadArguments({ path: "a.txt", offset: 3, limit: 2 })).toEqual({ path: "a.txt:3-4" });
    expect(prepareReadArguments({ path: "a.txt", offset: 7 })).toEqual({ path: "a.txt:7-" });
    expect(prepareReadArguments({ path: "a.txt", limit: 5 })).toEqual({ path: "a.txt:1-5" });
  });
  test("path 已带选择器 / 值非法 → 原样返回（留给 execute 拒绝或选择器优先）", () => {
    expect(prepareReadArguments({ path: "a.txt:2", offset: 3 })).toEqual({ path: "a.txt:2", offset: 3 });
    expect(prepareReadArguments({ path: "a.txt:raw", limit: 2 })).toEqual({ path: "a.txt:raw", limit: 2 });
    expect(prepareReadArguments({ path: "a.txt", offset: 0, limit: 2 })).toEqual({ path: "a.txt", offset: 0, limit: 2 });
    expect(prepareReadArguments({ path: "a.txt" })).toEqual({ path: "a.txt" });
  });
});

describe("read 工具", () => {
  it("整文件：[path#TAG] 头 + N: 行号 + 结构化原文 + seen 全行登记", async () => {
    const { dir, file, env, tool, toolState, fake } = await setup(TEXT);
    const result = await run(tool, file, fake);
    expect(result.isError).toBeUndefined();
    const text = outputText(result);
    const tag = headerTag(result);
    expect(text.startsWith(`[${file}#${tag}]`)).toBe(true);
    expect(text).toContain("\n1:line 1\n");
    expect(text).toContain("\n10:line 10");
    expect(result.structuredOutput).toBe(TEXT);
    expect(result.details?.kind).toBe("text");
    const seen = toolState.for(1, dir).editStore.seenLines(file, tag);
    expect(seen).not.toBeNull();
    for (let line = 1; line <= 10; line++) expect(seen).toContain(line);
  });

  it(":2 单行 → 带 1 行前文 + 3 行后文（1-5）", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const text = outputText(await run(tool, `${file}:2`, fake));
    expect(text).toContain("[");
    for (let line = 1; line <= 5; line++) expect(text).toContain(`${line}:line ${line}`);
    expect(text).not.toContain("6:line 6");
  });

  it(":2-3 范围 → 补行后 1-6", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const text = outputText(await run(tool, `${file}:2-3`, fake));
    expect(text).toContain("1:line 1");
    expect(text).toContain("6:line 6");
    expect(text).not.toContain("7:line 7");
  });

  it(":-2 尾部两行 → 补 1 行前文（8-10），文件尾换行不算新行", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const text = outputText(await run(tool, `${file}:-2`, fake));
    expect(text).toContain("8:line 8\n");
    expect(text).toContain("10:line 10");
    expect(text).not.toContain("7:line 7");
    expect(text).not.toContain("11:");
  });

  it(":1+2 → 1-2 加后文补行（1-5）", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const text = outputText(await run(tool, `${file}:1+2`, fake));
    expect(text).toContain("1:line 1");
    expect(text).toContain("5:line 5");
    expect(text).not.toContain("6:line 6");
  });

  it(":raw 整文件逐字：无头、无前缀、原文返回", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const result = await run(tool, `${file}:raw`, fake);
    expect(outputText(result)).toBe(TEXT);
    expect(result.structuredOutput).toBe(TEXT);
    expect(result.output?.[0]?.type).toBe("text");
  });

  it(":2-4:raw → 逐字的 2-4 行", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const result = await run(tool, `${file}:2-4:raw`, fake);
    expect(outputText(result)).toBe("line 2\nline 3\nline 4\n");
  });

  it("逗号列表 :2,7 → 两块 + … 隔断，无补行", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const text = outputText(await run(tool, `${file}:2,7`, fake));
    expect(text).toContain("2:line 2\n…\n7:line 7");
    expect(text).not.toContain("1:line 1\n");
    expect(text).not.toContain("8:line 8");
  });

  it("超长行列宽截断：尾缀 … [… +N bytes] 标记，截断行不记 seen", async () => {
    const longLine = "x".repeat(600);
    const source = `short one\n${longLine}\nshort three\n`;
    const { dir, file, env, tool, toolState, fake } = await setup(source);
    const result = await run(tool, file, fake);
    const text = outputText(result);
    expect(text).toContain(`${"x".repeat(500)}… [… +100 bytes]`);
    expect(text).toContain("1:short one");
    const tag = headerTag(result);
    const seen = toolState.for(1, dir).editStore.seenLines(file, tag);
    expect(seen).not.toBeNull();
    expect(seen).toContain(1);
    expect(seen).toContain(3);
    expect(seen).not.toContain(2);
  });

  it("maxLines 截断：保留头部 + info 诊断 + details.truncation + 续读提示", async () => {
    const { file, env, tool, fake } = await setup(TEXT, "notes.txt", { maxLines: 5 });
    const result = await run(tool, file, fake);
    const text = outputText(result);
    expect(text).toContain("5:line 5");
    expect(text).not.toContain("6:line 6");
    const truncated = result.diagnostics?.find((diagnostic) => diagnostic.code === "truncated");
    expect(truncated?.severity).toBe("info");
    expect(truncated?.message).toBe(`Showing lines 1-5 of 10. Continue with ${file}:6`);
    expect(result.details?.truncation?.truncated).toBe(true);
    expect(result.details?.truncation?.truncatedBy).toBe("lines");
    expect(result.details?.truncation?.outputLines).toBe(5);
    expect(result.details?.truncation?.totalLines).toBe(10);
  });

  it("目录列表：目录在前、名字排序、size 标注", async () => {
    const dir = await tempDir();
    await mkdir(join(dir, "sub"));
    await writeFile(join(dir, "b.txt"), "AAAA");
    await writeFile(join(dir, "a.txt"), "A");
    const env = new NodeExecutionEnv({ cwd: dir });
    const tool = createReadTool({ toolState: new PianoToolState(asNatives), natives: asNatives });
    const result = await run(tool, dir, fakeToolApi({ env }));
    const text = outputText(result);
    expect(text).toBe(`sub/\na.txt  (1 B)\nb.txt  (4 B)`);
    expect(result.structuredOutput).toBe(text);
    expect(result.details?.kind).toBe("directory");
  });

  it("二进制（前 8 KiB 含 NUL）→ isError 拒绝展示", async () => {
    const { file, env, tool, fake } = await setup("\x00\x01\x02not text\x00", "blob.bin");
    const result = await run(tool, file, fake);
    expect(result.isError).toBe(true);
    expect(outputText(result)).toBe(`Binary file (${(await readFile(file)).length} bytes) — not displayed`);
    expect(result.diagnostics?.[0]?.severity).toBe("error");
    expect(result.diagnostics?.[0]?.code).toBe("binary");
  });

  it("PDF → markdown 抽出文本，details 带页数", async () => {
    const dir = await tempDir();
    const file = join(dir, "doc.pdf");
    await writeFile(file, buildMinimalPdf("Hello piano PDF"));
    const env = new NodeExecutionEnv({ cwd: dir });
    const tool = createReadTool({ toolState: new PianoToolState(asNatives), natives: asNatives });
    const result = await run(tool, file, fakeToolApi({ env }));
    expect(result.isError).toBeUndefined();
    expect(outputText(result)).toContain("Hello piano PDF");
    expect(result.details?.kind).toBe("pdf");
    expect(result.details?.pageCount).toBe(1);
    const needingOcr = result.details?.pagesNeedingOcr ?? [];
    expect(Array.isArray(needingOcr)).toBe(true);
    if (needingOcr.length > 0) {
      // 本机 env：需要 OCR 的页附渲染图（renderPdfPage 吃宿主路径，NodeExecutionEnv 是本机）。
      expect(result.output?.some((block) => block.type === "image")).toBe(true);
    }
    const pdfNote = result.diagnostics?.find((diagnostic) => diagnostic.code === "pdf");
    expect(pdfNote?.message).toContain("1 pages");
    expect(result.structuredOutput).toContain("Hello piano PDF");
  });

  it("notebook → 可编辑 cell 标记文本", async () => {
    const notebook = JSON.stringify({
      cells: [
        { cell_type: "code", source: ["print(1)"], metadata: {}, outputs: [] },
        { cell_type: "markdown", source: ["# title"], metadata: {} },
      ],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    });
    const { file, env, tool, fake } = await setup(notebook, "book.ipynb");
    const result = await run(tool, file, fake);
    const text = outputText(result);
    expect(text).toContain("# %% [code] cell:0");
    expect(text).toContain("print(1)");
    expect(text).toContain("# %% [markdown] cell:1");
    expect(result.details?.kind).toBe("notebook");
    expect(result.structuredOutput).toBe(text);
  });

  it("BOM：解码时剥离，行内容与结构化原文都不含 BOM", async () => {
    const { file, env, tool, fake } = await setup("\uFEFFfirst\nsecond\n");
    const result = await run(tool, file, fake);
    const text = outputText(result);
    expect(text).not.toContain("\uFEFF");
    expect(text).toContain("1:first\n");
    expect(result.structuredOutput).toBe("first\nsecond\n");
  });

  it("offset/limit 别名端到端：prepareArguments 翻译后按选择器读", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    const prepared = tool.prepareArguments?.({ path: file, offset: 3, limit: 2 }) as { path: string };
    expect(prepared.path).toBe(`${file}:3-4`);
    const result = (await tool.execute(prepared as never, fake.api, TEST_CONTEXT)) as unknown as AnyResult;
    const text = outputText(result);
    expect(text).toContain("3:line 3\n");
    expect(text).toContain("4:line 4\n");
    expect(text).toContain("2:line 2\n");
  });

  it("非法 offset/limit（未被翻译）→ execute 拒绝并点名选择器写法", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    let message = "";
    try {
      await tool.execute({ path: file, offset: 0 } as never, fake.api, TEST_CONTEXT);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("read takes no offset/limit");
  });

  it("范围越界 → 抛错（提示总行数）", async () => {
    const { file, env, tool, fake } = await setup(TEXT);
    let message = "";
    try {
      await run(tool, `${file}:99`, fake);
    } catch (error) {
      message = error instanceof Error ? error.message : String(error);
    }
    expect(message).toContain("beyond end of");
    expect(message).toContain("10 lines total");
  });
});
