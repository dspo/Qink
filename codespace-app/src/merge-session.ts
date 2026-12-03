/**
 * 合并编辑器会话控制器：一个冲突文件的加载 / 逐块选择 / 解决预览 /
 * 「应用并标记解决」生命周期，不认识 React（MergeView.tsx 经
 * useSyncExternalStore 订阅快照），bun test 用假桥直接驱动。
 *
 * 加载：readText → parseConflicts 切段；choices 全部 null（未选择），
 * resolvedText = buildResolved（未选择保底 = 原文）。binary / 超大文件
 * 不可按文本解决 → error 态。与 ShowSession 同纪律加载一次、不订
 * fsChanged：解决是用户显式发起的写操作，应用按契约走 force:true
 * 覆盖写（用户在合并编辑器里看到的是发起时的快照，明确知情）。
 *
 * 预览真源分工（镜像 PreviewSession）：resolvedText 是应用现值；
 * choose 重算 buildResolved 并经 docToken 递增驱动程序化 setDoc
 * （丢弃预览手动改——选择变了基准就变了）；setPreviewText 是 CM6
 * docChanged 的单向投影，不递增 docToken（防回环）。
 *
 * 应用（apply）：busy 防重入 + generation token 作废在途应答。顺序
 * writeText(path, resolvedText, baseMtime, force:true) → gitStage([path])
 * （标记冲突已解决）→ GitStatusSession.refresh（冲突从面板消失）。
 * 全部冲突块选完才允许应用；write 成功而 stage 失败 → 错误提示，
 * 文件已写但未标记解决，重试 apply 即可（force 写幂等）。
 */
import type { FsApi } from "./fs";
import type { GitApi } from "./git";
import type { GitStatusSession } from "./git-session";
import { buildResolved, conflictCount, parseConflicts, type MergeChoice, type MergeSegment } from "./merge";

function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export interface MergeSnapshot {
  phase: "loading" | "ready" | "error";
  segments: MergeSegment[];
  /** 按冲突块序号对齐；null = 未选择（应用前必须全部选完） */
  choices: (MergeChoice | null)[];
  /** 解决后全文现值（预览编辑直接改这里；apply 写它） */
  resolvedText: string;
  /** 程序化预览替换的单调 token（choose / 重载递增；用户编辑不递增） */
  docToken: number;
  /** 应用写操作在途（writeText + gitStage 共用，防重入） */
  applying: boolean;
  /** 应用成功（write + stage 都落账）：渲染面据此返回变更视图 */
  applied: boolean;
  /** 加载错误（phase=error）或最近一次应用错误（新动作发起时清除） */
  error: string | null;
}

export const INITIAL_MERGE_SNAPSHOT: MergeSnapshot = {
  phase: "loading",
  segments: [],
  choices: [],
  resolvedText: "",
  docToken: 0,
  applying: false,
  applied: false,
  error: null,
};

export class MergeSession {
  private snapshot: MergeSnapshot = INITIAL_MERGE_SNAPSHOT;
  private readonly listeners = new Set<() => void>();
  private baseMtime = 0;
  /** 单调 token：重载 / stop 使在途异步应答（加载与应用）过期 */
  private loadToken = 0;
  private running = false;

  constructor(
    private readonly fs: FsApi,
    private readonly git: GitApi,
    private readonly status: GitStatusSession,
    readonly path: string,
  ) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): MergeSnapshot => this.snapshot;

  /** 挂载：首次加载。构造无副作用，StrictMode 安全 */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.load();
  }

  /** 卸载：作废在途应答（再 start 即重新加载） */
  stop(): void {
    this.running = false;
    this.loadToken += 1;
  }

  /** 手动重载（加载失败重试）：重读文件，丢弃全部选择与预览改 */
  reload(): void {
    if (!this.running) return;
    this.load();
  }

  /** 选择一个冲突块的解决方式：重算预览并程序化替换（丢弃预览手动改） */
  choose(index: number, choice: MergeChoice): void {
    if (this.snapshot.phase !== "ready" || this.snapshot.applying) return;
    if (!Number.isInteger(index) || index < 0 || index >= this.snapshot.choices.length) return;
    const choices = this.snapshot.choices.slice();
    choices[index] = choice;
    this.emit({
      choices,
      resolvedText: buildResolved(this.snapshot.segments, choices),
      docToken: this.snapshot.docToken + 1,
      error: null,
    });
  }

  /** 预览 CM6 docChanged 的单向投影（最终手动调整）：不递增 docToken */
  setPreviewText(text: string): void {
    if (this.snapshot.phase !== "ready" || this.snapshot.applying) return;
    if (text === this.snapshot.resolvedText) return;
    this.emit({ resolvedText: text });
  }

  /** 应用并标记解决：writeText(force) → gitStage → 刷新状态。
   * busy / 已成功防重入；未选完的冲突块在前端就拒绝（不发 RPC） */
  async apply(): Promise<void> {
    if (this.snapshot.applying || this.snapshot.applied || this.snapshot.phase !== "ready") return;
    const unresolved = this.snapshot.choices.filter((choice) => choice === null).length;
    if (unresolved > 0) {
      this.emit({ error: `还有 ${unresolved} 个冲突块未选择解决方式` });
      return;
    }
    const token = this.loadToken;
    const text = this.snapshot.resolvedText;
    this.emit({ applying: true, error: null });
    try {
      const outcome = await this.fs.writeText(this.path, text, this.baseMtime, true);
      if (!this.running || token !== this.loadToken) return;
      if (!outcome.ok) {
        // force:true 下宿主仍拒绝（冲突门异常）：不 stage，报错供重试
        this.emit({ applying: false, error: "写入被拒绝：文件已在磁盘变更，请重载后重试" });
        return;
      }
      this.baseMtime = outcome.mtime;
      await this.git.stage([this.path]);
      if (!this.running || token !== this.loadToken) return;
      this.emit({ applying: false, applied: true });
      this.status.refresh();
    } catch (failure: unknown) {
      if (!this.running || token !== this.loadToken) return;
      this.emit({ applying: false, error: errorMessage(failure) });
    }
  }

  private load(): void {
    const token = ++this.loadToken;
    this.emit({ ...INITIAL_MERGE_SNAPSHOT, docToken: this.snapshot.docToken });
    this.fs
      .readText(this.path)
      .then((result) => {
        if (!this.running || token !== this.loadToken) return;
        if (result.binary === true || result.tooLarge === true) {
          this.emit({ phase: "error", error: "二进制 / 超大文件不支持按文本解决冲突" });
          return;
        }
        const text = result.text ?? "";
        this.baseMtime = result.mtime ?? 0;
        const segments = parseConflicts(text);
        const choices = new Array<MergeChoice | null>(conflictCount(segments)).fill(null);
        this.emit({
          phase: "ready",
          segments,
          choices,
          resolvedText: buildResolved(segments, choices),
          docToken: this.snapshot.docToken + 1,
        });
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ phase: "error", error: errorMessage(failure) });
      });
  }

  private emit(patch: Partial<MergeSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }
}
