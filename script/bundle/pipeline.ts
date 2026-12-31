// 打包管线：6 阶段，一比一移植 sh 版的全部步骤与保证（Chinese 注释沿用）。
// 语义检查失败 throw Error（index 负责发 error 事件并退出）；步骤失败由 Runner 抛 StepError。
// 主动日志一律英文，且专业、严肃、准确：标签如实反映实际构建器，不臆断、不口语化。
import {
  existsSync, lstatSync, rmSync, mkdirSync, readFileSync, copyFileSync,
} from "node:fs";
import { basename, dirname } from "node:path";
import { $ } from "bun";
import type { Config } from "./cli";
import { StepError, type Renderer } from "./events";
import type { Runner } from "./run";
import { git, type BuildSource } from "./source";
import { parseFetchDep } from "./progress";
import { loadManifestText } from "../check-surface-dispatch";
import * as macho from "./macho";
import * as controls from "./controls-prune";
import * as pack from "../release-local/pack";
import { reclaimPlan, reclaimLine, freeBytes, formatBytes } from "./reclaim";
import { requireUpdatePublicKey } from "./update-key";

export interface Ctx {
  cfg: Config;
  r: Renderer;
  runner: Runner;
  /** 构建源（工作区或临时 tag worktree）与推导版本；产物/日志仍落 cfg 路径。 */
  src: BuildSource;
}

const PHASES = 6;

