/**
 * artifacts 引导的单测：纯路径逻辑、假 ExtensionAPI 上的 write 处理器，以及
 * `.pi/artifacts/` 的懒建。不建 pi、不建会话——每个夹具都是真临时目录。
 *
 * 本线的核心契约：处理器**只做便利副作用、绝不拦截**——
 * 系统 temp 的新文件原样放行（User 需要写临时文件），交付物去 `.pi/artifacts/`
 * 由提示节引导，写入那里时惰性建树。
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
  ARTIFACTS_RULE,
  artifactsDir,
  artifactsExtension,
  ensureArtifactsDir,
  writeInputTarget,
} from "./artifacts";

// ---------------------------------------------------------------- fixtures

describe("artifacts guidance", () => {
  /** 每个用例一份新基座，放在仓库之下。`ws/` 是会话 cwd；`tmp/` 是夹具 temp 根。 */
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

  function context() {
    return { cwd: workspace, home: join(base, "home") };
  }

  // ------------------------------------------------------ writeInputTarget

  describe("writeInputTarget", () => {
    test("~/ 展开到注入的 home", () => {
      expect(writeInputTarget({ path: "~/x.md" }, context())).toBe(join(base, "home", "x.md"));
      expect(writeInputTarget({ path: "~" }, context())).toBe(join(base, "home"));
    });

    test("相对路径锚定 cwd", () => {
      expect(writeInputTarget({ path: "report.md" }, context())).toBe(join(workspace, "report.md"));
      expect(writeInputTarget({ path: "../tmp/new.md" }, context())).toBe(join(tempRoot, "new.md"));
    });

    test("file_path 被接受为 path 的别名", () => {
      expect(writeInputTarget({ file_path: "a.md" }, context())).toBe(join(workspace, "a.md"));
    });

    test("没有可用路径返回 null", () => {
      expect(writeInputTarget({}, context())).toBeNull();
      expect(writeInputTarget({ path: "" }, context())).toBeNull();
      expect(writeInputTarget({ path: 42 }, context())).toBeNull();
    });
  });

  // ------------------------------------------------------ artifacts dir

  describe("ensureArtifactsDir", () => {
    test("首次调用建树与自忽略文件，根部不写 gitignore", () => {
      ensureArtifactsDir(workspace);
      expect(existsSync(artifactsDir(workspace))).toBe(true);
      expect(readFileSync(join(artifactsDir(workspace), ".gitignore"), "utf8")).toBe("*\n");
      // `.pi/` 同时是用户的 SDK 配置目录：根部绝不写 blanket gitignore。
      expect(existsSync(join(workspace, ".pi", ".gitignore"))).toBe(false);
    });

    test("幂等，且绝不覆盖已有的 .gitignore", () => {
      const artifacts = join(workspace, ".pi", "artifacts");
      mkdirSync(artifacts, { recursive: true });
      writeFileSync(join(artifacts, ".gitignore"), "keep\n");
      ensureArtifactsDir(workspace);
      ensureArtifactsDir(workspace);
      expect(readFileSync(join(artifacts, ".gitignore"), "utf8")).toBe("keep\n");
      expect(existsSync(join(workspace, ".pi", ".gitignore"))).toBe(false);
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

    function handlerOf(pi: ExtensionAPI, registered: Map<string, Array<(...args: unknown[]) => unknown>>) {
      artifactsExtension()(pi);
      return registered.get("tool_call")![0] as (e: unknown, ctx: unknown) => Promise<unknown>;
    }

    test("只注册一个 tool_call 处理器，别无其他", () => {
      const { pi, registered } = fakePi();
      artifactsExtension()(pi);
      expect([...registered.keys()]).toEqual(["tool_call"]);
      expect(registered.get("tool_call")).toHaveLength(1);
    });

    test("temp 根下的新文件放行——绝不拦截（User 需要写临时文件）", async () => {
      const { pi, registered } = fakePi();
      const handler = handlerOf(pi, registered);
      // 夹具 temp 根、字面 /tmp、规范 /private/tmp 拼写都放行。
      for (const target of [join(tempRoot, "report.md"), "/tmp/new.md", "/private/tmp/new.md"]) {
        expect(await handler(writeEvent({ path: target, content: "" }), { cwd: workspace })).toBeUndefined();
      }
    });

    test("任何写入都不返回 block（参数化兜底）", async () => {
      const { pi, registered } = fakePi();
      const handler = handlerOf(pi, registered);
      const existing = join(tempRoot, "existing.md");
      writeFileSync(existing, "keep");
      const inputs = [
        { path: join(tempRoot, "new.md") },
        { path: existing },
        { path: join(workspace, "report.md") },
        { path: join(artifactsDir(workspace), "deliverable.html") },
        { path: "~/scratch.md" },
        { file_path: "/tmp/alias.md" },
      ];
      for (const input of inputs) {
        const result = await handler(writeEvent({ ...input, content: "" }), { cwd: workspace });
        expect(result).toBeUndefined();
      }
    });

    test("工作区写入原样通过，无返回值", async () => {
      const { pi, registered } = fakePi();
      const handler = handlerOf(pi, registered);
      const result = await handler(writeEvent({ path: join(workspace, "report.md"), content: "" }), {
        cwd: workspace,
      });
      expect(result).toBeUndefined();
    });

    test("写入 .pi/artifacts/ 惰性建树", async () => {
      const { pi, registered } = fakePi();
      const handler = handlerOf(pi, registered);
      const target = join(artifactsDir(workspace), "report.md");
      expect(await handler(writeEvent({ path: target, content: "" }), { cwd: workspace })).toBeUndefined();
      expect(readFileSync(join(artifactsDir(workspace), ".gitignore"), "utf8")).toBe("*\n");
      expect(existsSync(join(workspace, ".pi", ".gitignore"))).toBe(false);
    });

    test("write 之外的工具一概不理", async () => {
      const { pi, registered } = fakePi();
      const handler = handlerOf(pi, registered);
      const bash = { type: "tool_call", toolCallId: "t2", toolName: "bash", input: { command: "echo hi > /tmp/x" } };
      expect(await handler(bash, { cwd: workspace })).toBeUndefined();
    });
  });

  // ------------------------------------------------------- prompt rule

  describe("ARTIFACTS_RULE", () => {
    test("是非空 module-level 常量，引导交付物去工作区树", () => {
      expect(typeof ARTIFACTS_RULE).toBe("string");
      expect(ARTIFACTS_RULE.length).toBeGreaterThan(0);
      expect(ARTIFACTS_RULE).toContain(".pi/artifacts/");
    });

    test("引导而非禁止：允许 temp 草稿，不再写「禁止 /tmp」", () => {
      expect(ARTIFACTS_RULE).toContain("temp");
      expect(ARTIFACTS_RULE).not.toContain("Do not create");
    });
  });
});
