// flatpak 打包管线：与 mac 前端（../pipeline.ts）同构的 6 阶段编排，宿主侧
// 步骤（依赖/sidecar）一比一复用 mac 纪律，沙箱侧差异集中在 manifest：
//   宿主：bun install / pi-harness sidecar 构建 / Qt+bun 装进 staging
//   沙箱：flatpak-builder 按 app.steer.desktop.yml 组装 /app（Qt 布署 + cmake 构建）
// 语义检查失败 throw Error（index 负责发 error 事件并退出）；步骤失败由 Runner 抛 StepError。
// 主动日志一律英文，且专业、严肃、准确：标签如实反映实际构建器，不臆断、不口语化。
import { $ } from "bun";
import { existsSync, lstatSync, rmSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, globSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Config, } from "./cli";
import { APP_ID } from "./cli";
import type { Renderer } from "../events";
import type { Runner } from "../run";
import type { BuildSource } from "../source";
import { auditElf, parseElfDynamic } from "./elf";
import * as pack from "../../release-local/pack";
import { WASMS } from "../macho";
import { requireUpdatePublicKey } from "../update-key";

export interface Ctx {
  cfg: Config;
  r: Renderer;
  runner: Runner;
  /** 构建源（工作区或临时 tag worktree）与推导版本；产物/日志仍落 cfg 路径。 */
  src: BuildSource;
}

const PHASES = 6;

/** piano-harness 随包 wasm 旁件（copy-wasm 落 dist/；动态导入不内嵌，必须随包）。
 * 含改名后的 piano-photon_rs_bg.wasm，与 pi-harness 的 photon_rs_bg.wasm 区分。 */
const PIANO_WASMS = ["piano-photon_rs_bg.wasm", "pi-images.wasm", "quickjs.wasm"];

/** 随包许可清单（OFL-1.1 / Apache-2.0 / MIT 随附义务）：路径相对沙箱 /app。
 * 与根 CMakeLists 的 Unix install 段一一对应；缺一即拒包。 */
const LICENSE_FILES = [
  "share/doc/steer/licenses/JetBrainsMono-OFL.txt",
  "share/doc/steer/licenses/Geist-OFL.txt",
  "share/doc/steer/licenses/OFL.txt",
  "share/doc/steer/licenses/quickmirror-LICENSE",
  "share/doc/steer/licenses/quickmirror-NOTICE",
  "share/doc/steer/licenses/ghostty-vt-LICENSE",
];

/** Qt 安装树探测：STEER_QT_PREFIX 覆盖优先；否则 ~/Qt/<ver>/<arch> 取版本最高者。 */
export function resolveQtPrefix(cfg: Config): string {
  if (cfg.qtPrefixArg) {
    if (!existsSync(`${cfg.qtPrefixArg}/lib/cmake/Qt6`)) {
      throw new Error(`STEER_QT_PREFIX does not look like a Qt prefix: ${cfg.qtPrefixArg}`);
    }
    return cfg.qtPrefixArg;
  }
  const qtRoot = `${homedir()}/Qt`;
  if (!existsSync(qtRoot)) {
    throw new Error(
      `no Qt installation found under ${qtRoot}; install Qt 6.12 (aqt: install-qt linux desktop ` +
      `6.12.0 linux_gcc_64 -m qtwebengine qtshadertools qtwebchannel qtpositioning qttasktree) ` +
      `or set STEER_QT_PREFIX`,
    );
  }
  let best: { dir: string; key: number[] } | null = null;
  for (const version of readdirSync(qtRoot)) {
    if (!/^\d+\.\d+\.\d+$/.test(version)) continue;
    for (const arch of readdirSync(`${qtRoot}/${version}`)) {
      const dir = `${qtRoot}/${version}/${arch}`;
      if (!existsSync(`${dir}/lib/cmake/Qt6`)) continue;
      const key = version.split(".").map(Number);
      if (best === null || key > best.key) best = { dir, key };
    }
  }
  if (best === null) {
    throw new Error(`no Qt prefix (lib/cmake/Qt6 present) found under ${qtRoot}; set STEER_QT_PREFIX`);
  }
  return best.dir;
}

