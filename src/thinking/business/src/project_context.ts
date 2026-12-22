// AGENTS*.md 项目指令发现（系统提示专业化改造 commit 3/3）。
//
// 职责：按 cfg 给出的 project root 与项目目录清单，逐目录（不递归）发现 AGENTS*.md，
// 读取全文并施加 32KiB 单文件护栏，返回确定性排序的纯数据投影（装配在 ./prompt.ts 的
// 纯函数里完成——本模块只做 engine:fs 发现面，装配保持 prompt.ts 无引擎依赖）。
//
// 字节确定性：目录枚举（list_dir 名字序）→ 候选按全路径字符串排序 → 逐个读取；同输入
// 恒同顺序同字节。文件中途变更不做实时 refresh（每进程发现一次快照，变更只影响新 run）。
// 目录缺失 / 文件不可读 → 静默跳过（prompt 装配不因环境缺项失败）。
import { absolute_path, list_dir, read_file } from "engine:fs";
import type { ProjectInstructionFile } from "./prompt.js";
import {
  PROJECT_INSTRUCTIONS_GLOB_PREFIX,
  PROJECT_INSTRUCTIONS_GLOB_SUFFIX,
  truncateToUtf8Bytes,
} from "./prompt.js";

/**
 * cfg 路径清单解析（逗号分隔；与 writableRoots 的 CLI 约定同构）。空白项丢弃，
 * 保序不去重（去重由发现面统一做）。
 */
export function parsePathList(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/** 目录清单归一：绝对化 + 去重（保首次出现序）。空项丢弃。 */
function normalizeDirs(dirs: readonly (string | undefined)[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    const raw = (dir ?? "").trim();
    if (raw === "") continue;
    const abs = absolute_path(raw);
    if (seen.has(abs)) continue;
    seen.add(abs);
    out.push(abs);
  }
  return out;
}

/** AGENTS*.md 文件名判定（前缀 AGENTS + 后缀 .md；如 AGENTS.md / AGENTS.local.md）。 */
export function isProjectInstructionsName(name: string): boolean {
  return name.startsWith(PROJECT_INSTRUCTIONS_GLOB_PREFIX) && name.endsWith(PROJECT_INSTRUCTIONS_GLOB_SUFFIX);
}

/** 发现配置（cfg.projectRoot / cfg.projectDirs 原样传入）。 */
export interface DiscoverProjectInstructionsOptions {
  projectRoot?: string;
  /** 逗号分隔路径清单（cfg 原始字符串；本函数负责解析）。 */
  projectDirs?: string;
}

/**
 * 发现并读取全部 AGENTS*.md：扫描范围 = 项目根 + 项目每一个目录（一 project 多目录，
 * 不递归）。候选按全路径排序装配；读取失败静默跳过；单文件超护栏截断并追加声明行
 * （truncateToUtf8Bytes）。
 */
export function discoverProjectInstructions(
  opts: DiscoverProjectInstructionsOptions,
): ProjectInstructionFile[] {
  const dirs = normalizeDirs([opts.projectRoot, ...parsePathList(opts.projectDirs)]);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    let entries: ReturnType<typeof list_dir>;
    try {
      entries = list_dir(dir);
    } catch {
      continue; // 目录缺失/不可枚举：跳过该目录
    }
    for (const entry of entries) {
      if (!entry.isFile || !isProjectInstructionsName(entry.name)) continue;
      const path = dir + "/" + entry.name;
      if (seen.has(path)) continue;
      seen.add(path);
      candidates.push(path);
    }
  }
  // 确定性顺序：全路径字符串排序（跨目录池化后统一排，不依赖目录扫描序）。
  candidates.sort();
  const files: ProjectInstructionFile[] = [];
  for (const path of candidates) {
    let raw: string;
    try {
      raw = read_file(path);
    } catch {
      continue; // 不可读（权限/竞态删除）：跳过该文件
    }
    const { content, truncated } = truncateToUtf8Bytes(raw);
    files.push({ path, content, truncated });
  }
  return files;
}
