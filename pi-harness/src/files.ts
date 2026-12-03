/**
 * composer `@` 文件补全的后端面（`_zu/files/suggest`）：以会话 cwd 枚举子树
 * 文件、进程内缓存、模糊匹配排序。
 *
 * - 枚举：cwd 是 git 仓库（`git ls-files` 成功）→ `git ls-files -z --cached
 *   --others --exclude-standard`（tracked + 未忽略 untracked，天然 gitignore
 *   -aware；cwd 在仓库子目录时只列该子树，正合「会话 cwd 子树」）。非仓库 →
 *   带忽略启发式的遍历（node_modules/.git/build/dist/target/.next/coverage +
 *   一切隐藏目录不进；不跟随符号链接目录防环），条目与深度设上限防失控。
 * - 缓存：per cwd 一份路径表 + TTL（30s）。P1 不做 watcher——30 秒内的新文件
 *   不出现是既定的诚实语义，TTL 过期后下一次查询自然刷新。
 * - 匹配：查询串（不含 `@`）对相对路径做大小写不敏感子序列匹配；排序按命中
 *   质量分层——basename 命中 > 目录段命中 > 纯子序列，层内先短路径后字典序；
 *   basename 前缀命中再压同层。空查询返回枚举序（字典序）前 limit 条。
 *
 * P1 范围：只有相对路径数组；`@/`/`@~` 绝对路径模式与文件 watcher 不做。
 */

import { spawnSync } from "node:child_process";
import { readdirSync, type Dirent } from "node:fs";
import { join } from "node:path";
import type { FilesSuggestData } from "@steer/pi-contracts";

/** 查询缺省上限：一屏候选 + fuzz 余量（CM 弹层实际渲染数由前端定） */
export const DEFAULT_SUGGEST_LIMIT = 50;

/** 非仓库遍历的条目上限：超出即停并在应答标 truncated */
export const WALK_ENTRY_CAP = 20_000;

/** 非仓库遍历的目录深度上限（cwd 下的相对深度，1 = cwd 直下） */
export const WALK_DEPTH_CAP = 12;

/** 缓存 TTL：P1 无 watcher，路径表按这个新鲜度轮换 */
export const SUGGEST_CACHE_TTL_MS = 30_000;

/** git ls-files 的硬超时：git 挂死不能拖死整个 suggest（超时回落遍历） */
const GIT_TIMEOUT_MS = 5_000;

/** 非仓库遍历时整目录跳过的名字（忽略启发式） */
const SKIPPED_DIRS = new Set([
  "node_modules",
  ".git",
  "build",
  "dist",
  "target",
  ".next",
  "coverage",
  ".cache",
]);

/** per cwd 的路径表缓存（进程内；P1 无 watcher，TTL 到期重枚举） */
interface CacheEntry {
  paths: string[];
  truncated: boolean;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();

export interface SuggestFilesOptions {
  /** 模糊查询串（相对路径子序列）；空串 = 枚举序前 limit 条 */
  query?: string;
  /** 返回条数上限；缺省 DEFAULT_SUGGEST_LIMIT */
  limit?: number;
  /** 缓存新鲜度的时钟（测试注入假时钟；生产 Date.now） */
  now?: () => number;
}

/** `_zu/files/suggest` 的应答体（与 contracts 的 FilesSuggestData 同形） */
export type FilesSuggestResult = FilesSuggestData;

/**
 * 取会话 cwd 子树的文件建议。枚举走缓存（TTL 内同一 cwd 只枚举一次），匹配
 * 与排序每次现算（纯内存、无 IO）。
 */
export function suggestFiles(cwd: string, options: SuggestFilesOptions = {}): FilesSuggestResult {
  const query = typeof options.query === "string" ? options.query : "";
  const limit =
    typeof options.limit === "number" && Number.isFinite(options.limit) && options.limit > 0
      ? Math.floor(options.limit)
      : DEFAULT_SUGGEST_LIMIT;
  const now = options.now ?? Date.now;
  const entry = listPaths(cwd, now);
  return { paths: query ? rank(entry.paths, query, limit) : entry.paths.slice(0, limit), truncated: entry.truncated };
}

/** TTL 内直接给缓存；过期或首次则枚举并回填（同一 cwd 的旧表作废） */
function listPaths(cwd: string, now: () => number): CacheEntry {
  const hit = cache.get(cwd);
  if (hit && hit.expiresAt > now()) return hit;
  const fresh = gitPaths(cwd) ?? walkPaths(cwd);
  const entry: CacheEntry = { ...fresh, expiresAt: now() + SUGGEST_CACHE_TTL_MS };
  cache.set(cwd, entry);
  return entry;
}

/**
 * git 路径：cwd 在仓库内（含子目录）时给该子树的 tracked + 未忽略 untracked
 * 相对路径。git 不可用、cwd 非仓库、超时——一律 null，由调用方回落遍历。
 */
function gitPaths(cwd: string): { paths: string[]; truncated: boolean } | null {
  let spawned: ReturnType<typeof spawnSync>;
  try {
    spawned = spawnSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd,
      timeout: GIT_TIMEOUT_MS,
      // git 的输出可能很大：不设上限让它流进 string，配合条目上限兜内存
      encoding: "utf8",
      windowsHide: true,
    });
  } catch {
    return null;
  }
  if (spawned.error || spawned.status !== 0 || typeof spawned.stdout !== "string") return null;
  // -z 分隔：路径原样（含空格与非常规字符），不需要去引号
  const paths = spawned.stdout.split("\0").filter((path) => path.length > 0);
  paths.sort(localeComparePaths);
  return { paths, truncated: false };
}

