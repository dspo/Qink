/**
 * GitHub Copilot CLI 的注入词汇：全部走 `COPILOT_*` 环境变量，不需要
 * 配置文件。三协议通吃是 copilot 独有的资格——anthropic-messages 映射成
 * `COPILOT_PROVIDER_TYPE=anthropic`，openai 系映射成 `TYPE=openai` 加
 * `WIRE_API=responses|completions`。凭据两种形态都收：OAuth 给
 * `BEARER_TOKEN`，静态 key 给 `API_KEY`。
 */

import {
  effectiveBaseUrl,
  type LauncherFailure,
  type LauncherModel,
  type LauncherProvider,
  type Result,
} from "../source";
import type { CredentialState } from "../auth";

/** copilot 可注入的凭据：api-key 或已就绪的 OAuth。 */
export type CopilotCredential = Extract<CredentialState, { kind: "api-key" | "oauth" }>;

export interface CopilotInjection {
  program: string;
  args: string[];
  env: Record<string, string>;
  envRemove: string[];
  summary: string;
}

/** anthropic-messages → "anthropic"，openai 系 → "openai"。 */
export function copilotProviderType(api: string): "anthropic" | "openai" {
  return api === "anthropic-messages" ? "anthropic" : "openai";
}

/** 组装 copilot 的启动环境；base url 缺失结构化失败。 */
export function buildCopilotInjection(
  provider: LauncherProvider,
  model: LauncherModel,
  credential: CopilotCredential,
  api: string,
): Result<CopilotInjection> {
  const baseUrl = effectiveBaseUrl(provider, model);
  if (baseUrl === undefined) {
    return {
      ok: false,
      failure: {
        code: "base-url-missing",
        message: `provider「${provider.id}」没有 baseUrl：copilot 的注入变量必须指定端点`,
      },
    };
  }

  const env: Record<string, string> = {
    COPILOT_PROVIDER_BASE_URL: baseUrl,
    COPILOT_MODEL: model.id,
    COPILOT_PROVIDER_TYPE: copilotProviderType(api),
  };
  if (api !== "anthropic-messages") {
    env["COPILOT_PROVIDER_WIRE_API"] = api === "openai-completions" ? "completions" : "responses";
  }
  if (credential.kind === "oauth") {
    env["COPILOT_PROVIDER_BEARER_TOKEN"] = credential.access;
  } else {
    env["COPILOT_PROVIDER_API_KEY"] = credential.key;
  }
  if (model.contextWindow !== undefined) {
    env["COPILOT_PROVIDER_MAX_PROMPT_TOKENS"] = String(model.contextWindow);
  }

  const credentialLabel = credential.kind === "oauth" ? "OAuth" : credential.source === "auth-json" ? "存储 key" : "models.json key";
  return {
    ok: true,
    value: {
      program: "copilot",
      args: [],
      env,
      // 注入键整体先清后写，防外层 shell 的同名变量渗进子进程。
      envRemove: [
        "COPILOT_PROVIDER_BASE_URL",
        "COPILOT_MODEL",
        "COPILOT_PROVIDER_TYPE",
        "COPILOT_PROVIDER_WIRE_API",
        "COPILOT_PROVIDER_MAX_PROMPT_TOKENS",
        "COPILOT_PROVIDER_API_KEY",
        "COPILOT_PROVIDER_BEARER_TOKEN",
      ],
      summary: `copilot ← ${provider.name ?? provider.id}/${model.id}（${api}，${credentialLabel}）`,
    },
  };
}

/** 供过滤层复用的失败构造（待刷新的 OAuth 不能直接注入）。 */
export function oauthNeedsRefreshFailure(): LauncherFailure {
  return {
    code: "oauth-needs-refresh",
    message: "OAuth 凭据即将过期或已过期：先经 refreshCredential 刷新再注入",
  };
}
