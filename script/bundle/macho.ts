// Mach-O 自包含审计与修复：从 sh 版一比一移植。
// 外部工具经 Bun.$（otool / install_name_tool / find / codesign / ditto），
// 文件判定经 node:fs。依赖解析 resolveRef 是纯函数（exists 可注入）便于单测。
import { $ } from "bun";
import {
  existsSync, readdirSync, rmSync, mkdirSync, cpSync, symlinkSync, readFileSync,
} from "node:fs";
import { join, basename, dirname } from "node:path";

export interface MachoPaths {
  app: string;
  macos: string;
  helpers: string;
}

/** 随包 wasm（与 harness 本体同源；扩展时往这里加）。 */
export const WASMS = ["photon_rs_bg.wasm"];

async function findLines(argv: string[]): Promise<string[]> {
  const proc = Bun.spawn({ cmd: argv, stdout: "pipe", stderr: "pipe" });
  const text = await new Response(proc.stdout).text();
  await proc.exited;
  return text.split("\n").filter(Boolean);
}

async function findDylibs(dir: string): Promise<string[]> {
  if (!existsSync(dir)) return [];
  return findLines(["find", dir, "-name", "*.dylib"]);
}

/** enumerate_macho：主程序 + sidecar + 各 framework 二进制 + 散 dylib + 插件 + helper。 */
export async function enumerateMacho(p: MachoPaths): Promise<string[]> {
  const out: string[] = [`${p.macos}/Steer`, `${p.helpers}/pi-harness`];
  const fwDir = `${p.app}/Contents/Frameworks`;
  if (existsSync(fwDir)) {
    for (const name of readdirSync(fwDir)) {
      if (name.endsWith(".framework")) {
        const fw = join(fwDir, name);
        const n = name.slice(0, -".framework".length);
        const versioned = `${fw}/Versions/A/${n}`;
        out.push(existsSync(versioned) ? versioned : `${fw}/${n}`);
      } else if (name.endsWith(".dylib")) {
        out.push(join(fwDir, name));
      }
    }
  }
  out.push(...(await findDylibs(`${p.app}/Contents/PlugIns`)));
  out.push(...(await findDylibs(`${p.app}/Contents/Resources/qml`)));
  const core = `${fwDir}/QtWebEngineCore.framework`;
  if (existsSync(core)) {
    out.push(
      ...(await findLines([
        "find", core, "-path", "*QtWebEngineProcess.app/Contents/MacOS/*", "-type", "f",
      ])),
    );
  }
  return out;
}

/** rpaths_of：otool -l 里每条 LC_RPATH 的 path（cmd 行后第 2 行）。 */
export async function rpathsOf(file: string): Promise<string[]> {
  const text = await $`otool -l ${file}`.text().catch(() => "");
  const lines = text.split("\n");
  const res: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (/cmd LC_RPATH/.test(lines[i]!)) {
      const tok = lines[i + 2]?.trim().split(/\s+/);
      if (tok?.[0] === "path" && tok[1]) res.push(tok[1]);
    }
  }
  return res;
}

/** depsOf：otool -L 跳过文件头与 install name（ID 不是依赖），取每行首 token。 */
export async function depsOf(file: string): Promise<string[]> {
  const text = await $`otool -L ${file}`.text().catch(() => "");
  return text
    .split("\n")
    .slice(2)
    .map((l) => l.trim().split(/\s+/)[0])
    .filter((x): x is string => !!x);
}

/** expand_path：@executable_path/@loader_path 展开为绝对路径。 */
export function expandPath(ref: string, loaderDir: string, macosDir: string): string {
  if (ref.startsWith("@executable_path/")) return `${macosDir}/${ref.slice("@executable_path/".length)}`;
  if (ref.startsWith("@loader_path/")) return `${loaderDir}/${ref.slice("@loader_path/".length)}`;
  return ref;
}

/**
 * 一条依赖是否在 bundle 内可解析（或系统库）。纯函数，exists 可注入供单测。
 * 绝对路径（非系统）一律视为泄漏 → false。
 */
export function resolveRef(
  ref: string,
  fileDir: string,
  rpaths: string[],
  macosDir: string,
  exists: (p: string) => boolean = existsSync,
): boolean {
  if (ref.startsWith("/usr/lib/") || ref.startsWith("/System/")) return true;
  if (ref.startsWith("/")) return false;
  if (ref.startsWith("@executable_path/")) return exists(`${macosDir}/${ref.slice("@executable_path/".length)}`);
  if (ref.startsWith("@loader_path/")) return exists(`${fileDir}/${ref.slice("@loader_path/".length)}`);
  if (ref.startsWith("@rpath/")) {
    const rest = ref.slice("@rpath/".length);
    for (const rp of rpaths) {
      if (exists(`${expandPath(rp, fileDir, macosDir)}/${rest}`)) return true;
    }
    return false;
  }
  return false;
}

export interface AuditResult {
  fail: [string, string][];
  prune: string[];
}

/** audit_bundle：逐 Mach-O 逐依赖解析；插件不可解析→PRUNE，其余→FAIL。 */
export async function auditBundle(
  p: MachoPaths,
  exeRpaths: string[],
  exists: (path: string) => boolean = existsSync,
): Promise<AuditResult> {
  const fail: [string, string][] = [];
  const prune: string[] = [];
  for (const f of await enumerateMacho(p)) {
    if (!exists(f)) continue;
    const dir = dirname(f);
    const rps = [...(await rpathsOf(f)), ...exeRpaths];
    for (const ref of await depsOf(f)) {
      if (!resolveRef(ref, dir, rps, p.macos, exists)) {
        if (
          f.startsWith(`${p.app}/Contents/PlugIns/`) ||
          f.startsWith(`${p.app}/Contents/Resources/qml/`)
        ) {
          prune.push(f);
        } else {
          fail.push([f, ref]);
        }
      }
    }
  }
  return { fail, prune };
}

