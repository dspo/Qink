/**
 * mcp.json 配置值解析（二期 #1）：headers 与 env 的每个值支持三种形态，语义与
 * pi 的 resolve-config-value 一致（自实现，未拷贝代码）：
 *   - `!命令`：以 `!` 开头的值是 shell 命令，取 stdout（trim）为值；成功结果按
 *     整条配置值进程内缓存（同一条值只跑一次；失败不缓存，下次解析重试）。
 *   - 模板：`${NAME}` / `$NAME` 内插环境变量（NAME 是 [A-Za-z_][A-Za-z0-9_]*）；
 *     `$$` 转义字面 `$`、`$!` 转义字面 `!`；非变量名形态（`$1`、未闭合的 `${`、
 *     空名等）原样保留。
 *   - 其余按字面量。
 *
 * 环境变量缺失（未设置或空串）→ 解析失败（undefined）；OrThrow 变体抛出带
 * 描述（服务器名 + 字段名）的错误，连接该服务器时报告为失败。
 * 执行 shell 用 process.env.SHELL 回落 /bin/sh 的 `-c`，10 s 超时，失败为
 * undefined（不抛）。
 */

import { spawnSync } from "node:child_process";

/** 变量名：字母/下划线开头，后跟字母/数字/下划线。 */
const NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
/** `$` 后变量名前缀的最长匹配（`$NAME` 形态）。 */
const NAME_PREFIX_RE = /^[A-Za-z_][A-Za-z0-9_]*/;
/** shell 命令超时（毫秒）。 */
const COMMAND_TIMEOUT_MS = 10_000;

/** 模板的一段：字面量或一个环境变量引用。 */
type Part = { readonly kind: "literal"; readonly text: string } | { readonly kind: "env"; readonly name: string };

/** shell 命令结果缓存（键 = 整条配置值，含 `!` 前缀；只存成功结果，进程生命周期内有效）。 */
const commandCache = new Map<string, string>();

/** 把一段文本并进 parts（相邻字面量合并）。 */
function appendLiteral(parts: Part[], text: string): void {
  if (text === "") return;
  const last = parts[parts.length - 1];
  if (last !== undefined && last.kind === "literal") {
    parts[parts.length - 1] = { kind: "literal", text: last.text + text };
    return;
  }
  parts.push({ kind: "literal", text });
}

/** 解析模板：找出字面量与环境变量引用序列（不查环境变量是否存在）。 */
function parseTemplate(config: string): Part[] {
  const parts: Part[] = [];
  let index = 0;
  while (index < config.length) {
    const dollar = config.indexOf("$", index);
    if (dollar < 0) {
      appendLiteral(parts, config.slice(index));
      break;
    }
    appendLiteral(parts, config.slice(index, dollar));
    const next = config[dollar + 1];
    if (next === "$" || next === "!") {
      // $$ 与 $! 是转义：输出字面 $ / !
      appendLiteral(parts, next);
      index = dollar + 2;
      continue;
    }
    if (next === "{") {
      const end = config.indexOf("}", dollar + 2);
      if (end < 0) {
        // 未闭合的 ${：原样保留 $，从下一个字符继续
        appendLiteral(parts, "$");
        index = dollar + 1;
        continue;
      }
      const name = config.slice(dollar + 2, end);
      if (NAME_RE.test(name)) {
        parts.push({ kind: "env", name });
      } else {
        // ${…} 里不是变量名：整段原样保留
        appendLiteral(parts, config.slice(dollar, end + 1));
      }
      index = end + 1;
      continue;
    }
    const match = NAME_PREFIX_RE.exec(config.slice(dollar + 1));
    if (match !== null) {
      parts.push({ kind: "env", name: match[0] });
      index = dollar + 1 + match[0].length;
      continue;
    }
    // $ 后不是变量名（$1、行尾 $ 等）：字面 $
    appendLiteral(parts, "$");
    index = dollar + 1;
  }
  return parts;
}

