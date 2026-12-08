// 扩展名册同步守卫正反例（docs/subapp-framework.md §10.2/§11.5，PR2 任务 B2）：
// 正例——夹具名册与 enumValues 相等 ok；真实 pi.ts enumValues ≡ 真实 pi-harness
// 名册（registry.ts ZU_EXTENSIONS + runtime.ts 装配点，工厂定义解析扩展名）；
// 反例——名册缺项/陈旧多项、形状漂移（注册表/装配点/工厂定义/常量解引用）、
// 撞名/重复都必须红。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assemblyFactories,
  checkRosterSync,
  declaredEnumValues,
  extractFactoryCalls,
  factoryExtensionName,
  loadExtensionSources,
  registryFactories,
} from "./check-extension-roster";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// ---- 夹具（形状与真实源码同款，守卫只认形状不认文件）----

const FIX_REGISTRY = `
export const ZU_EXTENSIONS: ZuExtension[] = [visualizeExtensionEntry()];
`;

const FIX_RUNTIME = `
      const composed = composeExtensions(
        [...ZU_EXTENSIONS, askExtensionEntry(askBridge), todosExtensionEntry(options.id, stateDir)],
        zuSettings,
      );
`;

const FIX_SOURCES: Record<string, string> = {
  "visualize.ts": `
export const VISUALIZE_TOOL_NAME = "visualize";
export function visualizeExtensionEntry(): ZuExtension {
  return { name: VISUALIZE_TOOL_NAME, factory: visualizeExtension() };
}
`,
  "ask.ts": `
export function askExtensionEntry(bridge: AskExtensionHost): ZuExtension {
  return { name: "ask", factory: askExtension(bridge) };
}
`,
  "todos.ts": `
export function todosExtensionEntry(sessionId: string, stateDir: string): ZuExtension {
  return {
    name: "todos",
    factory: todosExtension(sessionId, stateDir),
  };
}
`,
};

const FIX_ROSTER = ["visualize", "ask", "todos"];

function fixturePi(values: string[]): string {
  const entries = values.map((v) => `{ value: "${v}", label: "标签" }`).join(", ");
  return `
export default {
  settings: { sections: [{ id: "pi", title: "Pi 会话", fields: [
    { key: "disabledExtensions", type: "string-set", topLevel: true, default: [],
      enumValues: [${entries}] },
  ] }] },
} satisfies SubAppManifest;
`;
}

describe("check-extension-roster 守卫", () => {
  test("正例：夹具名册与 enumValues 相等 → ok（常量名解引用 + 装配追加）", () => {
    const result = checkRosterSync(fixturePi(FIX_ROSTER), FIX_REGISTRY, FIX_RUNTIME, FIX_SOURCES);
    expect(result.ok).toBe(true);
    expect(result.roster).toEqual(FIX_ROSTER);
    expect(result.declared).toEqual(FIX_ROSTER);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual([]);
  });

  test("正例：真实 pi.ts enumValues ≡ 真实 pi-harness 名册（六扩展，声明序）", () => {
    const result = checkRosterSync(
      readFileSync(join(root, "subapps", "pi.ts"), "utf8"),
      readFileSync(join(root, "pi-harness", "src", "registry.ts"), "utf8"),
      readFileSync(join(root, "pi-harness", "src", "runtime.ts"), "utf8"),
      loadExtensionSources(root),
    );
    expect(result.ok).toBe(true);
    expect(result.roster).toEqual(["visualize", "ask", "title", "todos", "queue", "context"]);
    expect(result.declared).toEqual(result.roster);
  });

  test("反例：名册有而 enumValues 缺（用户关不掉真实扩展）→ 红并列缺项", () => {
    const result = checkRosterSync(
      fixturePi(["visualize", "ask"]),
      FIX_REGISTRY,
      FIX_RUNTIME,
      FIX_SOURCES,
    );
    expect(result.ok).toBe(false);
    expect(result.missing).toEqual(["todos"]);
    expect(result.extra).toEqual([]);
  });

  test("反例：enumValues 多出陈旧值（名册无）→ 红并列多项", () => {
    const result = checkRosterSync(
      fixturePi([...FIX_ROSTER, "ghost"]),
      FIX_REGISTRY,
      FIX_RUNTIME,
      FIX_SOURCES,
    );
    expect(result.ok).toBe(false);
    expect(result.missing).toEqual([]);
    expect(result.extra).toEqual(["ghost"]);
  });

  test("反例：ZU_EXTENSIONS 字面量缺失（形状漂移）→ 抛", () => {
    expect(() => registryFactories("export const OTHER: ZuExtension[] = [];")).toThrow(
      /ZU_EXTENSIONS/,
    );
  });

  test("反例：装配点缺失（形状漂移）→ 抛", () => {
    expect(() => assemblyFactories("const x = 1;")).toThrow(/composeExtensions/);
  });

  test("反例：装配点展开未知注册表 → 抛", () => {
    const runtime = FIX_RUNTIME.replace("...ZU_EXTENSIONS", "...OTHER_EXTENSIONS");
    expect(() => assemblyFactories(runtime)).toThrow(/未知注册表/);
  });

  test("反例：装配点未展开 ZU_EXTENSIONS（名册缺静态注册表）→ 抛", () => {
    const runtime = FIX_RUNTIME.replace("...ZU_EXTENSIONS, ", "");
    expect(() => assemblyFactories(runtime)).toThrow(/未展开 ZU_EXTENSIONS/);
  });

  test("反例：工厂定义找不到 → 抛", () => {
    expect(() => factoryExtensionName("ghostExtensionEntry", FIX_SOURCES)).toThrow(/未在/);
  });

  test("反例：name 常量解不出（形状漂移）→ 抛", () => {
    const sources = {
      "visualize.ts": FIX_SOURCES["visualize.ts"].replace(
        'export const VISUALIZE_TOOL_NAME = "visualize";',
        "",
      ),
    };
    expect(() => factoryExtensionName("visualizeExtensionEntry", sources)).toThrow(/无法解引用/);
  });

  test("反例：名册撞名（静态与装配同名扩展）→ 抛", () => {
    const sources = {
      ...FIX_SOURCES,
      "ask.ts": FIX_SOURCES["ask.ts"].replace('name: "ask"', 'name: "visualize"'),
    };
    expect(() => checkRosterSync(fixturePi(FIX_ROSTER), FIX_REGISTRY, FIX_RUNTIME, sources)).toThrow(
      /撞名/,
    );
  });

  test("反例：enumValues 重复值 → 抛", () => {
    expect(() => declaredEnumValues(fixturePi(["ask", "ask"]))).toThrow(/重复值/);
  });

  test("反例：数组条目非工厂调用形状 → 抛", () => {
    expect(() => extractFactoryCalls("visualizeExtensionEntry(), bareEntry")).toThrow(
      /工厂调用形状/,
    );
  });

  test("正例：装配点嵌套调用实参不干扰顶层切分", () => {
    const runtime = `
      const composed = composeExtensions(
        [...ZU_EXTENSIONS, todosExtensionEntry(options.id, join(a, b))],
        zuSettings,
      );
`;
    expect(assemblyFactories(runtime)).toEqual(["todosExtensionEntry"]);
  });
});