/** 抹掉绝对 rpath（构建机 Homebrew 残留，dyld @rpath 兜底泄漏路径）。 */
export async function stripAbsRpaths(p: MachoPaths, out: (l: string) => void): Promise<void> {
  for (const f of await enumerateMacho(p)) {
    if (!existsSync(f)) continue;
    for (const rp of await rpathsOf(f)) {
      if (rp.startsWith("/")) {
        await $`install_name_tool -delete_rpath ${rp} ${f}`.quiet().nothrow();
        out(`${f.slice(p.app.length + 1)} -> ${rp}`);
      }
    }
  }
}

/**
 * WebEngine helper 修复：架相对符号链接指回主 bundle Frameworks，
 * 并把 helper 二进制的绝对引用逐条重写为 @rpath。
 */
export async function fixWebengineHelper(p: MachoPaths, out: (l: string) => void): Promise<void> {
  const core = `${p.app}/Contents/Frameworks/QtWebEngineCore.framework`;
  const found = await findLines(["find", core, "-maxdepth", "5", "-name", "QtWebEngineProcess.app"]);
  const helperApp = found[0];
  if (!helperApp) throw new Error("macdeployqt did not deploy QtWebEngineProcess.app; WebEngine won't start");
  const link = `${helperApp}/Contents/Frameworks`;
  rmSync(link, { force: true, recursive: true });
  symlinkSync("../../../../../../", link);
  const helperBin = `${helperApp}/Contents/MacOS/QtWebEngineProcess`;
  for (const ref of await depsOf(helperBin)) {
    if (!ref.startsWith("/") || ref.startsWith("/usr/lib") || ref.startsWith("/System")) continue;
    const idx = ref.lastIndexOf("/lib/");
    const rest = idx >= 0 ? ref.slice(idx + "/lib/".length) : ref;
    if (existsSync(`${p.app}/Contents/Frameworks/${rest}`)) {
      await $`install_name_tool -change ${ref} ${`@rpath/${rest}`} ${helperBin}`.quiet();
      out(`${ref} -> @rpath/${rest}`);
    }
  }
}

/** sidecar 进 Contents/Helpers（排在 macdeployqt 之后，统一签名前）。 */
export async function placeSidecar(root: string, helpers: string): Promise<void> {
  mkdirSync(helpers, { recursive: true });
  cpSync(`${root}/pi-harness/dist/pi-harness`, `${helpers}/pi-harness`);
  for (const w of WASMS) cpSync(`${root}/pi-harness/dist/${w}`, `${helpers}/${w}`);
  // 技能放可执行文件旁：registry.ts skillsBase() 读 dirname(execPath)/skills
  await $`ditto ${`${root}/pi-harness/dist/skills`} ${`${helpers}/skills`}`.quiet();
}

/** 剪掉不可加载插件，返回被剪插件名（basename 去 .dylib 去 lib 前缀）。 */
export function prunePlugins(prune: string[], out: (l: string) => void): string[] {
  const names: string[] = [];
  for (const path of [...new Set(prune)]) {
    rmSync(path, { force: true });
    const b = basename(path, ".dylib");
    names.push(b.startsWith("lib") ? b.slice(3) : b);
    out(`pruned unloadable plugin: ${path}`);
  }
  return names;
}

/** 死模块清理：qmldir 声明的插件全被本次剪掉 → 移除整个模块目录。 */
export async function cleanupDeadModules(
  app: string,
  prunedNames: string[],
  out: (l: string) => void,
): Promise<void> {
  if (prunedNames.length === 0) return;
  const qmlDir = `${app}/Contents/Resources/qml`;
  if (!existsSync(qmlDir)) return;
  // -depth：先子后父，避免 rm 父目录后 find 仍下钻已删子目录
  const qmldirs = await findLines(["find", qmlDir, "-depth", "-name", "qmldir"]);
  const pruned = new Set(prunedNames);
  for (const qd of qmldirs) {
    if (!existsSync(qd)) continue;
    const plugins: string[] = [];
    for (const line of readFileSync(qd, "utf8").split("\n")) {
      const tok = line.trim().split(/\s+/);
      if (tok[0] === "plugin" && tok[1]) plugins.push(tok[1]);
      else if (tok[0] === "optional" && tok[1] === "plugin" && tok[2]) plugins.push(tok[2]);
    }
    if (plugins.length === 0) continue;
    if (plugins.every((pl) => pruned.has(pl))) {
      const dir = dirname(qd);
      out(`removed orphaned QML module: ${dir.slice(app.length + 1)}`);
      rmSync(dir, { force: true, recursive: true });
    }
  }
}

/** ad-hoc 签名：先 sidecar，再整包，最后校验。 */
export async function signBundle(p: MachoPaths): Promise<void> {
  await $`codesign --force --sign - ${`${p.helpers}/pi-harness`}`.quiet();
  await $`codesign --force --deep --sign - ${p.app}`.quiet();
  await $`codesign --verify --deep --strict ${p.app}`.quiet();
}
