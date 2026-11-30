/**
 * 会话标题的写面：每会话一个，harness 单写者的落点。
 *
 * 权威状态从会话条目恢复（latestTitleState），写入经扩展的 appendEntry
 * 发 entry_appended 到页面（与 ask 同一缝），并镜像原生 sessionName 保
 * Pi 生态一致。CAS 仲裁在写前与 sidecar 写回前各查一次：在途改名永远赢。
 */
import {
  acceptsSource,
  latestTitleState,
  TITLE_ENTRY_TYPE,
  titleFromInput,
  type SessionTitleEntryData,
  type SessionTitleState,
} from "./core";
import { requestTitle, TITLE_TIMEOUT_MS, type TitleComplete } from "./sidecar";

/** 扩展装载时回填的写入口（与 AskExtensionHost 同形） */
export interface TitleExtensionHost {
  appendEntry: ((customType: string, data?: unknown) => void) | null;
}

export interface SessionTitleOptions {
  /** 附着时的会话条目（恢复权威状态） */
  entries: readonly unknown[];
  /** 权威条目写入口：优先扩展 appendEntry（才发 entry_appended），退回直写 */
  append: (customType: string, data?: unknown) => void;
  /** 原生 sessionName 镜像（setSessionName，发 session_info_changed） */
  mirrorName: (name: string) => void;
  /** 绑定好的完成函数；缺省（无模型运行时）则无 sidecar */
  complete?: TitleComplete;
  log: (line: string) => void;
}

export class SessionTitleSurface {
  private current: SessionTitleState | null;
  private attempted = false;
  private disposed = false;
  private readonly controller = new AbortController();

  constructor(private readonly options: SessionTitleOptions) {
    this.current = latestTitleState(options.entries);
  }

  get state(): SessionTitleState | null {
    return this.current;
  }

  /** 首个 prompt：尚无标题才写 first_input 截断并启动 sidecar；空输入不写。 */
  onPrompt(text: string): void {
    if (this.current !== null || this.disposed) return;
    const title = titleFromInput(text);
    if (!title) return;
    this.write({ title, source: "first_input" });
    this.startSidecar(text);
  }

  /** 用户改名：永远赢（custom 此后短路自动生成）；空白名拒绝。 */
  rename(name: string): boolean {
    const title = name.trim().replace(/\s+/g, " ");
    if (!title || this.disposed) return false;
    return this.write({ title, source: "custom" });
  }

  dispose(): void {
    this.disposed = true;
    this.controller.abort();
  }

  private startSidecar(input: string): void {
    const complete = this.options.complete;
    if (!complete || this.attempted) return;
    // 一次会话一次：启动前置位，失败也不重试（与  同语义）
    this.attempted = true;
    const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(TITLE_TIMEOUT_MS)]);
    void requestTitle(complete, input, signal)
      .then((title) => {
        if (!title || this.disposed) return;
        // 写回 CAS：在途期间用户可能已改名（custom 短路）
        if (!acceptsSource(this.current, "generated")) {
          this.options.log("title sidecar superseded before write-back");
          return;
        }
        this.write({ title, source: "generated" });
      })
      .catch((error: unknown) => {
        this.options.log(`title sidecar failed: ${String(error)}`);
      });
  }

  private write(state: SessionTitleState): boolean {
    if (!acceptsSource(this.current, state.source)) return false;
    this.current = state;
    const data: SessionTitleEntryData = { v: 1, title: state.title, source: state.source };
    this.options.append(TITLE_ENTRY_TYPE, data);
    this.options.mirrorName(state.title);
    return true;
  }
}
