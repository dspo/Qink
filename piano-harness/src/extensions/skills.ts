/**
 * Skills 扩展：项目级 + 用户级 skill 目录的发现与索引，作为 system prompt
 * 的 `skills` section。与 pi coding agent 的呈现方式同构：索引进系统提示词
 * （一行一个 skill），全文不进提示词——任务匹配时模型自己用 read 工具读
 * SKILL.md 并跟随其中引用的文件。不新增「加载 skill」工具，不内联正文。
 *
 * 发现规则：与 AGENTS.md 遍历同一条线——从会话 cwd 向上走到 git work-tree
 * 根（含 .git 的那层，含）或文件系统根（复用 context.ts 的
 * projectRootsForInstructions），沿途查 `<层>/.agents/skills/<名>/SKILL.md`；
 * 再加用户级 `~/.agents/skills/<名>/SKILL.md`（目录可经 harness options 覆盖）。
 * 同名 skill 更深的目录胜出（项目 > 用户）；无 SKILL.md 的目录与散文件跳过。
 *
 * 项目级 skills 只在项目受信任时装载（pi 约定：<agentDir>/trust.json 的最近祖先
 * 裁决，见 src/pi-trust.ts）：克隆来的仓库自带的 skills 是提示词注入面，与
 * 项目级 mcp.json 同一道门。用户级目录不受影响；未信任且存在项目级目录时
 * console.warn 一次（每个 cwd 一次），否则模型/用户看不到为何 skills 没出现。
 *
 * 每个文件只解析 YAML frontmatter 的 `name` / `description`：支持普通
 * `key: value`（含单/双引号）与块标量 `|` / `>` 及 `-` / `+` chomping
 * （literal 保换行，folded 空格拼接）；更复杂的结构（列表/嵌套 map）跳过。
 * 手写解析器刻意保持最小（约 80 行），不引入 YAML 依赖。frontmatter 读取
 * 经请求的 ExecutionEnv 有界读 8 KiB，按路径以 mtimeMs 缓存，未变更不重读。
 */

