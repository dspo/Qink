import { describe, test, expect, afterEach } from "bun:test";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { bundledSidecars, placeExternalSidecar, placeSidecar, resolveRef, expandPath, parseDeps, signBundle, verifySidecarArtifacts } from "./macho";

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

describe("parseDeps", () => {
  test("thin dylib: skips header and install name", () => {
    const out = [
      "/app/QtGui:",
      "\t@executable_path/../Frameworks/QtGui.framework/Versions/A/QtGui (compatibility version 6.0.0, current version 6.12.0)",
      "\t/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit (compatibility version 45.0.0, current version 1.0.0)",
    ].join("\n");
    expect(parseDeps(out, "@executable_path/../Frameworks/QtGui.framework/Versions/A/QtGui"))
      .toEqual(["/System/Library/Frameworks/AppKit.framework/Versions/C/AppKit"]);
  });
  test("universal dylib: architecture headers are not dependencies", () => {
    const out = [
      "/app/QtGui (for architecture x86_64):\tMach-O 64-bit dynamically linked shared library x86_64",
      "/app/QtGui (for architecture arm64):\tMach-O 64-bit dynamically linked shared library arm64",
      "/app/QtGui:",
      "\t/app/QtGui (compatibility version 6.0.0, current version 6.12.0)",
      "\t@rpath/QtCore.framework/Versions/A/QtCore (compatibility version 6.0.0, current version 6.12.0)",
    ].join("\n");
    expect(parseDeps(out, "/app/QtGui")).toEqual(["@rpath/QtCore.framework/Versions/A/QtCore"]);
  });
  test("executable: no install name line, first dependency is kept", () => {
    const out = [
      "/app/Steer:",
      "\t@executable_path/../Frameworks/QtQuick.framework/Versions/A/QtQuick (compatibility version 6.0.0, current version 6.12.0)",
      "\t/usr/lib/libSystem.B.dylib (compatibility version 1.0.0, current version 1.0.0)",
    ].join("\n");
    expect(parseDeps(out, "")).toEqual([
      "@executable_path/../Frameworks/QtQuick.framework/Versions/A/QtQuick",
      "/usr/lib/libSystem.B.dylib",
    ]);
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
  test("非 devOnly 被拷且旁件文件到位、devOnly 被跳过、返回已放置的二进制绝对路径、out 逐个报点", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    const resources = join(root, "out", "Resources");
    fakeDist(root, "pi-harness/dist", "zu", ["photon_rs_bg.wasm"], []);
    fakeDist(root, "demos/demo/dist", "demo", [], []);
    const lines: string[] = [];
    const placed = await placeSidecar(
      root,
      helpers,
      resources,
      manifests([{ id: "pi", runtime: PI_RUNTIME_FILES_ONLY }, { id: "demo", runtime: DEV_ONLY_RUNTIME }]),
      (line) => lines.push(line),
    );
    expect(placed).toEqual([join(helpers, "zu")]);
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
    const resources = join(root, "out", "Resources");
    fakeDist(root, "d/dist", "side", ["assets/x.wasm"], []);
    const placed = await placeSidecar(
      root,
      helpers,
      resources,
      manifests([{ id: "a", runtime: { type: "sidecar", binary: "side", distDir: "d/dist", bundle: { files: ["assets/x.wasm"] } } }]),
    );
    expect(placed).toEqual([join(helpers, "side")]);
    expect(existsSync(join(helpers, "assets", "x.wasm"))).toBe(true);
  });

  test("没有任何随包声明 → 返回空，不拷任何东西", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    const resources = join(root, "out", "Resources");
    fakeDist(root, "demos/demo/dist", "demo", [], []);
    const placed = await placeSidecar(root, helpers, resources, manifests([{ id: "demo", runtime: DEV_ONLY_RUNTIME }]));
    expect(placed).toEqual([]);
    expect(existsSync(helpers) && readdirSync(helpers).length === 0).toBe(true);
  });

  // 旁件目录走 ditto（macOS 工具，与 macdeployqt/codesign 同为 mac 管线专属）；Linux CI 只跑纯函数面
  test.skipIf(process.platform !== "darwin")("旁件目录整目录 ditto 到 Resources/<dir>，*.node 绝对路径进签名侧车列表", async () => {
    const root = tmpRoot();
    const helpers = join(root, "out", "Helpers");
    const resources = join(root, "out", "Resources");
    fakeDist(root, "pi-harness/dist", "zu", ["photon_rs_bg.wasm"], ["skills"]);
    writeFileSync(join(root, "pi-harness/dist/skills/addon.node"), "fake node");
    const placed = await placeSidecar(root, helpers, resources, manifests([{ id: "pi", runtime: PI_RUNTIME }]));
    expect(placed).toEqual([join(helpers, "zu"), join(resources, "skills", "addon.node")]);
    expect(existsSync(join(helpers, "zu"))).toBe(true);
    expect(existsSync(join(helpers, "photon_rs_bg.wasm"))).toBe(true);
    expect(existsSync(join(resources, "skills", "SKILL.md"))).toBe(true);
    expect(existsSync(join(helpers, "skills"))).toBe(false); // 整目录旁件不落 Helpers（含点子目录会让 codesign 失败）
  });
});

// ---- 外部依赖 sidecar 分发目录整体进包（QuickIdea openidea-server → Contents/Resources/quickidea/）
// 分发单元 = 二进制 + licenses/（含主许可文本）：不带许可文本的二进制不可分发（Apache-2.0 §4）

