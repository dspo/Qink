/**
 * `visualize` 工具（搬自  的 extensions/visualize.ts）：把工作区里的
 * 文件作为产出物展示给用户。
 *
 * 工具以文件为先：模型先把交付物（原型、报告、图片、HTML）写进工作区，再
 * 携带相对路径调用本工具。工具从不创建、移动或渲染文件，只返回一份有界的
 * `details` 引用，客户端把它变成带打开/对比动作的卡片（打开动作走外壳通道，
 * 见 docs/pi-harness-frontend.md §5.3 的 shell.openFile）。
 *
 * 路径校验只认工作区内存在的普通文件：绝对路径、`..` 逃逸、目录与非普通
 * 文件、`.git` 内条目、realpath 后逃出工作区的符号链接一律拒绝。内容类型
 * 不做 allowlist：渲染端按扩展名挑面板。
 */

import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { Type, type Static } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { ZuExtension } from "../registry";

export const VISUALIZE_TOOL_NAME = "visualize";

/** v1 唯一接受的输入形状；后续内容类型是 schema 变更。 */
const VisualizeParams = Type.Object({
  type: Type.Literal("file"),
  path: Type.String({
    description: "Workspace-relative path of the file to show.",
    minLength: 1,
  }),
  before: Type.Optional(
    Type.String({
      description: "Workspace-relative path of the before version for a diff.",
      minLength: 1,
    }),
  ),
  caption: Type.Optional(Type.String({ maxLength: 200 })),
});

export interface VisualizeInput {
  type: "file";
  path: string;
  before?: string;
  caption?: string;
}

export type WorkspaceFileCheck =
  | { ok: true; abs: string }
  | { ok: false; reason: string };

function insideWorkspace(cwd: string, abs: string): boolean {
  const rel = relative(cwd, abs);
  return rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function underGit(abs: string): boolean {
  return relativeToRoot(abs).includes(".git");
}

/** cwd 自己也可能经符号链接到达（macOS /var → /private/var）。 */
function insideEitherRoot(root: string, realRoot: string, abs: string): boolean {
  return insideWorkspace(root, abs) || insideWorkspace(realRoot, abs);
}

function relativeToRoot(abs: string): string[] {
  return abs.split(/[\\/]/).filter(Boolean);
}

/**
 * 校验一个工作区相对的输入路径。拒绝绝对路径、`..` 逃逸、目录与非普通文件、
 * `.git` 内条目，以及 realpath 后逃出工作区的符号链接。不做扩展名 allowlist：
 * 渲染端按文件的扩展名挑面板。
 */
export function checkWorkspaceFile(cwd: string, input: string): WorkspaceFileCheck {
  const root = resolve(cwd);
  let realRoot: string;
  try {
    realRoot = realpathSync(root);
  } catch {
    return { ok: false, reason: `cannot resolve workspace: ${root}` };
  }
  if (typeof input !== "string" || input.length === 0) {
    return { ok: false, reason: "path must be a non-empty string" };
  }
  if (isAbsolute(input)) {
    return { ok: false, reason: `path must be relative to the workspace (cwd: ${root})` };
  }
  const abs = resolve(root, input);
  if (abs === root || !insideWorkspace(root, abs)) {
    return { ok: false, reason: `path escapes the workspace (cwd: ${root})` };
  }
  // .git 判定做两遍：工作区被符号链接指进来的话，同一文件在两种拼写下
  // 目录链不同，漏一种就挡不住 git 内部文件。
  if (underGit(abs) || underGit(realRoot === root ? abs : resolve(realRoot, relative(root, abs)))) {
    return { ok: false, reason: `path is inside .git (cwd: ${root})` };
  }
  let real: string;
  try {
    if (!statSync(abs).isFile()) {
      return { ok: false, reason: `path is not a regular file: ${input} (cwd: ${root})` };
    }
    real = realpathSync(abs);
  } catch {
    return { ok: false, reason: `file does not exist: ${input} (cwd: ${root})` };
  }
  if (!insideEitherRoot(root, realRoot, real) || underGit(real)) {
    return { ok: false, reason: `path escapes the workspace through a symlink (cwd: ${root})` };
  }
  return { ok: true, abs };
}

function errorResult(text: string) {
  return {
    content: [{ type: "text" as const, text }],
    details: { kind: "error" },
    isError: true as const,
  };
}

/** 模型侧的回退文本，同时是渲染端的结构化结果。 */
export function visualizeResult(
  cwd: string,
  input: VisualizeInput,
): {
  content: { type: "text"; text: string }[];
  details: Record<string, unknown>;
  isError?: true;
} {
  const target = checkWorkspaceFile(cwd, input.path);
  if (!target.ok) return errorResult(target.reason);
  if (input.before !== undefined) {
    if (input.before === input.path) {
      return errorResult(`before and path must be different files (cwd: ${resolve(cwd)})`);
    }
    const before = checkWorkspaceFile(cwd, input.before);
    if (!before.ok) return errorResult(before.reason);
    return {
      content: [{ type: "text", text: `Diff: ${input.before} → ${input.path}` }],
      details: {
        kind: "file",
        path: input.path,
        before: input.before,
        ...(input.caption === undefined ? {} : { caption: input.caption }),
      },
    };
  }
  const text = input.caption ? `Preview: ${input.path} — ${input.caption}` : `Preview: ${input.path}`;
  return {
    content: [{ type: "text", text }],
    details: {
      kind: "file",
      path: input.path,
      ...(input.caption === undefined ? {} : { caption: input.caption }),
    },
  };
}

/** 扩展本体：cwd 取 pi 每次调用的上下文。 */
export function visualizeExtension(): (settings: unknown) => (pi: ExtensionAPI) => void {
  return () => (pi) => {
    pi.registerTool({
      name: VISUALIZE_TOOL_NAME,
      label: "Visualize a workspace file",
      description:
        "Show the user a file they should look at: a mockup, image, report, HTML page, or a diff against a previous version. Give a workspace-relative path to an existing regular file; never paste ASCII art or inline HTML into the conversation. Write the file first with the write tool (deliverables belong under .zu/artifacts/). The client opens the file in a panel; this tool only returns a reference.",
      promptSnippet: "show a workspace file in a panel",
      parameters: VisualizeParams,
      executionMode: "sequential",
      async execute(_toolCallId: string, params: Static<typeof VisualizeParams>, _signal: unknown, _onUpdate: unknown, ctx: { cwd?: string }) {
        const cwd = String(ctx?.cwd ?? process.cwd());
        const input: VisualizeInput = {
          type: "file",
          path: String(params?.path ?? ""),
          ...(typeof params?.before === "string" ? { before: params.before } : {}),
          ...(typeof params?.caption === "string" ? { caption: params.caption } : {}),
        };
        return visualizeResult(cwd, input);
      },
    });
  };
}

/** 注册表条目：一个名字（`disabledExtensions` 的键），无技能、无会话状态。 */
export function visualizeExtensionEntry(): ZuExtension {
  return { name: VISUALIZE_TOOL_NAME, factory: visualizeExtension() };
}
