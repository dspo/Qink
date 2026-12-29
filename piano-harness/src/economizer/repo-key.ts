/**
 * 仓库身份：从会话 cwd 向上找最近的 `.git`（目录或 worktree 文件），取其真实路径。
 * 找不到 .git 时退回规范化后的 cwd 本身。结果按 cwd 缓存（同进程内路径不变）。
 *
 * Piano 里同一仓库可能有多个 linked worktree：这里按 **worktree 检出根**归组
 * （与原仓 microskills_repo_scope=on 语义一致：事实/工具证据属于实际跑的 checkout）。
 * `start` 缺省（会话没有显式 cwd）时返回 undefined——不静默回落到 sidecar 的 process.cwd()，
 * 调用方据此跳过 economizer，避免所有无 cwd 会话共享错误的 repo 文档。
 */

import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, resolve } from "node:path";

const cache = new Map<string, string>();

/** `start` 非空字符串时恒返回规范化后的 repo key；undefined 返回 undefined。 */
export function repositoryTop(start: string): string;
export function repositoryTop(start: string | undefined): string | undefined;
export function repositoryTop(start: string | undefined): string | undefined {
  if (start === undefined || start === "") return undefined;
  const cached = cache.get(start);
  if (cached !== undefined) return cached;
  let current: string;
  try {
    current = resolve(start);
  } catch {
    current = start;
  }
  const original = current;
  try {
    if (!existsSync(current) || !statSync(current).isDirectory()) {
      current = dirname(current);
    }
  } catch {
    // 路径不存在：按规范化字符串本身归组
  }
  let found: string | undefined;
  for (;;) {
    try {
      if (existsSync(`${current}/.git`)) {
        found = current;
        break;
      }
    } catch {
      // 忽略单个目录的权限/竞态错误，继续向上
    }
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  const chosen = found ?? original;
  let key: string;
  try {
    key = realpathSync(chosen);
  } catch {
    key = chosen;
  }
  cache.set(start, key);
  return key;
}
