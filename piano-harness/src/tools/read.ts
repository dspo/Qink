/**
 * `read` 工具——oh-my-pi `read` 的移植（语义出处见 src/tools/README.md，MIT；这里只搬
 * 文件读取的主干：hashline 展示、行选择器、上下文补行、列宽截断、目录列表、PDF/
 * notebook/图片分流；URL、归档、SQLite、音视频等内部协议不在 Piano 范围）。
 *
 * 展示契约（oh-my-pi hashline 模式）：
 *   - 非裸读（非 `:raw`）输出 `[path#TAG]` 头 + `N:line` 行——TAG 是 EditStore 快照的
 *     4-hex 内容戳，edit 用「文件名 + TAG」锚定编辑目标（防幻觉编辑纪律的一半）。
 *   - read 先记「未见快照」（`recordSnapshot(path, text, [0])`：来源在、尚无整行看过），
 *     行真正展示后再把保留下来的整行 `N:line` 行体 `recordSeenLinesFromBody` 合入；
 *     被列宽截断的行不算看过。
 *   - 单个非 raw 范围自动带 1 行前文 + 3 行后文（omp：防锚点恰好落在窗口外一线）。
 *   - 每行显示上限 READ_MAX_COLUMNS UTF-8 字节，字符边界处截断，尾缀
 *     `… [… +N bytes]` 标记；截断行不得记为「看过」。
 *   - 行数/字节上限（DEFAULT_MAX_LINES / DEFAULT_MAX_BYTES）作用于产出的正文；截断时
 *     附 info 诊断与 durable TruncationResult 同形的 details.truncation。首行独超字节
 *     上限时 hashline 模式按 omp 出提示括语（截断行进不了可锚定的编号预览），raw 模式
 *     切头展示。
 *   - 展示文本一律 LF 归一（快照与行号一致；omp 的 raw 保留 CR 的细节未搬）；行数按
 *     可寻址口径（文件尾换行不开新行），选择器 `:-N` 选中的是真正的最后 N 行。
 *
 * 分流（按首 8 KiB 嗅探）：
 *   - 目录 → 紧凑列表（目录在前、容量上限 200 条）。
 *   - PDF → natives.pdfToMarkdown 的 markdown；需要 OCR 的页在本机 env 再渲染至多
 *     3 页 PNG 附在文本后（renderPdfPage 只吃宿主路径，远程 env 如实告警）。
 *   - 图片（png/jpeg/gif/webp/bmp 魔数）→ ImageProcessor.prepare 后单图返回。
 *   - `.ipynb` → natives.notebookToEditableText 的可编辑文本。
 *   - 前 8 KiB 含 NUL 的其他文件 → 拒绝展示（omp 的做法；durable 旧版会硬解码）。
 *   - 其余 → 文本。
 *
 * I/O 全部走 `env.openBinaryReader`/`scanLines`（远程 env 也能读）；快照只对
 * ≤ SNAPSHOT_MAX_BYTES 的文件记（更大的文件跳过快照与头，附 info 诊断——没有快照时
 * edit 不做来源强制，与「从未 read」同口径）。读前后校验 reader.info() 一致，变了
 * 重读一次（durable 同款并发守卫；纯追加的文本容忍）。
 *
 * 结构化输出（codemode 程序拿到的）：文本类 = 无前缀无头的原文；图片 = ImageContent。
 * 与 durable read 相同的 `structuredOutputSchema` 与 `outputLimits`。遗留 offset/limit
 * 参数在 prepareArguments 里翻译成 path 选择器后缀（durable 兼容）；带着选择器还发
 * offset/limit 的直接拒绝并点名选择器写法。
 */

import { characterEnd, utf8ByteLength } from "@earendil-works/chord/output";
import type { Context } from "@earendil-works/chord/context";
import { defineTool, type ToolDiagnostic, type ToolRegistration } from "@earendil-works/pi-durable";
import { getOrThrow, rangeDecoder, startsWithBom, type BinaryReader, type ExecutionEnv, type FileInfo } from "@earendil-works/pi-durable/env";
import { imageLimits, type ImageLimits, type ImageProcessor, type PreparedImage } from "@earendil-works/pi-durable/tools";
import { lit, num, obj, opt, str, union } from "@earendil-works/pi-schema";
import { requireNatives, type Natives } from "../natives";
import { isLocalEnv } from "./fs-bridge";
import { parseReadSelector, resolveLineSpecs, type LineSpec, type ReadSelector } from "./paths";
import { ConversationTools, DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, PianoToolState, READ_MAX_COLUMNS, requireEnv } from "./state";

/** 快照上限：文件更大时不记 EditStore 快照（无头输出 + info 诊断）。 */
const SNAPSHOT_MAX_BYTES = 16 * 1024 * 1024;
/** 文本解码的块大小。 */
const READ_CHUNK = 64 * 1024;
/** 首字节嗅探量（类型分流 + 二进制拒绝）。 */
const SNIFF_BYTES = 8 * 1024;
/** 目录列表的条目上限。 */
const DIRECTORY_ENTRY_CAP = 200;
/** 需要 OCR 的 PDF 页最多渲染几张附给模型。 */
const PDF_MAX_RENDERED_PAGES = 3;
/** PDF 页渲染的长边像素。 */
const PDF_PAGE_LONG_SIDE = 1600;
/** 单个范围的上下文补行：前 1 行、后 3 行（omp 同款）。 */
const RANGE_LEADING_CONTEXT_LINES = 1;
const RANGE_TRAILING_CONTEXT_LINES = 3;

