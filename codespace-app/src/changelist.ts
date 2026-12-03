/**
 * Changelists 的数据层：ChangelistApi（RPC 之上的类型化封装，与 git.ts 同纪律）
 * 与纯函数辅助（default 归一化、归类查表、按分组重组变更、按组提交启用条件）。
 * changelists 是应用层变更组织元数据（IDEA 式分组，非 git 概念），宿主
 * ChangelistStore per-project JSON 持久化；default 分组恒在，未归类文件归 default。
 * 纯函数不碰 React / 桥，bun test 直接测。
 */
import type { Rpc } from "./bridge/rpc";
import type { Changelist, GitFile } from "./bridge/types";
import { CHANGE_ORDER } from "./git";

// --- ChangelistApi -----------------------------------------------------------

export interface ChangelistApi {
  /** 分组列表 + 归类查表；default 恒在（应答缺 default 时防御性补齐） */
  list(): Promise<{ changelists: Changelist[]; assignments: Record<string, string> }>;
  /** 新建分组（name trim 非空由会话/宿主把关），返回新 id；失败抛 Error */
  create(name: string): Promise<string>;
  /** 重命名（含 default 可改名）；失败抛 Error */
  rename(id: string, name: string): Promise<void>;
  /** 删除分组（default 不可删；其文件归 default）；失败抛 Error */
  remove(id: string): Promise<void>;
  /** 归类文件到分组；changelistId="default" 即取消归类；失败抛 Error */
  assign(path: string, changelistId: string): Promise<void>;
}

/** ok:false 抛 Error；形状不对抛 Error（与 git.ts / fs.ts 的 checked 同语义） */
function checked(result: unknown, method: string): Record<string, unknown> {
  if (!result || typeof result !== "object") throw new Error(`${method}：应答形状不对`);
  const record = result as Record<string, unknown>;
  if (record.ok === false) throw new Error(String(record.error ?? "未知错误"));
  if (record.ok !== true) throw new Error(`${method}：应答缺少 ok 字段`);
  return record;
}

export function createChangelistApi(rpc: Rpc): ChangelistApi {
  return {
    async list() {
      const result = checked(await rpc.request("changelists", {}), "changelists");
      // 防御性过滤：id/name 必须是字符串；重复 id 先到先得；default 恒在
      const seen = new Set<string>();
      const raw = Array.isArray(result.changelists) ? (result.changelists as Changelist[]) : [];
      const changelists = raw.filter((cl) => {
        if (!cl || typeof cl.id !== "string" || !cl.id || typeof cl.name !== "string") return false;
        if (seen.has(cl.id)) return false;
        seen.add(cl.id);
        return true;
      });
      const assignments: Record<string, string> = {};
      if (result.assignments && typeof result.assignments === "object") {
        for (const [path, id] of Object.entries(result.assignments as Record<string, unknown>)) {
          if (typeof id === "string" && id) assignments[path] = id;
        }
      }
      return { changelists: normalizeChangelists(changelists), assignments };
    },
    async create(name) {
      const result = checked(await rpc.request("changelistCreate", { name }), "changelistCreate");
      if (typeof result.id !== "string" || !result.id) throw new Error("changelistCreate：应答缺少 id");
      return result.id;
    },
    async rename(id, name) {
      checked(await rpc.request("changelistRename", { id, name }), "changelistRename");
    },
    async remove(id) {
      checked(await rpc.request("changelistDelete", { id }), "changelistDelete");
    },
    async assign(path, changelistId) {
      checked(await rpc.request("changelistAssign", { path, changelistId }), "changelistAssign");
    },
  };
}

// --- 纯函数（分组 / 归类 / 提交启用条件） --------------------------------------

export const DEFAULT_CHANGELIST_ID = "default";
export const DEFAULT_CHANGELIST_NAME = "Changes";

/** default 恒在且排最前（未归类文件的主分组）；其余保持宿主给的顺序；
 * 重复 id 先到先得（防御异常应答） */
export function normalizeChangelists(changelists: readonly Changelist[]): Changelist[] {
  const seen = new Set<string>();
  const rest: Changelist[] = [];
  let defaultCl: Changelist | null = null;
  for (const cl of changelists) {
    if (seen.has(cl.id)) continue;
    seen.add(cl.id);
    if (cl.id === DEFAULT_CHANGELIST_ID) defaultCl = cl;
    else rest.push(cl);
  }
  return [defaultCl ?? { id: DEFAULT_CHANGELIST_ID, name: DEFAULT_CHANGELIST_NAME }, ...rest];
}

/** 文件的归类目标：无归类键 → default */
export function changelistIdOf(path: string, assignments: Record<string, string>): string {
  return assignments[path] ?? DEFAULT_CHANGELIST_ID;
}

export interface ChangelistGroup {
  id: string;
  name: string;
  isDefault: boolean;
  files: GitFile[];
}

/**
 * 变更面板的主分组：按 changelist 重组 files（default 最前，恒定显示；
 * 空分组也保留——CRUD 菜单要有落点）。归类键指向不存在的分组 → 归 default
 * （宿主删除分组会清键，这里防御旧快照）。组内按 CHANGE_ORDER 状态序 +
 * 路径序排序（与 groupChanges 同纪律，供组内再按 status 分小节）。
 */
export function groupByChangelist(
  files: readonly GitFile[],
  changelists: readonly Changelist[],
  assignments: Record<string, string>,
): ChangelistGroup[] {
  const ordered = normalizeChangelists(changelists);
  const buckets = new Map<string, GitFile[]>(ordered.map((cl) => [cl.id, []]));
  for (const file of files) {
    const id = changelistIdOf(file.path, assignments);
    (buckets.get(id) ?? buckets.get(DEFAULT_CHANGELIST_ID)!).push(file);
  }
  const rank = new Map(CHANGE_ORDER.map((status, index) => [status, index]));
  return ordered.map((cl) => ({
    id: cl.id,
    name: cl.name,
    isDefault: cl.id === DEFAULT_CHANGELIST_ID,
    files: buckets.get(cl.id)!.sort((a, b) => {
      const byStatus = (rank.get(a.status) ?? 0) - (rank.get(b.status) ?? 0);
      if (byStatus !== 0) return byStatus;
      return a.path < b.path ? -1 : a.path > b.path ? 1 : 0;
    }),
  }));
}

/** 按组提交启用条件：该组有文件 AND message trim 非空（不要求暂存）。
 * 提交走 gitCommitPaths(message, 该组全部文件路径)：仅提交本组文件的
 * 工作树内容，其他组已暂存改动保留（严格隔离，见 ChangelistCommitSession） */
export function canCommitChangelist(files: readonly GitFile[], message: string): boolean {
  return files.length > 0 && message.trim().length > 0;
}
