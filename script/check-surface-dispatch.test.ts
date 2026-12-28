// 分派漂移守卫正反例（docs/subapp-framework.md §11.5 / 评审 th_W5G58D）：
// 正例——夹具两侧键集相等且 body/hosting 匹配期望 ok；真实 SheetHost 分派表 ≡ 真实
//   manifest kinds（与 make lint 的守卫同源同断言，manifest 永远走临时 gen）；
// 反例——单侧多/缺 kind、重复键、字面量缺失、坏 JSON、kind 撞名、hosting 缺失、
//   body 指错 Component、hosting 改错、缺期望条目、字面量内注释冒充键都必须红。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkDispatch,
  extractDispatchEntries,
  extractDispatchKinds,
  loadManifestText,
  manifestKinds,
  manifestSurfaces,
} from "./check-surface-dispatch";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// 分派表字面量夹具（形状与 SheetHost.qml 同款，守卫只认形状不认文件）
const FIXTURE_QML = `
Item {
    delegate: Item {
        readonly property var bodyByKind: ({
            session: webAppC,
            subsession: webAppC,
            codespace: webAppCodespaceC,
            web: webC,
            wasm: webC,
            terminal: terminalC,
            thinking: thinkingC,
            quickidea: quickIdeaC,
            browsercontext: browserContextC
        })
    }
}
`;

const KINDS = ["session", "subsession", "codespace", "web", "wasm", "terminal", "thinking", "quickidea", "browsercontext"];

// 夹具 hosting 逐字对齐 DISPATCH_EXPECTATIONS（monitor 是漂移负例用的未知 kind）
const FIXTURE_HOSTING: Record<string, string> = {
  session: "web-app",
  subsession: "web-app",
  codespace: "web-app",
  web: "web",
  wasm: "web",
  terminal: "qml",
  thinking: "qml",
  quickidea: "qml",
  browsercontext: "qml",
  monitor: "qml",
};

function fixtureManifest(kinds: string[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    apps: [
      {
        id: "fixture",
        surfaces: kinds.map((kind) => ({ kind, hosting: FIXTURE_HOSTING[kind] ?? "qml" })),
      },
    ],
  });
}

