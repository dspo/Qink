/**
 * 扩展名册同步守卫（docs/subapp-framework.md §10.2/§11.2/§11.5，PR2 任务 B2）。
 *
 * 断言 subapps/pi.ts 的 disabledExtensions enumValues 与 pi-harness 扩展名册
 * 双向同步（覆盖是核心要求：名册有而表里缺 = 用户关不掉真实扩展；表里多出
 * 名册外的陈旧值 = 失真的审计面，同红）。名册事实源以源码为准：
 *   1. pi-harness/src/registry.ts 的静态注册表 ZU_EXTENSIONS（随包静态条目）；
 *   2. pi-harness/src/runtime.ts 装配点 composeExtensions([...ZU_EXTENSIONS, ...])
 *      追加的 per-session 条目（ask/title/todos/queue/context）。
 * 条目工厂 → 扩展名经其定义文件的 return { name: ... } 解析（常量名在同文件
 * 解引用，如 VISUALIZE_TOOL_NAME）。名册增删扩展须同步 pi.ts enumValues
 * （维护纪律，pi.ts 注释同款）；任一侧漂移即 exit 1 并列差异。常开的门禁、
 * artifacts 守卫与派发不是注册表条目，不在名册内。
 *
 * 用法：bun script/check-extension-roster.ts。纯函数面（extractFactoryCalls /
 * registryFactories / assemblyFactories / factoryExtensionName /
 * declaredEnumValues / checkRosterSync）供 bun 测试正反例直驱
 * （check-extension-roster.test.ts，根链 script/ 段承跑）。
 */

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** 顶层逗号切分：括号/方括号/花括号深度内与引号内的逗号不切。 */
function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (quote !== null) {
      if (ch === "\\") {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === "`") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") depth++;
    else if (ch === ")" || ch === "]" || ch === "}") depth--;
    else if (ch === "," && depth === 0) {
      parts.push(body.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = body.slice(start).trim();
  if (tail !== "") parts.push(tail);
  return parts;
}

/** 数组体里的条目工厂调用名（声明序）。非工厂调用形状/重复即抛（守卫无从枚举）。 */
export function extractFactoryCalls(arrayBody: string): string[] {
  const names: string[] = [];
  for (const entry of splitTopLevel(arrayBody)) {
    const m = entry.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
    if (!m) {
      throw new Error(`名册数组条目不是工厂调用形状：${entry}`);
    }
    if (names.includes(m[1])) {
      throw new Error(`名册工厂重复：${m[1]}`);
    }
    names.push(m[1]);
  }
  return names;
}

/** registry.ts 的静态注册表 ZU_EXTENSIONS → 条目工厂名（声明序）。形状漂移即抛。 */
export function registryFactories(registryTs: string): string[] {
  const m = registryTs.match(/export\s+const\s+ZU_EXTENSIONS\s*:[^=]*=\s*\[([\s\S]*?)\]\s*;/);
  if (!m) {
    throw new Error("registry.ts 未找到 ZU_EXTENSIONS 数组字面量（形状漂移，守卫无从枚举）");
  }
  return extractFactoryCalls(m[1]);
}

/**
 * runtime.ts 装配点 composeExtensions([...ZU_EXTENSIONS, ...]) → 追加的条目
 * 工厂名（声明序）。每个装配点都必须展开 ZU_EXTENSIONS（名册 = 静态注册表 +
 * 装配追加）；未知展开/非工厂形状/重复即抛。
 */
export function assemblyFactories(runtimeTs: string): string[] {
  const calls = [...runtimeTs.matchAll(/composeExtensions\(\s*\[([\s\S]*?)\]\s*,/g)];
  if (calls.length === 0) {
    throw new Error("runtime.ts 未找到 composeExtensions([...]) 装配点（形状漂移，守卫无从枚举）");
  }
  const extra: string[] = [];
  for (const call of calls) {
    let spreadsRegistry = false;
    for (const entry of splitTopLevel(call[1])) {
      if (entry.startsWith("...")) {
        if (entry !== "...ZU_EXTENSIONS") {
          throw new Error(`装配点展开未知注册表：${entry}`);
        }
        spreadsRegistry = true;
        continue;
      }
      const m = entry.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
      if (!m) {
        throw new Error(`装配点条目不是工厂调用形状：${entry}`);
      }
      if (extra.includes(m[1])) {
        throw new Error(`装配点工厂重复：${m[1]}`);
      }
      extra.push(m[1]);
    }
    if (!spreadsRegistry) {
      throw new Error("装配点未展开 ZU_EXTENSIONS（名册事实源缺静态注册表）");
    }
  }
  return extra;
}

/**
 * 条目工厂 → 扩展名：在 extensions/ 源文件里找 export function <factory>，
 * 取其函数体内 return { name: ... }——字符串字面量直接用；常量名在同文件
 * 解引用（const <IDENT> = "..."）。找不到定义/形状漂移/常量解不出即抛。
 */
export function factoryExtensionName(factory: string, sources: Record<string, string>): string {
  for (const [file, text] of Object.entries(sources)) {
    const def = text.match(new RegExp(`export\\s+function\\s+${factory}\\s*\\(`));
    if (!def || def.index === undefined) continue;
    const rest = text.slice(def.index + def[0].length);
    const nextExport = rest.search(/\nexport\s/);
    const body = nextExport >= 0 ? rest.slice(0, nextExport) : rest;
    const m = body.match(/return\s*\{[\s\S]*?\bname:\s*(?:"([^"]+)"|([A-Za-z_][A-Za-z0-9_]*))/);
    if (!m) {
      throw new Error(`${file}：${factory} 未找到 return { name: ... }（形状漂移）`);
    }
    if (m[1] !== undefined) return m[1];
    const ident = m[2];
    const c = text.match(new RegExp(`const\\s+${ident}\\s*=\\s*"([^"]+)"`));
    if (!c) {
      throw new Error(`${file}：${factory} 的 name 常量 ${ident} 无法解引用`);
    }
    return c[1];
  }
  throw new Error(`扩展工厂 ${factory} 未在 pi-harness/src/extensions/ 找到定义`);
}

/** pi.ts 的 disabledExtensions enumValues → value 列表（声明序）。形状漂移/重复即抛。 */
export function declaredEnumValues(piTs: string): string[] {
  const m = piTs.match(/key:\s*"disabledExtensions"[\s\S]*?enumValues:\s*\[([\s\S]*?)\]/);
  if (!m) {
    throw new Error("pi.ts 未找到 disabledExtensions 的 enumValues 数组（形状漂移，守卫无从枚举）");
  }
  const values: string[] = [];
  for (const vm of m[1].matchAll(/value:\s*"([^"]+)"/g)) {
    if (values.includes(vm[1])) {
      throw new Error(`pi.ts enumValues 重复值：${vm[1]}`);
    }
    values.push(vm[1]);
  }
  if (values.length === 0) {
    throw new Error("pi.ts enumValues 为空（名册非空时即漂移）");
  }
  return values;
}

export interface RosterCheck {
  ok: boolean;
  roster: string[];
  declared: string[];
  missing: string[];
  extra: string[];
}

/**
 * 双向同步断言的纯函数核心：名册 = ZU_EXTENSIONS 静态条目 + 装配点追加条目
 * （经工厂定义解析出扩展名）；与 pi.ts enumValues 互差即漂移。
 */
export function checkRosterSync(
  piTs: string,
  registryTs: string,
  runtimeTs: string,
  extensionSources: Record<string, string>,
): RosterCheck {
  const factories = [...registryFactories(registryTs), ...assemblyFactories(runtimeTs)];
  const roster: string[] = [];
  for (const factory of factories) {
    const name = factoryExtensionName(factory, extensionSources);
    if (roster.includes(name)) {
      throw new Error(`扩展名撞名：${name}（composeExtensions 会拒，名册须唯一）`);
    }
    roster.push(name);
  }
  const declared = declaredEnumValues(piTs);
  const missing = roster.filter((n) => !declared.includes(n));
  const extra = declared.filter((n) => !roster.includes(n));
  return { ok: missing.length === 0 && extra.length === 0, roster, declared, missing, extra };
}

/** extensions/ 全部非测试源文件（工厂定义的事实源集合）。 */
export function loadExtensionSources(root: string): Record<string, string> {
  const dir = join(root, "pi-harness", "src", "extensions");
  const sources: Record<string, string> = {};
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
    sources[name] = readFileSync(join(dir, name), "utf8");
  }
  return sources;
}

function main(): void {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..");
  let result: RosterCheck;
  try {
    result = checkRosterSync(
      readFileSync(join(root, "subapps", "pi.ts"), "utf8"),
      readFileSync(join(root, "pi-harness", "src", "registry.ts"), "utf8"),
      readFileSync(join(root, "pi-harness", "src", "runtime.ts"), "utf8"),
      loadExtensionSources(root),
    );
  } catch (error) {
    console.error(`[check-extension-roster] ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
  if (!result.ok) {
    console.error("[check-extension-roster] pi.ts enumValues ≢ pi-harness 扩展名册：");
    if (result.missing.length > 0) {
      console.error(`  仅在名册（enumValues 缺，用户关不掉）：${result.missing.join(", ")}`);
    }
    if (result.extra.length > 0) {
      console.error(`  仅在 enumValues（名册无，陈旧值）：${result.extra.join(", ")}`);
    }
    process.exit(1);
  }
  console.log(`[check-extension-roster] ${result.roster.length} 扩展双向同步：${result.roster.join(", ")}`);
}

if (import.meta.main) {
  main();
}