const readSchema = obj(
  {
    path: str({
      description:
        "File path with an optional line-selector suffix. Selectors: :50 (line 50), :50- (from line 50 on), :50-200 (inclusive), :50+150 (150 lines from 50), :-60 (last 60 lines), :5-16,960-973 (comma-joined ranges), :19,59 (individual lines), :raw (verbatim, no line prefixes and no width cap; combine as :2-4:raw or :raw:2-4). Include the selector on every ranged call: repeating a bare path does not advance through the file. A single non-raw range also shows 1 line before and 3 after.",
    }),
    offset: opt(num({ description: "Legacy alias: 1-indexed line to start from. Prefer a selector in path (e.g. path:50-)." })),
    limit: opt(num({ description: "Legacy alias: maximum number of lines. Prefer a selector in path (e.g. path:50+150)." })),
  },
  { open: true },
);

/** 程序（codemode）拿到的：文本原文，或图片的 ImageContent。 */
const readStructuredOutputSchema = union([str(), obj({ type: lit("image"), data: str(), mimeType: str() }, { open: true })]);

type ReadToolArgs = { path: string; offset?: number; limit?: number };

/** durable TruncationResult 的兼容子集（不含 content），UI 读它渲染截断说明。 */
export type ReadTruncation = {
  truncated: boolean;
  truncatedBy: "lines" | "bytes" | null;
  totalLines: number;
  totalBytes: number;
  outputLines: number;
  outputBytes: number;
  lastLinePartial: boolean;
  firstLineExceedsLimit: boolean;
  maxLines: number;
  maxBytes: number;
};

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type ReadToolDetails = {
  /** 命中的读取分流。 */
  kind?: "text" | "pdf" | "image" | "directory" | "notebook";
  /** 文本/notebook/PDF 被行数或字节上限截断时的说明。 */
  truncation?: ReadTruncation;
  /** 会话模型无图片输入时的模型 id（仅 UI 用）。 */
  imageUnsupportedByModel?: string;
  /** PDF 页数。 */
  pageCount?: number;
  /** 需要 OCR 的页码（1 起）。 */
  pagesNeedingOcr?: number[];
};

export interface ReadToolOptions {
  readonly toolState: PianoToolState;
  /** 缩放/转码图片的处理器（宿主传入）；不给则图片一律报错。 */
  readonly images?: ImageProcessor;
  /** 测试注入 natives 句柄；缺省 requireNatives()。 */
  readonly natives?: Natives;
  /** 测试覆盖输出行上限；缺省 DEFAULT_MAX_LINES。 */
  readonly maxLines?: number;
  /** 测试覆盖输出字节上限；缺省 DEFAULT_MAX_BYTES。 */
  readonly maxBytes?: number;
}

/** 一个已解析范围展示出的行块：行号与展示行一一对应（列宽截断后仍是同一行）。 */
interface RangeBlock {
  /** 块首行号（1 起）。 */
  readonly start: number;
  /** 原文行（LF、无行尾换行）。 */
  readonly lines: string[];
  /** 列宽截断后的展示行，与 `lines` 一一对应。 */
  readonly display: string[];
  /** 被截断的行号集合（这些行不得记为看过）。 */
  readonly cutLines: ReadonlySet<number>;
  /** raw 逐字文本：选择末尾落在文件的换行上（展示行去掉了它，这里补回）。 */
  readonly suffixNewline: boolean;
}

interface HeadLimits {
  readonly maxLines: number;
  readonly maxBytes: number;
}

/** 行数/字节上限作用前的正文总量，截断说明引用它。 */
interface BodyTotals {
  readonly lines: number;
  readonly bytes: number;
}

/** raw/原文口径的上限作用结果。 */
interface RawBounded {
  readonly text: string;
  readonly outputLines: number;
  readonly truncated: boolean;
  readonly truncatedBy: "lines" | "bytes" | null;
  readonly firstLineExceedsLimit: boolean;
}

/** imageModel 需要的 ToolExecutionApi 切面（真实 api 与测试伪造都满足）。 */
interface ImageModelApi {
  agent(context: Context): Promise<{ model?: { provider: string; modelId: string } }>;
  models: { getModel(provider: string, modelId: string): { id: string; input: readonly string[] } | undefined };
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const displayDecoder = new TextDecoder();

function countNewlines(text: string): number {
  let count = 0;
  for (let index = text.indexOf("\n"); index !== -1; index = text.indexOf("\n", index + 1)) count++;
  return count;
}

/** 字节数的人类可读形式（诊断与目录列表用）。 */
function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes;
  let unit = -1;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}

/** 标准 base64（8 KiB 一段拼二进制串，避免超长参数撑栈——durable 同款）。 */
function toBase64(bytes: Uint8Array): string {
  const parts: string[] = [];
  for (let index = 0; index < bytes.length; index += 8192) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(index, index + 8192) as unknown as number[]));
  }
  return btoa(parts.join(""));
}

/** prepare 改了什么，说给模型听（durable preparedNotes 同文）。 */
function preparedImageNotes(image: PreparedImage): string[] {
  const notes: string[] = [];
  if (image.convertedFrom !== undefined) notes.push(`Converted from ${image.convertedFrom} to ${image.mimeType}.`);
  if (image.resized !== undefined) {
    const { from, to } = image.resized;
    const scale = (from.width / to.width).toFixed(2);
    notes.push(`Resized from ${from.width}x${from.height} to ${to.width}x${to.height}. Multiply coordinates by ${scale} to map them to the original.`);
  }
  return notes;
}

