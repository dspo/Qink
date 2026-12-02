/**
 * 树与路径的纯函数辅助：排序、隐藏过滤、面包屑、fsChanged 的刷新集计算。
 * 不碰 React / 桥，bun test 直接测。
 */
import type { FsEntry } from "./bridge/types";

/** dirs 在前、同类按名排序（宿主已排序，这里防御性再排一次，两侧一致） */
export function sortEntries(entries: FsEntry[]): FsEntry[] {
  return [...entries].sort((a, b) => {
    const aDir = a.kind === "dir";
    const bDir = b.kind === "dir";
    if (aDir !== bDir) return aDir ? -1 : 1;
    return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
  });
}

/** 隐藏文件可选显示 */
export function visibleEntries(entries: FsEntry[], showHidden: boolean): FsEntry[] {
  return showHidden ? entries : entries.filter((entry) => !entry.hidden);
}

/** 绝对路径的父目录（POSIX；root 的父目录是 "/"） */
export function parentPath(path: string): string {
  const index = path.lastIndexOf("/");
  if (index <= 0) return "/";
  return path.slice(0, index);
}

/** 路径 basename */
export function baseName(path: string): string {
  const parts = path.split("/");
  return parts[parts.length - 1] ?? path;
}

/** root 相对路径；root 自身返回 ""；不在 root 内返回原路径（宿主沙箱保证不会发生） */
export function relativePath(root: string, path: string): string {
  if (path === root) return "";
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export interface Breadcrumb {
  name: string;
  path: string;
}

/** 面包屑：root 段 + path 相对 root 的各级祖先段（含 path 自身） */
export function breadcrumbs(root: string, path: string): Breadcrumb[] {
  const out: Breadcrumb[] = [{ name: baseName(root) || root, path: root }];
  const rel = relativePath(root, path);
  if (!rel || rel === path) return out;
  const parts = rel.split("/").filter(Boolean);
  let current = root;
  for (const part of parts) {
    current = current.endsWith("/") ? `${current}${part}` : `${current}/${part}`;
    out.push({ name: part, path: current });
  }
  return out;
}

/** path 的全部祖先目录（含自身），从 root 起；不在 root 内返回空 */
export function chainFromRoot(root: string, path: string): string[] {
  if (path !== root && !path.startsWith(root.endsWith("/") ? root : `${root}/`)) return [];
  const out = [root];
  const rel = relativePath(root, path);
  if (!rel) return out;
  let current = root;
  for (const part of rel.split("/").filter(Boolean)) {
    current = current.endsWith("/") ? `${current}${part}` : `${current}/${part}`;
    out.push(current);
  }
  return out;
}

/**
 * fsChanged 后要刷新的已加载目录：变更路径本身（若是已加载目录）+ 变更
 * 路径的父目录（若已加载——新增/删除条目会改变父目录的列表）。去重。
 */
export function dirsToRefresh(changed: string[], loadedDirs: string[]): string[] {
  const loaded = new Set(loadedDirs);
  const out = new Set<string>();
  for (const path of changed) {
    if (loaded.has(path)) out.add(path);
    const parent = parentPath(path);
    if (loaded.has(parent)) out.add(parent);
  }
  return [...out];
}