/**
 * 非仓库遍历：递归列文件（不递归符号链接目录防环），整目录跳过忽略启发式与
 * 隐藏目录。条目与深度上限内尽力收，超限即停并标 truncated。
 */
function walkPaths(cwd: string): { paths: string[]; truncated: boolean } {
  return walkTree(cwd, { entryCap: WALK_ENTRY_CAP, depthCap: WALK_DEPTH_CAP });
}

/**
 * 遍历核心（caps 参数化给测试小上限打截断；生产入口 walkPaths 用真上限）。
 * 条目上限按「已收文件数」计——含被跳过目录外的所有普通文件；深度按相对
 * cwd 的目录层数计，1 = cwd 直下。
 */
export function walkTree(
  root: string,
  caps: { entryCap: number; depthCap: number },
): { paths: string[]; truncated: boolean } {
  const paths: string[] = [];
  let truncated = false;
  // 深度优先的显式栈：条目在层内按名字序收，结果的枚举序稳定可测
  const stack: Array<{ dir: string; prefix: string; depth: number }> = [{ dir: root, prefix: "", depth: 0 }];
  outer: while (stack.length > 0) {
    const { dir, prefix, depth } = stack.pop()!;
    let dirents: Dirent[];
    try {
      dirents = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue; // 不可读的目录：跳过，不算截断
    }
    dirents.sort((a, b) => a.name.localeCompare(b.name));
    const subdirs: Array<{ name: string }> = [];
    for (const dirent of dirents) {
      if (dirent.isDirectory()) {
        if (SKIPPED_DIRS.has(dirent.name) || dirent.name.startsWith(".")) continue;
        subdirs.push(dirent);
        continue;
      }
      if (paths.length >= caps.entryCap) {
        truncated = true;
        break outer;
      }
      // 只收普通文件与符号链接文件（符号链接目录已在上面按目录处理）
      paths.push(prefix + dirent.name);
    }
    // 子目录后进栈（与层内文件序无关，路径最终统一排序）
    if (depth < caps.depthCap) {
      for (const subdir of subdirs) {
        stack.push({ dir: join(dir, subdir.name), prefix: `${prefix}${subdir.name}/`, depth: depth + 1 });
      }
    } else if (subdirs.length > 0) {
      truncated = true;
    }
  }
  paths.sort(localeComparePaths);
  return { paths, truncated };
}

/** 路径的稳定字典序 */
function localeComparePaths(a: string, b: string): number {
  return a.localeCompare(b);
}

/**
 * 模糊匹配与排序：查询串（原样大小写无关）对相对路径做子序列匹配，命中的
 * 按质量分层排序后取前 limit 条。
 *  - 层 0 basename 命中：查询整串是 basename（最后一段）的子序列；basename
 *    以查询开头再压同层（前缀命中是打字意图最强的形态）。
 *  - 层 1 目录段命中：basename 不中，但查询整串是目录段（含分隔符）的子序列
 *    ——`src/f`、`ut`（命中 util/ 段）这类。
 *  - 层 2 纯子序列：跨过 basename 边界才凑齐的命中。
 * 层内并列：短路径优先，再字典序。
 */
function rank(paths: string[], query: string, limit: number): string[] {
  const needle = query.toLowerCase();
  const scored: Array<{ path: string; tier: number; prefix: boolean }> = [];
  for (const path of paths) {
    const tier = matchTier(path, needle);
    if (tier < 0) continue;
    const slash = path.lastIndexOf("/");
    const base = slash >= 0 ? path.slice(slash + 1) : path;
    scored.push({ path, tier, prefix: base.toLowerCase().startsWith(needle) });
  }
  scored.sort(
    (a, b) =>
      a.tier - b.tier ||
      Number(b.prefix) - Number(a.prefix) ||
      a.path.length - b.path.length ||
      a.path.localeCompare(b.path),
  );
  return scored.slice(0, limit).map((entry) => entry.path);
}

/** 命中分层（0/1/2）；未命中 -1。子序列判定大小写不敏感。 */
function matchTier(path: string, needle: string): number {
  if (needle.length === 0) return 0;
  const lower = path.toLowerCase();
  const slash = lower.lastIndexOf("/");
  const base = slash >= 0 ? lower.slice(slash + 1) : lower;
  if (isSubsequence(base, needle)) return 0;
  const dirs = slash >= 0 ? lower.slice(0, slash) : "";
  if (dirs.length > 0 && isSubsequence(dirs, needle)) return 1;
  return isSubsequence(lower, needle) ? 2 : -1;
}

/** needle 是否是 hay 的子序列（字符可跳、顺序不可换） */
function isSubsequence(hay: string, needle: string): boolean {
  if (needle.length > hay.length) return false;
  let at = 0;
  for (let i = 0; i < hay.length && at < needle.length; i++) {
    if (hay.charCodeAt(i) === needle.charCodeAt(at)) at++;
  }
  return at === needle.length;
}
