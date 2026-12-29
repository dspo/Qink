/**
 * `grep` 工具——oh-my-pi `grep`（MIT）的语义移植（见 src/tools/README.md 的出处说明），
 * 引擎是 pi-natives 的 `grep`（ripgrep）：正则/字面量文本搜索，`files` / `count` /
 * `content` 三种输出模式。文本形状用 grep，语法形状用 `ast_grep`——两者分工与 omp 一致。
 *
 * 与 omp 的差异（有意裁剪）：
 *   - 参数面收窄为 Cursor/Claude Code 同形的 { pattern, path, glob, type, ignore_case,
 *     context, mode, max_results, hidden, gitignore }；omp 的 `;` 多路径、行号选择器、
 *     归档成员、内部 URL、分页（skip）都不进模型面——Piano 的搜索面保持小而正交。
 *   - 截断策略是硬上限（maxCount → 引擎提前停）+ 明示截断行，不做 omp 的按文件窗口
 *     与 round-robin 交错——那是为它的 per-file cap 服务的，这里的预算就是总条数。
 *   - pattern 含 `\n`/换行时自动开 multiline（omp 同款推断）。
 *
 * 注意：native grep/glob 从不进入名为 `node_modules` 的目录（gitignore:false 也不进），
 * 工具描述如实告知模型。
 *
 * I/O 分工：搜索经 `shellFilesystemFor` 桥走 env（本地 env 零开销直通）；行宽按
 * READ_MAX_COLUMNS 截断，输出经 durable outputLimits（head 保留）再兜底。
 *
 * details 契约：`{ totalMatches, filesWithMatches, filesSearched, truncated }`。
 */

import { isAbsolute, join } from "node:path";
import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { GrepMatch, GrepOutputMode, GrepResult } from "@oh-my-pi/pi-natives";
import { requireNatives, type Natives } from "../natives";
import { shellFilesystemFor } from "./fs-bridge";
import { GREP_MODE } from "./natives-enums";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, READ_MAX_COLUMNS, requireEnv } from "./state";

const DEFAULT_MAX_RESULTS = 200;
const HARD_MAX_RESULTS = 2000;
const GREP_TIMEOUT_MS = 30_000;

const MODES = new Set(["content", "files", "count"]);

const grepSchema = obj(
  {
    pattern: str({
      description:
        "Regular expression to search for (Rust regex syntax; PCRE2 features like lookaround are NOT supported — the engine falls back "
        + "to literal text search when the pattern is not a valid regex).",
    }),
    path: opt(str({ description: "File or directory to search, relative to the workspace or absolute (default: the workspace root)." })),
    glob: opt(str({
      description: 'Glob filter for files to search, e.g. "*.ts". A bare pattern like "*.ts" matches at any depth; "dir/*.ts" only dir\'s direct children.',
    })),
    type: opt(str({ description: 'File type filter by extension, without the dot — e.g. "ts" for TypeScript.' })),
    ignore_case: opt(bool({ description: "Case-insensitive matching (default: case-sensitive)." })),
    context: opt(num({ description: "Lines of context shown before and after each match." })),
    mode: opt(str({
      description: 'Output mode: "content" (default) shows matching lines, "files" lists files with matches, "count" shows per-file match counts.',
    })),
    max_results: opt(num({ description: `Stop after this many matches (default ${DEFAULT_MAX_RESULTS}, max ${HARD_MAX_RESULTS}).` })),
    hidden: opt(bool({ description: "Include hidden files and directories (default: true)." })),
    gitignore: opt(bool({ description: "Respect .gitignore files (default: true)." })),
  },
  { open: true },
);

type GrepArgs = {
  pattern: string;
  path?: string;
  glob?: string;
  type?: string;
  ignore_case?: boolean;
  context?: number;
  mode?: string;
  max_results?: number;
  hidden?: boolean;
  gitignore?: boolean;
};

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type GrepToolDetails = {
  totalMatches: number;
  filesWithMatches: number;
  filesSearched: number;
  truncated: boolean;
};

/** mode 参数 → 引擎枚举；非法值在 execute 里如实报错而不是静默回落。 */
function toOutputMode(mode: string | undefined): GrepOutputMode {
  switch (mode) {
    case undefined:
    case "content":
      return GREP_MODE.content;
    case "files":
      return GREP_MODE.files;
    case "count":
      return GREP_MODE.count;
    default:
      throw new Error(`grep has no mode "${mode}"; use "content", "files", or "count".`);
  }
}

