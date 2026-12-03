/**
 * 交互式 rebase 的纯函数（bun test 直测，不碰 React / 桥）：
 *  - headChain：从 HEAD 沿第一父链取最近 N 条提交（仓库级 log 是 --all 的
 *    DAG，rebase 只能作用在 HEAD 的线性祖先上；merge 提交按默认 rebase 语义
 *    平铺为 pick）。找不到 HEAD（异常应答）→ 空数组，入口不展示。
 *  - initialRebaseEntries / moveRebaseEntry：面板行（新→旧展示）与排序。
 *  - buildRebaseTodo：todo 按执行序 = 展示序反转（最旧在前），形如
 *    "pick <hash> subj"，透传宿主 gitRebase。
 *  - rebaseTodoError：前端把关（全 drop / 首个保留提交非 pick → 拒绝）。
 *  - rebaseBase：base = 链上最旧提交的父 hash（按原始链算，与用户排序无关
 *    ——rebase 把整段提交重放到 base 之上）；根提交无父 → 错误（不支持 --root）。
 */
import type { GitCommit } from "./bridge/types";

export type RebaseAction = "pick" | "squash" | "fixup" | "drop";

export const REBASE_ACTIONS: readonly RebaseAction[] = ["pick", "squash", "fixup", "drop"];

/** action 下拉的中文说明 */
export const REBASE_ACTION_LABELS: Record<RebaseAction, string> = {
  pick: "pick（保留）",
  squash: "squash（并入上一条，合并消息）",
  fixup: "fixup（并入上一条，弃消息）",
  drop: "drop（丢弃）",
};

export interface RebaseEntry {
  hash: string;
  subject: string;
  action: RebaseAction;
}

/** refs 原始串里是否挂 HEAD（"HEAD -> main" 或 detached 的裸 "HEAD"） */
function isHead(refs: string): boolean {
  return refs.split(", ").some((entry) => entry === "HEAD" || entry.startsWith("HEAD -> "));
}

/** 从 HEAD 沿第一父链取最近 limit 条（新→旧）；父不在列表（浅 log）即止 */
export function headChain(commits: readonly GitCommit[], limit = 10): GitCommit[] {
  if (limit <= 0) return [];
  const head = commits.find((commit) => isHead(commit.refs));
  if (!head) return [];
  const byHash = new Map(commits.map((commit) => [commit.hash, commit]));
  const out: GitCommit[] = [];
  const seen = new Set<string>();
  let current: GitCommit | undefined = head;
  while (current && out.length < limit && !seen.has(current.hash)) {
    seen.add(current.hash);
    out.push(current);
    const parent: string | undefined = current.parents[0];
    current = parent ? byHash.get(parent) : undefined;
  }
  return out;
}

/** 面板初始行：链上每提交默认 pick（展示序新→旧） */
export function initialRebaseEntries(commits: readonly GitCommit[], limit = 10): RebaseEntry[] {
  return headChain(commits, limit).map((commit) => ({ hash: commit.hash, subject: commit.subject, action: "pick" }));
}

/** 上移/下移一行（delta ±1）；越界 no-op 返回原数组（引用不变，免重渲染） */
export function moveRebaseEntry(entries: RebaseEntry[], index: number, delta: number): RebaseEntry[] {
  const target = index + delta;
  if (index < 0 || index >= entries.length || target < 0 || target >= entries.length) return entries;
  const out = [...entries];
  const [moved] = out.splice(index, 1);
  out.splice(target, 0, moved!);
  return out;
}

/** todo 前端把关：全 drop / 首个保留提交非 pick（squash/fixup 需要前置 pick） */
export function rebaseTodoError(entries: readonly RebaseEntry[]): string | null {
  if (entries.length === 0) return "没有可 rebase 的提交";
  const kept = entries.filter((entry) => entry.action !== "drop");
  if (kept.length === 0) return "不能丢弃全部提交";
  if (kept[0]!.action !== "pick") return "第一条保留的提交必须是 pick（squash/fixup 需要前置 pick）";
  return null;
}

/** base 裁决：原始链（新→旧）最旧提交的父 hash；根提交无父 → 错误。
 * 按原始链算而非展示序——用户排序只改重放顺序，不改 base */
export function rebaseBase(chain: readonly GitCommit[]): { base: string } | { error: string } {
  const oldest = chain[chain.length - 1];
  if (!oldest) return { error: "没有可 rebase 的提交" };
  const parent = oldest.parents[0];
  if (!parent) return { error: "范围包含根提交，无法 rebase（不支持 --root）" };
  return { base: parent };
}

/** todo 构造：展示序（新→旧）反转为执行序（最旧在前），"action hash subject" */
export function buildRebaseTodo(entries: readonly RebaseEntry[]): string[] {
  return [...entries].reverse().map((entry) => `${entry.action} ${entry.hash} ${entry.subject}`);
}
