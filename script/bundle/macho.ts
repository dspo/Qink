// Mach-O 自包含审计与修复：从 sh 版一比一移植；随包 sidecar 的放置按 manifest 声明
// （bundledSidecars / placeSidecar，qink-plugin-shell 简报 §5——打包脚本对 pi-harness 零特判）。
// 外部工具经 Bun.$（otool / install_name_tool / find / codesign / ditto），
// 文件判定经 node:fs。依赖解析 resolveRef 是纯函数（exists 可注入）便于单测。
import { $ } from "bun";
import {
  existsSync, readdirSync, rmSync, mkdirSync, cpSync, symlinkSync, readFileSync, accessSync, statSync, constants,
} from "node:fs";
import { join, basename, dirname } from "node:path";
import { loadManifestText } from "../check-surface-dispatch";

export interface MachoPaths {
  app: string;
  macos: string;
  helpers: string;
  /**
   * bundle 内独立可执行文件的绝对路径（Contents/Helpers 的 sidecar、Contents/Resources
   * 的整目录旁件内 addon 与 QuickIdea 外部 sidecar、更新 helper）：Mach-O 枚举/审计与
   * ad-hoc 签名逐个处理，不写死 zu。放置前为空（fixWebengineHelper 不看它）
   */
  sidecars: string[];
}

/**
 * 随包 wasm 名单：只剩 flatpak 管线（flatpak/pipeline.ts，沙箱 install 段仍写死 pi-harness）
 * 在用；mac 管线已改按 manifest 的 runtime.bundle.files 声明拷贝与预检（bundledSidecars）
 */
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
  const out: string[] = [`${p.macos}/Steer`, ...p.sidecars];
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

/**
 * 解析 otool -L 输出：只取缩进的 load-command 行，并剔除 dylib/framework 的
 * install name（ID 不是依赖）。不能按固定行号 slice(2)：universal 二进制会在
 * 文件头前多出每个架构的说明行，且可执行文件没有 ID 行（首条依赖就在第 2 行）。
 */
export function parseDeps(otoolL: string, installName: string): string[] {
  const refs = otoolL
    .split("\n")
    .filter((line) => /^\s+\S/.test(line))
    .map((line) => line.trim().split(/\s+/)[0])
    .filter((ref): ref is string => !!ref && ref !== installName);
  return [...new Set(refs)];
}