/** 图片魔数 → MIME；识别不出给 undefined（按其他分流走）。 */
function detectImageMimeType(bytes: Uint8Array): string | undefined {
  const ascii = (offset: number, text: string): boolean => {
    for (let index = 0; index < text.length; index++) {
      if (bytes[offset + index] !== text.charCodeAt(index)) return false;
    }
    return true;
  };
  if (ascii(0, "\x89PNG")) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (ascii(0, "GIF8")) return "image/gif";
  if (ascii(0, "RIFF") && ascii(8, "WEBP")) return "image/webp";
  if (ascii(0, "BM")) return "image/bmp";
  return undefined;
}

function startsWithPdf(bytes: Uint8Array): boolean {
  return bytes.length >= 5 && bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46 && bytes[4] === 0x2d;
}

function hasNullByte(bytes: Uint8Array): boolean {
  return bytes.includes(0);
}

/** `offset`/`limit` 遗留别名 → `path` 选择器后缀（纯函数；已有选择器或值非法时原样返回）。 */
export function prepareReadArguments(input: unknown): unknown {
  if (!isRecord(input) || typeof input.path !== "string") return input;
  if (input.offset === undefined && input.limit === undefined) return input;
  const selector = parseReadSelector(input.path);
  if (selector.lines.length > 0 || selector.raw) return input;
  const toPositiveInt = (value: unknown): number | undefined => (typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined);
  const offset = toPositiveInt(input.offset);
  const limit = toPositiveInt(input.limit);
  if ((input.offset !== undefined && offset === undefined) || (input.limit !== undefined && limit === undefined)) return input;
  const start = offset ?? 1;
  const suffix = limit === undefined ? `${start}-` : `${start}-${start + limit - 1}`;
  const { offset: _offset, limit: _limit, ...rest } = input;
  return { ...rest, path: `${input.path}:${suffix}` };
}

/** 单个非 raw 范围带上下文补行（前 1 后 3，夹到文件内）；逗号列表与 raw 不补。 */
function expandSingleRange(ranges: ReadonlyArray<{ start: number; end: number }>, raw: boolean, totalLines: number): Array<{ start: number; end: number }> {
  if (raw || ranges.length !== 1) return [...ranges];
  const range = ranges[0]!;
  return [
    {
      start: Math.max(1, range.start - RANGE_LEADING_CONTEXT_LINES),
      end: Math.min(totalLines, range.end + RANGE_TRAILING_CONTEXT_LINES),
    },
  ];
}

/** 列宽截断：超 READ_MAX_COLUMNS UTF-8 字节的行在字符边界切头，尾缀 `… [… +N bytes]`。 */
function cutDisplayLine(line: string): string | undefined {
  const bytes = new TextEncoder().encode(line);
  if (bytes.length <= READ_MAX_COLUMNS) return undefined;
  const kept = characterEnd(bytes, READ_MAX_COLUMNS);
  const head = displayDecoder.decode(bytes.subarray(0, kept));
  return `${head}… [… +${bytes.length - kept} bytes]`;
}

/** 文件最后一字节是否换行（大文件路径的可寻址行数判定）。 */
async function lastByteIsNewline(reader: BinaryReader, size: number, context: Context): Promise<boolean> {
  if (size === 0) return false;
  const bytes = getOrThrow(await reader.read(size - 1, 1, context));
  return bytes.length > 0 && bytes[bytes.length - 1] === 0x0a;
}

/** 整文件读成文本（跳过 BOM）；只对快照上限内的文件调用。 */
async function readWholeText(reader: BinaryReader, size: number, context: Context): Promise<string> {
  const first = getOrThrow(await reader.read(0, Math.min(3, size), context));
  const skip = startsWithBom(first) ? 3 : 0;
  const decoder = rangeDecoder();
  let text = "";
  for (let position = skip; position < size; ) {
    const bytes = getOrThrow(await reader.read(position, Math.min(READ_CHUNK, size - position), context));
    if (bytes.length === 0) break;
    position += bytes.length;
    text += decoder.decode(bytes, { stream: true });
  }
  return text + decoder.decode();
}

/** 大文件按字节窗解码（行数/字节一到上限即停——最终正文反正有界）。 */
async function decodeWindow(reader: BinaryReader, start: number, end: number, limits: HeadLimits, context: Context): Promise<string> {
  let skip = 0;
  if (start === 0 && end > 0) {
    const first = getOrThrow(await reader.read(0, Math.min(3, end), context));
    if (startsWithBom(first)) skip = 3;
  }
  const decoder = rangeDecoder();
  let text = "";
  let newlines = 0;
  let bytes = 0;
  for (let position = start + skip; position < end; ) {
    const chunk = getOrThrow(await reader.read(position, Math.min(READ_CHUNK, end - position), context));
    if (chunk.length === 0) break;
    position += chunk.length;
    const decoded = decoder.decode(chunk, { stream: true });
    text += decoded;
    newlines += countNewlines(decoded);
    bytes += utf8ByteLength(decoded);
    if (newlines >= limits.maxLines || bytes > limits.maxBytes + 1) return text;
  }
  return text + decoder.decode();
}

