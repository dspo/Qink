/**
 * `glob` 工具——oh-my-pi `glob`（MIT）的语义移植（见 src/tools/README.md 的出处说明），
 * 引擎是 pi-natives 的 `glob`：按 glob 模式列文件/目录，按 mtime 新者在前排序。
 *
 * 参数面（与 omp 的 `path` 多合一不同，这里 pattern 独立成参）：
 *   { pattern, path?, type? }——pattern 支持 `;` 分隔多条、`{a,b}` 交替；`!` 前缀的
 *   条目是排除（进 exclude，引擎在目录层剪枝，比后过滤快）；多条正向 pattern 逐条调
 *   引擎后合并去重、重排 mtime。
 *
 * 与 omp 的差异（有意裁剪）：omp 的 hidden/gitignore 缺省 true、内置 limit≤200、
 * 空格分词恢复、内部 URL、分页都不进模型面；这里 hidden 缺省 false、gitignore true、
 * 上限 500 条（请求 501 条探测截断，GlobResult 没有 limitReached）。
 *
 * 注意：native grep/glob 从不进入名为 `node_modules` 的目录（gitignore:false 也不进），
 * 工具描述如实告知模型。目录条目以 `/` 结尾展示。
 *
 * I/O 分工：遍历经 `shellFilesystemFor` 桥走 env。
 *
 * details 契约：`{ count, truncated }`。
 */

import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { FileType, GlobMatch } from "@oh-my-pi/pi-natives";
import { requireNatives, type Natives } from "../natives";
import { shellFilesystemFor } from "./fs-bridge";
import { FILE_TYPE } from "./natives-enums";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, requireEnv } from "./state";

const GLOB_LIMIT = 500;
const GLOB_TIMEOUT_MS = 10_000;

const ENTRY_TYPES = new Set(["file", "dir"]);

const globSchema = obj(
  {
    pattern: str({
      description:
        'Glob pattern(s), separated by ";" — e.g. "**/*.ts" or "src/*.ts;docs/*.md". "{a,b}" alternates; '
        + 'an entry starting with "!" excludes ("src/**/*.ts;!**/*.test.ts").',
    }),
    path: opt(str({ description: "Directory to search, relative to the workspace or absolute (default: the workspace root)." })),
    type: opt(str({ description: 'Restrict to entry kind: "file" (default) or "dir".' })),
    hidden: opt(bool({ description: "Include hidden files and directories (default: false)." })),
    gitignore: opt(bool({ description: "Respect .gitignore files (default: true); ignored dotfiles need gitignore: false." })),
  },
  { open: true },
);

type GlobArgs = {
  pattern: string;
  path?: string;
  type?: string;
  hidden?: boolean;
  gitignore?: boolean;
};

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type GlobToolDetails = {
  count: number;
  truncated: boolean;
};

/** `!` 前缀条目 → exclude（引擎在目录层剪枝），其余为正向 pattern。 */
export function splitGlobPattern(pattern: string): { positive: string[]; exclude: string[] } {
  const positive: string[] = [];
  const exclude: string[] = [];
  for (const entry of pattern.split(";")) {
    const trimmed = entry.trim();
    if (trimmed === "") continue;
    if (trimmed.startsWith("!")) {
      const without = trimmed.slice(1).trim();
      if (without !== "") exclude.push(without);
    } else {
      positive.push(trimmed);
    }
  }
  return { positive: positive.length > 0 ? positive : ["."], exclude };
}

/** 参数里的 kind → 引擎枚举；非法值如实报错。 */
function toFileType(type: string | undefined): FileType | undefined {
  switch (type) {
    case undefined:
    case "file":
      return FILE_TYPE.file;
    case "dir":
      return FILE_TYPE.dir;
    default:
      throw new Error(`glob has no type "${type}"; use "file" or "dir".`);
  }
}

/** 展示路径：目录以 `/` 结尾；搜索根不在 "." 时前缀到条目上。 */
function displayPath(match: GlobMatch, root: string): string {
  const kind = match.fileType === FILE_TYPE.dir ? "/" : "";
  const path = `${match.path}${kind}`;
  if (root === "." || path.startsWith("/")) return path;
  return `${root.replace(/\/+$/, "")}/${path}`;
}

