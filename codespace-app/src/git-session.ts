/**
 * Git 只读视图的会话控制器（镜像 preview-session 的纪律，不认识 React）：
 *  - GitStatusSession：仓库级单例。初始加载 + fsChanged 防抖刷新 gitStatus；
 *    单调 token 裁决在途应答（同路径并发只接受最新发起的，D-201 同款）。
 *  - DiffSession：一个 (path, staged) 的 diff 加载；fsChanged 命中本文件或
 *    父目录时防抖重载；statusToken 变化（暂存区可能变了）由渲染面调 reload。
 *  - HistorySession：一个 path 的提交列表（path 空 = 仓库 log）；加载一次，
 *    渲染面在 statusToken 变化 / 手动刷新时 reload。
 *  - BlameSession：一个 path 的逐行 blame；fsChanged 命中本文件 / 父目录时
 *    防抖重载（同 DiffSession）；渲染面在 statusToken 变化时 reload。
 *  - ShowSession：一个 (path, hash) 的提交 diff；提交内容不可变，加载一次，
 *    不订 fsChanged（失败由渲染面重试）。
 * 全部经 useSyncExternalStore 订阅快照，bun test 用假桥直接驱动。
 */
import type { CodespaceBridge, GitBlameLine, GitCommit, GitFile } from "./bridge/types";
import { isWithinRoot, type GitApi } from "./git";
import { parentPath } from "./tree";

function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** 防抖间隔：fsChanged 突发合并成一次刷新 */
const DEFAULT_DEBOUNCE_MS = 300;

// --- 仓库状态 ----------------------------------------------------------------

export interface GitStatusSnapshot {
  phase: "loading" | "ready" | "error";
  isRepo: boolean;
  branch: string;
  repoTop: string;
  files: GitFile[];
  error: string | null;
  /** 每次成功刷新递增：DiffView / HistoryPanel 据此感知暂存区/提交可能变了 */
  token: number;
}

export const INITIAL_GIT_SNAPSHOT: GitStatusSnapshot = {
  phase: "loading",
  isRepo: false,
  branch: "",
  repoTop: "",
  files: [],
  error: null,
  token: 0,
};

export class GitStatusSession {
  private snapshot: GitStatusSnapshot = INITIAL_GIT_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private loadToken = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private offFsChanged: (() => void) | null = null;

  constructor(
    private readonly api: GitApi,
    private readonly bridge: CodespaceBridge,
    private readonly debounceMs = DEFAULT_DEBOUNCE_MS,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): GitStatusSnapshot => this.snapshot;

  /** 挂载：订阅 fsChanged（防抖）+ 首次加载。构造无副作用，StrictMode 安全 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.offFsChanged = this.bridge.onFsChanged(() => this.schedule());
    this.refresh();
  }

  /** 卸载：退订 + 清防抖定时器 + 作废在途应答 */
  stop(): void {
    this.running = false;
    this.loadToken += 1;
    this.clearTimer();
    this.offFsChanged?.();
    this.offFsChanged = null;
  }

  /** 立即刷新（初始 / 防抖到期 / 手动重试）：取消挂起的防抖，token 裁决 */
  refresh(): void {
    if (!this.running) return;
    this.clearTimer();
    const token = ++this.loadToken;
    this.api
      .status()
      .then((result) => {
        if (!this.running || token !== this.loadToken) return;
        if (result.isRepo) {
          // 仓库根可能大于 codespace 根：只保留 root 子树内的变更，与 gitDiff
          // 沙箱一致，面板不列打不开的外部文件（D-2）
          const root = this.bridge.root;
          this.emit({
            phase: "ready",
            isRepo: true,
            branch: result.branch,
            repoTop: result.repoTop,
            files: result.files.filter((file) => isWithinRoot(file.path, root)),
            error: null,
            token: this.snapshot.token + 1,
          });
        } else {
          this.emit({
            phase: "ready",
            isRepo: false,
            branch: "",
            repoTop: "",
            files: [],
            error: null,
            token: this.snapshot.token + 1,
          });
        }
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        // 保留旧数据（徽标宁可暂旧也不闪没），面板显示错误 + 重试
        this.emit({ phase: "error", error: errorMessage(failure) });
      });
  }

