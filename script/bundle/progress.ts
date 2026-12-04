// 进度解析：纯函数，便于单测。
import type { Progress } from "./events";

/** ninja 的 [N/M] 行 → 已知总量进度。 */
export function parseNinjaProgress(line: string): Progress | null {
  const m = /^\[(\d+)\/(\d+)\]/.exec(line);
  return m ? { done: Number(m[1]), total: Number(m[2]) } : null;
}

/**
 * FetchContent 下载步里的依赖名。覆盖两种 CMake 形态：
 * 子构建（CMP0168 OLD）ninja DESC：Performing download step (...) for '<name>-populate'
 * 直接 populate（CMP0168 NEW）：-- Populating <name>
 */
export function parseFetchDep(line: string): string | null {
  const a = /for '([A-Za-z0-9_]+)-populate'/.exec(line);
  if (a) return a[1]!;
  const b = /^-- Populating ([A-Za-z0-9_]+)/.exec(line);
  return b ? b[1]! : null;
}
