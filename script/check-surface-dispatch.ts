/**
 * sub-app 分派漂移守卫（docs/subapp-framework.md §6.2 / §11.5）。
 *
 * 断言「manifest kinds ≡ SheetHost bodyByKind 分派表 keys」（双向相等），并逐 kind
 * 核对分派表 body 与 manifest hosting 是否匹配守卫期望表 DISPATCH_EXPECTATIONS：
 * 新增子应用 = manifest + body 文件 + 分派表条目 + 期望表条目，任一侧漂移即 exit 1
 * 并列差异。把某 kind 的 hosting 改错（如 session 改成 qml）而 body 仍是 webAppC，
 * 装载方式（SheetHost heavy/asynchronous/gated 按 hosting 推导）与 body 错配——
 * 期望表带 hosting，守卫出声（评审 th_W5G58D）。
 *
 * manifest 事实源永远走 gen-app-registry.ts 临时生成（几十毫秒），不读 build 产物：
 * 产物只在 configure 期生成，「改了 manifest、没重新 configure、跑 make lint」时
 * 读产物会拿旧清单比对——恰是最需要守卫出声的时刻（评审 th_W5G58D）。
 *
 * 用法：bun script/check-surface-dispatch.ts（已接线 make lint）。
 * 纯函数面（extractDispatchEntries / extractDispatchKinds / manifestSurfaces /
 * manifestKinds / checkDispatch / loadManifestText）供 bun 测试正反例直驱
 *（check-surface-dispatch.test.ts）。
 */

import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * 分派期望表（守卫的第三侧事实源）：kind → { body: 分派表 Component 名, hosting:
 * manifest 承载方式 }。body 与 hosting 必须同时匹配——只比 key 集合时，hosting 改错
 * 或 body 指到别的 *C 都不会被发现（评审 th_W5G58D）。新增子应用须同步本表。
 * 值逐字转录 subapps/*.ts 的 hosting 与 SheetHost.qml bodyByKind 的 Component。
 */
export const DISPATCH_EXPECTATIONS: Readonly<Record<string, { body: string; hosting: string }>> = {
  // hosting "web-app" 一律通用 WebAppSheet：session/subsession 共享 webAppC；codespace
  // 单独 webAppCodespaceC（同一个 WebAppSheet，只多挂自己的 fs 桥——QML 不能在
  // 三元式里声明对象，扩展槽的元素只能在 dedicated Component 里声明）
  session: { body: "webAppC", hosting: "web-app" },
  subsession: { body: "webAppC", hosting: "web-app" },
  codespace: { body: "webAppCodespaceC", hosting: "web-app" },
  web: { body: "webC", hosting: "web" },
  wasm: { body: "webC", hosting: "web" },
  terminal: { body: "terminalC", hosting: "qml" },
  thinking: { body: "thinkingC", hosting: "qml" },
  quickidea: { body: "quickIdeaC", hosting: "qml" },
  browsercontext: { body: "browserContextC", hosting: "qml" },
};

export interface DispatchEntry {
  kind: string;
  /** 分派表指向的 Component 名（如 webAppC） */
  body: string;
}

/**
 * 从 SheetHost.qml 提取 bodyByKind 字面量条目（kind + body，声明序）。
 * 形状漂移/重复键即抛。先剥字面量内注释，避免 `// xxx:` 被当成键（评审 th_W5G58D）。
 */
