/**
 * `write` 工具——oh-my-pi `write` 的移植（语义出处见 src/tools/README.md，MIT）：新建
 * 文件或整文件替换；改既有文件应当走 `edit`（write 的快照是「不受限来源」，覆盖写会把
 * 未看过的行也变成可锚定——所以模型-facing 描述劝导 edit 优先）。
 *
 * 约定保持（omp 同款）：覆盖已存在的文本文件时，沿用它的 BOM 与 CRLF 行尾——嗅探
 * 64 KiB，CRLF 占多则把新内容的 `\n` 转 `\r\n`（内容自带 `\r` 时不动），有 UTF-8 BOM
 * 则原样前置；新建文件按内容原样写。二进制目标不套约定。
 *
 * 与 read/edit 的协作：写成功后 `recordSnapshot(path, content)`（不带 seenLines =
 * 不受限来源，即「写过的 TAG」——随后的 edit 可以锚到任何行，也可以校验 TAG 防外部
 * 改动）。父目录不存在则递归创建；写入前后检查 abort（durable write 同款）。同文件
 * 并发写经 withFileMutationQueue 串行（与 edit 共队）。
 *
 * 无 structuredOutputSchema：程序拿到的是有界输出文本（durable write 同款）。
 */

import { dirname } from "node:path";
import { utf8ByteLength } from "@earendil-works/chord/output";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { obj, str } from "@earendil-works/pi-schema";
import { withFileMutationQueue } from "./mutation-queue";
import { PianoToolState, requireEnv } from "./state";

/** 覆盖目标约定的嗅探量（omp 同款）。 */
const CONVENTION_SNIFF_BYTES = 64 * 1024;

const writeSchema = obj(
  {
    path: str({ description: "Path to the file to write (relative or absolute)" }),
    content: str({ description: "Content to write to the file" }),
  },
  { open: true },
);

/** 覆盖目标的文本约定：BOM 与 CRLF 行尾。 */
interface TextFileConvention {
  readonly bom: boolean;
  readonly crlf: boolean;
}

function countNewlines(text: string): number {
  let count = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

/** 目标的 BOM 与 CRLF 行尾约定；二进制或读不到给 undefined（不套约定）。 */
async function sniffExistingConvention(env: ExecutionEnv, absolutePath: string, size: number, context: Context): Promise<TextFileConvention | undefined> {
  const opened = await env.openBinaryReader(absolutePath, undefined, context);
  if (!opened.ok) return undefined;
  const reader = opened.value;
  try {
    const chunk = await reader.read(0, Math.min(CONVENTION_SNIFF_BYTES, Math.max(size, 0)), context);
    if (!chunk.ok) return undefined;
    const bytes = chunk.value;
    if (bytes.includes(0)) return undefined;
    const bom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
    const text = new TextDecoder().decode(bytes);
    let loneLf = 0;
    let crlfCount = 0;
    for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) {
      if (index > 0 && text[index - 1] === "\r") crlfCount++;
      else loneLf++;
    }
    return { bom, crlf: crlfCount > 0 && crlfCount >= loneLf };
  } finally {
    await reader.close(context);
  }
}

/** 给 LF 内容套上被替换文件的 CRLF 与 BOM（内容自带 \r 时不改行尾）。 */
function applyTextFileConvention(content: string, convention: TextFileConvention | undefined): string {
  if (convention === undefined) return content;
  let text = content;
  if (convention.crlf && text.includes("\n") && !text.includes("\r")) text = text.replace(/\n/g, "\r\n");
  if (convention.bom && !text.startsWith("\uFEFF")) text = `\uFEFF${text}`;
  return text;
}

export function createWriteTool(options: { toolState: PianoToolState }): ToolRegistration<typeof writeSchema> {
  return defineTool({
    name: "write",
    description:
      "Write content to a file: creates it (and parent directories) or replaces it whole. SHOULD edit existing files instead; use write only for required new files or whole-file replacement. When overwriting, the file's UTF-8 BOM and CRLF line endings are kept.",
    parameters: writeSchema,
    // A caller listing its calls (code mode) keeps the file, which its cut arguments may lose behind the content.
    subject: ({ path }) => ({ path }),
    async execute(args, api, context) {
      const env = requireEnv(api);
      const validated = args as { path: string; content: string };
      if (typeof validated.path !== "string" || validated.path === "") throw new Error("Write tool input is invalid: path is required.");
      if (typeof validated.content !== "string") throw new Error("Write tool input is invalid: content is required.");
      const state = options.toolState.for(api.conversationId, env.cwd);
      const resolved = await env.absolutePath(validated.path, context);
      if (!resolved.ok) throw new Error(`Could not write file: ${validated.path}. Error code: ${resolved.error.code}.`);
      const absolutePath = resolved.value;
      return withFileMutationQueue(env, absolutePath, async () => {
        context.abortSignal?.throwIfAborted();
        const info = await env.fileInfo(absolutePath, context);
        const overwrite = info.ok && info.value.kind === "file";
        const content = overwrite ? applyTextFileConvention(validated.content, await sniffExistingConvention(env, absolutePath, info.value.size, context)) : validated.content;
        // 父目录缺就递归建（durable write 的「自动建父目录」同款）。
        const parent = dirname(absolutePath);
        const parentInfo = await env.fileInfo(parent, context);
        if (!parentInfo.ok || parentInfo.value.kind !== "directory") {
          const made = await env.createDir(parent, { recursive: true }, context);
          if (!made.ok) throw new Error(`Could not create directory for ${validated.path}: ${made.error.message} (${made.error.code})`);
        }
        if (context.abortSignal?.aborted) throw new Error("Operation aborted");
        const written = await env.writeFile(absolutePath, content, context);
        if (!written.ok) throw new Error(`Could not write ${validated.path}: ${written.error.message} (${written.error.code})`);
        if (context.abortSignal?.aborted) throw new Error("Operation aborted");
        // 不受限来源（不带 seenLines）：随后的 edit 可锚到任何行，TAG 也可校验外部改动。
        state.editStore.recordSnapshot(absolutePath, content);
        const bytes = utf8ByteLength(content);
        // 行数按可寻址口径（文件尾换行不开新行）。
        const lines = content === "" ? 0 : content.endsWith("\n") ? countNewlines(content) : countNewlines(content) + 1;
        return { output: [{ type: "text" as const, text: `Successfully wrote to ${validated.path} (${overwrite ? "overwritten" : "created"}, ${bytes} bytes, ${lines} lines)` }] };
      }, context);
    },
  });
}