/** 在 root 下造一份假分发目录：可执行二进制 + 内部标记（.source-pin / .licenses-pin）+ licenses/（给定文件） */
function fakeDistDir(root: string, licenseFiles: string[]): string {
  const dist = join(root, "third_party", "openidea-server", "macos-arm64");
  mkdirSync(dist, { recursive: true });
  const binary = join(dist, "openidea-server");
  writeFileSync(binary, "#!/bin/sh\n# fake external sidecar\n");
  chmodSync(binary, 0o755);
  writeFileSync(join(dist, ".source-pin"), "https://example.invalid/openidea.git\n0000\n");
  writeFileSync(join(dist, ".licenses-pin"), "https://example.invalid/openidea.git\n0000\nLICENSE\n");
  mkdirSync(join(dist, "licenses"), { recursive: true });
  for (const file of licenseFiles) writeFileSync(join(dist, "licenses", file), `license ${file}\n`);
  return dist;
}

describe("placeExternalSidecar（分发目录整体进包）", () => {
  const dest = (root: string) => join(root, "out", "Steer.app", "Contents", "Resources", "quickidea");
  const place = (dist: string, root: string) => placeExternalSidecar({ dist, dest: dest(root), binary: "openidea-server" });

  test("二进制 + licenses/ 整体进包、保留可执行位、内部标记不进包、返回 bundle 内二进制路径", () => {
    const root = tmpRoot();
    const dist = fakeDistDir(root, ["NOTICE", "LICENSE"]);
    const lines: string[] = [];
    const placed = placeExternalSidecar({ dist, dest: dest(root), binary: "openidea-server" }, (l) => lines.push(l));
    expect(placed).toBe(join(dest(root), "openidea-server"));
    accessSync(placed, constants.X_OK);
    expect(readdirSync(join(dest(root), "licenses")).sort()).toEqual(["LICENSE", "NOTICE"]);
    expect(readdirSync(dest(root)).sort()).toEqual(["licenses", "openidea-server"]); // .source-pin / .licenses-pin 不进包
    expect(lines.length).toBe(1);
    expect(lines[0]).toContain("openidea-server");
    expect(lines[0]).toContain("LICENSE, NOTICE");
  });

  test("dest 里已有上一次放置的残留：干净落位，不与旧内容合并", () => {
    const root = tmpRoot();
    const dist = fakeDistDir(root, ["LICENSE"]);
    mkdirSync(join(dest(root), "licenses"), { recursive: true });
    writeFileSync(join(dest(root), "licenses", "STALE-NOTICE"), "from an older pin\n");
    writeFileSync(join(dest(root), "openidea-server"), "stale binary\n");
    place(dist, root);
    expect(readdirSync(join(dest(root), "licenses"))).toEqual(["LICENSE"]);
    expect(readdirSync(dest(root)).sort()).toEqual(["licenses", "openidea-server"]);
  });

  test("不可执行 / 缺二进制 → 抛，且不落任何文件", () => {
    const root = tmpRoot();
    const dist = fakeDistDir(root, ["LICENSE"]);
    chmodSync(join(dist, "openidea-server"), 0o644);
    expect(() => place(dist, root)).toThrow(/not executable/);
    expect(existsSync(dest(root))).toBe(false);
    rmSync(join(dist, "openidea-server"));
    expect(() => place(dist, root)).toThrow(/binary missing/);
    expect(existsSync(dest(root))).toBe(false);
  });

  test("许可目录缺主许可文本（为空 / 缺失 / 是普通文件 / 只有 NOTICE）→ 抛（不带许可的二进制不可分发）", () => {
    const root = tmpRoot();
    const dist = fakeDistDir(root, []);
    expect(() => place(dist, root)).toThrow(/licenses: license texts missing \(expected licenses\/LICENSE/);
    writeFileSync(join(dist, "licenses", "NOTICE"), "notice only\n");
    expect(() => place(dist, root)).toThrow(/license texts missing/);
    rmSync(join(dist, "licenses"), { recursive: true });
    expect(() => place(dist, root)).toThrow(/license texts missing/);
    writeFileSync(join(dist, "licenses"), "a regular file named licenses\n");
    expect(() => place(dist, root)).toThrow(/license texts missing/);
    expect(existsSync(dest(root))).toBe(false);
  });

  test("主许可文本是 LICENSE-APACHE（无 LICENSE）也认", () => {
    const root = tmpRoot();
    const dist = fakeDistDir(root, ["LICENSE-APACHE"]);
    expect(() => place(dist, root)).not.toThrow();
    expect(readdirSync(join(dest(root), "licenses"))).toEqual(["LICENSE-APACHE"]);
  });
});

// codesign 是 macOS 工具；Linux CI 只跑纯函数面
describe("signBundle", () => {
  test.skipIf(process.platform !== "darwin")("签名失败时把 codesign 的 stderr 原文并入异常（不再只剩 exit code）", async () => {
    const root = tmpRoot();
    const app = join(root, "Broken.app");
    mkdirSync(app, { recursive: true });
    const p = {
      app,
      macos: join(app, "Contents", "MacOS"),
      helpers: join(app, "Contents", "Helpers"),
      sidecars: [],
    };
    await expect(signBundle(p)).rejects.toThrow(/codesign --force --deep --sign - .* failed with exit code \d+:/);
  });
});
