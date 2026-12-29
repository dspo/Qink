/**
 * `ast_grep` 工具——oh-my-pi `ast-grep`（MIT）的语义移植（见 src/tools/README.md 的出处
 * 说明），引擎是 pi-natives 的 `astGrep`（ast-grep/tree-sitter）：按语法形状搜索，
 * 元变量捕获随匹配返回。文本搜索用 `grep`，语法形状用本工具——分工与 omp 一致。
 *
 * 模型面纪律（自 omp 的 ast-grep.md 压缩，全量纪律在 description 里）：
 *   - `pattern` 是**单个** AST 模式，必须能独立解析为一个语法节点；不相干的模式分开调用。
 *   - `$NAME` 捕获一个节点，`$_` 不绑定，`$$$NAME` 零或多个；同名元变量两处出现必须
 *     匹配相同代码；名字全大写、占整个节点（`prefix$VAR` 不合法）。
 *   - lang 缺省按扩展名推断；歧义（如 `.h`）显式给 lang。
 *
 * 失败语义（omp：parse issues = 查询失败，不是「没有匹配」）：引擎报 parseErrors 且
 * 零匹配时，结果置 isError 并要求修 pattern 或收窄 path——绝不把解析失败读成缺席。
 * 缺语法（missingGrammars）的语言被跳过：warn 并说明语法按需下载（wasmGrammarFor）。
 *
 * 截断：向引擎请求 limit+1 条探测截断（展示截到 limit）；引擎 limitReached 一并计入。
 *
 * I/O 分工：扫描经 `shellFilesystemFor` 桥走 env；60 s 墙钟预算防失控扫描。
 *
 * details 契约：`{ totalMatches, filesWithMatches, filesSearched, truncated }`（与
 * structuredOutput 同形，不含 matches 全文）。
 */

import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { AstFindMatch, AstFindResult, AstMatchStrictness } from "@oh-my-pi/pi-natives";
import { requireNatives, type Natives } from "../natives";
import { displaySearchPath } from "./grep";
import { shellFilesystemFor } from "./fs-bridge";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, requireEnv } from "./state";

const DEFAULT_AST_LIMIT = 100;
const AST_TIMEOUT_MS = 60_000;
/** 解析失败 + 零匹配 → isError 的提示（omp 纪律：不许把解析失败读成缺席）。 */
const PARSE_ERROR_HINT =
  "The pattern (or some scanned files) failed to parse — this is a query failure, not proof of absence. "
  + "Fix the pattern (it must parse as a single AST node) or tighten path before concluding there are no matches.";

const STRICTNESS = new Set(["cst", "smart", "ast", "relaxed", "signature", "template"]);

const astGrepSchema = obj(
  {
    pattern: str({
      description:
        'ONE ast-grep pattern (it must parse as a single AST node). "$NAME" captures one node, "$_" matches without binding, '
        + '"$$$NAME" matches zero or more nodes — use "$$$NAME", never "$$NAME". Names are UPPERCASE and take the whole node: '
        + '"prefix$VAR" is invalid. The same metavariable twice must match identical code ("$A == $A" matches "x == x", not "x == y").',
    }),
    path: opt(str({
      description: "File or directory to search, relative to the workspace or absolute (default: the workspace root). Narrow it — avoid repo-root scans.",
    })),
    lang: opt(str({
      description: 'Language override, e.g. "cpp" for ambiguous ".h" files (".cu"/".cuh" infer as C++); otherwise inferred from the file extension.',
    })),
    strictness: opt(str({ description: 'Pattern strictness: "cst", "smart" (default), "ast", "relaxed", "signature", or "template".' })),
    limit: opt(num({ description: `Stop after this many matches (default ${DEFAULT_AST_LIMIT}).` })),
  },
  { open: true },
);

type AstGrepArgs = {
  pattern: string;
  path?: string;
  lang?: string;
  strictness?: string;
  limit?: number;
};

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type AstGrepToolDetails = {
  totalMatches: number;
  filesWithMatches: number;
  filesSearched: number;
  truncated: boolean;
};

/** strictness 参数 → 引擎枚举；非法值如实报错。 */
function toStrictness(strictness: string | undefined): AstMatchStrictness | undefined {
  if (strictness === undefined) return undefined;
  if (!STRICTNESS.has(strictness)) {
    throw new Error(`ast_grep has no strictness "${strictness}"; use "cst", "smart", "ast", "relaxed", "signature", or "template".`);
  }
  return strictness as AstMatchStrictness;
}

/** 汇总行：`N matches in M files (searched K files)`。 */
function summaryLine(result: AstFindResult, fileCount: number): string {
  const matches = `${result.totalMatches} match${result.totalMatches === 1 ? "" : "es"}`;
  const files = `${fileCount} file${fileCount === 1 ? "" : "s"}`;
  return `${matches} in ${files} (searched ${result.filesSearched} files)`;
}

/** 一条匹配 → `path:line:col: text`，带元变量时追加 `  [M=info, ARGS=[one]]`。 */
export function formatAstMatch(match: AstFindMatch): string {
  const meta = match.metaVariables;
  if (meta === undefined) return `${match.path}:${match.startLine}:${match.startColumn}: ${match.text}`;
  const bindings = Object.keys(meta)
    .sort()
    .map((name) => `${name}=${meta[name]}`)
    .join(", ");
  return `${match.path}:${match.startLine}:${match.startColumn}: ${match.text}  [${bindings}]`;
}

export interface AstGrepToolOptions {
  readonly natives?: Natives;
}

