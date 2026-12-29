/**
 * `ast_edit` 工具——oh-my-pi `ast-edit`（MIT）的语义移植（见 src/tools/README.md 的出处
 * 说明），引擎是 pi-natives 的 `astEdit`（ast-grep rewrite）：结构性改写（codemod），
 * 元变量从 pattern 一比一代入 out。一次性文本修改请用 `edit`——那是它的工作。
 *
 * 模型面纪律（自 omp 的 ast-edit.md 压缩，全量纪律在 description 里）：
 *   - pattern 匹配 AST 结构而非文本，必须能独立解析为单个语法节点；`$NAME`/`$_`/
 *     `$$$NAME` 同 ast_grep；同名元变量两处必须匹配相同代码。
 *   - 一比一代入——不拆分、不合并捕获；`out` 为空串即删除（如删 console.log）。
 *   - 解析问题意味着改写畸形，而不是干净的 no-op；TS 模式容忍注解。
 *
 * 审批策略（Phase-1）：没有 omp 的 staged/approval 流——改写直接生效，但封顶：
 * 先 dryRun 探底，`filesTouched` 超过 `max_files`（默认 32）就拒绝应用并列出规模，
 * 要求收窄 path；`dry_run` 参数返回纯预览。多文件的 staged-then-write 原子性由引擎的
 * dryRun→apply 两段承担（先探后写）。
 *
 * 单文件改写附统一 diff（details.diffText，宿主 DiffBlock 渲染入口）：apply 前后各读
 * 一次文件；dry_run 则在内存里把 changes 按 byteStart 降序应用到原文（字节级 Buffer
 * 拼接，偏移是 UTF-8 字节）。文件写入经 filesystem 桥走 env；单文件走同文件 mutation
 * 队列（与 edit/write 串行）。
 */

import { arr, bool, num, obj, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { AstReplaceChange, AstReplaceResult, AstMatchStrictness } from "@oh-my-pi/pi-natives";
import { requireNatives, type Natives } from "../natives";
import { renderUnifiedDiff } from "./edit";
import { displaySearchPath } from "./grep";
import { shellFilesystemFor } from "./fs-bridge";
import { withFileMutationQueue } from "./mutation-queue";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, requireEnv } from "./state";

const DEFAULT_MAX_FILES = 32;
const AST_EDIT_TIMEOUT_MS = 60_000;
/** 输出文本与 structuredOutput 里 changes 的展示上限（总量仍如实汇总）。 */
const MAX_SHOWN_CHANGES = 200;

const astEditSchema = obj(
  {
    pattern: str({
      description:
        'ONE ast-grep pattern (it must parse as a single AST node). "$NAME" captures one node, "$_" matches without binding, '
        + '"$$$NAME" matches zero or more nodes — use "$$$NAME", never "$$NAME". Names are UPPERCASE and take the whole node. '
        + "The same metavariable twice must match identical code.",
    }),
    out: str({
      description:
        "Replacement template; metavariables from pattern substitute into it 1:1 (no splitting or merging captures). An empty string deletes the match.",
    }),
    path: str({
      description:
        "File or directory to rewrite, relative to the workspace or absolute. Directories are fine: mixed-language paths are each "
        + "rewritten in their own language, and the pattern only rewrites files it parses in.",
    }),
    lang: opt(str({ description: 'Language override, e.g. "cpp" for ambiguous ".h" files; otherwise inferred from the file extension per file.' })),
    strictness: opt(str({ description: 'Pattern strictness: "cst", "smart" (default), "ast", "relaxed", "signature", or "template".' })),
    dry_run: opt(bool({ description: "Preview the changes without writing (default: false — the rewrite applies directly)." })),
    max_files: opt(num({ description: `Refuse to touch more than this many files (default ${DEFAULT_MAX_FILES}); narrow path instead.` })),
  },
  { open: true },
);

type AstEditArgs = {
  pattern: string;
  out: string;
  path: string;
  lang?: string;
  strictness?: string;
  dry_run?: boolean;
  max_files?: number;
};

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type AstEditToolDetails = {
  totalReplacements: number;
  filesTouched: number;
  applied: boolean;
  /** 单文件改写的统一 diff（宿主 DiffBlock 渲染入口）；多文件或缺省时无此字段。 */
  diffText?: string;
};

const STRICTNESS = new Set(["cst", "smart", "ast", "relaxed", "signature", "template"]);

/** execute 的结果形状（durable ToolExecutionResult 的本工具实例）。 */
type AstEditRunResult = {
  output: Array<{ type: "text"; text: string }>;
  structuredOutput: {
    changes: Array<{ path: string; line: number; column: number; before: string; after: string }>;
    totalReplacements: number;
    filesTouched: number;
    applied: boolean;
  };
  details: AstEditToolDetails;
};

