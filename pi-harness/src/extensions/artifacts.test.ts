/**
 * artifacts 守卫的单测（搬自 ）：纯路径逻辑、假 ExtensionAPI 上的
 * write 守卫，以及 `.zu/artifacts/` 的懒建。不建 pi、不建会话——每个夹具
 * 都是真临时目录。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ARTIFACTS_RULE,
  artifactsDir,
  artifactsExtension,
  ensureArtifactsDir,
  temporaryWriteTarget,
  writeInputTarget,
} from "./artifacts";

// ---------------------------------------------------------------- fixtures

describe("artifacts guard", () => {
  /**
   * 每个用例一份新基座，放在仓库之下，不在任何 temp 根之内（系统 temp 会
   * 让工作区本身变成「临时」）。`ws/` 是会话 cwd；`tmp/` 是夹具 temp 根，
   * 只由 context 传入的 env 命名（以及该用例补丁 os.tmpdir() 时的系统根）。
   */
  let base: string;
  let workspace: string;
  let tempRoot: string;

  beforeEach(() => {
    mkdirSync(join(import.meta.dir, ".tmp-artifacts"), { recursive: true });
    base = mkdtempSync(join(import.meta.dir, ".tmp-artifacts", "case-"));
    workspace = join(base, "ws");
    tempRoot = join(base, "tmp");
    mkdirSync(workspace, { recursive: true });
    mkdirSync(tempRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(base, { recursive: true, force: true });
  });

  /** 被测的 context：只有 `env.TMPDIR` 指向夹具 temp 根。 */
  function context(env: { TMPDIR?: string; TEMP?: string; TMP?: string } = { TMPDIR: tempRoot }) {
    return { cwd: workspace, env, home: join(base, "home") };
  }

  // ------------------------------------------------ temporaryWriteTarget

  describe("temporaryWriteTarget", () => {
    test("字面 /tmp 根下的新文件命中", () => {
      expect(temporaryWriteTarget({ path: "/tmp/new.md" }, context())).toBe("/tmp/new.md");
    });

    test("os.tmpdir() 下的新文件命中", () => {
      // 单独隔离 os.tmpdir() 的贡献：context 的 env 三项为空，目标要命中
      // 只能靠系统根。
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = tempRoot;
      try {
        const target = join(tmpdir(), "x.md");
        expect(temporaryWriteTarget({ path: target }, context({ TMPDIR: "", TEMP: "", TMP: "" }))).toBe(target);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
    });

    test("env.TMPDIR 下的新文件命中", () => {
      expect(temporaryWriteTarget({ path: join(tempRoot, "x.md") }, context())).toBe(join(tempRoot, "x.md"));
    });

    test("编辑已存在的 temp 文件放行（null）", () => {
      const existing = join(tempRoot, "existing.md");
      writeFileSync(existing, "keep");
      expect(temporaryWriteTarget({ path: existing }, context())).toBeNull();
    });

    test("普通工作区路径放行（null）", () => {
      expect(temporaryWriteTarget({ path: join(workspace, "report.md") }, context())).toBeNull();
    });

    test("cwd 在 temp 里时 .zu/artifacts/ 下的新文件也放行", () => {
      const cwdInTemp = join(tempRoot, "project");
      mkdirSync(cwdInTemp, { recursive: true });
      const target = join(cwdInTemp, ".zu", "artifacts", "x.md");
      expect(
        temporaryWriteTarget({ path: target }, { cwd: cwdInTemp, env: { TMPDIR: tempRoot }, home: join(base, "home") }),
      ).toBeNull();
    });

    test("~/ 展开到注入的 home；home 在 temp 外即放行", () => {
      expect(writeInputTarget({ path: "~/x.md" }, context())).toBe(join(base, "home", "x.md"));
      expect(writeInputTarget({ path: "~" }, context())).toBe(join(base, "home"));
      // 展开后的 home 不在任何 temp 根之下：放行，不拦。
      expect(temporaryWriteTarget({ path: "~/x.md" }, context())).toBeNull();
    });

    test("home 在 temp 根下时展开后仍命中", () => {
      const home = join(tempRoot, "u");
      expect(
        temporaryWriteTarget({ path: "~/x.md" }, { cwd: workspace, env: { TMPDIR: tempRoot }, home }),
      ).toBe(join(home, "x.md"));
    });

    test("相对路径锚定 cwd 解析后命中", () => {
      expect(temporaryWriteTarget({ path: "../tmp/new.md" }, context())).toBe(join(tempRoot, "new.md"));
    });

    test("符号链接父目录解析进 temp 时按 real path 命中", () => {
      const link = join(workspace, "link");
      symlinkSync(tempRoot, link);
      const literal = join(link, "new.md");
      expect(temporaryWriteTarget({ path: literal }, context())).toBe(join(tempRoot, "new.md"));
    });

    test("符号链接的 temp 根拦得住两种拼写（规范与词法）", () => {
      // 根本身经符号链接到达（macOS：/tmp 是指向 /private/tmp 的符号链接，
      // 工具打印的是规范拼写）。模型写哪种都得命中：词法形式靠 env 根，
      // 规范形式靠根的 realpath。
      const real = join(base, "real");
      const link = join(base, "link");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, link);
      const ctx = { cwd: workspace, env: { TMPDIR: link, TEMP: "", TMP: "" }, home: join(base, "home") };
      expect(temporaryWriteTarget({ path: join(link, "new.md") }, ctx)).toBe(join(link, "new.md"));
      expect(temporaryWriteTarget({ path: join(real, "new.md") }, ctx)).toBe(join(real, "new.md"));
    });

    test("父目录符号链接链进符号链接的 temp 根，经规范根命中", () => {
      // 父目录符号链接 → 符号链接的根：父目录的 realpath 落在根的 realpath
      // 上，根集合必须带上它（评审用例②：只有词法根会漏掉）。
      const real = join(base, "real");
      const link = join(base, "link");
      mkdirSync(real, { recursive: true });
      symlinkSync(real, link);
      symlinkSync(link, join(workspace, "chain"));
      const ctx = { cwd: workspace, env: { TMPDIR: link, TEMP: "", TMP: "" }, home: join(base, "home") };
      expect(temporaryWriteTarget({ path: join(workspace, "chain", "new.md") }, ctx)).toBe(join(real, "new.md"));
    });

    test("temp 外的符号链接父目录保持放行", () => {
      const other = join(base, "other");
      mkdirSync(other, { recursive: true });
      const link = join(workspace, "link");
      symlinkSync(other, link);
      expect(temporaryWriteTarget({ path: join(link, "new.md") }, context())).toBeNull();
    });

    test("缺失的父目录按字面判", () => {
      const nested = join(workspace, "no-such-dir", "new.md");
      expect(temporaryWriteTarget({ path: nested }, context())).toBeNull();
    });

    test("没有可用路径就不干预", () => {
      expect(temporaryWriteTarget({}, context())).toBeNull();
      expect(temporaryWriteTarget({ path: "" }, context())).toBeNull();
      expect(temporaryWriteTarget({ path: 42 }, context())).toBeNull();
    });

    test("file_path 被接受为 path 的别名", () => {
      expect(temporaryWriteTarget({ file_path: "/tmp/new.md" }, context())).toBe("/tmp/new.md");
      expect(writeInputTarget({ file_path: "a.md" }, context())).toBe(join(workspace, "a.md"));
    });

    test("env 三项全空也不变", () => {
      expect(temporaryWriteTarget({ path: "/tmp/new.md" }, context({ TMPDIR: "", TEMP: "", TMP: "" }))).toBe(
        "/tmp/new.md",
      );
    });
  });

  // ------------------------------------------------------ artifacts dir

  describe("ensureArtifactsDir", () => {
    test("首次调用建树与两份自忽略文件", () => {
      ensureArtifactsDir(workspace);
      expect(existsSync(artifactsDir(workspace))).toBe(true);
      expect(readFileSync(join(workspace, ".zu", ".gitignore"), "utf8")).toBe("*\n");
      expect(readFileSync(join(artifactsDir(workspace), ".gitignore"), "utf8")).toBe("*\n");
    });

    test("幂等，且绝不覆盖已有的 .gitignore", () => {
      const zu = join(workspace, ".zu");
      mkdirSync(zu, { recursive: true });
      writeFileSync(join(zu, ".gitignore"), "keep\n");
      ensureArtifactsDir(workspace);
      ensureArtifactsDir(workspace);
      expect(readFileSync(join(zu, ".gitignore"), "utf8")).toBe("keep\n");
      expect(readFileSync(join(artifactsDir(workspace), ".gitignore"), "utf8")).toBe("*\n");
    });
  });

  // ------------------------------------------------- artifactsExtension

  describe("artifactsExtension", () => {
    /** 假 ExtensionAPI：按事件名记录 `on` 的注册。 */
    function fakePi() {
      const registered = new Map<string, Array<(...args: unknown[]) => unknown>>();
      const pi = {
        on(event: string, handler: (...args: unknown[]) => unknown) {
          const list = registered.get(event) ?? [];
          list.push(handler);
          registered.set(event, list);
          return () => {
            registered.set(event, (registered.get(event) ?? []).filter((h) => h !== handler));
          };
        },
      };
      return { pi: pi as unknown as ExtensionAPI, registered };
    }

    function writeEvent(input: unknown) {
      return { type: "tool_call", toolCallId: "t1", toolName: "write", input };
    }

    test("只注册一个 tool_call 处理器，别无其他", () => {
      const { pi, registered } = fakePi();
      artifactsExtension()(pi);
      expect([...registered.keys()]).toEqual(["tool_call"]);
      expect(registered.get("tool_call")).toHaveLength(1);
    });

    test("拦下 temp 新文件，原因点名 .zu/artifacts，并记日志", async () => {
      // 守卫读的是真实进程 env，所以测试期间把 TMPDIR 指向夹具根（存/还
      // 原），并让 context 的 env 为空：命中只能来自处理器自己带的 env。
      const saved = process.env.TMPDIR;
      process.env.TMPDIR = tempRoot;
      try {
        const lines: string[] = [];
        const { pi, registered } = fakePi();
        artifactsExtension((line) => lines.push(line))(pi);
        const handler = registered.get("tool_call")![0] as (e: unknown, ctx: unknown) => Promise<unknown>;
        const target = join(tempRoot, "report.md");
        const result = await handler(writeEvent({ path: target, content: "" }), { cwd: workspace });
        expect(result).toEqual({ block: true, reason: expect.stringContaining(".zu/artifacts") });
        expect((result as { reason: string }).reason).toContain(target);
        expect(lines).toHaveLength(1);
      } finally {
        if (saved === undefined) delete process.env.TMPDIR;
        else process.env.TMPDIR = saved;
      }
    });

    test("工作区写入原样通过，无返回值", async () => {
      const { pi, registered } = fakePi();
      artifactsExtension()(pi);
      const handler = registered.get("tool_call")![0] as (e: unknown, ctx: unknown) => Promise<unknown>;
      const result = await handler(writeEvent({ path: join(workspace, "report.md"), content: "" }), {
        cwd: workspace,
      });
      expect(result).toBeUndefined();
    });

    test("已存在的 temp 文件放行（是编辑，不是新交付物）", async () => {
      const existing = join(tempRoot, "existing.md");
      writeFileSync(existing, "keep");
      const { pi, registered } = fakePi();
      artifactsExtension()(pi);
      const handler = registered.get("tool_call")![0] as (e: unknown, ctx: unknown) => Promise<unknown>;
      expect(await handler(writeEvent({ path: existing, content: "patch" }), { cwd: workspace })).toBeUndefined();
    });

    test("放行的 .zu/artifacts/ 写入惰性建树", async () => {
      const { pi, registered } = fakePi();
      artifactsExtension()(pi);
      const handler = registered.get("tool_call")![0] as (e: unknown, ctx: unknown) => Promise<unknown>;
      const target = join(artifactsDir(workspace), "report.md");
      expect(await handler(writeEvent({ path: target, content: "" }), { cwd: workspace })).toBeUndefined();
      expect(readFileSync(join(workspace, ".zu", ".gitignore"), "utf8")).toBe("*\n");
      expect(existsSync(join(artifactsDir(workspace), ".gitignore"))).toBe(true);
    });

    test("write 之外的工具一概不理", async () => {
      const { pi, registered } = fakePi();
      artifactsExtension()(pi);
      const handler = registered.get("tool_call")![0] as (e: unknown, ctx: unknown) => Promise<unknown>;
      const bash = { type: "tool_call", toolCallId: "t2", toolName: "bash", input: { command: "echo hi > /tmp/x" } };
      expect(await handler(bash, { cwd: workspace })).toBeUndefined();
    });
  });

  // ------------------------------------------------------- prompt rule

  describe("ARTIFACTS_RULE", () => {
    test("是非空 module-level 常量，提到工作区树", () => {
      expect(typeof ARTIFACTS_RULE).toBe("string");
      expect(ARTIFACTS_RULE.length).toBeGreaterThan(0);
      expect(ARTIFACTS_RULE).toContain(".zu/artifacts/");
    });
  });
});
