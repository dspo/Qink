/**
 * `edit` 工具——oh-my-pi `edit.mode: replace` 的移植（见 src/tools/README.md），引擎是
 * pi-natives 的 `EditSession`：精确匹配 → 空白/缩进容忍的模糊匹配（阈值
 * EDIT_FUZZY_THRESHOLD）→ 失败时给出最接近候选与相似度（模型可据此修正，而不是盲试）。
 *
 * 参数（与 Cursor / Claude Code 同形，模型最熟）：
 *   { path, old_string, new_string, replace_all? }             单处替换
 *   { path, edits: [{ old_string, new_string, replace_all? }] } 多处替换——每条都对着
 *                                                                **原文件**匹配、一次写入（原子）
 * 兼容 durable 旧参数形状（oldText/newText、edits[].oldText）——prepareArguments 翻译。
 *
 * 与 read/write 共享会话 EditStore（state.ts）：read 记录快照与「看过的行」（hashline
 * 行首的 tag 即快照 id）。replace 模式下引擎不以 seen-lines 拒绝编辑（那是 hashline
 * 锚定模式的纪律，`unseen_lines` 错误码属之），快照在这里的意义是让后续引入
 * `[file#TAG]` 锚定编辑时与本工具同源。
 *
 * I/O 分工：EditSession 自己从磁盘读目标文件做匹配（本机 env 专用；非本地 env 如实报错），
 * **写入经我们的 writer 回调走 `env.writeFile`**，并与 write 共用同文件串行队列
 * （mutation-queue.ts）。
 *
 * details 契约：`{ diff, patch, firstChangedLine?, diffText? }`——前三项与 durable
 * edit 同形；`diffText` 是统一 diff（宿主 ToolCard 的 DiffBlock 渲染入口，读的正是它）。
 */

import { arr, bool, obj, opt, str } from "@earendil-works/pi-schema";
import { defineTool, type ToolRegistration } from "@earendil-works/pi-durable";
import type { EditApplyOutcome, EditWriteRequest, EditWriteResponse, PatchHunk } from "@oh-my-pi/pi-natives";
import type { Context } from "@earendil-works/chord/context";
import { requireNatives, type Natives } from "../natives";
import { isLocalEnv } from "./fs-bridge";
import { withFileMutationQueue } from "./mutation-queue";
import { PianoToolState, requireEnv } from "./state";

const replaceEntrySchema = obj({
  old_string: str({ description: "Exact text to replace. Must match the file content; whitespace and indentation differences are tolerated, content differences are not." }),
  new_string: str({ description: "Replacement text." }),
  replace_all: opt(bool({ description: "Replace every occurrence (default: the match must be unique)." })),
});

const editSchema = obj(
  {
    path: str({ description: "Path to the file to edit (relative or absolute)" }),
    old_string: opt(str({ description: "Exact text to replace (single-edit form)." })),
    new_string: opt(str({ description: "Replacement text (single-edit form)." })),
    replace_all: opt(bool({ description: "Replace every occurrence of old_string (default: the match must be unique)." })),
    edits: opt(
      arr(replaceEntrySchema, {
        description: "Several replacements applied together against the original file (not incrementally). Prefer this over chained single edits in one file.",
      }),
    ),
  },
  { open: true },
);

type EditArgs = {
  path: string;
  old_string?: string;
  new_string?: string;
  replace_all?: boolean;
  edits?: Array<{ old_string: string; new_string: string; replace_all?: boolean }>;
};

/** 引擎吃到的参数 JSON：单处或批量二选一。 */
type EnginePayload = { path: string; old_string: string; new_string: string; replace_all?: boolean } | { path: string; edits: Array<{ old_string: string; new_string: string; replace_all?: boolean }> };

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/**
 * 参数修复（durable 同款容错 + 旧形状翻译）：`edits` 是 JSON 字符串或单个对象、顶层
 * oldText/newText、edits[].oldText/newText。纯函数，不改入参。
 */