/** strictness 参数 → 引擎枚举；非法值如实报错。 */
function toStrictness(strictness: string | undefined): AstMatchStrictness | undefined {
  if (strictness === undefined) return undefined;
  if (!STRICTNESS.has(strictness)) {
    throw new Error(`ast_edit has no strictness "${strictness}"; use "cst", "smart", "ast", "relaxed", "signature", or "template".`);
  }
  return strictness as AstMatchStrictness;
}

/** 把 changes 按 byteStart 降序应用到原文（字节级拼接；偏移与 deletedLength 都是 UTF-8 字节）。 */
export function applyChangesToText(before: string, changes: readonly AstReplaceChange[]): string {
  let buf = Buffer.from(before, "utf8");
  const sorted = [...changes].sort((a, b) => b.byteStart - a.byteStart);
  for (const change of sorted) {
    const start = change.byteStart;
    const end = start + change.deletedLength;
    buf = Buffer.concat([buf.subarray(0, start), Buffer.from(change.after, "utf8"), buf.subarray(Math.min(end, buf.length))]);
  }
  return buf.toString("utf8");
}

/** 引擎结果 → 模型文本：逐条 `path:line:col: before ⇒ after`（截 200 条）+ 汇总行。 */
function renderAstEdit(result: AstReplaceResult, shown: readonly AstReplaceChange[]): string {
  const lines = shown.map((change) => `${change.path}:${change.startLine}:${change.startColumn}: ${change.before} ⇒ ${change.after}`);
  if (shown.length < result.totalReplacements) lines.push(`… ${result.totalReplacements - shown.length} more change(s) not shown`);
  const replacements = `${result.totalReplacements} replacement${result.totalReplacements === 1 ? "" : "s"}`;
  const files = `${result.filesTouched} file${result.filesTouched === 1 ? "" : "s"}`;
  lines.push(`${replacements} in ${files} (${result.applied ? "applied" : "preview"})`);
  return lines.join("\n");
}

export interface AstEditToolOptions {
  readonly natives?: Natives;
}

