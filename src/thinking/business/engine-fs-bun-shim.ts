// Bun 直跑纯函数测试时的 engine:fs / engine:granted 占位（仅 business/tsconfig.json
// paths 映射用）。harness 运行时不会加载本文件——esbuild 保留 `import ... from
// "engine:fs"` / `"engine:granted"`，由引擎原生模块提供实现。Bun 侧用 node:fs 提供
// 最小读/写实现（纯函数测试不触碰；若 bun 侧调用 bootstrapModelSource 也能按文件
// 读取，行为与 harness 同口径）。
import { readFileSync, writeFileSync } from "node:fs";

export function read_file(path: string): string {
  return readFileSync(path, "utf-8");
}

export function write_file(path: string, content: string): void {
  writeFileSync(path, content, "utf-8");
}

export function read(path: string): string {
  return readFileSync(path, "utf-8");
}

export function write(path: string, content: string): void {
  writeFileSync(path, content, "utf-8");
}
