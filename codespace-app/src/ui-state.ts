/**
 * 会内 UI 态的序列化 / 恢复（纯函数，不认识 React / 桥，bun test 直接测）。
 *
 * 背景：宿主 WebEngineView hide 即卸载——切走再回，页面整个重载、React 态
 * 归零。桥常驻视图 Loader 外，uiState 属性（QString）在会内一直活着；页面
 * 状态变更防抖写桥，重载后读回恢复 selection / expanded / sideTab。
 *
 * 消毒纪律（restoreUiState）：寄存串是不可信输入——非法 JSON / root 不符
 * 一律 null（fresh 启动）；expanded 过滤 root 沙箱并去重；selection 四态
 * 互斥按 merge > commit > change > file 优先级取一（commit 缺 hash 丢弃）；
 * sideTab 非法回 files。恢复结果保证可直接喂给 App 的既有路由。
 */
import type { GitCommit } from "./bridge/types";
import { EMPTY_SELECTION, selectChange, selectCommit, selectFile, selectMerge, type Selection } from "./selection";

export type SideTab = "files" | "changes" | "history" | "search";

const SIDE_TABS: readonly SideTab[] = ["files", "changes", "history", "search"];

/** 寄存的完整 UI 态（root 是对账键：root 换了寄存即作废） */
export interface UiState {
  root: string;
  /** 已展开目录（含 root），绝对路径 */
  expanded: string[];
  selection: Selection;
  sideTab: SideTab;
}

/** 路径是否在 root 沙箱内（含 root 自身；POSIX 前缀按段边界判） */
function inSandbox(path: string, root: string): boolean {
  if (path === root) return true;
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return path.startsWith(prefix);
}

/** 当前 UI 态 → 寄存 JSON（expanded 去重排序，输出稳定） */
export function serializeUiState(input: {
  root: string;
  expanded: Iterable<string>;
  selection: Selection;
  sideTab: SideTab;
}): string {
  const state: UiState = {
    root: input.root,
    expanded: [...new Set(input.expanded)].sort(),
    selection: input.selection,
    sideTab: input.sideTab,
  };
  return JSON.stringify(state);
}

/** 沙箱内的非空字符串路径，否则 null */
function sandboxPath(raw: unknown, root: string): string | null {
  return typeof raw === "string" && raw !== "" && inSandbox(raw, root) ? raw : null;
}

/** 提交选择消毒：hash 必须是非空字符串（缺失即丢弃整条 commit 选择）；
 * path 允许空串（仓库级历史），非空须在沙箱内。其余字段缺省归一化 */
function sanitizeCommit(raw: unknown, root: string): { path: string; commit: GitCommit } | null {
  if (!raw || typeof raw !== "object") return null;
  const record = raw as Record<string, unknown>;
  const commitRaw = record.commit;
  if (!commitRaw || typeof commitRaw !== "object") return null;
  const commitRecord = commitRaw as Record<string, unknown>;
  const hash = commitRecord.hash;
  if (typeof hash !== "string" || hash === "") return null;
  const path = typeof record.path === "string" ? record.path : "";
  if (path !== "" && !inSandbox(path, root)) return null;
  const commit: GitCommit = {
    hash,
    author: typeof commitRecord.author === "string" ? commitRecord.author : "",
    date: typeof commitRecord.date === "string" ? commitRecord.date : "",
    subject: typeof commitRecord.subject === "string" ? commitRecord.subject : "",
    parents: Array.isArray(commitRecord.parents)
      ? commitRecord.parents.filter((one): one is string => typeof one === "string")
      : [],
    refs: typeof commitRecord.refs === "string" ? commitRecord.refs : "",
  };
  return { path, commit };
}

/** selection 消毒：四态互斥，按主区路由优先级 merge > commit > change > file
 * 取一；都不合法回空态（经 select* 构造，保证互斥不变量） */
function sanitizeSelection(raw: unknown, root: string): Selection {
  if (!raw || typeof raw !== "object") return EMPTY_SELECTION;
  const record = raw as Record<string, unknown>;
  const merge = sandboxPath(record.merge, root);
  if (merge) return selectMerge(merge);
  const commit = sanitizeCommit(record.commit, root);
  if (commit) return selectCommit(commit.path, commit.commit);
  const change = sandboxPath(record.change, root);
  if (change) return selectChange(change);
  const file = sandboxPath(record.file, root);
  if (file) return selectFile(file);
  return EMPTY_SELECTION;
}

/**
 * 寄存 JSON → UI 态；null = fresh 启动（空串 / 非法 JSON / 形状不对 /
 * root 不符）。expanded 过滤沙箱去重且恒含 root；sideTab 非法回 files。
 */
export function restoreUiState(json: string, root: string): UiState | null {
  if (!json) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  if (record.root !== root) return null;
  const expanded = new Set<string>([root]);
  if (Array.isArray(record.expanded)) {
    for (const one of record.expanded) {
      const path = sandboxPath(one, root);
      if (path) expanded.add(path);
    }
  }
  const sideTab = SIDE_TABS.includes(record.sideTab as SideTab) ? (record.sideTab as SideTab) : "files";
  return {
    root,
    expanded: [...expanded],
    selection: sanitizeSelection(record.selection, root),
    sideTab,
  };
}

/** 防抖写桥的句柄 */
export interface UiStateWriter {
  /** 记一笔待写值（trailing debounce：delayMs 内的连续写只落最后一笔） */
  write(json: string): void;
  /** 立即落地待写值（无待写则 no-op）——pagehide / hidden / cleanup 兜底 */
  flush(): void;
  /** 撤定时器弃待写值（不落地）；此后 write 仍可复用 */
  dispose(): void;
}

/** 定时器注入位（测试用手动时钟；缺省走全局 setTimeout/clearTimeout） */
export interface WriterTimers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const defaultTimers: WriterTimers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/**
 * trailing debounce 写桥器：write 记值并重置计时，到点只写最后一笔；
 * flush 把待写值立即落地（hide 即卸载时定时器不跑，最后一批靠 flush）。
 */
export function createUiStateWriter(
  report: (json: string) => void,
  delayMs = 250,
  timers: WriterTimers = defaultTimers,
): UiStateWriter {
  let pending: string | null = null;
  let handle: unknown = null;
  const cancel = () => {
    if (handle !== null) {
      timers.clear(handle);
      handle = null;
    }
  };
  const land = () => {
    if (pending === null) return;
    const json = pending;
    pending = null;
    report(json);
  };
  return {
    write: (json) => {
      pending = json;
      cancel();
      handle = timers.set(() => {
        handle = null;
        land();
      }, delayMs);
    },
    flush: () => {
      cancel();
      land();
    },
    dispose: () => {
      cancel();
      pending = null;
    },
  };
}
