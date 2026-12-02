/**
 * 预览会话控制器：一个当前预览文件的加载 / 编辑 / 保存生命周期，不认识
 * React（Preview.tsx 经 useSyncExternalStore 订阅快照）。保存 / 冲突 / 外部
 * 改动的全部裁决在这里，bun test 用假桥直接驱动。
 *
 * 文档真源分工：CM6 doc 是编辑现值（onChange → setText 单向投影到这里）；
 * baseText / baseMtime 是最近一次 readText / 保存成功的基准。dirty =
 * currentText ≠ baseText。程序化替换（重载 / 外部干净刷新）经 docToken
 * 递增通知 React 侧 setDoc——用户编辑不递增（CM6 已是真源，防回环）。
 *
 * 外部改动（fsChanged 命中本文件或父目录）：
 *  - 不可编辑态（image / binary / 超大截断 / error）→ 照旧整篇重载；
 *  - 可编辑态 → readText 对账 mtime：等于 baseMtime 即忽略（自己保存引起的
 *    fsChanged / 无实质变更）；干净 → 自动刷新；脏 → 弹「文件已在磁盘变更」
 *    （保留我的 / 重新加载）。对账期间基准被保存推进（baseMtime 变了）则
 *    放弃本次裁决——更新的 fsChanged / 冲突门会接住。
 *
 * 保存：writeText(path, text, baseMtime, force)。成功 → baseMtime 换成返回
 * 的新 mtime、baseText 换成已保存文本（保存期间用户又打了字则保持脏）；
 * conflict → 非模态提示（重新加载 / 覆盖保存 force:true）；其余失败 →
 * 错误横幅。标题脏标记：`● filename`，干净去标记（只在变化时上报）。
 */
import type { CodespaceBridge } from "./bridge/types";
import type { FsApi } from "./fs";
import { LARGE_PREVIEW_BYTES, classifyPreview, decodeRangeText, isImagePath } from "./preview";
import { baseName, parentPath } from "./tree";

export type PreviewView =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "image"; dataUrl: string; size: number }
  | { status: "binary"; size: number }
  | {
      status: "text";
      text: string;
      size: number;
      encoding: string;
      truncated: { shown: number; total: number } | null;
    };

export type PreviewNotice =
  | { kind: "conflict"; diskMtime: number }
  | { kind: "external" }
  | { kind: "saveError"; message: string };

export interface PreviewSnapshot {
  view: PreviewView;
  dirty: boolean;
  saving: boolean;
  notice: PreviewNotice | null;
  /** 程序化文档替换的单调 token：React 侧据此 setDoc（用户编辑不递增） */
  docToken: number;
}

/** load 的异步产物：文本分支带基准（在 then 里原子应用，过期应答不落账） */
interface Loaded {
  view: PreviewView;
  text?: string;
  mtime?: number;
}

function errorMessage(failure: unknown): string {
  return failure instanceof Error ? failure.message : String(failure);
}

export class PreviewSession {
  private snapshot: PreviewSnapshot = {
    view: { status: "loading" },
    dirty: false,
    saving: false,
    notice: null,
    docToken: 0,
  };
  private readonly listeners = new Set<() => void>();
  private baseText = "";
  private currentText = "";
  private baseMtime = 0;
  /** 可编辑：文本且未截断（image / binary / tooLarge 都不可编辑） */
  private editable = false;
  /** 单调 token：重载 / stop 使在途异步应答过期 */
  private loadToken = 0;
  private running = false;
  private offFsChanged: (() => void) | null = null;
  private lastTitle: string | null = null;

  constructor(
    private readonly api: FsApi,
    private readonly bridge: CodespaceBridge,
    readonly path: string,
  ) {}

