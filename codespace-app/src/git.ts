/**
 * Git 视图的数据层：GitApi（RPC 之上的类型化封装，与 fs.ts 同纪律）
 * 与纯函数辅助（徽标映射、目录聚合、变更分组、unified diff 解析、相对日期、
 * 暂存/提交启用条件）。读五件套 + 写三件套（stage/unstage/commit，仅暂存区
 * 与提交，不丢弃工作树改动）。纯函数不碰 React / 桥，bun test 直接测。
 * diff 解析是 clean-room 自实现。
 */
import type { Rpc } from "./bridge/rpc";
import type { GitBlameLine, GitCommit, GitFile, GitFileStatus, GitStatusOk } from "./bridge/types";
import { parentPath } from "./tree";

// --- GitApi ----------------------------------------------------------------

export interface GitApi {
  /** 仓库状态；非仓库 resolve {ok:true,isRepo:false}（不是错误） */
  status(): Promise<GitStatusOk>;
  /** unified diff 文本；staged=true 走 --cached；未跟踪文件为空串 */
  diff(path: string, staged: boolean): Promise<string>;
  /** path 空 = 仓库 log，非空 = 文件历史；新仓库无提交 = 空数组 */
  log(path: string, limit?: number): Promise<GitCommit[]>;
  /** 逐行提交信息（1-based）；未跟踪 / 无提交 = 空数组 */
  blame(path: string): Promise<GitBlameLine[]>;
  /** 某提交对某文件的 unified diff；非法 hash 抛 Error */
  show(path: string, hash: string): Promise<string>;
  /** 暂存（git add -- paths）：仅暂存区；失败抛 Error */
  stage(paths: string[]): Promise<void>;
  /** 取消暂存（git restore --staged）：不碰工作树内容；失败抛 Error */
  unstage(paths: string[]): Promise<void>;
  /** 提交已暂存改动，返回新提交 hash；空 message / 无暂存宿主拒绝（抛 Error） */
  commit(message: string): Promise<string>;
}

const GIT_STATUSES: readonly GitFileStatus[] = ["modified", "untracked", "added", "deleted", "renamed", "conflicted"];

/** ok:false 抛 Error；形状不对抛 Error（与 fs.ts 的 checked 同语义） */
function checked(result: unknown, method: string): Record<string, unknown> {
  if (!result || typeof result !== "object") throw new Error(`${method}：应答形状不对`);
  const record = result as Record<string, unknown>;
  if (record.ok === false) throw new Error(String(record.error ?? "未知错误"));
  if (record.ok !== true) throw new Error(`${method}：应答缺少 ok 字段`);
  return record;
}

export function createGitApi(rpc: Rpc): GitApi {
  return {
    async status() {
      const result = checked(await rpc.request("gitStatus", {}), "gitStatus");
      if (result.isRepo !== true) return { ok: true, isRepo: false };
      const files = Array.isArray(result.files)
        ? (result.files as GitFile[]).filter(
            (file) => file && typeof file.path === "string" && GIT_STATUSES.includes(file.status),
          )
        : [];
      return {
        ok: true,
        isRepo: true,
        branch: String(result.branch ?? ""),
        repoTop: String(result.repoTop ?? ""),
        files,
      };
    },
    async diff(path, staged) {
      const result = checked(await rpc.request("gitDiff", { path, staged }), "gitDiff");
      return String(result.diff ?? "");
    },
    async log(path, limit = 100) {
      const result = checked(await rpc.request("gitLog", { path, limit }), "gitLog");
      const commits = Array.isArray(result.commits) ? (result.commits as GitCommit[]) : [];
      // 归一化 DAG 字段：旧宿主 / 异常应答缺 parents/refs 时补空值，
      // 泳道算法与 refs 解析拿到的永远是契约形状
      return commits.map((commit) => ({
        ...commit,
        parents: Array.isArray(commit.parents) ? commit.parents.filter((one) => typeof one === "string") : [],
        refs: typeof commit.refs === "string" ? commit.refs : "",
      }));
    },
    async blame(path) {
      const result = checked(await rpc.request("gitBlame", { path }), "gitBlame");
      if (!Array.isArray(result.lines)) return [];
      // 防御性过滤：line 必须是 1-based 整数，hash/author/date/summary 是字符串
      return (result.lines as GitBlameLine[]).filter(
        (line) =>
          line &&
          Number.isInteger(line.line) &&
          line.line >= 1 &&
          typeof line.hash === "string" &&
          typeof line.author === "string" &&
          typeof line.date === "string" &&
          typeof line.summary === "string",
      );
    },
    async show(path, hash) {
      const result = checked(await rpc.request("gitShow", { path, hash }), "gitShow");
      return String(result.diff ?? "");
    },
    async stage(paths) {
      checked(await rpc.request("gitStage", { paths }), "gitStage");
    },
    async unstage(paths) {
      checked(await rpc.request("gitUnstage", { paths }), "gitUnstage");
    },
    async commit(message) {
      const result = checked(await rpc.request("gitCommit", { message }), "gitCommit");
      if (typeof result.hash !== "string" || !result.hash) throw new Error("gitCommit：应答缺少 hash");
      return result.hash;
    },
  };
}