export function createAstGrepTool(options: AstGrepToolOptions = {}): ToolRegistration<typeof astGrepSchema, AstGrepToolDetails> {
  return defineTool({
    name: "ast_grep",
    description:
      "Structural code search via ast-grep. Use when syntax shape matters more than text: calls with N arguments, declarations, "
      + "language constructs. For literals and regex, use grep instead.\n"
      + "Instructions:\n"
      + "- `pattern` is ONE ast-grep pattern and must parse as a single AST node; separate calls for unrelated patterns. "
      + "Non-standalone snippets must be wrapped, e.g. `class $_ { $$$BODY }`.\n"
      + '- "$NAME" captures one node; "$_" matches without binding; "$$$NAME" matches zero or more nodes — use "$$$NAME", never "$$NAME". '
      + 'Names are UPPERCASE and take the whole node ("prefix$VAR" fails). The same metavariable twice must match identical code '
      + '("$A == $A" matches "x == x", not "x == y").\n'
      + "- Narrow `path` per call — avoid repo-root scans. Set `lang` when extension inference is ambiguous "
      + '("cpp" for ".h"); ".cu"/".cuh" infer as C++.\n'
      + '- C++ expression-statement calls need the trailing ";": `ns::doThing($ARG);`. '
      + "TypeScript patterns tolerate annotations: `async function $NAME($$$ARGS): $_ { $$$BODY }`.\n"
      + "- Declaration forms are distinct — `function foo`, method `foo()`, `const foo = () => {}`; search the right form before "
      + "concluding absence. Loosest existence check: an identifier pattern with a narrow path.\n"
      + "Critical:\n"
      + "- Parse issues mean a query failure, NOT absence: when the result reports parse errors with zero matches, fix the pattern "
      + "or tighten path — do not conclude there are no matches.\n"
      + "- Languages whose grammar is not installed yet are skipped and named; grammars download on demand.\n"
      + "- node_modules is never searched.",
    parameters: astGrepSchema,
    outputLimits: { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "head" },
    structuredOutputSchema: obj(
      {
        matches: arr(
          obj({ path: str(), line: num(), column: num(), text: str(), meta: opt(obj({}, { open: true })) }, { open: true }),
        ),
        totalMatches: num(),
        truncated: bool(),
      },
      { open: true },
    ),
    async execute(args, api, context) {
      const env = requireEnv(api);
      const natives: Natives = options.natives ?? (await requireNatives());
      const validated = args as AstGrepArgs;
      if (typeof validated.pattern !== "string" || validated.pattern.trim() === "") {
        throw new Error("ast_grep tool input is invalid: pattern is required and must not be empty.");
      }
      const limit = Math.max(1, Math.floor(validated.limit ?? DEFAULT_AST_LIMIT));
      const root = validated.path ?? ".";
      const absolute = await env.absolutePath(root, context);
      if (!absolute.ok) throw new Error(`Could not search ${root}: ${absolute.error.message} (${absolute.error.code}).`);
      const rootInfo = await env.fileInfo(absolute.value, context);
      const rootIsFile = rootInfo.ok && rootInfo.value.kind === "file";
      const filesystem = shellFilesystemFor(env, { context });
      context.abortSignal?.throwIfAborted();
      const result: AstFindResult = await natives.astGrep({
        patterns: [validated.pattern],
        path: absolute.value,
        ...(validated.lang === undefined ? {} : { lang: validated.lang }),
        strictness: toStrictness(validated.strictness),
        limit: limit + 1,
        includeMeta: true,
        signal: context.abortSignal,
        timeoutMs: AST_TIMEOUT_MS,
        filesystem,
      });
      const truncated = result.limitReached || result.matches.length > limit;
      const matches = result.matches.map((match) => ({ ...match, path: displaySearchPath(root, match.path, rootIsFile) }));
      const shown = truncated ? matches.slice(0, limit) : matches;
      for (const error of result.parseErrors ?? []) {
        api.diagnostic({ severity: "error", message: error, code: "parse_error" });
      }
      if (result.missingGrammars !== undefined && result.missingGrammars.length > 0) {
        api.diagnostic({
          severity: "warn",
          message:
            `Files in these languages were skipped because their grammar is not installed `
            + `(grammars download on demand, see wasmGrammarFor): ${result.missingGrammars.join(", ")}`,
          code: "missing_grammars",
        });
      }
      const emptyWithParseErrors = shown.length === 0 && (result.parseErrors?.length ?? 0) > 0;
      const fileCount = new Set(shown.map((match) => match.path)).size;
      const lines = shown.map(formatAstMatch);
      lines.push(
        emptyWithParseErrors
          ? PARSE_ERROR_HINT
          : shown.length === 0
            ? "No matches"
            : `${summaryLine(result, fileCount)}${truncated ? " … truncated" : ""}`,
      );
      const details: AstGrepToolDetails = {
        totalMatches: result.totalMatches,
        filesWithMatches: result.filesWithMatches,
        filesSearched: result.filesSearched,
        truncated,
      };
      return {
        output: [{ type: "text" as const, text: lines.join("\n") }],
        structuredOutput: {
          matches: shown.map((match) => ({
            path: match.path,
            line: match.startLine,
            column: match.startColumn,
            text: match.text,
            ...(match.metaVariables === undefined ? {} : { meta: match.metaVariables }),
          })),
          totalMatches: result.totalMatches,
          truncated,
        },
        isError: emptyWithParseErrors || undefined,
        details,
      };
    },
  });
}