export function createAstEditTool(options: AstEditToolOptions = {}): ToolRegistration<typeof astEditSchema, AstEditToolDetails> {
  return defineTool({
    name: "ast_edit",
    description:
      "Structural AST-aware rewrites via ast-grep. Use for codemods where text replace is unsafe (change every call's callee, rename a "
      + "destructured field across shapes). Mixed-language paths are fine: each file is parsed in its own language, and a pattern only "
      + "rewrites files it parses in.\n"
      + "Instructions:\n"
      + "- `pattern` matches AST structure, not text, and must parse as a single AST node. \"$NAME\" = one node; \"$_\" = unbound; "
      + "\"$$$NAME\" = zero or more — use \"$$$NAME\", never \"$$NAME\". Names are UPPERCASE and take the whole node (\"prefix$VAR\" fails). "
      + "The same metavariable twice must match identical code.\n"
      + "- `out` substitutes metavariables from `pattern` 1:1 — no splitting or merging captures. An empty `out` deletes the match "
      + "(e.g. pattern \"console.log($$$ARGS)\" with out \"\").\n"
      + "- TypeScript patterns tolerate annotations: `async function $NAME($$$ARGS): $_ { $$$BODY }`. "
      + "Non-standalone snippets must be wrapped, e.g. `class $_ { $$$BODY }`.\n"
      + "- Parse issues mean a malformed rewrite, NOT a clean no-op: check the parse diagnostics.\n"
      + "- For one-off text edits prefer `edit`; this tool is for structural rewrites across many shapes.\n"
      + `Safety: the rewrite refuses to touch more than max_files (default ${DEFAULT_MAX_FILES}) files — narrow path instead of raising `
      + "the cap blindly. Pass dry_run: true to preview.",
    parameters: astEditSchema,
    subject: ({ path }) => ({ path }),
    outputLimits: { maxBytes: DEFAULT_MAX_BYTES, maxLines: DEFAULT_MAX_LINES, retain: "head" },
    structuredOutputSchema: obj(
      {
        changes: arr(obj({ path: str(), line: num(), column: num(), before: str(), after: str() }, { open: true })),
        totalReplacements: num(),
        filesTouched: num(),
        applied: bool(),
      },
      { open: true },
    ),
    async execute(args, api, context) {
      const env = requireEnv(api);
      const natives: Natives = options.natives ?? (await requireNatives());
      const validated = args as AstEditArgs;
      if (typeof validated.pattern !== "string" || validated.pattern.trim() === "") {
        throw new Error("ast_edit tool input is invalid: pattern is required and must not be empty.");
      }
      if (typeof validated.out !== "string") throw new Error("ast_edit tool input is invalid: out (replacement template) is required.");
      if (typeof validated.path !== "string" || validated.path === "") throw new Error("ast_edit tool input is invalid: path is required.");
      const maxFiles = Math.max(1, Math.floor(validated.max_files ?? DEFAULT_MAX_FILES));
      const absolute = await env.absolutePath(validated.path, context);
      if (!absolute.ok) throw new Error(`Could not rewrite ${validated.path}: ${absolute.error.message} (${absolute.error.code}).`);
      const absolutePath = absolute.value;
      const filesystem = shellFilesystemFor(env, { context });
      const rewriteOptions = {
        rewrites: { [validated.pattern]: validated.out },
        path: absolutePath,
        ...(validated.lang === undefined ? {} : { lang: validated.lang }),
        strictness: toStrictness(validated.strictness),
        signal: context.abortSignal,
        timeoutMs: AST_EDIT_TIMEOUT_MS,
        filesystem,
      };
      context.abortSignal?.throwIfAborted();

      const info = await env.fileInfo(absolutePath, context);
      const singleFile = info.ok && info.value.kind === "file";
      /** 单文件文本读取（diff 前后帧用；读不到回落 undefined 让 diff 跳过）。 */
      const readText = async (): Promise<string | undefined> => {
        const read = await env.readTextFile(absolutePath, context);
        return read.ok ? read.value : undefined;
      };
      const run = async (): Promise<AstEditRunResult> => {
        // 先探后写：dryRun 摸清规模；触顶（引擎到 maxFiles 会截停并置 limitReached）
        // 即拒绝应用，绝不半途而废。
        const preview = await natives.astEdit({ ...rewriteOptions, dryRun: true, maxFiles });
        if (preview.filesTouched > maxFiles || (preview.limitReached && preview.filesTouched >= maxFiles)) {
          throw new Error(
            `Refusing to rewrite: the pattern touches at least ${preview.filesTouched} files (cap ${maxFiles}). `
            + `Narrow path, or pass a higher max_files deliberately after reviewing the scale (${preview.totalReplacements} replacement(s) so far).`,
          );
        }
        if (validated.dry_run === true) {
          const beforeText = singleFile ? await readText() : undefined;
          return await toToolResult(preview, beforeText, false);
        }
        context.abortSignal?.throwIfAborted();
        const beforeText = singleFile ? await readText() : undefined;
        const applied = await natives.astEdit({ ...rewriteOptions, dryRun: false, maxFiles });
        return await toToolResult(applied, beforeText, true);
      };
      if (singleFile) {
        return withFileMutationQueue(env, absolutePath, run, context);
      }
      return run();

      /** 组装 durable 结果；单文件时生成统一 diff（apply 读改后文件，dry_run 内存合成新文本）。 */
      async function toToolResult(result: AstReplaceResult, beforeText: string | undefined, wasApplied: boolean): Promise<AstEditRunResult> {
        const parseErrors = result.parseErrors ?? [];
        for (const error of parseErrors) {
          api.diagnostic({ severity: "error", message: error, code: "parse_error" });
        }
        if (result.applied && parseErrors.length > 0) {
          api.diagnostic({
            severity: "warn",
            message: `${parseErrors.length} file(s) failed to parse and were skipped; the rest were rewritten.`,
            code: "partial_parse_errors",
          });
        }
        if (result.missingGrammars !== undefined && result.missingGrammars.length > 0) {
          api.diagnostic({
            severity: "warn",
            message:
              "Files in these languages were skipped because their grammar is not installed "
              + `(grammars download on demand, see wasmGrammarFor): ${result.missingGrammars.join(", ")}`,
            code: "missing_grammars",
          });
        }
        const shown = result.changes
          .map((change) => ({ ...change, path: displaySearchPath(validated.path, change.path, singleFile) }))
          .slice(0, MAX_SHOWN_CHANGES);
        let diffText: string | undefined;
        if (singleFile && beforeText !== undefined && result.changes.length > 0) {
          const composed = applyChangesToText(beforeText, result.changes);
          const afterText = wasApplied ? ((await readText()) ?? composed) : composed;
          const patch = renderUnifiedDiff(validated.path, natives.structuredPatchHunks(beforeText, afterText, 4));
          if (patch !== "") diffText = patch;
        }
        const details: AstEditToolDetails = {
          totalReplacements: result.totalReplacements,
          filesTouched: result.filesTouched,
          applied: result.applied,
          ...(diffText === undefined ? {} : { diffText }),
        };
        return {
          output: [{ type: "text" as const, text: renderAstEdit(result, shown) }],
          structuredOutput: {
            changes: shown.map((change) => ({
              path: change.path,
              line: change.startLine,
              column: change.startColumn,
              before: change.before,
              after: change.after,
            })),
            totalReplacements: result.totalReplacements,
            filesTouched: result.filesTouched,
            applied: result.applied,
          },
          details,
        };
      }
    },
  });
}
