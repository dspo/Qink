// 编排核心与渲染层之间的契约：核心只发事件，渲染器消费。
// 这样 UI 可插拔（Ink 富渲染 / plain 纯文本 / -v 透传），核心可单测、跨端可复用。

/** 已知总量的进度（ninja [N/M]）；total=0 表示不确定总量（只计数，转 spinner）。 */
export interface Progress {
  done: number;
  total: number;
}

export type BundleEvent =
  // 阶段横幅 ==> [N/6]
  | { t: "phase"; index: number; total: number; title: string }
  // 步骤开始：command 是「输入行」（我们正要执行的命令），与输出行分样式
  | { t: "step"; id: number; label: string; tool: string; command: string }
  // 命令的一行输出（err 区分 stdout/stderr；benign 标记预期良性噪音，无需用户处理）
  | { t: "out"; id: number; line: string; err: boolean; benign: boolean }
  // 进度更新
  | { t: "progress"; id: number; p: Progress }
  // 步骤结束：ok/退出码/耗时/日志路径；失败时 dump 为日志尾部行供贴出
  | { t: "done"; id: number; label: string; ok: boolean; code: number; ms: number; log: string; dump?: string[] }
  // 本脚本的暗色子行（如「fetched dependencies: …」「Qt: …」「audit passed」）
  | { t: "detail"; text: string }
  // 本脚本的错误（语义检查失败等）
  | { t: "error"; text: string }
  // 最终摘要
  | { t: "summary"; lines: string[] };

export interface Renderer {
  emit(e: BundleEvent): void;
  /** 收尾：卸载/刷新渲染，恢复终端。 */
  dispose(): Promise<void>;
}

/** 步骤失败抛此错以中断管线；渲染器已负责贴日志，index 只需退出码。 */
export class StepError extends Error {
  constructor(
    public label: string,
    public code: number,
    public log: string,
  ) {
    super(`step failed: ${label} (exit ${code})`);
    this.name = "StepError";
  }
}
