/**
 * Changelists 的会话控制器（镜像 git-session 的纪律，不认识 React）：
 *  - ChangelistSession：分组元数据（changelists + assignments）的加载与
 *    CRUD/归类。加载用单调 loadToken 裁决在途应答；写操作 busy 防重入 +
 *    generation 作废在途（stop / 会话重建），成功后 refresh 重读元数据。
 *    不订 fsChanged——元数据只经本会话的动作变化，git 状态刷新不影响它。
 *  - ChangelistCommitSession：按组提交草稿（每组独立 message/error/lastHash，
 *    busy 全组共用——暂存区是仓库级的，跨组防重入）。提交顺序：先 gitStage
 *    该组全部未暂存文件，再 gitCommit(message)（已暂存的其他文件也会进提交，
 *    契约如此）；成功后刷新 GitStatusSession + ChangelistSession，失败保留
 *    message 供修改重试。
 * 全部经 useSyncExternalStore 订阅快照，bun test 用假桥直接驱动。
 */
import type { Changelist } from "./bridge/types";
import {
  DEFAULT_CHANGELIST_ID,
  DEFAULT_CHANGELIST_NAME,
  canCommitChangelist,
  groupByChangelist,
  type ChangelistApi,
} from "./changelist";
import { unstagedPaths, type GitApi } from "./git";
import type { GitStatusSession } from "./git-session";

function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

// --- 分组元数据（加载 + CRUD/归类） --------------------------------------------

export interface ChangelistSnapshot {
  phase: "loading" | "ready" | "error";
  changelists: Changelist[];
  /** absPath → clId；未归类文件无键（归 default） */
  assignments: Record<string, string>;
  /** CRUD/归类写操作在途（防重入） */
  busy: boolean;
  /** 最近一次加载/写操作的错误（新动作发起或成功加载时清除） */
  error: string | null;
  /** 每次成功加载递增（渲染面据此感知分组/归类可能变了） */
  token: number;
}

export const INITIAL_CHANGELIST_SNAPSHOT: ChangelistSnapshot = {
  phase: "loading",
  changelists: [{ id: DEFAULT_CHANGELIST_ID, name: DEFAULT_CHANGELIST_NAME }],
  assignments: {},
  busy: false,
  error: null,
  token: 0,
};

/**
 * 分组元数据会话：start 首次加载；CRUD/归类成功后 refresh 重读（宿主是
 * 唯一事实源，不做乐观更新）。加载失败保留旧数据（分组宁可暂旧也不闪没），
 * phase=error 供面板重试。stop 作废在途应答（root 切换 / 卸载）。
 */
export class ChangelistSession {
  private snapshot: ChangelistSnapshot = INITIAL_CHANGELIST_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private loadToken = 0;
  private generation = 0;
  private running = false;

  constructor(private readonly api: ChangelistApi) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ChangelistSnapshot => this.snapshot;

  /** 挂载：首次加载。构造无副作用，StrictMode 安全 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.refresh();
  }

  /** 卸载：作废在途加载与写操作应答 */
  stop(): void {
    this.running = false;
    this.loadToken += 1;
    this.generation += 1;
  }

  /** （重）加载：token 作废在途应答，最新发起的裁决 */
  refresh(): void {
    if (!this.running) return;
    const token = ++this.loadToken;
    this.api
      .list()
      .then(({ changelists, assignments }) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "ready", changelists, assignments, error: null, token: this.snapshot.token + 1 });
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "error", error: errorMessage(failure) });
      });
  }

  /** 新建分组：name trim 非空在前端把关（空名不发 RPC） */
  async create(name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) {
      this.emit({ error: "分组名称不能为空" });
      return;
    }
    await this.run(() => this.api.create(trimmed));
  }

  /** 重命名（含 default 可改名）：name trim 非空在前端把关 */
  async rename(id: string, name: string): Promise<void> {
    const trimmed = name.trim();
    if (!trimmed) {
      this.emit({ error: "分组名称不能为空" });
      return;
    }
    await this.run(() => this.api.rename(id, trimmed));
  }

  /** 删除分组：default 不可删在前端把关（其文件归 default 由宿主负责） */
  async remove(id: string): Promise<void> {
    if (id === DEFAULT_CHANGELIST_ID) {
      this.emit({ error: "默认分组不可删除" });
      return;
    }
    await this.run(() => this.api.remove(id));
  }

  /** 归类文件到分组（changelistId="default" 即取消归类）；空 path 不发请求 */
  async assign(path: string, changelistId: string): Promise<void> {
    if (!path) return;
    await this.run(() => this.api.assign(path, changelistId));
  }

  /** CRUD/归类共用跑道：busy 防重入，成功后重读元数据，失败落错误 */
  private async run(action: () => Promise<unknown>): Promise<void> {
    if (!this.running || this.snapshot.busy) return;
    const generation = this.generation;
    this.emit({ busy: true, error: null });
    try {
      await action();
      if (generation !== this.generation) return;
      this.emit({ busy: false });
      this.refresh();
    } catch (failure: unknown) {
      if (generation !== this.generation) return;
      this.emit({ busy: false, error: errorMessage(failure) });
    }
  }

  private emit(patch: Partial<ChangelistSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}