/**
 * 展示路径：native 的匹配路径相对**搜索根**（`path: "src"` 下命中是 `main.ts`），
 * 这里按调用方的 path 拼回模型视角（`src/main.ts`）；绝对根拼成绝对展示，已是
 * 绝对的原样保留。单文件根时 native 回报文件名本身，展示调用方的根路径拼写。
 * grep / ast_grep / ast_edit 共用。
 */
export function displaySearchPath(root: string, path: string, rootIsFile = false): string {
  if (rootIsFile) return root;
  if (root === "." || isAbsolute(path)) return path;
  if (isAbsolute(root)) return join(root, path);
  return `${root.replace(/\/+$/, "")}/${path}`;
}

const MAX_RESULTS_LINE = "… truncated at max_results; narrow with path/glob or raise max_results";

/** 一条 content 匹配 → `path:line:text`；上下文行用 `-` 分隔（ripgrep 约定）。 */
function formatContentLine(path: string, lineNumber: number, text: string, isMatch: boolean): string {
  return isMatch ? `${path}:${lineNumber}:${text}` : `${path}-${lineNumber}- ${text}`;
}

/** 汇总首行：files 模式 N 即文件数，按「N files with matches」读；其余按匹配数读。 */
function summaryLine(result: GrepResult, mode: GrepOutputMode, fileCount: number): string {
  const searched = `(searched ${result.filesSearched} files)`;
  if (mode === GREP_MODE.files) {
    return `${result.totalMatches} file${result.totalMatches === 1 ? "" : "s"} with matches ${searched}`;
  }
  return `${result.totalMatches} match${result.totalMatches === 1 ? "" : "es"} in ${fileCount} file${fileCount === 1 ? "" : "s"} ${searched}`;
}

/** 引擎结果 → 模型文本（首行汇总 + 逐条）；`matches` 已按展示根拼接。 */
function renderGrep(matches: readonly GrepMatch[], result: GrepResult, mode: GrepOutputMode, truncated: boolean): string {
  if (result.totalMatches === 0 && matches.length === 0) {
    return truncated ? `No matches\n${MAX_RESULTS_LINE}` : "No matches";
  }
  const fileCount = new Set(matches.map((match) => match.path)).size;
  const lines: string[] = [summaryLine(result, mode, fileCount)];
  if (mode === GREP_MODE.content) {
    for (const match of matches) lines.push(...renderContentMatch(match));
  } else if (mode === GREP_MODE.files) {
    for (const match of matches) lines.push(match.path);
  } else {
    for (const match of matches) lines.push(`${match.path}:${match.matchCount ?? 0}`);
  }
  if (truncated) lines.push(MAX_RESULTS_LINE);
  return lines.join("\n");
}

/** content 模式的一条匹配（含前后上下文行）。 */
function renderContentMatch(match: GrepMatch): string[] {
  const lines: string[] = [];
  for (const context of match.contextBefore ?? []) lines.push(formatContentLine(match.path, context.lineNumber, context.line, false));
  for (const row of match.line.split("\n")) lines.push(formatContentLine(match.path, match.lineNumber, row, true));
  for (const context of match.contextAfter ?? []) lines.push(formatContentLine(match.path, context.lineNumber, context.line, false));
  return lines;
}

export interface GrepToolOptions {
  readonly natives?: Natives;
}