/** 从已解析的范围构造展示块（有整文时本地切片；大文件走 scanLines + 字节窗）。 */
async function buildRangeBlocks(options: {
  reader: BinaryReader;
  ranges: ReadonlyArray<{ start: number; end: number }>;
  /** 整文按 \n 切好的行；undefined = 大文件（走字节窗）。 */
  segments: readonly string[] | undefined;
  totalLines: number;
  endsWithNewline: boolean;
  raw: boolean;
  limits: HeadLimits;
  context: Context;
}): Promise<RangeBlock[]> {
  const { reader, ranges, segments, totalLines, endsWithNewline, raw, limits, context } = options;
  const blocks: RangeBlock[] = [];
  for (const range of ranges) {
    let lines: string[];
    if (segments !== undefined) {
      lines = segments.slice(range.start - 1, range.end);
    } else {
      const scan = getOrThrow(await reader.scanLines({ startLine: range.start - 1, endLine: range.end }, context));
      lines = (await decodeWindow(reader, scan.start, scan.end, limits, context)).split("\n");
    }
    // 文件尾幻影：整文以 \n 结尾时 split 多出的末尾空段不展示（omp addressable 行口径）。
    const phantom = lines.length > 0 && lines[lines.length - 1] === "" && range.end === totalLines && endsWithNewline;
    if (phantom) lines = lines.slice(0, -1);
    // raw 逐字口径：选择末尾带不带文件的换行（中间行必带；窗口路径没有行尾换行）。
    const suffixNewline = segments !== undefined && (range.end < totalLines || (range.end === totalLines && endsWithNewline));
    const cutLines = new Set<number>();
    const display = raw ? lines : lines.map((line) => cutDisplayLine(line) ?? line);
    for (const [index, line] of display.entries()) {
      if (line !== lines[index]) cutLines.add(range.start + index);
    }
    blocks.push({ start: range.start, lines, display, cutLines, suffixNewline });
  }
  return blocks;
}

/** raw 逐字文本：展示行按 \n 接回，文件尾换行按块记号补回。 */
function rawBlockText(block: RangeBlock): string {
  return `${block.display.join("\n")}${block.suffixNewline ? "\n" : ""}`;
}

/** 上限作用于行序列：整行保留、超限即停；返回保留的行与其字节数（join 字节口径）。 */
function walkHeadLines(lines: readonly string[], limits: HeadLimits): { kept: string[]; outputBytes: number; truncatedBy: "lines" | "bytes" | null } {
  const kept: string[] = [];
  let outputBytes = 0;
  let truncatedBy: "lines" | "bytes" | null = null;
  for (const line of lines) {
    if (kept.length + 1 > limits.maxLines) {
      truncatedBy = "lines";
      break;
    }
    const lineBytes = utf8ByteLength(line) + (kept.length === 0 ? 0 : 1);
    if (outputBytes + lineBytes > limits.maxBytes) {
      truncatedBy = "bytes";
      break;
    }
    kept.push(line);
    outputBytes += lineBytes;
  }
  return { kept, outputBytes, truncatedBy };
}

/** raw/原文口径的上限作用：整行保留；首行独超字节上限时切头展示（durable 口径）。 */
function boundRawText(text: string, limits: HeadLimits): RawBounded {
  const lines = text === "" ? [] : text.split("\n");
  if (lines.length <= limits.maxLines && utf8ByteLength(text) <= limits.maxBytes) {
    return { text, outputLines: lines.length, truncated: false, truncatedBy: null, firstLineExceedsLimit: false };
  }
  const walk = walkHeadLines(lines, limits);
  if (walk.kept.length === 0 && walk.truncatedBy === "bytes") {
    // 首行独超字节上限：切头到字符边界（durable firstLineExceedsLimit 口径）。
    const bytes = new TextEncoder().encode(lines[0] ?? "");
    const keptBytes = characterEnd(bytes, limits.maxBytes);
    return { text: displayDecoder.decode(bytes.subarray(0, keptBytes)), outputLines: 0, truncated: true, truncatedBy: "bytes", firstLineExceedsLimit: true };
  }
  return {
    text: walk.kept.join("\n"),
    outputLines: walk.kept.length,
    truncated: walk.truncatedBy !== null,
    truncatedBy: walk.truncatedBy,
    firstLineExceedsLimit: false,
  };
}

/** durable TruncationResult 同形的截断说明（原文口径的总量）。 */
function rawTruncation(bounded: RawBounded, totals: BodyTotals, limits: HeadLimits): ReadTruncation {
  return {
    truncated: bounded.truncated,
    truncatedBy: bounded.truncated ? bounded.truncatedBy : null,
    totalLines: totals.lines,
    totalBytes: totals.bytes,
    outputLines: bounded.outputLines,
    outputBytes: utf8ByteLength(bounded.text),
    lastLinePartial: false,
    firstLineExceedsLimit: bounded.firstLineExceedsLimit,
    maxLines: limits.maxLines,
    maxBytes: limits.maxBytes,
  };
}

function truncationDiagnostic(rowsShown: number, firstLine: number, totalLines: number, displayPath: string): ToolDiagnostic {
  const endLine = firstLine + rowsShown - 1;
  return {
    severity: "info",
    code: "truncated",
    message: `Showing lines ${firstLine}-${endLine} of ${totalLines}. Continue with ${displayPath}:${endLine + 1}`,
  };
}

/** 会话模型的图片上限与「无图片输入」标记（durable imageModel 同款）。 */
async function imageModel(api: ImageModelApi, context: Context) {
  const ref = (await api.agent(context)).model;
  const model = ref === undefined ? undefined : api.models.getModel(ref.provider, ref.modelId);
  return {
    ...(model === undefined || model.input.includes("image") ? {} : { imageUnsupportedByModel: model.id }),
    limits: imageLimits(model as unknown as Parameters<typeof imageLimits>[0]) as ImageLimits,
  };
}

function imageError(message: string) {
  return { output: [] as never[], isError: true, diagnostics: [{ severity: "error" as const, code: "unsupported_image", message }] };
}

