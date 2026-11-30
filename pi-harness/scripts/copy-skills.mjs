/**
 * 把随包技能拷到编译产物同目录（skillsBase 的编译布局要求）。
 *
 * 源码运行时注册表从 `pi-harness/skills` 发现技能；编译后的可执行文件在
 * `dist/pi-harness`，所以技能必须在它旁边的 `dist/skills/`。`build` 先清
 * dist 再编译，这里整棵拷贝，保证产物与源码同源。
 */

import { cpSync, existsSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(scriptDir, "..");
const source = join(pkgRoot, "skills");
const target = join(pkgRoot, "dist", "skills");

if (!existsSync(source)) {
  console.error(`[copy-skills] 缺少技能目录：${source}`);
  process.exit(1);
}
rmSync(target, { recursive: true, force: true });
cpSync(source, target, { recursive: true });
console.error(`[copy-skills] ${source} -> ${target}`);