export function createGrepTool(options: GrepToolOptions = {}): ToolRegistration<typeof grepSchema, GrepToolDetails> {
  return defineTool({
    name: "grep",
    description:
      "Search file contents by regex or literal text across a file or directory tree. " +
      "Rust regex syntax; PCRE2 features like lookaround are NOT supported — an invalid regex falls back to literal text search and says so. " +
      "Use grep for text (identifiers, strings, logs) and ast_grep when syntax shape matters (a call with N arguments, a declaration form). " +
      "Respects .gitignore by default and never descends into node_modules. " +
      'Results are capped by max_results; a truncated result says so — narrow with path/glob or raise max_results instead of guessing at the rest.',
    parameters: grepSchema,
    outputLimits: { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "head" },
    structuredOutputSchema: obj(
      {
        matches: arr(
          obj({ path: str(), lineNumber: opt(num()), line: opt(str()), count: opt(num()) }, { open: true }),
        ),
        totalMatches: num(),
        filesWithMatches: num(),
        truncated: bool(),
      },
      { open: true },
    ),
    async execute(args, api, context) {
      const env = requireEnv(api);
      const natives: Natives = options.natives ?? (await requireNatives());
      const validated = args as GrepArgs;
      if (typeof validated.pattern !== "string" || validated.pattern.trim() === "") {
        throw new Error("Grep tool input is invalid: pattern is required and must not be empty.");
      }
      if (validated.mode !== undefined && !MODES.has(validated.mode)) {
        throw new Error(`grep has no mode "${validated.mode}"; use "content", "files", or "count".`);
      }
      const maxResults = Math.min(Math.max(1, Math.floor(validated.max_results ?? DEFAULT_MAX_RESULTS)), HARD_MAX_RESULTS);
      const root = validated.path ?? ".";
      const absolute = await env.absolutePath(root, context);
      if (!absolute.ok) throw new Error(`Could not search ${root}: ${absolute.error.message} (${absolute.error.code}).`);
      const rootInfo = await env.fileInfo(absolute.value, context);
      const rootIsFile = rootInfo.ok && rootInfo.value.kind === "file";
      const filesystem = shellFilesystemFor(env, { context });
      const patternHasNewline = validated.pattern.includes("\n") || validated.pattern.includes("\\n");
      context.abortSignal?.throwIfAborted();
      const result = await natives.grep({
        pattern: validated.pattern,
        path: absolute.value,
        ...(validated.glob === undefined ? {} : { glob: validated.glob }),
        ...(validated.type === undefined ? {} : { type: validated.type }),
        ...(validated.ignore_case === undefined ? {} : { ignoreCase: validated.ignore_case }),
        ...(validated.context === undefined ? {} : { context: Math.max(0, Math.floor(validated.context)) }),
        multiline: patternHasNewline,
        ...(validated.hidden === undefined ? {} : { hidden: validated.hidden }),
        ...(validated.gitignore === undefined ? {} : { gitignore: validated.gitignore }),
        maxCount: maxResults,
        maxColumns: READ_MAX_COLUMNS,
        mode: toOutputMode(validated.mode),
        signal: context.abortSignal,
        timeoutMs: GREP_TIMEOUT_MS,
        filesystem,
      });
      // 引擎的 limitReached 也覆盖 per-file cap；这里 maxCount 就是总量，取并集即可。
      const truncated = result.limitReached === true || (result.totalMatches > 0 && result.matches.length >= maxResults);
      if (truncated) api.diagnostic({ severity: "info", message: "Results were truncated at max_results.", code: "truncated" });
      if (result.literalFallback !== undefined) {
        api.diagnostic({ severity: "warn", message: `Invalid regex; searched as literal text: ${result.literalFallback}`, code: "literal_fallback" });
      }
      if (result.binaryMatches !== undefined && result.binaryMatches.length > 0) {
        const binaries = result.binaryMatches.map((binary) => displaySearchPath(root, binary, rootIsFile));
        api.diagnostic({
          severity: "info",
          message: `Binary files also match (name one as path to search it as text): ${binaries.join(", ")}`,
          code: "binary_matches",
        });
      }
      if (result.skippedOversized !== undefined && result.skippedOversized > 0) {
        api.diagnostic({
          severity: "info",
          message: `Skipped ${result.skippedOversized} oversized file(s); target them directly with read.`,
          code: "skipped_oversized",
        });
      }
      const mode = toOutputMode(validated.mode);
      const matches = result.matches.map((match) => ({ ...match, path: displaySearchPath(root, match.path, rootIsFile) }));
      const structuredMatches = matches.map((match): Record<string, string | number> => {
        if (mode === GREP_MODE.count) return { path: match.path, count: match.matchCount ?? 0 };
        if (mode === GREP_MODE.files) return { path: match.path };
        return { path: match.path, lineNumber: match.lineNumber, line: match.line };
      });
      const details: GrepToolDetails = {
        totalMatches: result.totalMatches,
        filesWithMatches: result.filesWithMatches,
        filesSearched: result.filesSearched,
        truncated,
      };
      return {
        output: [{ type: "text" as const, text: renderGrep(matches, result, mode, truncated) }],
        structuredOutput: {
          matches: structuredMatches,
          totalMatches: result.totalMatches,
          filesWithMatches: result.filesWithMatches,
          truncated,
        },
        details,
      };
    },
  });
}
