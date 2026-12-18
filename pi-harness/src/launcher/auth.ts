/**
 * zu launch 的凭据面：把 auth.json 与 models.json 的静态 key 归一成
 * `CredentialState`，OAuth 只判状态（ready / needs-refresh / not-logged-in），
 * 刷新走 SDK 的公开入口 `ModelRuntime.getAuth`（锁内刷新并回写 auth.json）。
 *
 * 凭据归属沿 Pi 的语义：auth.json 里存了条目的 provider 完全归它管
 * （models.json 的 `apiKey` 只在没有任何存储凭据时兜底），环境变量等
 * ambient 来源不在 launch 的读取范围里。
 *
 * config value 插值（字面 / `$ENV` / `!command`）按 SDK
 * `resolve-config-value` 的文档语义就地实现：该解析器没有出现在包的公开
 * 导出里，而 package exports 又把深路径挡死了，所以这里按它的声明注释
 * Clean Room 重写，不 import 任何内部 chunk。
 */

import { execSync } from "node:child_process";
import { join } from "node:path";
import {
  getAgentDir,
  ModelRuntime,
  readStoredCredential,
} from "@earendil-works/pi-coding-agent";
import {
  AUTH_FILE,
  MODELS_FILE,
  type LauncherProvider,
  type Result,
  type LauncherFailure,
} from "./source";

/** 解析后的凭据；`not-logged-in` 是状态不是错误，供 `zu models` 之类展示。 */
export type CredentialState =
  | {
      kind: "api-key";
      /** 插值后的明文 key，只进注入环境，不落日志。 */
      key: string;
      /** key 的来历：auth.json 存储条目，或 models.json 的静态字段。 */
      source: "auth-json" | "models-json";
    }
  | {
      kind: "oauth";
      access: string;
      refresh: string;
      /** 过期时刻（epoch 毫秒）。 */
      expires: number;
      /** ready = 距过期还有足够余量；needs-refresh = 该先刷新再注入。 */
      status: "ready" | "needs-refresh";
    }
  | { kind: "not-logged-in" };

export interface ResolveCredentialOptions {
  /** auth.json 路径；缺省取 agent 目录下的标准位置。 */
  authPath?: string;
  /** `$ENV` 插值用的环境表；缺省 process.env。 */
  env?: Record<string, string>;
  /** 判过期用的「现在」，测试注入 mock 时间。 */
  now?: number;
  /**
   * OAuth 视为过期的剩余有效期下限；SDK 有 5 分钟的硬底
   * （`DEFAULT_OAUTH_MINIMUM_VALIDITY_MS`），传更小也压不破它。
   */
  minValidityMs?: number;
}

/** SDK 的 OAuth 最低余量：剩不到 5 分钟一律先刷新。 */
const SDK_MIN_OAUTH_VALIDITY_MS = 5 * 60 * 1000;

/**
 * 解析一个 provider 的注入凭据。同步：读 auth.json 与插值都是确定性
 * 的本地操作；命令插值在进程内有缓存（见 `clearLauncherConfigValueCache`）。
 *
 * 优先级：auth.json 的 api_key → auth.json 的 oauth → models.json 的
 * `apiKey` → `not-logged-in`。
 */
export function resolveProviderCredential(
  provider: LauncherProvider,
  options: ResolveCredentialOptions = {},
): Result<CredentialState> {
  const authPath = options.authPath ?? join(getAgentDir(), AUTH_FILE);
  const stored = readStoredCredential(provider.id, authPath);
  if (stored) return evaluateStoredCredential(stored, options);
  if (provider.apiKey === undefined) return { ok: true, value: { kind: "not-logged-in" } };
  const key = resolveConfigValue(provider.apiKey, options.env);
  if (!key.ok) return key;
  return { ok: true, value: { kind: "api-key", key: key.value, source: "models-json" } };
}

