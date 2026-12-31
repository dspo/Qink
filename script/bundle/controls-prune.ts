// 制品瘦身：部署后裁剪未使用的 Qt Quick Controls 风格，只保留 Basic。
//
// Steer 启动时显式 QQuickStyle::setStyle("Basic")，QML 也以 QtQuick.Controls.Basic
// 导入控件（见 src/main.cpp 与 Steer/）。但 QtQuick.Controls 根模块 qmldir 把其他
// 风格声明为 optional import，macdeployqt / Linux Qt 整树部署会把全部风格（QML、
// 风格插件、framework/so、StyleImpl，以及只服务原生风格的 QtQuick.NativeStyle）
// 一并带进制品。本模块在部署后删除它们，并 fail-closed 断言 Basic 运行期必需件仍在场。
//
// 同时作为 flatpak 构建沙箱内的 CLI 执行（`bun controls-prune.ts --platform linux
// --root /app`）：仅依赖 node:fs/node:path，不引入任何工作区依赖。

import { existsSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

export type ControlsPrunePlatform = "macos" | "linux";

export interface ControlsPruneLayout {
  platform: ControlsPrunePlatform;
  /** QML 根：macOS = app/Contents/Resources/qml；Linux = /app/qml */
  qmlDir: string;
  /** 库根：macOS = app/Contents/Frameworks；Linux = /app/lib */
  libDir: string;
  /** macdeployqt 落 QML C++ 插件的目录（可能不存在）：PlugIns/quick 或 plugins/quick */
  quickPluginsDir: string;
}

export interface ControlsPruneReport {
  removedStyles: string[];
  removedQmlPaths: string[];
  removedLibs: string[];
  removedPlugins: string[];
  reclaimedBytes: number;
}

export function macControlsLayout(app: string): ControlsPruneLayout {
  return {
    platform: "macos",
    qmlDir: join(app, "Contents", "Resources", "qml"),
    libDir: join(app, "Contents", "Frameworks"),
    quickPluginsDir: join(app, "Contents", "PlugIns", "quick"),
  };
}

export function linuxControlsLayout(appRoot: string): ControlsPruneLayout {
  return {
    platform: "linux",
    qmlDir: join(appRoot, "qml"),
    libDir: join(appRoot, "lib"),
    quickPluginsDir: join(appRoot, "plugins", "quick"),
  };
}

/** Steer 唯一使用的 Qt Quick Controls 风格（src/main.cpp: QQuickStyle::setStyle("Basic")）。 */
const KEEP_STYLES = new Set(["Basic"]);

/** QtQuick.Controls.impl 是各风格共用模块（Basic 自身也 import），不是风格。 */
const SHARED_CONTROLS_MODULES = new Set(["impl"]);

/** Qt Quick Designer 资源：只在 Qt Creator 设计器里使用，运行期不 import。 */
const DESIGNER_DIR = "designer";

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} B`;
}

/** 递归统计字节数（不跟随符号链接，只算链接本身的大小）。 */
function sizeOf(path: string): number {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return 0;
  }
  if (st.isSymbolicLink()) return st.size;
  if (!st.isDirectory()) return st.size;
  let total = 0;
  for (const name of readdirSync(path)) total += sizeOf(join(path, name));
  return total;
}

function removePath(path: string): number {
  const bytes = sizeOf(path);
  rmSync(path, { recursive: true, force: true });
  return bytes;
}

function readQmldirModule(dir: string): string | null {
  const file = join(dir, "qmldir");
  if (!existsSync(file)) return null;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^module\s+(\S+)/.exec(line.trim());
    if (match?.[1]) return match[1];
  }
  return null;
}

/**
 * 收集 qmldir 声明的插件名（含子模块 impl/qmldir）；用于精确删除对应的
 * PlugIns/quick 实件，不做前缀通配以免误删非本次风格插件。
 */
function collectQmldirPlugins(dir: string, acc: Set<string>): void {
  const visit = (current: string): void => {
    const qmldir = join(current, "qmldir");
    if (existsSync(qmldir)) {
      for (const line of readFileSync(qmldir, "utf8").split("\n")) {
        const tokens = line.trim().split(/\s+/);
        if (tokens[0] === "plugin" && tokens[1]) acc.add(tokens[1]);
        else if (tokens[0] === "optional" && tokens[1] === "plugin" && tokens[2]) acc.add(tokens[2]);
      }
    }
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      if (entry.isDirectory()) visit(join(current, entry.name));
    }
  };
  visit(dir);
}

/**
 * 以 `+<Style>` 命名的 QML 风格覆盖目录（如 Dialogs/Pdf 的 +Material）：只删被
 * 移除风格对应的覆盖目录；`+Basic` 以及平台/语言等非风格 selector（如 +touch）
 * 一律保留。
 */
function collectStyleOverlayDirs(dir: string, removedStylesLower: ReadonlySet<string>, acc: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const full = join(dir, entry.name);
    if (entry.name.startsWith("+")) {
      if (removedStylesLower.has(entry.name.slice(1).toLowerCase())) acc.push(full);
      continue;
    }
    collectStyleOverlayDirs(full, removedStylesLower, acc);
  }
}

/** 库文件名归一化为保留/裁剪判定用的 stem；不是 Qt Controls 风格库则返回 null。 */
function qtControlsLibStem(platform: ControlsPrunePlatform, entryName: string): string | null {
  const lower = entryName.toLowerCase();
  if (platform === "macos") {
    if (!lower.endsWith(".framework")) return null;
    let stem = lower.slice(0, -".framework".length);
    // QtQuickControls2* / QtQuickNativeStyle → QuickControls2* / QuickNativeStyle
    if (stem.startsWith("qt")) stem = stem.slice(2);
    if (!stem.startsWith("quickcontrols2") && !stem.startsWith("quicknativestyle")) return null;
    return stem;
  }
  // Linux：libQt6QuickControls2Fusion.so.6(.12.0) / libQt6QuickNativeStyle.so.6
  if (!lower.startsWith("libqt6")) return null;
  let stem = lower.slice("libqt6".length);
  const so = stem.indexOf(".so");
  if (so >= 0) stem = stem.slice(0, so);
  if (!stem.startsWith("quickcontrols2") && !stem.startsWith("quicknativestyle")) return null;
  return stem;
}

/**
 * 断言裁剪后 Basic 运行期必需件仍在场：qml 模块、插件（mac 为指向 PlugIns/quick
 * 的符号链接，Linux 为模块目录内 .so）与库（framework / so）。缺件即抛，不让
 * 打包静默产出坏包。
 */
function assertBasicControlsIntact(layout: ControlsPruneLayout): void {
  const ext = layout.platform === "macos" ? "dylib" : "so";
  const controlsQml = join(layout.qmlDir, "QtQuick", "Controls");
  const requiredQmlFiles = [
    join(controlsQml, "qmldir"),
    join(controlsQml, "impl", "qmldir"),
    join(controlsQml, "Basic", "qmldir"),
    join(controlsQml, "Basic", "impl", "qmldir"),
  ];
  for (const file of requiredQmlFiles) {
    if (!existsSync(file)) {
      throw new Error(`Qt Quick Controls Basic runtime file missing after pruning: ${file}`);
    }
  }
  // QML 插件解析按 qmldir 所在模块目录（macdeployqt 在该处留指向 PlugIns/quick 的
  // 符号链接；existsSync 会穿透链接，目标缺失同样判失败）。
  const requiredPlugins = [
    join(controlsQml, `libqtquickcontrols2plugin.${ext}`),
    join(controlsQml, "impl", `libqtquickcontrols2implplugin.${ext}`),
    join(controlsQml, "Basic", `libqtquickcontrols2basicstyleplugin.${ext}`),
    join(controlsQml, "Basic", "impl", `libqtquickcontrols2basicstyleimplplugin.${ext}`),
  ];
  for (const moduleFile of requiredPlugins) {
    if (!existsSync(moduleFile)) {
      throw new Error(`Qt Quick Controls Basic runtime plugin missing after pruning: ${moduleFile}`);
    }
  }
  if (layout.platform === "macos") {
    for (const name of [
      "QtQuickControls2",
      "QtQuickControls2Impl",
      "QtQuickControls2Basic",
      "QtQuickControls2BasicStyleImpl",
    ]) {
      const fw = join(layout.libDir, `${name}.framework`);
      if (!existsSync(fw)) {
        throw new Error(`Qt Quick Controls Basic framework missing after pruning: ${fw}`);
      }
    }
    return;
  }
  const libs = existsSync(layout.libDir) ? readdirSync(layout.libDir).map((n) => n.toLowerCase()) : [];
  const requiredLibs = [
    "quickcontrols2",
    "quickcontrols2impl",
    "quickcontrols2basic",
    "quickcontrols2basicstyleimpl",
  ];
  for (const stem of requiredLibs) {
    if (!libs.some((name) => name.startsWith(`libqt6${stem}.so`))) {
      throw new Error(
        `Qt Quick Controls Basic shared library missing after pruning: ${join(layout.libDir, `libQt6${stem}.so*`)}`,
      );
    }
  }
}

/**
 * 裁剪未使用的 Qt Quick Controls 风格，返回被删项与回收字节数；过程行经 out 输出。
 * 幂等：再次调用只校验 Basic 必需件后返回空报告。
 */
export function pruneUnusedControlsStyles(
  layout: ControlsPruneLayout,
  out: (line: string) => void = () => {},
): ControlsPruneReport {
  const report: ControlsPruneReport = {
    removedStyles: [],
    removedQmlPaths: [],
    removedLibs: [],
    removedPlugins: [],
    reclaimedBytes: 0,
  };
  let qmlBytes = 0;
  let libBytes = 0;
  let pluginBytes = 0;

  const controlsQml = join(layout.qmlDir, "QtQuick", "Controls");
  if (!existsSync(controlsQml)) {
    throw new Error(`Qt Quick Controls QML module not found: ${controlsQml}`);
  }

  const removedPluginNames = new Set<string>();

  // 1) 风格 QML 模块 + designer + 原生风格桥（QtQuick.NativeStyle）+ +Style 覆盖
  for (const entry of readdirSync(controlsQml, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (KEEP_STYLES.has(name) || SHARED_CONTROLS_MODULES.has(name)) continue;
    const full = join(controlsQml, name);
    if (name === DESIGNER_DIR) {
      qmlBytes += removePath(full);
      report.removedQmlPaths.push(`QtQuick/Controls/${name}`);
      continue;
    }
    const moduleName = readQmldirModule(full);
    if (moduleName === null || !moduleName.startsWith("QtQuick.Controls.")) continue;
    const style = moduleName.slice("QtQuick.Controls.".length);
    if (SHARED_CONTROLS_MODULES.has(style)) continue;
    collectQmldirPlugins(full, removedPluginNames);
    report.removedStyles.push(style);
    qmlBytes += removePath(full);
    report.removedQmlPaths.push(`QtQuick/Controls/${name}`);
  }
  const nativeStyleDir = join(layout.qmlDir, "QtQuick", "NativeStyle");
  const nativeStyleRemoved = existsSync(nativeStyleDir);
  if (nativeStyleRemoved) {
    collectQmldirPlugins(nativeStyleDir, removedPluginNames);
    qmlBytes += removePath(nativeStyleDir);
    report.removedQmlPaths.push("QtQuick/NativeStyle");
  }
  const removedStylesLower = new Set(report.removedStyles.map((style) => style.toLowerCase()));
  const overlays: string[] = [];
  collectStyleOverlayDirs(layout.qmlDir, removedStylesLower, overlays);
  for (const dir of overlays.sort()) {
    qmlBytes += removePath(dir);
    report.removedQmlPaths.push(dir.slice(layout.qmlDir.length + 1));
  }

  // 2) macdeployqt 落到 PlugIns/quick 的风格插件（Linux 若也有一并处理）：
  // 只删被移除模块 qmldir 声明的插件名，不做前缀通配
  const pluginExt = layout.platform === "macos" ? "dylib" : "so";
  if (existsSync(layout.quickPluginsDir)) {
    for (const plugin of [...removedPluginNames].sort()) {
      const fileName = `lib${plugin}.${pluginExt}`;
      const file = join(layout.quickPluginsDir, fileName);
      if (!existsSync(file)) continue;
      pluginBytes += removePath(file);
      report.removedPlugins.push(fileName);
    }
  }

  // 3) 风格库（framework / so）：只删被移除风格对应的库（含 StyleImpl），不做
  // 前缀通配，避免误删未来 Basic / 共享库
  const removedLibStems = new Set<string>();
  for (const style of removedStylesLower) {
    removedLibStems.add(`quickcontrols2${style}`);
    removedLibStems.add(`quickcontrols2${style}styleimpl`);
  }
  if (nativeStyleRemoved) removedLibStems.add("quicknativestyle");
  if (existsSync(layout.libDir)) {
    for (const name of readdirSync(layout.libDir).sort()) {
      const stem = qtControlsLibStem(layout.platform, name);
      if (stem === null || !removedLibStems.has(stem)) continue;
      libBytes += removePath(join(layout.libDir, name));
      report.removedLibs.push(name);
    }
  }

  assertBasicControlsIntact(layout);

  report.removedStyles.sort();
  report.removedQmlPaths.sort();
  report.removedLibs.sort();
  report.removedPlugins.sort();
  report.reclaimedBytes = qmlBytes + libBytes + pluginBytes;

  if (report.removedStyles.length === 0 && report.removedQmlPaths.length === 0
      && report.removedLibs.length === 0 && report.removedPlugins.length === 0) {
    out("Qt Quick Controls: only Basic style present; nothing to prune");
    return report;
  }
  out(`pruned unused Qt Quick Controls styles: ${report.removedStyles.join(", ") || "(none)"}`);
  out(`pruned Qt Quick Controls QML: ${report.removedQmlPaths.length} path(s), ${formatBytes(qmlBytes)}`);
  out(`pruned Qt Quick Controls libraries: ${report.removedLibs.length} file(s), ${formatBytes(libBytes)}`);
  out(`pruned Qt Quick Controls plugins: ${report.removedPlugins.length} file(s), ${formatBytes(pluginBytes)}`);
  out(`reclaimed Qt Quick Controls footprint: ${formatBytes(report.reclaimedBytes)}`);
  return report;
}

function failUsage(message: string): never {
  process.stderr.write(`controls-prune: ${message}\n`);
  process.stderr.write("usage: bun controls-prune.ts --platform <macos|linux> --root <app-or-app-root>\n");
  process.exit(1);
}

if (import.meta.main) {
  let platform: ControlsPrunePlatform | null = null;
  let root = "";
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--platform") {
      const value = argv[++i];
      if (value !== "macos" && value !== "linux") failUsage(`invalid --platform value '${value ?? ""}'`);
      platform = value;
    } else if (arg === "--root") {
      root = argv[++i] ?? "";
    } else {
      failUsage(`unknown argument '${arg}'`);
    }
  }
  if (platform === null || root.length === 0) failUsage("--platform and --root are required");
  const layout = platform === "macos" ? macControlsLayout(root) : linuxControlsLayout(root);
  try {
    pruneUnusedControlsStyles(layout, (line) => process.stdout.write(line + "\n"));
  } catch (error) {
    process.stderr.write(`controls-prune: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  }
}