export function extractDispatchEntries(qml: string): DispatchEntry[] {
  const m = qml.match(/readonly\s+property\s+var\s+bodyByKind:\s*\(\{([^}]*)\}\)/);
  if (!m) {
    throw new Error("SheetHost.qml 未找到 bodyByKind 分派表字面量（形状漂移，守卫无从枚举）");
  }
  const body = m[1].replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");
  const entries: DispatchEntry[] = [];
  const seen = new Set<string>();
  for (const pm of body.matchAll(/([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const kind = pm[1];
    const comp = pm[2];
    if (seen.has(kind)) {
      throw new Error(`SheetHost.qml bodyByKind 重复键：${kind}`);
    }
    seen.add(kind);
    entries.push({ kind, body: comp });
  }
  if (entries.length === 0) {
    throw new Error("SheetHost.qml bodyByKind 分派表为空");
  }
  return entries;
}

/** 从 SheetHost.qml 提取 bodyByKind 键（声明序）。extractDispatchEntries 的键投影。 */
export function extractDispatchKinds(qml: string): string[] {
  return extractDispatchEntries(qml).map((entry) => entry.kind);
}

export interface ManifestSurface {
  kind: string;
  hosting: string;
}

/**
 * 从 manifests.json 文本提取全部 surface（kind + hosting，声明序）。
 * 形状非法/撞名/hosting 缺失即抛。
 */
export function manifestSurfaces(manifestText: string): ManifestSurface[] {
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
  const surfaces: ManifestSurface[] = [];
  const seen = new Set<string>();
  for (const app of apps) {
    const appSurfaces = (app as { surfaces?: unknown }).surfaces;
    if (!Array.isArray(appSurfaces)) {
      throw new Error("manifests.json：app.surfaces 非数组");
    }
    for (const surface of appSurfaces) {
      const kind = (surface as { kind?: unknown }).kind;
      if (typeof kind !== "string" || kind.length === 0) {
        throw new Error("manifests.json：surface kind 缺失或非字符串");
      }
      if (seen.has(kind)) {
        throw new Error(`manifests.json：kind 撞名 ${kind}`);
      }
      const hosting = (surface as { hosting?: unknown }).hosting;
      if (typeof hosting !== "string" || hosting.length === 0) {
        throw new Error(`manifests.json：surface ${kind} hosting 缺失或非字符串`);
      }
      seen.add(kind);
      surfaces.push({ kind, hosting });
    }
  }
  return surfaces;
}

/** 从 manifests.json 提取全部 surface kind（声明序）。manifestSurfaces 的键投影。 */
export function manifestKinds(manifestText: string): string[] {
  return manifestSurfaces(manifestText).map((surface) => surface.kind);
}

export interface DispatchMismatch {
  kind: string;
  reason: string;
}

export interface DispatchCheck {
  ok: boolean;
  dispatchKinds: string[];
  manifestKinds: string[];
  onlyInDispatch: string[];
  onlyInManifest: string[];
  /** body / hosting / 期望条目错配（key 集合相等也可能错配） */
  mismatches: DispatchMismatch[];
}

/**
 * 双向相等 + 逐 kind body/hosting 期望匹配的纯函数核心。
 * key 集合互差即漂移；集合相等后再核对每个 kind 的分派 body 与 manifest hosting
 * 是否等于 DISPATCH_EXPECTATIONS 的期望（缺期望条目亦视为漂移）。
 */
export function checkDispatch(qmlText: string, manifestText: string): DispatchCheck {
  const dispatchEntries = extractDispatchEntries(qmlText);
  const surfaces = manifestSurfaces(manifestText);
  const dispatchKinds = dispatchEntries.map((entry) => entry.kind);
  const kinds = surfaces.map((surface) => surface.kind);
  const onlyInDispatch = dispatchKinds.filter((k) => !kinds.includes(k));
  const onlyInManifest = kinds.filter((k) => !dispatchKinds.includes(k));

  const mismatches: DispatchMismatch[] = [];
  const allKinds = new Set<string>([...dispatchKinds, ...kinds, ...Object.keys(DISPATCH_EXPECTATIONS)]);
  for (const kind of allKinds) {
    const expected = DISPATCH_EXPECTATIONS[kind];
    if (expected === undefined) {
      mismatches.push({ kind, reason: `kind "${kind}" 无守卫期望条目（新增子应用须同步 DISPATCH_EXPECTATIONS）` });
      continue;
    }
    const entry = dispatchEntries.find((candidate) => candidate.kind === kind);
    if (entry !== undefined && entry.body !== expected.body) {
      mismatches.push({ kind, reason: `分派表 body "${entry.body}" ≠ 期望 "${expected.body}"（键对了但指到别的 Component）` });
    }
    const surface = surfaces.find((candidate) => candidate.kind === kind);
    if (surface !== undefined && surface.hosting !== expected.hosting) {
      mismatches.push({ kind, reason: `manifest hosting "${surface.hosting}" ≠ 期望 "${expected.hosting}"（装载方式与 body 错配）` });
    }
  }

  return {
    ok: onlyInDispatch.length === 0 && onlyInManifest.length === 0 && mismatches.length === 0,
    dispatchKinds,
    manifestKinds: kinds,
    onlyInDispatch,
    onlyInManifest,
    mismatches,
  };
}

/**
 * manifest 文本事实源：永远跑 gen-app-registry.ts 临时生成（与 configure 期聚合同源）。
 * 不读 build/steer-apps/manifests.json——产物只在 configure 期生成，改了 manifest 没
 * 重新 configure 时产物是旧的，读它会让守卫在最需要出声时静默（评审 th_W5G58D）。
 */
export function loadManifestText(root: string): string {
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
    console.error("[check-surface-dispatch] manifest kinds ≢ SheetHost 分派表 keys，或 body/hosting 错配：");
    if (result.onlyInDispatch.length > 0) {
      console.error(`  仅在分派表（manifest 缺）：${result.onlyInDispatch.join(", ")}`);
    }
    if (result.onlyInManifest.length > 0) {
      console.error(`  仅在 manifest（分派表缺）：${result.onlyInManifest.join(", ")}`);
    }
    for (const mismatch of result.mismatches) {
      console.error(`  ${mismatch.kind}: ${mismatch.reason}`);
    }
    process.exit(1);
  }
  console.log(`[check-surface-dispatch] ${result.dispatchKinds.length} kind 双向相等且 body/hosting 匹配期望：${result.dispatchKinds.join(", ")}`);
}

if (import.meta.main) {
  main();
}