/** 下载数据不可信之外的再保险：staging 的 Qt 树必须真的能 configure（有 cmake 配置与 qml）。 */
function assertUsableQt(stagedQt: string): void {
  for (const rel of ["lib/cmake/Qt6", "qml/QtQuick", "libexec/QtWebEngineProcess", "resources/icudtl.dat"]) {
    if (!existsSync(`${stagedQt}/${rel}`)) {
      throw new Error(`staged Qt tree is incomplete (${rel} missing in ${stagedQt}); rerun with -v to inspect`);
    }
  }
}

function dirSizeHuman(path: string): string {
  // du 简化版：只给 MB 量级展示，失败不阻断（展示用途）
  try {
    let bytes = 0;
    const walk = (p: string) => {
      const st = lstatSync(p);
      if (st.isDirectory()) for (const f of readdirSync(p)) walk(join(p, f));
      else bytes += statSync(p).size;
    };
    walk(path);
    const mb = bytes / 1024 / 1024;
    return mb >= 1024 ? `${(mb / 1024).toFixed(1)}G` : `${Math.round(mb)}M`;
  } catch {
    return "?";
  }
}

export async function pipeline(ctx: Ctx): Promise<{ result: string; bundle: string }> {
  const { cfg, r, runner, src } = ctx;
  // 正式打包必须显式提供非 dev 夹具更新公钥；缺失/仍是夹具公钥在构建前 fail-fast。
  const updatePublicKey = requireUpdatePublicKey(src.root);
  // 源码侧操作（依赖安装/sidecar）一律锚定构建源；tag 模式下是临时 worktree，
  // 产物（cfg.bundle）与日志（cfg.logDir）仍在调用方工作区。
  const root = src.root;
  const appDir = `${cfg.tree}/files`; // flatpak-builder 的 /app 落地目录
  // staging 锚定构建源根（不是 cfg.staging）：manifest 里 `../../../build-bundle-
  // flatpak/staging` 相对 manifest 目录解析，tag 模式下 manifest 在临时 worktree
  // 里，staging 必须同树，否则沙箱读不到。工作区模式两者同值。
  const stageDir = `${root}/build-bundle-flatpak/staging`;
  // manifest 同理锚定构建源：tag 树用自己的 manifest（旧 tag 树若无此文件，
  // 在这里给出明确错误，而不是用调用方的新 manifest 去编旧代码）
  const manifest = `${root}/script/bundle/flatpak/app.steer.desktop.yml`;
  if (!existsSync(manifest)) {
    throw new Error(`flatpak manifest not found in the build source: ${manifest} (tag predates flatpak bundling?)`);
  }

  // ---- [1/6] 预检 --------------------------------------------------------
  r.emit({ t: "phase", index: 1, total: PHASES, title: "Preflight" });
  for (const tool of ["cmake", "ninja", "bun", "flatpak", "readelf"]) {
    const found = await $`which ${tool}`.text().catch(() => "");
    if (!found.trim()) throw new Error(`required tool not found: ${tool}`);
  }
  r.emit({ t: "detail", text: "required tools present: cmake ninja bun flatpak readelf" });
  // flatpak-builder：沙箱化打包器（org.flatpak.Builder，用户安装）或环境变量指定的
  // 命令前缀；两者都不在则给出安装指路，不进到一半才炸。
  const builder = cfg.builderArgv[0]!;
  if (builder === "flatpak" && cfg.builderArgv.slice(1).includes("org.flatpak.Builder")) {
    const have = await $`flatpak info org.flatpak.Builder`.quiet().nothrow();
    if (have.exitCode !== 0) {
      throw new Error(
        "org.flatpak.Builder is not installed; run: flatpak install --user flathub org.flatpak.Builder " +
        "(or point STEER_FLATPAK_BUILDER at an existing flatpak-builder)",
      );
    }
    r.emit({ t: "detail", text: "flatpak builder: org.flatpak.Builder (sandboxed)" });
  } else {
    const found = await $`which ${builder}`.text().catch(() => "");
    if (!found.trim()) throw new Error(`required tool not found: ${builder} (STEER_FLATPAK_BUILDER)`);
    r.emit({ t: "detail", text: `flatpak builder: ${cfg.builderArgv.join(" ")}` });
  }
  for (const ref of ["org.kde.Platform//6.11", "org.kde.Sdk//6.11"]) {
    const have = await $`flatpak info ${ref}`.quiet().nothrow();
    if (have.exitCode !== 0) {
      throw new Error(
        `flatpak runtime missing: ${ref}; run: flatpak install --user flathub ` +
        `org.kde.Platform/x86_64/6.11 org.kde.Sdk/x86_64/6.11`,
      );
    }
  }
  r.emit({ t: "detail", text: "runtime present: org.kde.Platform//6.11 org.kde.Sdk//6.11" });
  const qtPrefix = resolveQtPrefix(cfg);
  r.emit({ t: "detail", text: `Qt: ${qtPrefix}` });
  // WebEngine 的 Chromium 沙箱无法在 flatpak 沙箱内再建命名空间，KDE 6.11 runtime
  // 又不带 zypak（KDE 只把它随 WebView 扩展分发，本项目自带 Qt 6.12 WebEngine
  // 不走 runtime 的 WebEngine）：关闭 Chromium 自沙箱，外层 flatpak 沙箱仍在。
  // manifest finish-args 同步注入 QTWEBENGINE_DISABLE_SANDBOX=1，此处只是如实展示。
  r.emit({ t: "detail", text: "webengine: Chromium sandbox disabled inside flatpak (QTWEBENGINE_DISABLE_SANDBOX=1)" });

  // node_modules 若是 symlink（worktree 省空间），bun 会穿透链接装进别的 checkout：移除后真装
  for (const m of [
    `${root}/node_modules`, `${root}/pi-harness/node_modules`, `${root}/piano-harness/node_modules`,
    `${root}/contracts/node_modules`,
  ]) {
    if (existsSync(m) && lstatSync(m).isSymbolicLink()) {
      r.emit({ t: "detail", text: `${m} is a symlink; removing so dependencies install into this checkout` });
      rmSync(m);
    }
  }

  // ---- [2/6] 依赖（宿主侧：下载 + sidecar 就位）--------------------------
  r.emit({ t: "phase", index: 2, total: PHASES, title: "Dependencies" });
  // Runner 从本阶段开始落步骤日志，目录先行（mac 管线同纪律）
  mkdirSync(cfg.logDir, { recursive: true });
  // frozen-lockfile：依赖严格按 bun.lock 钉死，不同步宁可失败也不漂移
  await runner.run("bun install: workspace (frozen-lockfile)", ["bun", "install", "--frozen-lockfile"], { cwd: root });
  // pi-harness sidecar（bun compile）在宿主构建：产物随源树 dir source 进沙箱、进 /app/Helpers。
  // dist 全清重建：copy-wasm 缺 wasm 只警告，残留旧文件会顶包。
  rmSync(`${root}/pi-harness/dist`, { recursive: true, force: true });
  await runner.run("bun build: pi-harness sidecar (compile, wasm, skills)", ["bun", "run", "build"], { cwd: `${root}/pi-harness` });
  const harnessBin = `${root}/pi-harness/dist/zu`;
  if (!existsSync(harnessBin)) throw new Error("pi-harness/dist/zu missing or not executable");
  // piano-harness sidecar（bun compile）同法宿主构建；wasm 随包旁件见 PIANO_WASMS
  rmSync(`${root}/piano-harness/dist`, { recursive: true, force: true });
  await runner.run("bun build: piano-harness sidecar (compile, wasm)", ["bun", "run", "build"], { cwd: `${root}/piano-harness` });
  if (!existsSync(`${root}/piano-harness/dist/piano-harness`)) {
    throw new Error("piano-harness/dist/piano-harness missing or not executable");
  }
  for (const w of PIANO_WASMS) {
    if (!existsSync(`${root}/piano-harness/dist/${w}`)) {
      throw new Error(`piano-harness/dist/${w} missing; copy-wasm could not locate it (verify bun install completed)`);
    }
  }
  // pi-natives 原生 addon 旁件（copy-natives 落 dist/natives/<version>/）：缺了 native
  // 工具（read/edit/bash/grep/glob/ast_*）全部不可用，与 harness 本体同为必需件
  const nativesDir = `${root}/piano-harness/dist/natives`;
  const nativesVersions = existsSync(nativesDir) ? readdirSync(nativesDir) : [];
  const nativesAddons = globSync(`${nativesDir}/*/pi_natives.*.node`);
  if (nativesVersions.length === 0 || nativesAddons.length === 0) {
    throw new Error(`${nativesDir.slice(root.length + 1)} missing or without a pi_natives.*.node addon; copy-natives did not run`);
  }
  // photon wasm 与 harness 本体一样是 app 的一部分：缺了拒绝出包
  for (const w of WASMS) {
    if (!existsSync(`${root}/pi-harness/dist/${w}`)) throw new Error(`pi-harness/dist/${w} missing; copy-wasm could not locate it (verify bun install completed)`);
  }
  // 随包技能与 harness 同源：缺了它扩展会宣传一个不存在的技能
  if (!existsSync(`${root}/pi-harness/dist/skills/todos/SKILL.md`)) throw new Error("pi-harness/dist/skills missing; copy-skills did not run");
  r.emit({ t: "detail", text: `sidecar ready: pi-harness/dist/{zu,skills,wasm}, piano-harness/dist/{piano-harness,natives/${nativesVersions.join(",")},wasm}` });

  // ---- [3/6] Stage（Qt + bun + 版本事实 → 沙箱可读的 staging）------------
  r.emit({ t: "phase", index: 3, total: PHASES, title: "Stage" });
  rmSync(cfg.buildDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  mkdirSync(cfg.logDir, { recursive: true });
  mkdirSync(cfg.outDir, { recursive: true });
  await runner.runFn(
    `stage Qt prefix → staging/qt6 (${dirSizeHuman(qtPrefix)})`,
    "stage_qt",
    (out) => {
      cpQt(qtPrefix, `${stageDir}/qt6`, out);
      assertUsableQt(`${stageDir}/qt6`);
      return stageKrb5Closure(stageDir);
    },
  );
  // bun 二进制只服务沙箱内构建（cmake configure 的 manifest 聚合与 vite 构建），
  // manifest 把它装进沙箱 /app/bin（cleanup 出包前移除），不进 /app 产物
  const bunBin = (await $`which bun`.text()).trim();
  await $`cp ${bunBin} ${stageDir}/bun && chmod +x ${stageDir}/bun`.quiet();
  // 版本事实源注入（tag 模式 = tag 本身）：manifest 的 cmake 步按此取值
  writeFileSync(`${stageDir}/VERSION`, src.version);
  // 正式包固定可信更新公钥（bundle 前置 guard 已拒绝夹具公钥）
  writeFileSync(`${stageDir}/UPDATE_PUBLIC_KEY`, `${updatePublicKey}\n`);
  // ---- 沙箱无网络：FetchContent 依赖离线供给 ------------------------------
  // flatpak-builder 构建沙箱按设计无网络（flathub 纪律，无放行旗标），FetchContent
  // 依赖改由 staging 离线供给：依赖名直接从 CMakeLists 的 FetchContent_Declare
  // 解析（单一 pin 源，加依赖不落双处）。FC 承载面 = 根 CMakeLists
  //（全仓仅这两处；将来别的子目录再引 FC 时沙箱会以同款 missing-source-dir 快速
  // 失败暴露，扩这个清单即可）。-src 树优先复用宿主构建树 build/_deps（configure
  // 期已下载且过 URL_HASH/git tag 校验），缺了才在宿主跑一次 deps-fetch configure
  // 补齐。沙箱 cmake 经 FETCHCONTENT_SOURCE_DIR_<NAME> 指入（跳过下载，信任
  // staging 副本——副本本身来自已校验的下载）。路径禁含空格（与 mac 前端 argv
  // 契约同源）。
  const fcManifests = ["CMakeLists.txt"];
  const fcNames = [
    ...new Set(
      fcManifests.flatMap((rel) =>
        [...readFileSync(`${root}/${rel}`, "utf8").matchAll(/^\s*FetchContent_Declare\((\w+)/gm)].map((m) => m[1]!),
      ),
    ),
  ];
  if (fcNames.length === 0) throw new Error("no FetchContent_Declare found in CMakeLists; offline deps staging cannot proceed");
  await stageDeps(runner, root, stageDir, fcNames, qtPrefix, (line) => r.emit({ t: "detail", text: line }));
  // 沙箱内路径（不是宿主 stageDir）：flatpak-builder 把模块构建目录固定挂载在
  // /run/build/<module>，steer 模块的 staging dir source 即 /run/build/steer/staging
  const fcArgs = fcNames
    .map((n) => `-DFETCHCONTENT_SOURCE_DIR_${n.toUpperCase()}=/run/build/steer/staging/deps/${n}-src`)
    .join(" ");
  // 沙箱无 vcpkg：强制 zstd 走 FetchContent 离线 pin（不依赖 KDE Sdk 的 zstd 版本，
  // 也保证宿主 deps-fetch 与沙箱构建命中同一条 CMake 分支）。
  writeFileSync(
    `${stageDir}/cmake-extra-args`,
    `${cfg.cmakeExtraArgs} -DSTEER_ZSTD_FORCE_FETCHCONTENT=ON ${fcArgs}`.trim(),
  );
  r.emit({ t: "detail", text: `staged: qt6 (${dirSizeHuman(`${stageDir}/qt6`)}), bun, deps (${fcNames.length} fetchcontent), VERSION=${src.version}` });

  // ---- [4/6] Build（flatpak-builder 沙箱内组装 /app）---------------------
  r.emit({ t: "phase", index: 4, total: PHASES, title: "Build" });
  const verbose = cfg.verbose ? ["--verbose"] : [];
  await runner.run(
    "flatpak-builder: assemble /app in sandbox (Qt deploy, cmake build, sidecar)",
    [...cfg.builderArgv, ...verbose, "--force-clean", "--repo", cfg.repo, cfg.tree, manifest],
    { cwd: root },
  );
  if (!existsSync(`${appDir}/bin/Steer`)) {
    throw new Error("flatpak build finished but /app/bin/Steer is missing from the build tree");
  }

  // ---- [5/6] Audit（自包含 + 随附义务核验，出包门禁）---------------------
  r.emit({ t: "phase", index: 5, total: PHASES, title: "Audit" });
  // 许可随包（OFL/Apache-2.0/MIT 随附义务，cmake install 段落位）：缺一即失败。
  // 与 mac 前端的 shim 兜底不同，这里对工作区/tag 两模式统一执行（tag 树若尚未
  // 含某组件的 install 规则，审计会如实报缺——不静默放过）。
  const missingLicenses = LICENSE_FILES.filter((rel) => !existsSync(`${appDir}/${rel}`));
  if (missingLicenses.length > 0) {
    throw new Error(`license files missing from /app: ${missingLicenses.join(", ")}`);
  }
  r.emit({ t: "detail", text: "licenses bundled: OFL ×4, quickmirror (Apache-2.0 + NOTICE), ghostty-vt (MIT)" });
  // sidecar 与桌面集成核验
  for (const rel of [
    "Helpers/zu", `Helpers/${WASMS[0]}`, "Helpers/skills/todos/SKILL.md",
    "Helpers/piano-harness", ...PIANO_WASMS.map((w) => `Helpers/${w}`),
    ...nativesAddons.map((addon) => `Helpers/natives/${addon.slice(nativesDir.length + 1)}`),
    "share/applications/app.steer.desktop",
    "share/icons/hicolor/128x128/apps/app.steer.desktop.png",
    "share/icons/hicolor/256x256/apps/app.steer.desktop.png",
    "libexec/QtWebEngineProcess", "bin/qt.conf",
  ]) {
    if (!existsSync(`${appDir}/${rel}`)) throw new Error(`/app is incomplete: ${rel} missing`);
  }
  r.emit({ t: "detail", text: "deployed: sidecar (Helpers/zu + skills + wasm; piano-harness + wasm + natives), desktop file, hicolor icons, WebEngine helper" });
  // ELF 自包含审计：Steer 的 Qt 依赖必须全部落在随包 /app/lib，RUNPATH 无构建机泄漏
  const readelf = await runner.runFn(
    "elf audit: Qt deps resolvable in /app/lib, no build-machine runpaths",
    "elf_audit",
    async (out) => {
      const dyn = await $`readelf -d ${appDir}/bin/Steer`.text();
      const { needed, runpaths } = parseElfDynamic(dyn);
      for (const soname of needed) out(`NEEDED ${soname}`);
      const audit = auditElf(needed, runpaths, `${appDir}/lib`, existsSync);
      if (audit.missing.length > 0) {
        throw new Error(
          "elf audit failed: Qt dependencies not present in /app/lib:\n" +
          audit.missing.join("\n"),
        );
      }
      if (audit.leakedRunpaths.length > 0) {
        throw new Error(
          "elf audit failed: absolute RUNPATH entries leaked from the build machine:\n" +
          audit.leakedRunpaths.join("\n"),
        );
      }
      out("audit passed: all Qt dependencies resolvable within /app/lib");
    },
  );
  void readelf;

  // ---- [6/6] Package（单文件 bundle + 安装/启动）-------------------------
  r.emit({ t: "phase", index: 6, total: PHASES, title: "Package" });
  rmSync(cfg.bundle, { force: true });
  await runner.run(
    `flatpak build-bundle: ${cfg.bundle}`,
    ["flatpak", "build-bundle", cfg.repo, cfg.bundle, APP_ID],
  );
  // 自更新用户级安装树：在 flatpak bundle 构建完成后复用沙箱 /app 产物打
  // tar.zst（不改变 Flatpak bundle 自身；自动更新渠道走该 tar + SteerUpdater，
  // Flatpak 保留为沙箱手动渠道，见 docs/local-release-update.md）。qt.conf 改
  // 相对 Prefix=..，使解包到 ~/.local/opt/Steer/<tag> 后 Qt 路径可重定位。
  const updateTar = `${cfg.outDir}/Steer-${src.version}-linux-x86_64.tar.zst`;
  rmSync(updateTar, { force: true });
  rmSync(`${updateTar}.tree`, { force: true });
  mkdirSync(`${appDir}/bin`, { recursive: true });
  writeFileSync(`${appDir}/bin/qt.conf`, "[Paths]\nPrefix=..\n");
  writeFileSync(`${appDir}/VERSION`, `${src.version}\n`);
  await runner.runFn(
    `tar.zst: deterministic multi-frame user-level update tree → ${updateTar}`,
    "pack_tar_zst",
    (out) => {
      const result = pack.buildTarZstPack({ rootDir: appDir, outPath: updateTar });
      out(`multi-frame tar.zst: ${result.packagePath} (${result.entries.length} tree entries)`);
      out(`tree manifest: ${result.treePath}`);
    },
  );
  r.emit({ t: "detail", text: `update tree ready: ${updateTar} (+ ${updateTar}.tree)` });
  let result = cfg.bundle;
  if (cfg.install || cfg.open) {
    // -o 无 -i 时也必须先装（flatpak 应用只能从安装库启动）：静默补装
    await runner.run(
      `install → user flatpak installation (${APP_ID})`,
      ["flatpak", "install", "--user", "--noninteractive", "--reinstall", cfg.bundle],
    );
    result = APP_ID;
  }
  if (cfg.open) {
    // 启动即脱手：flatpak run 常驻到应用退出，这里 spawn 后不 await
    const proc = Bun.spawn(["flatpak", "run", APP_ID], { stdout: "ignore", stderr: "ignore" });
    proc.unref();
    r.emit({ t: "detail", text: `launched ${APP_ID} (pid ${proc.pid})` });
  }
  return { result, bundle: cfg.bundle };
}

/** FetchContent 依赖离线备料：优先复用宿主构建树 _deps，缺则 deps-fetch configure 补齐。
 * 产出 staging/deps/<name>-src（fetchNames 逐一齐备才算成，靠 marker 断言不留半套）。 */
async function stageDeps(
  runner: Runner,
  root: string,
  stageDir: string,
  fetchNames: string[],
  qtPrefix: string,
  detail: (line: string) => void,
): Promise<void> {
  const depsDir = `${stageDir}/deps`;
  const hostDeps = `${root}/build/_deps`;
  const allStaged = () => fetchNames.every((n) => existsSync(`${depsDir}/${n}-src`));
  if (!allStaged()) {
    // 复用源：宿主构建树（同一 pin、已过 URL_HASH 校验、零下载）
    const copyFrom = fetchNames.every((n) => existsSync(`${hostDeps}/${n}-src`)) ? hostDeps : null;
    if (copyFrom !== null) {
      detail(`fetchcontent deps: reusing host build tree (${hostDeps})`);
    } else {
      // 宿主一次 configure 按 CMakeLists 单一 pin 源下载校验（FETCHCONTENT_QUIET
      // 关掉安静模式与主构建同观感）；产物 _deps/<name>-src 拷出
      const fetchBuild = `${root}/build-bundle-flatpak/deps-fetch`;
      await runner.run(
        "cmake configure (deps-fetch): populate FetchContent deps on host",
        ["cmake", "-S", root, "-B", fetchBuild, "-G", "Ninja",
         "-DCMAKE_BUILD_TYPE=Release", `-DCMAKE_PREFIX_PATH=${qtPrefix}`,
         "-DSTEER_ZSTD_FORCE_FETCHCONTENT=ON"],
        { cwd: root },
      );
      detail(`fetchcontent deps: populated via ${fetchBuild}/_deps`);
    }
    mkdirSync(depsDir, { recursive: true });
    for (const n of fetchNames) {
      const src = `${copyFrom ?? `${root}/build-bundle-flatpak/deps-fetch/_deps`}/${n}-src`;
      if (!existsSync(src)) {
        throw new Error(`fetchcontent dep source tree missing after populate: ${src}`);
      }
      const dest = `${depsDir}/${n}-src`;
      if (!existsSync(dest)) {
        const proc = Bun.spawnSync({ cmd: ["cp", "-a", src, dest], stdout: "pipe", stderr: "pipe" });
        if (proc.exitCode !== 0) {
          throw new Error(`cp -a ${src} ${dest} failed (exit ${proc.exitCode})`);
        }
      }
    }
  }
  // 终检：不留半套（deps 目录从 stage 起点是全新的，半套只会来自拷贝中断）
  const missing = fetchNames.filter((n) => !existsSync(`${depsDir}/${n}-src`));
  if (missing.length > 0) throw new Error(`staged deps incomplete: missing ${missing.join(", ")}`);
  detail(`fetchcontent deps staged: ${fetchNames.length} trees → staging/deps/`);
}

/** Qt6Network（aqt 的 RHEL 构建二进制）直链 gssapi/krb5 家族，而 KDE Sdk 按
 * flathub 纪律不带 kerberos；krb5 又依赖 libcrypto.so.4（F45 = OpenSSL 4，
 * Sdk 是 3.x，soname 不同代）——构建期工具（qmlimportscanner 等 host tools）
 * 与运行期（随包 libQt6Network + TLS 后端 dlopen libssl.so.4）都缺不得。从
 * 宿主 /usr/lib64 拷闭包进 staging/qt6/lib：qt 模块随 *.so* 一并布进
 * /app/lib，两边一次解决。全部库 GLIBC 符号上限实测 ≤2.38，低于 runtime
 * （2.42），载入安全；宿主 glibc/OpenSSL 再升级时重验（docs/linux-dev-env.md
 * 的 glibc 断层节）。 */
const HOST_LIB_SHIMS = [
  "libgssapi_krb5.so.2", "libkrb5.so.3", "libk5crypto.so.3",
  "libkrb5support.so.0", "libcom_err.so.2", "libkeyutils.so.1",
  "libcrypto.so.4", "libssl.so.4",
];

async function stageKrb5Closure(stageDir: string): Promise<void> {
  for (const lib of HOST_LIB_SHIMS) {
    const src = `/usr/lib64/${lib}`;
    if (!existsSync(src)) {
      throw new Error(`host is missing ${src} (krb5-libs?); the staged Qt build/runtime tools need it`);
    }
    const dest = `${stageDir}/qt6/lib/${lib}`;
    if (!existsSync(dest)) {
      // -L 解引用：/usr/lib64/<soname> 是符号链接，原样拷会带出悬空链接
      const proc = Bun.spawnSync({ cmd: ["cp", "-aL", src, dest], stdout: "pipe", stderr: "pipe" });
      if (proc.exitCode !== 0) {
        throw new Error(`cp -aL ${src} ${dest} failed (exit ${proc.exitCode})`);
      }
    }
  }
}

/** cp -a 全量拷贝（ditto 的 Linux 对应物），via cp 以保留符号链接。 */
function cpQt(srcDir: string, destDir: string, out: (line: string) => void): void {
  // Bun.$ 模板里插绝对路径变量，argv 语义无 shell 注入面（路径来自 cfg/探测）
  const proc = Bun.spawnSync({
    cmd: ["cp", "-a", srcDir, destDir],
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    out(new TextDecoder().decode(proc.stderr).trim());
    throw new Error(`cp -a ${srcDir} ${destDir} failed (exit ${proc.exitCode})`);
  }
  out(`copied ${srcDir} → ${destDir}`);
}
