import { describe, test, expect, afterEach } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  linuxControlsLayout,
  macControlsLayout,
  pruneUnusedControlsStyles,
} from "./controls-prune";

const tmpRoots: string[] = [];
function tmpRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "steer-controls-prune-test-"));
  tmpRoots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of tmpRoots.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function put(root: string, rel: string, content = "x"): void {
  const path = join(root, rel);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

const ALL_STYLES = ["Fusion", "Material", "Universal", "Imagine", "iOS", "macOS", "FluentWinUI3", "Native"] as const;

/** 公共 QML 夹具：Basic + impl 必需件、8 套未使用风格、designer、NativeStyle、+Style 覆盖。 */
function seedControlsQml(qmlDir: string, ext: "dylib" | "so"): void {
  put(qmlDir, "QtQuick/Controls/qmldir", "module QtQuick.Controls\ndefault import QtQuick.Controls.Basic auto\n");
  put(qmlDir, `QtQuick/Controls/libqtquickcontrols2plugin.${ext}`, "");
  put(qmlDir, "QtQuick/Controls/impl/qmldir", "module QtQuick.Controls.impl\noptional plugin qtquickcontrols2implplugin\n");
  put(qmlDir, `QtQuick/Controls/impl/libqtquickcontrols2implplugin.${ext}`, "");
  put(qmlDir, "QtQuick/Controls/Basic/qmldir", "module QtQuick.Controls.Basic\nplugin qtquickcontrols2basicstyleplugin\n");
  put(qmlDir, `QtQuick/Controls/Basic/libqtquickcontrols2basicstyleplugin.${ext}`, "");
  put(qmlDir, "QtQuick/Controls/Basic/impl/qmldir", "module QtQuick.Controls.Basic.impl\nplugin qtquickcontrols2basicstyleimplplugin\n");
  put(qmlDir, `QtQuick/Controls/Basic/impl/libqtquickcontrols2basicstyleimplplugin.${ext}`, "");
  for (const style of ALL_STYLES) {
    put(qmlDir, `QtQuick/Controls/${style}/qmldir`, `module QtQuick.Controls.${style}\nplugin qtquickcontrols2${style.toLowerCase()}styleplugin\n`);
    put(qmlDir, `QtQuick/Controls/${style}/libqtquickcontrols2${style.toLowerCase()}styleplugin.${ext}`, "style-plugin");
    if (style !== "Native") {
      put(
        qmlDir,
        `QtQuick/Controls/${style}/impl/qmldir`,
        `module QtQuick.Controls.${style}.impl\nplugin qtquickcontrols2${style.toLowerCase()}styleimplplugin\n`,
      );
    }
  }
  put(qmlDir, "QtQuick/Controls/designer/ButtonSpecifics.qml", "designer-only");
  put(qmlDir, "QtQuick/NativeStyle/qmldir", "module QtQuick.NativeStyle\nplugin qtquicknativestyleplugin\n");
  put(qmlDir, `QtQuick/NativeStyle/libqtquicknativestyleplugin.${ext}`, "native-style-plugin");
  // 其他模块里的 +Style 覆盖（只删被移除风格；+Basic 与非风格 selector +touch 保留）
  // 以及不相关模块（不得误删）
  put(qmlDir, "QtQuick/Dialogs/quickimpl/qml/Dialog.qml", "base-dialog");
  put(qmlDir, "QtQuick/Dialogs/quickimpl/qml/+Material/Dialog.qml", "material-dialog");
  put(qmlDir, "QtQuick/Dialogs/quickimpl/qml/+Fusion/Dialog.qml", "fusion-dialog");
  put(qmlDir, "QtQuick/Dialogs/quickimpl/qml/+Basic/Dialog.qml", "basic-dialog");
  put(qmlDir, "QtQuick/Pdf/+Material/PdfStyle.qml", "material-pdf");
  put(qmlDir, "QtQuick/Templates/+touch/TouchVariant.qml", "non-style-selector");
  put(qmlDir, "QtQuick/Templates/qmldir", "module QtQuick.Templates\n");
}

const MAC_FRAMEWORKS = [
  "QtQuick",
  "QtQuickControls2",
  "QtQuickControls2Impl",
  "QtQuickControls2Basic",
  "QtQuickControls2BasicStyleImpl",
  "QtQuickControls2FluentWinUI3",
  "QtQuickControls2FluentWinUI3StyleImpl",
  "QtQuickControls2Fusion",
  "QtQuickControls2FusionStyleImpl",
  "QtQuickControls2Imagine",
  "QtQuickControls2ImagineStyleImpl",
  "QtQuickControls2Material",
  "QtQuickControls2MaterialStyleImpl",
  "QtQuickControls2Universal",
  "QtQuickControls2UniversalStyleImpl",
  "QtQuickControls2IOS",
  "QtQuickControls2IOSStyleImpl",
  "QtQuickControls2Macos",
  "QtQuickControls2MacOSStyleImpl",
  "QtQuickControls2Native",
  "QtQuickNativeStyle",
] as const;
const MAC_KEEP_FRAMEWORKS = new Set([
  "QtQuick",
  "QtQuickControls2",
  "QtQuickControls2Impl",
  "QtQuickControls2Basic",
  "QtQuickControls2BasicStyleImpl",
]);

const STYLE_PLUGINS = [
  "libqtquickcontrols2fluentwinui3styleplugin.dylib",
  "libqtquickcontrols2fluentwinui3styleimplplugin.dylib",
  "libqtquickcontrols2fusionstyleplugin.dylib",
  "libqtquickcontrols2fusionstyleimplplugin.dylib",
  "libqtquickcontrols2imaginestyleplugin.dylib",
  "libqtquickcontrols2imaginestyleimplplugin.dylib",
  "libqtquickcontrols2materialstyleplugin.dylib",
  "libqtquickcontrols2materialstyleimplplugin.dylib",
  "libqtquickcontrols2universalstyleplugin.dylib",
  "libqtquickcontrols2universalstyleimplplugin.dylib",
  "libqtquickcontrols2iosstyleplugin.dylib",
  "libqtquickcontrols2iosstyleimplplugin.dylib",
  "libqtquickcontrols2macosstyleplugin.dylib",
  "libqtquickcontrols2macosstyleimplplugin.dylib",
  "libqtquickcontrols2nativestyleplugin.dylib",
  "libqtquicknativestyleplugin.dylib",
];
const KEEP_PLUGINS = [
  "libeffectsplugin.dylib",
  "libqtquickcontrols2plugin.dylib",
  "libqtquickcontrols2implplugin.dylib",
  "libqtquickcontrols2basicstyleplugin.dylib",
  "libqtquickcontrols2basicstyleimplplugin.dylib",
];

function seedMacApp(): string {
  const app = tmpRoot();
  seedControlsQml(join(app, "Contents/Resources/qml"), "dylib");
  for (const name of MAC_FRAMEWORKS) {
    put(app, `Contents/Frameworks/${name}.framework/Versions/A/${name}`, `binary-${name}`);
  }
  // 未来 Qt 可能给 Basic 增加新库：不在已发现风格集合内，必须保留（不做前缀通配）
  put(
    app,
    "Contents/Frameworks/QtQuickControls2BasicExtra.framework/Versions/A/QtQuickControls2BasicExtra",
    "future-basic-extra",
  );
  for (const name of [...KEEP_PLUGINS, ...STYLE_PLUGINS]) {
    put(app, `Contents/PlugIns/quick/${name}`, `plugin-${name}`);
  }
  return app;
}

function seedLinuxApp(): string {
  const app = tmpRoot();
  seedControlsQml(join(app, "qml"), "so");
  const libs = [
    "libQt6Core.so.6",
    "libQt6QuickControls2.so.6",
    "libQt6QuickControls2Impl.so.6",
    "libQt6QuickControls2Basic.so.6",
    "libQt6QuickControls2BasicStyleImpl.so.6",
    "libQt6QuickControls2FluentWinUI3.so.6",
    "libQt6QuickControls2FluentWinUI3StyleImpl.so.6",
    "libQt6QuickControls2Fusion.so.6.12.0",
    "libQt6QuickControls2FusionStyleImpl.so.6",
    "libQt6QuickControls2Imagine.so.6",
    "libQt6QuickControls2ImagineStyleImpl.so.6",
    "libQt6QuickControls2IOS.so.6",
    "libQt6QuickControls2IOSStyleImpl.so.6",
    "libQt6QuickControls2Macos.so.6",
    "libQt6QuickControls2MacOSStyleImpl.so.6",
    "libQt6QuickControls2Material.so.6",
    "libQt6QuickControls2MaterialStyleImpl.so.6",
    "libQt6QuickControls2Native.so.6",
    "libQt6QuickControls2Universal.so.6",
    "libQt6QuickControls2UniversalStyleImpl.so.6",
    "libQt6QuickNativeStyle.so.6",
    // 未来 Basic / 未知风格库：不做前缀通配删除，必须保留
    "libQt6QuickControls2BasicExtra.so.6",
    "libQt6QuickControls2UnknownStyle.so.6",
  ];
  for (const name of libs) put(app, `lib/${name}`, `lib-${name}`);
  symlinkSync("libQt6QuickControls2Fusion.so.6.12.0", join(app, "lib/libQt6QuickControls2Fusion.so.6"));
  // plugins/quick 兼容布局（Qt 官方树也可把 QML 插件按模块落位；两处都处理）
  put(app, "plugins/quick/libeffectsplugin.so", "effect");
  put(app, "plugins/quick/libqtquickcontrols2basicstyleplugin.so", "basic");
  put(app, "plugins/quick/libqtquickcontrols2materialstyleplugin.so", "material");
  return app;
}

describe("pruneUnusedControlsStyles (macOS)", () => {
  test("removes unused styles, designer, NativeStyle, +Style overlays, style libs and plugins; keeps Basic intact", () => {
    const app = seedMacApp();
    const lines: string[] = [];
    const report = pruneUnusedControlsStyles(macControlsLayout(app), (line) => lines.push(line));

    expect(report.removedStyles).toEqual([...ALL_STYLES].sort());
    expect(report.removedQmlPaths).toEqual([
      "QtQuick/Controls/FluentWinUI3",
      "QtQuick/Controls/Fusion",
      "QtQuick/Controls/Imagine",
      "QtQuick/Controls/Material",
      "QtQuick/Controls/Native",
      "QtQuick/Controls/Universal",
      "QtQuick/Controls/designer",
      "QtQuick/Controls/iOS",
      "QtQuick/Controls/macOS",
      "QtQuick/Dialogs/quickimpl/qml/+Fusion",
      "QtQuick/Dialogs/quickimpl/qml/+Material",
      "QtQuick/NativeStyle",
      "QtQuick/Pdf/+Material",
    ]);
    expect(report.removedLibs).toEqual(
      MAC_FRAMEWORKS.filter((n) => !MAC_KEEP_FRAMEWORKS.has(n)).map((n) => `${n}.framework`).sort(),
    );
    expect(report.removedPlugins).toEqual([...STYLE_PLUGINS].sort());
    expect(report.reclaimedBytes).toBeGreaterThan(0);
    expect(lines.join("\n")).toContain("reclaimed Qt Quick Controls footprint");

    // 被删
    for (const style of ALL_STYLES) {
      expect(existsSync(join(app, `Contents/Resources/qml/QtQuick/Controls/${style}`))).toBe(false);
    }
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Controls/designer"))).toBe(false);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/NativeStyle"))).toBe(false);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Dialogs/quickimpl/qml/+Material"))).toBe(false);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Pdf/+Material"))).toBe(false);
    for (const name of MAC_FRAMEWORKS) {
      if (MAC_KEEP_FRAMEWORKS.has(name)) continue;
      expect(existsSync(join(app, `Contents/Frameworks/${name}.framework`))).toBe(false);
    }
    for (const name of STYLE_PLUGINS) {
      expect(existsSync(join(app, `Contents/PlugIns/quick/${name}`))).toBe(false);
    }

    // 保留：Basic 全套 + 共享实现 + +Basic 覆盖 + 无关模块/框架/插件
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Controls/Basic/qmldir"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Controls/Basic/impl/qmldir"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Controls/impl/qmldir"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Controls/qmldir"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Dialogs/quickimpl/qml/+Basic/Dialog.qml"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Dialogs/quickimpl/qml/Dialog.qml"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Templates/+touch/TouchVariant.qml"))).toBe(true);
    expect(existsSync(join(app, "Contents/Resources/qml/QtQuick/Templates/qmldir"))).toBe(true);
    for (const name of [
      "QtQuick",
      "QtQuickControls2",
      "QtQuickControls2Impl",
      "QtQuickControls2Basic",
      "QtQuickControls2BasicStyleImpl",
      "QtQuickControls2BasicExtra",
    ]) {
      expect(existsSync(join(app, `Contents/Frameworks/${name}.framework`))).toBe(true);
    }
    for (const name of KEEP_PLUGINS) {
      expect(existsSync(join(app, `Contents/PlugIns/quick/${name}`))).toBe(true);
    }
  });

  test("is idempotent: second run removes nothing and still validates Basic", () => {
    const app = seedMacApp();
    pruneUnusedControlsStyles(macControlsLayout(app));
    const lines: string[] = [];
    const second = pruneUnusedControlsStyles(macControlsLayout(app), (line) => lines.push(line));
    expect(second.removedStyles).toEqual([]);
    expect(second.removedQmlPaths).toEqual([]);
    expect(second.removedLibs).toEqual([]);
    expect(second.removedPlugins).toEqual([]);
    expect(second.reclaimedBytes).toBe(0);
    expect(lines.join("\n")).toContain("nothing to prune");
  });

  test("fail-closed: missing Basic framework, Basic qmldir, or module plugin -> throws naming the missing path", () => {
    const noFw = seedMacApp();
    rmSync(join(noFw, "Contents/Frameworks/QtQuickControls2Basic.framework"), { recursive: true, force: true });
    expect(() => pruneUnusedControlsStyles(macControlsLayout(noFw))).toThrow(/Basic framework missing/);

    const noQmldir = seedMacApp();
    rmSync(join(noQmldir, "Contents/Resources/qml/QtQuick/Controls/Basic/qmldir"));
    expect(() => pruneUnusedControlsStyles(macControlsLayout(noQmldir))).toThrow(/Basic runtime file missing/);

    // 插件必须在 qmldir 所在模块目录可达（mac 为符号链接，穿透判定）；
    // 仅 PlugIns/quick 有实件但模块目录缺失 → 判失败
    const noPlugin = seedMacApp();
    rmSync(join(noPlugin, "Contents/Resources/qml/QtQuick/Controls/Basic/libqtquickcontrols2basicstyleplugin.dylib"));
    expect(() => pruneUnusedControlsStyles(macControlsLayout(noPlugin))).toThrow(/Basic runtime plugin missing/);
  });
});

