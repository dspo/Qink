/**
 * 配置值解析测试：${NAME}/$NAME 内插、$$/$! 转义、非变量名形态原样、
 * `!命令` 执行与缓存、变量缺失报错（带 description）、headers 批量解析。
 */

import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  clearConfigValueCache,
  isCommandConfigValue,
  resolveConfigValue,
  resolveConfigValueOrThrow,
  resolveHeadersOrThrow,
} from "./config-value";

/** 环境变量打点（测试内设置，结束恢复）。 */
const savedEnv = new Map<string, string | undefined>();

function setEnv(name: string, value: string | undefined): void {
  if (!savedEnv.has(name)) savedEnv.set(name, process.env[name]);
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
}

afterEach(() => {
  for (const [name, value] of savedEnv) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  savedEnv.clear();
  clearConfigValueCache();
});

describe("resolveConfigValue：模板", () => {
  test("${NAME} 与 $NAME 都内插环境变量", () => {
    setEnv("CV_TEST_TOKEN", "sekret");
    setEnv("CV_TEST_PREFIX", "Bearer");
    expect(resolveConfigValue("${CV_TEST_TOKEN}")).toBe("sekret");
    expect(resolveConfigValue("$CV_TEST_TOKEN")).toBe("sekret");
    expect(resolveConfigValue("${CV_TEST_PREFIX} ${CV_TEST_TOKEN}")).toBe("Bearer sekret");
    expect(resolveConfigValue("pre-$CV_TEST_TOKEN-post")).toBe("pre-sekret-post");
  });

  test("$$ 与 $! 是字面转义；其余非变量名形态原样保留", () => {
    setEnv("CV_TEST_X", "x");
    expect(resolveConfigValue("$$CV_TEST_X")).toBe("$CV_TEST_X"); // $$ → $，后面是普通文本
    expect(resolveConfigValue("$!bang")).toBe("!bang");
    expect(resolveConfigValue("$1")).toBe("$1");
    expect(resolveConfigValue("${1bad}")).toBe("${1bad}");
    expect(resolveConfigValue("${unterminated")).toBe("${unterminated");
    expect(resolveConfigValue("a$-b")).toBe("a$-b");
    expect(resolveConfigValue("plain")).toBe("plain");
    expect(resolveConfigValue("")).toBe("");
  });

  test("变量未设置或空串 → undefined（缺失）", () => {
    setEnv("CV_TEST_MISSING", undefined);
    setEnv("CV_TEST_EMPTY", "");
    expect(resolveConfigValue("${CV_TEST_MISSING}")).toBeUndefined();
    expect(resolveConfigValue("a${CV_TEST_MISSING}b")).toBeUndefined();
    expect(resolveConfigValue("${CV_TEST_EMPTY}")).toBeUndefined();
  });
});

describe("resolveConfigValue：shell 命令", () => {
  test("!命令取 stdout（trim），并进程内缓存（第二次不再执行）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "config-value-"));
    const file = join(dir, "count");
    await writeFile(file, "", "utf8");
    const command = `!printf x>>${file}; wc -c <${file}`;
    try {
      expect(isCommandConfigValue(command)).toBe(true);
      expect(resolveConfigValue(command)).toBe("1"); // 执行一次，文件 1 字节
      expect(resolveConfigValue(command)).toBe("1"); // 缓存命中：文件没再增长
      clearConfigValueCache();
      expect(resolveConfigValue(command)).toBe("2"); // 清缓存后真再执行
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("命令失败（非零退出）→ undefined", () => {
    expect(resolveConfigValue("!exit 3")).toBeUndefined();
    expect(resolveConfigValue("!no-such-command-xyz-981")).toBeUndefined();
  });

  test("失败不缓存：条件满足后再解析即成功；成功结果照旧缓存", async () => {
    const dir = await mkdtemp(join(tmpdir(), "config-value-retry-"));
    const file = join(dir, "token");
    const command = `!cat ${file}`;
    try {
      expect(resolveConfigValue(command)).toBeUndefined(); // 文件不在：失败
      await writeFile(file, "tok", "utf8");
      expect(resolveConfigValue(command)).toBe("tok"); // 失败没被缓存：瞬态失败可恢复
      await writeFile(file, "tok2", "utf8");
      expect(resolveConfigValue(command)).toBe("tok"); // 成功结果进缓存，不再执行
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe("resolveConfigValueOrThrow", () => {
  test("缺失变量抛错：错误带 description 与变量名", () => {
    setEnv("CV_TEST_MISSING", undefined);
    expect(() => resolveConfigValueOrThrow("${CV_TEST_MISSING}", 'MCP 服务器 "docs" header "Authorization"'))
      .toThrow(/docs.*Authorization.*CV_TEST_MISSING/s);
  });

  test("命令失败抛错：错误带 description 与命令文本", () => {
    expect(() => resolveConfigValueOrThrow("!exit 3", 'MCP 服务器 "docs" env "TOKEN"'))
      .toThrow(/docs.*TOKEN.*exit 3/s);
  });

  test("成功路径原样返回", () => {
    setEnv("CV_TEST_OK", "ok");
    expect(resolveConfigValueOrThrow("$CV_TEST_OK", "d")).toBe("ok");
    expect(resolveConfigValueOrThrow("!printf hi", "d")).toBe("hi");
  });
});

describe("resolveHeadersOrThrow", () => {
  test("逐条解析；undefined 原样通过", () => {
    setEnv("CV_TEST_H", "hv");
    expect(resolveHeadersOrThrow(undefined, "d")).toBeUndefined();
    expect(resolveHeadersOrThrow({ a: "$CV_TEST_H", b: "!printf lit", c: "raw" }, '服务器 "s"')).toEqual({
      a: "hv",
      b: "lit",
      c: "raw",
    });
  });

  test("任一条解析失败抛错并点名 header", () => {
    setEnv("CV_TEST_MISSING", undefined);
    expect(() => resolveHeadersOrThrow({ Authorization: "Bearer ${CV_TEST_MISSING}" }, 'MCP 服务器 "docs"'))
      .toThrow(/docs.*Authorization.*CV_TEST_MISSING/s);
  });
});

describe("缓存", () => {
  test("clearConfigValueCache 后同一命令值重新执行（读文件验证）", async () => {
    const dir = await mkdtemp(join(tmpdir(), "config-value-clear-"));
    const file = join(dir, "f");
    try {
      await writeFile(file, "content", "utf8");
      const command = `!cat ${file}`;
      expect(resolveConfigValue(command)).toBe("content");
      await writeFile(file, "changed", "utf8");
      expect(resolveConfigValue(command)).toBe("content"); // 仍旧缓存
      clearConfigValueCache();
      expect(resolveConfigValue(command)).toBe("changed");
      expect(await readFile(file, "utf8")).toBe("changed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