export function prepareEditArguments(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const args: Record<string, unknown> = { ...input };
  // 旧键名 → 新键名
  const rename = (edit: Record<string, unknown>): Record<string, unknown> => {
    const { oldText, newText, ...rest } = edit;
    return {
      ...rest,
      ...(oldText !== undefined && rest.old_string === undefined ? { old_string: oldText } : {}),
      ...(newText !== undefined && rest.new_string === undefined ? { new_string: newText } : {}),
    };
  };
  if (typeof args.edits === "string") {
    try {
      const parsed: unknown = JSON.parse(args.edits);
      if (Array.isArray(parsed)) args.edits = parsed;
      else if (isRecord(parsed)) args.edits = [parsed];
    } catch {
      // 不是 JSON：留给 schema 校验报错
    }
  } else if (isRecord(args.edits)) {
    args.edits = [args.edits];
  }
  if (Array.isArray(args.edits)) args.edits = args.edits.map((edit) => (isRecord(edit) ? rename(edit) : edit));
  const { oldText, newText, ...rest } = rename(args);
  if (typeof rest.old_string !== "string" || typeof rest.new_string !== "string") return rest;
  // 顶层单处形式：并进 edits（已有的 edits 之后）
  const edits = Array.isArray(rest.edits) ? [...(rest.edits as unknown[])] : [];
  const single: Record<string, unknown> = { old_string: rest.old_string, new_string: rest.new_string };
  if (rest.replace_all === true) single.replace_all = true;
  const { old_string: _o, new_string: _n, replace_all: _r, ...without } = rest;
  return { ...without, edits: [...edits, single] };
}

/** 校验并归一为引擎 JSON：有 edits 用批量，否则单处。 */
export function toEnginePayload(args: EditArgs, absolutePath: string): EnginePayload {
  const edits = (args.edits ?? []).filter((edit) => typeof edit?.old_string === "string" && typeof edit?.new_string === "string");
  if (edits.length > 0) return { path: absolutePath, edits };
  if (typeof args.old_string === "string" && typeof args.new_string === "string") {
    return { path: absolutePath, old_string: args.old_string, new_string: args.new_string, ...(args.replace_all === undefined ? {} : { replace_all: args.replace_all }) };
  }
  throw new Error("Edit tool input is invalid. Give old_string/new_string, or edits[] with at least one { old_string, new_string }.");
}

/** 统一 diff 文本（宿主 DiffBlock 可解析：`---`/`+++` 文件头 + `@@ -l,c +l,c @@`）。 */
export function renderUnifiedDiff(path: string, hunks: readonly PatchHunk[]): string {
  if (hunks.length === 0) return "";
  const lines = [`--- a/${path}`, `+++ b/${path}`];
  for (const hunk of hunks) {
    lines.push(`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`, ...hunk.lines);
  }
  return `${lines.join("\n")}\n`;
}

// type 而非 interface：durable 的 details 须满足 JsonValue（索引签名），interface 不满足。
export type EditToolDetails = {
  /** 引擎的带行号 diff（` 1|ctx` / `-2|old` / `+2|new`）；失败时为空串。 */
  diff: string;
  /** 统一 diff（文件头 a/ b/）。 */
  patch: string;
  firstChangedLine?: number;
  /** 宿主 DiffBlock 渲染入口（= patch）。 */
  diffText?: string;
  errorKind?: string;
};

export interface EditToolOptions {
  readonly toolState: PianoToolState;
  readonly natives?: Natives;
}

