/**
 * 跨文件搜索的会话控制器（镜像 git-session 的纪律，不认识 React）：
 * query / 选项 / 结果 / 截断 / 错误全在快照里，SearchPanel 经
 * useSyncExternalStore 订阅，bun test 用假桥直接驱动。
 *
 * 跑道纪律：
 *  - setQuery 防抖 ~300ms 触发搜索；空查询立即清结果（不发 RPC）；
 *  - 选项切换（regex / 大小写）立即重搜（无防抖——离散动作无需合并）；
 *  - generation token 作废在途应答：新搜索 / stop / 清空使旧应答过期，
 *    乱序应答只接受最新发起的（D-201 同款）；
 *  - fsChanged 防抖重搜（结果与磁盘保持新鲜；空查询不重搜）；
 *  - 仓库根可能大于 codespace 根：过滤 root 外命中（D-2 同款，面板不列
 *    打不开的文件）；
 *  - 错误保留旧结果（宁可暂旧也不闪没），面板显示错误 + 重试；
 *  - 替换写侧（replaceAll）：独立 replaceBusy 防重入 + replaceGeneration
 *    作废在途（与搜索 generation 分开——替换写盘触发的 fsChanged 重搜
 *    不得误杀在途的替换应答）；成功后重搜 + onReplaced 回调（App 接
 *    GitStatusSession.refresh）；二次确认在渲染面（SearchPanel）。
 */
import type { CodespaceBridge, SearchMatch } from "./bridge/types";
import { isWithinRoot } from "./git";
import type { ReplaceOutcome, SearchApi } from "./search";

function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

/** 防抖间隔：连续键入合并成一次搜索 */
const DEFAULT_DEBOUNCE_MS = 300;
/** 命中上限（宿主 clamp 到 1..2000）；超限 truncated=true */
const DEFAULT_LIMIT = 500;

export interface SearchSnapshot {
  query: string;
  regex: boolean;
  /** UI 开关是「大小写敏感」；发请求时取反成宿主的 caseInsensitive */
  caseSensitive: boolean;
  /** idle = 空查询未搜索；loading 期间保留旧结果（防闪烁） */
  phase: "idle" | "loading" | "ready" | "error";
  matches: SearchMatch[];
  truncated: boolean;
  error: string | null;
  /** 替换文本草稿（空串合法 = 删除匹配） */
  replacement: string;
  /** 替换写操作在途（防重入；与搜索 loading 独立） */
  replaceBusy: boolean;
  /** 最近一次替换的错误（新动作发起时清除） */
  replaceError: string | null;
  /** 最近一次替换成功的落账（N 文件 M 处；新动作/改草稿时清除） */
  replaceDone: ReplaceOutcome | null;
}

export const INITIAL_SEARCH_SNAPSHOT: SearchSnapshot = {
  query: "",
  regex: false,
  caseSensitive: false,
  phase: "idle",
  matches: [],
  truncated: false,
  error: null,
  replacement: "",
  replaceBusy: false,
  replaceError: null,
  replaceDone: null,
};

export class SearchSession {
  private snapshot: SearchSnapshot = INITIAL_SEARCH_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private generation = 0;
  private replaceGeneration = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running = false;
  private offFsChanged: (() => void) | null = null;

  constructor(
    private readonly api: SearchApi,
    private readonly bridge: CodespaceBridge,
    private readonly debounceMs = DEFAULT_DEBOUNCE_MS,
    private readonly limit = DEFAULT_LIMIT,
    /** 替换成功后的额外回调（App 接 GitStatusSession.refresh，写侧刷新状态） */
    private readonly onReplaced?: () => void,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): SearchSnapshot => this.snapshot;

