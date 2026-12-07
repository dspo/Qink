/**
 * live tail 处置（纯函数，免 ink 依赖便于单测）：benign 噪音（macdeployqt 可选
 * 模块 rpath ERROR 等，classify 判定）不占 tail——字面 ERROR 会误报成构建错误
 * 且挤掉真输出；全量仍落盘日志、步骤末由 pipeline 计数汇总。活动时间戳
 * 仍更新（benign 也是进程活着的证据）。
 */
export interface TailLine {
  line: string;
  err: boolean;
  benign: boolean;
}

export function appendOut(
  active: { out: TailLine[]; lastOutputAt: number },
  e: TailLine,
): void {
  active.lastOutputAt = Date.now();
  if (e.benign) return;
  active.out.push({ line: e.line, err: e.err, benign: e.benign });
  if (active.out.length > 50) active.out.shift();
}
