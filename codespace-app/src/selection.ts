/**
 * 主区选择态的纯路由（不认识 React，bun test 直接测）：文件预览 / 变更 diff /
 * 提交 diff / 合并编辑器四态互斥。提交选择保留 file（历史面板仍停在该文件；
 * 「返回」清掉 commit 即回预览）。仓库级历史（DAG 图）点提交时 path 为空串：
 * gitShow(path="") 返回全提交 diff，file 置 null（无文件可回，「返回」清掉
 * commit 即回空态）。合并选择（冲突文件）清掉其余三态；应用成功后由 App
 * 路由回变更 diff。
 */
import type { GitCommit } from "./bridge/types";

export interface CommitSelection {
  path: string;
  commit: GitCommit;
}

export interface Selection {
  /** 文件树选中的预览文件 */
  file: string | null;
  /** 变更面板选中的 diff 文件（与 file 互斥） */
  change: string | null;
  /** 历史面板选中的提交（优先于 file 展示 commit diff） */
  commit: CommitSelection | null;
  /** 变更面板「解决冲突」选中的合并文件（与其余三态互斥） */
  merge: string | null;
}

export const EMPTY_SELECTION: Selection = { file: null, change: null, commit: null, merge: null };

/** 点文件：回编辑/预览，清掉变更/提交/合并选择 */
export function selectFile(path: string): Selection {
  return { file: path, change: null, commit: null, merge: null };
}

/** 点变更：看工作树/暂存 diff，清掉文件/提交/合并选择 */
export function selectChange(path: string): Selection {
  return { file: null, change: path, commit: null, merge: null };
}

/** 点提交：主区看该提交对该文件的 diff；file 保留供返回。
 * path 空串 = 仓库级提交（全提交 diff），file 置 null */
export function selectCommit(path: string, commit: GitCommit): Selection {
  return { file: path || null, change: null, commit: { path, commit }, merge: null };
}

/** 解决冲突：主区开合并编辑器，清掉其余三态 */
export function selectMerge(path: string): Selection {
  return { file: null, change: null, commit: null, merge: path };
}

/** 清除提交选择（返回文件预览）；无提交选择时原样返回（引用不变） */
export function clearCommit(selection: Selection): Selection {
  return selection.commit ? { ...selection, commit: null } : selection;
}

/** 主区渲染路由：合并编辑器 > 提交 diff > 变更 diff > 文件预览 > 空态 */
export function mainView(selection: Selection): "merge" | "commit" | "diff" | "preview" | "empty" {
  if (selection.merge) return "merge";
  if (selection.commit) return "commit";
  if (selection.change) return "diff";
  if (selection.file) return "preview";
  return "empty";
}

/** 面包屑 / 标题用的当前活动路径（提交选择取其文件；仓库级提交返回 ""，
 * 调用方按 falsy 退回 root） */
export function activePath(selection: Selection): string | null {
  return selection.merge ?? selection.commit?.path ?? selection.change ?? selection.file;
}
