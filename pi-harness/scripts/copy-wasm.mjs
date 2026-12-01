/**
 * 把 Pi SDK 运行时要用的 wasm 资产拷到编译产物同目录
 * （照 /pi-harness 的 build 脚本做法）。
 *
 * 只拷图片处理用的 photon wasm：codemode 的 quickjs.wasm 不随本发行版
 * 打包（不支持 codemode，见 docs/pi-harness-decisions.md §2.6）。
 *
 * bun 的隔离安装把传递依赖放在仓库根 node_modules/.bun/<pkg>@<ver>+<hash>/
 * 之下，所以这里按前缀在 store 里找，找到了就拷贝；找不到只警告不失败
 * （不带图片处理的构建用不到这个 wasm）。
 */

import { copyFileSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, "..");
const repoRoot = resolve(pkgRoot, "..");
const distDir = join(pkgRoot, "dist");

/** 名字前缀 → 要拷的文件名 */
const wanted = [{ prefix: "@silvia-odwyer+photon-node@", file: "photon_rs_bg.wasm" }];

/** 有界递归找一个文件，找到就返回完整路径 */
function walkFind(dir, fileName, depth) {
  if (depth > 5) return null;
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return null;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      const found = walkFind(path, fileName, depth + 1);
      if (found) return found;
    } else if (entry.name === fileName) {
      return path;
    }
  }
  return null;
}

function main() {
  mkdirSync(distDir, { recursive: true });
  const bunStore = join(repoRoot, "node_modules", ".bun");
  let copied = 0;
  if (existsSync(bunStore)) {
    for (const entry of readdirSync(bunStore)) {
      const match = wanted.find((item) => entry.startsWith(item.prefix));
      if (!match) continue;
      const found = walkFind(join(bunStore, entry, "node_modules"), match.file, 0);
      if (found) {
        copyFileSync(found, join(distDir, match.file));
        console.error(`[copy-wasm] ${match.file} <- ${found}`);
        copied += 1;
      }
    }
  }
  for (const item of wanted) {
    const target = join(distDir, item.file);
    if (!existsSync(target)) {
      console.error(`[copy-wasm] 警告：没有找到 ${item.file}（不带图片处理的构建用不到时可忽略）`);
    }
  }
  if (copied === 0) console.error("[copy-wasm] 没有拷到任何 wasm 资产");
}

main();