  private schedule(): void {
    if (!this.running) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.refresh();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private emit(patch: Partial<GitStatusSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}

// --- diff --------------------------------------------------------------------

export interface DiffSnapshot {
  phase: "loading" | "ready" | "error";
  diff: string;
  error: string | null;
}

export class DiffSession {
  private snapshot: DiffSnapshot = { phase: "loading", diff: "", error: null };
  private readonly listeners = new Set<() => void>();
  private loadToken = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private offFsChanged: (() => void) | null = null;

  constructor(
    private readonly api: GitApi,
    private readonly bridge: CodespaceBridge,
    readonly path: string,
    readonly staged: boolean,
    private readonly debounceMs = DEFAULT_DEBOUNCE_MS,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): DiffSnapshot => this.snapshot;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.offFsChanged = this.bridge.onFsChanged((paths) => {
      // 本文件或父目录变更（删/重建）才重载；其余 fsChanged 与这份 diff 无关
      if (paths.includes(this.path) || paths.includes(parentPath(this.path))) this.schedule();
    });
    this.reload();
  }

  stop(): void {
    this.running = false;
    this.loadToken += 1;
    this.clearTimer();
    this.offFsChanged?.();
    this.offFsChanged = null;
  }

  /** （重）加载：token 作废在途应答，最新发起的裁决 */
  reload(): void {
    if (!this.running) return;
    this.clearTimer();
    const token = ++this.loadToken;
    this.api
      .diff(this.path, this.staged)
      .then((diff) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "ready", diff, error: null });
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "error", diff: "", error: errorMessage(failure) });
      });
  }

  private schedule(): void {
    if (!this.running) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.reload();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private emit(patch: Partial<DiffSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}

// --- 文件历史 ------------------------------------------------------------------

export interface HistorySnapshot {
  phase: "loading" | "ready" | "error";
  commits: GitCommit[];
  error: string | null;
}

export class HistorySession {
  private snapshot: HistorySnapshot = { phase: "loading", commits: [], error: null };
  private readonly listeners = new Set<() => void>();
  private loadToken = 0;
  private running = false;

  constructor(
    private readonly api: GitApi,
    readonly path: string,
    private readonly limit = 100,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): HistorySnapshot => this.snapshot;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.reload();
  }

  stop(): void {
    this.running = false;
    this.loadToken += 1;
  }

  reload(): void {
    if (!this.running) return;
    const token = ++this.loadToken;
    this.api
      .log(this.path, this.limit)
      .then((commits) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "ready", commits, error: null });
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "error", commits: [], error: errorMessage(failure) });
      });
  }

  private emit(patch: Partial<HistorySnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}

// --- blame ---------------------------------------------------------------------

export interface BlameSnapshot {
  phase: "loading" | "ready" | "error";
  lines: GitBlameLine[];
  error: string | null;
}

export const INITIAL_BLAME_SNAPSHOT: BlameSnapshot = { phase: "loading", lines: [], error: null };

/** 一个 path 的逐行 blame：fsChanged 命中本文件/父目录防抖重载；token 裁决 */
export class BlameSession {
  private snapshot: BlameSnapshot = INITIAL_BLAME_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private loadToken = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private offFsChanged: (() => void) | null = null;

  constructor(
    private readonly api: GitApi,
    private readonly bridge: CodespaceBridge,
    readonly path: string,
    private readonly debounceMs = DEFAULT_DEBOUNCE_MS,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): BlameSnapshot => this.snapshot;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.offFsChanged = this.bridge.onFsChanged((paths) => {
      // 本文件或父目录变更（删/重建）才重载；其余 fsChanged 与这份 blame 无关
      if (paths.includes(this.path) || paths.includes(parentPath(this.path))) this.schedule();
    });
    this.reload();
  }

  stop(): void {
    this.running = false;
    this.loadToken += 1;
    this.clearTimer();
    this.offFsChanged?.();
    this.offFsChanged = null;
  }

  /** （重）加载：token 作废在途应答，最新发起的裁决 */
  reload(): void {
    if (!this.running) return;
    this.clearTimer();
    const token = ++this.loadToken;
    this.api
      .blame(this.path)
      .then((lines) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "ready", lines, error: null });
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        // 保留旧数据（gutter 宁可暂旧也不闪没），渲染面显示错误 + 重试
        this.emit({ phase: "error", error: errorMessage(failure) });
      });
  }

  private schedule(): void {
    if (!this.running) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.reload();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private emit(patch: Partial<BlameSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}

// --- 提交 diff（gitShow） ---------------------------------------------------------

export interface ShowSnapshot {
  phase: "loading" | "ready" | "error";
  diff: string;
  error: string | null;
}

/** 一个 (path, hash) 的提交 diff。提交内容不可变：加载一次，不订 fsChanged */
export class ShowSession {
  private snapshot: ShowSnapshot = { phase: "loading", diff: "", error: null };
  private readonly listeners = new Set<() => void>();
  private loadToken = 0;
  private running = false;

  constructor(
    private readonly api: GitApi,
    readonly path: string,
    readonly hash: string,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): ShowSnapshot => this.snapshot;

  start(): void {
    if (this.running) return;
    this.running = true;
    this.reload();
  }

  stop(): void {
    this.running = false;
    this.loadToken += 1;
  }

  reload(): void {
    if (!this.running) return;
    const token = ++this.loadToken;
    this.api
      .show(this.path, this.hash)
      .then((diff) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "ready", diff, error: null });
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "error", diff: "", error: errorMessage(failure) });
      });
  }

  private emit(patch: Partial<ShowSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
