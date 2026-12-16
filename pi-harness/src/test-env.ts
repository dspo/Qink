/**
 * 测试环境隔离：摘掉会改变 SDK 模型/凭据解析的宿主环境变量。
 *
 * 测试跑在开发机（或 agent 会话）的进程里，常带着 ANTHROPIC_API_KEY 这类
 * provider 凭据（issues-1209 issue_6 / issue_8）。SDK 会把带凭据的内置 provider
 * 当作可用模型：冒烟测试里「空模型目录」变成内置目录（anthropic 17 个模型），
 * 真 SDK 测试里假 provider 的模型也会被内置默认模型顶掉（子会话零输出、
 * 甚至真的向真实 provider 发请求）。名单对齐 @earendil-works/pi-ai 的
 * env-api-keys 映射（包内 dist/env-api-keys.js 的 getApiKeyEnvVars 与 Vertex /
 * Bedrock 的 env 判定）以及 src/selftest_pi.cpp R 组的清理清单。
 *
 * 同时摘掉宿主 agent 会话自己带的 PI_* 会话变量（EXTRA_ENV_KEYS 逐项列出，
 * 不是整个前缀；默认 agent 目录由预载另行钉到临时目录，PI_CODING_AGENT_DIR
 * 不在此列，由预载赋值）与状态根
 * STEER_STATE_DIR（应用注入的 ~/.steer；测试一律按临时目录派生，验证该变量
 * 取值的用例自己设、自己还）。
 */
export const PROVIDER_ENV_PREFIXES = [
  "ANTHROPIC_",
  "OPENAI_",
  "AZURE_OPENAI_",
  "DEEPSEEK_",
  "NVIDIA_",
  "GEMINI_",
  "GOOGLE_",
  "GROQ_",
  "CEREBRAS_",
  "XAI_",
  "FIREWORKS_",
  "TOGETHER_",
  "BASETEN_",
  "OPENROUTER_",
  "AI_GATEWAY_",
  "ZAI_",
  "MISTRAL_",
  "MINIMAX_",
  "MOONSHOT_",
  "OPENCODE_",
  "KIMI_",
  "META_",
  "CLOUDFLARE_",
  "QWEN_TOKEN_PLAN_",
  "XIAOMI_",
  "ANT_LING_",
  "TYPESAFE_",
  "RADIUS_",
  "AWS_",
  "COPILOT_",
  "HF_",
  "HUGGINGFACE_",
  "DASHSCOPE_",
] as const;

/** 非前缀形式的宿主变量（GCLOUD_PROJECT 与 PI_/STEER_ 会话变量）。 */
const EXTRA_ENV_KEYS = [
  "GCLOUD_PROJECT",
  "STEER_STATE_DIR",
  "STEER_PI_AGENT_DIR",
  "PI_MODEL",
  "PI_PROVIDER",
  "PI_REASONING_LEVEL",
  "PI_SESSION_FILE",
  "PI_SESSION_ID",
  "PI_CODING_AGENT_SESSION_DIR",
] as const;

export function sanitizeTestEnv(env: NodeJS.ProcessEnv = process.env): void {
  const extra = new Set<string>(EXTRA_ENV_KEYS);
  for (const key of Object.keys(env)) {
    if (extra.has(key) || PROVIDER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      delete env[key];
    }
  }
}