// ---- vcpkg checkout 解析（安放约定见 docs/dependency-management.md）------
// checkout 放主仓根平级 `<主仓名>.vcpkg`（与 `<主仓名>.worktrees/` 同款拓扑
// 惯例）：任意 worktree / tag 临时树解析到同一份，git clean 与 worktree 回收
// 都够不着，clone 挪家跟着挪。解析顺序：VCPKG_ROOT 环境变量（CI / 自定义安
// 装；设了但无效 = 硬报错，不静默回落）→ 主仓根平级（setup-vcpkg.sh 规范
// 安装位）。锚定用 git-common-dir：worktree 的 common dir 指回主仓。
function mainRootOf(root: string): string | null {
  const common = git(root, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  return common.ok && common.out ? dirname(common.out) : null;
}

/** checkout 有效性谓词：工具链文件（clone 自带）+ vcpkg 可执行（bootstrap 产物，排除裸 clone）。 */
function validCheckout(dir: string): boolean {
  return existsSync(`${dir}/scripts/buildsystems/vcpkg.cmake`) && existsSync(`${dir}/vcpkg`);
}

/** vcpkg checkout 解析：env（无效即报错，不回落）→ 主仓根平级 `<主仓名>.vcpkg`。 */
function resolveVcpkgRoot(root: string, r: Renderer): string {
  const env = process.env.VCPKG_ROOT;
  if (env) {
    if (!validCheckout(env)) {
      throw new Error(
        `VCPKG_ROOT=${env} is not a bootstrapped vcpkg checkout `
        + "(missing scripts/buildsystems/vcpkg.cmake or the vcpkg binary)",
      );
    }
    return env;
  }
  const mainRoot = mainRootOf(root);
  if (!mainRoot) {
    throw new Error("cannot locate the main repository: git rev-parse --git-common-dir failed");
  }
  const sibling = `${dirname(mainRoot)}/${basename(mainRoot)}.vcpkg`;
  if (!existsSync(sibling)) {
    throw new Error(
      "no vcpkg checkout found (this tree has vcpkg.json; expected env VCPKG_ROOT or "
      + `${sibling}): run \`sh script/setup-vcpkg.sh\``,
    );
  }
  if (!validCheckout(sibling)) {
    throw new Error(`${sibling} is not bootstrapped: run \`sh script/setup-vcpkg.sh\``);
  }
  // baseline 对齐校验（只对规范位做；env 指向的用户自管 checkout 由 vcpkg
  // 自己的报错说话）：HEAD 漂离 vcpkg.json 钉的 baseline 时，清单 install 会
  // 在深处报密码式错误，这里提前指路。baseline 解析失败则跳过（不因软校验阻断）。
  let baseline = "";
  try {
    baseline = JSON.parse(readFileSync(`${root}/vcpkg.json`, "utf8"))["builtin-baseline"] ?? "";
  } catch { /* manifest 解析失败交由 vcpkg configure 阶段报错 */ }
  const head = git(sibling, ["rev-parse", "HEAD"]);
  if (baseline && head.ok && head.out !== baseline) {
    throw new Error(
      `${sibling} is not at the pinned baseline (${baseline}): run \`sh script/setup-vcpkg.sh\` to realign`,
    );
  }
  r.emit({ t: "detail", text: `VCPKG_ROOT not set; using ${sibling}` });
  return sibling;
}

/**
 * QuickIdea 外部 sidecar 的分发目录（`third_party/openidea-server/<os>-<arch>/`；平台命名
 * 由脚本单源给出——`--print-dist-dir` 只打印路径，不构建、不联网）。构建源没有该脚本
 * （早于 QuickIdea 的旧 tag）→ null：组件不在场，不构建也不进包。
 */
async function quickIdeaSidecarDist(root: string): Promise<string | null> {
  const script = `${root}/script/quickidea/build-sidecar.sh`;
  if (!existsSync(script)) return null;
  const proc = await $`sh ${script} --print-dist-dir`.nothrow().quiet();
  if (proc.exitCode !== 0) {
    throw new Error(
      `${script} --print-dist-dir failed (exit ${proc.exitCode}): this source tree's sidecar script `
      + "predates bundling support (license staging); package it with the pipeline shipped in that tree",
    );
  }
  const dist = proc.stdout.toString().trim();
  if (!dist.startsWith("/")) throw new Error(`${script} --print-dist-dir did not print an absolute path: '${dist}'`);
  return dist;
}

export async function pipeline(ctx: Ctx): Promise<{ result: string; dmg: string }> {
  const { cfg, r, runner, src } = ctx;
  // 正式打包必须显式提供非 dev 夹具更新公钥；缺失/仍是夹具公钥在构建前 fail-fast。
  const updatePublicKey = requireUpdatePublicKey(src.root);
  // 源码侧操作（依赖安装/构建/sidecar）一律锚定构建源；tag 模式下是临时
  // worktree，产物（cfg.app/dmg）与日志（cfg.logDir）仍在调用方工作区。
  const root = src.root;
  // sidecars（bundle 内独立可执行文件的绝对路径）在 Deploy 阶段放置后填入；之前的步骤
  //（WebEngine helper 修复）不看它
  const paths: macho.MachoPaths = { app: cfg.app, macos: cfg.macos, helpers: cfg.helpers, sidecars: [] };

  // ---- [1/6] 预检 --------------------------------------------------------
  r.emit({ t: "phase", index: 1, total: PHASES, title: "Preflight" });
  for (const tool of ["cmake", "ninja", "bun", "codesign", "hdiutil", "ditto"]) {
    const found = await $`which ${tool}`.text().catch(() => "");
    if (!found.trim()) throw new Error(`required tool not found: ${tool}`);
  }
  r.emit({ t: "detail", text: "required tools present: cmake ninja bun codesign hdiutil ditto" });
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

  // 工具链取料（四层取料，docs/dependency-management.md）：本工程 configure
  // 需要 vcpkg 工具链（第 2 层清单包）与 Qt 前缀（第 1 层官方二进制）。
  // 打包不走 CMakePresets（binaryDir 固定 build/、且 --git-tag 模式要在旧 tag
  // 树里构建，旧树没有本文件），故按环境变量显式传参：
  //   VCPKG_ROOT   可选：显式指定 vcpkg checkout（CI / 自定义安装）；缺省
  //                自动解析主仓根平级 <主仓名>.vcpkg（setup-vcpkg.sh 规范安装位）
  //   QT_ROOT_DIR  可选：Qt 官方二进制根（不设则回落到 CMake 默认搜索，
  //                与 Homebrew /opt/homebrew 的旧行为一致）
  // 旧 tag 树没有 vcpkg.json，不受此项约束（其依赖由树内 FetchContent 自给）。
  const treeArgs: string[] = [];
  // 解析结果留给打包前的磁盘回收（buildtrees）；旧 tag 树没有 vcpkg.json 则不解析
  const vcpkgRoot = existsSync(`${root}/vcpkg.json`) ? resolveVcpkgRoot(root, r) : null;
  if (vcpkgRoot) {
    treeArgs.push(`-DCMAKE_TOOLCHAIN_FILE=${vcpkgRoot}/scripts/buildsystems/vcpkg.cmake`);
  }
  const qtRootDir = process.env.QT_ROOT_DIR;
  if (qtRootDir) treeArgs.push(`-DCMAKE_PREFIX_PATH=${qtRootDir}`);

  // ---- [2/6] 依赖（下载 + 就位）-----------------------------------------
  // 先下载依赖再编译：bun install 装 JS 依赖；configure 内 FetchContent 拉 C++ 依赖，
  // 清单包（openssl / cmark-gfm）由 vcpkg 工具链按 vcpkg.json 安装。
  r.emit({ t: "phase", index: 2, total: PHASES, title: "Dependencies" });
  // 构建树全清：旧 CMakeCache 可能指向别的 Qt，旧目标文件也不留
  rmSync(cfg.buildDir, { recursive: true, force: true });
  mkdirSync(cfg.logDir, { recursive: true });
  // frozen-lockfile：依赖严格按 bun.lock 钉死，不同步宁可失败也不漂移
  await runner.run("bun install: workspace (frozen-lockfile)", ["bun", "install", "--frozen-lockfile"], { cwd: root });
  const conf = await runner.run(
    "cmake configure: Release/Ninja, vcpkg manifest + fetched C++ dependencies",
    [
      // -S 显式锚定构建源（tag 模式 = 临时 worktree），不依赖进程 cwd
      "cmake", "-S", root, "-B", cfg.buildDir, "-G", "Ninja", "-DCMAKE_BUILD_TYPE=Release",
      ...treeArgs,
      // 版本单一事实源注入（version.ts 推导）：About/plist/TERM_PROGRAM_VERSION
      // 同源；旧 tag 树不认该变量时由 source.ts 的 project() VERSION 重写兼容
      `-DSTEER_VERSION_OVERRIDE=${src.version}`,
      // 打包构建标记：UpdateController 据此开启自动检查（直接 CMake dev 保持 OFF）
      "-DSTEER_PACKAGED_BUILD=ON",
      // 正式包固定可信更新公钥（bundle 前置 guard 已拒绝夹具公钥）
      `-DSTEER_UPDATE_PUBLIC_KEY_B64=${updatePublicKey}`,
      // 离线/拦截网络绕障：FETCHCONTENT_SOURCE_DIR_<NAME> 只读复用既有源码树
      //（同 pin 上游），经 STEER_CMAKE_EXTRA_ARGS 注入（空白分隔，含制表符；
      // 评审修复：原 split(" ") 不吃多空白形态）。不支持引号包裹的含空格
      // 路径——CMake 缓存变量走 argv 数组无 shell，路径禁含空格见 README。
      ...(process.env.STEER_CMAKE_EXTRA_ARGS?.trim().split(/\s+/).filter(Boolean) ?? []),
    ],
  );
  // 把 configure 日志里的 FetchContent 下载步提炼成依赖名子行（深层依赖噪音不刷屏）
  const deps = [
    ...new Set(
      (await Bun.file(conf.log).text())
        .split("\n")
        .map(parseFetchDep)
        .filter((x): x is string => !!x),
    ),
  ];
  if (deps.length > 0) r.emit({ t: "detail", text: `fetched dependencies: ${deps.join(" ")}` });

  // macdeployqt 必须与 cmake 实际用的 Qt 同源：从 CMakeCache 的 Qt6_DIR 推前缀，不信 PATH
  const cache = readFileSync(`${cfg.buildDir}/CMakeCache.txt`, "utf8");
  const qtMatch = /^Qt6_DIR:PATH=(.*)$/m.exec(cache);
  if (!qtMatch) throw new Error("Qt6_DIR absent from CMakeCache; cannot locate the Qt used for the build");
  const qtPrefix = qtMatch[1]!.replace(/\/lib\/cmake\/Qt6$/, "");
  const macdeployqt = process.env.MACDEPLOYQT || `${qtPrefix}/bin/macdeployqt`;
  if (!existsSync(macdeployqt)) throw new Error(`macdeployqt not found (${macdeployqt}; override with the MACDEPLOYQT environment variable)`);
  r.emit({ t: "detail", text: `Qt: ${qtPrefix}` });

  // ---- [3/6] 构建（同工具链分步）----------------------------------------
  // 随包 sidecar（bun compile）→ pi-app/codespace（vite）→ 原生（ninja）
  r.emit({ t: "phase", index: 3, total: PHASES, title: "Build" });
  // 随包 sidecar 的构建：pi-harness 与 piano-harness 两个（各 bun compile，build 脚本
  // 自带旁件/wasm 步）。产物位置以 manifest 声明为准（下面按声明预检、Deploy 按
  // 声明拷贝），这里不写死「只有这两个」的语义。dist 全清重建：copy-wasm 缺 wasm
  // 只警告，残留旧文件会顶包
  rmSync(`${root}/pi-harness/dist`, { recursive: true, force: true });
  await runner.run("bun build: pi-harness sidecar (compile, wasm, skills)", ["bun", "run", "build"], { cwd: `${root}/pi-harness` });
  rmSync(`${root}/piano-harness/dist`, { recursive: true, force: true });
  await runner.run("bun build: piano-harness sidecar (compile, wasm)", ["bun", "run", "build"], { cwd: `${root}/piano-harness` });
  // 按声明预检随包 sidecar（devOnly 的不进包）：二进制可执行、旁件 files/dirs 在场——缺了拒绝
  // 出包并点名应用与项。manifest 事实源走 gen 脚本临时生成（loadManifestText，与
  // check-surface-dispatch 同源：不读 configure 产物），同一份文本 Deploy 阶段复用
  const manifestText = loadManifestText(root);
  const sidecarDecls = macho.bundledSidecars(manifestText);
  macho.verifySidecarArtifacts(root, sidecarDecls);
  r.emit({
    t: "detail",
    text: sidecarDecls.length > 0
      ? `bundled sidecars declared: ${sidecarDecls.map((d) => `${d.appId} (${d.distDir}/${d.binary})`).join(", ")}`
      : "no bundled sidecar declared (all sidecar runtimes are devOnly or none exist)",
  });
  // QuickIdea 外部 sidecar（openidea-server）：同属「随包 sidecar 出包前必须就位」，但它是
  // third_party 的外部依赖而非 bun 产物——由其入口脚本按固定版本预构建制品与 CHECKSUMS
  // 校验本机缓存（缺失/版本过期/校验失败才下载）并保证分发目录完整（二进制 + licenses/）。
  // 下载/校验/缺许可文本都由脚本报错，同样拒绝出包。构建源早于 QuickIdea 的旧 tag 没有该
  // 脚本：按「组件不在场」跳过（与 Deploy 阶段的许可裁决同理），随之不进包。
  const quickideaDist = await quickIdeaSidecarDist(root);
  if (quickideaDist) {
    await runner.run(
      "sh: QuickIdea external sidecar (openidea-server; fixed-version prebuilt, cached by CHECKSUMS)",
      ["sh", `${root}/script/quickidea/build-sidecar.sh`],
      { cwd: root },
    );
  }
  await runner.run("vite build: pi-app", ["cmake", "--build", cfg.buildDir, "--target", "pi-app-build"]);
  await runner.run("vite build: codespace-app", ["cmake", "--build", cfg.buildDir, "--target", "codespace-build"]);
  // 只构建随包应用目标 Steer（连同它依赖的库/资源/前端构建目标）；默认 all 还含
  // 91 个测试/bench/shots 可执行，打包管线不需要，省掉近半原生构建时间。
  await runner.run("ninja: native C++/Qt (Steer, harness, dependencies, resources, linking)", ["cmake", "--build", cfg.buildDir, "--target", "Steer"]);

  // ---- [4/6] 部署 --------------------------------------------------------
  r.emit({ t: "phase", index: 4, total: PHASES, title: "Deploy" });
  mkdirSync(cfg.outDir, { recursive: true });
  rmSync(cfg.app, { recursive: true, force: true });
  await runner.run(`ditto: app → ${cfg.app}`, ["ditto", `${cfg.buildDir}/Steer.app`, cfg.app]);
  // macdeployqt：Homebrew Qt 的可选模块 rpath 警告计数后略去，自包含审计才是真兜底
  const deploy = await runner.run(
    "macdeployqt: frameworks, QML plugins, WebEngine resources",
    [macdeployqt, cfg.app, `-qmldir=${root}/Steer`, "-verbose=1"],
  );
  const noise = (await Bun.file(deploy.log).text())
    .split("\n")
    .filter((l) => l.startsWith("ERROR: Cannot resolve rpath")).length;
  if (noise > 0) r.emit({ t: "detail", text: `${noise} expected rpath warnings (optional Qt modules not imported by this app); pruned and verified by the self-containment audit — no action required` });
  // Qt Quick Controls 瘦身：macdeployqt 随 Controls 根 qmldir 的 optional import 把
  // 全部风格（QML/插件/framework + QtQuick.NativeStyle）带进包；只保留 Basic
  // （src/main.cpp 显式 QQuickStyle Basic）。Basic 必需件由模块内断言 fail-closed。
  await runner.runFn(
    "prune unused Qt Quick Controls styles (keep Basic)",
    "prune_controls_styles",
    (out) => {
      controls.pruneUnusedControlsStyles(controls.macControlsLayout(cfg.app), out);
    },
  );
  // WebEngine helper：符号链接指回主 Frameworks + 绝对引用重写 @rpath
  await runner.runFn(
    "WebEngine helper: symlink Frameworks, rewrite absolute references to @rpath",
    "fix_webengine_helper",
    (out) => macho.fixWebengineHelper(paths, out),
  );
  // sidecar 排在 macdeployqt 之后：其内建签名会把 wasm 当嵌套代码报错；最后统一签名。
  // 按 manifest 声明拷贝（Build 阶段已预检）：二进制与单文件旁件进 Contents/Helpers，
  // 整目录旁件进 Contents/Resources（Helpers 下含点子目录会被 codesign 当嵌套 bundle）。
  // 返回的绝对路径（二进制 + 旁件目录内 *.node）进 paths.sidecars：后续审计枚举与
  // 签名逐个处理
  await runner.runFn(
    "sidecar: install binaries/files into Contents/Helpers, bundle dirs into Contents/Resources",
    "place_sidecar",
    async (out) => {
      paths.sidecars = await macho.placeSidecar(root, cfg.helpers, cfg.resources, manifestText, out);
      // 自动更新 helper 由 CMake POST_BUILD 放进构建 bundle 的 Contents/Helpers，
      // 随 ditto 进产物；登记进 sidecars 让审计枚举并逐个 ad-hoc 签名。
      if (existsSync(`${cfg.helpers}/SteerUpdater`)) {
        paths.sidecars.push(`${cfg.helpers}/SteerUpdater`);
        out("update helper present in Contents/Helpers: SteerUpdater");
      }
    },
  );
  // QuickIdea 外部 sidecar：分发目录整体进 Contents/Resources/quickidea/（运行时唯一认可的
  // 打包放置位）；与 Helpers 的 sidecar 一样登记进 sidecars，交审计枚举与签名逐个处理
  if (quickideaDist) {
    await runner.runFn(
      "QuickIdea sidecar: install into Contents/Resources/quickidea",
      "place_quickidea_sidecar",
      (out) => {
        paths.sidecars.push(macho.placeExternalSidecar(
          { dist: quickideaDist, dest: `${cfg.app}/Contents/Resources/quickidea`, binary: "openidea-server" },
          out,
        ));
      },
    );
  }
  // 许可随包（Apache-2.0/MIT 随附义务）：按构建源实际在场的组件强制——旧 tag 树
  // 可能尚无 Resources/licenses  bundling 段，或组件本身晚于该 tag 引入（如
  // v0.1.1 无 QuickMirror，无 Apache-2.0 义务）。必须在签名前补齐（Resources 进
  // 签名封印）；shim 尾部静态兜底只覆盖工作区模式，tag 模式的契约在这里按源树裁决。
  const licenses: Array<[component: string, text: string, name: string]> = [
    [`${root}/libs/quickmirror`, `${root}/libs/quickmirror/LICENSE`, "quickmirror-LICENSE"],
    [`${root}/libs/quickmirror`, `${root}/libs/quickmirror/NOTICE`, "quickmirror-NOTICE"],
    [`${root}/third_party/ghostty-vt`, `${root}/third_party/ghostty-vt/LICENSE`, "LICENSE"],
  ];
  for (const [component, text, name] of licenses) {
    if (!existsSync(component)) continue; // 组件不在该构建源里：无随附义务
    if (!existsSync(text)) throw new Error(`license text missing from source tree: ${text}`);
    const dest = `${cfg.app}/Contents/Resources/licenses/${name}`;
    if (!existsSync(dest)) {
      mkdirSync(`${cfg.app}/Contents/Resources/licenses`, { recursive: true });
      copyFileSync(text, dest);
      r.emit({ t: "detail", text: `license bundled from source tree: ${name}` });
    }
  }

  // ---- [5/6] 审计与签名 --------------------------------------------------
  r.emit({ t: "phase", index: 5, total: PHASES, title: "Audit & Sign" });
  await runner.runFn(
    "strip absolute rpaths (build-machine Homebrew paths)",
    "strip_abs_rpaths",
    (out) => macho.stripAbsRpaths(paths, out),
  );
  const exeRpaths = await macho.rpathsOf(`${cfg.macos}/Steer`);
  const audit1 = await macho.auditBundle(paths, exeRpaths);
  if (audit1.fail.length > 0) {
    throw new Error(
      "bundle self-containment audit failed: non-plugin dependencies unresolvable:\n" +
        audit1.fail.map(([f, ref]) => `${f.replace(`${cfg.app}/`, "")} ${ref}`).join("\n"),
    );
  }
  const prunedNames = macho.prunePlugins(audit1.prune, (l) =>
    r.emit({ t: "detail", text: l.replace(`${cfg.app}/`, "") }),
  );
  await macho.cleanupDeadModules(cfg.app, prunedNames, (l) => r.emit({ t: "detail", text: l }));
  // 复审：剪完必须零悬空（审计自身的幂等校验）
  const audit2 = await macho.auditBundle(paths, exeRpaths);
  if (audit2.fail.length > 0 || audit2.prune.length > 0) {
    throw new Error(
      "unresolvable dependencies remain after pruning:\n" +
        [...audit2.fail.map(([f, ref]) => `${f} ${ref}`), ...audit2.prune].join("\n"),
    );
  }
  r.emit({ t: "detail", text: "audit passed: all dependencies resolvable within the bundle" });
  await runner.runFn("ad-hoc codesign: sidecar, bundle, verify", "sign_bundle", () => macho.signBundle(paths));

  // ---- [6/6] 打包 --------------------------------------------------------
  r.emit({ t: "phase", index: 6, total: PHASES, title: "Package" });
  // 磁盘回收（CI 开 STEER_BUNDLE_RECLAIM=1）：部署与签名都已落在产物目录，构建树 /
  // node_modules / vcpkg buildtrees 此后不再需要；hdiutil 要在同一卷再占约 1.5 倍
  // app 体积，14 GB 的 runner 盘在 v0.1.14 就是在这一步 exit 1 的（错误行被 -quiet
  // 吞空，写满盘由同签名的本地复现判定，见 reclaim.ts 头注）
  if (cfg.reclaim) {
    const before = freeBytes(cfg.outDir);
    await runner.runFn("reclaim disk (build tree, node_modules, vcpkg buildtrees)", "reclaim_disk", async (out) => {
      for (const target of reclaimPlan(cfg.buildDir, root, vcpkgRoot)) {
        rmSync(target.path, { recursive: true, force: true });
        out(reclaimLine(target));
      }
    });
    const after = freeBytes(cfg.outDir);
    if (before !== null && after !== null) {
      r.emit({ t: "detail", text: `disk reclaimed: ${formatBytes(before)} → ${formatBytes(after)} free` });
    }
  }
  rmSync(cfg.dmg, { force: true });
  const free = freeBytes(cfg.outDir);
  if (free !== null) r.emit({ t: "detail", text: `free space before dmg: ${formatBytes(free)}` });
  // 不加 -quiet：它连「create failed - …」错误行一起吞，失败时步骤日志为空无从排查；
  // hdiutil 的进度/错误行落步骤日志，失败由 Runner 贴尾部 + 退出码
  const dmgArgs = ["hdiutil", "create", "-volname", "Steer", "-srcfolder", cfg.app, "-ov", "-format", "UDZO", cfg.dmg];
  try {
    await runner.run("hdiutil: create dmg", dmgArgs);
  } catch (error) {
    // 一次重试：runner 上 diskimages-helper 偶发卡死/卷忙等瞬态失败重跑即过；真因
    //（如写满盘）第一次的日志尾部已贴出，重试再失败同样贴出并中断
    if (!(error instanceof StepError)) throw error;
    r.emit({ t: "detail", text: `hdiutil exited ${error.code}; retrying once` });
    rmSync(cfg.dmg, { force: true });
    await runner.run("hdiutil: create dmg (retry)", dmgArgs);
  }
  // schema 2 自动更新资产：从已签名 app bundle 打确定性 zip + tree manifest sidecar
  //（dmg 继续作为人工/旧协议安装资产；zip/tree 供 schema 2 启用后自动更新使用）。
  await runner.runFn(
    "package: deterministic auto-update zip + tree manifest",
    "package_zip",
    (out) => {
      const zipPath = `${cfg.outDir}/Steer.zip`;
      const result = pack.buildZipPack({
        rootDir: cfg.app,
        outPath: zipPath,
        rootPrefix: "Steer.app",
      });
      out(`zip package: ${result.packagePath} (${result.entries.length} tree entries)`);
      out(`tree manifest: ${result.treePath}`);
    },
  );
  // 安装/打开排在所有打包步骤之后：/Applications 拿到的是完整签名产物
  let result = cfg.app;
  if (cfg.install) {
    const dest = "/Applications/Steer.app";
    rmSync(dest, { recursive: true, force: true });
    await runner.run(`install → ${dest}`, ["ditto", cfg.app, dest]);
    result = dest;
  }
  if (cfg.open) {
    r.emit({ t: "detail", text: `open ${result}` });
    await $`open ${result}`.quiet();
  }
  return { result, dmg: cfg.dmg };
}
