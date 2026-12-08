/**
 * Codex CLI 的注入词汇：临时组装一个假 `CODEX_HOME`——里面只有注入的
 * `config.toml` 与指向真实 `~/.codex` 其余条目（auth、sessions 等）的
 * 符号链接，所以 codex 照常读得到登录态，却必然用我们给的 provider。
 *
 * 目录落盘是 spawn 前的 `preSpawn` 步骤，本模块其余部分是纯函数。落盘
 * 走「临时目录 + rename」：构建完整体可见，失败的半成品不留名。写入的
 * `config.toml` 与假目录都收敛为私有权限（0600 / 0700），API key 经
 * `env_key` 指名的环境变量注入，不写进配置文件。
 */

import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  effectiveBaseUrl,
  type LauncherModel,
  type LauncherProvider,
  type Result,
  type ThinkingLevel,
} from "../source";
import type { ApiKeyCredential } from "./claude";

export interface CodexInjection {
  program: string;
  args: string[];
  env: Record<string, string>;
  envRemove: string[];
  /** spawn 前落盘假 CODEX_HOME；失败结构化。 */
  preSpawn: () => Result<void>;
  summary: string;
}

export interface CodexInjectionOptions {
  /** 假 CODEX_HOME 的落点根（`<stateDir>/codex-home`）。 */
  stateDir: string;
  /** 真实 codex 目录；测试注入，缺省 `~/.codex`。 */
  realCodexHome?: string;
  /** 查 thinkingLevelMap 用的档位；缺省 high（Pi 的常用缺省档）。 */
  thinkingLevel?: ThinkingLevel;
  /** 会话工作目录；写进 projects 信任段（trust_level 的官方落点）。 */
  cwd?: string;
}

/** codex `model_providers` 的键：ASCII 安全的小写 id。 */
export function codexProviderKey(providerId: string): string {
  const key = providerId.toLowerCase().replace(/[^a-z0-9_-]/g, "-").replace(/-{2,}/g, "-");
  return key.length > 0 ? key : "provider";
}

/** 注入 API key 的环境变量名，从 provider id 派生且必以 ZU_ 开头。 */
export function codexEnvKeyName(providerId: string): string {
  return `ZU_${providerId.toUpperCase().replace(/[^A-Z0-9_]/g, "_")}_API_KEY`;
}

/** 组装注入 config.toml 的文本（不含任何明文 key）。 */
export function renderCodexConfig(
  provider: LauncherProvider,
  model: LauncherModel,
  options: {
    providerKey?: string;
    envKeyName: string;
    thinkingLevel?: ThinkingLevel;
    /** 用户既有 config.toml 文本；提供时合并保留（跳过将被重写的段与键）。 */
    existingConfig?: string;
    /** projects 段的信任落点目录；提供时生成 `[projects."<cwd>"]` + trust_level。 */
    cwd?: string;
  },
): string {
  const key = options.providerKey ?? codexProviderKey(provider.id);
  const wireApi = model.api === "openai-completions" ? "completions" : "responses";
  const projectHeader =
    options.cwd !== undefined ? `[projects.${tomlString(resolve(options.cwd))}]` : undefined;

  // 既有配置合并（cx 同款算法 + 段感知修正 th_VHNNP0）：[model_providers.*]
  // 全段与本次 project 段由本次重新生成、整体跳过；**仅顶层**的 model /
  // model_provider / model_reasoning_effort / model_context_window 四键让位
  // （[profiles.*] 里有同名键——profile 级 model/effort 是用户设置，不是
  // 顶层值，动了就把 profile 指向默认 provider）；其余（mcp_servers、
  // approval_policy、profiles、其他 projects 段）原样保留在生成块之后。
  const retained: string[] = [];
  let retainedEffort: string | undefined;
  let skippingSection = false;
  /** 当前所在段头；null = 顶层。顶层四键的剥离只认顶层（段内同名键保留）。 */
  let currentSection: string | null = null;
  if (options.existingConfig !== undefined) {
    for (const line of options.existingConfig.split("\n")) {
      const trimmed = line.trim();
      if (skippingSection) {
        if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
          skippingSection = false;
          currentSection = trimmed;
        } else {
          continue;
        }
      }
      if (
        trimmed.startsWith("[model_providers.") ||
        (projectHeader !== undefined && trimmed === projectHeader)
      ) {
        skippingSection = true;
        currentSection = null; // 被整段跳过，后续段头重置
        continue;
      }
      if (trimmed.startsWith("[") && trimmed.endsWith("]") && trimmed.length > 0) {
        currentSection = trimmed;
        retained.push(line);
        continue;
      }
      // 顶层键才让位；段内（profiles 等）同名键是用户设置，原样保留。
      if (currentSection === null && trimmed.length > 0 && !trimmed.startsWith("#")) {
        if (trimmed.startsWith("model_reasoning_effort =")) {
          // 只认双引号基本字符串（单引号 literal string 落默认值，可接受）。
          const raw = trimmed.slice("model_reasoning_effort =".length).trim();
          if (/^".*"$/ .test(raw)) retainedEffort = raw.slice(1, -1);
          continue;
        }
        if (
          trimmed.startsWith("model =") ||
          trimmed.startsWith("model_provider =") ||
          trimmed.startsWith("model_context_window =")
        ) {
          continue;
        }
      }
      retained.push(line);
    }
  }

  // reasoning effort 三级回落：Pi thinkingLevelMap（映射到 null 的档位视为
  // 不支持）→ 用户旧值 → "high"。有既有配置时永不缺省，与 cx 同口径。
  const mapped = model.thinkingLevelMap?.[options.thinkingLevel ?? "high"];
  const effort = typeof mapped === "string" ? mapped : (retainedEffort ?? "high");

  const lines: string[] = [
    `model = ${tomlString(model.id)}`,
    `model_provider = ${tomlString(key)}`,
    `model_reasoning_effort = ${tomlString(effort)}`,
  ];
  if (model.contextWindow !== undefined) {
    lines.push(`model_context_window = ${model.contextWindow}`);
  }
  lines.push("");
  lines.push(`[model_providers.${key}]`);
  lines.push(`name = ${tomlString(provider.name ?? provider.id)}`);
  // base_url 由过滤层保证存在（codex 的 provider 词汇没有「官方直连」形态）。
  lines.push(`base_url = ${tomlString(effectiveBaseUrl(provider, model) ?? "")}`);
  lines.push(`env_key = ${tomlString(options.envKeyName)}`);
  lines.push(`wire_api = ${tomlString(wireApi)}`);
  // trust_level 属 codex 官方 schema 的 projects 段（cx 实测同款落位），
  // 不是 model_providers 的键。
  if (projectHeader !== undefined) {
    lines.push("");
    lines.push(projectHeader);
    lines.push(`trust_level = ${tomlString("trusted")}`);
  }
  let rendered = `${lines.join("\n")}\n`;
  const retainedText = retained.join("\n").replace(/^\n+/, "").replace(/\n+$/, "");
  if (retainedText.length > 0) rendered += `\n${retainedText}\n`;
  return rendered;
}

