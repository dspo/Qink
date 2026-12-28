/**
 * 把运行时要用的 wasm 资产拷到编译产物同目录（pi-harness 的 copy-wasm 先例）。
 *
 * piano 的产物优先用「嵌入文件」（src/wasm.ts 的 type: "file" 导入）自包含；
 * 这里的旁件是第三级回落（嵌入导入失败、开发树解析也不可用时）。三条资产：
 * codemode 的 quickjs.wasm、图片处理的 pi-images.wasm 与 photon_rs_bg.wasm。
 *
 * bun 的隔离安装把传递依赖放在仓库根 node_modules/.bun/<pkg>@<ver>+<hash>/
 * node_modules/<pkg>/ 之下，所以按前缀在 store 里找；找不到只警告不失败
 * （selfcheck 会如实报告定位途径）。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, "..");
const repoRoot = resolve(pkgRoot, "..");
const distDir = join(pkgRoot, "dist");

/** store 目录名前缀 → 包内相对路径（拷出后只留 basename） */
const wanted = [
  { prefix: "quickjs-wasi@", packagePath: "quickjs-wasi/quickjs.wasm" },
  { prefix: "@earendil-works+pi-images@", packagePath: "@earendil-works/pi-images/pi-images.wasm" },
  { prefix: "@silvia-odwyer+photon-node@", packagePath: "@silvia-odwyer/photon-node/photon_rs_bg.wasm" },
];

function main() {
  mkdirSync(distDir, { recursive: true });
  const bunStore = join(repoRoot, "node_modules", ".bun");
  let copied = 0;
  if (existsSync(bunStore)) {
    for (const entry of readdirSync(bunStore)) {
      const match = wanted.find((item) => entry.startsWith(item.prefix));
      if (match === undefined) continue;
      const source = join(bunStore, entry, "node_modules", match.packagePath);
      if (!existsSync(source)) {
        console.error(`[copy-wasm] 警告：store 项 ${entry} 里没有 ${match.packagePath}`);
        continue;
      }
      copyFileSync(source, join(distDir, basename(match.packagePath)));
      console.error(`[copy-wasm] ${basename(match.packagePath)} <- ${source}`);
      copied += 1;
    }
  }
  for (const item of wanted) {
    if (!existsSync(join(distDir, basename(item.packagePath)))) {
      console.error(`[copy-wasm] 警告：没有找到 ${basename(item.packagePath)}`);
    }
  }
  if (copied === 0) console.error("[copy-wasm] 没有拷到任何 wasm 资产");
}

main();
