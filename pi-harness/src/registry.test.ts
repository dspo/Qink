/**
 * 内置扩展注册表：命名、`disabledExtensions` 开关与技能归属。除最后一组
 * 外都是纯函数——最后一组证明开关能一路走到真实资源装载器的技能发现。
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bundledSkillDir,
  composeExtensions,
  resolveSkillsBase,
  skillsBase,
  ZU_EXTENSIONS,
  type ZuExtension,
  type ZuExtensionSettings,
} from "./registry";
import { assembleServices } from "./runtime";

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function settings(disabled: string[] = [], raw: Record<string, unknown> = {}): ZuExtensionSettings {
  return { disabled: new Set(disabled), raw };
}

/** 一个注册表条目，没给工厂时用 no-op。 */
function extension(name: string, options: Partial<ZuExtension> = {}): ZuExtension {
  return { name, factory: () => () => {}, ...options };
}

describe("composeExtensions", () => {
  test("空注册表组合出空结果", () => {
    expect(composeExtensions([], settings())).toEqual({ factories: [], skillDirs: [] });
  });

  test("随包注册表名字唯一", () => {
    const names = ZU_EXTENSIONS.map((entry) => entry.name);
    expect(new Set(names).size).toBe(names.length);
  });

  test("启用的条目按注册表顺序变成带名字的 inline 工厂", () => {
    const first = extension("ask");
    const second = extension("todos");
    const composed = composeExtensions([first, second], settings());
    expect(composed.factories.map((factory) => (factory as { name: string }).name)).toEqual([
      "zu:ask",
      "zu:todos",
    ]);
    expect(composed.factories.every((factory) => typeof (factory as { factory: unknown }).factory === "function")).toBe(
      true,
    );
  });

  test("每次组合每个工厂只构建一次，且看得到设置", () => {
    const seen: ZuExtensionSettings[] = [];
    const entry = extension("ask", {
      factory: (given) => {
        seen.push(given);
        return () => {};
      },
    });
    const given = settings([], { sidebarWidth: 232 });
    const composed = composeExtensions([entry], given);
    expect(seen).toEqual([given]);
    expect(composed.factories).toHaveLength(1);
  });

  test("被关掉的扩展跳过，其余照常组合", () => {
    const composed = composeExtensions([extension("ask"), extension("todos")], settings(["ask"]));
    expect(composed.factories.map((factory) => (factory as { name: string }).name)).toEqual(["zu:todos"]);
  });

  test("defaultEnabled=false 保持关闭：v1 没有 opt-in 列表", () => {
    const composed = composeExtensions([extension("artifacts", { defaultEnabled: false }), extension("todos")], settings());
    expect(composed.factories.map((factory) => (factory as { name: string }).name)).toEqual(["zu:todos"]);
  });

  test("重名抛错，即使两份都被关掉", () => {
    expect(() => composeExtensions([extension("ask"), extension("ask")], settings())).toThrow(
      /duplicate Zu extension name "ask"/,
    );
    expect(() =>
      composeExtensions([extension("ask"), extension("ask")], settings(["ask", "ask"])),
    ).toThrow(/duplicate Zu extension name "ask"/);
  });

  test("技能只来自已启用的扩展，去重，按注册表顺序", () => {
    const composed = composeExtensions(
      [
        extension("todos", { skillDirs: ["/skills/todos"] }),
        extension("artifacts", { skillDirs: ["/skills/artifacts"] }),
        extension("ask", { skillDirs: ["/skills/shared", "/skills/todos"] }),
      ],
      settings(["artifacts"]),
    );
    expect(composed.skillDirs).toEqual(["/skills/todos", "/skills/shared"]);
  });

  test("没有 skillDirs 的扩展不贡献路径", () => {
    expect(composeExtensions([extension("gate")], settings()).skillDirs).toEqual([]);
  });
});

describe("skillsBase", () => {
  test("源码布局解析到 pi-harness/skills", () => {
    expect(skillsBase()).toBe(join(import.meta.dir, "..", "skills"));
    expect(skillsBase().replaceAll("\\", "/").endsWith("/pi-harness/skills")).toBe(true);
  });

  test("可执行文件旁的 skills/ 优先（Flatpak / 编译产物布局）", () => {
    const exists = (path: string) => path === join("/app/Helpers", "skills");
    expect(resolveSkillsBase("/app/Helpers", "/src/pi-harness", exists)).toBe("/app/Helpers/skills");
  });

  test("macOS .app：Helpers 旁没有时回落 Contents/Resources/skills", () => {
    const exists = (path: string) => path === "/app/Contents/Resources/skills";
    expect(resolveSkillsBase("/app/Contents/Helpers", "/src/pi-harness", exists))
      .toBe("/app/Contents/Resources/skills");
  });

  test("两种打包位都不存在 → 回落源码树 pi-harness/skills", () => {
    expect(resolveSkillsBase("/app/Helpers", "/src/pi-harness", () => false)).toBe("/src/pi-harness/skills");
  });

  test("扩展拥有的技能是同一基座下的 skills/<name>", () => {
    expect(bundledSkillDir("todos")).toBe(join(skillsBase(), "todos"));
  });
});

describe("技能随开关走到资源装载器", () => {
  function sandbox(): { agentDir: string; cwd: string; skills: string } {
    const root = mkdtempSync(join(tmpdir(), "zu-registry-"));
    roots.push(root);
    const agentDir = join(root, "agent");
    const cwd = join(root, "project");
    const skills = join(root, "skills");
    mkdirSync(agentDir, { recursive: true });
    mkdirSync(cwd, { recursive: true });
    for (const [name, body] of [
      ["todos", "the todos skill"],
      ["ask", "the ask skill"],
    ] as const) {
      mkdirSync(join(skills, name), { recursive: true });
      writeFileSync(
        join(skills, name, "SKILL.md"),
        `---\nname: ${name}\ndescription: ${body}\n---\n\n${body}\n`,
      );
    }
    return { agentDir, cwd, skills };
  }

  async function skillNames(cwd: string, agentDir: string, additionalSkillPaths: string[]): Promise<string[]> {
    const services = await assembleServices({
      id: "skills",
      cwd,
      agentDir,
      out: () => {},
      log: () => {},
      trusted: true,
      additionalSkillPaths,
    });
    return services.resourceLoader.getSkills().skills.map((skill) => skill.name);
  }

  test("启用的扩展技能加载，关掉的不加载", async () => {
    const { agentDir, cwd, skills } = sandbox();
    const registry = [
      extension("todos", { skillDirs: [join(skills, "todos")] }),
      extension("ask", { skillDirs: [join(skills, "ask")] }),
    ];

    // pi 也会发现开发者自己的 `~/.agents/skills`，所以只断言成员，不断言全表
    const enabled = composeExtensions(registry, settings());
    const onNames = await skillNames(cwd, agentDir, enabled.skillDirs);
    expect(onNames).toContain("todos");
    expect(onNames).toContain("ask");

    const off = composeExtensions(registry, settings(["todos"]));
    const offNames = await skillNames(cwd, agentDir, off.skillDirs);
    expect(offNames).toContain("ask");
    expect(offNames).not.toContain("todos");
  });
});