export function createReadTool(options: ReadToolOptions): ToolRegistration<typeof readSchema, ReadToolDetails> {
  const limits: HeadLimits = {
    maxLines: options.maxLines ?? DEFAULT_MAX_LINES,
    maxBytes: options.maxBytes ?? DEFAULT_MAX_BYTES,
  };
  return defineTool({
    name: "read",
    description: `Read a file: text as numbered lines, a directory listing, an image, a PDF as markdown, or a notebook as editable text. Put line ranges in path (:50, :50-200, :50+150, :-60, :5-16,960-973, :raw) — repeating a bare path does not advance through the file. Output is bounded to ${limits.maxLines} lines or ${formatSize(limits.maxBytes)}; continue with a line selector when truncated. Read lines before editing them: edit refuses lines this conversation has not read.`,
    parameters: readSchema,
    structuredOutputSchema: readStructuredOutputSchema,
    // Harness 用同一上限约束结果流：read 自己截到限额内，经过时不会再切。
    outputLimits: { maxLines: limits.maxLines, maxBytes: limits.maxBytes },
    // 列出调用的 caller（code mode）只留文件——它的参数在长内容后面会被截掉。
    subject: ({ path }) => ({ path }),
    prepareArguments: (input) => prepareReadArguments(input) as ReadToolArgs,
    async execute(args, api, context) {
      const env = requireEnv(api);
      const natives = options.natives ?? (await requireNatives());
      const validated = args as ReadToolArgs;
      if (typeof validated.path !== "string" || validated.path === "") throw new Error("Read tool input is invalid: path is required.");
      const state = options.toolState.for(api.conversationId, env.cwd);
      const selector = parseReadSelector(validated.path);
      const displayPath = selector.path;
      // 遗留 offset/limit 没被 prepareArguments 翻译（值非法，或路径已有选择器）→ 拒绝并点名选择器写法。
      if ((validated.offset !== undefined || validated.limit !== undefined) && selector.lines.length === 0 && !selector.raw) {
        throw new Error(`read takes no offset/limit. Put the line range in path instead: ${displayPath}:10-20`);
      }
      const resolved = await env.absolutePath(selector.path, context);
      if (!resolved.ok) throw new Error(`Could not read file: ${displayPath}. Error code: ${resolved.error.code}.`);
      const absolutePath = resolved.value;
      const info = await env.fileInfo(absolutePath, context);
      if (!info.ok) throw new Error(`Could not read file: ${displayPath}. Error code: ${info.error.code}.`);
      if (info.value.kind === "directory") return readDirectory(env, absolutePath, displayPath, context);

      const opened = await env.openBinaryReader(absolutePath, undefined, context);
      if (!opened.ok) throw new Error(`Could not read file: ${displayPath}. Error code: ${opened.error.code}.`);
      const reader = opened.value;
      try {
        // 并发写守卫（durable 同款）：读前后 info 一致才算数；纯追加的文本容忍，其余重读一次。
        for (let attempt = 0; ; attempt++) {
          const before = getOrThrow(await reader.info(context));
          const sniff = getOrThrow(await reader.read(0, Math.min(SNIFF_BYTES, Math.max(before.size, 0)), context));
          const mode = sniffMode(sniff, displayPath);
          const outcome =
            mode === "pdf"
              ? await readPdf(env, natives, reader, before, displayPath, limits, context)
              : mode === "image"
                ? await readImageFile(reader, before, displayPath, options.images, api, context)
                : mode === "binary"
                  ? binaryRefusal(before)
                  : mode === "notebook"
                    ? await readNotebook(natives, reader, before, displayPath, state.editStore, absolutePath, limits, context)
                    : await readTextFile({ reader, natives, editStore: state.editStore, absolutePath, displayPath, selector, before, limits, raw: selector.raw, context });
          const after = getOrThrow(await reader.info(context));
          const unchanged = after.size === before.size && after.mtimeMs === before.mtimeMs;
          if (unchanged || (mode === "text" && after.size > before.size)) return outcome;
          if (attempt === 1) throw new Error(`${displayPath} changed while it was read`);
        }
      } finally {
        await reader.close(context);
      }
    },
  });
}

/** 首字节分流：PDF → 图片 → 二进制拒绝 → notebook → 文本。 */
function sniffMode(sniff: Uint8Array, displayPath: string): "pdf" | "image" | "binary" | "notebook" | "text" {
  if (startsWithPdf(sniff)) return "pdf";
  if (detectImageMimeType(sniff) !== undefined) return "image";
  if (hasNullByte(sniff)) return "binary";
  if (displayPath.toLowerCase().endsWith(".ipynb")) return "notebook";
  return "text";
}

function binaryRefusal(info: FileInfo) {
  const message = `Binary file (${info.size} bytes) — not displayed`;
  return {
    output: [{ type: "text" as const, text: message }],
    isError: true,
    diagnostics: [{ severity: "error" as const, code: "binary", message }],
  };
}

