import { describe, expect, test } from "bun:test";
import { aggregateManifests, validateManifest } from "./manifest";

/** 合法 manifest（pi 形状的最小样本）：正例基线 */
const validManifest = {
  schemaVersion: 1,
  id: "demo",
  version: "0.1.2",
  surfaces: [
    {
      kind: "demo-session",
      hosting: "web-app",
      restore: "auto",
      termination: "graceful",
      graceMs: 10000,
      title: "对话",
      glyph: "chat",
    },
  ],
  runtime: { type: "sidecar", binary: "zu", envOverride: "STEER_PI_HARNESS", protocolVersion: 2 },
  capabilities: ["settings.read"],
  settings: {
    sections: [
      {
        id: "demo",
        title: "Demo",
        fields: [
          {
            key: "disabledExtensions",
            type: "string-set",
            label: "禁用的扩展",
            default: [],
            enumValues: [{ value: "ask", label: "Ask 提问" }],
          },
        ],
      },
    ],
  },
  metrics: [
    {
      name: "steer_tokens_total",
      kind: "counter",
      help: "累计 token",
      labels: [{ key: "kind", values: ["input", "output"] }],
    },
  ],
};

describe("validateManifest 正例", () => {
  test("合法 manifest 过", () => {
    const result = validateManifest(validManifest);
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.manifest?.id).toBe("demo");
  });

  test("surfaces 可为空、runtime/settings/metrics 可缺省（mermaid / monitor 锚点）", () => {
    const result = validateManifest({
      schemaVersion: 1,
      id: "mermaid",
      version: "0.1.2",
      surfaces: [],
      capabilities: [],
    });
    expect(result.ok).toBe(true);
  });
});

describe("validateManifest 负例", () => {
  test("非法 hosting 值（wasm 是 kind 不是 hosting）", () => {
    const bad = {
      ...validManifest,
      surfaces: [{ ...validManifest.surfaces[0], hosting: "wasm" }],
    };
    const result = validateManifest(bad, "subapps/bad.ts");
    expect(result.ok).toBe(false);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(result.issues[0]?.file).toBe("subapps/bad.ts");
    expect(result.issues[0]?.field).toBe("/surfaces/0/hosting");
  });

  test("缺必填字段（graceMs）定位到对象与字段名", () => {
    const { graceMs: _omitted, ...surface } = validManifest.surfaces[0];
    const bad = { ...validManifest, surfaces: [surface] };
    const result = validateManifest(bad, "subapps/bad.ts");
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.reason.includes("graceMs"))).toBe(true);
  });

  test("标签值域外：enum 默认值不在 enumValues 值域内", () => {
    const bad = {
      ...validManifest,
      settings: {
        sections: [
          {
            id: "demo",
            title: "Demo",
            fields: [
              {
                key: "mode",
                type: "enum",
                label: "模式",
                default: "域外值",
                enumValues: [{ value: "a", label: "A" }],
              },
            ],
          },
        ],
      },
    };
    const result = validateManifest(bad, "subapps/bad.ts");
    expect(result.ok).toBe(false);
    expect(
      result.issues.some(
        (issue) =>
          issue.field === "/settings/sections/0/fields/0/default" &&
          issue.reason.includes("值域"),
      ),
    ).toBe(true);
  });

  test("string-set 缺 enumValues（§10.1 必填）", () => {
    const bad = {
      ...validManifest,
      settings: {
        sections: [
          {
            id: "demo",
            title: "Demo",
            fields: [{ key: "disabledExtensions", type: "string-set", label: "禁用的扩展", default: [] }],
          },
        ],
      },
    };
    const result = validateManifest(bad);
    expect(result.ok).toBe(false);
    expect(
      result.issues.some((issue) => issue.field === "/settings/sections/0/fields/0/enumValues"),
    ).toBe(true);
  });
});

describe("aggregateManifests", () => {
  test("重复 kind 由聚合器拒，定位到后声明者文件", () => {
    const first = { ...validManifest, id: "first", surfaces: [{ ...validManifest.surfaces[0], kind: "session" }] };
    const second = { ...validManifest, id: "second", surfaces: [{ ...validManifest.surfaces[0], kind: "session" }] };
    const result = aggregateManifests([
      { file: "subapps/first.ts", value: first },
      { file: "subapps/second.ts", value: second },
    ]);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((candidate) => candidate.field === "/surfaces/0/kind");
    expect(issue?.file).toBe("subapps/second.ts");
    expect(issue?.reason).toContain("session");
    expect(issue?.reason).toContain("subapps/first.ts");
  });

  test("重复 id 拒（设置分区按 appId 寻址）", () => {
    const result = aggregateManifests([
      { file: "subapps/a.ts", value: validManifest },
      { file: "subapps/b.ts", value: { ...validManifest, surfaces: [] } },
    ]);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.file === "subapps/b.ts" && issue.field === "/id")).toBe(true);
  });

  test("topLevel 根键跨应用撞名拒（评审 th_YAW8HD：撞名静默互相覆盖）", () => {
    const withTopLevel = (id: string) => ({
      ...validManifest,
      id,
      surfaces: [],
      settings: {
        sections: [{
          id, title: id,
          fields: [{ key: "home", type: "string", label: "主页", topLevel: true, default: "x" }],
        }],
      },
    });
    const result = aggregateManifests([
      { file: "subapps/a.ts", value: withTopLevel("a") },
      { file: "subapps/b.ts", value: withTopLevel("b") },
    ]);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((candidate) => candidate.field === "/settings/sections/0/fields/0/key");
    expect(issue?.file).toBe("subapps/b.ts");
    expect(issue?.reason).toContain("home");
    expect(issue?.reason).toContain("subapps/a.ts");
  });

  test("单份非法不拖累其余份的聚合结果", () => {
    const result = aggregateManifests([
      { file: "subapps/good.ts", value: validManifest },
      { file: "subapps/bad.ts", value: { schemaVersion: 2 } },
    ]);
    expect(result.ok).toBe(false);
    expect(result.apps.map((app) => app.id)).toEqual(["demo"]);
    expect(result.issues.every((issue) => issue.file === "subapps/bad.ts")).toBe(true);
  });
});

describe("真实 subapps 注册表（漂移守卫）", () => {
  test("六应用七 kind 聚合过", async () => {
    const ids = ["pi", "codespace", "terminal", "thinking", "browser", "mermaid"];
    const entries = await Promise.all(
      ids.map(async (id) => ({
        file: `subapps/${id}.ts`,
        value: (await import(`../../../subapps/${id}.ts`)).default,
      })),
    );
    const result = aggregateManifests(entries);
    expect(result.issues).toEqual([]);
    expect(result.ok).toBe(true);
    expect(result.apps.map((app) => app.id)).toEqual(ids);
    const kinds = result.apps.flatMap((app) => app.surfaces.map((surface) => surface.kind)).sort();
    expect(kinds).toEqual(["codespace", "session", "subsession", "terminal", "thinking", "wasm", "web"]);
  });
});