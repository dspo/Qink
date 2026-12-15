import { describe, test, expect, afterEach } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledSidecars, placeSidecar, resolveRef, expandPath, verifySidecarArtifacts } from "./macho";

// 注入 exists：用一组「存在的路径」模拟文件系统，纯逻辑单测无需真 Mach-O。
const exists = (set: string[]) => (p: string) => set.includes(p);
const NONE = exists([]);

describe("expandPath", () => {
  test("@executable_path relative to main executable dir", () => {
    expect(expandPath("@executable_path/../Frameworks/Qt", "/loader", "/macos")).toBe("/macos/../Frameworks/Qt");
  });
  test("@loader_path relative to loader dir", () => {
    expect(expandPath("@loader_path/libx.dylib", "/loader", "/macos")).toBe("/loader/libx.dylib");
  });
  test("absolute / other kept as-is", () => {
    expect(expandPath("/abs/x", "/loader", "/macos")).toBe("/abs/x");
  });
});

describe("resolveRef", () => {
  test("system libs /usr/lib and /System allowed", () => {
    expect(resolveRef("/usr/lib/libSystem.B.dylib", "/d", [], "/m", NONE)).toBe(true);
    expect(resolveRef("/System/Library/Frameworks/CoreFoundation.framework/Versions/A/CoreFoundation", "/d", [], "/m", NONE)).toBe(true);
  });
  test("non-system absolute path treated as leak", () => {
    expect(resolveRef("/opt/homebrew/lib/libfoo.dylib", "/d", [], "/m", NONE)).toBe(false);
  });
  test("@executable_path resolves when present", () => {
    expect(resolveRef("@executable_path/../Frameworks/Qt", "/d", [], "/m", exists(["/m/../Frameworks/Qt"]))).toBe(true);
    expect(resolveRef("@executable_path/../Frameworks/Qt", "/d", [], "/m", NONE)).toBe(false);
  });
  test("@loader_path resolves when present", () => {
    expect(resolveRef("@loader_path/libx.dylib", "/d", [], "/m", exists(["/d/libx.dylib"]))).toBe(true);
  });
  test("@rpath via the file's own rpath", () => {
    const target = "/d/../Frameworks/Qt.framework/Versions/A/Qt";
    expect(resolveRef("@rpath/Qt.framework/Versions/A/Qt", "/d", ["@loader_path/../Frameworks"], "/m", exists([target]))).toBe(true);
  });
  test("@rpath via main executable rpath fallback", () => {
    const target = "/m/../Frameworks/Qt.framework/Versions/A/Qt";
    expect(resolveRef("@rpath/Qt.framework/Versions/A/Qt", "/d", ["@executable_path/../Frameworks"], "/m", exists([target]))).toBe(true);
  });
  test("@rpath unresolvable through all rpaths", () => {
    expect(resolveRef("@rpath/missing.dylib", "/d", ["@loader_path/../Frameworks"], "/m", NONE)).toBe(false);
  });
});

// ---- 随包 sidecar 按 manifest 声明（qink-plugin-shell 简报 §5）--------------------------
// 事实源是 gen 脚本产出的 manifests.json 文本；这里直接喂文本，不跑 gen、不碰真 dist。

/** manifests.json 文本夹具：apps 数组原样 JSON */
const manifests = (apps: unknown[]) => JSON.stringify({ schemaVersion: 1, apps });

const PI_RUNTIME = {
  type: "sidecar",
  binary: "zu",
  distDir: "pi-harness/dist",
  envOverride: "STEER_PI_HARNESS",
  protocolVersion: 2,
  singleton: true,
  bundle: { files: ["photon_rs_bg.wasm"], dirs: ["skills"] },
};
/** devOnly 夹具：现网已无 devOnly 子应用（算式演示移除后），
 * 「devOnly 不进包」的机制仍须有正例钉住——本夹具只服务打包过滤断言 */
const DEV_ONLY_RUNTIME = {
  type: "sidecar",
  binary: "demo",
  distDir: "demos/demo/dist",
  envOverride: "STEER_DEMO_SIDECAR",
  protocolVersion: 1,
  singleton: false,
  devOnly: true,
};
/** 只有文件旁件（无 dirs）：不依赖 ditto，Linux CI 也能跑的 placeSidecar 用例用 */
const PI_RUNTIME_FILES_ONLY = { ...PI_RUNTIME, bundle: { files: ["photon_rs_bg.wasm"] } };

/** 临时目录：每个用例独立根，afterEach 回收 */
const tmpRoots: string[] = [];
function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "steer-macho-test-"));
  tmpRoots.push(dir);
  return dir;
}
afterEach(() => {
  while (tmpRoots.length > 0) rmSync(tmpRoots.pop()!, { recursive: true, force: true });
});