describe("pruneUnusedControlsStyles (Linux)", () => {
  test("removes style .so (incl. symlinks), QML/plugins/NativeStyle; keeps Basic and shared libs", () => {
    const app = seedLinuxApp();
    const lines: string[] = [];
    const report = pruneUnusedControlsStyles(linuxControlsLayout(app), (line) => lines.push(line));

    expect(report.removedStyles).toEqual([...ALL_STYLES].sort());
    expect(report.removedLibs).toContain("libQt6QuickControls2Fusion.so.6");
    expect(report.removedLibs).toContain("libQt6QuickControls2Fusion.so.6.12.0");
    expect(report.removedLibs).toContain("libQt6QuickControls2Material.so.6");
    expect(report.removedLibs).toContain("libQt6QuickControls2MaterialStyleImpl.so.6");
    expect(report.removedLibs).toContain("libQt6QuickNativeStyle.so.6");
    expect(report.removedLibs).toContain("libQt6QuickControls2Native.so.6");
    expect(report.removedLibs).not.toContain("libQt6Core.so.6");
    expect(report.removedPlugins).toEqual(["libqtquickcontrols2materialstyleplugin.so"]);
    expect(lines.join("\n")).toContain("reclaimed Qt Quick Controls footprint");

    expect(existsSync(join(app, "qml/QtQuick/Controls/Material"))).toBe(false);
    expect(existsSync(join(app, "qml/QtQuick/NativeStyle"))).toBe(false);
    expect(existsSync(join(app, "qml/QtQuick/Controls/Basic/qmldir"))).toBe(true);
    expect(existsSync(join(app, "qml/QtQuick/Controls/Basic/libqtquickcontrols2basicstyleplugin.so"))).toBe(true);
    expect(existsSync(join(app, "lib/libQt6QuickControls2Fusion.so.6"))).toBe(false);
    expect(existsSync(join(app, "lib/libQt6QuickControls2Fusion.so.6.12.0"))).toBe(false);
    expect(existsSync(join(app, "lib/libQt6QuickControls2Basic.so.6"))).toBe(true);
    expect(existsSync(join(app, "lib/libQt6QuickControls2BasicStyleImpl.so.6"))).toBe(true);
    expect(existsSync(join(app, "lib/libQt6QuickControls2Impl.so.6"))).toBe(true);
    expect(existsSync(join(app, "lib/libQt6QuickControls2.so.6"))).toBe(true);
    expect(existsSync(join(app, "lib/libQt6Core.so.6"))).toBe(true);
    // 不在已发现风格集合内的库必须保留（不做前缀通配）
    expect(report.removedLibs).not.toContain("libQt6QuickControls2BasicExtra.so.6");
    expect(report.removedLibs).not.toContain("libQt6QuickControls2UnknownStyle.so.6");
    expect(existsSync(join(app, "lib/libQt6QuickControls2BasicExtra.so.6"))).toBe(true);
    expect(existsSync(join(app, "lib/libQt6QuickControls2UnknownStyle.so.6"))).toBe(true);
    expect(existsSync(join(app, "qml/QtQuick/Templates/+touch/TouchVariant.qml"))).toBe(true);
    expect(existsSync(join(app, "plugins/quick/libqtquickcontrols2materialstyleplugin.so"))).toBe(false);
    expect(existsSync(join(app, "plugins/quick/libqtquickcontrols2basicstyleplugin.so"))).toBe(true);
    expect(existsSync(join(app, "plugins/quick/libeffectsplugin.so"))).toBe(true);
  });

  test("is idempotent: second run removes nothing and still validates Basic", () => {
    const app = seedLinuxApp();
    pruneUnusedControlsStyles(linuxControlsLayout(app));
    const lines: string[] = [];
    const second = pruneUnusedControlsStyles(linuxControlsLayout(app), (line) => lines.push(line));
    expect(second.removedStyles).toEqual([]);
    expect(second.removedQmlPaths).toEqual([]);
    expect(second.removedLibs).toEqual([]);
    expect(second.removedPlugins).toEqual([]);
    expect(second.reclaimedBytes).toBe(0);
    expect(lines.join("\n")).toContain("nothing to prune");
  });

  test("fail-closed: missing Basic shared library, qmldir, or module plugin -> throws", () => {
    const noLib = seedLinuxApp();
    rmSync(join(noLib, "lib/libQt6QuickControls2Basic.so.6"));
    expect(() => pruneUnusedControlsStyles(linuxControlsLayout(noLib))).toThrow(/Basic shared library missing/);

    const noQmldir = seedLinuxApp();
    rmSync(join(noQmldir, "qml/QtQuick/Controls/Basic/qmldir"));
    expect(() => pruneUnusedControlsStyles(linuxControlsLayout(noQmldir))).toThrow(/Basic runtime file missing/);

    // 模块目录插件缺失：即使 plugins/quick 有同名实件也不放行（QML 解析不走该子目录）
    const noPlugin = seedLinuxApp();
    rmSync(join(noPlugin, "qml/QtQuick/Controls/Basic/libqtquickcontrols2basicstyleplugin.so"));
    expect(() => pruneUnusedControlsStyles(linuxControlsLayout(noPlugin))).toThrow(/Basic runtime plugin missing/);
  });
});

describe("controls-prune CLI", () => {
  test("runs standalone against a Linux app root (flatpak sandbox invocation)", () => {
    const app = seedLinuxApp();
    const proc = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "controls-prune.ts"), "--platform", "linux", "--root", app],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(0);
    const stdout = new TextDecoder().decode(proc.stdout);
    expect(stdout).toContain("reclaimed Qt Quick Controls footprint");
    expect(existsSync(join(app, "qml/QtQuick/Controls/Material"))).toBe(false);
    expect(existsSync(join(app, "qml/QtQuick/Controls/Basic/qmldir"))).toBe(true);
  });

  test("rejects unknown arguments with non-zero exit", () => {
    const proc = Bun.spawnSync({
      cmd: [process.execPath, join(import.meta.dir, "controls-prune.ts"), "--bogus"],
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).not.toBe(0);
    expect(new TextDecoder().decode(proc.stderr)).toContain("usage:");
  });
});
