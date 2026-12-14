/**
 * 单一 Shiki（设计规格 §4 / 产物可枚举约定）：高亮器只有 components/markdown/
 * highlighter.ts 这一份实例——别处再 import shiki 会多出第二个 Shiki 与一串语言
 * chunk，破坏宿主 dist 的可枚举约定。这里是源码契约：全 src 里引用 shiki 的
 * 非测试文件只许有它。
 */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";

const SRC = join(import.meta.dir, "../..");
const OWNER = "components/markdown/highlighter.ts";

async function sourceFiles(dir: string): Promise<Array<[string, string]>> {
  const files: Array<[string, string]> = [];
  for (const entry of await Array.fromAsync(new Bun.Glob("*.{ts,tsx}").scan({ cwd: dir, onlyFiles: true }))) {
    if (entry.endsWith(".test.ts") || entry.endsWith(".test.tsx")) continue;
    files.push([join(dir, entry), await Bun.file(join(dir, entry)).text()]);
  }
  for (const entry of await Array.fromAsync(new Bun.Glob("*/").scan({ cwd: dir, onlyFiles: false }))) {
    files.push(...(await sourceFiles(join(dir, entry))));
  }
  return files;
}

describe("单一 Shiki", () => {
  test("全 src 只有 components/markdown/highlighter.ts 引用 shiki", async () => {
    const files = await sourceFiles(SRC);
    const offenders = files
      .filter(([path, text]) => /from\s+"shiki[/.]/.test(text))
      .map(([path]) => path.slice(SRC.length + 1))
      .filter((path) => path !== OWNER);
    expect(offenders).toEqual([]);
    // 守的是真东西：至少那一份 owner 在
    expect(files.some(([path]) => path === join(SRC, OWNER))).toBe(true);
  });
});
