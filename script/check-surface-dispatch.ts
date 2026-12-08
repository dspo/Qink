/**
 * sub-app 分派漂移守卫（docs/subapp-framework.md §6.2 / §11.5）。
 *
 * 断言「manifest kinds ≡ SheetHost bodyByKind 分派表 keys」（双向相等）：
 * 新增子应用 = manifest + body 文件 + 分派表一个条目，任一侧漂移即 exit 1
 * 并列差异。分派表字面量形状固定（readonly property var bodyByKind:
 * ({ kind: xxxC, ... })），正则提取即可。manifest kinds 取 configure 期
 * 产物 build/steer-apps/manifests.json；产物缺失（未 configure）时跑
 * gen-app-registry.ts 生成临时件——与 configure 期聚合同源。
 *
 * 用法：bun script/check-surface-dispatch.ts（已接线 make lint）。
 * 纯函数面（extractDispatchKinds / manifestKinds / checkDispatch /
 * loadManifestText）供 bun 测试正反例直驱（check-surface-dispatch.test.ts）。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 从 SheetHost.qml 提取 bodyByKind 字面量键（声明序）。形状漂移/重复键即抛。 */
export function extractDispatchKinds(qml: string): string[] {
  const m = qml.match(/readonly\s+property\s+var\s+bodyByKind:\s*\(\{([^}]*)\}\)/);
  if (!m) {
    throw new Error("SheetHost.qml 未找到 bodyByKind 分派表字面量（形状漂移，守卫无从枚举）");
  }
  const keys: string[] = [];
  for (const km of m[1].matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:/g)) {
    const key = km[1];
    if (keys.includes(key)) {
      throw new Error(`SheetHost.qml bodyByKind 重复键：${key}`);
    }
    keys.push(key);
  }
  if (keys.length === 0) {
    throw new Error("SheetHost.qml bodyByKind 分派表为空");
  }
  return keys;
}

/** 从 manifests.json 文本提取全部 surface kind（声明序）。形状非法/撞名即抛。 */
export function manifestKinds(manifestText: string): string[] {
  let doc: unknown;
  try {
    doc = JSON.parse(manifestText);
  } catch (error) {
    throw new Error(`manifests.json 解析失败：${error instanceof Error ? error.message : String(error)}`);
  }
  const apps = (doc as { apps?: unknown }).apps;
  if (!Array.isArray(apps)) {
    throw new Error("manifests.json：apps 非数组");
  }
  const kinds: string[] = [];
  for (const app of apps) {
    const surfaces = (app as { surfaces?: unknown }).surfaces;
    if (!Array.isArray(surfaces)) {
      throw new Error("manifests.json：app.surfaces 非数组");
    }
    for (const surface of surfaces) {
      const kind = (surface as { kind?: unknown }).kind;
      if (typeof kind !== "string" || kind.length === 0) {
        throw new Error("manifests.json：surface kind 缺失或非字符串");
      }
      if (kinds.includes(kind)) {
        throw new Error(`manifests.json：kind 撞名 ${kind}`);
      }
      kinds.push(kind);
    }
  }
  return kinds;
}

export interface DispatchCheck {
  ok: boolean;
  dispatchKinds: string[];
  manifestKinds: string[];
  onlyInDispatch: string[];
  onlyInManifest: string[];
}

/** 双向相等断言的纯函数核心：两侧键集互差即漂移。 */
export function checkDispatch(qmlText: string, manifestText: string): DispatchCheck {
  const dispatchKinds = extractDispatchKinds(qmlText);
  const kinds = manifestKinds(manifestText);
  const onlyInDispatch = dispatchKinds.filter((k) => !kinds.includes(k));
  const onlyInManifest = kinds.filter((k) => !dispatchKinds.includes(k));
  return {
    ok: onlyInDispatch.length === 0 && onlyInManifest.length === 0,
    dispatchKinds,
    manifestKinds: kinds,
    onlyInDispatch,
    onlyInManifest,
  };
}

/** manifest 文本来源：优先 configure 期产物，缺失时 gen 脚本临时生成（同源）。 */
export function loadManifestText(root: string): string {
  const built = join(root, "build", "steer-apps", "manifests.json");
  if (existsSync(built)) {
    return readFileSync(built, "utf8");
  }
  const tmp = mkdtempSync(join(tmpdir(), "steer-dispatch-guard-"));
  try {
    const out = join(tmp, "manifests.json");
    const proc = Bun.spawnSync(
      [process.execPath, join(root, "script", "gen-app-registry.ts"), out],
      { cwd: root, stdout: "pipe", stderr: "pipe" },
    );
    if (proc.exitCode !== 0) {
      throw new Error(`gen-app-registry.ts 失败（exit ${proc.exitCode}）：${proc.stderr.toString()}`);
    }
    return readFileSync(out, "utf8");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

function main(): void {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  let result: DispatchCheck;
  try {
    const qml = readFileSync(join(root, "Steer", "SheetHost.qml"), "utf8");
    result = checkDispatch(qml, loadManifestText(root));
  } catch (error) {
    console.error(`[check-surface-dispatch] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (!result.ok) {
    console.error("[check-surface-dispatch] manifest kinds ≢ SheetHost 分派表 keys：");
    if (result.onlyInDispatch.length > 0) {
      console.error(`  仅在分派表（manifest 缺）：${result.onlyInDispatch.join(", ")}`);
    }
    if (result.onlyInManifest.length > 0) {
      console.error(`  仅在 manifest（分派表缺）：${result.onlyInManifest.join(", ")}`);
    }
    process.exit(1);
  }
  console.log(`[check-surface-dispatch] ${result.dispatchKinds.length} kind 双向相等：${result.dispatchKinds.join(", ")}`);
}

if (import.meta.main) {
  main();
}