/** 组装 codex 的启动环境；preSpawn 才真正落盘。 */
export function buildCodexInjection(
  provider: LauncherProvider,
  model: LauncherModel,
  credential: ApiKeyCredential,
  options: CodexInjectionOptions,
): Result<CodexInjection> {
  const baseUrl = effectiveBaseUrl(provider, model);
  if (baseUrl === undefined) {
    return {
      ok: false,
      failure: {
        code: "base-url-missing",
        message: `provider「${provider.id}」没有 baseUrl：codex 的注入配置必须指定端点`,
      },
    };
  }
  const envKeyName = codexEnvKeyName(provider.id);
  const wireApi = model.api === "openai-completions" ? "completions" : "responses";

  return {
    ok: true,
    value: {
      program: "codex",
      args: [],
      env: {
        CODEX_HOME: join(options.stateDir, "codex-home"),
        [envKeyName]: credential.key,
      },
      // 防继承：外层若带官方 OPENAI_API_KEY，避免 codex 对内置 provider 的兜底。
      envRemove: ["OPENAI_API_KEY"],
      preSpawn: () => {
        // config.toml 在落盘时才读既有值：合并保留用户设置（mcp_servers 等），
        // 只有被本次接管的段与键让位。读失败按无既有配置处理并如实失败。
        let existingConfig: string | undefined;
        try {
          const configPath = join(options.realCodexHome ?? join(homedir(), ".codex"), "config.toml");
          if (existsSync(configPath)) existingConfig = readFileSync(configPath, "utf8");
        } catch (error) {
          return {
            ok: false,
            failure: {
              code: "codex-home-error",
              message: "读取既有 codex config.toml 失败",
              detail: error instanceof Error ? error.message : String(error),
            },
          };
        }
        const configToml = renderCodexConfig(provider, model, {
          envKeyName,
          thinkingLevel: options.thinkingLevel,
          existingConfig,
          cwd: options.cwd,
        });
        return assembleCodexHome({ stateDir: options.stateDir, configToml, realCodexHome: options.realCodexHome });
      },
      summary: `codex ← ${provider.name ?? provider.id}/${model.id}（${wireApi}，${credential.source === "auth-json" ? "存储 key" : "models.json key"}）`,
    },
  };
}

/**
 * 落盘假 CODEX_HOME：staging 目录里铺符号链接与 0600 的 config.toml，
 * 原子地 rename 到 `<stateDir>/codex-home`（已存在的旧目录让位）。
 */
export function assembleCodexHome(options: {
  stateDir: string;
  configToml: string;
  realCodexHome?: string;
}): Result<void> {
  let staging: string | undefined;
  try {
    mkdirSync(options.stateDir, { recursive: true });
    staging = mkdtempSync(join(options.stateDir, "codex-home-"));
    chmodSync(staging, 0o700);
    const real = options.realCodexHome ?? join(homedir(), ".codex");
    if (existsSync(real)) {
      for (const entry of readdirSync(real)) {
        if (entry === "config.toml") continue;
        // lstat 不追随链接：目标缺了也照挂（坏链由 codex 自己面对）。
        const kind = lstatSync(join(real, entry)).isDirectory() ? "dir" : "file";
        symlinkSync(join(real, entry), join(staging, entry), kind);
      }
    }
    writeFileSync(join(staging, "config.toml"), options.configToml, { mode: 0o600 });
    const finalHome = join(options.stateDir, "codex-home");
    rmSync(finalHome, { recursive: true, force: true });
    renameSync(staging, finalHome);
    return { ok: true, value: undefined };
  } catch (error) {
    if (staging !== undefined) rmSync(staging, { recursive: true, force: true });
    return {
      ok: false,
      failure: {
        code: "codex-home-error",
        message: "组装 codex 假 CODEX_HOME 失败",
        detail: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

/** TOML 基本字符串：转义反斜杠、引号、换行与其余控制字符。 */
function tomlString(value: string): string {
  const escaped = value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r/g, "\\r")
    .replace(/\n/g, "\\n")
    .replace(/\t/g, "\\t")
    // TOML 基本字符串不允许其余裸控制字符，统一转成 \uXXXX。
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
  return `"${escaped}"`;
}