/** 目录模式：目录在前、名字排序的紧凑列表，200 条封顶。 */
async function readDirectory(env: ExecutionEnv, absolutePath: string, displayPath: string, context: Context) {
  const listed = await env.listDir(absolutePath, context);
  if (!listed.ok) throw new Error(`Could not list directory: ${displayPath}. Error code: ${listed.error.code}.`);
  const rank = (entry: FileInfo): number => (entry.kind === "directory" ? 0 : 1);
  const entries = [...listed.value].sort((a, b) => rank(a) - rank(b) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const lines = entries.slice(0, DIRECTORY_ENTRY_CAP).map((entry) => (entry.kind === "directory" ? `${entry.name}/` : `${entry.name}  (${formatSize(entry.size)})`));
  if (entries.length > DIRECTORY_ENTRY_CAP) lines.push(`… ${entries.length - DIRECTORY_ENTRY_CAP} more`);
  const text = lines.join("\n");
  return { output: [{ type: "text" as const, text }], structuredOutput: text, details: { kind: "directory" } satisfies ReadToolDetails };
}

/** PDF 模式：pdfToMarkdown 的 markdown；本机 env 对需 OCR 的页附至多 3 张渲染图。 */
async function readPdf(env: ExecutionEnv, natives: Natives, reader: BinaryReader, info: FileInfo, displayPath: string, limits: HeadLimits, context: Context) {
  const bytes = getOrThrow(await reader.read(0, info.size, context));
  const pdf = await natives.pdfToMarkdown(bytes);
  const diagnostics: ToolDiagnostic[] = [
    { severity: "info", code: "pdf", message: `PDF, ${pdf.pageCount} pages; ${pdf.pagesNeedingOcr.length} pages need OCR` },
  ];
  const bounded = boundRawText(pdf.markdown, limits);
  if (bounded.truncated && !bounded.firstLineExceedsLimit) {
    diagnostics.push(truncationDiagnostic(bounded.outputLines, 1, countNewlines(pdf.markdown) + 1, displayPath));
  }
  const output: Array<{ type: "text"; text: string } | { type: "image"; data: string; mimeType: string }> = [{ type: "text", text: bounded.text }];
  if (pdf.pagesNeedingOcr.length > 0) {
    if (!isLocalEnv(env)) {
      diagnostics.push({ severity: "warn", code: "pdf", message: "PDF pages that need OCR cannot be rendered in this (non-local) environment." });
    } else {
      // renderPdfPage 吃宿主路径（FileInfo.path 是打开文件时的绝对路径），只在本机 env 成立。
      for (const page of pdf.pagesNeedingOcr.slice(0, PDF_MAX_RENDERED_PAGES)) {
        try {
          const rendered = await natives.renderPdfPage(info.path, page, PDF_PAGE_LONG_SIDE);
          output.push({ type: "image", data: toBase64(rendered.png), mimeType: "image/png" });
        } catch (error) {
          diagnostics.push({ severity: "warn", code: "pdf", message: `Could not render PDF page ${page}: ${error instanceof Error ? error.message : String(error)}` });
        }
      }
    }
  }
  const details: ReadToolDetails = {
    kind: "pdf",
    pageCount: pdf.pageCount,
    pagesNeedingOcr: pdf.pagesNeedingOcr,
    ...(bounded.truncated ? { truncation: rawTruncation(bounded, { lines: pdf.markdown === "" ? 0 : countNewlines(pdf.markdown) + 1, bytes: utf8ByteLength(pdf.markdown) }, limits) } : {}),
  };
  return { output, structuredOutput: bounded.text, details, diagnostics };
}

/** notebook 模式：转成可编辑文本展示（raw 风格），展示过的整行显式记为「看过」。 */
async function readNotebook(
  natives: Natives,
  reader: BinaryReader,
  info: FileInfo,
  displayPath: string,
  editStore: ConversationTools["editStore"],
  absolutePath: string,
  limits: HeadLimits,
  context: Context,
) {
  const source = await readWholeText(reader, info.size, context);
  const text = natives.notebookToEditableText(source, displayPath);
  const bounded = boundRawText(text, limits);
  const diagnostics: ToolDiagnostic[] = [];
  if (bounded.truncated && !bounded.firstLineExceedsLimit) {
    diagnostics.push(truncationDiagnostic(bounded.outputLines, 1, countNewlines(text) + 1, displayPath));
  }
  // 快照记转换后的文本（edit 对 ipynb 锚定的就是它）；展示过的整行记为看过。
  const tag = editStore.recordSnapshot(absolutePath, text, [0]);
  if (!bounded.firstLineExceedsLimit && bounded.outputLines > 0) {
    const seen: number[] = [];
    for (let line = 1; line <= bounded.outputLines; line++) seen.push(line);
    editStore.recordSeenLines(absolutePath, tag, seen);
  }
  const details: ReadToolDetails = {
    kind: "notebook",
    ...(bounded.truncated ? { truncation: rawTruncation(bounded, { lines: text === "" ? 0 : countNewlines(text) + 1, bytes: utf8ByteLength(text) }, limits) } : {}),
  };
  return {
    output: bounded.text === "" ? [] : [{ type: "text" as const, text: bounded.text }],
    structuredOutput: bounded.text,
    details,
    diagnostics,
  };
}

/** 图片模式：prepare 后单图返回；无处理器或 prepare 失败 → 错误结果。 */
async function readImageFile(reader: BinaryReader, info: FileInfo, displayPath: string, processor: ImageProcessor | undefined, api: ImageModelApi, context: Context) {
  const sniff = getOrThrow(await reader.read(0, Math.min(SNIFF_BYTES, Math.max(info.size, 0)), context));
  const mimeType = detectImageMimeType(sniff) ?? "image/png";
  if (processor === undefined) return imageError(`${displayPath} is an image (${mimeType}) and no image processor is configured`);
  const bytes = getOrThrow(await reader.read(0, info.size, context));
  const { limits, imageUnsupportedByModel } = await imageModel(api, context);
  const prepared = await processor.prepare(bytes, mimeType, limits);
  if (prepared === undefined) return imageError(`${displayPath} is an image (${mimeType}) that cannot be prepared for the model`);
  const block = { type: "image" as const, data: prepared.data, mimeType: prepared.mimeType };
  const notes = preparedImageNotes(prepared);
  return {
    output: [block],
    structuredOutput: block,
    details: { kind: "image", ...(imageUnsupportedByModel === undefined ? {} : { imageUnsupportedByModel }) } satisfies ReadToolDetails,
    diagnostics: [{ severity: "info" as const, code: "image", message: [`Read image file ${displayPath} [${prepared.mimeType}].`, ...notes].join(" ") }],
  };
}

/** 文本模式主体：快照 → 范围解析与补行 → 行块 → hashline/原文组装 → 上限与「看过」登记。 */
async function readTextFile(options: {
  reader: BinaryReader;
  natives: Natives;
  editStore: ConversationTools["editStore"];
  absolutePath: string;
  displayPath: string;
  selector: ReadSelector;
  before: FileInfo;
  limits: HeadLimits;
  raw: boolean;
  context: Context;
}) {
  const { reader, natives, editStore, absolutePath, displayPath, selector, before, limits, raw, context } = options;
  const diagnostics: ToolDiagnostic[] = [];
  // 快照：≤ 上限的文件整读一份（TAG = 全文内容戳，行展示后合入「看过」）；更大则跳过。
  const whole = before.size <= SNAPSHOT_MAX_BYTES ? await readWholeText(reader, before.size, context) : undefined;
  if (whole === undefined) {
    diagnostics.push({
      severity: "info",
      code: "snapshot",
      message: `File is ${formatSize(before.size)}, too large for an edit snapshot; this read is not recorded as edit provenance.`,
    });
  }
  const normalized = whole === undefined ? undefined : whole.replace(/\r\n/g, "\n");
  // 行数用可寻址口径（omp）：文件尾的换行不开新行，`:-2` 才选中真正的最后两行。
  const newlineCount = normalized !== undefined ? countNewlines(normalized) : getOrThrow(await reader.scanLines({ startLine: 0 }, context)).newlines;
  const endsWithNewline = normalized !== undefined ? normalized.endsWith("\n") : (await lastByteIsNewline(reader, before.size, context));
  const totalLines = endsWithNewline ? newlineCount : newlineCount + 1;
  // 裸路径/纯 :raw = 整个文件。
  const specs: readonly LineSpec[] = selector.lines.length === 0 ? [{ start: 1 }] : selector.lines;
  const ranges = expandSingleRange(resolveLineSpecs(specs, totalLines), raw, totalLines);
  if (ranges.length === 0) throw new Error(`Line range is beyond end of ${displayPath} (${totalLines} lines total). Use ${displayPath}:1- to read from the start.`);
  const segments = normalized === undefined ? undefined : normalized.split("\n");
  const blocks = await buildRangeBlocks({ reader, ranges, segments, totalLines, endsWithNewline, raw, limits, context });

  // 快照成功（有 TAG）才登记「看过」：未见快照先行（[0] = 来源在、尚无整行看过）。
  const tag = normalized === undefined ? undefined : editStore.recordSnapshot(absolutePath, normalized, [0]);

  if (raw) return assembleRaw(blocks, { tag, editStore, absolutePath, displayPath, totalLines, limits, ranges, diagnostics });
  return assembleNumbered(natives, blocks, { tag, editStore, absolutePath, displayPath, totalLines, limits, ranges, diagnostics });
}

/** raw 模式：逐字原文、无头无前缀无列宽上限；「看过」按显式行号登记。 */
function assembleRaw(
  blocks: readonly RangeBlock[],
  extra: {
    tag: string | undefined;
    editStore: ConversationTools["editStore"];
    absolutePath: string;
    displayPath: string;
    totalLines: number;
    limits: HeadLimits;
    ranges: ReadonlyArray<{ start: number; end: number }>;
    diagnostics: ToolDiagnostic[];
  },
) {
  const { tag, editStore, absolutePath, displayPath, totalLines, limits, ranges, diagnostics } = extra;
  const verbatim = blocks.map(rawBlockText).join("\n");
  const bounded = boundRawText(verbatim, limits);
  if (bounded.truncated && !bounded.firstLineExceedsLimit) {
    diagnostics.push(truncationDiagnostic(bounded.outputLines, blocks[0]!.start, totalLines, displayPath));
  }
  if (tag !== undefined && !bounded.firstLineExceedsLimit) {
    const seen: number[] = [];
    for (const block of blocks) {
      for (let index = 0; index < block.lines.length && seen.length < bounded.outputLines; index++) seen.push(block.start + index);
    }
    if (seen.length > 0) editStore.recordSeenLines(absolutePath, tag, seen);
  }
  // 单范围读且未到文件尾：提示剩余行与续读选择器（durable/omp 同款提示）。
  if (!bounded.truncated && ranges.length === 1 && ranges[0]!.end < totalLines) {
    diagnostics.push({ severity: "info", message: `${totalLines - ranges[0]!.end} more lines in file. Continue with ${displayPath}:${ranges[0]!.end + 1}` });
  }
  const details: ReadToolDetails = {
    kind: "text",
    ...(bounded.truncated ? { truncation: rawTruncation(bounded, { lines: verbatim === "" ? 0 : countNewlines(verbatim) + 1, bytes: utf8ByteLength(verbatim) }, limits) } : {}),
  };
  return {
    output: bounded.text === "" ? [] : [{ type: "text" as const, text: bounded.text }],
    structuredOutput: bounded.text,
    details,
    diagnostics,
  };
}

/** 非 raw 模式：`[path#TAG]` 头 + `N:line` 行；列宽截断的行不进「看过」。 */
function assembleNumbered(
  natives: Natives,
  blocks: readonly RangeBlock[],
  extra: {
    tag: string | undefined;
    editStore: ConversationTools["editStore"];
    absolutePath: string;
    displayPath: string;
    totalLines: number;
    limits: HeadLimits;
    ranges: ReadonlyArray<{ start: number; end: number }>;
    diagnostics: ToolDiagnostic[];
  },
) {
  const { tag, editStore, absolutePath, displayPath, totalLines, limits, ranges, diagnostics } = extra;
  // 每块一次 native 格式化（N: 前缀由它定），行与行一一对应，便于过滤截断行。
  const perBlock = blocks.map((block) => {
    const rows = block.display.length === 0 ? [] : natives.hashlineFormatNumberedLines(block.display.join("\n"), block.start).split("\n");
    return { block, rows };
  });
  const allRows: string[] = [];
  for (const [blockIndex, entry] of perBlock.entries()) {
    if (blockIndex > 0) allRows.push("…");
    allRows.push(...entry.rows);
  }
  const totals: BodyTotals = { lines: allRows.length, bytes: utf8ByteLength(allRows.join("\n")) };
  const firstLine = blocks[0]!.start;
  // 输出正文走一遍上限：整行保留、超限即停；未截断行顺带收进「看过」。
  const shown: string[] = [];
  const keptRows: string[] = [];
  let shownBytes = 0;
  let truncatedBy: "lines" | "bytes" | null = null;
  for (const [blockIndex, entry] of perBlock.entries()) {
    if (truncatedBy !== null) break;
    if (blockIndex > 0) {
      const separatorBytes = utf8ByteLength("…") + (shown.length === 0 ? 0 : 1);
      if (shown.length + 1 > limits.maxLines) {
        truncatedBy = "lines";
        break;
      }
      if (shownBytes + separatorBytes > limits.maxBytes) {
        truncatedBy = "bytes";
        break;
      }
      shown.push("…");
      shownBytes += separatorBytes;
    }
    for (const [rowIndex, row] of entry.rows.entries()) {
      const rowBytes = utf8ByteLength(row) + (shown.length === 0 ? 0 : 1);
      if (shown.length + 1 > limits.maxLines) {
        truncatedBy = "lines";
        break;
      }
      if (shownBytes + rowBytes > limits.maxBytes) {
        truncatedBy = "bytes";
        break;
      }
      shown.push(row);
      shownBytes += rowBytes;
      if (!entry.block.cutLines.has(entry.block.start + rowIndex)) keptRows.push(row);
    }
  }
  const truncated = truncatedBy !== null;
  if (shown.length === 0 && truncatedBy === "bytes") {
    // 首行独超字节上限：hashline 模式按 omp 出提示括语——截断行进不了可锚定的编号预览。
    const text = `[Line ${firstLine} is ${formatSize(utf8ByteLength(allRows[0] ?? ""))}, exceeds the ${formatSize(limits.maxBytes)} limit. Hashline output requires full lines; use ${displayPath}:raw:${firstLine}-${firstLine} to read it verbatim.]`;
    const truncation: ReadTruncation = {
      truncated: true,
      truncatedBy: "bytes",
      totalLines: totals.lines,
      totalBytes: totals.bytes,
      outputLines: 0,
      outputBytes: 0,
      lastLinePartial: false,
      firstLineExceedsLimit: true,
      maxLines: limits.maxLines,
      maxBytes: limits.maxBytes,
    };
    return {
      output: [{ type: "text" as const, text }],
      structuredOutput: boundRawText(blocks.map((block) => block.lines.join("\n")).join("\n"), limits).text,
      details: { kind: "text", truncation } satisfies ReadToolDetails,
      diagnostics,
    };
  }
  const body = shown.join("\n");
  if (tag !== undefined && keptRows.length > 0) editStore.recordSeenLinesFromBody(absolutePath, tag, keptRows.join("\n"));
  if (truncated) {
    // 截断说明引用源行号：输出行数扣掉块间隔断行。
    const rowsShown = shown.length - shown.filter((line) => line === "…").length;
    diagnostics.push(truncationDiagnostic(rowsShown, firstLine, totalLines, displayPath));
  } else if (ranges.length === 1 && ranges[0]!.end < totalLines) {
    // 单范围读且未到文件尾：提示剩余行与续读选择器（durable/omp 同款提示）。
    diagnostics.push({ severity: "info", message: `${totalLines - ranges[0]!.end} more lines in file. Continue with ${displayPath}:${ranges[0]!.end + 1}` });
  }
  const header = tag === undefined ? undefined : natives.hashlineFormatHeader(displayPath, tag);
  const text = header === undefined ? body : body === "" ? header : `${header}\n${body}`;
  // 程序拿原文（无前缀无头），同样有界。
  const verbatim = blocks.map((block) => `${block.lines.join("\n")}${block.suffixNewline ? "\n" : ""}`).join("\n");
  const structured = boundRawText(verbatim, limits);
  const truncation: ReadTruncation = {
    truncated,
    truncatedBy,
    totalLines: totals.lines,
    totalBytes: totals.bytes,
    outputLines: shown.length,
    outputBytes: shownBytes,
    lastLinePartial: false,
    firstLineExceedsLimit: false,
    maxLines: limits.maxLines,
    maxBytes: limits.maxBytes,
  };
  const details: ReadToolDetails = { kind: "text", ...(truncated ? { truncation } : {}) };
  return {
    output: text === "" ? [] : [{ type: "text" as const, text }],
    structuredOutput: structured.text,
    details,
    diagnostics,
  };
}
