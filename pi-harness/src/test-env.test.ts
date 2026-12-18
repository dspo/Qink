/**
 * 测试环境隔离契约（test-env.ts）：测试进程不继承开发机/agent 会话的模型凭据
 * 与状态根；无关变量与预载自己钉的 PI_CODING_AGENT_DIR 保留。
 */
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { PROVIDER_ENV_PREFIXES, sanitizeTestEnv } from "./test-env";

/**
 * @earendil-works/pi-ai@1.10.0 dist/env-api-keys.js 的完整 provider 凭据/端点
 * 环境变量（getApiKeyEnvVars + Vertex ADC / Bedrock 判定 + Anthropic 额外变量），
 * 外加 R 组自检清单里的 DASHSCOPE 与预载前缀表的代表项（HUGGINGFACE_ 等）。
 */
const PROVIDER_ENV_KEYS = [
  "AI_GATEWAY_API_KEY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_OAUTH_TOKEN",
  "ANTHROPIC_FEDERATION_RULE_ID",
  "ANTHROPIC_ORGANIZATION_ID",
  "ANTHROPIC_SERVICE_ACCOUNT_ID",
  "ANTHROPIC_IDENTITY_TOKEN_FILE",
  "ANTHROPIC_WORKSPACE_ID",
  "ANTHROPIC_BASE_URL",
  "ANTHROPIC_DEFAULT_OPUS_MODEL",
  "ANTHROPIC_DEFAULT_SONNET_MODEL",
  "ANTHROPIC_DEFAULT_HAIKU_MODEL",
  "ANTHROPIC_MODEL",
  "ANT_LING_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "AWS_PROFILE",
  "AWS_BEARER_TOKEN_BEDROCK",
  "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI",
  "AWS_CONTAINER_CREDENTIALS_FULL_URI",
  "AWS_WEB_IDENTITY_TOKEN_FILE",
  "AZURE_OPENAI_API_KEY",
  "BASETEN_API_KEY",
  "CEREBRAS_API_KEY",
  "CLOUDFLARE_API_KEY",
  "COPILOT_GITHUB_TOKEN",
  "DASHSCOPE_API_KEY",
  "DEEPSEEK_API_KEY",
  "FIREWORKS_API_KEY",
  "GCLOUD_PROJECT",
  "GEMINI_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_API_KEY",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "GROQ_API_KEY",
  "HF_TOKEN",
  "HUGGINGFACE_API_KEY",
  "KIMI_API_KEY",
  "META_API_KEY",
  "MINIMAX_API_KEY",
  "MINIMAX_CN_API_KEY",
  "MISTRAL_API_KEY",
  "MOONSHOT_API_KEY",
  "NVIDIA_API_KEY",
  "OPENAI_API_KEY",
  "OPENCODE_API_KEY",
  "OPENROUTER_API_KEY",
  "QWEN_TOKEN_PLAN_API_KEY",
  "QWEN_TOKEN_PLAN_CN_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_API_KEY",
  "QWEN_TOKEN_PLAN_TEAM_CN_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_API_KEY",
  "QWEN_TOKEN_PLAN_INDIVIDUAL_CN_API_KEY",
  "RADIUS_API_KEY",
  "TOGETHER_API_KEY",
  "TYPESAFE_API_KEY",
  "XAI_API_KEY",
  "XIAOMI_API_KEY",
  "XIAOMI_TOKEN_PLAN_AMS_API_KEY",
  "XIAOMI_TOKEN_PLAN_CN_API_KEY",
  "XIAOMI_TOKEN_PLAN_SGP_API_KEY",
  "ZAI_API_KEY",
  "ZAI_CODING_CN_API_KEY",
] as const;

const HOST_ENV_KEYS = [
  "STEER_STATE_DIR",
  "STEER_PI_AGENT_DIR",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "PI_CODING_AGENT_SESSION_DIR",
] as const;

const KEEP_ENV = {
  PATH: "/usr/bin",
  HOME: "/home/dev",
  PI_CODING_AGENT_DIR: "/tmp/agent",
  STEER_PI_IDLE_MS: "120000",
} as const;

describe("sanitizeTestEnv", () => {
  test("摘掉全部已知 provider 凭据/端点变量与宿主变量，保留无关变量", () => {
    const env: NodeJS.ProcessEnv = { ...KEEP_ENV };
    for (const key of [...PROVIDER_ENV_KEYS, ...HOST_ENV_KEYS]) env[key] = "leak";
    sanitizeTestEnv(env);
    for (const key of [...PROVIDER_ENV_KEYS, ...HOST_ENV_KEYS]) {
      expect(env[key]).toBeUndefined();
    }
    for (const [key, value] of Object.entries(KEEP_ENV)) {
      expect(env[key]).toBe(value);
    }
  });

  test("每个清理前缀至少有一个已覆盖的代表变量（新增前缀须同步补测）", () => {
    for (const prefix of PROVIDER_ENV_PREFIXES) {
      expect(PROVIDER_ENV_KEYS.some((key) => key.startsWith(prefix))).toBe(true);
    }
  });
});

describe("测试预载接线", () => {
  test("test-preload 调用 sanitizeTestEnv 并钉住默认 agent 目录", () => {
    const source = readFileSync(new URL("./test-preload.ts", import.meta.url), "utf8");
    expect(source).toMatch(/sanitizeTestEnv\(\);/);
    expect(process.env.STEER_STATE_DIR).toBeUndefined();
    expect(process.env.PI_CODING_AGENT_DIR).toBeTruthy();
  });
});