  /** 挂载：订阅 fsChanged（防抖重搜）。构造无副作用，StrictMode 安全；
   * 初始 query 为空不搜索 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.offFsChanged = this.bridge.onFsChanged(() => {
      if (this.snapshot.query.trim()) this.schedule();
    });
  }

  /** 卸载：退订 + 清防抖定时器 + 作废在途应答（搜索与替换两路） */
  stop(): void {
    this.running = false;
    this.generation += 1;
    this.replaceGeneration += 1;
    this.clearTimer();
    this.offFsChanged?.();
    this.offFsChanged = null;
  }

  /** 键入查询：空查询立即清结果作废在途；非空防抖触发 */
  setQuery(query: string): void {
    this.emit({ query });
    if (!query.trim()) {
      this.generation += 1;
      this.clearTimer();
      this.emit({ phase: "idle", matches: [], truncated: false, error: null });
      return;
    }
    this.schedule();
  }

  /** regex 开关：有查询立即重搜 */
  setRegex(regex: boolean): void {
    this.emit({ regex });
    this.run();
  }

  /** 大小写敏感开关：有查询立即重搜 */
  setCaseSensitive(caseSensitive: boolean): void {
    this.emit({ caseSensitive });
    this.run();
  }

  /** 手动重搜（刷新按钮 / 错误重试）；空查询 no-op */
  refresh(): void {
    this.run();
  }

  /** 替换文本草稿：改动即清上次落账/错误（空串合法 = 删除匹配） */
  setReplacement(replacement: string): void {
    this.emit({ replacement, replaceError: null, replaceDone: null });
  }

  /** 替换全部（渲染面二次确认后才调）：空查询前端拒绝；busy 防重入；
   * 成功记落账 + 重搜 + onReplaced（刷新 git 状态）；失败落错误。
   * 独立 replaceGeneration：替换写盘触发的 fsChanged 重搜会递增搜索
   * generation，不得误杀在途的替换应答 */
  async replaceAll(): Promise<void> {
    if (!this.running || this.snapshot.replaceBusy) return;
    const { query, regex, caseSensitive, replacement } = this.snapshot;
    if (!query.trim()) {
      this.emit({ replaceError: "搜索关键词不能为空", replaceDone: null });
      return;
    }
    const generation = ++this.replaceGeneration;
    this.emit({ replaceBusy: true, replaceError: null, replaceDone: null });
    try {
      const outcome = await this.api.replace(query, replacement, { regex, caseInsensitive: !caseSensitive });
      if (!this.running || generation !== this.replaceGeneration) return;
      this.emit({ replaceBusy: false, replaceDone: outcome });
      this.run(); // 立即重搜（fsChanged 防抖重搜之外的确定性刷新）
      this.onReplaced?.();
    } catch (failure: unknown) {
      if (!this.running || generation !== this.replaceGeneration) return;
      this.emit({ replaceBusy: false, replaceError: errorMessage(failure) });
    }
  }

  /** 立即搜索：取消挂起的防抖，generation 裁决在途应答 */
  private run(): void {
    if (!this.running) return;
    this.clearTimer();
    const { query, regex, caseSensitive } = this.snapshot;
    if (!query.trim()) return;
    const generation = ++this.generation;
    this.emit({ phase: "loading", error: null });
    this.api
      .search(query, { regex, caseInsensitive: !caseSensitive }, this.limit)
      .then((outcome) => {
        if (!this.running || generation !== this.generation) return;
        // 仓库根可能大于 codespace 根：只保留 root 子树内的命中（D-2）
        const root = this.bridge.root;
        this.emit({
          phase: "ready",
          matches: outcome.matches.filter((match) => isWithinRoot(match.path, root)),
          truncated: outcome.truncated,
          error: null,
        });
      })
      .catch((failure: unknown) => {
        if (!this.running || generation !== this.generation) return;
        // 保留旧结果（宁可暂旧也不闪没），面板显示错误 + 重试
        this.emit({ phase: "error", error: errorMessage(failure) });
      });
  }

  private schedule(): void {
    if (!this.running) return;
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      this.run();
    }, this.debounceMs);
  }

  private clearTimer(): void {
    if (this.timer !== null) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private emit(patch: Partial<SearchSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
