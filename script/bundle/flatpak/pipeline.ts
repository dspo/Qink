// flatpak 打包管线：与 mac 前端（../pipeline.ts）同构的 6 阶段编排，宿主侧
// 步骤（依赖/sidecar）一比一复用 mac 纪律，沙箱侧差异集中在 manifest：
//   宿主：bun install / pi-harness sidecar 构建 / Qt+bun 装进 staging
//   沙箱：flatpak-builder 按 app.steer.desktop.yml 组装 /app（Qt 布署 + cmake 构建）
// 语义检查失败 throw Error（index 负责发 error 事件并退出）；步骤失败由 Runner 抛 StepError。
// 主动日志一律英文，且专业、严肃、准确：标签如实反映实际构建器，不臆断、不口语化。
import { $ } from "bun";
import {
  existsSync, lstatSync, rmSync, mkdirSync, writeFileSync, readdirSync, statSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import type { Config, } from "./cli";
import { APP_ID } from "./cli";
import type { Renderer } from "../events";
import type { Runner } from "../run";
import type { BuildSource } from "../source";
import { auditElf, parseElfDynamic } from "./elf";
import { WASMS } from "../macho";

export interface Ctx {
  cfg: Config;
  r: Renderer;
  runner: Runner;
  /** 构建源（工作区或临时 tag worktree）与推导版本；产物/日志仍落 cfg 路径。 */
  src: BuildSource;
}

const PHASES = 6;

/** 随包许可清单（OFL-1.1 / HPND / MIT 随附义务）：路径相对沙箱 /app。
 * 与根 CMakeLists 的 Unix install 段一一对应；缺一即拒包。 */
const LICENSE_FILES = [
  "share/doc/steer/licenses/JetBrainsMono-OFL.txt",
  "share/doc/steer/licenses/Geist-OFL.txt",
  "share/doc/steer/licenses/OFL.txt",
  "share/doc/steer/licenses/License.txt",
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
      `6.12.0 linux_gcc_64 -m qtwebengine qt5compat qtshadertools qtwebchannel qtpositioning qttasktree) ` +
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
    `${root}/node_modules`, `${root}/pi-harness/node_modules`,
    `${root}/contracts/node_modules`, `${root}/src/thinking/node_modules`,
  ]) {
    if (existsSync(m) && lstatSync(m).isSymbolicLink()) {
      r.emit({ t: "detail", text: `${m} is a symlink; removing so dependencies install into this checkout` });
      rmSync(m);
    }
  }

  // ---- [2/6] 依赖（宿主侧：下载 + sidecar 就位）--------------------------
  r.emit({ t: "phase", index: 2, total: PHASES, title: "Dependencies" });
  // frozen-lockfile：依赖严格按 bun.lock 钉死，不同步宁可失败也不漂移
  await runner.run("bun install: workspace (frozen-lockfile)", ["bun", "install", "--frozen-lockfile"], { cwd: root });
  // thinkingjs 是独立 bun 工程（非根 workspace），自带 esbuild + bun.lock，根 install 不覆盖
  await runner.run("bun install: thinkingjs (frozen-lockfile)", ["bun", "install", "--frozen-lockfile"], { cwd: `${root}/src/thinking` });
  // pi-harness sidecar（bun compile）在宿主构建：产物随源树 dir source 进沙箱、进 /app/Helpers。
  // dist 全清重建：copy-wasm 缺 wasm 只警告，残留旧文件会顶包。
  rmSync(`${root}/pi-harness/dist`, { recursive: true, force: true });
  await runner.run("bun build: pi-harness sidecar (compile, wasm, skills)", ["bun", "run", "build"], { cwd: `${root}/pi-harness` });
  const harnessBin = `${root}/pi-harness/dist/zu`;
  if (!existsSync(harnessBin)) throw new Error("pi-harness/dist/zu missing or not executable");
  // photon wasm 与 harness 本体一样是 app 的一部分：缺了拒绝出包
  for (const w of WASMS) {
    if (!existsSync(`${root}/pi-harness/dist/${w}`)) throw new Error(`pi-harness/dist/${w} missing; copy-wasm could not locate it (verify bun install completed)`);
  }
  // 随包技能与 harness 同源：缺了它扩展会宣传一个不存在的技能
  if (!existsSync(`${root}/pi-harness/dist/skills/todos/SKILL.md`)) throw new Error("pi-harness/dist/skills missing; copy-skills did not run");
  r.emit({ t: "detail", text: "sidecar ready: pi-harness/dist/{zu,skills,wasm}" });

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
    },
  );
  // bun 二进制只服务沙箱内构建（cmake configure 的 manifest 聚合与 vite 构建），
  // manifest 把它装进沙箱 /usr/local/bin，不进 /app 产物
  const bunBin = (await $`which bun`.text()).trim();
  await $`cp ${bunBin} ${stageDir}/bun && chmod +x ${stageDir}/bun`.quiet();
  // 版本事实源注入（tag 模式 = tag 本身）：manifest 的 cmake 步按此取值
  writeFileSync(`${stageDir}/VERSION`, src.version);
  writeFileSync(`${stageDir}/cmake-extra-args`, cfg.cmakeExtraArgs);
  r.emit({ t: "detail", text: `staged: qt6 (${dirSizeHuman(`${stageDir}/qt6`)}), bun, VERSION=${src.version}` });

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
  // 许可随包（OFL/HPND/MIT 随附义务，cmake install 段落位）：缺一即失败。
  // 与 mac 前端的 shim 兜底不同，这里对工作区/tag 两模式统一执行（tag 树若尚未
  // 含某组件的 install 规则，审计会如实报缺——不静默放过）。
  const missingLicenses = LICENSE_FILES.filter((rel) => !existsSync(`${appDir}/${rel}`));
  if (missingLicenses.length > 0) {
    throw new Error(`license files missing from /app: ${missingLicenses.join(", ")}`);
  }
  r.emit({ t: "detail", text: "licenses bundled: OFL ×3, scintilla (HPND), ghostty-vt (MIT)" });
  // sidecar 与桌面集成核验
  for (const rel of [
    "Helpers/zu", `Helpers/${WASMS[0]}`, "Helpers/skills/todos/SKILL.md",
    "share/applications/app.steer.desktop",
    "share/icons/hicolor/128x128/apps/app.steer.desktop.png",
    "share/icons/hicolor/256x256/apps/app.steer.desktop.png",
    "libexec/QtWebEngineProcess", "bin/qt.conf",
  ]) {
    if (!existsSync(`${appDir}/${rel}`)) throw new Error(`/app is incomplete: ${rel} missing`);
  }
  r.emit({ t: "detail", text: "deployed: sidecar (Helpers/zu + skills + wasm), desktop file, hicolor icons, WebEngine helper" });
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
    ["flatpak", "build-bundle", "--compression=zstd", cfg.repo, cfg.bundle, APP_ID],
  );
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