/** 单条环境变量取值：与 pi 一致，未设置或空串都算缺失。 */
function envValue(name: string): string | undefined {
  return process.env[name] || undefined;
}

/** 模板内插；任一变量缺失 → undefined。 */
function resolveTemplate(parts: readonly Part[]): string | undefined {
  let resolved = "";
  for (const part of parts) {
    if (part.kind === "literal") {
      resolved += part.text;
      continue;
    }
    const value = envValue(part.name);
    if (value === undefined) return undefined;
    resolved += value;
  }
  return resolved;
}

/** 执行 `!命令`（不经缓存的实现）：取 stdout trim；失败/超时/空输出 → undefined。 */
function executeCommandUncached(config: string): string | undefined {
  const command = config.slice(1);
  const shell = process.env.SHELL ?? "/bin/sh";
  let result: ReturnType<typeof spawnSync>;
  try {
    result = spawnSync(shell, ["-c", command], {
      encoding: "utf8",
      timeout: COMMAND_TIMEOUT_MS,
      stdio: ["ignore", "pipe", "ignore"],
    });
  } catch {
    return undefined;
  }
  if (result.error !== undefined || result.status !== 0) return undefined;
  const stdout = result.stdout;
  return (typeof stdout === "string" ? stdout : "").trim() || undefined;
}

/**
 * 执行 `!命令`，带进程内缓存。只缓存成功结果：失败（非零退出 / 超时 / 空输出）
 * 不缓存——token 命令超时之类的瞬态失败下次解析即重试，而不是到 sidecar 重启前
 * 都钉死；重试节奏由调用方的失败冷却（McpManager 重连冷却）约束，不会打爆。
 */
function executeCommand(config: string): string | undefined {
  const cached = commandCache.get(config);
  if (cached !== undefined) return cached;
  const value = executeCommandUncached(config);
  if (value !== undefined) commandCache.set(config, value);
  return value;
}

/** 是否是 shell 命令形态的配置值。 */
export function isCommandConfigValue(config: string): boolean {
  return config.startsWith("!");
}

/**
 * 解析一条配置值：`!命令`（缓存）→ 命令输出；模板 → 内插结果（变量缺失为
 * undefined）；其余字面量。
 */
export function resolveConfigValue(config: string): string | undefined {
  if (config.startsWith("!")) return executeCommand(config);
  return resolveTemplate(parseTemplate(config));
}

/**
 * 解析一条配置值，失败抛错（description 应带服务器名与字段名，如
 * `MCP 服务器 "docs" header "Authorization"`）。
 */
export function resolveConfigValueOrThrow(config: string, description: string): string {
  if (config.startsWith("!")) {
    const value = executeCommand(config);
    if (value !== undefined) return value;
    throw new Error(`无法解析 ${description}：shell 命令失败或无输出：${config.slice(1)}`);
  }
  const parts = parseTemplate(config);
  const value = resolveTemplate(parts);
  if (value !== undefined) return value;
  const missing = [...new Set(parts.filter((part) => part.kind === "env").map((part) => (part as { name: string }).name))]
    .filter((name) => envValue(name) === undefined);
  const detail = missing.length > 0 ? `环境变量未设置：${missing.join(", ")}` : "值为空";
  throw new Error(`无法解析 ${description}（${detail}）`);
}

/**
 * 解析一份 headers 映射（每个值走 resolveConfigValueOrThrow）。空/undefined
 * 原样返回 undefined。
 */
export function resolveHeadersOrThrow(
  headers: Readonly<Record<string, string>> | undefined,
  description: string,
): Record<string, string> | undefined {
  if (headers === undefined) return undefined;
  const resolved: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    resolved[key] = resolveConfigValueOrThrow(value, `${description} header "${key}"`);
  }
  return resolved;
}

/** 清空 shell 命令结果缓存（测试用）。 */
export function clearConfigValueCache(): void {
  commandCache.clear();
}
