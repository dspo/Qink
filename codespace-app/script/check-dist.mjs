#!/usr/bin/env node
/**
 * 校验 codespace-app/dist 的产物：文件集合与清单一致、文件名符合宿主约定。
 * 清单是校验基线（宿主实际扫目录嵌 qrc）：产物必须固定、可枚举——哈希
 * 文件名、计划外的文件都算失败。接在 `bun run build` 末尾当门禁。
 * 镜像 pi-app/script/check-dist.mjs。
 *
 * 清单规则（与 vite.config.ts 的约定一一对应）：
 *   index.html            页面壳
 *   app.js / app.css      入口与样式（宿主硬编码引用）
 *   codemirror.js         固定名的 CM6 运行时内核 chunk（随主包加载）
 *   cm-*.js               各语言 grammar 包（按包名派生，动态 import 懒加载）
 *   chunk-*.js            动态入口 facade 与 rolldown 胶水（文件名已剥哈希/按包名派生）
 *   *.woff2 / *.ttf       bundled font assets (css url() from @steer/theme,
 *                         fixed-name at the dist root)
 * 清单本身落在 script/dist-manifest.json；内容变化时跑
 * `bun run build && node script/check-dist.mjs --write` 重新生成后 review。
 */
import { readdirSync, statSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist");
const manifestPath = join(root, "script", "dist-manifest.json");

const NAME_RULES = [
  /^index\.html$/,
  /^app\.js$/,
  /^app\.css$/,
  /^codemirror\.js$/,
  /^cm-[A-Za-z0-9._-]+\.js$/,
  /^chunk-[A-Za-z0-9._-]+\.js$/,
  // Bundled fonts enter via css url() from @steer/theme/assets/fonts; the
  // vite assetFileNames convention keeps them fixed-name at the dist root.
  // License text travels at the app level (CMake qrc/bundle/install), not
  // in the web dist.
  /^[A-Za-z0-9-]+\.woff2$/,
  /^[A-Za-z0-9-]+\.ttf$/,
];

/** 收集 dist 下相对 dist 的全部文件路径（递归，跳过目录与 sourcemap） */
function listFiles(dir, prefix = "") {
  const out = [];
  for (const name of readdirSync(dir)) {
    const full = join(dir, name);
    const rel = prefix ? `${prefix}/${name}` : name;
    if (statSync(full).isDirectory()) out.push(...listFiles(full, rel));
    else if (!rel.endsWith(".map")) out.push(rel);
  }
  return out.sort();
}

function fail(message) {
  console.error(`check-dist: ${message}`);
  process.exit(1);
}

if (!existsSync(dist)) fail("dist 不存在——先 bun run build");
const files = listFiles(dist);

const bad = files.filter((file) => !NAME_RULES.some((rule) => rule.test(file)));
if (bad.length > 0) fail(`产物里有不符合命名约定的文件：\n  ${bad.join("\n  ")}`);

const previous = existsSync(manifestPath) ? (JSON.parse(readFileSync(manifestPath, "utf8")).files ?? null) : null;
const wantWrite = process.argv.includes("--write");

if (wantWrite) {
  writeFileSync(manifestPath, `${JSON.stringify({ files }, null, 2)}\n`);
  console.log(`check-dist: 清单已写入（${files.length} 个文件）`);
  process.exit(0);
}

if (!previous) fail(`清单缺失（${manifestPath}）：先 node script/check-dist.mjs --write 生成，并 review 变化`);
const missing = previous.filter((file) => !files.includes(file));
const extra = files.filter((file) => !previous.includes(file));
if (missing.length > 0 || extra.length > 0) {
  fail(
    "产物集合与清单不一致（清单是校验基线，宿主扫 dist 目录嵌 qrc）：\n" +
      (missing.length ? `  清单有而产物没有：\n    ${missing.join("\n    ")}\n` : "") +
      (extra.length ? `  产物有而清单没有：\n    ${extra.join("\n    ")}\n` : "") +
      "  确认变化是有意的，然后 node script/check-dist.mjs --write 刷新清单。",
  );
}
console.log(`check-dist: ${files.length} 个文件，与清单一致，命名符合约定`);
