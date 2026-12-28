/**
 * 会话上下文扩展：cwd / platform / date / agents_md 四个 system prompt
 * section（每次请求前渲染，输出变化才追加 pi.system 条目）。
 *
 * AGENTS.md 发现逻辑移植自 src/thinking/business/src/project_context.ts
 * （本仓自有代码）：从会话 cwd 向上走到 git work-tree 根（含 .git 的那一层，
 * worktree 的 .git 是文件同样算）或文件系统根，收集沿途的 AGENTS.md，
 * 按「根先叶后」排序渲染；每个文件 32 KiB UTF-8 护栏，超限截断并附显式
 * 标记行。全部读取走请求的 ExecutionEnv（不再有旧实现注入的 engine:* seam）。
 * 一个都找不到时省略整个 section（prompt 装配不因环境缺项失败）。
 */

import { dirname, join, parse, resolve } from "node:path";
import { defineExtension, section } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/chord/context";
import { readCappedUtf8 } from "../env-read";

/** 单文件 UTF-8 护栏（与旧实现一致）。 */
export const AGENTS_MD_CAP_BYTES = 32 * 1024;

/** 截断标记：明确告诉模型这不是全文（模型可读文本统一英文）。 */
const TRUNCATION_MARKER = "\n[AGENTS.md truncated: exceeds the 32 KiB limit]";

/**
 * 从 cwd 向上收集祖先目录（含 cwd 自身），深在前。跨平台：node:path 的
 * resolve/dirname/parse().root——Windows 盘根（C:\）同样终止。
 */
export function ancestorDirs(cwd: string): string[] {
  const absolute = resolve(cwd);
  const root = parse(absolute).root;
  const dirs: string[] = [];
  let current = absolute;
  for (;;) {
    dirs.push(current);
    if (current === root) break;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return dirs;
}

/** 逐层探测 work-tree 根：含 .git（文件或目录）的那层就是根，其后不再向上。 */
export async function projectRootsForInstructions(env: ExecutionEnv, cwd: string, context: Context): Promise<string[]> {
  const dirs: string[] = [];
  for (const dir of ancestorDirs(cwd)) {
    dirs.push(dir);
    const git = await env.exists(join(dir, ".git"), context);
    if (git.ok && git.value) break;
  }
  return dirs; // 深在前（cwd 最深一层在前）
}

/** 读沿途所有 AGENTS.md：返回根先叶后的 {path, text}；读不到/损坏的静默跳过。 */
export async function readAgentInstructions(
  env: ExecutionEnv,
  cwd: string,
  context: Context,
): Promise<{ path: string; text: string }[]> {
  const dirs = (await projectRootsForInstructions(env, cwd, context)).slice().reverse(); // 根在前
  const found: { path: string; text: string }[] = [];
  for (const dir of dirs) {
    const path = join(dir, "AGENTS.md");
    const read = await readCappedUtf8(env, path, AGENTS_MD_CAP_BYTES, context);
    if (!read.ok) continue; // 缺失/不可读：跳过该层（目录不存在、权限、竞态删除）
    const text = read.value.truncated ? `${read.value.text}${TRUNCATION_MARKER}` : read.value.text;
    found.push({ path, text });
  }
  return found;
}

/** OS + shell 一行描述（Windows 认 powershell，其余看 SHELL 环境变量）。 */
export function platformLine(): string {
  const shell = process.platform === "win32" ? (process.env.ComSpec ?? "powershell") : (process.env.SHELL ?? "sh");
  return `${process.platform} (${process.arch}), shell: ${shell}`;
}

/** 本地时区的 YYYY-MM-DD（只给日期，不给时间）。 */
export function todayLine(now?: Date): string {
  const date = now ?? new Date();
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

export interface PianoContextExtensionOptions {
  /** 测试注入时钟；缺省真实系统时间。 */
  now?: () => Date;
}

/** cwd / platform / date / agents_md 四个 section 的扩展（Phase 1 全量能力，无门控）。 */
export function createPianoContextExtension(options?: PianoContextExtensionOptions) {
  return defineExtension({
    name: "piano-context",
    sections: [
      section("cwd", (input) => input.env?.cwd),
      section("platform", () => platformLine()),
      section("date", () => `Today is ${todayLine(options?.now?.())}.`),
      section("agents_md", async (input, context) => {
        const env = input.env;
        if (env === undefined) return undefined;
        const files = await readAgentInstructions(env, env.cwd, context);
        if (files.length === 0) return undefined;
        return files.map((file) => `From ${file.path}:\n${file.text}`).join("\n\n");
      }),
    ],
  });
}
