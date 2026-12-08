/**
 * 注入翻译层的统一出口：`resolveInjection` 按协议过滤表裁决资格，再把
 * 翻译工作派给各家词汇模块（claude / codex / copilot），归一成一份
 * `InjectionPlan`——program、args、env、envRemove、preSpawn（codex 落盘
 * 假 CODEX_HOME）与人话 summary。
 *
 * 资格裁决三道闸，任何一道不过都结构化失败：
 * 1. 协议过滤表（`AGENT_PROTOCOLS`）：claude 只吃 anthropic-messages，
 *    codex 只吃 openai 系，copilot 三协议通吃；
 * 2. 凭据形态：没有凭据不注入，OAuth 待刷新先去刷新，OAuth 型凭据只有
 *    copilot 收（claude/codex 的词汇只认静态 key）；
 * 3. 各家词汇自身的硬要求（如 codex/copilot 必须有 baseUrl）。
 */

import {
  effectiveApi,
  type LauncherModel,
  type LauncherProvider,
  type LauncherApi,
  type Result,
  type ThinkingLevel,
} from "../source";
import type { CredentialState } from "../auth";
import { buildClaudeInjection, oauthNotInjectableFailure } from "./claude";
import { buildCodexInjection } from "./codex";
import { buildCopilotInjection, oauthNeedsRefreshFailure } from "./copilot";

export type { ClaudeInjection } from "./claude";
export { buildClaudeInjection } from "./claude";
export type { CodexInjection } from "./codex";
export { assembleCodexHome, codexEnvKeyName, codexProviderKey, renderCodexConfig } from "./codex";
export type { CopilotInjection } from "./copilot";
export { buildCopilotInjection, copilotProviderType } from "./copilot";

/** launch 支持的三个 agent CLI。 */
export type LauncherAgent = "claude" | "codex" | "copilot";

/** 协议过滤表：agent ← 允许注入的 wire 协议。 */
export const AGENT_PROTOCOLS: Record<LauncherAgent, readonly LauncherApi[]> = {
  claude: ["anthropic-messages"],
  codex: ["openai-responses", "openai-completions"],
  copilot: ["anthropic-messages", "openai-responses", "openai-completions"],
};

/** 一次注入的完整计划：调用方照此 spawn，envRemove 先于 env 生效。 */
export interface InjectionPlan {
  /** 可执行程序名（PATH 上解析）。 */
  program: string;
  args: string[];
  /** 注入的环境变量（只含我们写进去的键）。 */
  env: Record<string, string>;
  /** spawn 前要从子进程环境里清掉的键（防继承污染）。 */
  envRemove: string[];
  /** spawn 前的落盘步骤（目前只有 codex 假 CODEX_HOME）；失败结构化。 */
  preSpawn?: () => Result<void>;
  /** 一句话说明注入了什么，给 CLI 输出与调试。 */
  summary: string;
}

export interface ResolveInjectionOptions {
  /** headers 插值用的环境表；缺省 process.env。 */
  env?: Record<string, string>;
  /** codex 假 CODEX_HOME 的落点根；缺省调用方自己给（launcherStateDir）。 */
  stateDir?: string;
  /** 真实 codex 目录；测试注入，缺省 `~/.codex`。 */
  realCodexHome?: string;
  /** codex 查 thinkingLevelMap 用的档位；缺省 high。 */
  thinkingLevel?: ThinkingLevel;
  /** 会话工作目录；codex 的 projects 信任段落点。 */
  cwd?: string;
}

/**
 * 把 provider/model/凭据翻译成 agent CLI 的注入计划。纯裁决与翻译，唯一
 * 的副作用（codex 落盘）封装在 preSpawn 里，由调用方在 spawn 前执行。
 */
export function resolveInjection(
  agent: LauncherAgent,
  provider: LauncherProvider,
  model: LauncherModel,
  credential: CredentialState,
  options: ResolveInjectionOptions = {},
): Result<InjectionPlan> {
  const api = effectiveApi(provider, model);
  if (api === undefined) {
    return {
      ok: false,
      failure: {
        code: "provider-api-unset",
        message: `provider「${provider.id}」与模型「${model.id}」都没有声明 api 协议`,
      },
    };
  }
  if (!AGENT_PROTOCOLS[agent].includes(api)) {
    return {
      ok: false,
      failure: {
        code: "api-unsupported",
        message: `「${api}」协议的 provider 不能注入 ${agent}`,
        detail: `${agent} 只接受：${AGENT_PROTOCOLS[agent].join(", ")}`,
      },
    };
  }
  if (credential.kind === "not-logged-in") {
    return {
      ok: false,
      failure: {
        code: "credential-missing",
        message: `provider「${provider.id}」没有可用凭据：auth.json 未登录，models.json 也没有静态 key`,
      },
    };
  }
  if (credential.kind === "oauth") {
    if (credential.status === "needs-refresh") return { ok: false, failure: oauthNeedsRefreshFailure() };
    const claudeCatalogPath =
      agent === "claude" && provider.id === "github-copilot" && model.baseUrl !== undefined;
    if (agent !== "copilot" && !claudeCatalogPath) {
      return { ok: false, failure: oauthNotInjectableFailure(agent) };
    }
  }

  switch (agent) {
    case "claude": {
      // 静态 key 常规路径；OAuth 仅 github-copilot 目录形态放行（闸已判并
      // 完成类型收窄）。buildClaudeInjection 内按凭据形态选键。
      const plan = buildClaudeInjection(provider, model, credential, { env: options.env });
      return plan.ok ? { ok: true, value: plan.value } : plan;
    }
    case "codex": {
      if (credential.kind !== "api-key") return { ok: false, failure: oauthNotInjectableFailure(agent) };
      if (options.stateDir === undefined) {
        return {
          ok: false,
          failure: {
            code: "codex-home-error",
            message: "codex 注入需要 stateDir（假 CODEX_HOME 的落点根）",
          },
        };
      }
      return buildCodexInjection(provider, model, credential, {
        stateDir: options.stateDir,
        realCodexHome: options.realCodexHome,
        thinkingLevel: options.thinkingLevel,
        cwd: options.cwd,
      });
    }
    case "copilot": {
      return buildCopilotInjection(provider, model, credential, api);
    }
  }
}
