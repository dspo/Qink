/**
 * Claude Code CLI 的注入词汇：把 provider/model/凭据翻译成
 * `ANTHROPIC_*` 环境变量与 `--model` 参数。
 *
 * 纯函数，不落盘不 spawn：环境的最终组装（含 envRemove 的防继承清洗）
 * 在这里一次成型。`ANTHROPIC_BASE_URL` 缺省允许不设——只注入 key 与模型
 * 时即「官方端点直连」形态，是合法用法。
 */

import {
  effectiveBaseUrl,
  type LauncherFailure,
  type LauncherModel,
  type LauncherProvider,
  type Result,
} from "../source";
import { resolveLauncherHeaders, type CredentialState } from "../auth";

/** api-key 凭据（注入走 ANTHROPIC_API_KEY）。 */
export type ApiKeyCredential = Extract<CredentialState, { kind: "api-key" }>;

/**
 * claude 可注入的凭据：静态 key，或 **github-copilot 内置目录形态的 OAuth**
 * （目录记录自带 anthropic-messages 端点与请求头，access token 走
 * Authorization: Bearer = ANTHROPIC_AUTH_TOKEN；资格闸在 inject/index.ts）。
 */
export type ClaudeCredential = Exclude<CredentialState, { kind: "not-logged-in" }>;

/** claude 注入计划（无 preSpawn；program/args/env/envRemove/summary）。 */
export interface ClaudeInjection {
  program: string;
  args: string[];
  env: Record<string, string>;
  envRemove: string[];
  summary: string;
}

/** 组装 claude 的启动环境；失败结构化（headers 插值失败会带出来）。 */
export function buildClaudeInjection(
  provider: LauncherProvider,
  model: LauncherModel,
  credential: ClaudeCredential,
  options: { env?: Record<string, string> } = {},
): Result<ClaudeInjection> {
  const headers = resolveLauncherHeaders(
    { ...provider.headers, ...model.headers },
    options.env,
  );
  if (!headers.ok) return headers;

  const env: Record<string, string> = {
    ANTHROPIC_MODEL: model.id,
  };
  let credentialLabel: string;
  if (credential.kind === "oauth") {
    // github-copilot 目录形态：OAuth access token 以 Bearer 注入；端点必须
    // 来自目录记录（内置 provider 没有 provider 级 baseUrl）。
    env["ANTHROPIC_AUTH_TOKEN"] = credential.access;
    credentialLabel = "OAuth(copilot 目录)";
  } else {
    env["ANTHROPIC_API_KEY"] = credential.key;
    credentialLabel = credential.source === "auth-json" ? "存储 key" : "models.json key";
  }
  const baseUrl = effectiveBaseUrl(provider, model);
  if (baseUrl !== undefined) {
    env["ANTHROPIC_BASE_URL"] = baseUrl;
  } else if (credential.kind === "oauth") {
    return {
      ok: false,
      failure: {
        code: "base-url-missing",
        message: `provider「${provider.id}」没有 baseUrl：OAuth 凭据必须有目录级端点才能注入 claude`,
      },
    };
  }
  const resolved = headers.value;
  if (resolved) {
    env["ANTHROPIC_CUSTOM_HEADERS"] = Object.entries(resolved)
      .map(([name, value]) => `${name}: ${value}`)
      .join("\n");
  }
  if (model.contextWindow !== undefined) {
    env["CLAUDE_CODE_MAX_CONTEXT_TOKENS"] = String(model.contextWindow);
  }

  return {
    ok: true,
    value: {
      program: "claude",
      args: ["--model", model.id],
      env,
      // 先清掉这四键再写：外层 shell 若已设过官方直连变量，会盖掉注入。
      envRemove: ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "ANTHROPIC_MODEL"],
      summary: `claude ← ${provider.name ?? provider.id}/${model.id}（${credentialLabel}）`,
    },
  };
}

/** 供过滤层复用的失败构造，保持 code 词汇一致。 */
export function oauthNotInjectableFailure(agent: string): LauncherFailure {
  return {
    code: "oauth-not-injectable",
    message: `${agent} 不接受 OAuth 型凭据：该协议只能注入静态 key（先在 Pi 里换用 api_key，或改走 copilot）`,
  };
}