/** depsOf：otool -L 取依赖（排除 install name），兼容 universal 与可执行文件。 */
export async function depsOf(file: string): Promise<string[]> {
  const [text, idText] = await Promise.all([
    $`otool -L ${file}`.text().catch(() => ""),
    $`otool -D ${file}`.text().catch(() => ""),
  ]);
  const installName = idText
    .split("\n")
    .slice(1)
    .map((line) => line.trim())
    .find((line) => line.length > 0) ?? "";
  return parseDeps(text, installName);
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

/** manifests.json 里随包 sidecar 的读侧投影（形状事实源：@steer/protocol/manifest 的 RuntimeDecl sidecar 支） */
export interface SidecarDecl {
  appId: string;
  /** 产物名，进 Contents/Helpers 后的文件名（Helpers 是平铺的：跨应用不得重名） */
  binary: string;
  /** 开发树产物目录，相对仓库根 */
  distDir: string;
  /** 单文件旁件，相对 distDir */
  bundleFiles: string[];
  /** 整目录旁件，相对 distDir */
  bundleDirs: string[];
}

/**
 * 从 manifests.json 文本取随包 sidecar 声明（devOnly 的剔除：仅开发态，不进包）。
 * manifest 在 configure 期已过 TypeBox 深度校验，这里只兜「源树早于 distDir/bundle 字段」
 * 的旧 tag——那种树的产物位置无处可查，报错指引用该 tag 自带的打包管线出包，
 * 不静默猜 pi-harness/dist。
 */
export function bundledSidecars(manifestText: string): SidecarDecl[] {
  let doc: unknown;
  try {
    doc = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`manifests.json parse failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  const apps = (doc as { apps?: unknown }).apps;
  if (!Array.isArray(apps)) throw new Error("manifests.json: apps is not an array");
  const decls: SidecarDecl[] = [];
  const owners = new Map<string, string>();
  for (const app of apps) {
    const runtime = (app as { runtime?: unknown }).runtime;
    if (runtime === null || typeof runtime !== "object" || (runtime as { type?: unknown }).type !== "sidecar")
      continue;
    const appId = String((app as { id?: unknown }).id ?? "(unknown app)");
    const r = runtime as Record<string, unknown>;
    if (r.devOnly === true) continue;
    const binary = r.binary;
    const distDir = r.distDir;
    if (typeof binary !== "string" || binary.length === 0 || typeof distDir !== "string" || distDir.length === 0) {
      throw new Error(
        `app ${appId}: sidecar runtime lacks binary/distDir (this source tree predates the manifest fields; `
          + "package such a tag with the pipeline shipped in that tag)",
      );
    }
    const owner = owners.get(binary);
    if (owner !== undefined) {
      throw new Error(`app ${appId}: sidecar binary "${binary}" already declared by app ${owner} (Helpers is flat; binaries must be uniquely named)`);
    }
    owners.set(binary, appId);
    const bundle = typeof r.bundle === "object" && r.bundle !== null ? (r.bundle as Record<string, unknown>) : {};
    const stringList = (value: unknown, field: string): string[] => {
      if (value === undefined) return [];
      if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) {
        throw new Error(`app ${appId}: sidecar runtime bundle.${field} must be an array of strings`);
      }
      return value as string[];
    };
    const bundleFiles = stringList(bundle.files, "files");
    const bundleDirs = stringList(bundle.dirs, "dirs");
    // 旁件也落同一个平铺的 Helpers：跨应用重名的 file/dir 会被 cpSync / ditto 静默
    // 合并覆盖——与 binary 同一张 owners 表登记，重名即拒并点名双方
    for (const path of [...bundleFiles, ...bundleDirs]) {
      const pathOwner = owners.get(path);
      if (pathOwner !== undefined) {
        throw new Error(`app ${appId}: sidecar bundle path "${path}" already declared by app ${pathOwner} (Helpers is flat; bundle files/dirs must be uniquely named)`);
      }
      owners.set(path, appId);
    }
    decls.push({
      appId,
      binary,
      distDir,
      bundleFiles,
      bundleDirs,
    });
  }
  return decls;
}

/**
 * 随包 sidecar 产物预检：二进制在且可执行、旁件文件在场、旁件目录在场且非空。缺了即抛，
 * 点名是哪个应用的哪一项（管线在 sidecar 构建之后调用；此前写死
 * pi-harness/dist/{zu,photon_rs_bg.wasm,skills}，新增 sidecar 得改这里）。
 */
export function verifySidecarArtifacts(root: string, decls: readonly SidecarDecl[]): void {
  for (const decl of decls) {
    const dist = `${root}/${decl.distDir}`;
    const label = `app ${decl.appId} (${decl.distDir}/${decl.binary}, declared in subapps/${decl.appId}.ts)`;
    const binary = `${dist}/${decl.binary}`;
    if (!existsSync(binary)) throw new Error(`${label}: binary missing`);
    try {
      accessSync(binary, constants.X_OK);
    } catch {
      throw new Error(`${label}: binary is not executable`);
    }
    for (const file of decl.bundleFiles) {
      if (!existsSync(`${dist}/${file}`)) throw new Error(`${label}: bundle file "${file}" missing`);
    }
    for (const dir of decl.bundleDirs) {
      const abs = `${dist}/${dir}`;
      // 非空：声明了整目录旁件却拷出空目录，等于构建脚本半途而废（等价于旧检查
      // skills/todos/SKILL.md 在场的语义，但不写死具体文件）
      if (!existsSync(abs) || !statSync(abs).isDirectory()) throw new Error(`${label}: bundle dir "${dir}" missing`);
      if (readdirSync(abs).length === 0) throw new Error(`${label}: bundle dir "${dir}" is empty`);
    }
  }
}

/**
 * sidecar 与旁件进 app bundle（排在 macdeployqt 之后，统一签名前）。按 manifest 声明拷贝：
 * `${root}/${distDir}/${binary}` → `Contents/Helpers/<binary>`；旁件 files 同名落 Helpers（子目录先建）；
 * 整目录旁件 dirs 走 ditto（保留可执行位/符号链接等元数据）→ `Contents/Resources/<dir>`，
 * sidecar 运行时按 dirname(execPath)/<dir> 或 macOS .app 的 ../Resources/<dir> 找。
 * dirs 不落 Contents/Helpers：codesign 会把 Helpers 下任何名字含点的子目录（如 pi-natives 的
 * 版本目录 19.8.15）当成嵌套 code bundle、要求 Info.plist 而整包签名失败；Resources 是
 * 数据区，且同被外层签名封印。devOnly 的不进包。
 * 返回所有已放置的二进制与旁件目录内 Mach-O（`*.node`）的绝对路径 —— 进
 * MachoPaths.sidecars，审计枚举与签名逐个处理。
 * manifestText 可注入供单测；缺省走 gen 脚本临时生成（loadManifestText：不读 build 产物，
 * 与 check-surface-dispatch 同理，评审 th_W5G58D）。
 */
export async function placeSidecar(
  root: string,
  helpers: string,
  resources: string,
  manifestText: string = loadManifestText(root),
  out: (line: string) => void = () => {},
): Promise<string[]> {
  mkdirSync(helpers, { recursive: true });
  const placed: string[] = [];
  for (const decl of bundledSidecars(manifestText)) {
    const dist = `${root}/${decl.distDir}`;
    const binary = `${helpers}/${decl.binary}`;
    cpSync(`${dist}/${decl.binary}`, binary);
    placed.push(binary);
    for (const file of decl.bundleFiles) {
      const target = `${helpers}/${file}`;
      mkdirSync(dirname(target), { recursive: true });
      cpSync(`${dist}/${file}`, target);
    }
    for (const dir of decl.bundleDirs) {
      mkdirSync(resources, { recursive: true });
      const target = `${resources}/${dir}`;
      await $`ditto ${`${dist}/${dir}`} ${target}`.quiet();
      // 旁件目录里的 Mach-O（如 pi-natives 的 *.node addon）是可加载的原生代码：
      // 一并报出，让它进 MachoPaths.sidecars 的自包含审计与签名枚举——否则
      // --deep 不重签它，整包换签名身份时它仍是上游厂商的签名
      for (const found of await findLines(["find", target, "-name", "*.node"])) {
        placed.push(found);
      }
    }
    out(`placed sidecar ${decl.binary} (app ${decl.appId}): ${decl.bundleFiles.length} bundle file(s), ${decl.bundleDirs.length} bundle dir(s)`);
  }
  return placed;
}

/** 外部依赖 sidecar 的分发单元：`dist/<binary>` 可执行文件 + `dist/licenses/` 许可文本。 */
export interface ExternalSidecar {
  /** 分发目录（绝对路径）：完整性由其构建脚本保证（如 script/quickidea/build-sidecar.sh） */
  dist: string;
  /** 进包后的目录（绝对路径）：运行时只认这个固定放置位 */
  dest: string;
  binary: string;
}

/**
 * 外部依赖 sidecar 分发目录进包（QuickIdea openidea-server → Contents/Resources/quickidea/）。
 * 与 placeSidecar 的 Helpers 平铺不同：保留目录形态，运行时按固定放置位定位
 * （ide_server_path.cpp）。分发单元 = `<dist>/<binary>` + `<dist>/licenses/`：Apache-2.0 §4
 * 要求许可文本随二进制分发——二进制不在/不可执行、`licenses/` 不是目录或缺主许可文本
 * （LICENSE / LICENSE-APACHE）即抛（点名缺哪一项；NOTICE 等其余许可文本的清单完整性由
 * 构建脚本的 .licenses-pin 保证，这里只认分发单元的形状）。其余内部标记（.source-pin /
 * .licenses-pin）不进包。dest 干净落位：先清掉再拷，不与上一次放置的残留合并。
 * 返回 bundle 内二进制路径（→ MachoPaths.sidecars，审计枚举与签名逐个处理）。
 */
export function placeExternalSidecar(
  sc: ExternalSidecar,
  out: (line: string) => void = () => {},
): string {
  const binary = `${sc.dist}/${sc.binary}`;
  if (!existsSync(binary)) throw new Error(`${binary}: binary missing`);
  try {
    accessSync(binary, constants.X_OK);
  } catch {
    throw new Error(`${binary}: binary is not executable`);
  }
  const licenses = `${sc.dist}/licenses`;
  if (!existsSync(`${licenses}/LICENSE`) && !existsSync(`${licenses}/LICENSE-APACHE`)) {
    throw new Error(
      `${licenses}: license texts missing (expected licenses/LICENSE or LICENSE-APACHE next to the binary; `
      + "a binary must not ship without its license)",
    );
  }
  const licenseFiles = readdirSync(licenses).sort();
  rmSync(sc.dest, { recursive: true, force: true });
  mkdirSync(sc.dest, { recursive: true });
  cpSync(binary, `${sc.dest}/${sc.binary}`);
  cpSync(licenses, `${sc.dest}/licenses`, { recursive: true });
  out(`placed ${sc.binary} + licenses (${licenseFiles.join(", ")}) -> ${sc.dest}`);
  return `${sc.dest}/${sc.binary}`;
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

/**
 * 执行一条 codesign 命令；非零退出把 stderr/stdout 原文并入异常——.quiet() 默认只留
 * "Failed with exit code 1"，codesign 的具体失败原因会丢（v0.1.15 签名失败因此无从定位）。
 */
async function runCodesign(argv: string[]): Promise<void> {
  const proc = await $`codesign ${argv}`.quiet().nothrow();
  if (proc.exitCode === 0) return;
  const output = [proc.stderr.toString().trim(), proc.stdout.toString().trim()]
    .filter((line) => line.length > 0)
    .join("\n");
  throw new Error(
    `codesign ${argv.join(" ")} failed with exit code ${proc.exitCode}` + (output ? `:\n${output}` : ""),
  );
}

/** ad-hoc 签名：先逐个签已放置的独立可执行文件（sidecar / helper / 旁件 addon），再整包，最后校验。 */
export async function signBundle(p: MachoPaths): Promise<void> {
  for (const binary of p.sidecars) {
    await runCodesign(["--force", "--sign", "-", binary]);
  }
  await runCodesign(["--force", "--deep", "--sign", "-", p.app]);
  await runCodesign(["--verify", "--deep", "--strict", p.app]);
}
