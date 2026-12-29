/**
 * 把 @oh-my-pi/pi-natives 的原生 addon 与许可文本拷进编译产物目录（与 copy-wasm 同类的
 * 「旁件」步骤，但这是**必需件**：缺了 native 工具全部不可用，所以缺即失败，不警告）。
 *
 * 布局：`dist/natives/<version>/pi_natives.<platform>-<arch>.node`（+ LICENSE、
 * THIRD-PARTY-NOTICES.txt）。运行时 src/natives.ts 把 `PI_NATIVES_DIR` 钉在
 * `<可执行文件目录>/natives`（macOS .app 回落 `Contents/Resources/natives`），stock
 * loader 的第一候选就是 `<PI_NATIVES_DIR>/<version>/`——与这里的布局逐字对应，永不探
 * ~/.omp/natives、~/.local/bin。manifest 的 `runtime.bundle.dirs: ["natives"]` 让打包
 * 管线把整个 natives/ 目录带到 `Contents/Resources/natives/`（macOS；Flatpak 等仍为
 * Helpers/natives）。
 *
 * 平台 leaf（@oh-my-pi/pi-natives-<platform>-<arch>）是 core 包的 optional dependency，
 * bun 的隔离安装把它与 core 放在同一个 store 目录的 node_modules/@oh-my-pi/ 下：从
 * core 的 package.json 位置 createRequire 解析最稳；解析不到再按前缀扫仓库根的
 * node_modules/.bun（copy-wasm 的做法）。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, "..");
const repoRoot = resolve(pkgRoot, "..");
const distDir = join(pkgRoot, "dist");
const platformTag = `${process.platform}-${process.arch}`;
const leafName = `@oh-my-pi/pi-natives-${platformTag}`;
const addonName = `pi_natives.${platformTag}.node`;

/** core 包目录：从 piano-harness 自己的 node_modules 解析（它是直接依赖）。 */
function locateCore() {
  const require_ = createRequire(join(pkgRoot, "package.json"));
  return dirname(require_.resolve("@oh-my-pi/pi-natives/package.json"));
}

/** 平台 leaf 目录：从 core 的位置解析（同 store 兄弟），再回落扫 .bun store。 */
function locateLeaf(coreDir) {
  try {
    const require_ = createRequire(join(coreDir, "package.json"));
    return dirname(require_.resolve(`${leafName}/package.json`));
  } catch {
    // 回落：store 前缀扫描
  }
  const store = join(repoRoot, "node_modules", ".bun");
  if (existsSync(store)) {
    const prefix = `@oh-my-pi+pi-natives-${platformTag}@`;
    for (const entry of readdirSync(store)) {
      if (!entry.startsWith(prefix)) continue;
      const dir = join(store, entry, "node_modules", leafName);
      if (existsSync(join(dir, addonName))) return dir;
    }
  }
  return undefined;
}

function main() {
  const coreDir = locateCore();
  const version = JSON.parse(readFileSync(join(coreDir, "package.json"), "utf8")).version;
  const leafDir = locateLeaf(coreDir);
  if (leafDir === undefined || !existsSync(join(leafDir, addonName))) {
    throw new Error(
      `[copy-natives] 找不到平台 addon ${leafName}/${addonName}（platform=${platformTag}）。` +
        "该平台没有预编译产物，或 bun install 没装 optional dependency（检查 bun install 的 --os/--cpu 交叉参数）。",
    );
  }
  const outDir = join(distDir, "natives", version);
  mkdirSync(outDir, { recursive: true });
  const addonSource = join(leafDir, addonName);
  copyFileSync(addonSource, join(outDir, addonName));
  // 许可合规：随二进制分发须带许可文本与第三方声明（MIT + 818 KB THIRD-PARTY-NOTICES）
  for (const name of ["LICENSE", "THIRD-PARTY-NOTICES.txt"]) {
    copyFileSync(join(coreDir, name), join(outDir, name));
  }
  const sizeMiB = (statSync(addonSource).size / 1024 / 1024).toFixed(1);
  console.error(`[copy-natives] natives/${basename(outDir)}/${addonName} <- ${addonSource} (${sizeMiB} MiB)`);
  console.error(`[copy-natives] 许可文本：LICENSE, THIRD-PARTY-NOTICES.txt -> ${outDir}`);
}

main();
