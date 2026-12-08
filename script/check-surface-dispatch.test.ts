// 分派漂移守卫正反例（docs/subapp-framework.md §11.5）：
// 正例——夹具两侧键集相等 ok；真实 SheetHost 分派表 ≡ 真实 manifest kinds
//（与 make lint 的守卫同源同断言）；
// 反例——单侧多/缺 kind、重复键、字面量缺失、坏 JSON、kind 撞名都必须红。
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  checkDispatch,
  extractDispatchKinds,
  loadManifestText,
  manifestKinds,
} from "./check-surface-dispatch";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// 分派表字面量夹具（形状与 SheetHost.qml 同款，守卫只认形状不认文件）
const FIXTURE_QML = `
Item {
    delegate: Item {
        readonly property var bodyByKind: ({
            session: sessionC,
            subsession: sessionC,
            codespace: codespaceC,
            web: webC,
            wasm: webC,
            terminal: terminalC,
            thinking: thinkingC
        })
    }
}
`;

const KINDS = ["session", "subsession", "codespace", "web", "wasm", "terminal", "thinking"];

function fixtureManifest(kinds: string[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    apps: [{ id: "fixture", surfaces: kinds.map((kind) => ({ kind })) }],
  });
}

describe("check-surface-dispatch 守卫", () => {
  test("正例：夹具两侧键集相等 → ok", () => {
    const result = checkDispatch(FIXTURE_QML, fixtureManifest(KINDS));
    expect(result.ok).toBe(true);
    expect(result.onlyInDispatch).toEqual([]);
    expect(result.onlyInManifest).toEqual([]);
    expect(result.dispatchKinds).toEqual(KINDS);
  });

  test("正例：真实 SheetHost 分派表 ≡ 真实 manifest kinds（make lint 同款断言）", () => {
    const qml = readFileSync(join(root, "Steer", "SheetHost.qml"), "utf8");
    const result = checkDispatch(qml, loadManifestText(root));
    expect(result.ok).toBe(true);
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
    const qml = FIXTURE_QML.replace("thinking: thinkingC\n", "");
    const result = checkDispatch(qml, fixtureManifest(KINDS));
    expect(result.ok).toBe(false);
    expect(result.onlyInManifest).toEqual(["thinking"]);
  });

  test("反例：bodyByKind 字面量缺失（形状漂移）→ 抛", () => {
    expect(() => extractDispatchKinds("Item { }")).toThrow(/bodyByKind/);
  });

  test("反例：bodyByKind 重复键 → 抛", () => {
    const qml = FIXTURE_QML.replace("web: webC", "web: webC,\n            web: otherC");
    expect(() => extractDispatchKinds(qml)).toThrow(/重复键/);
  });

  test("反例：坏 JSON / apps 非数组 / kind 撞名 → 抛", () => {
    expect(() => manifestKinds("{not json")).toThrow(/解析失败/);
    expect(() => manifestKinds(JSON.stringify({ apps: {} }))).toThrow(/apps 非数组/);
    expect(() => manifestKinds(fixtureManifest(["web", "web"]))).toThrow(/撞名/);
  });
});