export function createEditTool(options: EditToolOptions): ToolRegistration<typeof editSchema, EditToolDetails> {
  return defineTool({
    name: "edit",
    description:
      "Edit a file with exact text replacement. old_string must match the file content; whitespace and indentation differences are tolerated. By default the match must be unique — add context lines to disambiguate, use replace_all for every occurrence, or edits[] for several replacements in one call (each matched against the original file, applied together).",
    parameters: editSchema,
    // A caller listing its calls (code mode) keeps the file, which its cut arguments may lose behind the content.
    subject: ({ path }) => ({ path }),
    prepareArguments: (input) => prepareEditArguments(input) as EditArgs,
    async execute(args, api, context) {
      const env = requireEnv(api);
      const natives = options.natives ?? (await requireNatives());
      if (!isLocalEnv(env)) {
        throw new Error("edit 需要本机执行环境：EditSession 从磁盘读取目标文件做匹配，当前环境不是本机的。");
      }
      const validated = args as EditArgs;
      if (typeof validated.path !== "string" || validated.path === "") throw new Error("Edit tool input is invalid: path is required.");
      const state = options.toolState.for(api.conversationId, env.cwd);
      const absolute = await env.absolutePath(validated.path, context);
      if (!absolute.ok) throw new Error(`Could not edit file: ${validated.path}. Error code: ${absolute.error.code}.`);
      const absolutePath = absolute.value;
      // 引擎参数用模型给的拼写（相对路径相对 policy.cwd = env.cwd 解析）：回显头才是
      // 模型眼里的 [src/app.ts]；写入回调里的 request.path 是引擎解析好的绝对路径
      const payload = toEnginePayload(validated, validated.path);
      return withFileMutationQueue(
        env,
        absolutePath,
        async () => {
          context.abortSignal?.throwIfAborted();
          const session = new natives.EditSession(state.editStore, options.toolState.editPolicyFor(env.cwd));
          try {
            session.setArgsJson(JSON.stringify(payload));
            session.finish();
            const outcome = await session.apply({ lspFlush: false }, (error, request) => writeThroughEnv(env, error, request, context));
            return toResult(natives, outcome, validated.path);
          } finally {
            session.close();
          }
        },
        context,
      );
    },
  });
}

/** 引擎的写入请求 → ExecutionEnv（create/update 写、delete 删、move 写目标删源）。 */
async function writeThroughEnv(env: ReturnType<typeof requireEnv>, _error: Error | null, request: EditWriteRequest, context: Context): Promise<EditWriteResponse> {
  context.abortSignal?.throwIfAborted();
  const target = request.moveTo ?? request.path;
  if (request.op !== "delete" && request.content !== undefined) {
    const written = await env.writeFile(target, request.content, context);
    if (!written.ok) throw new Error(`Could not write ${request.displayPath}: ${written.error.message} (${written.error.code})`);
  }
  if (request.op === "delete" || request.moveTo !== undefined) {
    const removed = await env.remove(request.path, { force: true }, context);
    if (!removed.ok) throw new Error(`Could not remove ${request.displayPath}: ${removed.error.message} (${removed.error.code})`);
  }
  return { written: request.op === "delete" ? "" : (request.content ?? "") };
}

/** 引擎结果 → durable 结果：失败即 isError + errorKind；成功带 diff 三件。 */
function toResult(natives: Natives, outcome: EditApplyOutcome, path: string) {
  const text = outcome.text;
  if (outcome.isError) {
    const details: EditToolDetails = { diff: "", patch: "", ...(outcome.errorKind === undefined ? {} : { errorKind: outcome.errorKind }) };
    return { output: [{ type: "text" as const, text }], isError: true, details };
  }
  const file = outcome.files[0];
  const oldText = file?.oldText ?? "";
  const newText = file?.newText ?? "";
  const patch = renderUnifiedDiff(path, natives.structuredPatchHunks(oldText, newText, 4));
  const warnings = outcome.files.flatMap((entry) => entry.warnings);
  const details: EditToolDetails = {
    diff: file?.diff ?? "",
    patch,
    ...(file?.firstChangedLine === undefined ? {} : { firstChangedLine: file.firstChangedLine }),
    ...(patch === "" ? {} : { diffText: patch }),
  };
  return {
    output: [{ type: "text" as const, text: warnings.length === 0 ? text : `${text}\n\n${warnings.join("\n")}` }],
    details,
  };
}