/** 在 root 下造一份假 dist：可执行二进制 + 旁件文件 + 旁件目录（含一个文件） */
function fakeDist(root: string, distDir: string, binary: string, files: string[], dirs: string[]): string {
  const dist = join(root, distDir);
  mkdirSync(dist, { recursive: true });
  writeFileSync(join(dist, binary), "#!/bin/sh\n# fake sidecar\n");
  chmodSync(join(dist, binary), 0o755);
  for (const file of files) {
    mkdirSync(join(dist, file, ".."), { recursive: true });
    writeFileSync(join(dist, file), "wasm");
  }
  for (const dir of dirs) {
    mkdirSync(join(dist, dir), { recursive: true });
    writeFileSync(join(dist, dir, "SKILL.md"), "---\nname: fake\n---\n");
  }
  return dist;
}

describe("bundledSidecars", () => {
  test("只取非 devOnly 的 sidecar：pi 的 distDir/bundle 投影正确，devOnly 夹具 / webengine / 无 runtime 都不进", () => {
    const decls = bundledSidecars(manifests([
      { id: "pi", runtime: PI_RUNTIME },
      { id: "demo", runtime: DEV_ONLY_RUNTIME },
      { id: "browser", runtime: { type: "webengine" } },
      { id: "mermaid" },
    ]));
    expect(decls).toEqual([{
      appId: "pi",
      binary: "zu",
      distDir: "pi-harness/dist",
      bundleFiles: ["photon_rs_bg.wasm"],
      bundleDirs: ["skills"],
    }]);
  });

  test("没有 bundle 声明 → 空数组；devOnly 缺省为 false（不写就是随包）", () => {
    const decls = bundledSidecars(manifests([{ id: "bare", runtime: { type: "sidecar", binary: "b", distDir: "d" } }]));
    expect(decls).toEqual([{ appId: "bare", binary: "b", distDir: "d", bundleFiles: [], bundleDirs: [] }]);
  });

  test("缺 distDir（源树早于该字段的旧 tag）→ 抛，点名应用与 distDir", () => {
    const { distDir: _omitted, ...legacy } = PI_RUNTIME;
    expect(() => bundledSidecars(manifests([{ id: "pi", runtime: legacy }]))).toThrow(/app pi: .*distDir/);
  });

  test("跨应用 binary 重名 → 抛（Helpers 平铺，重名会互相覆盖）", () => {
    expect(() => bundledSidecars(manifests([
      { id: "pi", runtime: PI_RUNTIME },
      { id: "pi2", runtime: { ...PI_RUNTIME, distDir: "elsewhere/dist" } },
    ]))).toThrow(/already declared by app pi/);
  });

  test("跨应用旁件路径重名（file 与 file / dir 与 dir / file 与 dir）→ 抛，点名双方（cpSync/ditto 会静默合并覆盖）", () => {
    const other = { type: "sidecar", binary: "other", distDir: "o/dist", envOverride: "E", protocolVersion: 1, singleton: false };
    expect(() => bundledSidecars(manifests([
      { id: "pi", runtime: PI_RUNTIME },
      { id: "a", runtime: { ...other, bundle: { files: ["photon_rs_bg.wasm"] } } },
    ]))).toThrow(/bundle path "photon_rs_bg.wasm" already declared by app pi/);
    expect(() => bundledSidecars(manifests([
      { id: "pi", runtime: PI_RUNTIME },
      { id: "b", runtime: { ...other, bundle: { dirs: ["skills"] } } },
    ]))).toThrow(/bundle path "skills" already declared by app pi/);
    // 不同名的旁件互不干扰
    expect(bundledSidecars(manifests([
      { id: "pi", runtime: PI_RUNTIME },
      { id: "c", runtime: { ...other, bundle: { files: ["other.wasm"], dirs: ["tools"] } } },
    ])).length).toBe(2);
  });

  test("bundle.files 非字符串数组 → 抛，点名应用与字段", () => {
    expect(() => bundledSidecars(manifests([
      { id: "pi", runtime: { ...PI_RUNTIME, bundle: { files: "photon_rs_bg.wasm" } } },
    ]))).toThrow(/app pi: .*bundle[.]files/);
  });

  test("坏 JSON / apps 非数组 → 抛", () => {
    expect(() => bundledSidecars("not json")).toThrow(/parse failed/);
    expect(() => bundledSidecars(JSON.stringify({ schemaVersion: 1 }))).toThrow(/apps is not an array/);
  });
});