/** auth.json 里读到的原始条目（pi-ai 的 Credential 形状，结构性判断）。 */
function evaluateStoredCredential(
  stored: { type?: unknown; key?: unknown; access?: unknown; refresh?: unknown; expires?: unknown },
  options: ResolveCredentialOptions,
): Result<CredentialState> {
  if (stored.type === "api_key") {
    if (typeof stored.key !== "string" || stored.key.length === 0) {
      return {
        ok: false,
        failure: {
          code: "credential-key-unset",
          message: "auth.json 里的 api_key 条目没有 key 字段",
        },
      };
    }
    const key = resolveConfigValue(stored.key, options.env);
    if (!key.ok) return key;
    return { ok: true, value: { kind: "api-key", key: key.value, source: "auth-json" } };
  }
  if (stored.type === "oauth") {
    if (
      typeof stored.access !== "string" ||
      typeof stored.refresh !== "string" ||
      typeof stored.expires !== "number" ||
      !Number.isFinite(stored.expires)
    ) {
      return {
        ok: false,
        failure: {
          code: "credential-malformed",
          message: "auth.json 里的 oauth 条目缺 access / refresh / expires",
        },
      };
    }
    const now = options.now ?? Date.now();
    const minValidityMs = Math.max(SDK_MIN_OAUTH_VALIDITY_MS, options.minValidityMs ?? 0);
    const status: "ready" | "needs-refresh" = now + minValidityMs >= stored.expires ? "needs-refresh" : "ready";
    return { ok: true, value: { kind: "oauth", access: stored.access, refresh: stored.refresh, expires: stored.expires, status } };
  }
  return {
    ok: false,
    failure: { code: "credential-malformed", message: `auth.json 里的凭据类型不认识：${String(stored.type)}` },
  };
}

export interface RefreshCredentialOptions extends ResolveCredentialOptions {
  /** agent 目录（定位 models.json / auth.json）；缺省沿 SDK 口径。 */
  agentDir?: string;
  /** 取消刷新（只取消等锁；锁内刷新一旦开始就会完成并回写）。 */
  signal?: AbortSignal;
}

/**
 * OAuth 启动时刷新：借 SDK 公开的 `ModelRuntime.getAuth` 触发锁内刷新并
 * 回写 auth.json，然后重读落盘凭据给出新状态。
 *
 * 这是装配层自己的刷新实现——SDK 没有独立的「刷新这个凭据」入口，刷新
 * 是 auth 解析（`resolveProviderAuth` → `refreshStoredOAuthCredential`）
 * 的附带效果，所以这里用一个完整的 ModelRuntime 承载一次解析。api_key 与
 * 未存储凭据经过它会原样（或 not-logged-in）返回，调用方无需预判类型。
 */
export async function refreshCredential(
  providerId: string,
  options: RefreshCredentialOptions = {},
): Promise<Result<CredentialState>> {
  const agentDir = options.agentDir ?? getAgentDir();
  const authPath = options.authPath ?? join(agentDir, AUTH_FILE);
  let runtime: ModelRuntime;
  try {
    runtime = await ModelRuntime.create({
      authPath,
      modelsPath: join(agentDir, MODELS_FILE),
      // 只为触发一次 auth 解析，不需要目录与可用性的网络刷新。
      refreshOnCreate: true,
      signal: options.signal,
    });
  } catch (error) {
    return { ok: false, failure: oauthRefreshFailure("ModelRuntime 初始化失败", error) };
  }
  try {
    // create() 容忍坏 models.json（只把错误挂起来），但刷新必须建立在
    // 读得懂的配置上，否则「刷新成功」无从谈起。
    const parseError = runtime.getError();
    if (parseError !== undefined) return { ok: false, failure: oauthRefreshFailure("models.json 解析失败", parseError) };
    await runtime.getAuth(providerId, {
      minOAuthValidityMs: options.minValidityMs,
      signal: options.signal,
    });
  } catch (error) {
    return { ok: false, failure: oauthRefreshFailure("OAuth 刷新失败", error) };
  } finally {
    // 即使校验或刷新失败也要等在途写入落盘（create 可能已触发后台 OAuth 刷新）。
    await runtime.settleCredentialWrites().catch(() => {});
  }
  const stored = readStoredCredential(providerId, authPath);
  if (!stored) return { ok: true, value: { kind: "not-logged-in" } };
  return evaluateStoredCredential(stored, options);
}