  // --- React 订阅面（useSyncExternalStore） --------------------------------

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): PreviewSnapshot => this.snapshot;

  /** 挂载：订阅 fsChanged + 首次加载（构造无副作用，StrictMode 安全） */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.offFsChanged = this.bridge.onFsChanged((paths) => this.handleFsChanged(paths));
    this.load();
  }

  /** 卸载：退订 + 作废在途应答（再 start 即重新加载） */
  stop(): void {
    this.running = false;
    this.loadToken += 1;
    this.offFsChanged?.();
    this.offFsChanged = null;
  }

  // --- 用户动作 -------------------------------------------------------------

  /** CM6 docChanged 的单向投影：更新现值与脏标记（不递增 docToken） */
  setText(text: string): void {
    if (!this.editable) return;
    this.currentText = text;
    // 每键全文比对（text 来自 CM6 doc.toString() 全量投影）：2MB 上限内可接受，
    // 换取 dirty 判定简单无增量状态；超大文件走只读截断不经此路径
    const dirty = text !== this.baseText;
    if (dirty !== this.snapshot.dirty) {
      this.emit({ dirty });
      this.syncTitle();
    }
  }

  /** 保存（Mod-s / 保存按钮 / 冲突横幅的覆盖保存 force:true） */
  async save(force = false): Promise<void> {
    if (!this.editable || this.snapshot.saving) return;
    if (!this.snapshot.dirty && !force) return;
    const token = this.loadToken;
    const text = this.currentText;
    this.emit({ saving: true, notice: null });
    try {
      const outcome = await this.api.writeText(this.path, text, this.baseMtime, force);
      if (!this.running || token !== this.loadToken) return;
      if (outcome.ok) {
        this.baseText = text;
        this.baseMtime = outcome.mtime;
        const view = this.snapshot.view;
        this.emit({
          saving: false,
          // 保存成功解消任何冲突/外部改动横幅；保存期间又打字则保持脏
          notice: null,
          // 保存期间用户又打了字：保持脏，下次保存用新 baseMtime 再过冲突门
          dirty: this.currentText !== text,
          view: view.status === "text" ? { ...view, text, size: outcome.size } : view,
        });
        this.syncTitle();
      } else {
        this.emit({ saving: false, notice: { kind: "conflict", diskMtime: outcome.mtime } });
      }
    } catch (failure: unknown) {
      if (!this.running || token !== this.loadToken) return;
      this.emit({ saving: false, notice: { kind: "saveError", message: errorMessage(failure) } });
    }
  }

  /** 冲突 / 外部改动横幅的「覆盖保存」 */
  overwrite(): void {
    void this.save(true);
  }

  /** 「重新加载」：重读文件，丢弃本地改（load 清 dirty / notice） */
  reload(): void {
    this.load();
  }

  /** 外部改动横幅的「保留我的」：继续编辑，保存时走冲突门 */
  keepMine(): void {
    if (this.snapshot.notice?.kind === "external") this.emit({ notice: null });
  }

  /** 错误横幅的「知道了」 */
  dismissNotice(): void {
    this.emit({ notice: null });
  }

  // --- 内部 -----------------------------------------------------------------

  private emit(patch: Partial<PreviewSnapshot>): void {
    this.snapshot = { ...this.snapshot, ...patch };
    for (const listener of [...this.listeners]) listener();
  }

  private syncTitle(): void {
    const title = `${this.snapshot.dirty ? "● " : ""}${baseName(this.path)}`;
    if (title !== this.lastTitle) {
      this.lastTitle = title;
      this.bridge.reportTitle(title);
    }
  }

  /** 整篇（重）加载：图片 / 二进制 / 超大截断 / 文本的路由与旧预览一致 */
  private load(): void {
    const token = ++this.loadToken;
    this.editable = false;
    this.emit({ view: { status: "loading" }, dirty: false, saving: false, notice: null });
    this.syncTitle();
    (async (): Promise<Loaded> => {
      if (isImagePath(this.path)) {
        const image = await this.api.readImage(this.path);
        // 只接受 data:image/（宿主契约如此；防御性再验一次）
        if (!image.dataUrl.startsWith("data:image/")) {
          return { view: { status: "error", error: "图片数据格式不对（非 data:image/）" } };
        }
        return { view: { status: "image", dataUrl: image.dataUrl, size: image.size } };
      }
      const result = await this.api.readText(this.path);
      const kind = classifyPreview(this.path, result);
      if (kind === "binary") return { view: { status: "binary", size: result.size } };
      if (kind === "large") {
        const range = await this.api.readRange(this.path, 0, LARGE_PREVIEW_BYTES);
        return {
          view: {
            status: "text",
            text: decodeRangeText(range.data),
            size: result.size,
            encoding: "utf-8",
            truncated: { shown: Math.min(LARGE_PREVIEW_BYTES, range.total), total: range.total },
          },
        };
      }
      return {
        view: {
          status: "text",
          text: result.text ?? "",
          size: result.size,
          encoding: result.encoding ?? "utf-8",
          truncated: null,
        },
        text: result.text ?? "",
        mtime: result.mtime ?? 0,
      };
    })()
      .then((loaded) => {
        if (!this.running || token !== this.loadToken) return;
        if (loaded.text !== undefined) {
          this.baseText = loaded.text;
          this.currentText = loaded.text;
          this.baseMtime = loaded.mtime ?? 0;
          this.editable = true;
        }
        this.emit({ view: loaded.view, docToken: this.snapshot.docToken + 1 });
        this.syncTitle();
      })
      .catch((failure: unknown) => {
        if (!this.running || token !== this.loadToken) return;
        this.emit({ view: { status: "error", error: errorMessage(failure) } });
      });
  }

  private handleFsChanged(paths: string[]): void {
    if (!this.running) return;
    // 保存在途：commit 后、应答落账前的 fsChanged 与对账 readText 竞速，baseMtime
    // 还是旧值会误判外部改动弹多余横幅。保存窗口内跳过——漏掉的真外部改动
    // 由下次保存冲突门兜底（数据不丢，最终一致，评审问题 2）
    if (this.snapshot.saving) return;
    // 本文件或其父目录变更（可能被删 / 重建）都要处理
    if (!paths.includes(this.path) && !paths.includes(parentPath(this.path))) return;
    if (this.snapshot.view.status === "loading") return;
    // 不可编辑态没有本地改与自刷问题：照旧整篇重载
    if (!this.editable) {
      this.load();
      return;
    }
    const token = this.loadToken;
    const base = this.baseMtime;
    this.api
      .readText(this.path)
      .then((result) => {
        if (!this.running || token !== this.loadToken) return;
        // 对账期间基准被保存推进：放弃本次裁决（后续 fsChanged / 冲突门接住）
        if (this.baseMtime !== base) return;
        if (result.binary === true || result.tooLarge === true) {
          // 文件变成了二进制 / 超大：脏则提示（不丢本地改），干净则重载路由
          if (this.snapshot.dirty) this.emit({ notice: { kind: "external" } });
          else this.load();
          return;
        }
        const mtime = result.mtime ?? 0;
        // 自刷对账：磁盘 mtime 与基准一致（自己保存返回的 mtime / 无实质变更）
        if (mtime === this.baseMtime) return;
        if (this.snapshot.dirty) {
          this.emit({ notice: { kind: "external" } });
          return;
        }
        // 干净：自动刷新（更新基准，docToken 递增驱动 setDoc）
        this.baseText = result.text ?? "";
        this.currentText = this.baseText;
        this.baseMtime = mtime;
        const view = this.snapshot.view;
        if (view.status === "text") {
          this.emit({
            view: { ...view, text: this.baseText, size: result.size, encoding: result.encoding ?? "utf-8" },
            docToken: this.snapshot.docToken + 1,
          });
        }
      })
      .catch(() => {
        if (!this.running || token !== this.loadToken) return;
        if (this.baseMtime !== base) return;
        // 读不到（被删 / 权限）：脏则提示，干净则重载落错误态
        if (this.snapshot.dirty) this.emit({ notice: { kind: "external" } });
        else this.load();
      });
  }
}