describe("verifySidecarArtifacts", () => {
  test("二进制可执行 + 旁件文件 + 非空旁件目录齐备 → 通过", () => {
    const root = tmpRoot();
    fakeDist(root, "pi-harness/dist", "zu", ["photon_rs_bg.wasm"], ["skills"]);
    const [decl] = bundledSidecars(manifests([{ id: "pi", runtime: PI_RUNTIME }]));
    expect(() => verifySidecarArtifacts(root, [decl!])).not.toThrow();
  });

  test("缺二进制 / 缺旁件文件 / 旁件目录为空 → 抛，点名应用与哪一项", () => {
    const root = tmpRoot();
    const [decl] = bundledSidecars(manifests([{ id: "pi", runtime: PI_RUNTIME }]));
    expect(() => verifySidecarArtifacts(root, [decl!])).toThrow(/app pi .*binary missing/);

    fakeDist(root, "pi-harness/dist", "zu", [], []);
    expect(() => verifySidecarArtifacts(root, [decl!])).toThrow(/app pi .*bundle file "photon_rs_bg.wasm" missing/);
    writeFileSync(join(root, "pi-harness/dist/photon_rs_bg.wasm"), "wasm");
    mkdirSync(join(root, "pi-harness/dist/skills"));
    expect(() => verifySidecarArtifacts(root, [decl!])).toThrow(/app pi .*bundle dir "skills" is empty/);

    mkdirSync(join(root, "pi-harness/dist/skills/todos"));
    writeFileSync(join(root, "pi-harness/dist/skills/todos/SKILL.md"), "x");
    expect(() => verifySidecarArtifacts(root, [decl!])).not.toThrow();
  });

  test("二进制不可执行 → 抛", () => {
    const root = tmpRoot();
    const dist = fakeDist(root, "pi-harness/dist", "zu", ["photon_rs_bg.wasm"], ["skills"]);
    chmodSync(join(dist, "zu"), 0o644);
    const [decl] = bundledSidecars(manifests([{ id: "pi", runtime: PI_RUNTIME }]));
    expect(() => verifySidecarArtifacts(root, [decl!])).toThrow(/not executable/);
  });
});

describe("placeSidecar（按声明拷贝）", () => {
  test("非 devOnly 被拷且旁件文件到位、devOnly 被跳过、返回已放置的二进制名、out 逐个报点", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    fakeDist(root, "pi-harness/dist", "zu", ["photon_rs_bg.wasm"], []);
    fakeDist(root, "demos/demo/dist", "demo", [], []);
    const lines: string[] = [];
    const placed = await placeSidecar(
      root,
      helpers,
      manifests([{ id: "pi", runtime: PI_RUNTIME_FILES_ONLY }, { id: "demo", runtime: DEV_ONLY_RUNTIME }]),
      (line) => lines.push(line),
    );
    expect(placed).toEqual(["zu"]);
    expect(existsSync(join(helpers, "zu"))).toBe(true);
    expect(existsSync(join(helpers, "photon_rs_bg.wasm"))).toBe(true);
    expect(existsSync(join(helpers, "demo"))).toBe(false); // devOnly：不进包
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("zu");
    expect(lines[0]).toContain("app pi");
  });

  test("旁件文件声明在子目录 → 目标子目录先建再拷", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    fakeDist(root, "d/dist", "side", ["assets/x.wasm"], []);
    const placed = await placeSidecar(
      root,
      helpers,
      manifests([{ id: "a", runtime: { type: "sidecar", binary: "side", distDir: "d/dist", bundle: { files: ["assets/x.wasm"] } } }]),
    );
    expect(placed).toEqual(["side"]);
    expect(existsSync(join(helpers, "assets", "x.wasm"))).toBe(true);
  });

  test("没有任何随包声明 → 返回空，不拷任何东西", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    fakeDist(root, "demos/demo/dist", "demo", [], []);
    const placed = await placeSidecar(root, helpers, manifests([{ id: "demo", runtime: DEV_ONLY_RUNTIME }]));
    expect(placed).toEqual([]);
    expect(existsSync(helpers) && readdirSync(helpers).length === 0).toBe(true);
  });

  // 旁件目录走 ditto（macOS 工具，与 macdeployqt/codesign 同为 mac 管线专属）；Linux CI 只跑纯函数面
  test.skipIf(process.platform !== "darwin")("旁件目录整目录 ditto 到 Helpers/<dir>", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    fakeDist(root, "pi-harness/dist", "zu", ["photon_rs_bg.wasm"], ["skills"]);
    const placed = await placeSidecar(root, helpers, manifests([{ id: "pi", runtime: PI_RUNTIME }]));
    expect(placed).toEqual(["zu"]);
    expect(existsSync(join(helpers, "zu"))).toBe(true);
    expect(existsSync(join(helpers, "photon_rs_bg.wasm"))).toBe(true);
    expect(existsSync(join(helpers, "skills", "SKILL.md"))).toBe(true);
  });
});