// --- 按组提交（每组草稿 + 全组共用 busy） --------------------------------------

export interface ChangelistCommitDraft {
  /** 提交信息草稿（失败保留，成功清空） */
  message: string;
  /** 该组最近一次提交的错误（新提交发起时清除） */
  error: string | null;
  /** 该组最近一次成功提交的新 hash（成功提示；新提交发起时清除） */
  lastHash: string | null;
}

export const EMPTY_CHANGELIST_DRAFT: ChangelistCommitDraft = { message: "", error: null, lastHash: null };

export interface ChangelistCommitSnapshot {
  /** 每组提交草稿（key = changelist id；无键的组用 EMPTY_CHANGELIST_DRAFT） */
  drafts: Record<string, ChangelistCommitDraft>;
  /** 提交在途（stage→commit 全程；全组共用——暂存区是仓库级的，跨组防重入） */
  busy: boolean;
}

export const INITIAL_CL_COMMIT_SNAPSHOT: ChangelistCommitSnapshot = { drafts: {}, busy: false };

/**
 * 按组提交会话：不订 fsChanged（写操作由用户显式发起）。提交顺序纪律：
 * 先 gitStage 该组全部未暂存文件（全已暂存则跳过 stage），再 gitCommit。
 * 注意暂存区是仓库级的——其他组已暂存的改动也会一并进提交（宿主契约无
 * 部分提交，本期边界）。成功后刷新 GitStatusSession + ChangelistSession
 * （提交掉的文件从变更列表消失，分组面板重组）；失败保留 message。
 * stop 作废在途应答（root 切换 / 卸载），草稿随会话一起丢弃。
 */
export class ChangelistCommitSession {
  private snapshot: ChangelistCommitSnapshot = INITIAL_CL_COMMIT_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private generation = 0;

  constructor(
    private readonly api: GitApi,
    private readonly status: GitStatusSession,
    private readonly changelists: ChangelistSession,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ChangelistCommitSnapshot => this.snapshot;

  setMessage(changelistId: string, message: string): void {
    this.patchDraft(changelistId, { message });
  }

  /** 按组提交：空 message / 空分组在前端拒绝（不发 RPC）；busy 跨组防重入 */
  async commit(changelistId: string): Promise<void> {
    if (this.snapshot.busy) return;
    const draft = this.snapshot.drafts[changelistId] ?? EMPTY_CHANGELIST_DRAFT;
    const message = draft.message.trim();
    if (!message) {
      this.patchDraft(changelistId, { error: "提交信息不能为空", lastHash: null });
      return;
    }
    const meta = this.changelists.getSnapshot();
    const group = groupByChangelist(this.status.getSnapshot().files, meta.changelists, meta.assignments).find(
      (one) => one.id === changelistId,
    );
    const files = group?.files ?? [];
    if (!canCommitChangelist(files, message)) {
      this.patchDraft(changelistId, { error: "该分组没有变更", lastHash: null });
      return;
    }
    const generation = this.generation;
    this.emit({
      busy: true,
      drafts: { ...this.snapshot.drafts, [changelistId]: { ...draft, error: null, lastHash: null } },
    });
    try {
      // 顺序纪律：先补齐该组的暂存（只 stage 未暂存文件），再提交
      const paths = unstagedPaths(files);
      if (paths.length > 0) await this.api.stage(paths);
      const hash = await this.api.commit(message);
      if (generation !== this.generation) return;
      this.emit({
        busy: false,
        drafts: { ...this.snapshot.drafts, [changelistId]: { message: "", error: null, lastHash: hash } },
      });
      this.status.refresh();
      this.changelists.refresh();
    } catch (failure: unknown) {
      if (generation !== this.generation) return;
      const current = this.snapshot.drafts[changelistId] ?? EMPTY_CHANGELIST_DRAFT;
      this.emit({
        busy: false,
        drafts: { ...this.snapshot.drafts, [changelistId]: { ...current, error: errorMessage(failure) } },
      });
    }
  }

  /** 作废在途应答（会话重建 / 卸载）；草稿随会话一起丢弃 */
  stop(): void {
    this.generation += 1;
  }

  private patchDraft(changelistId: string, patch: Partial<ChangelistCommitDraft>): void {
    const draft = this.snapshot.drafts[changelistId] ?? EMPTY_CHANGELIST_DRAFT;
    this.emit({ drafts: { ...this.snapshot.drafts, [changelistId]: { ...draft, ...patch } } });
  }

  private emit(patch: Partial<ChangelistCommitSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