function oauthRefreshFailure(stage: string, error: unknown): LauncherFailure {
  return {
    code: "oauth-refresh-failed",
    message: `${stage}：${error instanceof Error ? error.message : String(error)}`,
  };
}

/**
 * SDK 语义的 config value 插值（Clean Room，依据其声明注释）：
 *
 * - `!command` 开头：执行 shell 命令取 stdout（进程内缓存）；
 * - `$NAME` / `${NAME}`：插值环境变量；
 * - 非命令值里 `$$` 转义字面 `$`、`$!` 转义字面 `!`；
 * - 其余按字面量。
 *
 * 未设置的环境变量与失败命令都结构化失败，不留 undefined 渗进注入词汇。
 */
export function resolveConfigValue(config: string, env?: Record<string, string>): Result<string> {
  if (config.startsWith("!")) {
    const command = config.slice(1);
    const cached = commandOutputCache.get(command);
    if (cached !== undefined) return cached;
    const result = runConfigValueCommand(command);
    commandOutputCache.set(command, result);
    return result;
  }
  return interpolate(config, env);
}

/** 解析一组请求头值，与 key 走同一套插值；任何一个失败即整体失败。 */
export function resolveLauncherHeaders(
  headers: Record<string, string> | undefined,
  env?: Record<string, string>,
): Result<Record<string, string> | undefined> {
  if (!headers || Object.keys(headers).length === 0) return { ok: true, value: undefined };
  const resolved: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    const out = resolveConfigValue(value, env);
    if (!out.ok) return out;
    resolved[name] = out.value;
  }
  return { ok: true, value: resolved };
}

/** 清掉 `!command` 的输出缓存；测试之间互不串味。 */
export function clearLauncherConfigValueCache(): void {
  commandOutputCache.clear();
}

const commandOutputCache = new Map<string, Result<string>>();

function runConfigValueCommand(command: string): Result<string> {
  try {
    const stdout = execSync(command, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    });
    const value = stdout.trim();
    if (value.length === 0) {
      return {
        ok: false,
        failure: {
          code: "config-value-command-failed",
          message: `config value 命令没有输出：!${command}`,
        },
      };
    }
    return { ok: true, value };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      failure: {
        code: "config-value-command-failed",
        message: `config value 命令执行失败：!${command}`,
        detail,
      },
    };
  }
}

function interpolate(config: string, env?: Record<string, string>): Result<string> {
  const lookup = (name: string): string | undefined =>
    env ? env[name] : process.env[name];
  let out = "";
  let index = 0;
  while (index < config.length) {
    const char = config[index]!;
    if (char !== "$") {
      out += char;
      index += 1;
      continue;
    }
    const next = config[index + 1];
    if (next === "$") {
      out += "$";
      index += 2;
      continue;
    }
    if (next === "!") {
      out += "!";
      index += 2;
      continue;
    }
    let name = "";
    if (next === "{") {
      const close = config.indexOf("}", index + 2);
      if (close < 0) {
        out += char;
        index += 1;
        continue;
      }
      name = config.slice(index + 2, close);
      index = close + 1;
    } else {
      const match = /^[A-Za-z_][A-Za-z0-9_]*/.exec(config.slice(index + 1));
      if (!match) {
        out += char;
        index += 1;
        continue;
      }
      name = match[0];
      index += 1 + name.length;
    }
    const value = lookup(name);
    if (value === undefined || value.length === 0) {
      return {
        ok: false,
        failure: {
          code: "config-value-env-missing",
          message: `config value 需要的环境变量 ${name} 没有设置`,
        },
      };
    }
    out += value;
  }
  return { ok: true, value: out };
}
