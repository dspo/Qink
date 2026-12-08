/**
 * sub-app manifest configure 期聚合脚本（docs/subapp-framework.md §4.3）。
 *
 * 用法：bun script/gen-app-registry.ts <输出文件路径>
 *
 * CMake configure 期 execute_process 调用：动态 import subapps/*.ts，逐份经
 * @steer/protocol/manifest 校验（错误定位到文件与字段）+ kind 全局唯一检查，
 * 聚合写 {schemaVersion:1, apps:[...]} JSON。任一 manifest 非法即 exit 非零、
 * stderr 列明问题（fail-fast：configure 失败并定位到文件）。
 * 产物落二进制目录、不入库（无 stamp、无漂移）。
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { aggregateManifests } from "@steer/protocol/manifest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));

function fail(message: string): never {
  console.error(`[gen-app-registry] ${message}`);
  process.exit(1);
}

async function main(): Promise<void> {
  const outArg = process.argv[2];
  if (outArg === undefined || outArg.length === 0) {
    fail("用法：bun script/gen-app-registry.ts <输出文件路径>");
  }
  const outFile = resolve(outArg);

  const subappsDir = join(repoRoot, "subapps");
  const files = (await readdir(subappsDir)).filter((name) => name.endsWith(".ts")).sort();
  if (files.length === 0) {
    fail(`subapps/ 下没有 manifest 声明（*.ts）：${subappsDir}`);
  }

  const entries: { file: string; value: unknown }[] = [];
  for (const name of files) {
    const abs = join(subappsDir, name);
    const file = relative(repoRoot, abs);
    let mod: { default?: unknown };
    try {
      mod = (await import(pathToFileURL(abs).href)) as { default?: unknown };
    } catch (error) {
      fail(`${file}: 加载失败：${error instanceof Error ? error.message : String(error)}`);
    }
    if (mod.default === undefined) {
      fail(`${file}: 缺 default 导出（须 export default {...} satisfies SubAppManifest）`);
    }
    entries.push({ file, value: mod.default });
  }

  const result = aggregateManifests(entries);
  if (!result.ok) {
    console.error(`[gen-app-registry] manifest 校验失败（${result.issues.length} 个问题）：`);
    for (const issue of result.issues) {
      console.error(`  ${issue.file ?? "(未知文件)"}: ${issue.field || "/"}: ${issue.reason}`);
    }
    process.exit(1);
  }

  const kindCount = result.apps.reduce((count, app) => count + app.surfaces.length, 0);
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, `${JSON.stringify({ schemaVersion: 1, apps: result.apps }, null, 2)}\n`);
  console.log(`[gen-app-registry] ${result.apps.length} 应用 / ${kindCount} kind → ${outFile}`);
}

main().catch((error: unknown) => {
  fail(error instanceof Error ? (error.stack ?? error.message) : String(error));
});