import { join, relative, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { defineExtension, section } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/chord/context";
import { readCappedUtf8 } from "../env-read";
import { projectTrust } from "../pi-trust";
import { projectRootsForInstructions } from "./context";

/** 单个 SKILL.md frontmatter 的读取护栏（frontmatter 在文件头部，8 KiB 足够）。 */
export const SKILL_FRONTMATTER_CAP_BYTES = 8 * 1024;

const BLOCK_CHOMP_DEFAULT = "clip";

export interface SkillMeta {
  name: string;
  description: string;
  /** SKILL.md 绝对路径（展示时换算为相对 cwd 的路径）。 */
  path: string;
}

export interface PianoSkillsExtensionOptions {
  /** 用户级 skills 根目录；缺省 ~/.agents/skills。传空串禁用用户级。 */
  userSkillsDir?: string;
  /** pi 信任存储所在目录（trust.json）；缺省 ~/.pi/agent。项目级 skills 只在 trusted 时装载。 */
  agentDir?: string;
}

function defaultUserSkillsDir(): string {
  return join(homedir(), ".agents", "skills");
}

function defaultAgentDir(): string {
  return join(homedir(), ".pi", "agent");
}

/**
 * 手写最小 frontmatter 解析器（无 YAML 依赖）：在首个 `---` 行与下一个
 * `---` 行之间取 `key: value`。容错：任何结构性意外都静默跳过，绝不抛。
 */
export function parseSkillFrontmatter(text: string): Record<string, string> {
  if (!text.startsWith("---")) return {};
  const lines = text.split("\n");
  let end = -1;
  for (let index = 1; index < lines.length; index++) {
    if (lines[index]!.trimEnd() === "---") {
      end = index;
      break;
    }
  }
  if (end < 0) return {};
  const out: Record<string, string> = {};
  let index = 1;
  while (index < end) {
    const line = lines[index]!;
    index += 1;
    const match = /^([A-Za-z][A-Za-z0-9_-]*):(?:[ \t]*(.*))?$/.exec(line);
    if (match === null) continue;
    const key = match[1]!;
    const rest = (match[2] ?? "").trim();
    const block = /^([|>])([+-]?)$/.exec(rest);
    if (block !== null) {
      const style = block[1] === ">" ? ">" : "|";
      const rawChomp = block[2];
      const chomp = rawChomp === "-" ? "-" : rawChomp === "+" ? "+" : "";
      out[key] = readBlockScalar(lines, index, end, line.length - line.trimStart().length, style, chomp);
      // 消费块标量行：推进到块的结尾
      while (index < end) {
        const next = lines[index]!;
        if (next.trim() !== "" && next.length - next.trimStart().length <= line.length - line.trimStart().length) break;
        index += 1;
      }
      continue;
    }
    if (rest.startsWith("[") || rest.startsWith("{")) continue; // 列表/嵌套：跳过
    if (rest.startsWith('"') && rest.endsWith('"') && rest.length >= 2) {
      out[key] = rest.slice(1, -1).replace(/\\"/g, '"');
      continue;
    }
    if (rest.startsWith("'") && rest.endsWith("'") && rest.length >= 2) {
      out[key] = rest.slice(1, -1).replace(/''/g, "'");
      continue;
    }
    out[key] = rest;
  }
  return out;
}

/** 块标量体：缩进超过 key 行的连续行。literal 保换行；folded 空格拼接；空行分段。 */
function readBlockScalar(
  lines: readonly string[],
  start: number,
  end: number,
  keyIndent: number,
  style: "|" | ">",
  chomp: "-" | "+" | "",
): string {
  const body: string[] = [];
  let index = start;
  let contentIndent = -1;
  while (index < end) {
    const line = lines[index]!;
    if (line.trim() === "") {
      body.push("");
      index += 1;
      continue;
    }
    const indent = line.length - line.trimStart().length;
    if (indent <= keyIndent) break;
    if (contentIndent < 0) contentIndent = indent;
    body.push(line.slice(Math.min(contentIndent, indent)));
    index += 1;
  }
  // 逐行补换行：literal 保留行结构；folded 以空格拼接（最小实现，空行折叠为空格）
  const rendered = style === ">" ? body.map((part) => part.trimEnd()).join(" ") : body.map((part) => `${part}\n`).join("");
  if (chomp === "+") return rendered; // keep：连尾部空行一起保留
  while (body.length > 0 && body.at(-1) === "") body.pop();
  const clipped = style === ">" ? body.map((part) => part.trimEnd()).join(" ") : body.map((part) => `${part}\n`).join("");
  return chomp === "-" ? clipped.replace(/\n$/, "") : clipped;
}

/** 解析出 name/description；没有 description 视为不可列出的 skill（返回 undefined）。 */
export function skillMetaFromFrontmatter(text: string, dirName: string, path: string): SkillMeta | undefined {
  const frontmatter = parseSkillFrontmatter(text);
  const description = frontmatter.description;
  if (description === undefined || description.trim() === "") return undefined;
  return {
    name: frontmatter.name !== undefined && frontmatter.name.trim() !== "" ? frontmatter.name.trim() : dirName,
    description: description.trim(),
    path,
  };
}

// ── 发现与缓存 ────────────────────────────────────────────────────────────────

type CacheEntry = { mtimeMs: number; meta: SkillMeta | undefined };

/**
 * 一个 skills 索引的发现状态：缓存按绝对路径以 mtimeMs 判定，跨请求、跨
 * 会话复用（随扩展实例存活），未变更的文件不重读。
 */
class SkillCatalog {
  private readonly cache = new Map<string, CacheEntry>();
  /** 已提示过「未信任」的 cwd（每个 cwd 只 warn 一次）。 */
  private readonly warnedUntrusted = new Set<string>();

  private async load(env: ExecutionEnv, path: string, dirName: string, context: Context): Promise<SkillMeta | undefined> {
    const info = await env.fileInfo(path, context);
    if (!info.ok) return undefined; // 文件不在/不可 stat：按不存在处理
    const cached = this.cache.get(path);
    if (cached !== undefined && cached.mtimeMs === info.value.mtimeMs) return cached.meta;
    const read = await readCappedUtf8(env, path, SKILL_FRONTMATTER_CAP_BYTES, context);
    const meta = read.ok ? skillMetaFromFrontmatter(read.value.text, dirName, path) : undefined;
    this.cache.set(path, { mtimeMs: info.value.mtimeMs, meta });
    return meta;
  }

  /** 一个 skills 根目录下的全部 skill（按目录名排序，确定性）。 */
  private async listDir(env: ExecutionEnv, skillsDir: string, context: Context): Promise<SkillMeta[]> {
    const listed = await env.listDir(skillsDir, context);
    if (!listed.ok) return [];
    const metas: SkillMeta[] = [];
    for (const entry of [...listed.value].sort((a, b) => a.name.localeCompare(b.name))) {
      // 散文件（LICENSE/README 等）跳过；目录与指向目录的符号链接都算——用户级
      // 目录常见 symlink 装法（如 cua-driver → ~/.cua-driver/skills/…、surge →
      // /Applications/Surge.app/…/Skills/surge）。listDir 走 lstat，链接本身的
      // kind 是 "symlink" 而非 "directory"，按 directory 过滤会把它们整个漏掉；
      // 链接目标是不是 skill 目录，由 <entry>/SKILL.md 读不读得到决定（断链、
      // 指向文件的自然落空）
      if (entry.kind === "file") continue;
      const path = join(skillsDir, entry.name, "SKILL.md");
      const meta = await this.load(env, path, entry.name, context);
      if (meta !== undefined) metas.push(meta);
    }
    return metas;
  }

  /**
   * 汇总：user 最浅优先级，project 由浅到深。同名 skill 深层胜出（覆盖
   * 浅层的 meta），展示位置取首次出现处（浅层位次），项目在前、用户级殿后。
   */
  async collect(
    env: ExecutionEnv,
    cwd: string,
    userSkillsDir: string | undefined,
    context: Context,
    agentDir: string = defaultAgentDir(),
  ): Promise<SkillMeta[]> {
    // 与 AGENTS.md 同一条线：projectRootsForInstructions 止于 work-tree 根（含）
    const projectDirs = (await projectRootsForInstructions(env, cwd, context)).slice().reverse(); // 浅在前
    const order: string[] = [];
    if (projectTrust(agentDir, cwd) === "trusted") {
      for (const dir of projectDirs) order.push(join(dir, ".agents", "skills"));
    } else {
      await this.warnUntrustedOnce(env, cwd, projectDirs, agentDir, context);
    }
    if (userSkillsDir !== undefined && userSkillsDir !== "") order.push(userSkillsDir);

    const perDir: SkillMeta[][] = [];
    for (const dir of order) perDir.push(await this.listDir(env, dir, context));
    const slots = new Map<string, number>();
    const resolved = new Map<string, SkillMeta>();
    for (const [index, metas] of perDir.entries()) {
      for (const meta of metas) {
        if (!slots.has(meta.name)) slots.set(meta.name, index);
        resolved.set(meta.name, meta); // 同名：后见（更深）覆盖
      }
    }
    return [...resolved.entries()]
      .map(([name, meta]) => ({ name, meta, display: slots.get(name)! }))
      .sort((a, b) => a.display - b.display)
      .map((item) => item.meta);
  }

  /** 未信任的 cwd 下存在项目级 skills 目录时提示一次（没有目录就不必打扰）。 */
  private async warnUntrustedOnce(
    env: ExecutionEnv,
    cwd: string,
    projectDirs: readonly string[],
    agentDir: string,
    context: Context,
  ): Promise<void> {
    if (this.warnedUntrusted.has(cwd)) return;
    for (const dir of projectDirs) {
      const info = await env.fileInfo(join(dir, ".agents", "skills"), context);
      if (!info.ok) continue;
      this.warnedUntrusted.add(cwd);
      console.warn(`[piano-skills] ${cwd} 有项目级 .agents/skills 但未受信任，未装载（在 pi 里信任该项目，或在 ${agentDir}/trust.json 写 {"${cwd}": true}）`);
      return;
    }
  }
}

/** 相对 cwd 的展示路径；不在 cwd 之下（用户级等）时给绝对路径（跨平台 node:path）。 */
function displayPath(path: string, cwd: string): string {
  const rel = relative(cwd, path);
  if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) return rel;
  return path;
}

const SECTION_HEADER =
  "Available skills. When a task matches a skill's description, read its SKILL.md with the read tool first and follow its instructions and the files it references.";

/** skills 索引 section（tagged）。没有可列出的 skill 时整个 section 省略。 */
export function createPianoSkillsExtension(options?: PianoSkillsExtensionOptions) {
  // 缓存随扩展实例存活：跨请求、跨会话按 mtimeMs 判定，未变更的 SKILL.md 不重读
  const catalog = new SkillCatalog();
  return defineExtension({
    name: "piano-skills",
    sections: [
      section("skills", async (input, context) => {
        const env = input.env;
        if (env === undefined) return undefined;
        const skills = await catalog.collect(env, env.cwd, options?.userSkillsDir ?? defaultUserSkillsDir(), context, options?.agentDir);
        if (skills.length === 0) return undefined;
        const lines = skills.map((skill) => {
          const description = skill.description.replace(/\s+/g, " ").trim();
          return `- ${skill.name}: ${description} (${displayPath(skill.path, env.cwd)})`;
        });
        return [SECTION_HEADER, ...lines].join("\n");
      }),
    ],
  });
}
