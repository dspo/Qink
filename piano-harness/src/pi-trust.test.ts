import { describe, test, expect, beforeEach } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { projectTrust, readTrustStore } from "./pi-trust";

describe("pi 项目信任存储（trust.json）", () => {
  let base: string;
  let agentDir: string;
  beforeEach(() => {
    // macOS 的 /var 是 /private/var 的符号链接：trust.json 的键经 realpath 规范化，用例路径同源
    base = realpathSync.native(mkdtempSync(`${tmpdir()}/pi-trust-`));
    agentDir = join(base, "agent");
    mkdirSync(agentDir, { recursive: true });
  });

  test("缺文件 → 全部未裁决，不报错", () => {
    const store = readTrustStore(agentDir);
    expect([...store.decisions]).toEqual([]);
    expect(store.error).toBeUndefined();
    expect(projectTrust(agentDir, base)).toBe("undecided");
  });

  test("最近祖先为准：子目录可覆盖父目录的信任", () => {
    mkdirSync(join(base, "proj/sub"), { recursive: true });
    writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [join(base, "proj")]: true, [join(base, "proj/sub")]: false }));
    expect(projectTrust(agentDir, join(base, "proj/sub/deep/er"))).toBe("untrusted");
    expect(projectTrust(agentDir, join(base, "proj/other"))).toBe("trusted");
    expect(projectTrust(agentDir, base)).toBe("undecided");
  });

  test("不存在的 cwd 也能裁决（沿 resolve 路径向上），符号链接 cwd 按 realpath 对齐", () => {
    const real = join(base, "real");
    mkdirSync(join(real, "child"), { recursive: true });
    symlinkSync(real, join(base, "link"));
    writeFileSync(join(agentDir, "trust.json"), JSON.stringify({ [real]: true }));
    expect(projectTrust(agentDir, join(base, "link/child/not-yet"))).toBe("trusted");
  });

  test("BOM、null 清除、坏值忽略", () => {
    mkdirSync(join(base, "a"), { recursive: true });
    mkdirSync(join(base, "b"), { recursive: true });
    writeFileSync(
      join(agentDir, "trust.json"),
      "\uFEFF" + JSON.stringify({ [join(base, "a")]: true, [join(base, "b")]: "yes", [base]: null }),
    );
    const store = readTrustStore(agentDir);
    expect(store.error).toBeUndefined();
    expect([...store.decisions.keys()].sort()).toEqual([join(base, "a")]);
  });

  test("坏 JSON → 空存储 + error（不抛）", () => {
    writeFileSync(join(agentDir, "trust.json"), "{ not json");
    const store = readTrustStore(agentDir);
    expect(store.decisions.size).toBe(0);
    expect(store.error).toContain("不是合法 JSON");
  });
});