describe("check-surface-dispatch 守卫", () => {
  test("正例：夹具两侧键集相等且 body/hosting 匹配期望 → ok", () => {
    const result = checkDispatch(FIXTURE_QML, fixtureManifest(KINDS));
    expect(result.ok).toBe(true);
    expect(result.onlyInDispatch).toEqual([]);
    expect(result.onlyInManifest).toEqual([]);
    expect(result.mismatches).toEqual([]);
    expect(result.dispatchKinds).toEqual(KINDS);
  });

  test("正例：真实 SheetHost 分派表 ≡ 真实 manifest kinds（make lint 同款断言，永远临时 gen）", () => {
    const qml = readFileSync(join(root, "Steer", "SheetHost.qml"), "utf8");
    // loadManifestText 永远跑 gen 脚本临时生成，不读 build 产物（评审 th_W5G58D）：
    // 即便 build/steer-apps/manifests.json 是旧的也不影响事实源。
    const result = checkDispatch(qml, loadManifestText(root));
    expect(result.ok).toBe(true);
    expect(result.mismatches).toEqual([]);
    expect(result.dispatchKinds.length).toBeGreaterThan(0);
    expect([...result.dispatchKinds].sort()).toEqual([...result.manifestKinds].sort());
  });

  test("反例：分派表多一个 kind（manifest 缺）→ 红并列差异", () => {
    const qml = FIXTURE_QML.replace("thinking: thinkingC", "thinking: thinkingC,\n            monitor: monitorC");
    const result = checkDispatch(qml, fixtureManifest(KINDS));
    expect(result.ok).toBe(false);
    expect(result.onlyInDispatch).toEqual(["monitor"]);
    expect(result.onlyInManifest).toEqual([]);
  });

  test("反例：manifest 多一个 kind（分派表缺）→ 红并列差异", () => {
    const result = checkDispatch(FIXTURE_QML, fixtureManifest([...KINDS, "monitor"]));
    expect(result.ok).toBe(false);
    expect(result.onlyInDispatch).toEqual([]);
    expect(result.onlyInManifest).toEqual(["monitor"]);
  });

  test("反例：分派表缺一个 kind → 红", () => {
    const qml = FIXTURE_QML.replace(
      "thinking: thinkingC,\n            quickidea: quickIdeaC",
      "thinking: thinkingC",
    );
    const result = checkDispatch(qml, fixtureManifest(KINDS));
    expect(result.ok).toBe(false);
    expect(result.onlyInManifest).toEqual(["quickidea"]);
  });

  test("反例：hosting 改错（session web-app→qml）而 body 仍 webAppC → 红（评审 th_W5G58D）", () => {
    const manifest = JSON.stringify({
      schemaVersion: 1,
      apps: [
        {
          id: "fixture",
          surfaces: KINDS.map((kind) => ({ kind, hosting: kind === "session" ? "qml" : FIXTURE_HOSTING[kind] })),
        },
      ],
    });
    const result = checkDispatch(FIXTURE_QML, manifest);
    expect(result.ok).toBe(false);
    expect(result.onlyInDispatch).toEqual([]);
    expect(result.onlyInManifest).toEqual([]);
    expect(result.mismatches.some((m) => m.kind === "session" && m.reason.includes("hosting"))).toBe(true);
  });

  test("反例：body 指到别的 Component（session: otherC）键仍对 → 红", () => {
    const qml = FIXTURE_QML.replace("session: webAppC", "session: otherC");
    const result = checkDispatch(qml, fixtureManifest(KINDS));
    expect(result.ok).toBe(false);
    expect(result.mismatches.some((m) => m.kind === "session" && m.reason.includes("body"))).toBe(true);
  });

  test("反例：两侧都有 monitor 但缺期望条目 → 红（新增子应用须同步期望表）", () => {
    const qml = FIXTURE_QML.replace("thinking: thinkingC", "thinking: thinkingC,\n            monitor: monitorC");
    const result = checkDispatch(qml, fixtureManifest([...KINDS, "monitor"]));
    expect(result.ok).toBe(false);
    expect(result.onlyInDispatch).toEqual([]);
    expect(result.onlyInManifest).toEqual([]);
    expect(result.mismatches.some((m) => m.kind === "monitor" && m.reason.includes("期望条目"))).toBe(true);
  });

  test("反例：字面量内注释冒充键（// fake: fakeC）不被当成键", () => {
    const qml = FIXTURE_QML.replace("session: sessionC,", "session: webAppC,\n            // fake: fakeC");
    expect(extractDispatchKinds(qml)).toEqual(KINDS);
    const result = checkDispatch(qml, fixtureManifest(KINDS));
    expect(result.ok).toBe(true);
  });

  test("反例：bodyByKind 字面量缺失（形状漂移）→ 抛", () => {
    expect(() => extractDispatchKinds("Item { }")).toThrow(/bodyByKind/);
  });

  test("反例：bodyByKind 重复键 → 抛", () => {
    const qml = FIXTURE_QML.replace("web: webC", "web: webC,\n            web: otherC");
    expect(() => extractDispatchKinds(qml)).toThrow(/重复键/);
  });

  test("反例：坏 JSON / apps 非数组 / kind 撞名 / hosting 缺失 → 抛", () => {
    expect(() => manifestKinds("{not json")).toThrow(/解析失败/);
    expect(() => manifestKinds(JSON.stringify({ apps: {} }))).toThrow(/apps 非数组/);
    expect(() => manifestKinds(fixtureManifest(["web", "web"]))).toThrow(/撞名/);
    expect(() => manifestSurfaces(JSON.stringify({ apps: [{ surfaces: [{ kind: "web" }] }] }))).toThrow(/hosting/);
  });

  test("extractDispatchEntries 提取 kind+body 对（声明序）", () => {
    const entries = extractDispatchEntries(FIXTURE_QML);
    expect(entries.map((e) => e.kind)).toEqual(KINDS);
    expect(entries.find((e) => e.kind === "session")?.body).toBe("webAppC");
    expect(entries.find((e) => e.kind === "codespace")?.body).toBe("webAppCodespaceC");
    expect(entries.find((e) => e.kind === "wasm")?.body).toBe("webC");
  });
});