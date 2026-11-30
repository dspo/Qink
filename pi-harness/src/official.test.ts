/**
 * 对齐门禁：CLI 的内置扩展列表没有导出，所以本发行版复刻一份。这个测试读
 * 安装物里 CLI 自己的注册表，列表增删或换序时失败——下一次升 pi 时，不能
 * 悄悄漏掉某个内置。
 *
 * `llama.cpp` 是已知且刻意的缺口：它的工厂没有从包根导出，所以漂移门禁把
 * 它显式登记出来，而不是藏起来。
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KNOWN_UNEXPORTED_BUILTINS, OFFICIAL_BUILTIN_EXTENSIONS, OFFICIAL_BUILTIN_NAMES } from "./official";

// 工作区把依赖真装在 pi-harness/node_modules（workspace 的依赖目录），
// 与源码同级的布局在两种安装方式下都与 import.meta.dir 对得上
const PKG = join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent");
const REGISTRY = join(PKG, "dist", "extensions", "index.js");

describe("官方内置扩展对齐", () => {
  test("CLI 的内置列表就是本发行版以为的那四条", () => {
    const source = readFileSync(REGISTRY, "utf8");
    const names = [...source.matchAll(/name:\s*"([^"]+)"/g)].map((match) => match[1]!);
    expect(names).toEqual(["llama.cpp", "codemode", "tool-search", "mcp"]);
    const reproducible = names.filter((name) => !KNOWN_UNEXPORTED_BUILTINS.includes(name as never));
    expect([...OFFICIAL_BUILTIN_NAMES] as string[]).toEqual(reproducible);
  });

  test("复刻的条目沿用 CLI 的 builtin/replaceable 语义", () => {
    expect(OFFICIAL_BUILTIN_EXTENSIONS.map((entry) => (typeof entry === "function" ? "inline" : entry.name))).toEqual([
      "codemode",
      "tool-search",
      "mcp",
    ]);
    for (const entry of OFFICIAL_BUILTIN_EXTENSIONS) {
      if (typeof entry === "function") throw new Error("预期是带名字的 builtin 条目");
      expect(entry.builtin).toBe(true);
      expect(entry.replaceable).toBe(true);
      expect(typeof entry.factory).toBe("function");
    }
  });
});