// --- 徽标与聚合 --------------------------------------------------------------

/** 状态的展示元数据：单字母徽标 + 中文说明（title / aria） */
export const STATUS_META: Record<GitFileStatus, { letter: string; label: string }> = {
  modified: { letter: "M", label: "已修改" },
  untracked: { letter: "U", label: "未跟踪" },
  added: { letter: "A", label: "已新增" },
  deleted: { letter: "D", label: "已删除" },
  renamed: { letter: "R", label: "已重命名" },
  conflicted: { letter: "!", label: "冲突" },
};

/** 绝对路径 → 状态（文件树徽标的查表） */
/** path 是否在 root 子树内（含 root 本身）：git 仓库根可能大于 codespace 根，
 * 变更面板只列 root 内可 diff 的文件，与宿主 resolveInside 沙箱一致（D-2） */
export function isWithinRoot(path: string, root: string): boolean {
  if (!root) return true;
  const base = root.endsWith("/") ? root : root + "/";
  return path === root || path.startsWith(base);
}

export function statusByPath(files: GitFile[]): Map<string, GitFileStatus> {
  const out = new Map<string, GitFileStatus>();
  for (const file of files) out.set(file.path, file.status);
  return out;
}

/** 含改动文件的全部祖先目录（到 "/" 为止）：目录行的「含改动」聚合标记 */
export function dirtyDirs(files: GitFile[]): Set<string> {
  const out = new Set<string>();
  for (const file of files) {
    let dir = parentPath(file.path);
    while (!out.has(dir)) {
      out.add(dir);
      if (dir === "/") break;
      dir = parentPath(dir);
    }
  }
  return out;
}

// --- 变更分组 ----------------------------------------------------------------

/** 变更面板的分组顺序：冲突最醒目，未跟踪垫底 */
export const CHANGE_ORDER: readonly GitFileStatus[] = [
  "conflicted",
  "deleted",
  "renamed",
  "modified",
  "added",
  "untracked",
];

export interface ChangeGroup {
  status: GitFileStatus;
  files: GitFile[];
}

/** 按状态分组（CHANGE_ORDER 序），组内按路径排序；stagedOnly 过滤出已暂存 */
export function groupChanges(files: GitFile[], stagedOnly: boolean): ChangeGroup[] {
  const source = stagedOnly ? files.filter((file) => file.staged) : files;
  const out: ChangeGroup[] = [];
  for (const status of CHANGE_ORDER) {
    const group = source.filter((file) => file.status === status).sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
    if (group.length > 0) out.push({ status, files: group });
  }
  return out;
}

// --- 暂存 / 提交（写侧纯函数） ------------------------------------------------

/** 工作树侧是否还有未暂存改动：porcelain Y 位非空（untracked 的 "?" 也算） */
export function hasWorktreeChange(file: GitFile): boolean {
  return file.worktree !== " " && file.worktree !== "";
}

/** 「全部暂存」的目标路径：所有工作树侧有未暂存改动的文件 */
export function unstagedPaths(files: GitFile[]): string[] {
  return files.filter(hasWorktreeChange).map((file) => file.path);
}

/** 已暂存文件数（提交框的「提交 N 个暂存改动」） */
export function stagedCount(files: GitFile[]): number {
  return files.filter((file) => file.staged).length;
}

/** 提交按钮启用条件：有已暂存文件 AND message trim 非空（安全边界） */
export function canCommit(files: GitFile[], message: string): boolean {
  return message.trim().length > 0 && files.some((file) => file.staged);
}

// --- 分支 / 提交展示 ----------------------------------------------------------

/** detached HEAD 时宿主给空串 → 显示「(detached)」 */
export function branchLabel(branch: string): string {
  return branch || "(detached)";
}

export function shortHash(hash: string): string {
  return hash.slice(0, 7);
}