export interface GlobToolOptions {
  readonly natives?: Natives;
}

export function createGlobTool(options: GlobToolOptions = {}): ToolRegistration<typeof globSchema, GlobToolDetails> {
  return defineTool({
    name: "glob",
    description:
      "Find files and directories by glob pattern, newest first. " +
      'Patterns are ";"-separated; "{a,b}" alternates; an entry starting with "!" excludes ("src/**/*.ts;!**/*.test.ts"). ' +
      'Pass type: "dir" to list directories (they end with "/"). ' +
      "Respects .gitignore by default and never lists node_modules — dependencies are not project source. " +
      "Results are capped at 500 entries; a truncated result says so — narrow the pattern instead of paging.",
    parameters: globSchema,
    outputLimits: { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "head" },
    structuredOutputSchema: obj(
      {
        matches: arr(obj({ path: str(), type: opt(str()), size: opt(num()), mtimeMs: opt(num()) }, { open: true })),
        truncated: bool(),
      },
      { open: true },
    ),
    async execute(args, api, context) {
      const env = requireEnv(api);
      const natives: Natives = options.natives ?? (await requireNatives());
      const validated = args as GlobArgs;
      if (typeof validated.pattern !== "string" || validated.pattern.trim() === "") {
        throw new Error("Glob tool input is invalid: pattern is required and must not be empty.");
      }
      const fileType = toFileType(validated.type);
      const root = validated.path ?? ".";
      const absolute = await env.absolutePath(root, context);
      if (!absolute.ok) throw new Error(`Could not search ${root}: ${absolute.error.message} (${absolute.error.code}).`);
      const filesystem = shellFilesystemFor(env, { context });
      const { positive, exclude } = splitGlobPattern(validated.pattern);
      context.abortSignal?.throwIfAborted();
      // GlobResult 没有 limitReached：请求 LIMIT+1 条探测截断，展示截到 LIMIT。
      const byPath = new Map<string, GlobMatch>();
      for (const pattern of positive) {
        const result = await natives.glob({
          pattern,
          path: absolute.value,
          fileType,
          hidden: validated.hidden ?? false,
          gitignore: validated.gitignore ?? true,
          sortByMtime: true,
          maxResults: GLOB_LIMIT + 1,
          ...(exclude.length > 0 ? { exclude } : {}),
          signal: context.abortSignal,
          timeoutMs: GLOB_TIMEOUT_MS,
          filesystem,
        });
        for (const match of result.matches) {
          if (!byPath.has(match.path)) byPath.set(match.path, match);
        }
      }
      const merged = [...byPath.values()].sort((a, b) => (b.mtime ?? 0) - (a.mtime ?? 0));
      const truncated = merged.length > GLOB_LIMIT;
      const shown = truncated ? merged.slice(0, GLOB_LIMIT) : merged;
      const displayRoot = root === "." ? "." : root.replace(/\/+$/, "");
      const lines = shown.map((match) => displayPath(match, displayRoot));
      lines.push(truncated ? "… truncated" : `${shown.length} match${shown.length === 1 ? "" : "es"}`);
      if (truncated) {
        api.diagnostic({ severity: "info", message: `Results were truncated at ${GLOB_LIMIT} entries; narrow the pattern.`, code: "truncated" });
      }
      const details: GlobToolDetails = { count: shown.length, truncated };
      return {
        output: [{ type: "text" as const, text: lines.join("\n") }],
        structuredOutput: {
          matches: shown.map((match) => ({
            path: displayPath(match, displayRoot),
            ...(match.fileType === FILE_TYPE.dir ? { type: "dir" as const } : { type: "file" as const }),
            ...(match.size === undefined ? {} : { size: match.size }),
            ...(match.mtime === undefined ? {} : { mtimeMs: match.mtime }),
          })),
          truncated,
        },
        details,
      };
    },
  });
}
