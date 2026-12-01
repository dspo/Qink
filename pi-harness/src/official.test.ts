/**
 * 对齐门禁：CLI 的内置扩展列表没有导出，所以本发行版复刻一份。这个测试读
 * 安装物里 CLI 自己的注册表，列表增删或换序时失败——下一次升 pi 时，不能
 * 悄悄漏掉某个内置。
 *
 * 两条缺口是已知且刻意的：`llama.cpp` 的工厂没有从包根导出；`codemode`
 * 需要 worker 与 wasm 的打包 seam，第三方宿主没有。漂移门禁把它们显式
 * 登记出来，而不是藏起来。
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  KNOWN_UNEXPORTED_BUILTINS,
  KNOWN_UNPACKAGED_BUILTINS,
  OFFICIAL_BUILTIN_EXTENSIONS,
  OFFICIAL_BUILTIN_NAMES,
} from "./official";

// 工作区把依赖真装在 pi-harness/node_modules（workspace 的依赖目录），
// 与源码同级的布局在两种安装方式下都与 import.meta.dir 对得上
const PKG = join(import.meta.dir, "..", "node_modules", "@earendil-works", "pi-coding-agent");
const REGISTRY = join(PKG, "dist", "extensions", "index.js");

describe("官方内置扩展对齐", () => {
  test("CLI 的内置列表与登记一致（含两条已知缺口）", () => {
    const source = readFileSync(REGISTRY, "utf8");
    const names = [...source.matchAll(/name:\s*"([^"]+)"/g)].map((match) => match[1]!);
    expect(names).toEqual(["llama.cpp", "codemode", "tool-search", "mcp"]);
    // 登记项必须真的还在 CLI 列表里：上游哪天删掉缺口，这里也要跟着改
    for (const known of [...KNOWN_UNEXPORTED_BUILTINS, ...KNOWN_UNPACKAGED_BUILTINS]) {
      expect(names).toContain(known);
    }
    const absent = new Set<string>([...KNOWN_UNEXPORTED_BUILTINS, ...KNOWN_UNPACKAGED_BUILTINS]);
    const reproducible = names.filter((name) => !absent.has(name));
    expect([...OFFICIAL_BUILTIN_NAMES] as string[]).toEqual(reproducible);
  });

  test("复刻的条目沿用 CLI 的 builtin/replaceable 语义", () => {
    expect(OFFICIAL_BUILTIN_EXTENSIONS.map((entry) => (typeof entry === "function" ? "inline" : entry.name))).toEqual([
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

  test("codemode 只登记为不打包，不混进可用内置", () => {
    expect([...KNOWN_UNPACKAGED_BUILTINS]).toEqual(["codemode"]);
    expect([...KNOWN_UNEXPORTED_BUILTINS]).toEqual(["llama.cpp"]);
    expect([...OFFICIAL_BUILTIN_NAMES] as string[]).not.toContain("codemode");
  });
});