/** ISO 日期 → 中文相对时间；解析失败退回日期原文（截前 10 位） */
export function relativeDate(iso: string, now = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso.slice(0, 10);
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return "刚刚";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes} 分钟前`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} 小时前`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

// --- blame 展示辅助（纯函数，gutter 与测试共用） ------------------------------

/** 未提交行的哨兵 hash（git blame 对 worktree 新增行给全零 hash） */
export function isUncommittedHash(hash: string): boolean {
  return /^0+$/.test(hash);
}

/** 作者缩写（gutter 窄列）：CJK 取姓（首字）；拉丁取前两个词首字母大写；
 * 单词取前两位；空名给 "?" */
export function authorAbbr(author: string): string {
  const name = author.trim();
  if (!name) return "?";
  if (/^[\u3400-\u9fff\uf900-\ufaff\u3040-\u30ff\uac00-\ud7af]/.test(name)) return name.charAt(0);
  const words = name.split(/\s+/).filter(Boolean);
  if (words.length >= 2) return (words[0]!.charAt(0) + words[1]!.charAt(0)).toUpperCase();
  return name.slice(0, 2).toUpperCase();
}

/** blame 行 → 按行号索引的查表（1-based line → 数组下标 line-1）；
 * 越界 / 非法行号丢弃，重复行号后者胜；缺行（worktree 新增）为 null */
export function blameByLine(lines: readonly GitBlameLine[], lineCount: number): (GitBlameLine | null)[] {
  const out: (GitBlameLine | null)[] = new Array<GitBlameLine | null>(Math.max(0, lineCount)).fill(null);
  for (const line of lines) {
    if (!Number.isInteger(line.line) || line.line < 1 || line.line > lineCount) continue;
    out[line.line - 1] = line;
  }
  return out;
}

/** hover tooltip 文本：summary + author + 日期（相对）+ 短 hash；未提交行专门提示 */
export function blameTooltip(line: GitBlameLine, now = Date.now()): string {
  if (isUncommittedHash(line.hash)) return "未提交的更改";
  return `${line.summary}\n${line.author} · ${relativeDate(line.date, now)} · ${shortHash(line.hash)}`;
}

// --- unified diff 解析（clean-room） ------------------------------------------

export type DiffLineKind = "meta" | "hunk" | "add" | "del" | "context" | "note";

export interface DiffLine {
  kind: DiffLineKind;
  /** add/del/context 是剥掉前缀的内容；meta/hunk/note 是原始行 */
  text: string;
  /** 旧文件行号（add/meta/hunk/note 为 null） */
  oldLine: number | null;
  /** 新文件行号（del/meta/hunk/note 为 null） */
  newLine: number | null;
}

const HUNK_HEADER = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;

/**
 * 解析 `git diff --no-color` 的 unified diff。hunk 外的一切（diff --git /
 * index / --- / +++ / mode / rename …）归 meta；hunk 内按首字符分流
 * +/-/空格/反斜杠（"\ No newline at end of file" 归 note，不推行号）。
 * 行号从 hunk 头起算：context 双推、add 推新、del 推旧。
 */
export function parseUnifiedDiff(diff: string): DiffLine[] {
  if (!diff) return [];
  const lines = diff.split("\n");
  // 末尾换行产生的空尾巴不是 diff 行
  if (lines[lines.length - 1] === "") lines.pop();
  const out: DiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith("diff --git ")) {
      inHunk = false;
      out.push({ kind: "meta", text: line, oldLine: null, newLine: null });
      continue;
    }
    const hunk = HUNK_HEADER.exec(line);
    if (hunk) {
      inHunk = true;
      oldLine = Number(hunk[1]);
      newLine = Number(hunk[2]);
      out.push({ kind: "hunk", text: line, oldLine: null, newLine: null });
      continue;
    }
    if (!inHunk) {
      out.push({ kind: "meta", text: line, oldLine: null, newLine: null });
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ kind: "add", text: line.slice(1), oldLine: null, newLine });
      newLine += 1;
    } else if (line.startsWith("-")) {
      out.push({ kind: "del", text: line.slice(1), oldLine, newLine: null });
      oldLine += 1;
    } else if (line.startsWith("\\")) {
      out.push({ kind: "note", text: line, oldLine: null, newLine: null });
    } else {
      // context：正常以空格开头；防御性接受空行（有些工具会剥尾随空格）
      out.push({ kind: "context", text: line.startsWith(" ") ? line.slice(1) : line, oldLine, newLine });
      oldLine += 1;
      newLine += 1;
    }
  }
  return out;
}
