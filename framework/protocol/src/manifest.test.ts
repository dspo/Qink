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
  runtime: {
    type: "sidecar",
    binary: "zu",
    distDir: "pi-harness/dist",
    envOverride: "STEER_PI_HARNESS",
    protocolVersion: 2,
    singleton: true,
  },
  // web-app surface 的入口（hosting "web-app" ⇒ 必须声明，见语义规则）
  webApp: { entry: "qrc:///steer/demo-app/index.html" },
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

/** 替换 settings 首个分区字段列表的便利构造（负例直驱单字段） */
const withSettingsField = (field: unknown) => ({
  ...validManifest,
  settings: { sections: [{ id: "demo", title: "Demo", fields: [field] }] },
});
/** 替换 metrics 的便利构造 */
const withMetrics = (metrics: unknown[]) => ({ ...validManifest, metrics });

describe("validateManifest 严格化负例（评审 th_062BNQ）", () => {
  test("可选键拼错 topLeve（字段对象）拒——错位静默失效的拼错入口", () => {
    const bad = withSettingsField({ key: "home", type: "string", label: "主页", default: "x", topLeve: true });
    const result = validateManifest(bad, "subapps/bad.ts");
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.reason.includes("topLeve"))).toBe(true);
  });

  test("surface 可选键拼错 tite 拒", () => {
    const bad = { ...validManifest, surfaces: [{ ...validManifest.surfaces[0], tite: "x" }] };
    const result = validateManifest(bad);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.reason.includes("tite"))).toBe(true);
  });

  test("manifest 顶层键拼错 metricss 拒", () => {
    const result = validateManifest({ ...validManifest, metricss: [] });
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.reason.includes("metricss"))).toBe(true);
  });

  test("runtime sidecar 可选键拼错 loginShellEnvi 拒（union 各支严格化）", () => {
    const bad = {
      ...validManifest,
      runtime: {
        type: "sidecar",
        binary: "zu",
        distDir: "pi-harness/dist",
        envOverride: "X",
        protocolVersion: 2,
        singleton: true,
        loginShellEnvi: true,
      },
    };
    const result = validateManifest(bad);
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.reason.includes("loginShellEnvi"))).toBe(true);
  });

  test("number 默认值为字符串 \"abc\" 拒", () => {
    const result = validateManifest(withSettingsField({ key: "count", type: "number", label: "计数", default: "abc" }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/settings/sections/0/fields/0/default" && i.reason.includes("有限数值"))).toBe(true);
  });

  test("number 默认值越界（min/max）拒", () => {
    const result = validateManifest(withSettingsField({ key: "count", type: "number", label: "计数", default: 99, min: 0, max: 10 }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/settings/sections/0/fields/0/default" && i.reason.includes("越界"))).toBe(true);
  });

  test("boolean 默认值 \"yes\" 拒", () => {
    const result = validateManifest(withSettingsField({ key: "flag", type: "boolean", label: "开关", default: "yes" }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.reason.includes("布尔"))).toBe(true);
  });

  test("string 默认值 42 拒", () => {
    const result = validateManifest(withSettingsField({ key: "name", type: "string", label: "名称", default: 42 }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.reason.includes("字符串"))).toBe(true);
  });

  test("string-set 默认值非数组 \"a\" 拒（即便元素在值域内）", () => {
    const result = validateManifest(withSettingsField({
      key: "tags", type: "string-set", label: "标签", default: "a",
      enumValues: [{ value: "a", label: "A" }],
    }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/settings/sections/0/fields/0/default" && i.reason.includes("数组"))).toBe(true);
  });

  test("enumValues 的 value 重复拒（valueRole 歧义）", () => {
    const result = validateManifest(withSettingsField({
      key: "mode", type: "enum", label: "模式", default: "a",
      enumValues: [{ value: "a", label: "A" }, { value: "a", label: "A2" }],
    }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/settings/sections/0/fields/0/enumValues/1/value" && i.reason.includes("重复"))).toBe(true);
  });

  test("min > max 拒", () => {
    const result = validateManifest(withSettingsField({ key: "count", type: "number", label: "计数", default: 5, min: 10, max: 0 }));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/settings/sections/0/fields/0/min" && i.reason.includes("大于"))).toBe(true);
  });
});

/** 替换 runtime 的便利构造（sidecar 声明字段正反例直驱） */
const withRuntime = (runtime: unknown) => ({ ...validManifest, runtime });
/** 合法 sidecar runtime 的最小样本（必填齐备、可选全缺） */
const MINIMAL_SIDECAR = {
  type: "sidecar",
  binary: "zu",
  distDir: "pi-harness/dist",
  envOverride: "STEER_PI_HARNESS",
  protocolVersion: 2,
  singleton: true,
};

describe("sidecar runtime 声明字段（qink-plugin-shell 简报 §5：distDir/singleton/framing/devOnly/bundle）", () => {
  test("正例：必填齐备、可选全缺 → 过，可选字段不凭空出现", () => {
    const result = validateManifest(withRuntime(MINIMAL_SIDECAR), "subapps/pi.ts");
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    const runtime = result.manifest?.runtime as Record<string, unknown>;
    expect(runtime.distDir).toBe("pi-harness/dist");
    expect(runtime.singleton).toBe(true);
    expect("framing" in runtime).toBe(false);
    expect("devOnly" in runtime).toBe(false);
    expect("bundle" in runtime).toBe(false);
  });

  test("正例：全部可选字段在场（length-prefix / devOnly / bundle files+dirs）→ 过且值原样保留", () => {
    const result = validateManifest(
      withRuntime({
        ...MINIMAL_SIDECAR,
        binary: "demo",
        distDir: "demos/demo/dist",
        singleton: false,
        framing: "length-prefix",
        devOnly: true,
        bundle: { files: ["photon_rs_bg.wasm"], dirs: ["skills"] },
      }),
    );
    expect(result.ok).toBe(true);
    const runtime = result.manifest?.runtime as Record<string, unknown>;
    expect(runtime.singleton).toBe(false);
    expect(runtime.framing).toBe("length-prefix");
    expect(runtime.devOnly).toBe(true);
    expect(runtime.bundle).toEqual({ files: ["photon_rs_bg.wasm"], dirs: ["skills"] });
  });

  test("正例：framing 显式 newline、bundle 只有 files 或只有 dirs → 过", () => {
    for (const runtime of [
      { ...MINIMAL_SIDECAR, framing: "newline" },
      { ...MINIMAL_SIDECAR, bundle: { files: ["a.wasm"] } },
      { ...MINIMAL_SIDECAR, bundle: { dirs: ["skills"] } },
    ]) {
      const result = validateManifest(withRuntime(runtime));
      expect(result.ok).toBe(true);
    }
  });

  test("反例：缺 distDir / 缺 singleton（必填，两种生命周期模型没有安全缺省）→ 拒并点名缺的字段", () => {
    const { distDir: _distDir, ...noDistDir } = MINIMAL_SIDECAR;
    const { singleton: _singleton, ...noSingleton } = MINIMAL_SIDECAR;
    // union 各支逐支报错：sidecar 支的 required 错误落在 /runtime（对象级），其余支的
    // 噪声（in-process-engine 要求 engine 等）与既有 hosting 负例同款，只认点名的那条
    for (const [runtime, missing] of [
      [noDistDir, "distDir"],
      [noSingleton, "singleton"],
    ] as const) {
      const result = validateManifest(withRuntime(runtime), "subapps/bad.ts");
      expect(result.ok).toBe(false);
      const issue = result.issues.find(
        (candidate) => candidate.field === "/runtime" && candidate.reason.includes(missing),
      );
      expect(issue?.file).toBe("subapps/bad.ts");
      expect(issue?.reason).toContain("required");
    }
  });

  test("反例：framing 枚举外（crlf）→ 拒，错误附允许值", () => {
    const result = validateManifest(withRuntime({ ...MINIMAL_SIDECAR, framing: "crlf" }), "subapps/bad.ts");
    expect(result.ok).toBe(false);
    const framingIssues = result.issues.filter((candidate) => candidate.field === "/runtime/framing");
    expect(framingIssues.length).toBeGreaterThan(0);
    expect(framingIssues.some((issue) => issue.reason.includes("newline"))).toBe(true);
    expect(framingIssues.some((issue) => issue.reason.includes("length-prefix"))).toBe(true);
  });

  test("反例：singleton 非布尔（\"yes\" / 缺省）、devOnly 非布尔 → 拒", () => {
    for (const [runtime, field] of [
      [{ ...MINIMAL_SIDECAR, singleton: "yes" }, "/runtime/singleton"],
      [{ ...MINIMAL_SIDECAR, singleton: 1 }, "/runtime/singleton"],
      [{ ...MINIMAL_SIDECAR, devOnly: "yes" }, "/runtime/devOnly"],
    ] as const) {
      const result = validateManifest(withRuntime(runtime));
      expect(result.ok).toBe(false);
      expect(result.issues.some((candidate) => candidate.field === field)).toBe(true);
    }
  });

  test("反例：bundle 形状错（files 非数组 / dirs 元素非字符串 / 拼错键 filez / bundle 非对象）→ 拒", () => {
    for (const [runtime, field] of [
      [{ ...MINIMAL_SIDECAR, bundle: { files: "photon_rs_bg.wasm" } }, "/runtime/bundle/files"],
      [{ ...MINIMAL_SIDECAR, bundle: { dirs: ["skills", 42] } }, "/runtime/bundle/dirs/1"],
      [{ ...MINIMAL_SIDECAR, bundle: { filez: ["a.wasm"] } }, "/runtime/bundle"],
      [{ ...MINIMAL_SIDECAR, bundle: ["a.wasm"] }, "/runtime/bundle"],
    ] as const) {
      const result = validateManifest(withRuntime(runtime));
      expect(result.ok).toBe(false);
      expect(result.issues.some((candidate) => candidate.field === field)).toBe(true);
    }
  });

  test("反例：可选键拼错 singlton / devOny / framming / bundl → 拒（严格化，不静默失效）", () => {
    for (const misspelled of ["singlton", "devOny", "framming", "bundl"]) {
      const result = validateManifest(withRuntime({ ...MINIMAL_SIDECAR, [misspelled]: true }));
      expect(result.ok).toBe(false);
      expect(result.issues.some((candidate) => candidate.reason.includes(misspelled))).toBe(true);
    }
  });

  test("反例：空串（binary / distDir / envOverride / controlRoute / bundle 元素）→ 拒，与运行时 fail-safe 的非空判定同口径", () => {
    for (const [runtime, field] of [
      [{ ...MINIMAL_SIDECAR, binary: "" }, "/runtime/binary"],
      [{ ...MINIMAL_SIDECAR, distDir: "" }, "/runtime/distDir"],
      [{ ...MINIMAL_SIDECAR, envOverride: "" }, "/runtime/envOverride"],
      [{ ...MINIMAL_SIDECAR, controlRoute: "" }, "/runtime/controlRoute"],
      [{ ...MINIMAL_SIDECAR, bundle: { files: [""] } }, "/runtime/bundle/files/0"],
      [{ ...MINIMAL_SIDECAR, bundle: { dirs: [""] } }, "/runtime/bundle/dirs/0"],
    ] as const) {
      const result = validateManifest(withRuntime(runtime), "subapps/empty.ts");
      expect(result.ok).toBe(false);
      expect(result.issues.some((candidate) => candidate.field === field)).toBe(true);
    }
  });
});

describe("surface readOnly 与 webApp.entry（Pi 迁移 qink-plugin-shell：差异全进 manifest）", () => {
  test("正例：readOnly: true + webApp.entry 在场 → 过且值原样保留；缺席的 readOnly 不凭空出现", () => {
    const result = validateManifest(
      {
        ...validManifest,
        surfaces: [
          validManifest.surfaces[0],
          { ...validManifest.surfaces[0], kind: "demo-mirror", readOnly: true },
        ],
        webApp: { entry: "qrc:///steer/demo-app/index.html" },
      },
      "subapps/demo.ts",
    );
    expect(result.ok).toBe(true);
    expect(result.issues).toEqual([]);
    expect(result.manifest?.webApp?.entry).toBe("qrc:///steer/demo-app/index.html");
    expect(result.manifest?.surfaces[1].readOnly).toBe(true);
    expect("readOnly" in (result.manifest?.surfaces[0] as object)).toBe(false);
  });

  test("反例：readOnly 非布尔（\"yes\" / 1）→ 拒，定位到字段", () => {
    for (const readOnly of ["yes", 1, null]) {
      const result = validateManifest({
        ...validManifest,
        surfaces: [{ ...validManifest.surfaces[0], readOnly }],
      });
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.field === "/surfaces/0/readOnly")).toBe(true);
    }
  });

  test("反例：webApp 非对象 / entry 空串 / entry 缺失 / 拼错键 entryy → 拒", () => {
    for (const [webApp, field] of [
      ["qrc:///steer/demo-app/index.html", "/webApp"],
      [{ entry: "" }, "/webApp/entry"],
      [{}, "/webApp"],
      [{ entryy: "qrc:///steer/demo-app/index.html" }, "/webApp"],
    ] as const) {
      const result = validateManifest({ ...validManifest, webApp }, "subapps/bad.ts");
      expect(result.ok).toBe(false);
      expect(result.issues.some((issue) => issue.field === field)).toBe(true);
    }
  });

  test("反例：manifest 顶层键拼错 webap 拒（严格化，不静默失效）", () => {
    const result = validateManifest({ ...validManifest, webap: { entry: "qrc:///x/" } });
    expect(result.ok).toBe(false);
    expect(result.issues.some((issue) => issue.reason.includes("webap"))).toBe(true);
  });

  test("反例：hosting 'web-app' 的 surface 缺 webApp.entry → 拒（通用 WebAppSheet 没有入口就是空白页）", () => {
    const { webApp: _omitted, ...withoutWebApp } = validManifest;
    const result = validateManifest(withoutWebApp, "subapps/bad.ts");
    expect(result.ok).toBe(false);
    const issue = result.issues.find((candidate) => candidate.field === "/surfaces/0/hosting");
    expect(issue?.file).toBe("subapps/bad.ts");
    expect(issue?.reason).toContain("webApp.entry");
    // 同一份 manifest 把 hosting 改成 qml 就不再要求入口（规则只约束 web-app）
    const qml = { ...withoutWebApp, surfaces: [{ ...validManifest.surfaces[0], hosting: "qml" }] };
    expect(validateManifest(qml).ok).toBe(true);
  });
});

describe("指标命名约定与标签基数纪律（评审 th_A7JFKW / §9.1）", () => {
  test("指标名非 steer_ 前缀 / 非 snake_case（\"Sessions Active\"）拒", () => {
    const result = validateManifest(withMetrics([{ name: "Sessions Active", kind: "gauge", help: "x" }]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/metrics/0/name" && i.reason.includes("命名约定"))).toBe(true);
  });

  test("counter 不以 _total 结尾拒", () => {
    const result = validateManifest(withMetrics([{ name: "steer_messages", kind: "counter", help: "x" }]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/metrics/0/name" && i.reason.includes("_total"))).toBe(true);
  });

  test("标签键 sessionId 拒（高基数禁区）", () => {
    const result = validateManifest(withMetrics([{ name: "steer_x_total", kind: "counter", help: "x", labels: [{ key: "sessionId" }] }]));
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/metrics/0/labels/0/key" && i.reason.includes("高基数"))).toBe(true);
  });

  test("标签键 path / url / title 及其变体拒", () => {
    for (const key of ["path", "filePath", "url", "baseUrl", "title", "sheetTitle"]) {
      const result = validateManifest(withMetrics([{ name: "steer_x_total", kind: "counter", help: "x", labels: [{ key }] }]));
      expect(result.ok).toBe(false);
      expect(result.issues.some((i) => i.field === "/metrics/0/labels/0/key")).toBe(true);
    }
  });

  test("合法指标名与低基数标签键过（steer_ + snake_case + counter _total + role/kind/tool）", () => {
    const result = validateManifest(withMetrics([
      { name: "steer_sessions_active", kind: "gauge", help: "x" },
      { name: "steer_tokens_total", kind: "counter", help: "x", labels: [{ key: "kind", values: ["input", "output"] }] },
    ]));
    expect(result.ok).toBe(true);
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

  test("同应用跨分区字段重名拒（评审 th_A7JFKW：<appId>.<key> 扁平寻址后者覆盖前者）", () => {
    const value = {
      ...validManifest,
      settings: {
        sections: [
          { id: "s1", title: "S1", fields: [{ key: "home", type: "string", label: "主页", default: "x" }] },
          { id: "s2", title: "S2", fields: [{ key: "home", type: "string", label: "主页2", default: "y" }] },
        ],
      },
    };
    const result = aggregateManifests([{ file: "subapps/a.ts", value }]);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((i) => i.field === "/settings/sections/1/fields/0/key");
    expect(issue?.reason).toContain("home");
    expect(issue?.reason).toContain("重复");
  });

  test("同应用 topLevel 与非 topLevel 字段同名拒", () => {
    const value = {
      ...validManifest,
      settings: {
        sections: [
          { id: "s1", title: "S1", fields: [{ key: "home", type: "string", label: "主页", default: "x" }] },
          { id: "s2", title: "S2", fields: [{ key: "home", type: "string", label: "主页根", default: "y", topLevel: true }] },
        ],
      },
    };
    const result = aggregateManifests([{ file: "subapps/a.ts", value }]);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.field === "/settings/sections/1/fields/0/key" && i.reason.includes("重复"))).toBe(true);
  });

  test("topLevel 根键与另一应用 id 同名拒（根键 <appId> 是对方分区对象，互相覆盖）", () => {
    const a = {
      ...validManifest,
      id: "a",
      surfaces: [],
      settings: { sections: [{ id: "a", title: "A", fields: [{ key: "b", type: "string", label: "撞 b", default: "x", topLevel: true }] }] },
    };
    const b = { ...validManifest, id: "b", surfaces: [] };
    const result = aggregateManifests([
      { file: "subapps/a.ts", value: a },
      { file: "subapps/b.ts", value: b },
    ]);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((i) => i.file === "subapps/a.ts" && i.field === "/settings/sections/0/fields/0/key");
    expect(issue?.reason).toContain("应用 id 同名");
  });

  test("topLevel 根键与自身应用 id 同名拒（同一不变量：根键 <appId> 是自家分区对象）", () => {
    const a = {
      ...validManifest,
      id: "a",
      surfaces: [],
      settings: { sections: [{ id: "a", title: "A", fields: [{ key: "a", type: "string", label: "撞自身", default: "x", topLevel: true }] }] },
    };
    const result = aggregateManifests([{ file: "subapps/a.ts", value: a }]);
    expect(result.ok).toBe(false);
    expect(result.issues.some((i) => i.reason.includes("应用 id 同名"))).toBe(true);
  });

  test("指标名跨应用重复拒（§9.1 全局唯一）", () => {
    const a = { ...validManifest, id: "a", surfaces: [], metrics: [{ name: "steer_x_total", kind: "counter", help: "x" }] };
    const b = { ...validManifest, id: "b", surfaces: [], metrics: [{ name: "steer_x_total", kind: "counter", help: "x" }] };
    const result = aggregateManifests([
      { file: "subapps/a.ts", value: a },
      { file: "subapps/b.ts", value: b },
    ]);
    expect(result.ok).toBe(false);
    const issue = result.issues.find((i) => i.field === "/metrics/0/name");
    expect(issue?.file).toBe("subapps/b.ts");
    expect(issue?.reason).toContain("steer_x_total");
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
  // browsercontext 是 browser 应用的第三个 surface（main 的 sheet-api 提交加的，
  // 当时这条守卫没跟上）；全表 7 应用 9 kind
  test("七应用九 kind 聚合过", async () => {
    const ids = ["pi", "codespace", "terminal", "piano", "browser", "mermaid", "quickidea"];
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
    expect(kinds).toEqual([
      "browsercontext",
      "codespace",
      "piano",
      "quickidea",
      "session",
      "subsession",
      "terminal",
      "wasm",
      "web",
    ]);
  });

  test("web-app 类 kind 的入口与只读旗标在 manifest 里（通用 WebAppSheet 据此工作）", async () => {
    const load = async (id: string) => (await import(`../../../subapps/${id}.ts`)).default;
    const pi = await load("pi");
    const codespace = await load("codespace");
    const terminal = await load("terminal");
    expect(pi.webApp.entry).toBe("qrc:///steer/pi-app/index.html");
    expect(codespace.webApp.entry).toBe("qrc:///steer/codespace-app/index.html");
    // 只读镜像：subsession 声明 readOnly，主会话不声明
    expect(pi.surfaces.find((s: { kind: string }) => s.kind === "subsession").readOnly).toBe(true);
    expect("readOnly" in pi.surfaces.find((s: { kind: string }) => s.kind === "session")).toBe(false);
    // 无 web-app surface 的应用不声明 webApp
    expect("webApp" in terminal).toBe(false);
  });
});